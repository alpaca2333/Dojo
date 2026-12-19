//! High-performance V8 JIT ScriptVm backend for Desktop (`v8-engine` / `rusty_v8`)
//! and Android ARM64 (`v8-android` / `libv8android.so` via C++ FFI).
//!
//! Both backends share the exact same `DOJO_SCRIPT_HOST_JS` contract as `QuickJsScriptVm`,
//! cache persistent `v8::Global<v8::Function>` handles (zero per-frame JS compilation),
//! and expose synchronous `__dojoHasPhysics`, `__dojoPhysicsQuery`, and `__dojoBonePoseQuery`
//! native host callbacks.

#[allow(unused_imports)]
use dojo_script_abi::{
    BonePoseQueryHandler, MountedScriptSpec, PhysicsQueryHandler, ScriptEntitySnapshot,
    ScriptInputSnapshot, ScriptTriggerEvent, ScriptVm, ScriptVmError, ScriptWorldMutation,
};

/// Returns `true` when compiled with either the Android or Desktop V8 JIT backend enabled.
pub const fn is_v8_enabled() -> bool {
    cfg!(any(
        feature = "v8-engine",
        all(feature = "v8-android", target_os = "android")
    ))
}

#[cfg(all(feature = "v8-android", target_os = "android"))]
mod imp {
    use super::*;
    use dojo_schema::{PhysicsQueryRequest, PhysicsQueryResponse};
    use dojo_script_abi::host_js::DOJO_SCRIPT_HOST_JS;
    use std::ffi::{c_char, c_int, c_void, CStr};
    use std::ptr;
    use std::slice;
    use std::sync::{Arc, RwLock};

    static V8_SNAPSHOT_BLOB: &[u8] =
        include_bytes!(concat!(env!("OUT_DIR"), "/v8_snapshot_blob.bin"));

    #[repr(C)]
    struct DojoV8VmOpaque {
        _private: [u8; 0],
    }

    #[repr(C)]
    struct DojoV8HostCallbacks {
        has_physics: extern "C" fn(*mut c_void) -> c_int,
        physics_query: extern "C" fn(*mut c_void, *const c_char, usize, *mut *mut c_char, *mut usize),
        bone_pose_query: extern "C" fn(
            *mut c_void,
            *const c_char,
            usize,
            *const c_char,
            usize,
            f32,
            f32,
            f32,
            c_int,
            *mut *mut c_char,
            *mut usize,
        ),
        free_rust_buf: extern "C" fn(*mut c_char, usize),
    }

    extern "C" {
        fn dojo_v8_free_string(ptr: *mut c_char);
        fn dojo_v8_init_once(snapshot_ptr: *const u8, snapshot_len: usize);
        fn dojo_v8_vm_create(
            host_js: *const c_char,
            host_js_len: usize,
            callbacks: DojoV8HostCallbacks,
            user_data: *mut c_void,
            err_out: *mut *mut c_char,
        ) -> *mut DojoV8VmOpaque;
        fn dojo_v8_vm_load_bundle(
            vm: *mut DojoV8VmOpaque,
            code: *const c_char,
            len: usize,
            err_out: *mut *mut c_char,
        ) -> c_int;
        fn dojo_v8_vm_mount(
            vm: *mut DojoV8VmOpaque,
            entities_json: *const c_char,
            entities_len: usize,
            mounts_json: *const c_char,
            mounts_len: usize,
            err_out: *mut *mut c_char,
        ) -> c_int;
        fn dojo_v8_vm_start_all(
            vm: *mut DojoV8VmOpaque,
            out_json: *mut *mut c_char,
            out_len: *mut usize,
            err_out: *mut *mut c_char,
        ) -> c_int;
        fn dojo_v8_vm_fixed_update(
            vm: *mut DojoV8VmOpaque,
            dt: f64,
            elapsed: f64,
            entities_json: *const c_char,
            entities_len: usize,
            input_json: *const c_char,
            input_len: usize,
            triggers_json: *const c_char,
            triggers_len: usize,
            out_json: *mut *mut c_char,
            out_len: *mut usize,
            err_out: *mut *mut c_char,
        ) -> c_int;
        fn dojo_v8_vm_update(
            vm: *mut DojoV8VmOpaque,
            dt: f64,
            elapsed: f64,
            entities_json: *const c_char,
            entities_len: usize,
            input_json: *const c_char,
            input_len: usize,
            out_json: *mut *mut c_char,
            out_len: *mut usize,
            err_out: *mut *mut c_char,
        ) -> c_int;
        fn dojo_v8_vm_dispose(vm: *mut DojoV8VmOpaque);
        fn dojo_v8_vm_destroy(vm: *mut DojoV8VmOpaque);
    }

    struct HostCallbackState {
        physics_handler: RwLock<Option<PhysicsQueryHandler>>,
        bone_pose_handler: RwLock<Option<BonePoseQueryHandler>>,
    }

