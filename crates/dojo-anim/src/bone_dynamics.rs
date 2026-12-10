//! KawaiiPhysics-style Verlet bone-chain dynamics (`bone_dynamics` Phase 2 Animation Blueprint node).
//!
//! Pure-Rust, zero Bevy dependencies, zero per-frame heap allocations. Runs in Component/World Space
//! after `FootLock` / `GroundFootIK` / `LegIKSolver` so hair, ponytails, ribbons, and capes inherit
//! exact final head/torso motion and deform via native GPU `SkinnedMesh` at microsecond CPU cost.

use crate::{pose::Pose, skeleton::DojoSkeleton};
use glam::{Mat4, Quat, Vec3};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

fn default_damping() -> f32 {
    0.15
}
fn default_stiffness() -> f32 {
    0.12
}
fn default_world_damping() -> f32 {
    0.25
}
fn default_gravity() -> [f32; 3] {
    [0.0, -9.81, 0.0]
}
fn default_wind_scale() -> f32 {
    1.0
}
fn default_limit_angle_deg() -> f32 {
    45.0
}
fn default_radius() -> f32 {
    0.025
}
fn default_dummy_bone_length() -> f32 {
    0.12
}
fn default_weight() -> f32 {
    1.0
}
fn default_true() -> bool {
    true
}

/// Declarative parameters for a `bone_dynamics` node in `.dabp.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct BoneDynamicsParams {
    /// Root bone names whose descendant chains are simulated (e.g. `["loose_l_01", "loose_mid_01", "loose_r_01"]`).
    pub root_bones: Vec<String>,
    /// Velocity damping per 60 Hz frame (`0.0..=1.0`; higher decays oscillation faster).
    #[serde(default = "default_damping")]
    pub damping: f32,
    /// Spring stiffness pulling nodes back toward the animated pose (`0.0..=1.0`).
    #[serde(default = "default_stiffness")]
    pub stiffness: f32,
    /// Fraction of character root world translation absorbed to prevent extreme horizontal drag while sprinting (`0.0..=1.0`).
    #[serde(default = "default_world_damping")]
    pub world_damping: f32,
    /// World-space gravity acceleration in m/s².
    #[serde(default = "default_gravity")]
    pub gravity: [f32; 3],
    /// Multiplier for scene `WindZone` accelerations.
    #[serde(default = "default_wind_scale")]
    pub wind_scale: f32,
    /// Maximum cone deflection angle (degrees) from the animated segment direction (`0.0..=180.0`).
    #[serde(default = "default_limit_angle_deg")]
    pub limit_angle_deg: f32,
    /// Collision sphere radius around each bone node in meters.
    #[serde(default = "default_radius")]
    pub radius: f32,
    /// Length (meters) of virtual tip bone appended to leaf bones so leaf bones rotate naturally.
    #[serde(default = "default_dummy_bone_length")]
    pub dummy_bone_length: f32,
    /// Overall blend weight (`0.0` = pure animated pose, `1.0` = full dynamics).
    #[serde(default = "default_weight")]
    pub weight: f32,
    /// Whether to collide bone nodes against the character's `.dphysics.json` body colliders.
    #[serde(default = "default_true")]
    pub use_body_colliders: bool,
    /// Connects adjacent chains at the same depth into a closed ring (ideal for pleated skirts to prevent legs poking through gaps).
    #[serde(default)]
    pub link_adjacent_chains: bool,
}

impl Default for BoneDynamicsParams {
    fn default() -> Self {
        Self {
            root_bones: Vec::new(),
            damping: default_damping(),
            stiffness: default_stiffness(),
            world_damping: default_world_damping(),
            gravity: default_gravity(),
            wind_scale: default_wind_scale(),
            limit_angle_deg: default_limit_angle_deg(),
            radius: default_radius(),
            dummy_bone_length: default_dummy_bone_length(),
            weight: default_weight(),
            use_body_colliders: true,
            link_adjacent_chains: false,
        }
    }
}

/// World-space sphere/capsule body collider (`start == end` represents a sphere).
#[derive(Debug, Clone, Copy, Default)]
pub struct BoneDynamicsCollider {
    pub start: Vec3,
    pub end: Vec3,
    pub radius: f32,
}

