//! Standalone native & Android game player runtime (Bevy + wgpu + V8 JIT / QuickJS-NG).
//!
//! Supports three modes seamlessly:
//!  1. Android GameActivity APK mode (`#[bevy_main]` reading `assets/game.dpak` via `AAssetManager` + V8 ARM64 JIT)
//!  2. Desktop packaged `.dpak` mode (`--pak game.dpak`, or auto-discovered `../Resources/game.dpak` / `./game.dpak`)
//!  3. Desktop development directory mode (`--assets ./assets --scene scenes/AsterPort.dscene.json`)

pub mod dpak_reader;

use bevy::{
    asset::{
        io::{AssetSourceBuilder, AssetSourceId},
        AssetMetaCheck, AssetPlugin,
    },
    prelude::*,
    text::{FontSize, FontSource},
    ui::UiTargetCamera,
    window::{PresentMode, WindowMode, WindowResolution},
};
use dojo_runtime::{
    player_hud::PlayerHudAssets, DataAssetBank, DojoRuntimeConfig, DojoRuntimePlugin,
    MotionAssetBytesLoader, PieWorldSlot, PrefabDocCache, VfxRenderSystemState,
};
use dojo_schema::SceneDocument;
use dojo_script_abi::ScriptVm;
use dojo_script_v8::V8ScriptVm;
use dojo_vfs::{AssetProvider, DpakReader};
use dojo_vfx_sim::VfxDocument;
use dpak_reader::DpakAssetReader;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScriptEngineChoice {
    Auto,
    V8,
    QuickJs,
}

pub enum LaunchSource {
    Dpak(Arc<DpakReader>),
    Directory {
        assets_dir: PathBuf,
        scene_rel: String,
    },
}

pub struct PlayerLaunchConfig {
    pub source: LaunchSource,
    pub script_engine: ScriptEngineChoice,
    pub exit_after_frames: Option<u32>,
}

fn walk_dir_files(base: &Path, dir: &Path, suffix: &str, f: &mut impl FnMut(String, &Path)) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            walk_dir_files(base, &p, suffix, f);
        } else if p.is_file() {
            let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if name.ends_with(suffix) {
                if let Ok(rel) = p.strip_prefix(base) {
                    f(rel.to_string_lossy().replace('\\', "/"), &p);
                }
            }
        }
    }
}

fn preload_prefabs_from_dir(assets_dir: &Path) -> PrefabDocCache {
    let mut cache = PrefabDocCache::default();
    walk_dir_files(assets_dir, assets_dir, ".dprefab.json", &mut |rel, p| {
        if let Ok(raw) = std::fs::read_to_string(p) {
            if let Ok(doc) = serde_json::from_str::<SceneDocument>(&raw) {
                cache.docs.insert(rel, doc);
            }
        }
    });
    cache
}

fn preload_vfx_from_dir(assets_dir: &Path) -> VfxRenderSystemState {
    let mut state = VfxRenderSystemState::default();
    walk_dir_files(assets_dir, assets_dir, ".dvfx.json", &mut |rel, p| {
        if let Ok(raw) = std::fs::read_to_string(p) {
            if let Ok(doc) = serde_json::from_str::<VfxDocument>(&raw) {
                state.register_vfx_doc(rel, doc);
            }
        }
    });
    state
}

fn preload_data_from_dir(assets_dir: &Path) -> DataAssetBank {
    let mut bank = DataAssetBank::default();
    walk_dir_files(assets_dir, assets_dir, ".ddata.json", &mut |rel, p| {
        if let Ok(raw) = std::fs::read_to_string(p) {
            let _ = bank.register_asset_json(&rel, &raw);
        }
    });
    walk_dir_files(assets_dir, assets_dir, ".dtable.json", &mut |rel, p| {
        if let Ok(raw) = std::fs::read_to_string(p) {
            let _ = bank.register_table_json(&rel, &raw);
        }
    });
    bank
}

