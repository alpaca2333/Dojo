//! Skeletal animation and PSDB comparison. Actors share mesh/material assets, not joints or poses.
use crate::{
    ActiveViewportState, AssetPreviewWorld, RuntimeDebugFlags, TelemetryBuffer, LAYER_PREVIEW_WORLD,
};
use bevy::{
    asset::{io::Reader, AssetLoader, LoadContext, LoadState},
    camera::visibility::{NoFrustumCulling, RenderLayers},
    ecs::system::SystemParam,
    mesh::skinning::SkinnedMesh,
    prelude::*,
    world_serialization::{WorldInstance, WorldInstanceSpawner},
};
use dojo_anim::{CompiledBinding, DanimClip, DojoBone, DojoSkeleton, Pose};
use dojo_render::DebugDrawBuffer;
use dojo_schema::{
    parse_hex_color_srgb, AnimationPreviewClipDoc, PreviewActorClipDoc, ViewportTargetKind,
    TELEMETRY_ACTIVE_CLIP_DURATION, TELEMETRY_ACTIVE_CLIP_TIME,
};
use std::{
    collections::HashSet,
    io,
    sync::{Arc, OnceLock},
};

// Spread large selections over several frames; don't truncate the selected animation set.
const NEW_RIGS_PER_FRAME: usize = 12;
const RETAINED_RIGS: usize = 16;
const TRAJECTORY_SEGMENTS: usize = 32;

#[derive(Asset, TypePath)]
pub(crate) struct PreviewClip(DanimClip);

#[derive(Default, TypePath)]
pub(crate) struct PreviewClipLoader;

impl AssetLoader for PreviewClipLoader {
    type Asset = PreviewClip;
    type Settings = ();
    type Error = io::Error;

    async fn load(
        &self,
        reader: &mut dyn Reader,
        _: &(),
        _: &mut LoadContext<'_>,
    ) -> Result<PreviewClip, io::Error> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        DanimClip::decode(&bytes)
            .map(PreviewClip)
            .map_err(io::Error::other)
    }

    fn extensions(&self) -> &[&str] {
        &["danim"]
    }
}

struct Rig {
    skeleton: Arc<DojoSkeleton>,
    joints: Vec<Entity>,
    pose: Pose,
}

impl Rig {
    fn new(skeleton: Arc<DojoSkeleton>, joints: Vec<Entity>) -> Self {
        let pose = Pose::new(skeleton.bone_count());
        Self {
            skeleton,
            joints,
            pose,
        }
    }

    fn sample(
        &mut self,
        clip: &DanimClip,
        binding: &CompiledBinding,
        time: f32,
        extract_root: bool,
    ) {
        self.pose
            .sample_clip(clip, binding, &self.skeleton, time, false);
        if extract_root {
            // The actor transform owns root motion; don't also move the mesh's root joint.
            let root = self.skeleton.root_bone_index;
            if let Some(bind) = self.skeleton.bones.get(root) {
                self.pose.local_pos[root] = bind.bind_pos;
                self.pose.local_rot[root] = bind.bind_rot;
            }
        }
    }
}

struct DrawBone {
    parent: usize,
    offset: Transform,
    mesh: Handle<Mesh>,
}

struct Mannequin {
    skeleton: Arc<DojoSkeleton>,
    parts: Vec<DrawBone>,
    material: Handle<StandardMaterial>,
}