    fn alloc_rust_buf(s: String) -> (*mut c_char, usize) {
        let mut bytes = s.into_bytes().into_boxed_slice();
        let len = bytes.len();
        let ptr = bytes.as_mut_ptr() as *mut c_char;
        std::mem::forget(bytes);
        (ptr, len)
    }

    extern "C" fn cb_free_rust_buf(ptr: *mut c_char, len: usize) {
        if !ptr.is_null() {
            unsafe {
                let slice_ptr = ptr::slice_from_raw_parts_mut(ptr as *mut u8, len);
                drop(Box::from_raw(slice_ptr));
            }
        }
    }

    extern "C" fn cb_has_physics(user_data: *mut c_void) -> c_int {
        if user_data.is_null() {
            return 0;
        }
        let state = unsafe { &*(user_data as *const HostCallbackState) };
        let has = state
            .physics_handler
            .read()
            .map(|g| g.is_some())
            .unwrap_or(false);
        if has { 1 } else { 0 }
    }

    extern "C" fn cb_physics_query(
        user_data: *mut c_void,
        req_json: *const c_char,
        req_len: usize,
        out_json: *mut *mut c_char,
        out_len: *mut usize,
    ) {
        if user_data.is_null() || out_json.is_null() || out_len.is_null() {
            return;
        }
        let state = unsafe { &*(user_data as *const HostCallbackState) };
        let req_str = if req_json.is_null() || req_len == 0 {
            "{}"
        } else {
            let bytes = unsafe { slice::from_raw_parts(req_json as *const u8, req_len) };
            std::str::from_utf8(bytes).unwrap_or("{}")
        };
        let handler = state.physics_handler.read().ok().and_then(|g| g.clone());
        let resp_str = match (handler, serde_json::from_str::<PhysicsQueryRequest>(req_str)) {
            (Some(h), Ok(req)) => {
                let resp = h(&req);
                serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_string())
            }
            _ => serde_json::to_string(&PhysicsQueryResponse::default())
                .unwrap_or_else(|_| "{}".to_string()),
        };
        let (ptr, len) = alloc_rust_buf(resp_str);
        unsafe {
            *out_json = ptr;
            *out_len = len;
        }
    }

    extern "C" fn cb_bone_pose_query(
        user_data: *mut c_void,
        entity_id: *const c_char,
        entity_len: usize,
        bone_name: *const c_char,
        bone_len: usize,
        ox: f32,
        oy: f32,
        oz: f32,
        has_offset: c_int,
        out_json: *mut *mut c_char,
        out_len: *mut usize,
    ) {
        if user_data.is_null() || out_json.is_null() || out_len.is_null() {
            return;
        }
        let state = unsafe { &*(user_data as *const HostCallbackState) };
        let handler = state.bone_pose_handler.read().ok().and_then(|g| g.clone());
        let Some(h) = handler else {
            unsafe {
                *out_json = ptr::null_mut();
                *out_len = 0;
            }
            return;
        };
        let eid = if entity_id.is_null() || entity_len == 0 {
            ""
        } else {
            let bytes = unsafe { slice::from_raw_parts(entity_id as *const u8, entity_len) };
            std::str::from_utf8(bytes).unwrap_or("")
        };
        let bname = if bone_name.is_null() || bone_len == 0 {
            ""
        } else {
            let bytes = unsafe { slice::from_raw_parts(bone_name as *const u8, bone_len) };
            std::str::from_utf8(bytes).unwrap_or("")
        };
        let offset = (has_offset != 0).then_some([ox, oy, oz]);
        if let Some((pos, rot)) = h(eid, bname, offset) {
            let json = serde_json::json!({
                "position": { "x": pos[0], "y": pos[1], "z": pos[2] },
                "rotation": { "x": rot[0], "y": rot[1], "z": rot[2], "w": rot[3] }
            })
            .to_string();
            let (ptr, len) = alloc_rust_buf(json);
            unsafe {
                *out_json = ptr;
                *out_len = len;
            }
        } else {
            unsafe {
                *out_json = ptr::null_mut();
                *out_len = 0;
            }
        }
    }

    fn take_c_string(ptr: *mut c_char) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let out = unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() };
        unsafe { dojo_v8_free_string(ptr) };
        out
    }

    fn take_c_bytes_string(ptr: *mut c_char, len: usize) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let out = unsafe {
            let bytes = slice::from_raw_parts(ptr as *const u8, len);
            String::from_utf8_lossy(bytes).into_owned()
        };
        unsafe { dojo_v8_free_string(ptr) };
        out
    }

    pub struct V8ScriptVm {
        raw: *mut DojoV8VmOpaque,
        cb_state: Arc<HostCallbackState>,
        /// Raw pointer cloned from `cb_state` passed to C++; reclaimed in `Drop` after `dojo_v8_vm_destroy`.
        cb_user_data: *const HostCallbackState,
    }

    // SAFETY: `V8ScriptVm` owns its `v8::Isolate` exclusively and every C++ entry acquires `v8::Locker`.
    unsafe impl Send for V8ScriptVm {}

    impl V8ScriptVm {
        pub fn new() -> Result<Self, ScriptVmError> {
            unsafe {
                dojo_v8_init_once(V8_SNAPSHOT_BLOB.as_ptr(), V8_SNAPSHOT_BLOB.len());
            }
            let cb_state = Arc::new(HostCallbackState {
                physics_handler: RwLock::new(None),
                bone_pose_handler: RwLock::new(None),
            });
            let cb_user_data = Arc::into_raw(Arc::clone(&cb_state));
            let callbacks = DojoV8HostCallbacks {
                has_physics: cb_has_physics,
                physics_query: cb_physics_query,
                bone_pose_query: cb_bone_pose_query,
                free_rust_buf: cb_free_rust_buf,
            };
            let mut err_ptr: *mut c_char = ptr::null_mut();
            let raw = unsafe {
                dojo_v8_vm_create(
                    DOJO_SCRIPT_HOST_JS.as_ptr() as *const c_char,
                    DOJO_SCRIPT_HOST_JS.len(),
                    callbacks,
                    cb_user_data as *mut c_void,
                    &mut err_ptr,
                )
            };
            if raw.is_null() {
                unsafe {
                    drop(Arc::from_raw(cb_user_data));
                }
                let msg = take_c_string(err_ptr);
                return Err(ScriptVmError::LoadError {
                    path: "<dojo-host>".to_string(),
                    message: if msg.is_empty() {
                        "Failed to create Android V8 JIT VM".to_string()
                    } else {
                        msg
                    },
                });
            }
            Ok(Self {
                raw,
                cb_state,
                cb_user_data,
            })
        }

        fn parse_mutations(
            hook: &str,
            raw_json: String,
        ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            serde_json::from_str(&raw_json).map_err(|e| ScriptVmError::RuntimeFault {
                path: "<dojo-host>".to_string(),
                hook: hook.to_string(),
                message: format!("Failed to parse mutations JSON: {e}"),
            })
        }
    }

    impl Drop for V8ScriptVm {
        fn drop(&mut self) {
            if !self.raw.is_null() {
                unsafe {
                    dojo_v8_vm_destroy(self.raw);
                }
                self.raw = ptr::null_mut();
            }
            if !self.cb_user_data.is_null() {
                unsafe {
                    drop(Arc::from_raw(self.cb_user_data));
                }
                self.cb_user_data = ptr::null();
            }
        }
    }

    impl ScriptVm for V8ScriptVm {
        fn name(&self) -> &'static str {
            "v8-android-jit"
        }

        fn set_physics_query_handler(&mut self, handler: Option<PhysicsQueryHandler>) {
            if let Ok(mut guard) = self.cb_state.physics_handler.write() {
                *guard = handler;
            }
        }

        fn set_bone_pose_query_handler(&mut self, handler: Option<BonePoseQueryHandler>) {
            if let Ok(mut guard) = self.cb_state.bone_pose_handler.write() {
                *guard = handler;
            }
        }

        fn load_bundle(&mut self, bundle_js: &str) -> Result<(), ScriptVmError> {
            let mut err_ptr: *mut c_char = ptr::null_mut();
            let rc = unsafe {
                dojo_v8_vm_load_bundle(
                    self.raw,
                    bundle_js.as_ptr() as *const c_char,
                    bundle_js.len(),
                    &mut err_ptr,
                )
            };
            if rc != 0 {
                return Err(ScriptVmError::LoadError {
                    path: "<script-bundle>".to_string(),
                    message: take_c_string(err_ptr),
                });
            }
            Ok(())
        }

        fn mount_scripts(
            &mut self,
            entities: &[ScriptEntitySnapshot],
            mounts: &[MountedScriptSpec],
        ) -> Result<(), ScriptVmError> {
            let ent_json = serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_string());
            let mount_json = serde_json::to_string(mounts).unwrap_or_else(|_| "[]".to_string());
            let mut err_ptr: *mut c_char = ptr::null_mut();
            let rc = unsafe {
                dojo_v8_vm_mount(
                    self.raw,
                    ent_json.as_ptr() as *const c_char,
                    ent_json.len(),
                    mount_json.as_ptr() as *const c_char,
                    mount_json.len(),
                    &mut err_ptr,
                )
            };
            if rc != 0 {
                return Err(ScriptVmError::RuntimeFault {
                    path: "<dojo-host>".to_string(),
                    hook: "mount".to_string(),
                    message: take_c_string(err_ptr),
                });
            }
            Ok(())
        }

        fn start_all(&mut self) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            let mut out_ptr: *mut c_char = ptr::null_mut();
            let mut out_len: usize = 0;
            let mut err_ptr: *mut c_char = ptr::null_mut();
            let rc = unsafe {
                dojo_v8_vm_start_all(self.raw, &mut out_ptr, &mut out_len, &mut err_ptr)
            };
            if rc != 0 {
                if !out_ptr.is_null() {
                    unsafe { dojo_v8_free_string(out_ptr) };
                }
                return Err(ScriptVmError::RuntimeFault {
                    path: "<dojo-host>".to_string(),
                    hook: "startAll".to_string(),
                    message: take_c_string(err_ptr),
                });
            }
            Self::parse_mutations("startAll", take_c_bytes_string(out_ptr, out_len))
        }

        fn fixed_update(
            &mut self,
            dt: f32,
            elapsed: f32,
            entities: &[ScriptEntitySnapshot],
            input: &ScriptInputSnapshot,
            triggers: &[ScriptTriggerEvent],
        ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            let ent_json = serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_string());
            let in_json = serde_json::to_string(input).unwrap_or_else(|_| "{}".to_string());
            let trig_json = serde_json::to_string(triggers).unwrap_or_else(|_| "[]".to_string());
            let mut out_ptr: *mut c_char = ptr::null_mut();
            let mut out_len: usize = 0;
            let mut err_ptr: *mut c_char = ptr::null_mut();
            let rc = unsafe {
                dojo_v8_vm_fixed_update(
                    self.raw,
                    dt as f64,
                    elapsed as f64,
                    ent_json.as_ptr() as *const c_char,
                    ent_json.len(),
                    in_json.as_ptr() as *const c_char,
                    in_json.len(),
                    trig_json.as_ptr() as *const c_char,
                    trig_json.len(),
                    &mut out_ptr,
                    &mut out_len,
                    &mut err_ptr,
                )
            };
            if rc != 0 {
                if !out_ptr.is_null() {
                    unsafe { dojo_v8_free_string(out_ptr) };
                }
                return Err(ScriptVmError::RuntimeFault {
                    path: "<dojo-host>".to_string(),
                    hook: "fixedUpdate".to_string(),
                    message: take_c_string(err_ptr),
                });
            }
            Self::parse_mutations("fixedUpdate", take_c_bytes_string(out_ptr, out_len))
        }

        fn update(
            &mut self,
            dt: f32,
            elapsed: f32,
            entities: &[ScriptEntitySnapshot],
            input: &ScriptInputSnapshot,
        ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            let ent_json = serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_string());
            let in_json = serde_json::to_string(input).unwrap_or_else(|_| "{}".to_string());
            let mut out_ptr: *mut c_char = ptr::null_mut();
            let mut out_len: usize = 0;
            let mut err_ptr: *mut c_char = ptr::null_mut();
            let rc = unsafe {
                dojo_v8_vm_update(
                    self.raw,
                    dt as f64,
                    elapsed as f64,
                    ent_json.as_ptr() as *const c_char,
                    ent_json.len(),
                    in_json.as_ptr() as *const c_char,
                    in_json.len(),
                    &mut out_ptr,
                    &mut out_len,
                    &mut err_ptr,
                )
            };
            if rc != 0 {
                if !out_ptr.is_null() {
                    unsafe { dojo_v8_free_string(out_ptr) };
                }
                return Err(ScriptVmError::RuntimeFault {
                    path: "<dojo-host>".to_string(),
                    hook: "update".to_string(),
                    message: take_c_string(err_ptr),
                });
            }
            Self::parse_mutations("update", take_c_bytes_string(out_ptr, out_len))
        }

        fn dispose(&mut self) {
            if !self.raw.is_null() {
                unsafe { dojo_v8_vm_dispose(self.raw) };
            }
        }
    }
}