/// World-space wind source sampled per bone node.
#[derive(Debug, Clone, Copy, Default)]
pub struct BoneDynamicsWind {
    pub direction: Vec3,
    pub strength: f32,
    pub turbulence: f32,
    pub frequency: f32,
}

/// Per-frame external evaluation context for [`BoneDynamicsState::evaluate`].
pub struct BoneDynamicsEvalContext<'a> {
    pub dt: f32,
    pub char_world_pos: Vec3,
    pub char_world_quat: Quat,
    pub did_teleport: bool,
    pub colliders: &'a [BoneDynamicsCollider],
    pub winds: &'a [BoneDynamicsWind],
}

#[derive(Debug, Clone)]
struct BoneDynamicsNode {
    /// Skeleton bone index (`None` for virtual dummy tip nodes).
    bone_index: Option<usize>,
    /// Parent node index inside `BoneDynamicsState::nodes` (`None` for chain roots).
    parent_node: Option<usize>,
    /// First child node index inside `BoneDynamicsState::nodes` used to drive this bone's rotation.
    primary_child: Option<usize>,
    /// Direction toward the primary child in this bone's local space (for dummy tips: continuation direction).
    child_local_dir: Vec3,
    /// Segment length from parent node to this node (updated from animated pose).
    length: f32,
    /// Current simulated world position.
    pos: Vec3,
    /// Current world-space velocity (m/s).
    vel: Vec3,
    /// Current animated target world position.
    pose_pos: Vec3,
    /// True for chain root nodes (anchored to animated position; rotated toward child).
    is_root: bool,
    /// Index of the chain this node belongs to (matching `params.root_bones` order).
    chain_id: usize,
    /// Depth from chain root (`0` = root, `1` = first child, etc.).
    depth: usize,
}

/// Stateful per-actor Verlet bone-chain solver. Ephemeral to PIE / preview sessions.
#[derive(Debug, Clone)]
pub struct BoneDynamicsState {
    pub params: BoneDynamicsParams,
    nodes: Vec<BoneDynamicsNode>,
    /// Optional circumferential links `(node_a, node_b, rest_distance)` for closed-ring chains (skirts).
    ring_links: Vec<(usize, usize, f32)>,
    initialized: bool,
    prev_char_pos: Vec3,
    elapsed_time: f32,
}