impl Mannequin {
    fn new(meshes: &mut Assets<Mesh>, materials: &mut Assets<StandardMaterial>) -> Self {
        static SKELETON: OnceLock<Arc<DojoSkeleton>> = OnceLock::new();
        let skeleton = SKELETON
            .get_or_init(|| {
                let specs: Vec<(String, i32, [f32; 3])> = serde_json::from_str(include_str!(
                    "../../../src/engine/preview/mannequin-rig.json"
                ))
                .unwrap();
                Arc::new(DojoSkeleton::new(
                    specs
                        .into_iter()
                        .enumerate()
                        .map(|(index, (name, parent, pos))| DojoBone {
                            index,
                            name,
                            parent_index: usize::try_from(parent).ok(),
                            bind_pos: Vec3::from_array(pos),
                            bind_rot: Quat::IDENTITY,
                            bind_scale: Vec3::ONE,
                        })
                        .collect(),
                ))
            })
            .clone();
        let mut parts = Vec::new();
        for bone in &skeleton.bones {
            let Some(parent) = bone.parent_index else {
                continue;
            };
            if matches!(
                bone.name.as_str(),
                "pelvis" | "thigh_l" | "thigh_r" | "head"
            ) {
                continue;
            }
            let length = bone.bind_pos.length();
            let radius = if bone.name.starts_with("spine") {
                0.145
            } else {
                0.058
            };
            parts.push(DrawBone {
                parent,
                offset: Transform::from_translation(bone.bind_pos * 0.5)
                    .with_rotation(Quat::from_rotation_arc(Vec3::Y, bone.bind_pos / length)),
                mesh: meshes.add(Capsule3d::new(radius, (length - 2.0 * radius).max(0.01))),
            });
        }
        if let Some(head) = skeleton.find_bone_index("head") {
            parts.push(DrawBone {
                parent: head,
                offset: Transform::from_xyz(0.0, 0.04, 0.0),
                mesh: meshes.add(Sphere::new(0.13)),
            });
        }
        let material = materials.add(StandardMaterial {
            base_color: Color::srgb(0.58, 0.70, 0.81),
            perceptual_roughness: 0.58,
            ..default()
        });
        Self {
            skeleton,
            parts,
            material,
        }
    }

    fn spawn(&self, commands: &mut Commands, root: Entity) -> Rig {
        let mut joints = Vec::with_capacity(self.skeleton.bone_count());
        for bone in &self.skeleton.bones {
            let joint = commands
                .spawn((
                    Transform::from_translation(bone.bind_pos),
                    Visibility::Inherited,
                ))
                .id();
            commands
                .entity(bone.parent_index.map_or(root, |p| joints[p]))
                .add_child(joint);
            joints.push(joint);
        }
        for part in &self.parts {
            let mesh = commands
                .spawn((
                    Mesh3d(part.mesh.clone()),
                    MeshMaterial3d(self.material.clone()),
                    part.offset,
                    RenderLayers::layer(LAYER_PREVIEW_WORLD),
                ))
                .id();
            commands.entity(joints[part.parent]).add_child(mesh);
        }
        Rig::new(self.skeleton.clone(), joints)
    }
}

enum PreviewModel {
    Gltf(Handle<WorldAsset>),
    Mannequin(Mannequin),
}

struct ActorSlot {
    root: Entity,
    rig: Option<Rig>,
    binding: Option<CompiledBinding>,
    pose_time: Option<f32>,
    placement_time: Option<f32>,
    visible: bool,
    placement: Transform,
}

impl ActorSlot {
    fn spawn(commands: &mut Commands, parent: Entity, model: &PreviewModel) -> Self {
        let root = commands
            .spawn((
                Name::new("Skeletal Preview Actor"),
                Transform::IDENTITY,
                Visibility::Hidden,
            ))
            .id();
        commands.entity(parent).add_child(root);
        let rig = match model {
            PreviewModel::Gltf(scene) => {
                commands.entity(root).insert(WorldAssetRoot(scene.clone()));
                None
            }
            PreviewModel::Mannequin(mannequin) => Some(mannequin.spawn(commands, root)),
        };
        Self {
            root,
            rig,
            binding: None,
            pose_time: None,
            placement_time: None,
            visible: false,
            placement: Transform::IDENTITY,
        }
    }
}

struct ActorClip {
    doc: PreviewActorClipDoc,
    clip: Handle<PreviewClip>,
    color: Color,
    start_root: Option<(Vec3, Quat)>,
    trajectory: Vec<Vec3>,
}

impl ActorClip {
    fn new(doc: PreviewActorClipDoc, server: &AssetServer) -> Self {
        let clip = server.load(doc.clip_path.trim_start_matches('/').to_owned());
        let [r, g, b] = parse_hex_color_srgb(&doc.color_hex, [0.35, 0.65, 0.98]);
        Self {
            doc,
            clip,
            color: Color::srgb(r, g, b),
            start_root: None,
            trajectory: Vec::new(),
        }
    }

