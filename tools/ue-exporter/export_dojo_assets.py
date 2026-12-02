"""
Dojo UE Headless Exporter (runs inside UnrealEditor-Cmd via -ExecutePythonScript)

Usage example:
  UnrealEditor-Cmd "/path/to/Project.uproject" \
    -run=pythonscript \
    -script="/Users/alpaca/Projects/Dojo/tools/ue-exporter/export_dojo_assets.py -- \
      --mesh=/Game/Characters/Mannequins/Meshes/SKM_Manny \
      --anims=/Game/Characters/Mannequins/Animations/MM_Idle,/Game/Characters/Mannequins/Animations/MM_Walk,/Game/Characters/Mannequins/Animations/MM_Run \
      --out=/Users/alpaca/Projects/Dojo/public/assets/imported"

Requires UE built-in plugins enabled in .uproject:
  - PythonScriptPlugin
  - GLTFExporter
"""

import argparse
import json
import os
import sys
import unreal


RETARGET_MODE_MAP = {
    unreal.BoneTranslationRetargetingMode.ANIMATION: "Animation",
    unreal.BoneTranslationRetargetingMode.SKELETON: "Skeleton",
    unreal.BoneTranslationRetargetingMode.ANIMATION_SCALED: "AnimationScaled",
    unreal.BoneTranslationRetargetingMode.ANIMATION_RELATIVE: "AnimationScaled",
    unreal.BoneTranslationRetargetingMode.ORIENT_AND_SCALE: "AnimationScaled",
}


def parse_args():
    argv = sys.argv[1:]
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    parser = argparse.ArgumentParser(description="Export UE SkeletalMesh + AnimSequences for Dojo")
    parser.add_argument("--mesh", required=True, help="UE package path to USkeletalMesh")
    parser.add_argument("--anims", default="", help="Comma-separated UE package paths to UAnimSequence assets")
    parser.add_argument("--out", required=True, help="Output directory for .glb and .meta.json")
    return parser.parse_args(argv)


def export_to_glb(asset, out_filepath: str):
    options = unreal.GLTFExportOptions()
    options.export_uniform_scale = 0.01  # cm -> m (standard glTF)
    options.export_preview_mesh = True
    options.export_material_inputs = unreal.GLTFMaterialBakeMode.SIMPLE

    messages = unreal.GLTFExportMessages()
    success = unreal.GLTFExporter.export_to_gltf(
        asset,
        out_filepath,
        options,
        set(),
        messages,
    )
    if not success:
        unreal.log_error(f"[DojoExporter] Failed to export {asset.get_path_name()} -> {out_filepath}")
        for err in messages.errors:
            unreal.log_error(f"  {err}")
    else:
        unreal.log(f"[DojoExporter] Exported {out_filepath}")
    return success


def extract_skeleton_meta(skel_mesh: unreal.SkeletalMesh) -> dict:
    skeleton: unreal.Skeleton = skel_mesh.skeleton
    retargeting_modes = {}

    # Read bone tree retargeting modes if exposed in editor Python API
    try:
        bone_tree = skeleton.get_editor_property("bone_tree")
        # Pair with reference skeleton bone names via AnimPose / Skeleton APIs if available
        for idx, node in enumerate(bone_tree):
            mode_enum = node.get_editor_property("translation_retargeting_mode")
            bone_name = str(skeleton.get_bone_name(idx)) if hasattr(skeleton, "get_bone_name") else None
            if bone_name and bone_name != "None":
                retargeting_modes[bone_name] = RETARGET_MODE_MAP.get(mode_enum, "Skeleton")
    except Exception as exc:
        unreal.log_warning(f"[DojoExporter] Could not read full bone_tree retargeting modes: {exc}")

    return {
        "rootBoneName": "root",
        "pelvisBoneName": "pelvis",
        "retargetingModes": retargeting_modes,
    }


def main():
    args = parse_args()
    os.makedirs(args.out, exist_ok=True)

    skel_mesh = unreal.EditorAssetLibrary.load_asset(args.mesh)
    if not skel_mesh or not isinstance(skel_mesh, unreal.SkeletalMesh):
        raise RuntimeError(f"Could not load USkeletalMesh at {args.mesh}")

    mesh_name = skel_mesh.get_name()
    mesh_glb_path = os.path.join(args.out, f"{mesh_name}.glb")
    export_to_glb(skel_mesh, mesh_glb_path)

    sidecar = {
        "assetName": mesh_name,
        "skeleton": extract_skeleton_meta(skel_mesh),
        "clips": {},
    }

    anim_paths = [p.strip() for p in args.anims.split(",") if p.strip()]
    for anim_path in anim_paths:
        anim_seq = unreal.EditorAssetLibrary.load_asset(anim_path)
        if not anim_seq or not isinstance(anim_seq, unreal.AnimSequence):
            unreal.log_warning(f"[DojoExporter] Skipping invalid AnimSequence: {anim_path}")
            continue

        anim_name = anim_seq.get_name()
        has_rm = bool(anim_seq.get_editor_property("enable_root_motion"))
        orig_force_lock = bool(anim_seq.get_editor_property("force_root_lock"))

        # Crucial: temporarily unlock force_root_lock during glTF bake so raw root bone track is preserved!
        if orig_force_lock:
            anim_seq.set_editor_property("force_root_lock", False)

        try:
            anim_glb_path = os.path.join(args.out, f"{anim_name}.glb")
            export_to_glb(anim_seq, anim_glb_path)
        finally:
            if orig_force_lock:
                anim_seq.set_editor_property("force_root_lock", True)

        sidecar["clips"][anim_name] = {
            "bEnableRootMotion": has_rm,
            "bLoop": True,
        }

    meta_path = os.path.join(args.out, f"{mesh_name}.meta.json")
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(sidecar, f, indent=2, ensure_ascii=False)

    unreal.log(f"[DojoExporter] Wrote sidecar metadata -> {meta_path}")


if __name__ == "__main__":
    main()
