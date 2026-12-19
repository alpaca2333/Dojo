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
        base_color: Color::linear_rgba(0.25, 0.5, 0.75, 0.8),
        double_sided: true,
        ..default()
    };
    let draw = crate::mesh_overlay::overlay_variant(&material, &source);
    assert_eq!(draw.base.alpha_mode, AlphaMode::Blend);
    assert_eq!(material.base.alpha_mode, AlphaMode::Opaque);
    assert_eq!(draw.extension.parameters.alpha.x, 0.3);
    assert_eq!(material.extension.parameters.alpha.x, -1.0);
    assert_eq!(
        draw.extension.parameters.source_color,
        Vec4::new(0.25, 0.5, 0.75, 0.8)
    );
    assert_eq!(material.extension.parameters.source_color, Vec4::ONE);
    assert!(draw.base.double_sided);
    assert_eq!(draw.base.cull_mode, None);

    // Opaque sources also forward base color and texture to overlay shaders without enabling cutout.
    let opaque_source = StandardMaterial {
        alpha_mode: AlphaMode::Opaque,
        base_color: Color::linear_rgba(0.9, 0.4, 0.2, 1.0),
        base_color_texture: Some(Handle::default()),
        ..default()
    };
    let opaque_draw = crate::mesh_overlay::overlay_variant(&material, &opaque_source);
    assert_eq!(opaque_draw.extension.parameters.alpha.x, -1.0);
    assert_eq!(opaque_draw.extension.parameters.alpha.z, 1.0);
    assert!(opaque_draw.extension.mask.is_some());
    assert_eq!(
        opaque_draw.extension.parameters.source_color,
        Vec4::new(0.9, 0.4, 0.2, 1.0)
    );
}

#[test]
fn blur_overlay_material_asset_is_valid() {
    let doc: SurfaceMaterialDoc = serde_json::from_str(include_str!(
        "../../../../assets/materials/BlurOverlay.dmat.json"
    ))
    .unwrap();
    doc.validate().unwrap();
    assert_eq!(doc.shader, "materials/BlurOverlay.wesl");
    assert_eq!(
        doc.vertex_shader.as_deref(),
        Some("materials/BlurOverlay.wesl")
    );
    let params = doc.parameters.expect("BlurOverlay should define parameters");
    assert!(params.amplitude > 0.0);
    assert!(params.frequency >= 30.0);
}

#[test]
fn unselectable_phase_and_afterimage_assets_and_variants_are_valid() {
    let phase_doc: SurfaceMaterialDoc = serde_json::from_str(include_str!(
        "../../../../assets/materials/UnselectablePhase.dmat.json"
    ))
    .unwrap();
    phase_doc.validate().unwrap();
    assert_eq!(phase_doc.shader, "materials/UnselectablePhase.wesl");
    assert_eq!(
        phase_doc.vertex_shader.as_deref(),
        Some("materials/UnselectablePhase.wesl")
    );

    let ghost_doc: SurfaceMaterialDoc = serde_json::from_str(include_str!(
        "../../../../assets/materials/UnselectableAfterimage.dmat.json"
    ))
    .unwrap();
    ghost_doc.validate().unwrap();
    assert_eq!(ghost_doc.shader, "materials/UnselectableAfterimage.wesl");
    assert_eq!(
        ghost_doc.vertex_shader.as_deref(),
        Some("materials/UnselectableAfterimage.wesl")
    );

    let mut template = LfpStyleMaterial::default();
    template.base.alpha_mode = AlphaMode::Premultiplied;
    let source = StandardMaterial {
        alpha_mode: AlphaMode::Mask(0.4),
        base_color: Color::linear_rgba(0.6, 0.7, 0.8, 0.9),
        base_color_texture: Some(Handle::default()),
        double_sided: true,
        ..default()
    };
    let phase = crate::mesh_overlay::phase_base_variant(&template, &source);
    assert_eq!(phase.base.alpha_mode, AlphaMode::Opaque);
    assert!(phase.base.double_sided);
    assert_eq!(phase.extension.parameters.alpha.x, 0.4);
    assert!(phase.extension.mask.is_some());

    // Afterimage derived from an already phase-swapped LfpStyleMaterial preserves cutout & mask.
    let mut ghost = LfpStyleMaterial::default();
    crate::mesh_overlay::apply_afterimage_variant(&mut ghost, &template, Some(&phase), None, 12.5, 0.34);
    assert_eq!(ghost.base.alpha_mode, AlphaMode::Premultiplied);
    assert!(ghost.base.double_sided);
    assert_eq!(ghost.extension.parameters.alpha.x, 0.4);
    assert!(ghost.extension.mask.is_some());
    assert!((ghost.extension.parameters.rim_noise.z - (-13.5)).abs() < 1e-5);
    assert!((ghost.extension.parameters.rim_noise.w - 0.34).abs() < 1e-5);
}
