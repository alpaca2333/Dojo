//! Generic skeleton bone attachment system (`boneAttach` component) for Edit & PIE worlds.
//!
//! Each child entity carrying `BoneAttachComponent` resolves the named bone node beneath its
//! immediate parent entity once, caches the `Entity` handle, and keeps its local `Transform`
//! synchronized with the bone (bind pose in Edit, animated pose in PIE) using compare-before-write.

use bevy::prelude::*;
use dojo_render::BoneAttachComponent;
use std::collections::VecDeque;

fn find_descendant_bone(
    root_parent: Entity,
    target_bone_name: &str,
    children_q: &Query<&Children>,
    names_q: &Query<&Name>,
    queue: &mut VecDeque<Entity>,
) -> Option<Entity> {
    queue.clear();
    if let Ok(children) = children_q.get(root_parent) {
        for c in children.iter() {
            queue.push_back(c);
        }
    }
    while let Some(node) = queue.pop_front() {
        if let Ok(name) = names_q.get(node) {
            if name.as_str().eq_ignore_ascii_case(target_bone_name) {
                return Some(node);
            }
        }
        if let Ok(children) = children_q.get(node) {
            for c in children.iter() {
                queue.push_back(c);
            }
        }
    }
    None
}

/// Computes `bone_entity`'s transform matrix relative to `parent_entity` (exclusive of `parent_entity` itself).
fn compute_bone_in_parent_space(
    bone_entity: Entity,
    parent_entity: Entity,
    parents_q: &Query<&ChildOf>,
    transforms_q: &Query<&Transform>,
    chain_scratch: &mut Vec<Mat4>,
) -> Option<Mat4> {
    chain_scratch.clear();
    let mut cur = bone_entity;
    let mut hops = 0usize;
    while cur != parent_entity && hops < 24 {
        hops += 1;
        let tr = transforms_q.get(cur).ok()?;
        chain_scratch.push(tr.to_matrix());
        cur = parents_q.get(cur).ok()?.parent();
    }
    if cur != parent_entity {
        return None;
    }
    let mut acc = Mat4::IDENTITY;
    for m in chain_scratch.iter().rev() {
        acc *= *m;
    }
    Some(acc)
}

#[derive(Default)]
pub struct BoneAttachScratch {
    bfs_queue: VecDeque<Entity>,
    chain_mats: Vec<Mat4>,
    pending_writes: Vec<(Entity, Vec3, Quat)>,
}

/// Synchronizes `BoneAttachComponent` child transforms to their parent's skeleton bones in Edit & PIE.
pub fn sync_bone_attachments(
    mut attaches: Query<(
        Entity,
        &mut BoneAttachComponent,
        &ChildOf,
        Option<&InheritedVisibility>,
    )>,
    children_q: Query<&Children>,
    names_q: Query<&Name>,
    parents_q: Query<&ChildOf>,
    mut transform_sets: ParamSet<(Query<&Transform>, Query<&mut Transform>)>,
    mut scratch: Local<BoneAttachScratch>,
) {
    let scratch = &mut *scratch;
    scratch.pending_writes.clear();

    {
        let ro_transforms = transform_sets.p0();
        for (entity, mut attach, child_of, inherited_vis) in &mut attaches {
            if inherited_vis.is_some_and(|v| !v.get()) {
                continue;
            }
            let parent_entity = child_of.parent();
            let valid_cache = attach
                .cached_bone_entity
                .is_some_and(|be| ro_transforms.get(be).is_ok());
            if !valid_cache {
                attach.cached_bone_entity = find_descendant_bone(
                    parent_entity,
                    &attach.bone_name,
                    &children_q,
                    &names_q,
                    &mut scratch.bfs_queue,
                );
            }
            let Some(bone_ent) = attach.cached_bone_entity else {
                continue;
            };
            let Some(bone_mat) = compute_bone_in_parent_space(
                bone_ent,
                parent_entity,
                &parents_q,
                &ro_transforms,
                &mut scratch.chain_mats,
            ) else {
                attach.cached_bone_entity = None;
                continue;
            };
            let (_, bone_rot, bone_pos) = bone_mat.to_scale_rotation_translation();
            let desired_rot = (bone_rot * attach.rotation).normalize();
            let desired_pos = bone_pos + bone_rot * attach.offset;

            if let Ok(cur_tr) = ro_transforms.get(entity) {
                if cur_tr.translation.distance_squared(desired_pos) > 1e-9
                    || cur_tr.rotation.dot(desired_rot).abs() < 1.0 - 1e-6
                {
                    scratch.pending_writes.push((entity, desired_pos, desired_rot));
                }
            }
        }
    }

    if !scratch.pending_writes.is_empty() {
        let mut rw_transforms = transform_sets.p1();
        for (entity, pos, rot) in scratch.pending_writes.drain(..) {
            if let Ok(mut tr) = rw_transforms.get_mut(entity) {
                tr.translation = pos;
                tr.rotation = rot;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bone_attach_tracks_moving_bone_in_parent_space() {
        let mut app = App::new();
        app.add_systems(Update, sync_bone_attachments);

        let world = app.world_mut();
        let parent = world.spawn(Transform::from_xyz(5.0, 0.0, 2.0)).id();
        let model_wrapper = world.spawn((Name::new("ModelMesh:bot"), Transform::default())).id();
        let root_bone = world.spawn((Name::new("root"), Transform::default())).id();
        let hand_bone = world
            .spawn((
                Name::new("weapon_r"),
                Transform::from_xyz(0.3, 1.1, 0.4)
                    .with_rotation(Quat::from_rotation_y(std::f32::consts::FRAC_PI_2)),
            ))
            .id();
        let weapon = world
            .spawn((
                Name::new("StunBaton"),
                Transform::default(),
                BoneAttachComponent {
                    bone_name: "weapon_r".into(),
                    offset: Vec3::new(0.0, 0.1, 0.2),
                    rotation: Quat::IDENTITY,
                    cached_bone_entity: None,
                },
            ))
            .id();

        world.entity_mut(parent).add_children(&[model_wrapper, weapon]);
        world.entity_mut(model_wrapper).add_child(root_bone);
        world.entity_mut(root_bone).add_child(hand_bone);

        app.update();

        let tr = app.world().get::<Transform>(weapon).unwrap();
        let rot90 = Quat::from_rotation_y(std::f32::consts::FRAC_PI_2);
        let expected_pos = Vec3::new(0.3, 1.1, 0.4) + rot90 * Vec3::new(0.0, 0.1, 0.2);
        assert!((tr.translation - expected_pos).length() < 1e-4);
        assert!(tr.rotation.dot(rot90).abs() > 0.9999);
    }
}
