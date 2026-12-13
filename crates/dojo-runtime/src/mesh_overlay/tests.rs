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
