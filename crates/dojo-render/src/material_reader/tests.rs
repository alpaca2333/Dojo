use super::*;
use dojo_schema::surface::SurfaceMaterialDoc;

#[test]
fn material_import_preserves_local_images_and_authored_shader() {
    let doc: SurfaceMaterialDoc = serde_json::from_str(include_str!(
        "../../../../assets/models/SchoolGirl/materials/MI_JAP_BODY_07.dmat.json"
    ))
    .unwrap();
    doc.validate().unwrap();
    let gltf = gltf_document(&doc);
    assert_eq!(gltf["materials"][0], doc.material);
    assert!(gltf["images"]
        .as_array()
        .unwrap()
        .iter()
        .all(|image| image["uri"].as_str().unwrap().starts_with("textures/")));
    assert_eq!(gltf["textures"].as_array().unwrap().len(), 2);
    assert!(!doc.dependencies().any(|path| path.ends_with(".glb")));
}

#[test]
fn material_overlay_is_a_variant_not_a_mutation() {
    let material = LfpStyleMaterial::default();
    let source = StandardMaterial {
        alpha_mode: AlphaMode::Mask(0.3),
        ..default()
    };
    let draw = crate::mesh_overlay::overlay_variant(&material, &source);
    assert_eq!(draw.base.alpha_mode, AlphaMode::Blend);
    assert_eq!(material.base.alpha_mode, AlphaMode::Opaque);
    assert_eq!(draw.extension.parameters.alpha.x, 0.3);
    assert_eq!(material.extension.parameters.alpha.x, -1.0);
}