    fn prepare_root(&mut self, clip: &DanimClip, draw_trajectory: bool) {
        if self.start_root.is_some() {
            return;
        }
        let first = self.doc.first_sample_time;
        let span = self.doc.last_sample_time - first;
        let start = clip.sample_root_transform(first);
        if draw_trajectory {
            self.trajectory = (0..=TRAJECTORY_SEGMENTS)
                .map(|i| {
                    let time = first + span * (i as f32 / TRAJECTORY_SEGMENTS as f32);
                    relative_root(start, clip.sample_root_transform(time)).translation
                })
                .collect();
        }
        self.start_root = Some(start);
    }
}

fn relative_root((start, start_rot): (Vec3, Quat), (pos, rot): (Vec3, Quat)) -> Transform {
    let inv = start_rot.inverse();
    Transform::from_translation(inv * (pos - start)).with_rotation((inv * rot).normalize())
}

fn duration(actors: &[ActorClip]) -> f32 {
    actors
        .iter()
        .map(|a| a.doc.last_sample_time - a.doc.first_sample_time)
        .fold(0.001, f32::max)
}

fn sample_time(doc: &PreviewActorClipDoc, cursor: f32) -> f32 {
    (doc.first_sample_time + cursor).min(doc.last_sample_time)
}

struct AnimationPlayback {
    doc: AnimationPreviewClipDoc,
    hitbox_joints: Option<Vec<Option<usize>>>,
    socket_joints: Option<Vec<Option<usize>>>,
}

pub(crate) struct SkeletalPreview {
    parent: Entity,
    idle: Entity,
    idle_visible: bool,
    model_path: Option<String>,
    root_bone: String,
    model: PreviewModel,
    slots: Vec<ActorSlot>,
    actors: Vec<ActorClip>,
    ready: bool,
    animation: Option<AnimationPlayback>,
}

impl SkeletalPreview {
    pub(crate) fn matches_model(&self, model_path: Option<&str>, root_bone: &str) -> bool {
        self.model_path.as_deref() == model_path && self.root_bone == root_bone
    }

    pub(crate) fn new(
        commands: &mut Commands,
        server: &AssetServer,
        meshes: &mut Assets<Mesh>,
        materials: &mut Assets<StandardMaterial>,
        parent: Entity,
        model_path: Option<String>,
        root_bone: String,
    ) -> Self {
        let idle = commands
            .spawn((
                Name::new("Skeletal Preview Model"),
                Transform::IDENTITY,
                Visibility::Inherited,
            ))
            .id();
        commands.entity(parent).add_child(idle);
        let model = if let Some(path) = model_path.as_deref() {
            let scene = server.load(format!("{}#Scene0", path.trim_start_matches('/')));
            commands.entity(idle).insert((
                WorldAssetRoot(scene.clone()),
                RenderLayers::layer(LAYER_PREVIEW_WORLD),
            ));
            PreviewModel::Gltf(scene)
        } else {
            let model = Mannequin::new(meshes, materials);
            model.spawn(commands, idle);
            PreviewModel::Mannequin(model)
        };
        Self {
            parent,
            idle,
            idle_visible: true,
            model_path,
            root_bone,
            model,
            slots: Vec::new(),
            actors: Vec::new(),
            ready: false,
            animation: None,
        }
    }

    pub(crate) fn set_animation(
        &mut self,
        commands: &mut Commands,
        server: &AssetServer,
        clip: Option<AnimationPreviewClipDoc>,
    ) -> f32 {
        if self.animation.as_ref().map(|anim| &anim.doc) != clip.as_ref() {
            let old_settings = self.animation.as_ref().map(|anim| {
                (
                    &anim.doc.clip_path,
                    anim.doc.extract_root_motion,
                    anim.doc.root_motion_axes,
                )
            });
            let new_settings = clip.as_ref().map(|anim| {
                (
                    &anim.clip_path,
                    anim.extract_root_motion,
                    anim.root_motion_axes,
                )
            });
            if old_settings != new_settings {
                if let Some(slot) = self.slots.first_mut() {
                    slot.pose_time = None;
                    slot.placement_time = None;
                }
            }
            let actors = clip
                .as_ref()
                .map(|anim| {
                    vec![PreviewActorClipDoc {
                        id: anim.clip_path.clone(),
                        clip_path: anim.clip_path.clone(),
                        first_sample_time: 0.0,
                        last_sample_time: anim.duration_sec.max(0.001),
                        color_hex: "#ffffff".to_owned(),
                    }]
                })
                .unwrap_or_default();
            self.set_actors(commands, server, actors);
            self.animation = clip.map(|doc| AnimationPlayback {
                doc,
                hitbox_joints: None,
                socket_joints: None,
            });
        }
        duration(&self.actors)
    }