#[cfg(all(
    feature = "v8-engine",
    not(all(feature = "v8-android", target_os = "android"))
))]
mod imp {
    use super::*;
    use dojo_schema::{PhysicsQueryRequest, PhysicsQueryResponse};
    use dojo_script_abi::host_js::DOJO_SCRIPT_HOST_JS;
    use std::ffi::c_void;
    use std::sync::{Arc, Once, RwLock};

    static V8_INIT: Once = Once::new();

    fn ensure_v8_initialized() {
        V8_INIT.call_once(|| {
            let platform = v8::new_default_platform(0, false).make_shared();
            v8::V8::initialize_platform(platform);
            v8::V8::initialize();
        });
    }

    struct DesktopHostState {
        physics_handler: RwLock<Option<PhysicsQueryHandler>>,
        bone_pose_handler: RwLock<Option<BonePoseQueryHandler>>,
    }

    pub struct V8ScriptVm {
        isolate: v8::OwnedIsolate,
        context: v8::Global<v8::Context>,
        host_obj: v8::Global<v8::Object>,
        fn_mount: v8::Global<v8::Function>,
        fn_start_all: v8::Global<v8::Function>,
        fn_fixed_update: v8::Global<v8::Function>,
        fn_update: v8::Global<v8::Function>,
        fn_dispose: v8::Global<v8::Function>,
        cb_state: Arc<DesktopHostState>,
        cb_raw: *const DesktopHostState,
    }

