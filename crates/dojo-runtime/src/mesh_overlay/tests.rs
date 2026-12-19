use super::*;
use bevy::asset::AssetPlugin;

#[test]
fn material_roles_are_isolated_on_instances_of_one_model() {
    let mut app = App::new();
    app.add_plugins((MinimalPlugins, AssetPlugin::default()))
        .init_asset::<ModelSidecar>()
        .init_asset::<StandardMaterial>()
        .init_asset::<LfpStyleMaterial>()
        .add_systems(Update, prepare_mesh_overlays);
    let world = app.world_mut();
    let path = "materials/Shield.dmat.json";
    // Supply a loaded template directly; the test exercises resolution, not disk I/O.
    let handle: Handle<LfpStyleMaterial> = world.resource::<AssetServer>().load(path);
    let mut mats = world.resource_mut::<Assets<LfpStyleMaterial>>();
    mats.insert(handle.id(), LfpStyleMaterial::default())
        .unwrap();
    let original = mats.add(LfpStyleMaterial::default());
    let component: dojo_schema::ComponentDoc = serde_json::from_value(serde_json::json!({
        "type":"modelMesh", "props": {"overlayMaterial":path, "overlayExcludedSlots":["Eyes"],
        "materialOverrides":[{"slot":"Body","material":path}]}
    }))
    .unwrap();
    let spawn = |world: &mut World, config: ComponentMaterials| {
        let actor = world.spawn_empty().id();
        let model = world
            .spawn((
                ChildOf(actor),
                ModelMeshMeta {
                    asset_path: "shared.glb".into(),
                    cast_shadow: true,
                    receive_shadow: true,
                },
                MaterialState::default(),
                config,
            ))
            .id();
        let body = world
            .spawn((
                ChildOf(model),
                Mesh3d::default(),
                MeshMaterial3d(original.clone()),
                GltfMaterialName("Body".into()),
                RenderLayers::layer(3),
                SkinnedMesh {
                    inverse_bindposes: Handle::default(),
                    joints: vec![actor],
                },
            ))
            .id();
        world.spawn((
            ChildOf(model),
            Mesh3d::default(),
            MeshMaterial3d(original.clone()),
            GltfMaterialName("Eyes".into()),
        ));
        (actor, model, body)
    };
    let (actor, model, body) = spawn(world, ComponentMaterials::from_component(&component));
    let (_, _, other) = spawn(world, ComponentMaterials::default());
    app.update();
    let world = app.world_mut();
    assert_eq!(
        world
            .get::<MeshMaterial3d<LfpStyleMaterial>>(body)
            .unwrap()
            .0,
        handle
    );
    assert_eq!(
        world
            .get::<MeshMaterial3d<LfpStyleMaterial>>(other)
            .unwrap()
            .0,
        original
    );
    let draw = world
        .query_filtered::<Entity, With<OverlayDraw>>()
        .single(world)
        .unwrap();
    assert_eq!(world.get::<ChildOf>(draw).unwrap().parent(), body);
    assert_eq!(world.get::<SkinnedMesh>(draw).unwrap().joints, vec![actor]);
    assert_eq!(
        world.get::<RenderLayers>(draw),
        Some(&RenderLayers::layer(3))
    );
    assert_eq!(
        world
            .resource::<Assets<LfpStyleMaterial>>()
            .get(&handle)
            .unwrap()
            .base
            .alpha_mode,
        AlphaMode::Opaque
    );
    // A late cloth drawable is already deformed and must not acquire another skin.
    let cloth = world
        .spawn((
            ChildOf(model),
            Mesh3d::default(),
            MeshMaterial3d(original.clone()),
            GltfMaterialName("Skirt".into()),
        ))
        .id();
    app.update();
    let world = app.world_mut();
    let output = world.get::<Children>(cloth).unwrap()[0];
    assert!(world.get::<OverlayDraw>(output).is_some());
    assert!(world.get::<SkinnedMesh>(output).is_none());
    set_override(&mut world.commands(), actor, MeshOverlayOverride::None);
    app.update();
    assert!(app.world().get_entity(draw).is_err());
    assert!(app.world().get_entity(body).is_ok());
    set_override(
        &mut app.world_mut().commands(),
        actor,
        MeshOverlayOverride::Default,
    );
    app.update();
    let world = app.world_mut();
    assert_eq!(
        world
            .query_filtered::<Entity, With<OverlayDraw>>()
            .iter(world)
            .count(),
        2
    );
    world.despawn(actor);
    assert_eq!(
        world
            .query_filtered::<Entity, With<OverlayDraw>>()
            .iter(world)
            .count(),
        0
    );
    assert!(world.get_entity(other).is_ok());
}

