//! Standalone native game player executable (Metal / Vulkan / DX12 via Bevy + wgpu + QuickJS-NG).
//!
//! Supports two modes seamlessly:
//!  1. Packaged release mode (`--pak game.dpak`, or auto-discovered `../Resources/game.dpak` / `./game.dpak`)
//!  2. Development directory mode (`--assets ./assets --scene scenes/Playground.dscene.json`)

use bevy::{
    asset::AssetPlugin,
    prelude::*,
    window::{PresentMode, WindowResolution},
};
use dojo_runtime::{
    DataAssetBank, DojoRuntimeConfig, DojoRuntimePlugin, MotionAssetBytesLoader, PrefabDocCache,
    VfxRenderSystemState,
};
use dojo_schema::SceneDocument;
use dojo_script_abi::ScriptVm;
use dojo_script_qjs::QuickJsScriptVm;
use dojo_vfs::{AssetProvider, DpakReader};
use dojo_vfx_sim::VfxDocument;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

fn preload_prefabs_from_dir(assets_dir: &Path) -> PrefabDocCache {
    let mut cache = PrefabDocCache::default();
    let prefabs_dir = assets_dir.join("prefabs");
    if let Ok(entries) = std::fs::read_dir(&prefabs_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file()
                && p.file_name()
                    .and_then(|s| s.to_str())
                    .map(|n| n.ends_with(".dprefab.json"))
                    .unwrap_or(false)
            {
                if let Ok(raw) = std::fs::read_to_string(&p) {
                    if let Ok(doc) = serde_json::from_str::<SceneDocument>(&raw) {
                        if let Ok(rel) = p.strip_prefix(assets_dir) {
                            let rel_str = rel.to_string_lossy().replace('\\', "/");
                            cache.docs.insert(rel_str, doc);
                        }
                    }
                }
            }
        }
    }
    cache
}

fn preload_vfx_from_dir(assets_dir: &Path) -> VfxRenderSystemState {
    let mut state = VfxRenderSystemState::default();
    let vfx_dir = assets_dir.join("vfx");
    if let Ok(entries) = std::fs::read_dir(&vfx_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file()
                && p.file_name()
                    .and_then(|s| s.to_str())
                    .map(|n| n.ends_with(".dvfx.json"))
                    .unwrap_or(false)
            {
                if let Ok(raw) = std::fs::read_to_string(&p) {
                    if let Ok(doc) = serde_json::from_str::<VfxDocument>(&raw) {
                        if let Ok(rel) = p.strip_prefix(assets_dir) {
                            let rel_str = rel.to_string_lossy().replace('\\', "/");
                            state.register_vfx_doc(rel_str, doc);
                        }
                    }
                }
            }
        }
    }
    state
}

