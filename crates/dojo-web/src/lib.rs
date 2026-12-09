//! Browser WASM entry point (`wasm-bindgen`) mounting Dojo's Rust/Bevy kernel into React `<canvas>`.

#[cfg(target_arch = "wasm32")]
mod diagnostics;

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
        prelude::*,
        window::WindowResolution,
        winit::{UpdateMode, WinitSettings},
    };
    use dojo_anim::DanimClip;
    use dojo_runtime::{
        hit_test_gizmo, AssetPreviewWorld, DojoRuntimeConfig, DojoRuntimePlugin, GizmoHitSnapshot,
        MotionAssetBank, PrefabDocCache, RuntimeCommandQueue, RuntimeEventQueue, RuntimeGizmoState,
        RuntimeModelAssetCache, TelemetryBuffer, VfxRenderSystemState, WebInputState,
    };
    use dojo_schema::{
        RuntimeCommand, RuntimeEvent, SceneDocument, ViewportInputFrame, TELEMETRY_SLOT_COUNT,
    };
    use dojo_vfx_sim::VfxDocument;
    use std::cell::RefCell;
    use std::collections::{HashMap, HashSet, VecDeque};
    use std::path::Path;
    use std::sync::Arc;
    use wasm_bindgen::prelude::*;

    thread_local! {
        static INBOUND_COMMANDS: RefCell<VecDeque<RuntimeCommand>> = const { RefCell::new(VecDeque::new()) };
        static INBOUND_PREFABS: RefCell<HashMap<String, SceneDocument>> = RefCell::new(HashMap::new());
        static INBOUND_VFX: RefCell<HashMap<String, VfxDocument>> = RefCell::new(HashMap::new());
        static PRELOADED_ASSETS: RefCell<HashMap<String, Vec<u8>>> = RefCell::new(HashMap::new());
        static LOADED_MODEL_KEYS: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
        static INBOUND_DANIM: RefCell<Vec<(String, Arc<DanimClip>)>> = const { RefCell::new(Vec::new()) };
        static INBOUND_MM_CHOOSERS: RefCell<Vec<(String, String)>> = const { RefCell::new(Vec::new()) };
        static INBOUND_MM_DATABASES: RefCell<Vec<(String, String)>> = const { RefCell::new(Vec::new()) };
        static INBOUND_MM_NORM_SETS: RefCell<Vec<(String, String)>> = const { RefCell::new(Vec::new()) };
        static INBOUND_MM_SCHEMAS: RefCell<Vec<(String, String)>> = const { RefCell::new(Vec::new()) };
        static INBOUND_ANIM_BLUEPRINTS: RefCell<Vec<(String, String)>> = const { RefCell::new(Vec::new()) };
        static INBOUND_MM_COMMITS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
        static INBOUND_INPUT: RefCell<Option<ViewportInputFrame>> = const { RefCell::new(None) };
        static OUTBOUND_EVENTS: RefCell<VecDeque<RuntimeEvent>> = const { RefCell::new(VecDeque::new()) };
        static SHARED_TELEMETRY: RefCell<[f32; TELEMETRY_SLOT_COUNT]> = const { RefCell::new([0.0; TELEMETRY_SLOT_COUNT]) };
        static SHARED_GIZMO_SNAPSHOT: RefCell<GizmoHitSnapshot> = RefCell::new(GizmoHitSnapshot::default());
        static PENDING_RESIZE: RefCell<Option<(f32, f32)>> = const { RefCell::new(None) };
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_version() -> String {
        env!("CARGO_PKG_VERSION").to_string()
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_gizmo_hit_test(ndc_x: f32, ndc_y: f32) -> String {
        SHARED_GIZMO_SNAPSHOT.with(|cell| {
            let snap = cell.borrow();
            hit_test_gizmo(&snap, ndc_x, ndc_y)
                .map(|a| a.as_str().to_string())
                .unwrap_or_default()
        })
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
        let already_loaded = LOADED_MODEL_KEYS.with(|cell| cell.borrow().contains(&key));
        if already_loaded {
            return;
        }
        PRELOADED_ASSETS.with(|cell| {
            cell.borrow_mut().insert(key, bytes.to_vec());
        });
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_evict_preloaded_asset(rel_path: &str) {
        let key = normalize_preloaded_key(rel_path);
        if key.is_empty() {
            PRELOADED_ASSETS.with(|cell| cell.borrow_mut().clear());
            LOADED_MODEL_KEYS.with(|cell| cell.borrow_mut().clear());
        } else {
            PRELOADED_ASSETS.with(|cell| {
                cell.borrow_mut().remove(&key);
            });
            LOADED_MODEL_KEYS.with(|cell| {
                cell.borrow_mut().remove(&key);
            });
        }
    }

    /// Custom Bevy `AssetReader` for WASM that serves JS-prefetched asset bytes from memory with
    /// zero extra HTTP round-trips and falls back to `HttpWasmAssetReader` for all other assets.
    struct PreloadedWasmAssetReader {
        inner: HttpWasmAssetReader,
    }

    impl AssetReader for PreloadedWasmAssetReader {
        async fn read<'a>(&'a self, path: &'a Path) -> Result<impl Reader + 'a, AssetReaderError> {
            let key = normalize_preloaded_key(&path.to_string_lossy());
            if let Some(bytes) = PRELOADED_ASSETS.with(|cell| cell.borrow_mut().remove(&key)) {
                let reader: Box<dyn Reader + 'a> = Box::new(VecReader::new(bytes));
                return Ok(reader);
            }
            let inner = self.inner.read(path).await?;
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
    pub fn dojo_wasm_register_prefab(rel_path: &str, doc_json: &str) -> Result<(), JsValue> {
        let doc: SceneDocument = serde_json::from_str(doc_json)
            .map_err(|e| JsValue::from_str(&format!("Invalid prefab JSON: {e}")))?;
        INBOUND_PREFABS.with(|cell| {
            cell.borrow_mut().insert(rel_path.to_string(), doc);
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_register_vfx(rel_path: &str, doc_json: &str) -> Result<(), JsValue> {
        let doc: VfxDocument = serde_json::from_str(doc_json)
            .map_err(|e| JsValue::from_str(&format!("Invalid VFX JSON: {e}")))?;
        INBOUND_VFX.with(|cell| {
            cell.borrow_mut().insert(rel_path.to_string(), doc);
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
        INBOUND_DANIM.with(|cell| {
            cell.borrow_mut()
                .push((rel_path.to_string(), Arc::new(clip)));
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_register_mm_chooser(rel_path: &str, json: &str) -> Result<(), JsValue> {
        INBOUND_MM_CHOOSERS.with(|cell| {
            cell.borrow_mut()
                .push((rel_path.to_string(), json.to_string()));
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_register_mm_database(rel_path: &str, json: &str) -> Result<(), JsValue> {
        INBOUND_MM_DATABASES.with(|cell| {
            cell.borrow_mut()
                .push((rel_path.to_string(), json.to_string()));
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_register_mm_norm_set(rel_path: &str, json: &str) -> Result<(), JsValue> {
        INBOUND_MM_NORM_SETS.with(|cell| {
            cell.borrow_mut()
                .push((rel_path.to_string(), json.to_string()));
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_register_mm_schema(rel_path: &str, json: &str) -> Result<(), JsValue> {
        INBOUND_MM_SCHEMAS.with(|cell| {
            cell.borrow_mut()
                .push((rel_path.to_string(), json.to_string()));
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_register_anim_blueprint(rel_path: &str, json: &str) -> Result<(), JsValue> {
        INBOUND_ANIM_BLUEPRINTS.with(|cell| {
            cell.borrow_mut()
                .push((rel_path.to_string(), json.to_string()));
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_commit_mm_source(source_path: &str) -> Result<(), JsValue> {
        INBOUND_MM_COMMITS.with(|cell| {
            cell.borrow_mut().push(source_path.to_string());
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_send_command(cmd_json: &str) -> Result<(), JsValue> {
        let cmd: RuntimeCommand = serde_json::from_str(cmd_json)
            .map_err(|e| JsValue::from_str(&format!("Invalid RuntimeCommand JSON: {e}")))?;
        INBOUND_COMMANDS.with(|cell| {
            cell.borrow_mut().push_back(cmd);
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_set_input(input_json: &str) -> Result<(), JsValue> {
        let mut frame: ViewportInputFrame = serde_json::from_str(input_json)
            .map_err(|e| JsValue::from_str(&format!("Invalid ViewportInputFrame JSON: {e}")))?;
        INBOUND_INPUT.with(|cell| {
            let mut slot = cell.borrow_mut();
            if let Some(prev) = slot.as_ref() {
                // Preserve latched edge-triggered key presses & accumulated camera deltas between RAF ticks
                frame.keys_pressed_mask |= prev.keys_pressed_mask;
                frame.orbit_delta_yaw += prev.orbit_delta_yaw;
                frame.orbit_delta_pitch += prev.orbit_delta_pitch;
                frame.zoom_delta += prev.zoom_delta;
            }
            *slot = Some(frame);
        });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_resize(width: f32, height: f32) {
        if width > 1.0 && height > 1.0 {
            PENDING_RESIZE.with(|cell| {
                *cell.borrow_mut() = Some((width, height));
            });
        }
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_drain_events() -> String {
        OUTBOUND_EVENTS.with(|cell| {
            let mut q = cell.borrow_mut();
            if q.is_empty() {
                return "[]".to_string();
            }
            let drained: Vec<RuntimeEvent> = q.drain(..).collect();
            serde_json::to_string(&drained).unwrap_or_else(|_| "[]".to_string())
        })
    }

    #[wasm_bindgen]
    pub fn dojo_wasm_read_telemetry(out: &mut [f32]) {
        SHARED_TELEMETRY.with(|cell| {
            let src = cell.borrow();
            let n = out.len().min(src.len());
            out[..n].copy_from_slice(&src[..n]);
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

    #[wasm_bindgen]
    pub fn dojo_wasm_start(canvas_selector: &str, assets_base_url: &str) {
        crate::diagnostics::install_panic_hook();

        let selector = canvas_selector.to_string();
        let trimmed_root = assets_base_url.trim().trim_end_matches('/');
        let asset_root = if trimmed_root.is_empty() {
            "assets".to_string()
        } else {
            trimmed_root.to_string()
        };

        let mut app = App::new();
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
                .set(bevy::log::LogPlugin {
                    custom_layer: crate::diagnostics::log_layer,
                    ..default()
                })
                .set(WindowPlugin {
                    primary_window: Some(Window {
                        canvas: Some(selector),
                        resolution: WindowResolution::new(960, 540),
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
        .add_systems(First, pump_js_bridge_inbound)
        .add_systems(Last, pump_js_bridge_outbound);

        OUTBOUND_EVENTS.with(|cell| {
            cell.borrow_mut().push_back(RuntimeEvent::Ready {
                backend: "wgpu-native".to_string(),
                adapter_name: "WebGPU/WASM".to_string(),
            });
        });

        app.run();
    }

    fn pump_js_bridge_inbound(
        mut cmd_queue: ResMut<RuntimeCommandQueue>,
        mut prefab_cache: ResMut<PrefabDocCache>,
        mut vfx_state: ResMut<VfxRenderSystemState>,
        mut preview_world: ResMut<AssetPreviewWorld>,
        mut motion_bank: ResMut<MotionAssetBank>,
        mut web_input: ResMut<WebInputState>,
        mut windows: Query<&mut Window>,
    ) {
        INBOUND_PREFABS.with(|cell| {
            let mut map = cell.borrow_mut();
            for (k, v) in map.drain() {
                prefab_cache.docs.insert(k, v);
            }
        });
        INBOUND_VFX.with(|cell| {
            let mut map = cell.borrow_mut();
            for (k, v) in map.drain() {
                preview_world.on_vfx_doc_registered(&k, &v);
                vfx_state.register_vfx_doc(k, v);
            }
        });
        INBOUND_MM_CHOOSERS.with(|cell| {
            let mut list = cell.borrow_mut();
            for (rel, json) in list.drain(..) {
                if let Err(e) = motion_bank.register_chooser_json(&rel, &json) {
                    warn!("Dojo WASM register_mm_chooser: {e}");
                }
            }
        });
        INBOUND_MM_DATABASES.with(|cell| {
            let mut list = cell.borrow_mut();
            for (rel, json) in list.drain(..) {
                if let Err(e) = motion_bank.register_database_json(&rel, &json) {
                    warn!("Dojo WASM register_mm_database: {e}");
                }
            }
        });
        INBOUND_MM_NORM_SETS.with(|cell| {
            let mut list = cell.borrow_mut();
            for (rel, json) in list.drain(..) {
                if let Err(e) = motion_bank.register_norm_set_json(&rel, &json) {
                    warn!("Dojo WASM register_mm_norm_set: {e}");
                }
            }
        });
        INBOUND_MM_SCHEMAS.with(|cell| {
            let mut list = cell.borrow_mut();
            for (rel, json) in list.drain(..) {
                if let Err(e) = motion_bank.register_schema_json(&rel, &json) {
                    warn!("Dojo WASM register_mm_schema: {e}");
                }
            }
        });
        INBOUND_ANIM_BLUEPRINTS.with(|cell| {
            let mut list = cell.borrow_mut();
            for (rel, json) in list.drain(..) {
                if let Err(e) = motion_bank.register_anim_blueprint_json(&rel, &json) {
                    warn!("Dojo WASM register_anim_blueprint: {e}");
                }
            }
        });
        INBOUND_DANIM.with(|cell| {
            let mut list = cell.borrow_mut();
            for (rel, clip) in list.drain(..) {
                motion_bank.register_danim_clip(&rel, clip);
            }
        });
        INBOUND_MM_COMMITS.with(|cell| {
            let mut list = cell.borrow_mut();
            for source_path in list.drain(..) {
                motion_bank.commit_motion_source(&source_path);
            }
        });
        INBOUND_INPUT.with(|cell| {
            if let Some(frame) = cell.borrow_mut().take() {
                web_input.apply_frame(frame);
            }
        });
        INBOUND_COMMANDS.with(|cell| {
            let mut q = cell.borrow_mut();
            while let Some(cmd) = q.pop_front() {
                cmd_queue.pending.push_back(cmd);
            }
        });
        PENDING_RESIZE.with(|cell| {
            if let Some((w, h)) = cell.borrow_mut().take() {
                if let Ok(mut win) = windows.single_mut() {
                    win.resolution.set(w, h);
                }
            }
        });
    }

    fn pump_js_bridge_outbound(
        mut ev_queue: ResMut<RuntimeEventQueue>,
        telemetry: Res<TelemetryBuffer>,
        gizmo_state: Res<RuntimeGizmoState>,
        asset_server: Res<AssetServer>,
        model_cache: Res<RuntimeModelAssetCache>,
    ) {
        if !model_cache.scenes.is_empty() {
            LOADED_MODEL_KEYS.with(|cell| {
                let mut set = cell.borrow_mut();
                for (key, handle) in &model_cache.scenes {
                    if !set.contains(key) && asset_server.is_loaded_with_dependencies(handle.id()) {
                        set.insert(key.clone());
                        PRELOADED_ASSETS.with(|pre| {
                            pre.borrow_mut().remove(key);
                        });
                    }
                }
            });
        }
        if !ev_queue.outgoing.is_empty() {
            OUTBOUND_EVENTS.with(|cell| {
                let mut dst = cell.borrow_mut();
                while let Some(ev) = ev_queue.outgoing.pop_front() {
                    dst.push_back(ev);
                }
            });
        }
        SHARED_TELEMETRY.with(|cell| {
            cell.borrow_mut().copy_from_slice(&telemetry.slots);
        });
        SHARED_GIZMO_SNAPSHOT.with(|cell| {
            *cell.borrow_mut() = gizmo_state.hit_snapshot.clone();
        });
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub fn dojo_wasm_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