#[test]
fn unselectable_replaces_base_with_phase_variant_and_restores_prior_override() {
    let mut app = App::new();
    app.add_plugins((MinimalPlugins, AssetPlugin::default()))
        .init_asset::<ModelSidecar>()
        .init_asset::<StandardMaterial>()
        .init_asset::<LfpStyleMaterial>()
        .add_systems(Update, prepare_mesh_overlays);

    let world = app.world_mut();
    let phase_handle: Handle<LfpStyleMaterial> = world
        .resource::<AssetServer>()
        .load(UNSELECTABLE_PHASE_MATERIAL);
    let flash_path = "materials/HitFlash.dmat.json";
    let flash_handle: Handle<LfpStyleMaterial> = world.resource::<AssetServer>().load(flash_path);
    let mut mats = world.resource_mut::<Assets<LfpStyleMaterial>>();
    let mut phase_mat = LfpStyleMaterial::default();
    phase_mat.base.alpha_mode = AlphaMode::Premultiplied;
    phase_mat.extension.parameters.emission_opacity = bevy::math::Vec4::new(0.8, 0.9, 1.0, 0.46);
    mats.insert(phase_handle.id(), phase_mat).unwrap();
    let mut flash_mat = LfpStyleMaterial::default();
    flash_mat.extension.parameters.emission_opacity = bevy::math::Vec4::new(2.0, 0.2, 0.2, 0.9);
    mats.insert(flash_handle.id(), flash_mat).unwrap();
    let base_mat = mats.add(LfpStyleMaterial::default());

    let actor = world.spawn_empty().id();
    let model = world
        .spawn((
            ChildOf(actor),
            ModelMeshMeta {
                asset_path: "character.glb".into(),
                cast_shadow: true,
                receive_shadow: true,
            },
            MaterialState::default(),
            ComponentMaterials::default(),
        ))
        .id();
    let body = world
        .spawn((
            ChildOf(model),
            Mesh3d::default(),
            MeshMaterial3d(base_mat.clone()),
            GltfMaterialName("Body".into()),
        ))
        .id();

    app.update();
    assert_eq!(
        app.world_mut()
            .query_filtered::<Entity, With<OverlayDraw>>()
            .iter(app.world())
            .count(),
        0,
        "No overlay draw before Unselectable"
    );

    // Script applies a hitflash override first.
    set_override(
        &mut app.world_mut().commands(),
        actor,
        MeshOverlayOverride::Material {
            binding: MeshOverlayBinding {
                material: flash_path.into(),
                excluded_slots: vec![],
            },
        },
    );
    app.update();
    let flash_draw_mat = {
        let world = app.world_mut();
        let draw = world
            .query_filtered::<Entity, With<OverlayDraw>>()
            .single(world)
            .unwrap();
        world
            .get::<MeshMaterial3d<LfpStyleMaterial>>(draw)
            .unwrap()
            .0
            .clone()
    };

    // Entering Unselectable swaps the base mesh to the single-pass opaque Bayer phase variant,
    // suppresses shadow casting and any lower-priority OverlayDraw without losing OverlayOverride.
    set_unselectable_overlay(&mut app.world_mut().commands(), actor, true);
    app.update();
    let phase_body_mat = {
        let world = app.world_mut();
        assert_eq!(
            world
                .query_filtered::<Entity, With<OverlayDraw>>()
                .iter(world)
                .count(),
            0,
            "Single-pass phase replacement must suppress secondary OverlayDraw"
        );
        assert!(
            world.get::<NotShadowCaster>(body).is_some(),
            "Unselectable base must suppress solid ground shadows while active"
        );
        let h = world
            .get::<MeshMaterial3d<LfpStyleMaterial>>(body)
            .unwrap()
            .0
            .clone();
        assert_ne!(h, base_mat, "Unselectable must swap base drawable to phase variant");
        let resolved = world
            .resource::<Assets<LfpStyleMaterial>>()
            .get(&h)
            .unwrap();
        assert_eq!(resolved.base.alpha_mode, AlphaMode::Opaque);
        assert!((resolved.extension.parameters.emission_opacity.w - 0.46).abs() < 1e-5);
        h
    };

    // Leaving Unselectable restores the original base material, shadows, and cached script overlay.
    set_unselectable_overlay(&mut app.world_mut().commands(), actor, false);
    app.update();
    {
        let world = app.world_mut();
        assert_eq!(
            world
                .get::<MeshMaterial3d<LfpStyleMaterial>>(body)
                .unwrap()
                .0,
            base_mat,
            "Exiting Unselectable must restore the original base material"
        );
        assert!(
            world.get::<NotShadowCaster>(body).is_none(),
            "Exiting Unselectable must restore shadow casting"
        );
        let draw = world
            .query_filtered::<Entity, With<OverlayDraw>>()
            .single(world)
            .unwrap();
        let restored = world
            .get::<MeshMaterial3d<LfpStyleMaterial>>(draw)
            .unwrap()
            .0
            .clone();
        assert_eq!(
            restored, flash_draw_mat,
            "Exiting Unselectable must restore the prior OverlayOverride"
        );
    }

    // Re-entering Unselectable reuses the cached phase variant (zero new material allocation).
    set_override(&mut app.world_mut().commands(), actor, MeshOverlayOverride::Default);
    set_unselectable_overlay(&mut app.world_mut().commands(), actor, true);
    app.update();
    {
        let world = app.world_mut();
        let reused = world
            .get::<MeshMaterial3d<LfpStyleMaterial>>(body)
            .unwrap()
            .0
            .clone();
        assert_eq!(
            reused, phase_body_mat,
            "Re-entering Unselectable must reuse cached phase material variant"
        );
    }

    // Exiting Unselectable with no script override restores base material cleanly.
    set_unselectable_overlay(&mut app.world_mut().commands(), actor, false);
    app.update();
    let world = app.world_mut();
    assert_eq!(
        world
            .get::<MeshMaterial3d<LfpStyleMaterial>>(body)
            .unwrap()
            .0,
        base_mat
    );
    assert_eq!(
        world
            .query_filtered::<Entity, With<OverlayDraw>>()
            .iter(world)
            .count(),
        0
    );
}