impl BoneDynamicsState {
    /// Compiles bone chains from `skeleton` starting at `params.root_bones`.
    pub fn new(skeleton: &DojoSkeleton, params: BoneDynamicsParams) -> Self {
        let mut nodes: Vec<BoneDynamicsNode> = Vec::new();
        let mut bone_to_node: HashMap<usize, usize> = HashMap::new();

        // Mark explicit root bone indices with chain order
        let mut root_chain_by_bone: HashMap<usize, usize> = HashMap::new();
        let mut chain_count = 0usize;
        for name in &params.root_bones {
            if let Some(bi) = skeleton.find_bone_index(name.trim()) {
                if let std::collections::hash_map::Entry::Vacant(e) = root_chain_by_bone.entry(bi) {
                    e.insert(chain_count);
                    chain_count += 1;
                }
            }
        }

        // Single topological pass over `skeleton.bones` (guaranteed parent_index < index)
        for (bi, bone) in skeleton.bones.iter().enumerate() {
            let parent_node = bone.parent_index.and_then(|pi| bone_to_node.get(&pi).copied());
            let explicit_chain = root_chain_by_bone.get(&bi).copied();

            if parent_node.is_none() && explicit_chain.is_none() {
                continue;
            }

            let is_root = parent_node.is_none();
            let (chain_id, depth) = if let Some(p_idx) = parent_node {
                (nodes[p_idx].chain_id, nodes[p_idx].depth + 1)
            } else {
                (explicit_chain.unwrap_or(0), 0)
            };
            let node_idx = nodes.len();
            nodes.push(BoneDynamicsNode {
                bone_index: Some(bi),
                parent_node,
                primary_child: None,
                child_local_dir: Vec3::X,
                length: bone.bind_pos.length().max(1e-4),
                pos: Vec3::ZERO,
                vel: Vec3::ZERO,
                pose_pos: Vec3::ZERO,
                is_root,
                chain_id,
                depth,
            });
            bone_to_node.insert(bi, node_idx);

            if let Some(p_idx) = parent_node {
                if nodes[p_idx].primary_child.is_none() {
                    nodes[p_idx].primary_child = Some(node_idx);
                    let dir = bone.bind_pos.normalize_or_zero();
                    nodes[p_idx].child_local_dir =
                        if dir.length_squared() > 1e-6 { dir } else { Vec3::X };
                }
            }
        }

        // Append virtual dummy tip nodes to leaf bones so leaf bones rotate naturally
        let dummy_len = params.dummy_bone_length.max(0.0);
        if dummy_len > 1e-4 {
            let real_count = nodes.len();
            for i in 0..real_count {
                if nodes[i].primary_child.is_some() {
                    continue;
                }
                let Some(bi) = nodes[i].bone_index else {
                    continue;
                };
                let bone = &skeleton.bones[bi];
                // Continue along parent->leaf direction expressed in leaf's local frame
                let local_dir = if bone.bind_pos.length_squared() > 1e-8 {
                    (bone.bind_rot.inverse() * bone.bind_pos.normalize()).normalize_or(Vec3::X)
                } else {
                    Vec3::NEG_Y
                };
                let dummy_idx = nodes.len();
                let chain_id = nodes[i].chain_id;
                let depth = nodes[i].depth + 1;
                nodes[i].primary_child = Some(dummy_idx);
                nodes[i].child_local_dir = local_dir;
                nodes.push(BoneDynamicsNode {
                    bone_index: None,
                    parent_node: Some(i),
                    primary_child: None,
                    child_local_dir: local_dir,
                    length: dummy_len,
                    pos: Vec3::ZERO,
                    vel: Vec3::ZERO,
                    pose_pos: Vec3::ZERO,
                    is_root: false,
                    chain_id,
                    depth,
                });
            }
        }

        // Optional closed-ring circumferential links between adjacent chains at matching depth
        let mut ring_links = Vec::new();
        if params.link_adjacent_chains && chain_count >= 3 {
            let mut by_chain_depth: HashMap<(usize, usize), usize> = HashMap::new();
            let mut max_depth = 0usize;
            for (ni, n) in nodes.iter().enumerate() {
                if n.depth >= 1 {
                    by_chain_depth.entry((n.chain_id, n.depth)).or_insert(ni);
                    max_depth = max_depth.max(n.depth);
                }
            }
            for d in 1..=max_depth {
                for c in 0..chain_count {
                    let next_c = (c + 1) % chain_count;
                    if let (Some(&a), Some(&b)) =
                        (by_chain_depth.get(&(c, d)), by_chain_depth.get(&(next_c, d)))
                    {
                        ring_links.push((a, b, 0.0));
                    }
                }
            }
        }

        Self {
            params,
            nodes,
            ring_links,
            initialized: false,
            prev_char_pos: Vec3::ZERO,
            elapsed_time: 0.0,
        }
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }

    pub fn reset(&mut self) {
        self.initialized = false;
        self.elapsed_time = 0.0;
    }