fn build_script_vm_factory(choice: ScriptEngineChoice) -> dojo_runtime::ScriptVmFactoryFn {
    Arc::new(move || {
        #[cfg(target_os = "android")]
        {
            let _ = choice;
            match V8ScriptVm::new() {
                Ok(vm) => {
                    info!("Dojo Player: initialized Android V8 JIT VM ({})", vm.name());
                    Some(Box::new(vm) as Box<dyn ScriptVm>)
                }
                Err(err) => {
                    error!("Dojo Player: Android V8 JIT init failed: {err}");
                    None
                }
            }
        }
        #[cfg(not(target_os = "android"))]
        {
            let try_v8 = matches!(choice, ScriptEngineChoice::V8)
                || (matches!(choice, ScriptEngineChoice::Auto) && dojo_script_v8::is_v8_enabled());
            if try_v8 {
                match V8ScriptVm::new() {
                    Ok(vm) => {
                        info!("Dojo Player: initialized V8 JIT VM ({})", vm.name());
                        return Some(Box::new(vm) as Box<dyn ScriptVm>);
                    }
                    Err(err) => {
                        warn!(
                            "Dojo Player: V8 VM unavailable ({err}), falling back to QuickJS-NG"
                        );
                    }
                }
            }
            match dojo_script_qjs::QuickJsScriptVm::new() {
                Ok(vm) => {
                    info!("Dojo Player: initialized QuickJS-NG VM ({})", vm.name());
                    Some(Box::new(vm) as Box<dyn ScriptVm>)
                }
                Err(err) => {
                    error!("Dojo Player: QuickJS-NG init failed: {err}");
                    None
                }
            }
        }
    })
}