    pub(crate) fn set_actors(
        &mut self,
        commands: &mut Commands,
        server: &AssetServer,
        docs: Vec<PreviewActorClipDoc>,
    ) -> f32 {
        if self.actors.iter().map(|actor| &actor.doc).eq(&docs) {
            return duration(&self.actors);
        }
        self.ready = false;
        let count = docs.len();
        for slot in self
            .slots
            .drain(self.slots.len().min(count.max(RETAINED_RIGS))..)
        {
            commands.entity(slot.root).despawn();
        }
        let prev = std::mem::take(&mut self.actors);
        let mut prev = prev.into_iter();
        self.actors = docs
            .into_iter()
            .enumerate()
            .map(|(i, doc)| {
                if let Some(actor) = prev.next().filter(|old| old.doc == doc) {
                    return actor;
                }
                if let Some(slot) = self.slots.get_mut(i) {
                    slot.binding = None;
                    slot.pose_time = None;
                    slot.placement_time = None;
                    slot.visible = false;
                    commands.entity(slot.root).insert(Visibility::Hidden);
                }
                ActorClip::new(doc, server)
            })
            .collect();
        for slot in self.slots.iter_mut().skip(count) {
            slot.binding = None;
            slot.pose_time = None;
            slot.placement_time = None;
            slot.visible = false;
            commands.entity(slot.root).insert(Visibility::Hidden);
        }
        duration(&self.actors)
    }
}

#[derive(SystemParam)]
pub(crate) struct PreviewRigQueries<'w, 's> {
    instances: Query<'w, 's, &'static WorldInstance>,
    skins: Query<'w, 's, &'static SkinnedMesh>,
    meshes: Query<'w, 's, (), With<Mesh3d>>,
    children: Query<'w, 's, &'static Children>,
    names: Query<'w, 's, &'static Name>,
    transforms: Query<'w, 's, &'static mut Transform>,
}

impl PreviewRigQueries<'_, '_> {
    fn capture(
        &self,
        commands: &mut Commands,
        spawner: &WorldInstanceSpawner,
        root: Entity,
        root_bone: &str,
    ) -> Option<Rig> {
        let instance = **self.instances.get(root).ok()?;
        if !spawner.instance_is_ready(instance) {
            return None;
        }
        let mut skin_joints = HashSet::new();
        for entity in spawner.iter_instance_entities(instance) {
            if self.meshes.contains(entity) {
                commands
                    .entity(entity)
                    .insert(RenderLayers::layer(LAYER_PREVIEW_WORLD));
            }
            if let Ok(skin) = self.skins.get(entity) {
                skin_joints.extend(skin.joints.iter().copied());
                commands.entity(entity).insert(NoFrustumCulling);
            }
        }
        // Walk topologically. Bind from the actual scene instance (the same names/local transforms as the skin).
        let mut stack = vec![(root, None)];
        let mut bones = Vec::with_capacity(skin_joints.len());
        let mut joints = Vec::with_capacity(skin_joints.len());
        while let Some((entity, mut parent_index)) = stack.pop() {
            if let (true, Ok(name), Ok(transform)) = (
                skin_joints.contains(&entity),
                self.names.get(entity),
                self.transforms.get(entity),
            ) {
                let index = bones.len();
                bones.push(DojoBone {
                    index,
                    name: name.to_string(),
                    parent_index,
                    bind_pos: transform.translation,
                    bind_rot: transform.rotation,
                    bind_scale: transform.scale,
                });
                joints.push(entity);
                parent_index = Some(index);
            }
            if let Ok(children) = self.children.get(entity) {
                stack.extend(children.iter().rev().map(|child| (child, parent_index)));
            }
        }
        let mut skeleton = DojoSkeleton::new(bones);
        if let Some(index) = skeleton.find_bone_index(root_bone) {
            skeleton.root_bone_index = index;
        }
        Some(Rig::new(Arc::new(skeleton), joints))
    }
}