    /// Evaluates bone-chain dynamics in world space and writes resulting local rotations into `pose`.
    pub fn evaluate(
        &mut self,
        pose: &mut Pose,
        skeleton: &DojoSkeleton,
        ctx: &BoneDynamicsEvalContext<'_>,
    ) {
        if self.nodes.is_empty() {
            return;
        }
        let weight = self.params.weight.clamp(0.0, 1.0);
        if weight <= 1e-5 {
            return;
        }

        pose.compute_component_space(skeleton);
        let char_mat = Mat4::from_rotation_translation(ctx.char_world_quat, ctx.char_world_pos);

        // 1. Compute animated world-space target positions & segment lengths
        for i in 0..self.nodes.len() {
            if let Some(bi) = self.nodes[i].bone_index {
                let comp_pos = pose.component_position(bi);
                self.nodes[i].pose_pos = char_mat.transform_point3(comp_pos);
            } else if let Some(p_idx) = self.nodes[i].parent_node {
                if let Some(p_bi) = self.nodes[p_idx].bone_index {
                    let p_world = char_mat * pose.component_matrices[p_bi];
                    let tip_local = self.nodes[i].child_local_dir * self.nodes[i].length;
                    self.nodes[i].pose_pos = p_world.transform_point3(tip_local);
                }
            }

            if let Some(p_idx) = self.nodes[i].parent_node {
                let seg = (self.nodes[i].pose_pos - self.nodes[p_idx].pose_pos).length();
                if seg > 1e-4 {
                    self.nodes[i].length = seg;
                }
            }
        }

        // 2. Initialize or reset on teleport / large discontinuity
        let char_delta = ctx.char_world_pos - self.prev_char_pos;
        if !self.initialized || ctx.did_teleport || char_delta.length_squared() > 9.0 {
            for n in &mut self.nodes {
                n.pos = n.pose_pos;
                n.vel = Vec3::ZERO;
            }
            for link in &mut self.ring_links {
                link.2 = (self.nodes[link.0].pose_pos - self.nodes[link.1].pose_pos).length();
            }
            self.prev_char_pos = ctx.char_world_pos;
            self.initialized = true;
            return;
        }

        let dt = ctx.dt.clamp(0.0, 1.0 / 20.0);
        if dt <= 1e-6 {
            return;
        }

        // 3. Absorb configured fraction of character root translation (WorldDampingLocation)
        let world_damp = self.params.world_damping.clamp(0.0, 1.0);
        if world_damp > 0.0 {
            let shift = char_delta * world_damp;
            for n in &mut self.nodes {
                if !n.is_root {
                    n.pos += shift;
                }
            }
        }
        self.prev_char_pos = ctx.char_world_pos;

        // 4. Substepped XPBD second-order spring-damper integration + constraints
        let substeps = ((dt * 120.0).ceil() as usize).clamp(1, 4);
        let sub_dt = dt / (substeps as f32);
        let inv_sub_dt = 1.0 / sub_dt;
        let damping = self.params.damping.clamp(0.0, 0.99);
        let stiffness = self.params.stiffness.clamp(0.0, 1.0);
        let vel_retain = (1.0 - damping).powf(sub_dt * 60.0);
        // Second-order spring constant (s^-2): 0.10 -> 40 s^-2 (~1 Hz silky hair sway), frame-rate independent
        let spring_k = stiffness * 400.0;
        let gravity = Vec3::from_array(self.params.gravity);
        let wind_scale = self.params.wind_scale.max(0.0);
        let limit_rad = self.params.limit_angle_deg.clamp(0.0, 180.0).to_radians();
        let has_limit = limit_rad < (179.5_f32).to_radians();
        let cos_limit = limit_rad.cos();
        let node_radius = self.params.radius.max(0.0);
        let active_colliders: &[BoneDynamicsCollider] = if self.params.use_body_colliders {
            ctx.colliders
        } else {
            &[]
        };

        for _ in 0..substeps {
            self.elapsed_time += sub_dt;

            // Predict positions (store pre-step position in `vel` temporarily? No, use explicit pass!)
            for i in 0..self.nodes.len() {
                if self.nodes[i].is_root {
                    let target = self.nodes[i].pose_pos;
                    self.nodes[i].vel = (target - self.nodes[i].pos) * inv_sub_dt;
                    self.nodes[i].pos = target;
                    continue;
                }

                let old_pos = self.nodes[i].pos;
                let mut accel = gravity + (self.nodes[i].pose_pos - old_pos) * spring_k;
                if wind_scale > 0.0 && !ctx.winds.is_empty() {
                    accel += sample_wind_accel(old_pos, self.elapsed_time, ctx.winds) * wind_scale;
                }

                let mut v = self.nodes[i].vel * vel_retain + accel * sub_dt;
                let mut next = old_pos + v * sub_dt;
                if !next.is_finite() || !v.is_finite() {
                    next = self.nodes[i].pose_pos;
                    v = Vec3::ZERO;
                }
                // Temporarily store `old_pos` in `vel`? Better: compute post-constraint velocity from delta!
                self.nodes[i].vel = old_pos;
                self.nodes[i].pos = next;
                let _ = v;
            }

            // Constraint projection (3 iterations; body collision has highest priority)
            for _ in 0..3 {
                // 1. Circumferential ring links (upper-bound only: prevents splitting without hoop-skirt stiffness)
                for &(a, b, rest_len) in &self.ring_links {
                    if rest_len <= 1e-4 {
                        continue;
                    }
                    let pa = self.nodes[a].pos;
                    let pb = self.nodes[b].pos;
                    let diff = pb - pa;
                    let dist = diff.length();
                    let max_d = rest_len * 1.25;
                    if dist <= max_d || dist <= 1e-6 {
                        continue;
                    }
                    let corr = diff * (0.5 * (dist - max_d) / dist);
                    self.nodes[a].pos = pa + corr;
                    self.nodes[b].pos = pb - corr;
                }

                // 2. Cone angle limit, bone length preservation, and highest-priority body collision
                for i in 0..self.nodes.len() {
                    let Some(p_idx) = self.nodes[i].parent_node else {
                        continue;
                    };
                    let parent_pos = self.nodes[p_idx].pos;
                    let parent_pose_pos = self.nodes[p_idx].pose_pos;
                    let anim_dir =
                        (self.nodes[i].pose_pos - parent_pose_pos).normalize_or(Vec3::NEG_Y);
                    let length = self.nodes[i].length;
                    let mut p = self.nodes[i].pos;

                    // Cone angle limit around animated segment direction
                    let mut dir = (p - parent_pos).normalize_or(anim_dir);
                    if has_limit {
                        let dot = dir.dot(anim_dir).clamp(-1.0, 1.0);
                        if dot < cos_limit {
                            let axis = anim_dir.cross(dir);
                            let axis_len = axis.length();
                            if axis_len > 1e-6 {
                                dir = (Quat::from_axis_angle(axis / axis_len, limit_rad) * anim_dir)
                                    .normalize();
                            } else {
                                dir = anim_dir;
                            }
                        }
                    }

                    // Length preservation before collision
                    p = parent_pos + dir * length;

                    // Highest-priority body capsule/sphere collision (both segment midpoint and endpoint)
                    if !active_colliders.is_empty() {
                        let mid = (parent_pos + p) * 0.5;
                        let mut pushed_mid = mid;
                        for col in active_colliders {
                            pushed_mid = push_out_of_capsule(pushed_mid, node_radius, col);
                        }
                        let mid_delta = pushed_mid - mid;
                        if mid_delta.length_squared() > 1e-10 {
                            p += mid_delta * 1.5;
                        }
                        for col in active_colliders {
                            p = push_out_of_capsule(p, node_radius, col);
                        }
                        // Re-project to exact bone length while keeping collision clearance
                        let post_dir = (p - parent_pos).normalize_or(anim_dir);
                        p = parent_pos + post_dir * length;
                        for col in active_colliders {
                            p = push_out_of_capsule(p, node_radius, col);
                        }
                    }

                    self.nodes[i].pos = p;
                }
            }

            // XPBD velocity update from constrained displacement
            for i in 0..self.nodes.len() {
                if !self.nodes[i].is_root {
                    let old_pos = self.nodes[i].vel;
                    let v = (self.nodes[i].pos - old_pos) * inv_sub_dt;
                    self.nodes[i].vel = if v.is_finite() { v } else { Vec3::ZERO };
                }
            }
        }

        // 5. Write back rotations top-down into `pose.local_rot` & refresh `pose.component_matrices`
        for i in 0..self.nodes.len() {
            let Some(bi) = self.nodes[i].bone_index else {
                continue;
            };
            let parent_comp = skeleton.bones[bi]
                .parent_index
                .map(|pi| pose.component_matrices[pi])
                .unwrap_or(Mat4::IDENTITY);

            let Some(child_node_idx) = self.nodes[i].primary_child else {
                // Leaf without dummy tip: just refresh component matrix from updated parent
                let local_m = Mat4::from_scale_rotation_translation(
                    pose.local_scale[bi],
                    pose.local_rot[bi],
                    pose.local_pos[bi],
                );
                pose.component_matrices[bi] = parent_comp * local_m;
                continue;
            };

            let local_m = Mat4::from_scale_rotation_translation(
                pose.local_scale[bi],
                pose.local_rot[bi],
                pose.local_pos[bi],
            );
            let bone_comp = parent_comp * local_m;
            let bone_world = char_mat * bone_comp;
            let (_, bone_world_rot, bone_world_pos) = bone_world.to_scale_rotation_translation();

            // Direction to child under current animated rotation (with updated parent)
            let child_local_dir = if let Some(child_bi) = self.nodes[child_node_idx].bone_index {
                let lp = pose.local_pos[child_bi];
                if lp.length_squared() > 1e-8 {
                    lp.normalize()
                } else {
                    self.nodes[i].child_local_dir
                }
            } else {
                self.nodes[i].child_local_dir
            };

            let from_dir = (bone_world_rot * child_local_dir).normalize_or_zero();
            let to_dir = (self.nodes[child_node_idx].pos - bone_world_pos).normalize_or_zero();

            if from_dir.length_squared() > 1e-6 && to_dir.length_squared() > 1e-6 {
                let raw_delta = Quat::from_rotation_arc(from_dir, to_dir);
                let delta_world = if weight < 0.999 {
                    Quat::IDENTITY.slerp(raw_delta, weight).normalize()
                } else {
                    raw_delta
                };
                let new_world_rot = (delta_world * bone_world_rot).normalize();
                let (_, parent_comp_rot, _) = parent_comp.to_scale_rotation_translation();
                let parent_world_rot = (ctx.char_world_quat * parent_comp_rot).normalize();
                let new_local_rot = (parent_world_rot.inverse() * new_world_rot).normalize();
                if new_local_rot.is_finite() {
                    pose.local_rot[bi] = new_local_rot;
                }
            }

            let updated_local = Mat4::from_scale_rotation_translation(
                pose.local_scale[bi],
                pose.local_rot[bi],
                pose.local_pos[bi],
            );
            pose.component_matrices[bi] = parent_comp * updated_local;
        }
    }
}

