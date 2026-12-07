//! Desktop high-performance V8 ScriptVm backend (`v8` crate).
//!
//! Default builds keep `v8-engine` disabled so local iteration stays fast with zero V8 download,
//! while `--features dojo-script-v8/v8-engine` activates the full V8 `ScriptVm` implementation
//! matching `QuickJsScriptVm` 1:1 via `DOJO_SCRIPT_HOST_JS`.

use dojo_script_abi::{
    MountedScriptSpec, ScriptEntitySnapshot, ScriptInputSnapshot, ScriptTriggerEvent, ScriptVm,
    ScriptVmError, ScriptWorldMutation,
};

/// Returns `true` when compiled with the `v8-engine` feature enabled.
pub const fn is_v8_enabled() -> bool {
    cfg!(feature = "v8-engine")
}

#[cfg(feature = "v8-engine")]
mod imp {
    use super::*;
    use dojo_script_abi::host_js::DOJO_SCRIPT_HOST_JS;
    use std::sync::Once;

    static V8_INIT: Once = Once::new();

    fn ensure_v8_initialized() {
        V8_INIT.call_once(|| {
            let platform = v8::new_default_platform(0, false).make_shared();
            v8::V8::initialize_platform(platform);
            v8::V8::initialize();
        });
    }

    pub struct V8ScriptVm {
        isolate: v8::OwnedIsolate,
        context: v8::Global<v8::Context>,
    }

    // SAFETY: `V8ScriptVm` is strictly owned by `PieRuntimeState` and only accessed from one
    // simulation thread at a time (`&mut self`).
    unsafe impl Send for V8ScriptVm {}

    impl V8ScriptVm {
        pub fn new() -> Result<Self, ScriptVmError> {
            ensure_v8_initialized();
            let mut isolate = v8::Isolate::new(v8::CreateParams::default());
            let global_ctx = {
                let handle_scope = &mut v8::HandleScope::new(&mut isolate);
                let ctx = v8::Context::new(handle_scope, Default::default());
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                Self::eval_in_scope(scope, DOJO_SCRIPT_HOST_JS, "<dojo-host>")?;
                v8::Global::new(scope, ctx)
            };
            Ok(Self {
                isolate,
                context: global_ctx,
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

        fn call_host_json(
            &mut self,
            method: &str,
            args_js: &str,
        ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            let snippet = format!("globalThis.__dojoHost.{method}({args_js})");
            let raw_json = {
                let handle_scope = &mut v8::HandleScope::new(&mut self.isolate);
                let ctx = v8::Local::new(handle_scope, &self.context);
                let scope = &mut v8::ContextScope::new(handle_scope, ctx);
                Self::eval_in_scope(scope, &snippet, "<dojo-host>")?
            };
            serde_json::from_str(&raw_json).map_err(|e| ScriptVmError::RuntimeFault {
                path: "<dojo-host>".to_string(),
                hook: method.to_string(),
                message: format!("Failed to parse mutations JSON: {e}"),
            })
        }
    }

    impl ScriptVm for V8ScriptVm {
        fn name(&self) -> &'static str {
            "v8"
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
            let ent_lit = serde_json::to_string(&ent_json).unwrap_or_else(|_| "\"[]\"".to_string());
            let mount_lit =
                serde_json::to_string(&mount_json).unwrap_or_else(|_| "\"[]\"".to_string());
            let snippet = format!("globalThis.__dojoHost.mount({ent_lit}, {mount_lit})");
            let handle_scope = &mut v8::HandleScope::new(&mut self.isolate);
            let ctx = v8::Local::new(handle_scope, &self.context);
            let scope = &mut v8::ContextScope::new(handle_scope, ctx);
            let _ = Self::eval_in_scope(scope, &snippet, "<dojo-host>")?;
            Ok(())
        }

        fn start_all(&mut self) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            self.call_host_json("startAll", "")
        }

        fn fixed_update(
            &mut self,
            dt: f32,
            elapsed: f32,
            entities: &[ScriptEntitySnapshot],
            input: &ScriptInputSnapshot,
            triggers: &[ScriptTriggerEvent],
        ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            let ent_lit = serde_json::to_string(
                &serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_string()),
            )
            .unwrap_or_else(|_| "\"[]\"".to_string());
            let in_lit = serde_json::to_string(
                &serde_json::to_string(input).unwrap_or_else(|_| "{}".to_string()),
            )
            .unwrap_or_else(|_| "\"{}\"".to_string());
            let trig_lit = serde_json::to_string(
                &serde_json::to_string(triggers).unwrap_or_else(|_| "[]".to_string()),
            )
            .unwrap_or_else(|_| "\"[]\"".to_string());
            self.call_host_json(
                "fixedUpdate",
                &format!("{dt}, {elapsed}, {ent_lit}, {in_lit}, {trig_lit}"),
            )
        }

        fn update(
            &mut self,
            dt: f32,
            elapsed: f32,
            entities: &[ScriptEntitySnapshot],
            input: &ScriptInputSnapshot,
        ) -> Result<Vec<ScriptWorldMutation>, ScriptVmError> {
            let ent_lit = serde_json::to_string(
                &serde_json::to_string(entities).unwrap_or_else(|_| "[]".to_string()),
            )
            .unwrap_or_else(|_| "\"[]\"".to_string());
            let in_lit = serde_json::to_string(
                &serde_json::to_string(input).unwrap_or_else(|_| "{}".to_string()),
            )
            .unwrap_or_else(|_| "\"{}\"".to_string());
            self.call_host_json("update", &format!("{dt}, {elapsed}, {ent_lit}, {in_lit}"))
        }

        fn dispose(&mut self) {
            let handle_scope = &mut v8::HandleScope::new(&mut self.isolate);
            let ctx = v8::Local::new(handle_scope, &self.context);
            let scope = &mut v8::ContextScope::new(handle_scope, ctx);
            let _ = Self::eval_in_scope(scope, "globalThis.__dojoHost.dispose()", "<dojo-host>");
        }
    }
}

#[cfg(not(feature = "v8-engine"))]
mod imp {
    use super::*;

    pub struct V8ScriptVm {
        _private: (),
    }

    impl V8ScriptVm {
        pub fn new() -> Result<Self, ScriptVmError> {
            Err(ScriptVmError::BackendUnavailable(
                "Build with `--features dojo-script-v8/v8-engine` to enable embedded V8; use QuickJsScriptVm for lightweight/no-JIT builds."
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
            assert_eq!(vm.name(), "v8");
        } else {
            let err = V8ScriptVm::new().err().expect("expected BackendUnavailable");
            assert!(matches!(err, ScriptVmError::BackendUnavailable(_)));
        }
    }
}
