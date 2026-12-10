use super::*;

fn assets() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../assets")
}

#[test]
fn schoolgirl_package_includes_cloth_and_body() {
    let (files, _) = collect_dependency_closure(
        &assets(),
        "scenes/SchoolGirl_Locomotion.dscene.json",
    )
    .unwrap();
    assert!(files.contains("cloth/SchoolGirl_Skirt.dcloth.json"));
    assert!(files.contains("physics/SchoolGirl_Body.dphysics.json"));
}

#[test]
fn package_rejects_cloth_for_another_model() {
    let result = collect_cloth_asset_closure(
        &assets(),
        "models/Other.glb",
        "models/SchoolGirl/SK_BP_LFPCharacter_LianQiShi_Merged.dmesh.json",
        &mut BTreeSet::new(),
    );
    assert!(result.unwrap_err().to_string().contains("Cloth model mismatch"));
}