fn preload_data_from_dir(assets_dir: &Path) -> DataAssetBank {
    let mut bank = DataAssetBank::default();
    fn walk(base: &Path, dir: &Path, bank: &mut DataAssetBank) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                walk(base, &p, bank);
            } else if p.is_file() {
                let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if name.ends_with(".ddata.json") || name.ends_with(".dtable.json") {
                    if let (Ok(raw), Ok(rel)) = (std::fs::read_to_string(&p), p.strip_prefix(base)) {
                        let rel_str = rel.to_string_lossy().replace('\\', "/");
                        if name.ends_with(".ddata.json") {
                            let _ = bank.register_asset_json(&rel_str, &raw);
                        } else {
                            let _ = bank.register_table_json(&rel_str, &raw);
                        }
                    }
                }
            }
        }
    }
    walk(assets_dir, assets_dir, &mut bank);
    bank
}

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

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut assets_dir = PathBuf::from("assets");
    let mut scene_rel = "scenes/Playground.dscene.json".to_string();
    let mut pak_path: Option<PathBuf> = None;
    let mut exit_after_frames: Option<u32> = None;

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

    let mut initial_scene: Option<SceneDocument> = None;
    let mut prefab_cache = PrefabDocCache::default();
    let mut vfx_state = VfxRenderSystemState::default();
    let mut data_bank = DataAssetBank::default();
    let mut script_bundle_js: Option<String> = None;
    let motion_bytes_loader: Option<MotionAssetBytesLoader>;
    let effective_assets_dir: PathBuf;

    if let Some(ref dpak_file) = pak_path {
        let reader = Arc::new(DpakReader::open(dpak_file).expect("Failed to open .dpak archive"));
        let entry_scene = reader.entry_scene().to_string();
        if let Ok(raw) = reader.read_string(&entry_scene) {
            initial_scene = serde_json::from_str::<SceneDocument>(&raw).ok();
        }
        if let Ok(js) = reader.read_string("__dojo_scripts.bundle.js") {
            script_bundle_js = Some(js);
        }

        // Materialize binary assets (glb/textures) into a session runtime cache dir for Bevy AssetServer
        let unpack_dir = std::env::temp_dir().join(format!("dojo_pak_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&unpack_dir);
        for rel in reader.list_files() {
            if rel.ends_with(".dprefab.json") {
                if let Ok(raw) = reader.read_string(&rel) {
                    if let Ok(doc) = serde_json::from_str::<SceneDocument>(&raw) {
                        prefab_cache.docs.insert(rel.clone(), doc);
                    }
                }
            } else if rel.ends_with(".dvfx.json") {
                if let Ok(raw) = reader.read_string(&rel) {
                    if let Ok(doc) = serde_json::from_str::<VfxDocument>(&raw) {
                        vfx_state.register_vfx_doc(rel.clone(), doc);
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
            } else if rel.ends_with(".glb")
                || rel.ends_with(".gltf")
                || rel.ends_with(".dmat.json") || rel.ends_with(".dmesh.json") || rel.ends_with(".wesl")
                || rel.ends_with(".png")
                || rel.ends_with(".jpg") || rel.ends_with(".jpeg")
            {
                if let Ok(bytes) = reader.read_bytes(&rel) {
                    let dst = unpack_dir.join(&rel);
                    if let Some(parent) = dst.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let _ = std::fs::write(&dst, bytes);
                }
            }
        }
        let loader_reader = Arc::clone(&reader);
        motion_bytes_loader = Some(Arc::new(move |rel: &str| {
            loader_reader.read_bytes(rel).map_err(|e| e.to_string())
        }));
        effective_assets_dir = unpack_dir;
    } else {
        let abs_assets = std::fs::canonicalize(&assets_dir).unwrap_or_else(|_| assets_dir.clone());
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
        effective_assets_dir = abs_assets;
    }

    let title = initial_scene
        .as_ref()
        .map(|s| format!("Dojo Native — {}", s.name))
        .unwrap_or_else(|| "Dojo Native Player".to_string());

    let vm_factory: dojo_runtime::ScriptVmFactoryFn = Arc::new(|| {
        QuickJsScriptVm::new()
            .ok()
            .map(|vm| Box::new(vm) as Box<dyn ScriptVm>)
    });

    let mut app = App::new();
    use bevy::asset::io::{file::FileAssetReader, AssetSourceBuilder, AssetSourceId};
    let root = effective_assets_dir.clone();
    app.register_asset_source(AssetSourceId::Default, AssetSourceBuilder::new(move || Box::new(
        FileAssetReader::new(&root)
    )));
    app.add_plugins(
        DefaultPlugins
            .set(WindowPlugin {
                primary_window: Some(Window {
                    title,
                    resolution: WindowResolution::new(1280, 720),
                    present_mode: PresentMode::AutoVsync,
                    ..default()
                }),
                ..default()
            })
            .set(AssetPlugin {
                file_path: effective_assets_dir.to_string_lossy().to_string(),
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
    .insert_resource(vfx_state);

    if let Some(limit) = exit_after_frames {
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