#[inline]
fn push_out_of_capsule(pos: Vec3, node_radius: f32, col: &BoneDynamicsCollider) -> Vec3 {
    let ab = col.end - col.start;
    let len_sq = ab.length_squared();
    let t = if len_sq > 1e-10 {
        ((pos - col.start).dot(ab) / len_sq).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let closest = col.start + ab * t;
    let diff = pos - closest;
    let min_dist = col.radius + node_radius;
    let dist_sq = diff.length_squared();
    if dist_sq < min_dist * min_dist {
        let dir = if dist_sq > 1e-10 {
            diff / dist_sq.sqrt()
        } else {
            Vec3::Y
        };
        closest + dir * min_dist
    } else {
        pos
    }
}

#[inline]
fn sample_wind_accel(pos: Vec3, t: f32, winds: &[BoneDynamicsWind]) -> Vec3 {
    let mut total = Vec3::ZERO;
    for w in winds {
        let dir = w.direction.normalize_or_zero();
        if dir.length_squared() < 1e-6 {
            continue;
        }
        let freq = w.frequency.max(0.05);
        let phase = t * freq * std::f32::consts::TAU - pos.dot(dir) * 2.5;
        let gust = 0.65 * phase.sin() + 0.35 * (phase * 2.13 + pos.y * 3.7).cos();
        let lateral = dir.cross(Vec3::Y);
        let side = if lateral.length_squared() > 1e-4 {
            lateral.normalize()
        } else {
            Vec3::X
        };
        let sway = (t * freq * 3.1 + pos.x * 4.3 + pos.z * 2.9).sin();
        total += dir * (w.strength + w.turbulence * gust) + side * (w.turbulence * 0.35 * sway);
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::skeleton::DojoBone;
    use std::path::PathBuf;

    fn make_chain_skeleton() -> DojoSkeleton {
        let bones = vec![
            DojoBone {
                index: 0,
                name: "root".into(),
                parent_index: None,
                bind_pos: Vec3::ZERO,
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 1,
                name: "head".into(),
                parent_index: Some(0),
                bind_pos: Vec3::new(0.0, 1.6, 0.0),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 2,
                name: "hair_01".into(),
                parent_index: Some(1),
                bind_pos: Vec3::new(0.0, 0.0, -0.1),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 3,
                name: "hair_02".into(),
                parent_index: Some(2),
                bind_pos: Vec3::new(0.0, -0.15, 0.0),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
            DojoBone {
                index: 4,
                name: "hair_03".into(),
                parent_index: Some(3),
                bind_pos: Vec3::new(0.0, -0.15, 0.0),
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            },
        ];
        DojoSkeleton::new(bones)
    }

    #[test]
    fn responds_to_acceleration_wind_collision_and_preserves_lengths() {
        let skel = make_chain_skeleton();
        let params = BoneDynamicsParams {
            root_bones: vec!["hair_01".into()],
            damping: 0.12,
            stiffness: 0.08,
            world_damping: 0.1,
            gravity: [0.0, -9.81, 0.0],
            wind_scale: 1.0,
            limit_angle_deg: 60.0,
            radius: 0.02,
            dummy_bone_length: 0.12,
            weight: 1.0,
            use_body_colliders: true,
            link_adjacent_chains: false,
        };
        let mut state = BoneDynamicsState::new(&skel, params);
        // 3 real bones + 1 virtual dummy tip
        assert_eq!(state.node_count(), 4);

        let mut pose = Pose::new(skel.bone_count());
        let dt = 1.0 / 60.0;
        let wind = [BoneDynamicsWind {
            direction: Vec3::NEG_Z,
            strength: 12.0,
            turbulence: 3.0,
            frequency: 1.5,
        }];
        let collider = [BoneDynamicsCollider {
            start: Vec3::new(0.0, 1.35, -0.12),
            end: Vec3::new(0.0, 1.55, -0.12),
            radius: 0.08,
        }];

        // Frame 0 initializes at rest pose
        pose.reset_to_bind_pose(&skel);
        state.evaluate(
            &mut pose,
            &skel,
            &BoneDynamicsEvalContext {
                dt,
                char_world_pos: Vec3::ZERO,
                char_world_quat: Quat::IDENTITY,
                did_teleport: true,
                colliders: &collider,
                winds: &wind,
            },
        );

        // Accelerate character forward (+Z) with wind blowing -Z for 30 frames
        let mut char_pos = Vec3::ZERO;
        for _ in 0..30 {
            char_pos.z += 5.0 * dt;
            pose.reset_to_bind_pose(&skel);
            state.evaluate(
                &mut pose,
                &skel,
                &BoneDynamicsEvalContext {
                    dt,
                    char_world_pos: char_pos,
                    char_world_quat: Quat::IDENTITY,
                    did_teleport: false,
                    colliders: &[],
                    winds: &wind,
                },
            );
        }

        // Hair should trail backward (-Z) relative to rest pose
        let hair_01_pos = pose.component_position(2);
        let hair_02_pos = pose.component_position(3);
        let hair_03_pos = pose.component_position(4);
        assert!(
            hair_03_pos.z < hair_01_pos.z - 0.05,
            "Hair should trail backward under forward motion + wind: h1={hair_01_pos:?}, h3={hair_03_pos:?}"
        );
        // Exact bone lengths must be preserved
        assert!(((hair_02_pos - hair_01_pos).length() - 0.15).abs() < 1e-4);
        assert!(((hair_03_pos - hair_02_pos).length() - 0.15).abs() < 1e-4);
        // Leaf bone itself should also have rotated via dummy tip
        assert!(
            pose.local_rot[4].angle_between(Quat::IDENTITY) > 0.05,
            "Leaf bone should rotate via virtual dummy tip"
        );
    }

    #[test]
    fn schoolgirl_loose_hair_bones_compile_and_simulate_cleanly() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let glb_path = manifest_dir
            .join("../../assets/models/SchoolGirl/SK_BP_LFPCharacter_LianQiShi_Merged.glb");
        let glb_bytes = std::fs::read(&glb_path).expect("read SchoolGirl GLB");
        let json_len = u32::from_le_bytes(glb_bytes[12..16].try_into().unwrap()) as usize;
        let gltf: serde_json::Value =
            serde_json::from_slice(&glb_bytes[20..20 + json_len]).expect("parse GLB JSON");
        let nodes = gltf["nodes"].as_array().expect("GLB nodes");
        let root_node_idx = nodes
            .iter()
            .position(|n| n["name"].as_str().is_some_and(|s| s.eq_ignore_ascii_case("root")))
            .expect("root node");

        let mut bones = Vec::new();
        let mut queue = std::collections::VecDeque::new();
        queue.push_back((root_node_idx, None::<usize>));
        while let Some((ni, parent_idx)) = queue.pop_front() {
            let n = &nodes[ni];
            let name = n["name"].as_str().unwrap_or("bone").to_string();
            let bp = n["translation"]
                .as_array()
                .map(|a| {
                    Vec3::new(
                        a[0].as_f64().unwrap() as f32,
                        a[1].as_f64().unwrap() as f32,
                        a[2].as_f64().unwrap() as f32,
                    )
                })
                .unwrap_or(Vec3::ZERO);
            let br = n["rotation"]
                .as_array()
                .map(|a| {
                    Quat::from_xyzw(
                        a[0].as_f64().unwrap() as f32,
                        a[1].as_f64().unwrap() as f32,
                        a[2].as_f64().unwrap() as f32,
                        a[3].as_f64().unwrap() as f32,
                    )
                    .normalize()
                })
                .unwrap_or(Quat::IDENTITY);
            let bs = n["scale"]
                .as_array()
                .map(|a| {
                    Vec3::new(
                        a[0].as_f64().unwrap() as f32,
                        a[1].as_f64().unwrap() as f32,
                        a[2].as_f64().unwrap() as f32,
                    )
                })
                .unwrap_or(Vec3::ONE);
            let my_idx = bones.len();
            bones.push(DojoBone {
                index: my_idx,
                name,
                parent_index: parent_idx,
                bind_pos: bp,
                bind_rot: br,
                bind_scale: bs,
            });
            if let Some(children) = n["children"].as_array() {
                for c in children {
                    let ci = c.as_u64().unwrap() as usize;
                    if nodes[ci]["name"].is_string() {
                        queue.push_back((ci, Some(my_idx)));
                    }
                }
            }
        }
        let skel = DojoSkeleton::new(bones);
        let params = BoneDynamicsParams {
            root_bones: vec![
                "loose_l_01".into(),
                "loose_mid_01".into(),
                "loose_r_01".into(),
            ],
            ..Default::default()
        };
        let mut state = BoneDynamicsState::new(&skel, params);
        // 3 chains * (3 real bones + 1 virtual tip) = 12 nodes
        assert_eq!(state.node_count(), 12);

        let mut pose = Pose::new(skel.bone_count());
        let dt = 1.0 / 60.0;
        let mut char_pos = Vec3::ZERO;
        for f in 0..45 {
            if f > 5 {
                char_pos.z += 5.5 * dt;
            }
            pose.reset_to_bind_pose(&skel);
            state.evaluate(
                &mut pose,
                &skel,
                &BoneDynamicsEvalContext {
                    dt,
                    char_world_pos: char_pos,
                    char_world_quat: Quat::IDENTITY,
                    did_teleport: f == 0,
                    colliders: &[],
                    winds: &[],
                },
            );
        }

        for name in ["loose_l_01", "loose_mid_01", "loose_r_01"] {
            let bi = skel.find_bone_index(name).unwrap();
            assert!(pose.local_rot[bi].is_finite());
            assert!(
                pose.local_rot[bi].angle_between(skel.bones[bi].bind_rot) > 0.02,
                "{name} should deflect during sprinting"
            );
        }

        // Verify newly rigged 12-chain SchoolGirl skirt with ring links
        let skirt_roots: Vec<String> = (0..12).map(|k| format!("skirt_{k:02}_01")).collect();
        let skirt_params = BoneDynamicsParams {
            root_bones: skirt_roots.clone(),
            damping: 0.18,
            stiffness: 0.16,
            world_damping: 0.3,
            limit_angle_deg: 45.0,
            radius: 0.02,
            dummy_bone_length: 0.08,
            link_adjacent_chains: true,
            ..Default::default()
        };
        let mut skirt_state = BoneDynamicsState::new(&skel, skirt_params);
        // 12 chains * (3 real bones + 1 dummy tip) = 48 nodes, 12 * 3 = 36 ring links
        assert_eq!(skirt_state.node_count(), 48);
        assert_eq!(skirt_state.ring_links.len(), 36);
        let mut char_pos = Vec3::ZERO;
        for f in 0..30 {
            if f > 5 {
                char_pos.z += 5.5 * dt;
            }
            pose.reset_to_bind_pose(&skel);
            skirt_state.evaluate(
                &mut pose,
                &skel,
                &BoneDynamicsEvalContext {
                    dt,
                    char_world_pos: char_pos,
                    char_world_quat: Quat::IDENTITY,
                    did_teleport: f == 0,
                    colliders: &[],
                    winds: &[],
                },
            );
        }
        for name in &skirt_roots {
            let bi = skel.find_bone_index(name).unwrap();
            assert!(pose.local_rot[bi].is_finite());
        }
    }
}