    // SAFETY: `V8ScriptVm` is strictly owned by `PieRuntimeState` and only accessed from one
    // simulation thread at a time (`&mut self`).
    unsafe impl Send for V8ScriptVm {}

    impl Drop for V8ScriptVm {
        fn drop(&mut self) {
            if !self.cb_raw.is_null() {
                unsafe {
                    drop(Arc::from_raw(self.cb_raw));
                }
                self.cb_raw = std::ptr::null();
            }
        }
    }

    impl V8ScriptVm {
        pub fn new() -> Result<Self, ScriptVmError> {
            ensure_v8_initialized();
            let cb_state = Arc::new(DesktopHostState {
                physics_handler: RwLock::new(None),
                bone_pose_handler: RwLock::new(None),
            });
            let cb_raw = Arc::into_raw(Arc::clone(&cb_state));
            let mut isolate = v8::Isolate::new(v8::CreateParams::default());

            let (context, host_obj, fn_mount, fn_start_all, fn_fixed_update, fn_update, fn_dispose) = {
                let handle_scope = &mut v8::HandleScope::new(&mut isolate);
                let global_tmpl = v8::ObjectTemplate::new(handle_scope);
                let ext = v8::External::new(handle_scope, cb_raw as *mut c_void);

                let has_phys_key = v8::String::new(handle_scope, "__dojoHasPhysics").unwrap();
                let has_phys_fn = v8::FunctionTemplate::builder(
                    |scope: &mut v8::HandleScope,
                     args: v8::FunctionCallbackArguments,
                     mut rv: v8::ReturnValue| {
                        let ptr = v8::Local::<v8::External>::try_from(args.data())
                            .map(|e| e.value() as *const DesktopHostState)
                            .unwrap_or(std::ptr::null());
                        let has = if !ptr.is_null() {
                            unsafe { &*ptr }
                                .physics_handler
                                .read()
                                .map(|g| g.is_some())
                                .unwrap_or(false)
                        } else {
                            false
                        };
                        rv.set(v8::Boolean::new(scope, has).into());
                    },
                )
                .data(ext.into())
                .build(handle_scope);
                global_tmpl.set(has_phys_key.into(), has_phys_fn.into());

                let phys_q_key = v8::String::new(handle_scope, "__dojoPhysicsQuery").unwrap();
                let phys_q_fn = v8::FunctionTemplate::builder(
                    |scope: &mut v8::HandleScope,
                     args: v8::FunctionCallbackArguments,
                     mut rv: v8::ReturnValue| {
                        let ptr = v8::Local::<v8::External>::try_from(args.data())
                            .map(|e| e.value() as *const DesktopHostState)
                            .unwrap_or(std::ptr::null());
                        let req_str = args
                            .get(0)
                            .to_string(scope)
                            .map(|s| s.to_rust_string_lossy(scope))
                            .unwrap_or_else(|| "{}".to_string());
                        let handler = if !ptr.is_null() {
                            unsafe { &*ptr }
                                .physics_handler
                                .read()
                                .ok()
                                .and_then(|g| g.clone())
                        } else {
                            None
                        };
                        let resp_str =
                            match (handler, serde_json::from_str::<PhysicsQueryRequest>(&req_str)) {
                                (Some(h), Ok(req)) => serde_json::to_string(&h(&req))
                                    .unwrap_or_else(|_| "{}".to_string()),
                                _ => serde_json::to_string(&PhysicsQueryResponse::default())
                                    .unwrap_or_else(|_| "{}".to_string()),
                            };
                        let out = v8::String::new(scope, &resp_str).unwrap();
                        rv.set(out.into());
                    },
                )
                .data(ext.into())
                .build(handle_scope);
                global_tmpl.set(phys_q_key.into(), phys_q_fn.into());

                let bone_q_key = v8::String::new(handle_scope, "__dojoBonePoseQuery").unwrap();
                let bone_q_fn = v8::FunctionTemplate::builder(
                    |scope: &mut v8::HandleScope,
                     args: v8::FunctionCallbackArguments,
                     mut rv: v8::ReturnValue| {
                        let ptr = v8::Local::<v8::External>::try_from(args.data())
                            .map(|e| e.value() as *const DesktopHostState)
                            .unwrap_or(std::ptr::null());
                        let handler = if !ptr.is_null() {
                            unsafe { &*ptr }
                                .bone_pose_handler
                                .read()
                                .ok()
                                .and_then(|g| g.clone())
                        } else {
                            None
                        };
                        let Some(h) = handler else {
                            rv.set(v8::null(scope).into());
                            return;
                        };
                        let eid = args
                            .get(0)
                            .to_string(scope)
                            .map(|s| s.to_rust_string_lossy(scope))
                            .unwrap_or_default();
                        let bname = args
                            .get(1)
                            .to_string(scope)
                            .map(|s| s.to_rust_string_lossy(scope))
                            .unwrap_or_default();
                        let has_off = args.length() >= 6 && args.get(5).boolean_value(scope);
                        let off = if has_off {
                            let ox = args.get(2).number_value(scope).unwrap_or(0.0) as f32;
                            let oy = args.get(3).number_value(scope).unwrap_or(0.0) as f32;
                            let oz = args.get(4).number_value(scope).unwrap_or(0.0) as f32;
                            Some([ox, oy, oz])
                        } else {
                            None
                        };
                        if let Some((pos, rot)) = h(&eid, &bname, off) {
                            let json = serde_json::json!({
                                "position": { "x": pos[0], "y": pos[1], "z": pos[2] },
                                "rotation": { "x": rot[0], "y": rot[1], "z": rot[2], "w": rot[3] }
                            })
                            .to_string();
                            let out = v8::String::new(scope, &json).unwrap();
                            rv.set(out.into());
                        } else {
                            rv.set(v8::null(scope).into());
                        }
                    },
                )
                .data(ext.into())
                .build(handle_scope);
                global_tmpl.set(bone_q_key.into(), bone_q_fn.into());

                let ctx = v8::Context::new(
                    handle_scope,
                    v8::ContextOptions {
                        global_template: Some(global_tmpl),
                        ..Default::default()
                    },
                );
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                Self::eval_in_scope(scope, DOJO_SCRIPT_HOST_JS, "<dojo-host>")?;

                let host_key = v8::String::new(scope, "__dojoHost").unwrap();
                let host_val = ctx.global(scope).get(scope, host_key.into()).ok_or_else(|| {
                    ScriptVmError::LoadError {
                        path: "<dojo-host>".to_string(),
                        message: "Missing globalThis.__dojoHost".to_string(),
                    }
                })?;
                let host_local = v8::Local::<v8::Object>::try_from(host_val).map_err(|_| {
                    ScriptVmError::LoadError {
                        path: "<dojo-host>".to_string(),
                        message: "globalThis.__dojoHost is not an object".to_string(),
                    }
                })?;
                let get_fn = |scope: &mut v8::ContextScope<v8::HandleScope>,
                              name: &str|
                 -> Result<v8::Global<v8::Function>, ScriptVmError> {
                    let k = v8::String::new(scope, name).unwrap();
                    let v = host_local.get(scope, k.into()).ok_or_else(|| {
                        ScriptVmError::LoadError {
                            path: "<dojo-host>".to_string(),
                            message: format!("Missing __dojoHost.{name}"),
                        }
                    })?;
                    let f = v8::Local::<v8::Function>::try_from(v).map_err(|_| {
                        ScriptVmError::LoadError {
                            path: "<dojo-host>".to_string(),
                            message: format!("__dojoHost.{name} is not a function"),
                        }
                    })?;
                    Ok(v8::Global::new(scope, f))
                };
                let fn_mount = get_fn(scope, "mount")?;
                let fn_start_all = get_fn(scope, "startAll")?;
                let fn_fixed_update = get_fn(scope, "fixedUpdate")?;
                let fn_update = get_fn(scope, "update")?;
                let fn_dispose = get_fn(scope, "dispose")?;

                (
                    v8::Global::new(scope, ctx),
                    v8::Global::new(scope, host_local),
                    fn_mount,
                    fn_start_all,
                    fn_fixed_update,
                    fn_update,
                    fn_dispose,
                )
            };

            Ok(Self {
                isolate,
                context,
                host_obj,
                fn_mount,
                fn_start_all,
                fn_fixed_update,
                fn_update,
                fn_dispose,
                cb_state,
                cb_raw,
            })
        }

