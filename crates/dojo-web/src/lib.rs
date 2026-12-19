//! Browser WASM entry point (`wasm-bindgen`) mounting Dojo's Rust/Bevy kernel into React `<canvas>`.

mod damage_staging;
mod surface_staging;
#[cfg(target_arch = "wasm32")]
mod diagnostics;
#[cfg(target_arch = "wasm32")]
mod perf_trace;
#[cfg(target_arch = "wasm32")]
mod pipeline_budget;
#[cfg(target_arch = "wasm32")]
mod stat_unit;
#[cfg(target_arch = "wasm32")]
mod startup;

#[cfg(target_arch = "wasm32")]
mod web_app {
    use bevy::{
        asset::{
            io::{
                wasm::HttpWasmAssetReader, AssetReader, AssetReaderError, AssetSourceBuilder,
                AssetSourceId, PathStream, Reader, VecReader,
            },
            AssetMetaCheck, AssetPlugin,
        },
        ecs as bevy_ecs,
        prelude::*,
        window::{PrimaryWindow, WindowEvent, WindowResizeConstraints, WindowResized, WindowResolution},
        winit::{UpdateMode, WinitSettings},
    };
    use dojo_anim::DanimClip;
    use dojo_physics::PhysicsWorld;
    use dojo_runtime::{
        hit_test_gizmo, sample_ground_record_in_place, unpack_damage_staging_record,
        unpack_surface_burst_record, unpack_surface_delta_record, AssetPreviewWorld,
        DojoRuntimeConfig, DojoRuntimePlugin, GizmoHitSnapshot, MotionAssetBank,
        PendingDamageNumberSpawns, PendingSurfaceFieldWrites, PieBonePoseCache, PieWorldSlot,
        PrefabDocCache, QueuedDamageNumberSpawn, RuntimeCommandQueue, RuntimeEventQueue,
        RuntimeGizmoState, RuntimeModelAssetCache, SurfaceBurstEvent, SurfaceCellDelta,
        TelemetryBuffer, VfxRenderSystemState, WebInputState,
    };
    use dojo_schema::{
        PhysicsQueryRequest, PhysicsQueryResponse, RuntimeCommand, RuntimeEvent, SceneDocument,
        ViewportInputFrame, TELEMETRY_SLOT_COUNT,
    };
    use dojo_vfx_sim::VfxDocument;
    use std::cell::RefCell;
    use std::collections::{HashMap, HashSet, VecDeque};
    use std::path::Path;
    use std::sync::{Arc, RwLock, Weak};
    use wasm_bindgen::prelude::*;

    enum InboundJsonAsset {
        Prefab(String, SceneDocument),
        Vfx(String, VfxDocument),
        MmChooser(String, String),
        MmDatabase(String, String),
        MmNormSet(String, String),
        MmSchema(String, String),
        AnimBlueprint(String, String),
    }

    struct WebBridgeState {
        inbound_commands: VecDeque<RuntimeCommand>,
        inbound_damage_spawns: Vec<QueuedDamageNumberSpawn>,
        inbound_surface_configure: Option<f32>,
        inbound_surface_clear: bool,
        inbound_surface_deltas: Vec<(u64, SurfaceCellDelta)>,
        inbound_surface_bursts: Vec<(u64, SurfaceBurstEvent)>,
        inbound_json_assets: Vec<InboundJsonAsset>,
        inbound_danim: Vec<(String, Arc<DanimClip>)>,
        inbound_mm_commits: Vec<String>,
        inbound_input: Option<ViewportInputFrame>,
        preloaded_assets: HashMap<String, Vec<u8>>,
        loaded_model_keys: HashSet<String>,
        outbound_events: VecDeque<RuntimeEvent>,
        shared_telemetry: [f32; TELEMETRY_SLOT_COUNT],
        shared_gizmo_snapshot: GizmoHitSnapshot,
        shared_hud_hit: dojo_runtime::player_hud::SharedHudHitLayout,
        pie_physics: Option<Weak<RwLock<PhysicsWorld>>>,
        pie_bone_poses: Option<Weak<RwLock<PieBonePoseCache>>>,
        pending_resize: Option<(f32, f32)>,
        viewport_css_size: Option<(f32, f32)>,
    }