pub fn run_player(config: PlayerLaunchConfig) {
    let mut initial_scene: Option<SceneDocument> = None;
    let mut prefab_cache = PrefabDocCache::default();
    let mut vfx_state = VfxRenderSystemState::default();
    let mut data_bank = DataAssetBank::default();
    let mut script_bundle_js: Option<String> = None;
    let motion_bytes_loader: Option<MotionAssetBytesLoader>;

    let mut app = App::new();
    let effective_file_path: String;
    let is_dpak = matches!(config.source, LaunchSource::Dpak(_));

    match config.source {
        LaunchSource::Dpak(reader) => {
            let entry_scene = reader.entry_scene().to_string();
            if let Ok(raw) = reader.read_string(&entry_scene) {
                initial_scene = serde_json::from_str::<SceneDocument>(&raw).ok();
            }
            if let Ok(js) = reader.read_string("__dojo_scripts.bundle.js") {
                script_bundle_js = Some(js);
            }

            for rel in reader.list_files() {
                if rel.ends_with(".dprefab.json") {
                    if let Ok(raw) = reader.read_string(&rel) {
                        if let Ok(doc) = serde_json::from_str::<SceneDocument>(&raw) {
                            prefab_cache.docs.insert(rel, doc);
                        }
                    }
                } else if rel.ends_with(".dvfx.json") {
                    if let Ok(raw) = reader.read_string(&rel) {
                        if let Ok(doc) = serde_json::from_str::<VfxDocument>(&raw) {
                            vfx_state.register_vfx_doc(rel, doc);
                        }
                    }
                } else if rel.ends_with(".ddata.json") {
                    if let Ok(raw) = reader.read_string(&rel) {
                        let _ = data_bank.register_asset_json(&rel, &raw);
                    }
                } else if rel.ends_with(".dtable.json") {
                    if let Ok(raw) = reader.read_string(&rel) {
                        let _ = data_bank.register_table_json(&rel, &raw);
                    }
                }
            }

            let loader_reader = Arc::clone(&reader);
            motion_bytes_loader = Some(Arc::new(move |rel: &str| {
                loader_reader.read_bytes(rel).map_err(|e| e.to_string())
            }));

            let asset_reader_pak = Arc::clone(&reader);
            app.register_asset_source(
                AssetSourceId::Default,
                AssetSourceBuilder::new(move || {
                    Box::new(DpakAssetReader::new(Arc::clone(&asset_reader_pak)))
                }),
            );
            effective_file_path = String::new();
        }
        LaunchSource::Directory {
            assets_dir,
            scene_rel,
        } => {
            let abs_assets =
                std::fs::canonicalize(&assets_dir).unwrap_or_else(|_| assets_dir.clone());
            let scene_path = abs_assets.join(&scene_rel);
            initial_scene = std::fs::read_to_string(&scene_path)
                .ok()
                .and_then(|raw| serde_json::from_str::<SceneDocument>(&raw).ok());
            prefab_cache = preload_prefabs_from_dir(&abs_assets);
            vfx_state = preload_vfx_from_dir(&abs_assets);
            data_bank = preload_data_from_dir(&abs_assets);

            let root = abs_assets.clone();
            motion_bytes_loader = Some(Arc::new(move |rel: &str| {
                std::fs::read(root.join(rel)).map_err(|e| format!("Failed reading {rel}: {e}"))
            }));

            #[cfg(not(target_os = "android"))]
            {
                use bevy::asset::io::file::FileAssetReader;
                let reader_root = abs_assets.clone();
                app.register_asset_source(
                    AssetSourceId::Default,
                    AssetSourceBuilder::new(move || Box::new(FileAssetReader::new(&reader_root))),
                );
            }
            effective_file_path = abs_assets.to_string_lossy().to_string();
        }
    }

    let title = initial_scene
        .as_ref()
        .map(|s| format!("Dojo Native — {}", s.name))
        .unwrap_or_else(|| "Dojo Native Player".to_string());

    let primary_window = if cfg!(target_os = "android") {
        Window {
            title,
            resizable: false,
            mode: WindowMode::BorderlessFullscreen(MonitorSelection::Primary),
            present_mode: PresentMode::AutoVsync,
            ..default()
        }
    } else {
        Window {
            title,
            resolution: WindowResolution::new(1280, 720),
            present_mode: PresentMode::AutoVsync,
            ..default()
        }
    };

    let vm_factory = build_script_vm_factory(config.script_engine);

    app.add_plugins(
        DefaultPlugins
            .set(WindowPlugin {
                primary_window: Some(primary_window),
                ..default()
            })
            .set(AssetPlugin {
                file_path: effective_file_path,
                meta_check: if is_dpak {
                    AssetMetaCheck::Never
                } else {
                    AssetMetaCheck::Always
                },
                ..default()
            }),
    )
    .insert_resource(prefab_cache)
    .insert_resource(data_bank)
    .add_plugins(DojoRuntimePlugin {
        config: DojoRuntimeConfig {
            accept_native_camera_input: true,
            initial_scene,
            auto_enter_play_mode: true,
            script_bundle_js,
            script_vm_factory: Some(vm_factory),
            motion_bytes_loader,
        },
    })
    .insert_resource(vfx_state)
    .init_resource::<FpsOverlayState>()
    .add_systems(
        Update,
        (update_fps_overlay_system, cull_distant_point_lights_system),
    );

    #[cfg(target_os = "android")]
    {
        // Mobile TBDR GPUs (Adreno / Mali) already execute hardware early-Z / LRZ; a full
        // software DepthPrepass doubles geometry transforms (1.5M+ tris in AsterPort) and
        // forces a full-res depth store/load every frame. Combine with 1024px single-cascade
        // Hardware2x2 shadow map for 120 FPS mobile headroom.
        app.insert_resource(bevy::light::DirectionalLightShadowMap { size: 1024 });
        if let Some(mut features) =
            app.world_mut().get_resource_mut::<dojo_runtime::RenderFeatureSettings>()
        {
            features.0.depth_prepass = false;
            features.0.fxaa = false;
        }
    }

    if let Some(render_app) = app.get_sub_app_mut(bevy::render::RenderApp) {
        #[cfg(target_os = "android")]
        {
            // Keep CPU preprocessing on Android: Bevy 0.20's `GpuPreprocessingMode::Culling`
            // routes `Transparent3d` (`SortedRenderPhase` VFX) through indirect draws that break
            // on Adreno 830 and drop dynamic VFX meshes, while CPU `BinnedRenderPhase` still
            // hardware-instances static scene meshes with zero compute-to-graphics TBDR barriers.
            render_app.insert_resource(
                bevy::render::batching::gpu_preprocessing::DisableGpuPreprocessing,
            );
        }
        render_app.add_systems(
            bevy::render::Render,
            log_render_pipeline_diagnostics.in_set(bevy::render::RenderSystems::Cleanup),
        );
    }

    if let Some(limit) = config.exit_after_frames {
        #[derive(Resource)]
        struct FrameExitLimit {
            remaining: u32,
        }
        fn tick_frame_exit(mut limit: ResMut<FrameExitLimit>, mut exit: MessageWriter<AppExit>) {
            if limit.remaining == 0 {
                exit.write(AppExit::Success);
            } else {
                limit.remaining -= 1;
            }
        }
        app.insert_resource(FrameExitLimit { remaining: limit })
            .add_systems(Last, tick_frame_exit);
    }

    app.run();
}

