//! Dojo CLI:
//!  - `dojo-cli verify [--assets <dir>]` : Headless native determinism + real TS script QuickJS E2E
//!  - `dojo-cli pack --entry <scene> --out <dir> [--assets <dir>] [--name <AppName>]` : Standalone native game bundler

#[cfg(test)]
mod cloth_tests;

use anyhow::{bail, Context, Result};
use dojo_anim::{
    build_normalized_pose_search_indices, collect_chooser_database_paths,
    compile_pose_search_schema, extract_database_raw_features, DanimClip, DojoSkeleton,
    ExtractedDatabaseRawFeatures, MotionGait, MotionMatchingController, MotionMatchingQueryContext,
    MotionMovementMode, MotionMovementState, MotionStance, Pose, PoseInertializer,
    PoseSearchChooserDoc, PoseSearchDatabaseDoc, PoseSearchNormalizationSetDoc,
    PoseSearchSchemaDoc, ReadonlyMotionMatchingBundle, TrajectoryPredictor,
};
use dojo_physics::{
    CharacterController, CharacterControllerConfig, PhysicsWorld, RootMotionDelta,
    TriggerEventKind,
};
use dojo_schema::{
    collect_asset_paths_in_json, resolve_entity_mobilities, resolve_scene_prefabs, DataAssetDoc,
    DataTableDoc, EntityMobility, ResolvedEntityDoc, SceneDocument,
};
use dojo_script_abi::{
    MountedScriptSpec, ScriptEntitySnapshot, ScriptInputSnapshot, ScriptTriggerEvent, ScriptVm,
    ScriptWorldMutation,
};
use dojo_script_qjs::QuickJsScriptVm;
use dojo_vfs::{normalize_rel_path, DpakWriter};
use dojo_vfx_sim::{generate_lightning_arc, VfxDocument, VfxInstanceSim};
use glam::Vec3;
use std::{
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};

fn load_scene_and_resolve(
    assets_dir: &Path,
    scene_rel: &str,
) -> Result<(SceneDocument, Vec<ResolvedEntityDoc>)> {
    let raw = std::fs::read_to_string(assets_dir.join(scene_rel))
        .with_context(|| format!("Failed to read scene {scene_rel}"))?;
    let doc: SceneDocument =
        serde_json::from_str(&raw).with_context(|| format!("Failed to parse {scene_rel}"))?;
    let res = resolve_scene_prefabs(&doc, &|rel| {
        let s = std::fs::read_to_string(assets_dir.join(rel)).ok()?;
        serde_json::from_str(&s).ok()
    });
    if !res.issues.is_empty() {
        bail!("Prefab resolution issues: {:?}", res.issues);
    }
    Ok((doc, res.entities))
}