    impl Default for WebBridgeState {
        fn default() -> Self {
            Self {
                inbound_commands: VecDeque::new(),
                inbound_damage_spawns: Vec::with_capacity(256),
                inbound_surface_configure: None,
                inbound_surface_clear: false,
                inbound_surface_deltas: Vec::with_capacity(256),
                inbound_surface_bursts: Vec::with_capacity(64),
                inbound_json_assets: Vec::new(),
                inbound_danim: Vec::new(),
                inbound_mm_commits: Vec::new(),
                inbound_input: None,
                preloaded_assets: HashMap::new(),
                loaded_model_keys: HashSet::new(),
                outbound_events: VecDeque::new(),
                shared_telemetry: [0.0; TELEMETRY_SLOT_COUNT],
                shared_gizmo_snapshot: GizmoHitSnapshot::default(),
                shared_hud_hit: dojo_runtime::player_hud::SharedHudHitLayout::default(),
                pie_physics: None,
                pie_bone_poses: None,
                pending_resize: None,
                viewport_css_size: None,
            }
        }
    }

    thread_local! {
        static BRIDGE: RefCell<WebBridgeState> = RefCell::new(WebBridgeState::default());
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_version() -> String {
        env!("CARGO_PKG_VERSION").to_string()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_build_info() -> String {
        let profile = if cfg!(debug_assertions) {
            "dev"
        } else if option_env!("DOJO_WASM_PROFILE") == Some("profiling") {
            "profiling"
        } else {
            "release"
        };
        let perf_trace = cfg!(feature = "perf-trace");
        let simd128 = cfg!(target_feature = "simd128");
        let mode = match (profile, perf_trace) {
            ("dev", true) => "dev-trace",
            ("dev", false) => "dev",
            ("profiling", _) => "profile",
            (_, true) => "trace",
            (_, false) => "release",
        };
        format!(
            r#"{{"mode":"{mode}","profile":"{profile}","perfTrace":{perf_trace},"simd128":{simd128},"version":"{}"}}"#,
            env!("CARGO_PKG_VERSION")
        )
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_gizmo_hit_test(ndc_x: f32, ndc_y: f32) -> String {
        BRIDGE.with(|cell| {
            let state = cell.borrow();
            hit_test_gizmo(&state.shared_gizmo_snapshot, ndc_x, ndc_y)
                .map(|a| a.as_str().to_string())
                .unwrap_or_default()
        })
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_physics_query(query_json: &str) -> String {
        let Ok(req) = serde_json::from_str::<PhysicsQueryRequest>(query_json) else {
            return r#"{"hits":[]}"#.to_string();
        };
        let weak = BRIDGE.with(|cell| cell.borrow().pie_physics.clone());
        let Some(phys_arc) = weak.and_then(|w| w.upgrade()) else {
            return r#"{"hits":[]}"#.to_string();
        };
        let resp = match phys_arc.try_read() {
            Ok(phys) => phys.execute_query(&req),
            Err(_) => PhysicsQueryResponse::default(),
        };
        serde_json::to_string(&resp).unwrap_or_else(|_| r#"{"hits":[]}"#.to_string())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_query_bone_pose(
        entity_id: &str,
        bone_name: &str,
        ox: f32,
        oy: f32,
        oz: f32,
    ) -> String {
        let weak = BRIDGE.with(|cell| cell.borrow().pie_bone_poses.clone());
        let Some(cache_arc) = weak.and_then(|w| w.upgrade()) else {
            return "null".to_string();
        };
        let pos_opt = match cache_arc.try_read() {
            Ok(cache) => cache.query_bone_world_pos(entity_id, bone_name, [ox, oy, oz]),
            Err(_) => None,
        };
        match pos_opt {
            Some(p) => serde_json::to_string(&p).unwrap_or_else(|_| "null".to_string()),
            None => "null".to_string(),
        }
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_query_bone_transform(
        entity_id: &str,
        bone_name: &str,
        ox: f32,
        oy: f32,
        oz: f32,
    ) -> String {
        let weak = BRIDGE.with(|cell| cell.borrow().pie_bone_poses.clone());
        let Some(cache_arc) = weak.and_then(|w| w.upgrade()) else {
            return "null".to_string();
        };
        let pose_opt = match cache_arc.try_read() {
            Ok(cache) => cache.query_bone_world_pose_with_offset(entity_id, bone_name, [ox, oy, oz]),
            Err(_) => None,
        };
        match pose_opt {
            Some((position, rotation)) => serde_json::to_string(&serde_json::json!({
                "position": position,
                "rotation": rotation,
            }))
            .unwrap_or_else(|_| "null".to_string()),
            None => "null".to_string(),
        }
    }

    fn normalize_preloaded_key(raw: &str) -> String {
        RuntimeModelAssetCache::normalize_key(raw)
    }

    /// Preloads raw asset bytes (such as `.glb` models prefetched in parallel with WASM boot or
    /// already read by JS editors) into an in-memory map consumed directly by Bevy's `AssetReader`.
    #[wasm_bindgen]
    pub fn dojo_wasm_preload_asset_bytes(rel_path: &str, bytes: &[u8]) {
        let key = normalize_preloaded_key(rel_path);
        if key.is_empty() || bytes.is_empty() {
            return;
        }
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();
            if state.loaded_model_keys.contains(&key) {
                return;
            }
            state.preloaded_assets.insert(key, bytes.to_vec());
        });
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_evict_preloaded_asset(rel_path: &str) {
        let key = normalize_preloaded_key(rel_path);
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();
            if key.is_empty() {
                state.preloaded_assets.clear();
                state.loaded_model_keys.clear();
            } else {
                state.preloaded_assets.remove(&key);
                state.loaded_model_keys.remove(&key);
            }
        });
    }

    /// Custom Bevy `AssetReader` for WASM that serves JS-prefetched asset bytes from memory with
    /// zero extra HTTP round-trips and falls back to `HttpWasmAssetReader` for all other assets.
    struct PreloadedWasmAssetReader {
        inner: HttpWasmAssetReader,
    }

    impl AssetReader for PreloadedWasmAssetReader {
        async fn read<'a>(&'a self, path: &'a Path) -> Result<impl Reader + 'a, AssetReaderError> {
            let _pending = crate::startup::AssetRead::begin();
            let key = normalize_preloaded_key(&path.to_string_lossy());
            let preloaded = BRIDGE.with(|cell| cell.borrow_mut().preloaded_assets.remove(&key));
            if let Some(bytes) = preloaded {
                let reader: Box<dyn Reader + 'a> = Box::new(VecReader::new(bytes));
                return Ok(reader);
            }
            let inner = self.inner.read(path).await.map_err(|error| {
                if !(matches!(error, AssetReaderError::NotFound(_)) && path.to_string_lossy().ends_with(".dmesh.json")) {
                    crate::startup::fail(format!("{}: {error}", path.display()));
                }
                error
            })?;
            let reader: Box<dyn Reader + 'a> = Box::new(inner);
            Ok(reader)
        }

        async fn read_meta<'a>(
            &'a self,
            path: &'a Path,
        ) -> Result<impl Reader + 'a, AssetReaderError> {
            self.inner.read_meta(path).await
        }

        async fn read_directory<'a>(
            &'a self,
            path: &'a Path,
        ) -> Result<Box<PathStream>, AssetReaderError> {
            self.inner.read_directory(path).await
        }

        async fn is_directory<'a>(&'a self, path: &'a Path) -> Result<bool, AssetReaderError> {
            self.inner.is_directory(path).await
        }
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_validate_wesl(source: &str) -> String {
        source.parse::<wesl::syntax::TranslationUnit>().err().map(|e| e.to_string()).unwrap_or_default()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_seed_wgsl_cache(entries_json: &str) -> u32 {
        let Ok(entries) = serde_json::from_str::<Vec<bevy::shader::wgsl_cache::CachedWgslEntry>>(entries_json) else {
            return 0;
        };
        bevy::shader::wgsl_cache::seed_entries(entries) as u32
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_drain_wgsl_cache() -> String {
        let entries = bevy::shader::wgsl_cache::drain_new_entries();
        if entries.is_empty() {
            return String::new();
        }
        serde_json::to_string(&entries).unwrap_or_default()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_wgsl_cache_stats() -> String {
        serde_json::to_string(&bevy::shader::wgsl_cache::stats()).unwrap_or_default()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_register_json_asset(
        kind: &str,
        rel_path: &str,
        json: &str,
    ) -> Result<(), JsValue> {
        let item = match kind {
            "prefab" => {
                let doc: SceneDocument = serde_json::from_str(json)
                    .map_err(|e| JsValue::from_str(&format!("Invalid prefab JSON: {e}")))?;
                InboundJsonAsset::Prefab(rel_path.to_string(), doc)
            }
            "vfx" => {
                let doc: VfxDocument = serde_json::from_str(json)
                    .map_err(|e| JsValue::from_str(&format!("Invalid VFX JSON: {e}")))?;
                InboundJsonAsset::Vfx(rel_path.to_string(), doc)
            }
            "mm_chooser" => InboundJsonAsset::MmChooser(rel_path.to_string(), json.to_string()),
            "mm_database" => InboundJsonAsset::MmDatabase(rel_path.to_string(), json.to_string()),
            "mm_norm_set" => InboundJsonAsset::MmNormSet(rel_path.to_string(), json.to_string()),
            "mm_schema" => InboundJsonAsset::MmSchema(rel_path.to_string(), json.to_string()),
            "anim_blueprint" => {
                InboundJsonAsset::AnimBlueprint(rel_path.to_string(), json.to_string())
            }
            other => {
                return Err(JsValue::from_str(&format!(
                    "Unknown JSON asset kind '{other}'"
                )));
            }
        };
        BRIDGE.with(|cell| {
            cell.borrow_mut().inbound_json_assets.push(item);
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_register_danim(rel_path: &str, bytes: &[u8]) -> Result<(), JsValue> {
        if bytes.len() < 16 {
            return Err(JsValue::from_str("Invalid .danim buffer (too short)"));
        }
        // Decode immediately into Arc<DanimClip> and drop raw bytes so WASM RAM stays compact across 717 clips
        let clip = DanimClip::decode(bytes)
            .map_err(|e| JsValue::from_str(&format!("Invalid .danim '{rel_path}': {e}")))?;
        BRIDGE.with(|cell| {
            cell.borrow_mut()
                .inbound_danim
                .push((rel_path.to_string(), Arc::new(clip)));
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_commit_mm_source(source_path: &str) -> Result<(), JsValue> {
        BRIDGE.with(|cell| {
            cell.borrow_mut()
                .inbound_mm_commits
                .push(source_path.to_string());
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_damage_staging_ptr() -> u32 {
        crate::damage_staging::staging_ptr() as usize as u32
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_damage_staging_cap() -> u32 {
        crate::damage_staging::staging_cap()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_damage_commit(run_id: u32, count: u32) {
        if count == 0 {
            return;
        }
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();
            let clamped = (count as usize).min(crate::damage_staging::DAMAGE_STAGING_CAPACITY);
            state.inbound_damage_spawns.reserve(clamped);
            crate::damage_staging::for_each_staged_record(count, |words| {
                if let Some(spawn) = unpack_damage_staging_record(words) {
                    state.inbound_damage_spawns.push(QueuedDamageNumberSpawn {
                        run_id: Some(run_id),
                        spawn,
                    });
                }
            });
        });
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_surface_configure(cell_size: f32) {
        if !cell_size.is_finite() || cell_size <= 0.0 {
            return;
        }
        BRIDGE.with(|cell| {
            cell.borrow_mut().inbound_surface_configure = Some(cell_size);
        });
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_surface_clear() {
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();
            state.inbound_surface_clear = true;
            state.inbound_surface_deltas.clear();
            state.inbound_surface_bursts.clear();
        });
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_surface_delta_ptr() -> *mut u32 {
        crate::surface_staging::delta_staging_ptr()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_surface_delta_cap() -> u32 {
        crate::surface_staging::delta_staging_cap()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_surface_delta_commit(run_id: u64, count: u32) {
        if count == 0 {
            return;
        }
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();
            let clamped = (count as usize).min(crate::surface_staging::SURFACE_DELTA_CAPACITY);
            state.inbound_surface_deltas.reserve(clamped);
            crate::surface_staging::for_each_staged_delta(count, |words| {
                state
                    .inbound_surface_deltas
                    .push((run_id, unpack_surface_delta_record(words)));
            });
        });
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_surface_burst_ptr() -> *mut u32 {
        crate::surface_staging::burst_staging_ptr()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_surface_burst_cap() -> u32 {
        crate::surface_staging::burst_staging_cap()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_surface_burst_commit(run_id: u64, count: u32) {
        if count == 0 {
            return;
        }
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();
            let clamped = (count as usize).min(crate::surface_staging::SURFACE_BURST_CAPACITY);
            state.inbound_surface_bursts.reserve(clamped);
            crate::surface_staging::for_each_staged_burst(count, |words| {
                state
                    .inbound_surface_bursts
                    .push((run_id, unpack_surface_burst_record(words)));
            });
        });
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_surface_ground_ptr() -> *mut u32 {
        crate::surface_staging::ground_staging_ptr()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_surface_ground_cap() -> u32 {
        crate::surface_staging::ground_staging_cap()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_surface_ground_sample(count: u32) -> u32 {
        if count == 0 {
            return 0;
        }
        let weak = BRIDGE.with(|cell| cell.borrow().pie_physics.clone());
        let Some(phys_arc) = weak.and_then(|w| w.upgrade()) else {
            crate::surface_staging::map_staged_ground_in_place(count, |rec| {
                rec[3] = 0;
            });
            return 0;
        };
        let Ok(phys) = phys_arc.try_read() else {
            crate::surface_staging::map_staged_ground_in_place(count, |rec| {
                rec[3] = 0;
            });
            return 0;
        };
        crate::surface_staging::map_staged_ground_in_place(count, |rec| {
            sample_ground_record_in_place(&phys, rec);
        }) as u32
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_send_command(cmd_json: &str) -> Result<(), JsValue> {
        let cmd: RuntimeCommand = serde_json::from_str(cmd_json)
            .map_err(|e| JsValue::from_str(&format!("Invalid RuntimeCommand JSON: {e}")))?;
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();
            match &cmd {
                RuntimeCommand::ExitPlayMode { .. } => {
                    state.inbound_damage_spawns.clear();
                    state.inbound_surface_configure = None;
                    state.inbound_surface_clear = false;
                    state.inbound_surface_deltas.clear();
                    state.inbound_surface_bursts.clear();
                }
                RuntimeCommand::EnterPlayMode { script_run_id, .. } => {
                    match script_run_id {
                        Some(expected) => state
                            .inbound_damage_spawns
                            .retain(|entry| entry.run_id == Some(*expected)),
                        None => state.inbound_damage_spawns.clear(),
                    }
                    state.inbound_surface_configure = None;
                    state.inbound_surface_clear = false;
                    state.inbound_surface_deltas.clear();
                    state.inbound_surface_bursts.clear();
                }
                _ => {}
            }
            state.inbound_commands.push_back(cmd);
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_set_input(input_json: &str) -> Result<(), JsValue> {
        let mut frame: ViewportInputFrame = serde_json::from_str(input_json)
            .map_err(|e| JsValue::from_str(&format!("Invalid ViewportInputFrame JSON: {e}")))?;
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();
            if let Some(prev) = state.inbound_input.as_ref() {
                // Preserve latched edge-triggered key presses & accumulated camera deltas between RAF ticks
                frame.keys_pressed_mask |= prev.keys_pressed_mask;
                frame.orbit_delta_yaw += prev.orbit_delta_yaw;
                frame.orbit_delta_pitch += prev.orbit_delta_pitch;
                frame.zoom_delta += prev.zoom_delta;
            }
            state.inbound_input = Some(frame);
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_resize(width: f32, height: f32) {
        if width.is_finite() && height.is_finite() && width > 1.0 && height > 1.0 {
            BRIDGE.with(|cell| {
                let mut state = cell.borrow_mut();
                state.pending_resize = Some((width, height));
                state.viewport_css_size = Some((width, height));
            });
        }
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_drain_events() -> String {
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();
            if state.outbound_events.is_empty() {
                return "[]".to_string();
            }
            let drained: Vec<RuntimeEvent> = state.outbound_events.drain(..).collect();
            serde_json::to_string(&drained).unwrap_or_else(|_| "[]".to_string())
        })
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_hit_test_hud(x: f32, y: f32) -> bool {
        if !x.is_finite() || !y.is_finite() {
            return false;
        }
        BRIDGE.with(|cell| cell.borrow().shared_hud_hit.hit_test(x, y))
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_read_telemetry(out: &mut [f32]) {
        BRIDGE.with(|cell| {
            let state = cell.borrow();
            let n = out.len().min(state.shared_telemetry.len());
            out[..n].copy_from_slice(&state.shared_telemetry[..n]);
        });
    }

    // PbrPlugin registers these embedded modules during build. Replace them under their
    // original paths before yielding to the browser asset tasks, so StandardMaterial,
    // material extensions and the depth prepass all resolve the same portable bindings.
    fn install_web_pbr_shaders(app: &mut App) {
        use bevy::asset::io::embedded::EmbeddedAssetRegistry;
        use std::path::Path;
        let registry = app.world().resource::<EmbeddedAssetRegistry>();
        for (name, source) in [
            (
                "pbr_fragment.wesl",
                include_bytes!("shaders/bevy_pbr/pbr_fragment.wesl").as_slice(),
            ),
            (
                "pbr_prepass.wesl",
                include_bytes!("shaders/bevy_pbr/pbr_prepass.wesl").as_slice(),
            ),
            (
                "pbr_prepass_functions.wesl",
                include_bytes!("shaders/bevy_pbr/pbr_prepass_functions.wesl").as_slice(),
            ),
        ] {
            let path = Path::new("bevy_pbr/render").join(name);
            registry.insert_asset(path.clone(), &path, source);
        }
    }

    #[derive(Resource)]
    struct WebDeviceScaleLimit(f32);

    #[wasm_bindgen]
    pub fn dojo_wasm_start(
        canvas_selector: &str,
        assets_base_url: &str,
        max_device_scale: Option<f32>,
    ) {
        crate::diagnostics::install_panic_hook();
        crate::diagnostics::install_web_tracing();

        let selector = canvas_selector.to_string();
        let trimmed_root = assets_base_url.trim().trim_end_matches('/');
        let asset_root = if trimmed_root.is_empty() {
            "assets".to_string()
        } else {
            trimmed_root.to_string()
        };

        crate::pipeline_budget::set_mobile_profile(max_device_scale.is_some());
        let max_device_scale = max_device_scale.unwrap_or(f32::INFINITY);
        let (width, height) = BRIDGE.with_borrow(|state| state.viewport_css_size)
            .unwrap_or((1.0, 1.0));
        // Set the real viewport size before winit creates the canvas surface. A parked
        // canvas starts at 1×1 until React can measure its host.
        let mut resolution = WindowResolution::default();
        if max_device_scale.is_finite() {
            resolution.set_scale_factor_override(Some(max_device_scale));
        }
        resolution.set(width, height);

        let mut app = App::new();
        app.insert_resource(WebDeviceScaleLimit(max_device_scale));
        // Register our preloaded-bytes reader BEFORE DefaultPlugins so AssetPlugin uses it as the
        // default source while falling back transparently to HttpWasmAssetReader.
        let reader_root = asset_root.clone();
        app.register_asset_source(
            AssetSourceId::Default,
            AssetSourceBuilder::new(move || {
                Box::new(PreloadedWasmAssetReader {
                    inner: HttpWasmAssetReader::new(&reader_root),
                })
            }),
        );
        // DOM focus often belongs to React inputs. Keep Web redraws on requestAnimationFrame
        // instead of switching to Bevy's unfocused 60 Hz timer when the canvas blurs.
        app.insert_resource(WinitSettings {
            focused_mode: UpdateMode::Continuous,
            unfocused_mode: UpdateMode::Continuous,
        });
        app.add_plugins(
            DefaultPlugins
                .build()
                .disable::<bevy::log::LogPlugin>()
                .set(WindowPlugin {
                    primary_window: Some(Window {
                        canvas: Some(selector),
                        resolution,
                        resize_constraints: WindowResizeConstraints {
                            min_width: 1.0,
                            min_height: 1.0,
                            ..default()
                        },
                        fit_canvas_to_parent: false,
                        prevent_default_event_handling: false,
                        ..default()
                    }),
                    ..default()
                })
                .set(AssetPlugin {
                    file_path: asset_root,
                    meta_check: AssetMetaCheck::Never,
                    ..default()
                }),
        )
        .add_plugins(install_web_pbr_shaders)
        .add_plugins(DojoRuntimePlugin {
            config: DojoRuntimeConfig {
                accept_native_camera_input: false,
                initial_scene: None,
                auto_enter_play_mode: false,
                script_bundle_js: None,
                script_vm_factory: None,
                motion_bytes_loader: None,
            },
        })
        .add_systems(PreUpdate, pump_js_bridge_inbound)
        .add_systems(PostUpdate, apply_render_scale.before(bevy::camera::CameraUpdateSystems))
        .add_systems(Last, pump_js_bridge_outbound);
        crate::pipeline_budget::install(&mut app);
        crate::stat_unit::install(&mut app);
        crate::startup::install(&mut app);
        if let Some(render_app) = app.get_sub_app_mut(bevy::render::RenderApp) {
            render_app.insert_resource(
                bevy::render::batching::gpu_preprocessing::DisableGpuPreprocessing,
            );
        }

        let shared_hud_hit = app
            .world()
            .resource::<dojo_runtime::player_hud::SharedHudHitLayout>()
            .clone();
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();
            state.shared_hud_hit = shared_hud_hit;
            state.outbound_events.push_back(RuntimeEvent::Ready {
                backend: "wgpu-native".to_string(),
                adapter_name: "WebGPU/WASM".to_string(),
            });
        });

        app.run();
    }

    fn pump_js_bridge_inbound(
        mut cmd_queue: ResMut<RuntimeCommandQueue>,
        mut pending_damage: ResMut<PendingDamageNumberSpawns>,
        mut pending_surface: ResMut<PendingSurfaceFieldWrites>,
        mut prefab_cache: ResMut<PrefabDocCache>,
        mut vfx_state: ResMut<VfxRenderSystemState>,
        mut preview_world: ResMut<AssetPreviewWorld>,
        mut motion_bank: ResMut<MotionAssetBank>,
        mut web_input: ResMut<WebInputState>,
        mut windows: Query<(Entity, &mut Window), With<PrimaryWindow>>,
        mut window_resized: MessageWriter<WindowResized>,
        mut window_event: MessageWriter<WindowEvent>,
    ) {
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();

            for asset in state.inbound_json_assets.drain(..) {
                match asset {
                    InboundJsonAsset::Prefab(k, doc) => {
                        prefab_cache.docs.insert(k, doc);
                    }
                    InboundJsonAsset::Vfx(k, doc) => {
                        preview_world.on_vfx_doc_registered(&k, &doc);
                        vfx_state.register_vfx_doc(k, doc);
                    }
                    InboundJsonAsset::MmChooser(rel, json) => {
                        if let Err(e) = motion_bank.register_chooser_json(&rel, &json) {
                            warn!("Dojo WASM register_json_asset(mm_chooser): {e}");
                        }
                    }
                    InboundJsonAsset::MmDatabase(rel, json) => {
                        if let Err(e) = motion_bank.register_database_json(&rel, &json) {
                            warn!("Dojo WASM register_json_asset(mm_database): {e}");
                        }
                    }
                    InboundJsonAsset::MmNormSet(rel, json) => {
                        if let Err(e) = motion_bank.register_norm_set_json(&rel, &json) {
                            warn!("Dojo WASM register_json_asset(mm_norm_set): {e}");
                        }
                    }
                    InboundJsonAsset::MmSchema(rel, json) => {
                        if let Err(e) = motion_bank.register_schema_json(&rel, &json) {
                            warn!("Dojo WASM register_json_asset(mm_schema): {e}");
                        }
                    }
                    InboundJsonAsset::AnimBlueprint(rel, json) => {
                        if let Err(e) = motion_bank.register_anim_blueprint_json(&rel, &json) {
                            warn!("Dojo WASM register_json_asset(anim_blueprint): {e}");
                        }
                    }
                }
            }

            for (rel, clip) in state.inbound_danim.drain(..) {
                motion_bank.register_danim_clip(&rel, clip);
            }
            for source_path in state.inbound_mm_commits.drain(..) {
                motion_bank.commit_motion_source(&source_path);
            }
            if let Some(frame) = state.inbound_input.take() {
                web_input.apply_frame(frame);
            }
            while let Some(cmd) = state.inbound_commands.pop_front() {
                cmd_queue.pending.push_back(cmd);
            }
            if !state.inbound_damage_spawns.is_empty() {
                pending_damage
                    .entries
                    .extend(state.inbound_damage_spawns.drain(..));
            }
            if let Some(cell_size) = state.inbound_surface_configure.take() {
                pending_surface.configure_cell_size = Some(cell_size);
            }
            if state.inbound_surface_clear {
                state.inbound_surface_clear = false;
                pending_surface.clear_requested = true;
                pending_surface.deltas.clear();
                pending_surface.bursts.clear();
            }
            if !state.inbound_surface_deltas.is_empty() {
                pending_surface
                    .deltas
                    .extend(state.inbound_surface_deltas.drain(..));
            }
            if !state.inbound_surface_bursts.is_empty() {
                pending_surface
                    .bursts
                    .extend(state.inbound_surface_bursts.drain(..));
            }

            if let Some((w, h)) = state.pending_resize.take() {
                if let Ok((entity, mut win)) = windows.single_mut() {
                    let scale = win.resolution.scale_factor();
                    let new_pw = (w * scale) as u32;
                    let new_ph = (h * scale) as u32;
                    if new_pw > 0
                        && new_ph > 0
                        && (new_pw != win.resolution.physical_width()
                            || new_ph != win.resolution.physical_height())
                    {
                        win.resolution.set(w, h);
                        // On web, winit's `request_inner_size` returns `None` and delivers
                        // `WindowEvent::Resized` asynchronously in a later tick. Emit
                        // `WindowResized` immediately so Bevy's `camera_system` updates every
                        // camera targeting this window in the same frame as `extract_windows`.
                        let event = WindowResized {
                            window: entity,
                            width: win.width(),
                            height: win.height(),
                        };
                        window_resized.write(event.clone());
                        window_event.write(event.into());
                    }
                }
            }
        });
    }

    fn apply_render_scale(
        features: Res<dojo_runtime::RenderFeatureSettings>,
        scale_limit: Res<WebDeviceScaleLimit>,
        mut windows: Query<(Entity, &mut Window), With<PrimaryWindow>>,
        mut resized: MessageWriter<WindowResized>,
        mut events: MessageWriter<WindowEvent>,
    ) {
        let Ok((entity, mut window)) = windows.single_mut() else { return; };
        let base = window.resolution.base_scale_factor();
        let desired = base.min(scale_limit.0) * features.0.render_scale;
        let override_scale = (desired != base).then_some(desired);
        if window.resolution.scale_factor_override() == override_scale { return; }
        let (width, height) = BRIDGE.with_borrow(|state| state.viewport_css_size)
            .unwrap_or((window.width(), window.height()));
        window.resolution.set_scale_factor_override(override_scale);
        window.resolution.set(width, height);
        let event = WindowResized { window: entity, width, height };
        resized.write(event.clone());
        events.write(event.into());
    }

    fn pump_js_bridge_outbound(
        mut ev_queue: ResMut<RuntimeEventQueue>,
        telemetry: Res<TelemetryBuffer>,
        gizmo_state: Res<RuntimeGizmoState>,
        pie_slot: Res<PieWorldSlot>,
        asset_server: Res<AssetServer>,
        model_cache: Res<RuntimeModelAssetCache>,
    ) {
        BRIDGE.with(|cell| {
            let mut state = cell.borrow_mut();

            if !model_cache.scenes.is_empty() {
                for (key, handle) in &model_cache.scenes {
                    if !state.loaded_model_keys.contains(key)
                        && asset_server.is_loaded_with_dependencies(handle.id())
                    {
                        state.loaded_model_keys.insert(key.clone());
                        state.preloaded_assets.remove(key);
                    }
                }
            }
            while let Some(ev) = ev_queue.outgoing.pop_front() {
                state.outbound_events.push_back(ev);
            }
            state.shared_telemetry.copy_from_slice(&telemetry.slots);
            state.shared_gizmo_snapshot = gizmo_state.hit_snapshot.clone();
            state.pie_physics = pie_slot
                .active
                .as_ref()
                .map(|pie| Arc::downgrade(&pie.physics));
            state.pie_bone_poses = pie_slot
                .active
                .as_ref()
                .map(|pie| Arc::downgrade(&pie.bone_poses));
        });
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub fn dojo_wasm_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