fn log_render_pipeline_diagnostics(
    adapter_info: Option<Res<bevy::render::renderer::RenderAdapterInfo>>,
    gpu_preproc: Option<Res<bevy::render::batching::gpu_preprocessing::GpuPreprocessingSupport>>,
    pipeline_cache: Option<Res<bevy::render::render_resource::PipelineCache>>,
    mut frames: Local<u32>,
    mut logged_adapter: Local<bool>,
    mut logged_errors: Local<std::collections::HashSet<usize>>,
) {
    if !*logged_adapter {
        if let Some(info) = adapter_info.as_deref() {
            *logged_adapter = true;
            let preproc = match gpu_preproc.as_deref().map(|g| g.max_supported_mode) {
                Some(bevy::render::batching::gpu_preprocessing::GpuPreprocessingMode::Culling) => {
                    "Culling"
                }
                Some(
                    bevy::render::batching::gpu_preprocessing::GpuPreprocessingMode::PreprocessingOnly,
                ) => "PreprocessingOnly",
                _ => "None",
            };
            info!(
                "Dojo Player GPU: {} ({:?}, driver={}, gpu_preproc={})",
                info.name, info.backend, info.driver, preproc
            );
        }
    }
    *frames = frames.saturating_add(1);
    if *frames % 60 != 0 {
        return;
    }
    let Some(cache) = pipeline_cache.as_deref() else {
        return;
    };
    for (idx, pipeline) in cache.pipelines().enumerate() {
        if let bevy::render::render_resource::CachedPipelineState::Err(ref err) = pipeline.state {
            if logged_errors.insert(idx) {
                error!("Dojo Player pipeline[{idx}] failed: {err:?}");
            }
        }
    }
}

const FPS_RING_CAP: usize = 60;
const FPS_REFRESH_INTERVAL_SEC: f32 = 0.25;

#[derive(Resource)]
struct FpsOverlayState {
    root: Option<Entity>,
    text_entity: Option<Entity>,
    target_camera: Option<Entity>,
    dt_ring: [f32; FPS_RING_CAP],
    dt_len: usize,
    dt_cursor: usize,
    refresh_accum: f32,
    last_label: String,
    last_bucket: u8,
}

impl Default for FpsOverlayState {
    fn default() -> Self {
        Self {
            root: None,
            text_entity: None,
            target_camera: None,
            dt_ring: [0.0; FPS_RING_CAP],
            dt_len: 0,
            dt_cursor: 0,
            refresh_accum: FPS_REFRESH_INTERVAL_SEC,
            last_label: String::new(),
            last_bucket: 255,
        }
    }
}