        fn eval_in_scope(
            scope: &mut v8::ContextScope<v8::HandleScope>,
            source: &str,
            origin: &str,
        ) -> Result<String, ScriptVmError> {
            let tc_scope = &mut v8::TryCatch::new(scope);
            let code = v8::String::new(tc_scope, source).ok_or_else(|| {
                ScriptVmError::LoadError {
                    path: origin.to_string(),
                    message: "Failed to allocate V8 source string".to_string(),
                }
            })?;
            let script = v8::Script::compile(tc_scope, code, None).ok_or_else(|| {
                let msg = tc_scope
                    .exception()
                    .and_then(|e| e.to_string(tc_scope))
                    .map(|s| s.to_rust_string_lossy(tc_scope))
                    .unwrap_or_else(|| "V8 compile error".to_string());
                ScriptVmError::LoadError {
                    path: origin.to_string(),
                    message: msg,
                }
            })?;
            let val = script.run(tc_scope).ok_or_else(|| {
                let msg = tc_scope
                    .exception()
                    .and_then(|e| e.to_string(tc_scope))
                    .map(|s| s.to_rust_string_lossy(tc_scope))
                    .unwrap_or_else(|| "V8 runtime error".to_string());
                ScriptVmError::RuntimeFault {
                    path: origin.to_string(),
                    hook: "eval".to_string(),
                    message: msg,
                }
            })?;
            Ok(val
                .to_string(tc_scope)
                .map(|s| s.to_rust_string_lossy(tc_scope))
                .unwrap_or_default())
        }