/// Scans the dependency closure reachable from `entry_scene` (prefabs, models, VFX, scripts).
fn collect_dependency_closure(
    assets_dir: &Path,
    entry_scene: &str,
) -> Result<(BTreeSet<String>, BTreeSet<String>)> {
    let mut asset_files = BTreeSet::new();
    let mut script_files = BTreeSet::new();
    let clean_entry = normalize_rel_path(entry_scene);
    asset_files.insert(clean_entry.clone());

    let (doc, resolved) = load_scene_and_resolve(assets_dir, &clean_entry)?;

    // Collect direct prefab references recursively
    fn walk_prefabs(assets_dir: &Path, doc: &SceneDocument, out: &mut BTreeSet<String>) {
        for e in &doc.entities {
            if let Some(ref p) = e.prefab {
                let cp = normalize_rel_path(p);
                if out.insert(cp.clone()) {
                    if let Ok(raw) = std::fs::read_to_string(assets_dir.join(&cp)) {
                        if let Ok(pdoc) = serde_json::from_str::<SceneDocument>(&raw) {
                            walk_prefabs(assets_dir, &pdoc, out);
                        }
                    }
                }
            }
        }
    }
    walk_prefabs(assets_dir, &doc, &mut asset_files);

    for r in &resolved {
        for comp in &r.entity.components {
            if !comp.enabled {
                continue;
            }
            match comp.kind.as_str() {
                "modelMesh" => {
                    for path in comp.prop_str("overlayMaterial").into_iter().chain(
                        comp.props.get("materialOverrides").and_then(|v| v.as_array()).into_iter().flatten()
                            .filter_map(|slot| slot["material"].as_str())
                    ).filter(|s| !s.is_empty()) {
                        anyhow::ensure!(dojo_schema::surface::project_file(path, ".dmat.json"), "Invalid material: {path}");
                        asset_files.insert(path.to_owned());
                    }
                    if let Some(m) = comp.prop_str("asset").or_else(|| comp.prop_str("model")) {
                        let cm = normalize_rel_path(m);
                        if !cm.is_empty() && assets_dir.join(&cm).is_file() {
                            asset_files.insert(cm.clone());
                            let meta = format!(
                                "{}.dmesh.json",
                                cm.rsplit_once('.').map_or(cm.as_str(), |(base, _)| base)
                            );
                            if assets_dir.join(&meta).is_file() {
                                collect_cloth_asset_closure(assets_dir, &cm, &meta, &mut asset_files)?;
                                collect_surface_materials(assets_dir, &cm, &meta, &mut asset_files)?;
                                asset_files.insert(meta);
                            }
                        }
                    }
                }
                "vfxPlayer" => {
                    if let Some(v) = comp.prop_str("vfx") {
                        let cv = normalize_rel_path(v);
                        if !cv.is_empty() && assets_dir.join(&cv).is_file() {
                            asset_files.insert(cv);
                        }
                    }
                }
                "animPipeline" => {
                    for key in ["blueprintAsset", "blueprint", "motionAsset"] {
                        if let Some(abp) = comp.prop_str(key) {
                            let ca = normalize_rel_path(abp);
                            if !ca.is_empty() && assets_dir.join(&ca).is_file() {
                                asset_files.insert(ca.clone());
                                if ca.ends_with(".dchooser.json") || ca.ends_with(".dmm.json") {
                                    collect_motion_asset_closure(assets_dir, &ca, &mut asset_files);
                                } else if ca.ends_with(".dabp.json") {
                                    if let Ok(raw) = std::fs::read_to_string(assets_dir.join(&ca)) {
                                        if let Ok(bp_doc) =
                                            serde_json::from_str::<dojo_anim::AnimBlueprintDoc>(
                                                &raw,
                                            )
                                        {
                                            for clip_rel in
                                                dojo_anim::collect_blueprint_clip_paths(&bp_doc)
                                            {
                                                if assets_dir.join(&clip_rel).is_file() {
                                                    asset_files.insert(clip_rel);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                "script" => {
                    if let Some(ref s) = comp.script {
                        let cs = normalize_rel_path(s);
                        if !cs.is_empty() && assets_dir.join(&cs).is_file() {
                            script_files.insert(cs);
                        }
                    }
                    for val in comp.props.values() {
                        let mut paths = Vec::new();
                        collect_asset_paths_in_json(val, &mut paths);
                        for p in paths {
                            let cp = normalize_rel_path(&p);
                            if assets_dir.join(&cp).is_file() {
                                asset_files.insert(cp);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    // Gameplay can select a material dynamically, without a saved component reference.
    let mut data_queue: Vec<String> = Vec::new();
    fn collect_runtime_assets(base: &Path, dir: &Path, data: &mut Vec<String>, assets: &mut BTreeSet<String>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                collect_runtime_assets(base, &p, data, assets);
            } else if kind.is_file() {
                let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                let Ok(rel) = p.strip_prefix(base) else { continue };
                if name.ends_with(".ddata.json") || name.ends_with(".dtable.json") {
                    data.push(normalize_rel_path(&rel.to_string_lossy()));
                } else if name.ends_with(dojo_schema::surface::MATERIAL_EXTENSION) {
                    assets.insert(normalize_rel_path(&rel.to_string_lossy()));
                }
            }
        }
    }
    collect_runtime_assets(assets_dir, assets_dir, &mut data_queue, &mut asset_files);
    for rel in data_queue {
        // Always scan every DataAsset / DataTable even if already added by a script prop
        // override, otherwise animations/VFX/models referenced inside table rows are dropped.
        asset_files.insert(rel.clone());
        if let Ok(raw) = std::fs::read_to_string(assets_dir.join(&rel)) {
            let mut referenced = Vec::new();
            if rel.ends_with(".ddata.json") {
                if let Ok(doc) = serde_json::from_str::<DataAssetDoc>(&raw) {
                    collect_asset_paths_in_json(&doc.data, &mut referenced);
                }
            } else if rel.ends_with(".dtable.json") {
                if let Ok(doc) = serde_json::from_str::<DataTableDoc>(&raw) {
                    for row_val in doc.rows.values() {
                        collect_asset_paths_in_json(row_val, &mut referenced);
                    }
                }
            }
            for r in referenced {
                let cr = normalize_rel_path(&r);
                if !cr.is_empty() && assets_dir.join(&cr).is_file() {
                    asset_files.insert(cr);
                }
            }
        }
    }

    // Expand motion sources (Choosers / Databases / AnimBlueprints) discovered via DataTables or props.
    let motion_candidates: Vec<String> = asset_files
        .iter()
        .filter(|p| {
            p.ends_with(".dchooser.json") || p.ends_with(".dmm.json") || p.ends_with(".dabp.json")
        })
        .cloned()
        .collect();
    let mut motion_extra = BTreeSet::new();
    for mpath in &motion_candidates {
        if mpath.ends_with(".dabp.json") {
            if let Ok(raw) = std::fs::read_to_string(assets_dir.join(mpath)) {
                if let Ok(bp_doc) = serde_json::from_str::<dojo_anim::AnimBlueprintDoc>(&raw) {
                    for clip_rel in dojo_anim::collect_blueprint_clip_paths(&bp_doc) {
                        let norm = normalize_rel_path(&clip_rel);
                        if !norm.is_empty() && assets_dir.join(&norm).is_file() {
                            motion_extra.insert(norm);
                        }
                    }
                }
            }
        } else {
            collect_motion_asset_closure(assets_dir, mpath, &mut motion_extra);
        }
    }
    asset_files.extend(motion_extra);
    collect_danim_notify_assets(assets_dir, &mut asset_files);

    let mut model_sidecar_deps = BTreeSet::new();
    for path in asset_files
        .iter()
        .filter(|p| p.ends_with(".glb") || p.ends_with(".gltf"))
    {
        let meta = format!(
            "{}.dmesh.json",
            path.rsplit_once('.').map_or(path.as_str(), |(base, _)| base)
        );
        if assets_dir.join(&meta).is_file() {
            collect_cloth_asset_closure(assets_dir, path, &meta, &mut model_sidecar_deps)?;
            collect_surface_materials(assets_dir, path, &meta, &mut model_sidecar_deps)?;
            model_sidecar_deps.insert(meta);
        }
    }
    asset_files.extend(model_sidecar_deps);

    let mut dependencies = BTreeSet::new();
    for path in asset_files.iter().filter(|p| p.ends_with(".dmat.json")) {
        anyhow::ensure!(dojo_schema::surface::project_file(path, ".dmat.json"), "Invalid material: {path}");
        let doc: dojo_schema::surface::SurfaceMaterialDoc = serde_json::from_slice(
            &std::fs::read(assets_dir.join(path)).with_context(|| format!("Missing material: {path}"))?
        ).with_context(|| format!("Invalid material: {path}"))?;
        doc.validate().map_err(anyhow::Error::msg).with_context(|| path.clone())?;
        for dep in doc.dependencies() {
            anyhow::ensure!(assets_dir.join(dep).is_file(), "Missing dependency of {path}: {dep}");
            dependencies.insert(dep.to_owned());
        }
    }
    asset_files.extend(dependencies);
    Ok((asset_files, script_files))
}

/// Decodes every packed `.danim` clip and extracts any asset paths referenced inside its
/// `notifies` and `notify_states` payloads (e.g. `SpawnVFX` / `TrailVFX` `.dvfx.json` files).
fn collect_danim_notify_assets(assets_dir: &Path, asset_files: &mut BTreeSet<String>) {
    let danim_paths: Vec<String> = asset_files
        .iter()
        .filter(|p| p.ends_with(".danim"))
        .cloned()
        .collect();
    let mut notify_deps = BTreeSet::new();
    for rel in &danim_paths {
        let Ok(bytes) = std::fs::read(assets_dir.join(rel)) else {
            continue;
        };
        let Ok(clip) = DanimClip::decode(&bytes) else {
            continue;
        };
        let mut refs = Vec::new();
        for n in &clip.doc.notifies {
            collect_asset_paths_in_json(&n.payload, &mut refs);
        }
        for ns in &clip.doc.notify_states {
            collect_asset_paths_in_json(&ns.payload, &mut refs);
        }
        for r in refs {
            let norm = normalize_rel_path(&r);
            if !norm.is_empty() && assets_dir.join(&norm).is_file() {
                notify_deps.insert(norm);
            }
        }
    }
    asset_files.extend(notify_deps);
}

/// Scans string literals in the bundled gameplay JS for hardcoded relative asset paths
/// (e.g. VFX, animations, icons, models, materials) that exist under `assets_dir` and expands
/// their transitive model/material dependencies.
fn collect_script_bundle_asset_refs(
    assets_dir: &Path,
    bundle_js: &str,
    asset_files: &mut BTreeSet<String>,
) -> Result<usize> {
    const EXTENSIONS: &[&str] = &[
        ".danim",
        ".dvfx.json",
        ".glb",
        ".gltf",
        ".dmat.json",
        ".dmesh.json",
        ".dprefab.json",
        ".ddata.json",
        ".dtable.json",
        ".dchooser.json",
        ".dmm.json",
        ".dabp.json",
        ".dschema.json",
        ".dnorm.json",
        ".png",
        ".jpg",
        ".jpeg",
        ".wesl",
    ];
    let bytes = bundle_js.as_bytes();
    let mut i = 0usize;
    let mut newly_added = Vec::new();
    while i < bytes.len() {
        let quote = bytes[i];
        if quote == b'"' || quote == b'\'' {
            let start = i + 1;
            i += 1;
            let mut escaped = false;
            while i < bytes.len() {
                let b = bytes[i];
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == quote || b == b'\n' || b == b'\r' {
                    break;
                }
                i += 1;
            }
            if i < bytes.len() && bytes[i] == quote && i > start && i - start <= 240 {
                if let Ok(lit) = std::str::from_utf8(&bytes[start..i]) {
                    let trimmed = lit.trim().trim_start_matches("./").trim_start_matches('/');
                    let stripped = trimmed.strip_prefix("assets/").unwrap_or(trimmed);
                    if !stripped.contains('\\')
                        && !stripped.contains("..")
                        && EXTENSIONS.iter().any(|ext| stripped.ends_with(ext))
                    {
                        let norm = normalize_rel_path(stripped);
                        if !norm.is_empty()
                            && assets_dir.join(&norm).is_file()
                            && asset_files.insert(norm.clone())
                        {
                            newly_added.push(norm);
                        }
                    }
                }
            }
        }
        i += 1;
    }

    let mut extra = BTreeSet::new();
    for path in &newly_added {
        if path.ends_with(".glb") || path.ends_with(".gltf") {
            let meta = format!(
                "{}.dmesh.json",
                path.rsplit_once('.').map_or(path.as_str(), |(base, _)| base)
            );
            if assets_dir.join(&meta).is_file() {
                collect_cloth_asset_closure(assets_dir, path, &meta, &mut extra)?;
                collect_surface_materials(assets_dir, path, &meta, &mut extra)?;
                extra.insert(meta);
            }
        } else if path.ends_with(".dchooser.json") || path.ends_with(".dmm.json") {
            collect_motion_asset_closure(assets_dir, path, &mut extra);
        }
    }
    asset_files.extend(extra);
    collect_danim_notify_assets(assets_dir, asset_files);

    let mut mat_deps = BTreeSet::new();
    for path in asset_files.iter().filter(|p| p.ends_with(".dmat.json")) {
        if let Ok(bytes) = std::fs::read(assets_dir.join(path)) {
            if let Ok(doc) = serde_json::from_slice::<dojo_schema::surface::SurfaceMaterialDoc>(&bytes) {
                for dep in doc.dependencies() {
                    if assets_dir.join(dep).is_file() {
                        mat_deps.insert(dep.to_owned());
                    }
                }
            }
        }
    }
    let before = asset_files.len();
    asset_files.extend(mat_deps);
    Ok(newly_added.len() + (asset_files.len() - before))
}

fn collect_surface_materials(root: &Path, model: &str, meta: &str, out: &mut BTreeSet<String>) -> Result<()> {
    let doc: dojo_schema::DojoModelMeta = serde_json::from_slice(&std::fs::read(root.join(meta))?)?;
    for (slot, path) in doc.material_slots {
        anyhow::ensure!(dojo_schema::surface::project_file(&path, ".dmat.json"), "Invalid material for {model}: {slot}");
        out.insert(path);
    }
    Ok(())
}

fn collect_cloth_asset_closure(
    assets_dir: &Path,
    model: &str,
    meta: &str,
    out: &mut BTreeSet<String>,
) -> Result<()> {
    let doc: dojo_schema::DojoModelMeta =
        serde_json::from_slice(&std::fs::read(assets_dir.join(meta))?)?;
    let Some(path) = doc.cloth_asset.filter(|p| !p.is_empty()) else {
        return Ok(());
    };
    anyhow::ensure!(
        !path.contains(['\\', ':'])
            && path.split('/').all(|p| !p.is_empty() && p != ".." && p != "."),
        "Invalid cloth path: {path}"
    );
    let cloth: dojo_cloth::ClothDocument =
        serde_json::from_slice(&std::fs::read(assets_dir.join(&path))?)?;
    cloth.validate().map_err(anyhow::Error::msg)?;
    anyhow::ensure!(cloth.model_path == model, "Cloth model mismatch: {path}");
    let physics: dojo_cloth::PhysicsAsset =
        serde_json::from_slice(&std::fs::read(assets_dir.join(&cloth.physics_asset))?)?;
    physics.validate().map_err(anyhow::Error::msg)?;
    anyhow::ensure!(
        physics.model_path == model,
        "Physics model mismatch: {}",
        cloth.physics_asset
    );
    out.insert(path);
    out.insert(cloth.physics_asset);
    Ok(())
}

/// Recursively collects a Motion Matching source's full dependency closure:
/// `.dchooser.json` -> all `.dmm.json` -> `.dnorm.json` -> all `.dschema.json` -> all `.danim` clips.
fn collect_motion_asset_closure(
    assets_dir: &Path,
    motion_rel: &str,
    out: &mut BTreeSet<String>,
) {
    let mut db_queue: Vec<String> = Vec::new();
    let mut db_seen: BTreeSet<String> = BTreeSet::new();

    if motion_rel.ends_with(".dchooser.json") {
        if let Ok(raw) = std::fs::read_to_string(assets_dir.join(motion_rel)) {
            if let Ok(chooser) = serde_json::from_str::<PoseSearchChooserDoc>(&raw) {
                for p in collect_chooser_database_paths(&chooser) {
                    let norm = normalize_rel_path(&p);
                    if !norm.is_empty() && db_seen.insert(norm.clone()) {
                        db_queue.push(norm);
                    }
                }
            }
        }
    } else if motion_rel.ends_with(".dmm.json") && db_seen.insert(motion_rel.to_string()) {
        db_queue.push(motion_rel.to_string());
    }

    let mut idx = 0usize;
    while idx < db_queue.len() {
        let db_rel = db_queue[idx].clone();
        idx += 1;
        if !assets_dir.join(&db_rel).is_file() {
            continue;
        }
        out.insert(db_rel.clone());
        let Ok(raw) = std::fs::read_to_string(assets_dir.join(&db_rel)) else {
            continue;
        };
        let Ok(db_doc) = serde_json::from_str::<PoseSearchDatabaseDoc>(&raw) else {
            continue;
        };
        let sp = normalize_rel_path(&db_doc.schema_path);
        if !sp.is_empty() && assets_dir.join(&sp).is_file() {
            out.insert(sp);
        }
        if let Some(ref np) = db_doc.normalization_set_path {
            let norm_np = normalize_rel_path(np);
            if !norm_np.is_empty() && assets_dir.join(&norm_np).is_file() && out.insert(norm_np.clone()) {
                if let Ok(nraw) = std::fs::read_to_string(assets_dir.join(&norm_np)) {
                    if let Ok(ndoc) = serde_json::from_str::<PoseSearchNormalizationSetDoc>(&nraw) {
                        for extra_db in &ndoc.databases {
                            let norm_extra = normalize_rel_path(extra_db);
                            if !norm_extra.is_empty() && db_seen.insert(norm_extra.clone()) {
                                db_queue.push(norm_extra);
                            }
                        }
                    }
                }
            }
        }
        for a in &db_doc.assets {
            if !a.enabled {
                continue;
            }
            let ap = normalize_rel_path(&a.anim_path);
            if !ap.is_empty() && assets_dir.join(&ap).is_file() {
                out.insert(ap);
            }
        }
    }
}

/// Resolves the esbuild executable for the host platform.
///
/// `node_modules/.bin/esbuild` 在 Windows 上只是 sh 脚本，`.bin/esbuild.cmd` 需要 cmd.exe 解析，
/// 两者都无法被 `Command::new` 直接 spawn。因此顺序为：esbuild 原生二进制包（`@esbuild/<platform>`）
/// → `.bin/esbuild.exe` → `.bin/esbuild.cmd`（经 cmd /C）→ 全局 `esbuild`。
fn esbuild_command(project_root: &Path) -> Command {
    let node_modules = project_root.join("node_modules");
    let bin_dir = node_modules.join(".bin");

    let native_candidates: Vec<PathBuf> = if cfg!(windows) {
        let platform_pkg = match std::env::consts::ARCH {
            "x86_64" => Some("win32-x64"),
            "aarch64" => Some("win32-arm64"),
            "x86" => Some("win32-ia32"),
            _ => None,
        };
        let mut v = Vec::new();
        if let Some(pkg) = platform_pkg {
            v.push(node_modules.join("@esbuild").join(pkg).join("esbuild.exe"));
        }
        v.push(bin_dir.join("esbuild.exe"));
        v
    } else {
        vec![bin_dir.join("esbuild")]
    };

    for cand in &native_candidates {
        if cand.is_file() {
            return Command::new(cand);
        }
    }

    if cfg!(windows) {
        let cmd_shim = bin_dir.join("esbuild.cmd");
        if cmd_shim.is_file() {
            let mut c = Command::new("cmd");
            c.arg("/C").arg(&cmd_shim);
            return c;
        }
    }

    Command::new("esbuild")
}

/// esbuild 的 `--alias:` / `--outfile=` 参数值统一使用 `/` 分隔符，避免 Windows 反斜杠被当作转义。
fn normalize_path_for_tool(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

/// Bundles all referenced TypeScript gameplay scripts into a single self-contained ES2020 JS IIFE
/// via local `esbuild` so QuickJS-NG / V8 executes the exact TS scripts with zero Node/browser runtime.
fn bundle_ts_scripts_with_esbuild(
    project_root: &Path,
    assets_dir: &Path,
    script_rel_paths: &BTreeSet<String>,
    minify: bool,
) -> Result<String> {
    if script_rel_paths.is_empty() {
        return Ok(String::new());
    }

    let tmp_dir = std::env::temp_dir().join(format!("dojo_esbuild_{}", std::process::id()));
    std::fs::create_dir_all(&tmp_dir)?;

    let shim_sdk = tmp_dir.join("dojo_sdk_shim.js");
    std::fs::write(
        &shim_sdk,
        "export const defineScript = globalThis.__DOJO_SDK__.defineScript;\n\
         export const isScriptDefinition = (v) => Boolean(v && typeof v === 'object' && v.__dojoScript === true);\n\
         export const defineDataSchema = globalThis.__DOJO_SDK__.defineDataSchema;\n\
         export const isDataSchemaDefinition = globalThis.__DOJO_SDK__.isDataSchemaDefinition;\n\
         export const prop = globalThis.__DOJO_SDK__.prop;\n\
         export const signal = globalThis.__DOJO_SDK__.signal;\n\
         export const packRgba = globalThis.__DOJO_SDK__.packRgba;\n\
         export const DAMAGE_FLAG_SHOW_PLUS = globalThis.__DOJO_SDK__.DAMAGE_FLAG_SHOW_PLUS;\n\
         export const DAMAGE_FLAG_SHOW_MINUS = globalThis.__DOJO_SDK__.DAMAGE_FLAG_SHOW_MINUS;\n\
         export const DAMAGE_FLAG_CRIT_BANG = globalThis.__DOJO_SDK__.DAMAGE_FLAG_CRIT_BANG;\n",
    )?;

    let mut entry_src = String::new();
    for (idx, rel) in script_rel_paths.iter().enumerate() {
        let abs = std::fs::canonicalize(assets_dir.join(rel))
            .with_context(|| format!("Missing script {rel}"))?;
        let abs_str = abs.to_string_lossy().replace('\\', "/");
        entry_src.push_str(&format!("import s_{idx} from '{abs_str}';\n"));
        entry_src.push_str(&format!(
            "globalThis.__DOJO_SCRIPTS__['{rel}'] = s_{idx};\n"
        ));
    }
    let entry_file = tmp_dir.join("entry.ts");
    std::fs::write(&entry_file, entry_src)?;

    let out_file = tmp_dir.join("bundle.js");
    // esbuild 在 Windows 上不是可执行文件本体（`.bin/esbuild` 是 sh 脚本，`.bin/esbuild.cmd` 需经 cmd 解析），
    // 因此优先使用 esbuild 的原生二进制，保证跨平台可直接 spawn。
    let mut esbuild_cmd = esbuild_command(project_root);
    let esbuild_label = esbuild_cmd.get_program().to_string_lossy().to_string();

    esbuild_cmd
        .arg(&entry_file)
        .arg("--bundle")
        .arg("--format=iife")
        .arg("--target=es2020");
    if minify {
        esbuild_cmd.arg("--minify");
    }
    let output = esbuild_cmd
        .arg(format!(
            "--alias:dojo/script={}",
            normalize_path_for_tool(&shim_sdk)
        ))
        .arg(format!(
            "--outfile={}",
            normalize_path_for_tool(&out_file)
        ))
        .output()
        .with_context(|| format!("Failed to invoke esbuild at {esbuild_label}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("esbuild failed:\n{stderr}");
    }

    let bundled = std::fs::read_to_string(&out_file)?;
    let _ = std::fs::remove_dir_all(&tmp_dir);
    Ok(bundled)
}

fn run_pie_determinism_trial(
    assets_dir: &Path,
    scene_rel: &str,
    frames: u32,
    chaos_mid_air: bool,
) -> Result<(Vec3, bool)> {
    let (doc, resolved) = load_scene_and_resolve(assets_dir, scene_rel)?;
    let gravity = doc
        .world_settings
        .as_ref()
        .map(|w| w.gravity)
        .unwrap_or([0.0, -16.0, 0.0]);
    let mut physics = PhysicsWorld::new(gravity);
    physics.build_from_resolved_scene(&resolved);

    let mut cc = CharacterController::new(
        &mut physics,
        Some("player_spawn".to_string()),
        CharacterControllerConfig::default(),
    );
    cc.teleport(&mut physics, 4.5, 0.0, 0.2);

    let dt = 1.0 / 60.0;
    for f in 0..frames {
        let jump = chaos_mid_air && (f == 10 || f == 35);
        let dir = if chaos_mid_air && f > 20 {
            Vec3::new(-0.7, 0.0, 0.7).normalize()
        } else {
            Vec3::Z
        };
        cc.update(
            &mut physics,
            dt,
            dir,
            true,
            jump,
            false,
            RootMotionDelta::default(),
            false,
            None,
            None,
            None,
            None,
        );
        physics.step(dt, None);
    }
    Ok((cc.position, cc.is_grounded))
}

fn cmd_verify(assets_dir: &Path) -> Result<()> {
    let project_root = std::env::current_dir()?;
    println!("--- 1. Native Scene & Prefab Validation ---");
    let (doc, resolved) = load_scene_and_resolve(assets_dir, "scenes/Playground.dscene.json")?;
    println!(
        "PASS: Playground.dscene.json resolved cleanly ({} entities).",
        resolved.len()
    );

    println!("--- 2. Native CharacterController Multi-Hz Parity (60/90/120/144/240Hz) ---");
    const DECK_TOP: f32 = 8.0 * 0.18;
    for hz in [60u32, 90, 120, 144, 240] {
        let gravity = doc
            .world_settings
            .as_ref()
            .map(|w| w.gravity)
            .unwrap_or([0.0, -16.0, 0.0]);
        let mut physics = PhysicsWorld::new(gravity);
        physics.build_from_resolved_scene(&resolved);
        let mut cc = CharacterController::new(
            &mut physics,
            Some("player_spawn".to_string()),
            CharacterControllerConfig::default(),
        );
        cc.teleport(&mut physics, 4.5, 0.0, 0.2);
        let dt = 1.0 / hz as f32;
        let frames = hz * 3;
        let mut grounded = 0u32;
        for _ in 0..frames {
            cc.update(
                &mut physics,
                dt,
                Vec3::Z,
                false,
                false,
                false,
                RootMotionDelta::default(),
                false,
                None,
                None,
                None,
                None,
            );
            physics.step(dt, None);
            if cc.is_grounded {
                grounded += 1;
            }
        }
        let ratio = grounded as f32 / frames as f32;
        if cc.position.y <= DECK_TOP - 0.05 || ratio <= 0.99 {
            bail!(
                "Stairs climb failed at {hz}Hz: y={:.3}, grounded={:.1}%",
                cc.position.y,
                ratio * 100.0
            );
        }
        println!(
            "  {:>3}Hz  y={:.2}  z={:.2}  grounded={:.0}%",
            hz,
            cc.position.y,
            cc.position.z,
            ratio * 100.0
        );
    }
    println!("PASS: Native CharacterController matches verify:cc invariants.");

    println!("--- 3. Multi-PIE Ephemeral Container Determinism (Run #1 -> Chaos #2 -> Clean #3) ---");
    let run1 = run_pie_determinism_trial(assets_dir, "scenes/Playground.dscene.json", 90, false)?;
    let _chaos = run_pie_determinism_trial(assets_dir, "scenes/Playground.dscene.json", 45, true)?;
    let run3 = run_pie_determinism_trial(assets_dir, "scenes/Playground.dscene.json", 90, false)?;
    if run1.0.to_array() != run3.0.to_array() || run1.1 != run3.1 {
        bail!(
            "Multi-PIE determinism mismatch! Run #1={:?}, Run #3={:?}",
            run1,
            run3
        );
    }
    println!(
        "PASS: Run #1 and Run #3 matched bit-for-bit (pos=[{:.3}, {:.3}, {:.3}], grounded={}).",
        run1.0.x, run1.0.y, run1.0.z, run1.1
    );

    println!("--- 4. End-to-End Embedded QuickJS-NG Gameplay Script Execution (Real TS Assets) ---");
    let (_, script_files) =
        collect_dependency_closure(assets_dir, "scenes/Playground.dscene.json")?;
    let bundle_js = bundle_ts_scripts_with_esbuild(&project_root, assets_dir, &script_files, true)?;
    let mut vm = QuickJsScriptVm::new()?;
    vm.load_bundle(&bundle_js)?;

    let mut physics = PhysicsWorld::new(
        doc.world_settings
            .as_ref()
            .map(|w| w.gravity)
            .unwrap_or([0.0, -16.0, 0.0]),
    );
    physics.build_from_resolved_scene(&resolved);
    let mut cc = CharacterController::new(
        &mut physics,
        Some("player_spawn".to_string()),
        CharacterControllerConfig::default(),
    );
    cc.teleport(&mut physics, 7.5, 0.0, -7.0);

    let mobilities = resolve_entity_mobilities(&resolved);
    let mut entity_snaps = Vec::new();
    let mut idx_by_id = HashMap::new();
    let mut mounts = Vec::new();
    for r in &resolved {
        let e = &r.entity;
        let mobility = mobilities
            .get(&e.id)
            .copied()
            .unwrap_or_else(|| e.inferred_base_mobility());
        idx_by_id.insert(e.id.clone(), entity_snaps.len());
        entity_snaps.push(ScriptEntitySnapshot {
            id: e.id.clone(),
            name: e.name.clone(),
            parent_id: e.parent_id.clone(),
            enabled: e.enabled,
            mobility,
            tags: e.tags.clone(),
            position: e.transform.position,
            rotation_deg: e.transform.rotation,
            quaternion: [0.0, 0.0, 0.0, 1.0],
            scale: e.transform.scale,
            components: e.components.clone(),
        });
        for c in &e.components {
            if c.kind == "script" && c.enabled {
                if let Some(ref sp) = c.script {
                    mounts.push(MountedScriptSpec {
                        entity_id: e.id.clone(),
                        script_path: sp.clone(),
                        props: serde_json::to_value(&c.props)?,
                    });
                }
            }
        }
    }

    vm.mount_scripts(&entity_snaps, &mounts)?;
    vm.start_all()?;

    let mut beacon_yaw_rad = 0.0_f32;
    let door_idx = idx_by_id["demo_sliding_gate/door_panel"];
    let initial_door_y = entity_snaps[door_idx].position[1];
    let mut peak_door_y = initial_door_y;
    let mut raw_triggers = Vec::new();
    let input = ScriptInputSnapshot::default();
    let dt = 1.0 / 60.0;

    for f in 0..240 {
        let script_trigs: Vec<ScriptTriggerEvent> = raw_triggers
            .drain(..)
            .map(|ev: dojo_physics::TriggerOverlapEvent| ScriptTriggerEvent {
                kind: match ev.kind {
                    TriggerEventKind::Enter => "enter".to_string(),
                    TriggerEventKind::Exit => "exit".to_string(),
                },
                trigger_entity_id: ev.trigger_entity_id,
                other_entity_id: ev.other_entity_id,
            })
            .collect();

        let muts = vm.fixed_update(dt, f as f32 * dt, &entity_snaps, &input, &script_trigs)?;
        for m in muts {
            match m {
                ScriptWorldMutation::RotateY { entity_id, rad } => {
                    if entity_id == "demo_beacon" {
                        beacon_yaw_rad += rad;
                    }
                }
                ScriptWorldMutation::SetPositionY { entity_id, y } => {
                    if let Some(&idx) = idx_by_id.get(&entity_id) {
                        entity_snaps[idx].position[1] = y;
                        if entity_id == "demo_sliding_gate/door_panel" {
                            peak_door_y = peak_door_y.max(y);
                            physics.set_kinematic_target(
                                &entity_id,
                                Vec3::new(7.5, y, -4.0),
                                glam::Quat::IDENTITY,
                            );
                        }
                    }
                }
                _ => {}
            }
        }

        cc.update(
            &mut physics,
            dt,
            Vec3::Z,
            true,
            false,
            false,
            RootMotionDelta::default(),
            false,
            None,
            None,
            None,
            None,
        );
        physics.step(dt, Some(&mut raw_triggers));
    }

    let beacon_deg = beacon_yaw_rad.to_degrees();
    if (beacon_deg - 300.0).abs() > 2.0 {
        bail!("Expected beacon ~300 deg after 4s, got {beacon_deg:.2}");
    }
    let final_door_y = entity_snaps[door_idx].position[1];
    if peak_door_y < initial_door_y + 2.4 {
        bail!(
            "SlidingDoor.ts did not open past self-overlap threshold on real Rapier trigger overlap (peak_y={peak_door_y:.2})"
        );
    }
    if (final_door_y - initial_door_y).abs() > 0.05 {
        bail!(
            "SlidingDoor.ts failed to close back to baseY={initial_door_y:.2} after player exited trigger (final_y={final_door_y:.2})"
        );
    }
    if cc.position.z < -1.0 {
        bail!(
            "Player did not walk through opened SlidingGate (z={:.2})",
            cc.position.z
        );
    }
    println!(
        "PASS: Real TS scripts (Rotator.ts + SlidingDoor.ts) ran in embedded QuickJS-NG: beacon={beacon_deg:.1} deg, door peak Y={peak_door_y:.2}m -> closed Y={final_door_y:.2}m, player crossed to z={:.2}m!",
        cc.position.z
    );
    vm.dispose();

    println!("--- 4b. Native QuickJS-NG Health.ts + DamageZone.ts + Real Rapier Hit Detection ---");
    {
        let mut combat_scripts = BTreeSet::new();
        combat_scripts.insert("scripts/Health.ts".to_string());
        combat_scripts.insert("scripts/DamageZone.ts".to_string());
        let combat_bundle =
            bundle_ts_scripts_with_esbuild(&project_root, assets_dir, &combat_scripts, false)?;

        let mut combat_phys = PhysicsWorld::new([0.0, -16.0, 0.0]);
        combat_phys.create_entity_physics(dojo_physics::EntityPhysicsParams {
            entity_id: "enemy_target".into(),
            body_type: dojo_physics::BodyKind::Fixed,
            position: Vec3::new(0.0, 1.0, 1.5),
            shape: dojo_physics::ColliderShapeKind::Box,
            size: [1.0, 2.0, 1.0],
            ..Default::default()
        });
        combat_phys.register_entity_tags("enemy_target".into(), vec!["enemy".into()]);
        combat_phys.create_entity_physics(dojo_physics::EntityPhysicsParams {
            entity_id: "ally_target".into(),
            body_type: dojo_physics::BodyKind::Fixed,
            position: Vec3::new(0.0, 1.0, -1.5),
            shape: dojo_physics::ColliderShapeKind::Box,
            size: [1.0, 2.0, 1.0],
            ..Default::default()
        });
        combat_phys.register_entity_tags("ally_target".into(), vec!["ally".into()]);
        combat_phys.flush_query_pipeline();

        let combat_phys = Arc::new(std::sync::RwLock::new(combat_phys));
        let phys_weak = Arc::downgrade(&combat_phys);
        let mut cvm = QuickJsScriptVm::new()?;
        cvm.set_physics_query_handler(Some(Arc::new(move |req| {
            if let Some(p) = phys_weak.upgrade() {
                if let Ok(guard) = p.try_read() {
                    return guard.execute_query(req);
                }
            }
            dojo_schema::PhysicsQueryResponse::default()
        })));
        cvm.load_bundle(&combat_bundle)?;

        let combat_entities = vec![
            ScriptEntitySnapshot {
                id: "damage_aura".into(),
                name: "DamageAura".into(),
                parent_id: None,
                enabled: true,
                mobility: EntityMobility::Static,
                tags: vec!["hazard".into()],
                position: [0.0, 1.0, 0.0],
                rotation_deg: [0.0, 0.0, 0.0],
                quaternion: [0.0, 0.0, 0.0, 1.0],
                scale: [1.0, 1.0, 1.0],
                components: vec![],
            },
            ScriptEntitySnapshot {
                id: "enemy_target".into(),
                name: "Enemy".into(),
                parent_id: None,
                enabled: true,
                mobility: EntityMobility::Static,
                tags: vec!["enemy".into()],
                position: [0.0, 1.0, 1.5],
                rotation_deg: [0.0, 0.0, 0.0],
                quaternion: [0.0, 0.0, 0.0, 1.0],
                scale: [1.0, 1.0, 1.0],
                components: vec![],
            },
            ScriptEntitySnapshot {
                id: "ally_target".into(),
                name: "Ally".into(),
                parent_id: None,
                enabled: true,
                mobility: EntityMobility::Static,
                tags: vec!["ally".into()],
                position: [0.0, 1.0, -1.5],
                rotation_deg: [0.0, 0.0, 0.0],
                quaternion: [0.0, 0.0, 0.0, 1.0],
                scale: [1.0, 1.0, 1.0],
                components: vec![],
            },
        ];
        let combat_mounts = vec![
            MountedScriptSpec {
                entity_id: "damage_aura".into(),
                script_path: "scripts/DamageZone.ts".into(),
                props: serde_json::json!({
                    "damage": 60,
                    "tickInterval": 0.25,
                    "requiredTag": "enemy",
                    "overlapRadius": 3.0
                }),
            },
            MountedScriptSpec {
                entity_id: "enemy_target".into(),
                script_path: "scripts/Health.ts".into(),
                props: serde_json::json!({
                    "maxHealth": 100,
                    "armor": 10,
                    "invulnerableDuration": 0.1,
                    "disableOnDeath": true
                }),
            },
            MountedScriptSpec {
                entity_id: "ally_target".into(),
                script_path: "scripts/Health.ts".into(),
                props: serde_json::json!({ "maxHealth": 100 }),
            },
        ];

        cvm.mount_scripts(&combat_entities, &combat_mounts)?;
        cvm.start_all()?;

        let mut enemy_died = false;
        let mut enemy_disabled = false;
        let mut ally_damaged = false;
        let c_input = ScriptInputSnapshot::default();
        for f in 0..45 {
            let muts = cvm.fixed_update(dt, f as f32 * dt, &combat_entities, &c_input, &[])?;
            for m in muts {
                match m {
                    ScriptWorldMutation::EmitSignal { entity_id, signal, .. } => {
                        if entity_id == "enemy_target" && signal == "onDied" {
                            enemy_died = true;
                        }
                        if entity_id == "ally_target" && signal == "onDamaged" {
                            ally_damaged = true;
                        }
                    }
                    ScriptWorldMutation::SetEnabled { entity_id, enabled } => {
                        if entity_id == "enemy_target" && !enabled {
                            enemy_disabled = true;
                        }
                        if let Ok(mut p) = combat_phys.write() {
                            p.set_entity_enabled(&entity_id, enabled);
                        }
                    }
                    _ => {}
                }
            }
        }
        if !enemy_died || !enemy_disabled || ally_damaged {
            bail!(
                "Native Health+HitDetection failed (enemy_died={enemy_died}, enemy_disabled={enemy_disabled}, ally_damaged={ally_damaged})"
            );
        }
        let ray_after_death = combat_phys
            .read()
            .unwrap()
            .query_raycast(
                Vec3::new(0.0, 1.0, 0.0),
                Vec3::Z,
                10.0,
                &dojo_schema::PhysicsQueryFilter::default(),
            );
        if ray_after_death.is_some() {
            bail!("Dead & disabled enemy collider must not be hit by subsequent raycast");
        }
        cvm.dispose();
        println!("PASS: Real TS Health.ts + DamageZone.ts + Rapier overlapSphere/raycast verified in QuickJS-NG.");
    }

    println!("--- 5. Native Full 35-DB / 717-Clip GASP Dense Chooser Motion Matching ---");
    let t_mm = std::time::Instant::now();
    let chooser_rel = "motion/gasp_dense/CHT_GASP_Dense.dchooser.json";
    let chooser_doc: PoseSearchChooserDoc =
        serde_json::from_str(&std::fs::read_to_string(assets_dir.join(chooser_rel))?)?;
    let norm_rel = "motion/gasp_dense/PSN_GASP_Dense_All.dnorm.json";
    let norm_doc: PoseSearchNormalizationSetDoc =
        serde_json::from_str(&std::fs::read_to_string(assets_dir.join(norm_rel))?)?;
    let chooser_dbs = collect_chooser_database_paths(&chooser_doc);
    if chooser_dbs.len() != 35 || norm_doc.databases.len() != 35 {
        bail!(
            "Expected 35 GASP Dense DBs, got chooser={} norm={}",
            chooser_dbs.len(),
            norm_doc.databases.len()
        );
    }

    let mut db_docs = Vec::with_capacity(35);
    let mut schema_paths = BTreeSet::new();
    let mut anim_paths_set = BTreeSet::new();
    for db_rel in &norm_doc.databases {
        let ddoc: PoseSearchDatabaseDoc =
            serde_json::from_str(&std::fs::read_to_string(assets_dir.join(db_rel))?)?;
        schema_paths.insert(ddoc.schema_path.clone());
        for a in &ddoc.assets {
            if a.enabled {
                anim_paths_set.insert(a.anim_path.clone());
            }
        }
        db_docs.push((db_rel.clone(), ddoc));
    }
    let unique_anims: Vec<String> = anim_paths_set.into_iter().collect();
    if unique_anims.len() != 717 || schema_paths.len() != 4 {
        bail!(
            "Expected 717 unique .danim clips and 4 schemas, got {} clips / {} schemas",
            unique_anims.len(),
            schema_paths.len()
        );
    }

    let mut compiled_schemas = HashMap::new();
    for sp in &schema_paths {
        let sdoc: PoseSearchSchemaDoc =
            serde_json::from_str(&std::fs::read_to_string(assets_dir.join(sp))?)?;
        compiled_schemas.insert(sp.clone(), compile_pose_search_schema(&sdoc));
    }

    let num_threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let clip_chunk = unique_anims.len().div_ceil(num_threads);
    let decoded_clips: Vec<(String, Arc<DanimClip>)> = std::thread::scope(|s| {
        let handles: Vec<_> = unique_anims
            .chunks(clip_chunk)
            .map(|chunk| {
                s.spawn(move || {
                    chunk
                        .iter()
                        .map(|rel| {
                            let bytes = std::fs::read(assets_dir.join(rel))
                                .expect("read .danim during verify");
                            let clip = DanimClip::decode(&bytes).expect("decode .danim");
                            (rel.clone(), Arc::new(clip))
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        let mut out = Vec::with_capacity(unique_anims.len());
        for h in handles {
            out.extend(h.join().expect("clip worker panicked"));
        }
        out
    });
    let clips_by_path: HashMap<String, Arc<DanimClip>> = decoded_clips.into_iter().collect();
    let sample_clip = clips_by_path
        .get("animations/GASP/Run/M_Neutral_Run_Loop_F.danim")
        .context("Missing M_Neutral_Run_Loop_F.danim")?;
    let skeleton = Arc::new(DojoSkeleton::from_danim(sample_clip));

    let db_chunk = db_docs.len().div_ceil(num_threads);
    let raw_entries: Vec<ExtractedDatabaseRawFeatures> = std::thread::scope(|s| {
        let handles: Vec<_> = db_docs
            .chunks(db_chunk)
            .map(|chunk| {
                let schemas_ref = &compiled_schemas;
                let skel_ref = skeleton.as_ref();
                let clips_ref = &clips_by_path;
                s.spawn(move || {
                    chunk
                        .iter()
                        .map(|(db_path, db_doc)| {
                            extract_database_raw_features(
                                db_doc.clone(),
                                schemas_ref[&db_doc.schema_path].clone(),
                                skel_ref,
                                clips_ref,
                                db_path.clone(),
                                db_doc.schema_path.clone(),
                            )
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        let mut out = Vec::with_capacity(db_docs.len());
        for h in handles {
            out.extend(h.join().expect("extract worker panicked"));
        }
        out
    });

    let norm_res = build_normalized_pose_search_indices(raw_entries);
    let mut norm_sets = HashMap::new();
    norm_sets.insert(norm_rel.to_string(), norm_doc);
    let primary_db = chooser_doc
        .fallback_database_path
        .clone()
        .unwrap_or_else(|| "motion/gasp_dense/databases/PSD_Dense_Stand_Idles.dmm.json".to_string());
    let bundle = ReadonlyMotionMatchingBundle::from_chooser(
        chooser_rel.to_string(),
        skeleton.signature.clone(),
        chooser_doc,
        norm_res.indices_by_path,
        primary_db,
        clips_by_path,
        norm_sets,
    )
    .context("Failed building chooser bundle")?;

    let mut ctrl = MotionMatchingController::new(skeleton.clone());
    ctrl.set_bundle(&bundle);
    let mut pose = Pose::new(skeleton.bone_count());
    let run_ctx = MotionMatchingQueryContext {
        movement_mode: MotionMovementMode::OnGround,
        stance: MotionStance::Stand,
        movement_state: MotionMovementState::Moving,
        gait: MotionGait::Run,
        speed_2d: 4.8,
        ..Default::default()
    };
    ctrl.update(
        1.0 / 60.0,
        Vec3::ZERO,
        glam::Quat::IDENTITY,
        Vec3::new(0.0, 0.0, 4.8),
        Vec3::Z,
        true,
        true,
        &mut pose,
        Some(&run_ctx),
        Some(5.0),
        Some(0.0),
        true,
        None,
    );
    let mm_snap = ctrl.get_debug_snapshot(true);

    let pred = TrajectoryPredictor::default();
    let (pred_pos, _) = pred.predict_point(Vec3::ZERO, Vec3::Z, 4.4, 0.7);
    let mut inert = PoseInertializer::new(skeleton.bone_count());
    let p_a = Pose::new(skeleton.bone_count());
    let mut p_b = Pose::new(skeleton.bone_count());
    inert.request_transition(&p_a, &p_b, 0.2);
    inert.apply(&mut p_b, 0.25);

    if norm_res.total_poses < 60_000
        || !mm_snap.winning_database_name.contains("Stand_Run")
        || pred_pos.z <= 1.0
        || inert.is_active()
    {
        bail!(
            "Motion Matching native suite failed (poses={}, winner={})",
            norm_res.total_poses,
            mm_snap.winning_database_name
        );
    }
    println!(
        "PASS: Full GASP Dense Chooser verified — 35 DBs, 4 schemas, 717 clips, {} poses in {:.1} ms (Run winner={}, clip={}).",
        norm_res.total_poses,
        t_mm.elapsed().as_secs_f64() * 1000.0,
        mm_snap.winning_database_name,
        mm_snap.current_clip_name,
    );

    println!("--- 6. Native VFX Determinism (All .dvfx.json seek(t) + Lightning) ---");
    let mut vfx_count = 0usize;
    for entry in std::fs::read_dir(assets_dir.join("vfx"))? {
        let p = entry?.path();
        if p.file_name()
            .and_then(|s| s.to_str())
            .map(|n| n.ends_with(".dvfx.json"))
            .unwrap_or(false)
        {
            let vdoc: VfxDocument = serde_json::from_str(&std::fs::read_to_string(&p)?)?;
            let mut a = VfxInstanceSim::new(vdoc.clone(), 1337);
            let mut b = VfxInstanceSim::new(vdoc, 1337);
            a.seek(0.45);
            b.seek(0.90);
            b.seek(0.10);
            b.seek(0.45);
            if a.compute_digest().to_bits() != b.compute_digest().to_bits() {
                bail!("VFX seek(0.45) determinism mismatch on {:?}", p);
            }
            vfx_count += 1;
        }
    }
    let arc = generate_lightning_arc(Vec3::ZERO, Vec3::new(0.0, 3.0, 2.0), 4, 0.35, 42);
    if vfx_count < 6 || arc.len() != 17 {
        bail!("VFX native suite failed (vfx_count={vfx_count})");
    }
    println!("PASS: Verified all {vfx_count} .dvfx.json assets bit-for-bit seek(t) + 17-point procedural lightning.");

    println!("\nALL NATIVE DOJO-CLI VERIFICATION CHECKS PASSED!");
    Ok(())
}

fn cmd_pack(
    assets_dir: &Path,
    entry_scene: &str,
    out_dir: &Path,
    app_name: &str,
    target: &str,
) -> Result<()> {
    let project_root = std::env::current_dir()?;
    println!("=== Dojo Native Packager ===");
    println!("  Entry scene : {entry_scene}");
    println!("  Target      : {target}");
    println!("  Output dir  : {}", out_dir.display());

    // 1. Dependency closure
    let (mut asset_files, script_files) = collect_dependency_closure(assets_dir, entry_scene)?;
    println!(
        "  [1/4] Closure scanned: {} assets, {} TS scripts",
        asset_files.len(),
        script_files.len()
    );

    // 2. Bundle TS scripts via esbuild and pull any hardcoded asset paths from scripts
    let bundle_js = bundle_ts_scripts_with_esbuild(&project_root, assets_dir, &script_files, true)?;
    let script_extra_assets =
        collect_script_bundle_asset_refs(assets_dir, &bundle_js, &mut asset_files)?;
    println!(
        "  [2/4] Bundled gameplay scripts via esbuild ({} bytes, +{} script-referenced assets)",
        bundle_js.len(),
        script_extra_assets
    );

    // 3. Build Zstd-compressed .dpak archive
    let mut writer = DpakWriter::new(entry_scene);
    for rel in &asset_files {
        let bytes = std::fs::read(assets_dir.join(rel))
            .with_context(|| format!("Failed reading asset {rel}"))?;
        writer.add_bytes(rel, bytes);
    }
    if !bundle_js.is_empty() {
        writer.add_bytes("__dojo_scripts.bundle.js", bundle_js.into_bytes());
    }

    // 4. Assemble target output
    std::fs::create_dir_all(out_dir)?;

    if target == "android" || target == "pak" {
        let dpak_path = out_dir.join("game.dpak");
        let idx = writer.write_to_file(&dpak_path)?;
        let pak_size = std::fs::metadata(&dpak_path)?.len();
        println!(
            "  [3/4] Wrote {} ({} entries, {:.2} MB compressed)",
            dpak_path.display(),
            idx.entries.len(),
            pak_size as f64 / (1024.0 * 1024.0)
        );
        println!("  [4/4] Asset package ready for {target} target.");
        return Ok(());
    }

    // Locate compiled dojo-player binary (prefer release, fall back to debug)
    // Windows 可执行文件带 `.exe` 后缀，缺失会导致打包在「找不到播放器二进制」处失败。
    let player_exe = format!("dojo-player{}", std::env::consts::EXE_SUFFIX);
    let release_bin = project_root.join("target/release").join(&player_exe);
    let debug_bin = project_root.join("target/debug").join(&player_exe);
    let player_bin = if release_bin.is_file() {
        release_bin
    } else if debug_bin.is_file() {
        debug_bin
    } else {
        bail!(
            "Prebuilt dojo-player binary not found at target/release/{player_exe} or target/debug/{player_exe}. Build it first with `npm run build:player` (or `cargo build -p dojo-player --release`), then click Export Native again."
        );
    };

    #[cfg(target_os = "macos")]
    {
        let app_bundle = out_dir.join(format!("{app_name}.app"));
        let macos_dir = app_bundle.join("Contents/MacOS");
        let res_dir = app_bundle.join("Contents/Resources");
        std::fs::create_dir_all(&macos_dir)?;
        std::fs::create_dir_all(&res_dir)?;

        let dpak_path = res_dir.join("game.dpak");
        let idx = writer.write_to_file(&dpak_path)?;
        let pak_size = std::fs::metadata(&dpak_path)?.len();
        println!(
            "  [3/4] Wrote game.dpak ({} entries, {:.2} MB compressed)",
            idx.entries.len(),
            pak_size as f64 / (1024.0 * 1024.0)
        );

        let dest_bin = macos_dir.join(app_name);
        std::fs::copy(&player_bin, &dest_bin)?;

        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key><string>{app_name}</string>
    <key>CFBundleExecutable</key><string>{app_name}</string>
    <key>CFBundleIdentifier</key><string>com.dojo.game.{app_name}</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>0.1.0</string>
    <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
"#
        );
        std::fs::write(app_bundle.join("Contents/Info.plist"), plist)?;
        let bin_size = std::fs::metadata(&dest_bin)?.len();
        println!(
            "  [4/4] Packaged standalone macOS Metal app: {} (binary {:.2} MB, total {:.2} MB)",
            app_bundle.display(),
            bin_size as f64 / (1024.0 * 1024.0),
            (bin_size + pak_size) as f64 / (1024.0 * 1024.0),
        );
    }

    #[cfg(not(target_os = "macos"))]
    {
        let dpak_path = out_dir.join("game.dpak");
        let idx = writer.write_to_file(&dpak_path)?;
        let dest_bin = out_dir.join(if cfg!(windows) {
            format!("{app_name}.exe")
        } else {
            app_name.to_string()
        });
        std::fs::copy(&player_bin, &dest_bin).with_context(|| {
            format!(
                "Failed to copy {} -> {}（Windows 上若目标 exe 正在运行会因文件占用而失败，请先关闭已打包的游戏后重试）",
                player_bin.display(),
                dest_bin.display()
            )
        })?;
        println!(
            "  [4/4] Packaged standalone native build in {} ({} assets)",
            out_dir.display(),
            idx.entries.len()
        );
    }

    Ok(())
}

fn build_data_init_js(assets_dir: &Path) -> String {
    fn walk(base: &Path, dir: &Path, out: &mut String) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                walk(base, &p, out);
            } else if p.is_file() {
                let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if name.ends_with(".ddata.json") || name.ends_with(".dtable.json") {
                    if let (Ok(raw), Ok(rel)) =
                        (std::fs::read_to_string(&p), p.strip_prefix(base))
                    {
                        let rel_str = normalize_rel_path(&rel.to_string_lossy());
                        if name.ends_with(".ddata.json") {
                            if let Ok(doc) = serde_json::from_str::<DataAssetDoc>(&raw) {
                                if let (Ok(k), Ok(v)) = (
                                    serde_json::to_string(&rel_str),
                                    serde_json::to_string(&doc.data),
                                ) {
                                    out.push_str(&format!(
                                        "globalThis.__DOJO_DATA_ASSETS__[{k}] = {v};\n"
                                    ));
                                }
                            }
                        } else if let Ok(doc) = serde_json::from_str::<DataTableDoc>(&raw) {
                            if let (Ok(k), Ok(v)) = (
                                serde_json::to_string(&rel_str),
                                serde_json::to_string(&doc),
                            ) {
                                out.push_str(&format!(
                                    "globalThis.__DOJO_DATA_TABLES__[{k}] = {v};\n"
                                ));
                            }
                        }
                    }
                }
            }
        }
    }
    let mut out = String::from(
        "globalThis.__DOJO_DATA_ASSETS__ = globalThis.__DOJO_DATA_ASSETS__ || Object.create(null);\n\
         globalThis.__DOJO_DATA_TABLES__ = globalThis.__DOJO_DATA_TABLES__ || Object.create(null);\n",
    );
    walk(assets_dir, assets_dir, &mut out);
    out
}

fn cmd_verify_scripts(assets_dir: &Path, entry_scene: &str) -> Result<()> {
    let project_root = std::env::current_dir()?;
    println!("=== Native Full-Scene Gameplay Script Parity Verification ===");
    println!("  Entry scene : {entry_scene}");

    let (doc, resolved) = load_scene_and_resolve(assets_dir, entry_scene)?;
    let (_, script_files) = collect_dependency_closure(assets_dir, entry_scene)?;
    let bundle_js = bundle_ts_scripts_with_esbuild(&project_root, assets_dir, &script_files, true)?;
    let data_init_js = build_data_init_js(assets_dir);

    let mut physics = PhysicsWorld::new(
        doc.world_settings
            .as_ref()
            .map(|w| w.gravity)
            .unwrap_or([0.0, -16.0, 0.0]),
    );
    physics.build_from_resolved_scene(&resolved);
    physics.flush_query_pipeline();
    let physics = Arc::new(std::sync::RwLock::new(physics));

    let mut vm = QuickJsScriptVm::new()?;
    let phys_weak = Arc::downgrade(&physics);
    vm.set_physics_query_handler(Some(Arc::new(move |req| {
        if let Some(p) = phys_weak.upgrade() {
            if let Ok(guard) = p.try_read() {
                return guard.execute_query(req);
            }
        }
        dojo_schema::PhysicsQueryResponse::default()
    })));
    vm.set_bone_pose_query_handler(Some(Arc::new(|_eid, _bone, _off| {
        Some(([0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]))
    })));
    vm.load_bundle(&data_init_js)?;
    vm.load_bundle(&bundle_js)?;

    let mobilities = resolve_entity_mobilities(&resolved);
    let mut entity_snaps = Vec::new();
    let mut mounts = Vec::new();
    for r in &resolved {
        let e = &r.entity;
        let mobility = mobilities
            .get(&e.id)
            .copied()
            .unwrap_or_else(|| e.inferred_base_mobility());
        entity_snaps.push(ScriptEntitySnapshot {
            id: e.id.clone(),
            name: e.name.clone(),
            parent_id: e.parent_id.clone(),
            enabled: e.enabled,
            mobility,
            tags: e.tags.clone(),
            position: e.transform.position,
            rotation_deg: e.transform.rotation,
            quaternion: [0.0, 0.0, 0.0, 1.0],
            scale: e.transform.scale,
            components: e.components.clone(),
        });
        for c in &e.components {
            if c.kind == "script" && c.enabled {
                if let Some(ref sp) = c.script {
                    if !sp.is_empty() {
                        mounts.push(MountedScriptSpec {
                            entity_id: e.id.clone(),
                            script_path: sp.clone(),
                            props: serde_json::to_value(&c.props)?,
                        });
                    }
                }
            }
        }
    }

    println!(
        "  Mounting {} scripts across {} entities...",
        mounts.len(),
        entity_snaps.len()
    );
    vm.mount_scripts(&entity_snaps, &mounts)?;
    let start_muts = vm.start_all()?;

    let mut script_errors = Vec::new();
    let mut saw_space_jump_disabled = false;
    let mut saw_player_hud = false;
    let mut saw_play_player_action = false;
    let mut saw_script_ui_layer = false;
    let mut saw_surface_configure = false;
    let mut saw_touch_quickbar = false;

    let mut inspect = |muts: &[ScriptWorldMutation], touch_mode: bool| {
        for m in muts {
            match m {
                ScriptWorldMutation::Log(entry) if entry.level == "error" => {
                    script_errors.push(format!(
                        "{:?} @ {:?}: {}",
                        entry.entity_id, entry.script_path, entry.message
                    ));
                }
                ScriptWorldMutation::SurfaceConfigure { .. } => {
                    saw_surface_configure = true;
                }
                ScriptWorldMutation::SetScriptUiLayer { layer } => {
                    saw_script_ui_layer = true;
                    if touch_mode
                        && layer.layer_id == "equip_hud_quickbar"
                        && layer.root.as_ref().is_some_and(|r| {
                            r.children.iter().any(|c| c.style.top.is_some())
                        })
                    {
                        saw_touch_quickbar = true;
                    }
                }
                ScriptWorldMutation::RuntimeCommand { command } => match command.as_ref() {
                    dojo_schema::RuntimeCommand::SetPieSpaceJumpEnabled { enabled, .. }
                        if !*enabled =>
                    {
                        saw_space_jump_disabled = true;
                    }
                    dojo_schema::RuntimeCommand::SetPiePlayerHud { hud, .. }
                        if hud.active && !hud.skills.is_empty() =>
                    {
                        saw_player_hud = true;
                    }
                    dojo_schema::RuntimeCommand::PlayPiePlayerAction { .. } => {
                        saw_play_player_action = true;
                    }
                    _ => {}
                },
                _ => {}
            }
        }
    };

    inspect(&start_muts, false);

    let dt = 1.0 / 60.0;
    for f in 0..10 {
        let touch_mode = f >= 5;
        let mut input = ScriptInputSnapshot {
            ui_touch_layout: touch_mode,
            camera_yaw: std::f32::consts::PI,
            aim_world_pos: Some([0.0, 0.0, 3.0]),
            ..Default::default()
        };
        if f == 2 {
            input.keys_down.push("MouseLeft".to_string());
            input.keys_pressed.push("MouseLeft".to_string());
        } else if f == 6 {
            input.keys_down.push("KeyQ".to_string());
            input.keys_pressed.push("KeyQ".to_string());
        }
        let fm = vm.fixed_update(dt, (f + 1) as f32 * dt, &entity_snaps, &input, &[])?;
        inspect(&fm, touch_mode);
        let mut up_input = input;
        up_input.ui_events.clear();
        let um = vm.update(dt, (f + 1) as f32 * dt, &entity_snaps, &up_input)?;
        inspect(&um, touch_mode);
    }

    vm.dispose();

    if !script_errors.is_empty() {
        bail!("Script runtime errors detected:\n  {}", script_errors.join("\n  "));
    }
    if !saw_space_jump_disabled || !saw_player_hud || !saw_play_player_action {
        bail!(
            "Combat controller parity check failed (space_jump_disabled={saw_space_jump_disabled}, player_hud={saw_player_hud}, play_player_action={saw_play_player_action})"
        );
    }
    if !saw_script_ui_layer || !saw_touch_quickbar {
        bail!(
            "InventoryUi parity check failed (script_ui_layer={saw_script_ui_layer}, touch_quickbar={saw_touch_quickbar})"
        );
    }
    if !saw_surface_configure {
        bail!("ElementalSurfaceManager parity check failed (surface_configure=false)");
    }

    println!(
        "PASS: All {} real project scripts mounted & stepped with ZERO faults (combat actions={}, HUD={}, InventoryUI touch={}, SurfaceField={}).",
        mounts.len(),
        saw_play_player_action,
        saw_player_hud,
        saw_touch_quickbar,
        saw_surface_configure
    );
    Ok(())
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let sub = args.get(1).map(|s| s.as_str()).unwrap_or("help");
    match sub {
        "verify" => {
            let assets = args
                .windows(2)
                .find(|w| w[0] == "--assets")
                .map(|w| PathBuf::from(&w[1]))
                .unwrap_or_else(|| PathBuf::from("assets"));
            cmd_verify(&assets)
        }
        "verify-scripts" => {
            let assets = args
                .windows(2)
                .find(|w| w[0] == "--assets")
                .map(|w| PathBuf::from(&w[1]))
                .unwrap_or_else(|| PathBuf::from("assets"));
            let entry = args
                .windows(2)
                .find(|w| w[0] == "--entry")
                .map(|w| w[1].clone())
                .unwrap_or_else(|| "scenes/Playground.dscene.json".to_string());
            cmd_verify_scripts(&assets, &entry)
        }
        "pack" => {
            let assets = args
                .windows(2)
                .find(|w| w[0] == "--assets")
                .map(|w| PathBuf::from(&w[1]))
                .unwrap_or_else(|| PathBuf::from("assets"));
            let entry = args
                .windows(2)
                .find(|w| w[0] == "--entry")
                .map(|w| w[1].clone())
                .unwrap_or_else(|| "scenes/AsterPort.dscene.json".to_string());
            let out = args
                .windows(2)
                .find(|w| w[0] == "--out")
                .map(|w| PathBuf::from(&w[1]))
                .unwrap_or_else(|| PathBuf::from("dist-native"));
            let name = args
                .windows(2)
                .find(|w| w[0] == "--name")
                .map(|w| w[1].clone())
                .unwrap_or_else(|| "DojoGame".to_string());
            let target = args
                .windows(2)
                .find(|w| w[0] == "--target")
                .map(|w| w[1].clone())
                .unwrap_or_else(|| "desktop".to_string());
            cmd_pack(&assets, &entry, &out, &name, &target)
        }
        _ => {
            println!("dojo-cli v{}", env!("CARGO_PKG_VERSION"));
            println!("Usage:");
            println!("  dojo-cli verify [--assets <dir>]");
            println!("  dojo-cli pack --entry <scene> --out <dir> [--assets <dir>] [--name <AppName>] [--target desktop|android|pak]");
            Ok(())
        }
    }
}