fn update_fps_overlay_system(
    mut commands: Commands,
    real_time: Res<Time<Real>>,
    pie_slot: Res<PieWorldSlot>,
    hud_assets: Option<Res<PlayerHudAssets>>,
    mut state: ResMut<FpsOverlayState>,
    mut texts: Query<(&mut Text, &mut TextColor)>,
) {
    let dt = real_time.delta_secs();
    if dt > 0.0 && dt.is_finite() {
        let cursor = state.dt_cursor;
        state.dt_ring[cursor] = dt;
        state.dt_cursor = (cursor + 1) % FPS_RING_CAP;
        if state.dt_len < FPS_RING_CAP {
            state.dt_len += 1;
        }
        state.refresh_accum += dt;
    }

    let Some(camera) = pie_slot.active.as_ref().map(|p| p.camera_entity) else {
        return;
    };

    if state.target_camera != Some(camera) {
        if let Some(old_root) = state.root.take() {
            if let Ok(mut ec) = commands.get_entity(old_root) {
                ec.despawn();
            }
        }
        state.text_entity = None;
        state.target_camera = None;
        state.last_label.clear();
        state.last_bucket = 255;

        let Some(assets) = hud_assets.as_deref() else {
            return;
        };

        let root = commands
            .spawn((
                Node {
                    position_type: PositionType::Absolute,
                    top: Val::Px(8.0),
                    left: Val::Px(0.0),
                    width: Val::Percent(100.0),
                    justify_content: JustifyContent::Center,
                    align_items: AlignItems::FlexStart,
                    ..default()
                },
                GlobalZIndex(60),
                UiTargetCamera(camera),
            ))
            .id();

        let pill = commands
            .spawn((
                ChildOf(root),
                Node {
                    padding: UiRect::axes(Val::Px(10.0), Val::Px(4.0)),
                    border_radius: BorderRadius::all(Val::Px(8.0)),
                    ..default()
                },
                BackgroundColor(Color::srgba(0.055, 0.06, 0.08, 0.72)),
            ))
            .id();

        let text_entity = commands
            .spawn((
                ChildOf(pill),
                Text::new("-- FPS"),
                TextFont {
                    font: FontSource::Handle(assets.font_bold.clone()),
                    font_size: FontSize::Px(12.5),
                    ..default()
                },
                TextColor(Color::srgb(0.40, 0.94, 0.60)),
            ))
            .id();

        state.root = Some(root);
        state.text_entity = Some(text_entity);
        state.target_camera = Some(camera);
    }

    if state.refresh_accum < FPS_REFRESH_INTERVAL_SEC || state.dt_len == 0 {
        return;
    }
    state.refresh_accum = 0.0;

    let n = state.dt_len;
    let mut sum = 0.0_f32;
    let mut scratch = [0.0_f32; FPS_RING_CAP];
    for i in 0..n {
        let v = state.dt_ring[i];
        sum += v;
        scratch[i] = v;
    }
    let avg_dt = (sum / n as f32).max(1e-5);
    let fps = (1.0 / avg_dt).round() as u32;
    let avg_ms = avg_dt * 1000.0;

    let slice = &mut scratch[..n];
    slice.sort_unstable_by(|a, b| a.total_cmp(b));
    let p99_idx = ((n as f32 * 0.99).ceil() as usize)
        .saturating_sub(1)
        .min(n - 1);
    let p99_ms = slice[p99_idx] * 1000.0;

    let label = format!("{fps} FPS  {avg_ms:.1}ms  p99 {p99_ms:.1}ms");
    let bucket: u8 = if fps >= 90 {
        0
    } else if fps >= 55 {
        1
    } else {
        2
    };

    if let Some(te) = state.text_entity {
        if let Ok((mut text, mut color)) = texts.get_mut(te) {
            if state.last_label != label {
                text.0.clear();
                text.0.push_str(&label);
                state.last_label = label;
            }
            if state.last_bucket != bucket {
                color.0 = match bucket {
                    0 => Color::srgb(0.40, 0.94, 0.60),
                    1 => Color::srgb(1.00, 0.82, 0.40),
                    _ => Color::srgb(1.00, 0.42, 0.42),
                };
                state.last_bucket = bucket;
            }
        }
    }
}