        fn call_cached_fn_json(
            scope: &mut v8::ContextScope<v8::HandleScope>,
            recv: v8::Local<v8::Object>,
            func: v8::Local<v8::Function>,
            hook: &str,
            args: &[v8::Local<v8::Value>],
        ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            let tc_scope = &mut v8::TryCatch::new(scope);
            let val = func.call(tc_scope, recv.into(), args).ok_or_else(|| {
                let msg = tc_scope
                    .exception()
                    .and_then(|e| e.to_string(tc_scope))
                    .map(|s| s.to_rust_string_lossy(tc_scope))
                    .unwrap_or_else(|| "V8 runtime error".to_string());
                ScriptVmError::RuntimeFault {
                    path: "<dojo-host>".to_string(),
                    hook: hook.to_string(),
                    message: msg,
                }
            })?;
            let raw_json = val
                .to_string(tc_scope)
                .map(|s| s.to_rust_string_lossy(tc_scope))
                .unwrap_or_else(|| "[]".to_string());
            serde_json::from_str(&raw_json).map_err(|e| ScriptVmError::RuntimeFault {
                path: "<dojo-host>".to_string(),
                hook: hook.to_string(),
                message: format!("Failed to parse mutations JSON: {e}"),
            })
        }
    }

    impl ScriptVm for V8ScriptVm {
        fn name(&self) -> &'static str {
            "v8"
        }