fn advance_preview_cursor(time: f32, dt: f32, duration: f32, looping: bool) -> f32 {
    let next = time + dt;
    if looping && next > duration {
        next % duration
    } else {
        next.min(duration)
    }
}

fn mask_animation_root(mut placement: Transform, [xz, y, yaw]: [bool; 3]) -> Transform {
    if !xz {
        placement.translation.x = 0.0;
        placement.translation.z = 0.0;
    }
    if !y {
        placement.translation.y = 0.0;
    }
    placement.rotation = if yaw {
        Quat::from_rotation_y(placement.rotation.to_euler(EulerRot::YXZ).0)
    } else {
        Quat::IDENTITY
    };
    placement
}

fn draw_animation_debug(
    animation: &mut AnimationPlayback,
    rig: &mut Rig,
    placement: Transform,
    flags: &RuntimeDebugFlags,
    time: f32,
    debug: &mut DebugDrawBuffer,
) {
    if rig.joints.is_empty() {
        return;
    }
    let skeleton = &rig.skeleton;
    rig.pose.compute_component_space(skeleton);
    let model = placement.to_matrix();
    let mats = &rig.pose.component_matrices;
    if flags.show_skeleton || flags.show_joint_axes {
        for (i, bone) in skeleton.bones.iter().enumerate() {
            let m = model * mats[i];
            let origin = m.transform_point3(Vec3::ZERO);
            if let Some(parent) = bone.parent_index.filter(|_| flags.show_skeleton) {
                debug.line(
                    (model * mats[parent]).transform_point3(Vec3::ZERO),
                    origin,
                    Color::srgb(0.35, 0.85, 1.0),
                );
            }
            if flags.show_joint_axes {
                debug.axes(origin, m.to_scale_rotation_translation().1, 0.045);
            }
        }
    }
    if flags.show_sockets {
        let indices = animation.socket_joints.get_or_insert_with(|| {
            animation
                .doc
                .sockets
                .iter()
                .map(|socket| skeleton.find_bone_index(&socket.bone))
                .collect()
        });
        for (socket, &idx) in animation.doc.sockets.iter().zip(indices.iter()) {
            if let Some(idx) = idx {
                let center = (model * mats[idx]).transform_point3(Vec3::from_array(socket.offset));
                debug.wire_sphere(center, 0.026, 10, Color::srgb(1.0, 0.63, 0.27));
            }
        }
    }
    let indices = animation.hitbox_joints.get_or_insert_with(|| {
        let fallback = skeleton
            .find_bone_index("hand_r")
            .unwrap_or(skeleton.pelvis_bone_index);
        animation
            .doc
            .hitboxes
            .iter()
            .map(|hitbox| match hitbox.bone.as_deref() {
                Some(name) => skeleton.find_bone_index(name),
                None => Some(fallback),
            })
            .collect()
    });
    for (hitbox, &idx) in animation.doc.hitboxes.iter().zip(indices.iter()) {
        if let Some(idx) = idx.filter(|_| time >= hitbox.start_sec && time <= hitbox.end_sec) {
            let center = (model * mats[idx]).transform_point3(Vec3::from_array(hitbox.offset));
            debug.wire_sphere(center, hitbox.radius, 18, Color::srgb(1.0, 0.24, 0.22));
        }
    }
}