/// Distance-culls off-screen PointLights at 10 Hz (compare-before-write) so large scenes with
/// 50+ local point lights (e.g. AsterPort) don't bloat CPU light clustering or GPU light loops.
fn cull_distant_point_lights_system(
    real_time: Res<Time<Real>>,
    pie_slot: Res<PieWorldSlot>,
    cameras: Query<&dojo_render::DojoOrbitCamera>,
    mut lights: Query<(&PointLight, &GlobalTransform, &mut Visibility)>,
    mut accum: Local<f32>,
) {
    *accum += real_time.delta_secs();
    if *accum < 0.1 {
        return;
    }
    *accum = 0.0;

    let Some(pie_cam) = pie_slot.active.as_ref().map(|p| p.camera_entity) else {
        return;
    };
    let Ok(orbit) = cameras.get(pie_cam) else {
        return;
    };
    let focus = orbit.target;
    let margin = if cfg!(target_os = "android") { 24.0 } else { 40.0 };

    for (light, gtr, mut vis) in &mut lights {
        // Leave inactive VFX point lights alone; they manage their own hidden/visible state.
        if light.intensity <= 0.0 {
            continue;
        }
        let max_dist = light.range + margin;
        let in_range = gtr.translation().distance_squared(focus) <= max_dist * max_dist;
        let desired = if in_range {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        };
        if *vis != desired {
            *vis = desired;
        }
    }
}

#[cfg(not(target_os = "android"))]
fn discover_bundled_dpak() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let exe_dir = exe.parent()?;
    // macOS .app bundle: Contents/MacOS/<bin> -> Contents/Resources/game.dpak
    let macos_res = exe_dir.join("../Resources/game.dpak");
    if macos_res.is_file() {
        return Some(macos_res);
    }
    let beside = exe_dir.join("game.dpak");
    if beside.is_file() {
        return Some(beside);
    }
    None
}

#[cfg(not(target_os = "android"))]
pub fn run_desktop_cli() {
    let args: Vec<String> = std::env::args().collect();
    let mut assets_dir = PathBuf::from("assets");
    let mut scene_rel = "scenes/AsterPort.dscene.json".to_string();
    let mut pak_path: Option<PathBuf> = None;
    let mut exit_after_frames: Option<u32> = None;
    let mut script_engine = ScriptEngineChoice::Auto;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--assets" if i + 1 < args.len() => {
                assets_dir = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--scene" if i + 1 < args.len() => {
                scene_rel = args[i + 1].clone();
                i += 2;
            }
            "--pak" if i + 1 < args.len() => {
                pak_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--js-engine" if i + 1 < args.len() => {
                script_engine = match args[i + 1].as_str() {
                    "v8" => ScriptEngineChoice::V8,
                    "qjs" | "quickjs" => ScriptEngineChoice::QuickJs,
                    _ => ScriptEngineChoice::Auto,
                };
                i += 2;
            }
            "--exit-after-frames" if i + 1 < args.len() => {
                exit_after_frames = args[i + 1].parse::<u32>().ok();
                i += 2;
            }
            _ => i += 1,
        }
    }

    if pak_path.is_none() && !assets_dir.is_dir() {
        pak_path = discover_bundled_dpak();
    }

    let source = if let Some(dpak_file) = pak_path {
        let reader = Arc::new(DpakReader::open(&dpak_file).expect("Failed to open .dpak archive"));
        LaunchSource::Dpak(reader)
    } else {
        LaunchSource::Directory {
            assets_dir,
            scene_rel,
        }
    };

    run_player(PlayerLaunchConfig {
        source,
        script_engine,
        exit_after_frames,
    });
}

#[cfg(target_os = "android")]
#[bevy_main]
fn main() {
    use std::ffi::CString;

    let android_app = bevy::android::ANDROID_APP
        .get()
        .expect("ANDROID_APP must be initialized by #[bevy_main]");
    let asset_manager = android_app.asset_manager();
    let dpak_name = CString::new("game.dpak").expect("valid cstr");
    let mut asset = asset_manager
        .open(&dpak_name)
        .expect("Missing game.dpak in Android APK assets/");
    let bytes = asset
        .buffer()
        .expect("Failed reading game.dpak from Android AAssetManager")
        .to_vec();
    let reader =
        Arc::new(DpakReader::from_bytes(bytes).expect("Failed parsing game.dpak archive"));

    run_player(PlayerLaunchConfig {
        source: LaunchSource::Dpak(reader),
        script_engine: ScriptEngineChoice::V8,
        exit_after_frames: None,
    });
}