        fn set_physics_query_handler(&mut self, handler: Option<PhysicsQueryHandler>) {
            if let Ok(mut guard) = self.cb_state.physics_handler.write() {
                *guard = handler;
            }
        }

        fn set_bone_pose_query_handler(&mut self, handler: Option<BonePoseQueryHandler>) {
            if let Ok(mut guard) = self.cb_state.bone_pose_handler.write() {
                *guard = handler;
            }
        }

        fn load_bundle(&mut self, bundle_js: &str) -> Result<(), ScriptVmError> {
            let handle_scope = &mut v8::HandleScope::new(&mut self.isolate);
            let ctx = v8::Local::new(handle_scope, &self.context);
            let scope = &mut v8::ContextScope::new(handle_scope, ctx);
            let _ = Self::eval_in_scope(scope, bundle_js, "<script-bundle>")?;
            Ok(())
        }

        fn mount_scripts(
            &mut self,
            entities: &[ScriptEntitySnapshot],
            mounts: &[MountedScriptSpec],
        ) -> Result<(), ScriptVmError> {
            let ent_json = serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_string());
            let mount_json = serde_json::to_string(mounts).unwrap_or_else(|_| "[]".to_string());
            let handle_scope = &mut v8::HandleScope::new(&mut self.isolate);
            let ctx = v8::Local::new(handle_scope, &self.context);
            let recv = v8::Local::new(handle_scope, &self.host_obj);
            let func = v8::Local::new(handle_scope, &self.fn_mount);
            let scope = &mut v8::ContextScope::new(handle_scope, ctx);
            let a0 = v8::String::new(scope, &ent_json).unwrap().into();
            let a1 = v8::String::new(scope, &mount_json).unwrap().into();
            let tc_scope = &mut v8::TryCatch::new(scope);
            func.call(tc_scope, recv.into(), &[a0, a1]).ok_or_else(|| {
                let msg = tc_scope
                    .exception()
                    .and_then(|e| e.to_string(tc_scope))
                    .map(|s| s.to_rust_string_lossy(tc_scope))
                    .unwrap_or_else(|| "V8 mount error".to_string());
                ScriptVmError::RuntimeFault {
                    path: "<dojo-host>".to_string(),
                    hook: "mount".to_string(),
                    message: msg,
                }
            })?;
            Ok(())
        }

        fn start_all(&mut self) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            let handle_scope = &mut v8::HandleScope::new(&mut self.isolate);
            let ctx = v8::Local::new(handle_scope, &self.context);
            let recv = v8::Local::new(handle_scope, &self.host_obj);
            let func = v8::Local::new(handle_scope, &self.fn_start_all);
            let scope = &mut v8::ContextScope::new(handle_scope, ctx);
            Self::call_cached_fn_json(scope, recv, func, "startAll", &[])
        }

        fn fixed_update(
            &mut self,
            dt: f32,
            elapsed: f32,
            entities: &[ScriptEntitySnapshot],
            input: &ScriptInputSnapshot,
            triggers: &[ScriptTriggerEvent],
        ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            let ent_json = serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_string());
            let in_json = serde_json::to_string(input).unwrap_or_else(|_| "{}".to_string());
            let trig_json = serde_json::to_string(triggers).unwrap_or_else(|_| "[]".to_string());
            let handle_scope = &mut v8::HandleScope::new(&mut self.isolate);
            let ctx = v8::Local::new(handle_scope, &self.context);
            let recv = v8::Local::new(handle_scope, &self.host_obj);
            let func = v8::Local::new(handle_scope, &self.fn_fixed_update);
            let scope = &mut v8::ContextScope::new(handle_scope, ctx);
            let args: [v8::Local<v8::Value>; 5] = [
                v8::Number::new(scope, dt as f64).into(),
                v8::Number::new(scope, elapsed as f64).into(),
                v8::String::new(scope, &ent_json).unwrap().into(),
                v8::String::new(scope, &in_json).unwrap().into(),
                v8::String::new(scope, &trig_json).unwrap().into(),
            ];
            Self::call_cached_fn_json(scope, recv, func, "fixedUpdate", &args)
        }

        fn update(
            &mut self,
            dt: f32,
            elapsed: f32,
            entities: &[ScriptEntitySnapshot],
            input: &ScriptInputSnapshot,
        ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            let ent_json = serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_string());
            let in_json = serde_json::to_string(input).unwrap_or_else(|_| "{}".to_string());
            let handle_scope = &mut v8::HandleScope::new(&mut self.isolate);
            let ctx = v8::Local::new(handle_scope, &self.context);
            let recv = v8::Local::new(handle_scope, &self.host_obj);
            let func = v8::Local::new(handle_scope, &self.fn_update);
            let scope = &mut v8::ContextScope::new(handle_scope, ctx);
            let args: [v8::Local<v8::Value>; 4] = [
                v8::Number::new(scope, dt as f64).into(),
                v8::Number::new(scope, elapsed as f64).into(),
                v8::String::new(scope, &ent_json).unwrap().into(),
                v8::String::new(scope, &in_json).unwrap().into(),
            ];
            Self::call_cached_fn_json(scope, recv, func, "update", &args)
        }

        fn dispose(&mut self) {
            let handle_scope = &mut v8::HandleScope::new(&mut self.isolate);
            let ctx = v8::Local::new(handle_scope, &self.context);
            let recv = v8::Local::new(handle_scope, &self.host_obj);
            let func = v8::Local::new(handle_scope, &self.fn_dispose);
            let scope = &mut v8::ContextScope::new(handle_scope, ctx);
            let _ = func.call(scope, recv.into(), &[]);
        }
    }
}