pub(crate) fn step_skeletal_preview(
    mut commands: Commands,
    time: Res<Time>,
    active: Res<ActiveViewportState>,
    flags: Res<RuntimeDebugFlags>,
    mut world: ResMut<AssetPreviewWorld>,
    clips: Res<Assets<PreviewClip>>,
    server: Res<AssetServer>,
    spawner: Res<WorldInstanceSpawner>,
    mut queries: PreviewRigQueries,
    mut telemetry: ResMut<TelemetryBuffer>,
    mut debug: ResMut<DebugDrawBuffer>,
) {
    if active.target != ViewportTargetKind::Preview
        || world.active_owner_id.as_deref() != Some(&active.id)
    {
        return;
    }
    let dt = if world.paused {
        0.0
    } else {
        time.delta_secs() * world.time_scale
    };
    let Some(session) = world.sessions.get_mut(&active.id) else {
        return;
    };
    let Some(preview) = &mut session.skeletal_preview else {
        return;
    };
    // Start together once loaded. PSDB always wraps; single clips honor the edited Loop flag.
    if preview.ready && !preview.actors.is_empty() && dt > 0.0 {
        let looping = preview
            .animation
            .as_ref()
            .is_none_or(|anim| anim.doc.looping);
        session.time_sec =
            advance_preview_cursor(session.time_sec, dt, session.duration_sec, looping);
    }
    telemetry.slots[TELEMETRY_ACTIVE_CLIP_TIME] = session.time_sec;
    telemetry.slots[TELEMETRY_ACTIVE_CLIP_DURATION] = session.duration_sec;

    let show_idle = preview.actors.is_empty() && flags.show_mesh;
    if show_idle != preview.idle_visible {
        commands.entity(preview.idle).insert(if show_idle {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        });
        preview.idle_visible = show_idle;
    }
    let existing_slots = preview.slots.len();
    let mut ready = existing_slots >= preview.actors.len();
    for (slot, actor) in preview.slots.iter_mut().zip(&mut preview.actors) {
        let Some(PreviewClip(clip)) = clips.get(&actor.clip) else {
            ready &= matches!(server.load_state(actor.clip.id()), LoadState::Failed(_));
            continue;
        };
        if slot.rig.is_none() {
            slot.rig = queries.capture(&mut commands, &spawner, slot.root, &preview.root_bone);
        }
        let Some(rig) = &mut slot.rig else {
            ready &= matches!(&preview.model, PreviewModel::Gltf(scene) if matches!(server.load_state(scene.id()), LoadState::Failed(_)));
            continue;
        };
        let t = sample_time(&actor.doc, session.time_sec);
        let show_trajectory = preview.animation.is_none() && flags.show_mm_trajectory;
        let show_debug = preview.animation.as_ref().is_some_and(|anim| {
            flags.show_skeleton
                || flags.show_joint_axes
                || !anim.doc.hitboxes.is_empty()
                || (flags.show_sockets && !anim.doc.sockets.is_empty())
        });
        let animation = preview.animation.as_mut();
        let extract_root = animation
            .as_ref()
            .map_or(clip.has_root_motion(), |anim| anim.doc.extract_root_motion);
        if extract_root {
            actor.prepare_root(clip, animation.is_none());
        }
        if slot.placement_time != Some(t) && (flags.show_mesh || show_trajectory || show_debug) {
            slot.placement = if extract_root {
                let relative =
                    relative_root(actor.start_root.unwrap(), clip.sample_root_transform(t));
                animation.as_ref().map_or(relative, |anim| {
                    mask_animation_root(relative, anim.doc.root_motion_axes)
                })
            } else {
                Transform::IDENTITY
            };
            slot.placement_time = Some(t);
        }
        if (flags.show_mesh || show_debug) && slot.pose_time != Some(t) {
            let binding = slot
                .binding
                .get_or_insert_with(|| rig.skeleton.compile_binding(clip));
            rig.sample(clip, binding, t, extract_root);
            for (i, &joint) in rig.joints.iter().enumerate() {
                if let Ok(mut transform) = queries.transforms.get_mut(joint) {
                    *transform = Transform {
                        translation: rig.pose.local_pos[i],
                        rotation: rig.pose.local_rot[i],
                        scale: rig.pose.local_scale[i],
                    };
                }
            }
            if let Ok(mut transform) = queries.transforms.get_mut(slot.root) {
                *transform = slot.placement;
            }
            slot.pose_time = Some(t);
        }
        if slot.visible != flags.show_mesh {
            commands.entity(slot.root).insert(if flags.show_mesh {
                Visibility::Inherited
            } else {
                Visibility::Hidden
            });
            slot.visible = flags.show_mesh;
        }
        if let Some(animation) = animation.filter(|_| show_debug) {
            draw_animation_debug(
                animation,
                rig,
                slot.placement,
                flags.as_ref(),
                t,
                &mut debug,
            );
        }
        if show_trajectory {
            let offset = Vec3::Y * 0.025;
            for pair in actor.trajectory.windows(2) {
                debug.line(pair[0] + offset, pair[1] + offset, actor.color);
            }
            let pos = slot.placement.translation + offset;
            debug.ring_xz(pos, 0.24, 14, actor.color);
            debug.line(
                pos,
                pos + slot.placement.rotation * Vec3::Z * 0.45,
                actor.color,
            );
        }
    }
    preview.ready = ready;
    let target_slots = preview
        .actors
        .len()
        .min(existing_slots + NEW_RIGS_PER_FRAME);
    for _ in existing_slots..target_slots {
        preview.slots.push(ActorSlot::spawn(
            &mut commands,
            preview.parent,
            &preview.model,
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{preview::PreviewSessionState, PreviewAssetMode};
    use bevy::world_serialization::WorldSerializationPlugin;

    const WALK: &str = "animations/locomotion/MM_Walk_F_RM.danim";
    const WALK_BYTES: &[u8] =
        include_bytes!("../../../assets/animations/locomotion/MM_Walk_F_RM.danim");

    #[test]
    fn root_motion_is_relative_to_the_start_pose_not_to_world_axes() {
        let start_rot = Quat::from_rotation_y(std::f32::consts::FRAC_PI_2);
        let start = (Vec3::new(2.0, 0.0, 3.0), start_rot);
        let end = (
            start.0 + start_rot * Vec3::Z,
            start_rot * Quat::from_rotation_y(0.5),
        );
        let placement = relative_root(start, end);
        assert!(placement.translation.abs_diff_eq(Vec3::Z, 1e-5));
        assert!(placement
            .rotation
            .abs_diff_eq(Quat::from_rotation_y(0.5), 1e-5));
        assert!(relative_root(start, start)
            .translation
            .abs_diff_eq(Vec3::ZERO, 1e-5));
    }

    #[test]
    fn single_clip_holds_its_end_without_loop_and_masks_root_motion() {
        assert_eq!(advance_preview_cursor(0.75, 0.5, 1.0, false), 1.0);
        assert_eq!(advance_preview_cursor(0.75, 0.5, 1.0, true), 0.25);
        let full = Transform::from_xyz(1.0, 2.0, 3.0)
            .with_rotation(Quat::from_rotation_y(0.4) * Quat::from_rotation_x(0.3));
        let masked = mask_animation_root(full, [false, true, false]);
        assert_eq!(masked.translation, Vec3::Y * 2.0);
        assert_eq!(masked.rotation, Quat::IDENTITY);
        let masked = mask_animation_root(full, [true, false, true]);
        assert_eq!(masked.translation, Vec3::new(1.0, 0.0, 3.0));
        assert!(masked
            .rotation
            .abs_diff_eq(Quat::from_rotation_y(0.4), 1e-5));
    }

    #[test]
    fn crouch_box_preview_preserves_root_motion_past_the_old_stage_radius() {
        let clip = DanimClip::decode(include_bytes!(
            "../../../assets/animations/GASP/Crouch/M_Neutral_Crouch_Box_B_LL_Lfoot.danim"
        ))
        .unwrap();
        let start = clip.sample_root_transform(0.0);
        let placement_at = |time| {
            mask_animation_root(
                relative_root(start, clip.sample_root_transform(time)),
                [true, false, true],
            )
            .translation
        };
        // Adjacent samples on either side of the old 4.5 m wrap point.
        let before = placement_at(188.0 / clip.doc.sample_rate);
        let after = placement_at(189.0 / clip.doc.sample_rate);
        assert!(before.length() < 4.5 && after.length() > 4.5);
        assert!(after.distance(before) < 0.04);
        assert!(placement_at(clip.duration()).abs_diff_eq(Vec3::new(6.0103, 0.0, -2.2345), 1e-4));
    }

    #[test]
    fn psdb_select_all_evaluates_independent_rigs_past_the_old_limit() {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            WorldSerializationPlugin,
        ))
        .init_asset::<PreviewClip>()
        .init_asset_loader::<PreviewClipLoader>()
        .init_resource::<RuntimeDebugFlags>()
        .init_resource::<TelemetryBuffer>()
        .init_resource::<DebugDrawBuffer>()
        .add_systems(Update, step_skeletal_preview);
        let world = app.world_mut();
        let parent = world.spawn((Transform::IDENTITY, Visibility::Visible)).id();
        let asset_server = world.resource::<AssetServer>().clone();
        let mut commands = world.commands();
        let mut preview = SkeletalPreview::new(
            &mut commands,
            &asset_server,
            &mut Assets::default(),
            &mut Assets::default(),
            parent,
            None,
            "root".into(),
        );
        let count = 55;
        let docs = (0..count)
            .map(|i| PreviewActorClipDoc {
                id: i.to_string(),
                clip_path: WALK.into(),
                first_sample_time: 0.1,
                last_sample_time: if i == 0 { 0.2 } else { 0.6 },
                color_hex: "#ffffff".into(),
            })
            .collect();
        let dur = preview.set_actors(&mut commands, &asset_server, docs);
        world.flush();
        // Inject a real decoded clip; keep the asset-loading test independent of I/O and a GPU.
        let clip_handle = world
            .resource_mut::<Assets<PreviewClip>>()
            .add(PreviewClip(DanimClip::decode(WALK_BYTES).unwrap()));
        for actor in &mut preview.actors {
            actor.clip = clip_handle.clone();
        }
        let owner = "walks".to_string();
        let mut state = AssetPreviewWorld {
            active_owner_id: Some(owner.clone()),
            paused: true,
            ..default()
        };
        state.sessions.insert(
            owner.clone(),
            PreviewSessionState {
                owner_id: owner.clone(),
                asset_kind: "motion_db".into(),
                asset_path: owner.clone(),
                mode: PreviewAssetMode::MotionDb,
                time_sec: 0.0,
                duration_sec: dur,
                slot_index: 0,
                vfx_player: None,
                skeletal_preview: Some(preview),
            },
        );
        app.insert_resource(state)
            .insert_resource(ActiveViewportState {
                target: ViewportTargetKind::Preview,
                id: owner.clone(),
            });
        for _ in 0..8 {
            app.update();
        }
        let world = app.world_mut();
        let preview = world.resource::<AssetPreviewWorld>().sessions[&owner]
            .skeletal_preview
            .as_ref()
            .unwrap();
        assert_eq!(
            preview.slots.iter().filter(|slot| slot.visible).count(),
            count
        );
        let short = preview.slots[0].root;
        let long = preview.slots[count - 1].root;
        let rig = preview.slots[count - 1].rig.as_ref().unwrap();
        let thigh = rig.joints[rig.skeleton.find_bone_index("thigh_l").unwrap()];
        let initial_rotation = world.get::<Transform>(thigh).unwrap().rotation;
        assert_eq!(
            world.get::<Transform>(short).unwrap().translation,
            Vec3::ZERO
        );
        assert_eq!(
            world.get::<Transform>(long).unwrap().translation,
            Vec3::ZERO
        );

        world
            .resource_mut::<AssetPreviewWorld>()
            .sessions
            .get_mut(&owner)
            .unwrap()
            .time_sec = 0.4;
        app.update();
        let world = app.world();
        assert_ne!(
            world.get::<Transform>(thigh).unwrap().rotation,
            initial_rotation
        );
        let short_pos = world.get::<Transform>(short).unwrap().translation;
        let long_pos = world.get::<Transform>(long).unwrap().translation;
        assert!(long_pos.length() > short_pos.length());
        assert_eq!(
            world.resource::<TelemetryBuffer>().slots[TELEMETRY_ACTIVE_CLIP_TIME],
            0.4
        );
        assert_eq!(
            world.resource::<TelemetryBuffer>().slots[TELEMETRY_ACTIVE_CLIP_DURATION],
            0.5
        );
    }
}