#[cfg(not(any(
    feature = "v8-engine",
    all(feature = "v8-android", target_os = "android")
)))]
mod imp {
    use super::*;

    pub struct V8ScriptVm {
        _private: (),
    }

    impl V8ScriptVm {
        pub fn new() -> Result<Self, ScriptVmError> {
            Err(ScriptVmError::BackendUnavailable(
                "Build with `--features dojo-script-v8/v8-android` (Android) or `--features dojo-script-v8/v8-engine` (Desktop) to enable V8 JIT; use QuickJsScriptVm for lightweight/no-JIT builds."
                    .to_string(),
            ))
        }
    }

    impl ScriptVm for V8ScriptVm {
        fn name(&self) -> &'static str {
            "v8"
        }

        fn load_bundle(&mut self, _bundle_js: &str) -> Result<(), ScriptVmError> {
            Err(ScriptVmError::BackendUnavailable("v8 not enabled".into()))
        }

        fn mount_scripts(
            &mut self,
            _entities: &[ScriptEntitySnapshot],
            _mounts: &[MountedScriptSpec],
        ) -> Result<(), ScriptVmError> {
            Err(ScriptVmError::BackendUnavailable("v8 not enabled".into()))
        }

        fn start_all(&mut self) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            Err(ScriptVmError::BackendUnavailable("v8 not enabled".into()))
        }

        fn fixed_update(
            &mut self,
            _dt: f32,
            _elapsed: f32,
            _entities: &[ScriptEntitySnapshot],
            _input: &ScriptInputSnapshot,
            _triggers: &[ScriptTriggerEvent],
        ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            Err(ScriptVmError::BackendUnavailable("v8 not enabled".into()))
        }

        fn update(
            &mut self,
            _dt: f32,
            _elapsed: f32,
            _entities: &[ScriptEntitySnapshot],
            _input: &ScriptInputSnapshot,
        ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            Err(ScriptVmError::BackendUnavailable("v8 not enabled".into()))
        }

        fn dispose(&mut self) {}
    }
}

pub use imp::V8ScriptVm;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v8_feature_gate_reports_clean_status() {
        if is_v8_enabled() {
            let vm = V8ScriptVm::new().expect("v8 init");
            assert!(vm.name().starts_with("v8"));
        } else {
            let err = V8ScriptVm::new().err().expect("expected BackendUnavailable");
            assert!(matches!(err, ScriptVmError::BackendUnavailable(_)));
        }
    }
}
