//! Debug visuals derived from the current PIE simulation, not from the browser mirror.

use std::collections::{HashMap, VecDeque};

use bevy::prelude::*;
use dojo_anim::{
    decode_feature_vec3, CompiledFeatureChannel, CompiledSchema, FeatureKind, FeatureSource,
    FootIkTarget, FootLockRuntimeState, GroundProbeHit, TransformTrajectory,
};
use dojo_render::DebugDrawBuffer;

const TRAIL_CAPACITY: usize = 140;
const GREEN: u32 = 0x22c55e;
const YELLOW: u32 = 0xeab308;
const ORANGE: u32 = 0xff7a1a;
const GRAY: u32 = 0x686872;

pub(crate) fn color(hex: u32) -> Color {
    Color::srgb_u8((hex >> 16) as u8, (hex >> 8) as u8, hex as u8)
}

pub(crate) struct MotionTrail {
    points: VecDeque<Vec3>,
    sample_timer: f32,
}

impl Default for MotionTrail {
    fn default() -> Self {
        Self {
            points: VecDeque::with_capacity(TRAIL_CAPACITY),
            sample_timer: 0.0,
        }
    }
}

impl MotionTrail {
    pub(crate) fn sample(&mut self, position: Vec3, dt: f32) {
        self.sample_timer += dt;
        if self.sample_timer < 0.035 {
            return;
        }
        self.sample_timer = 0.0;
        let point = position + Vec3::Y * 0.03;
        if self
            .points
            .back()
            .is_some_and(|last| last.distance_squared(point) <= 0.0009)
        {
            return;
        }
        if self.points.len() == TRAIL_CAPACITY {
            self.points.pop_front();
        }
        self.points.push_back(point);
    }

    pub(crate) fn draw(&self, draw: &mut DebugDrawBuffer) {
        for (&a, &b) in self.points.iter().zip(self.points.iter().skip(1)) {
            draw.line(a, b, color(ORANGE));
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct FootProbe {
    pub origin: Vec3,
    pub length: f32,
    pub hit: Option<GroundProbeHit>,
}

impl FootProbe {
    pub(crate) fn draw(self, draw: &mut DebugDrawBuffer) {
        if let Some(hit) = self.hit {
            draw.line(self.origin, hit.hit_point, color(GREEN));
            draw.line(
                hit.hit_point,
                hit.hit_point + hit.hit_normal * 0.22,
                color(YELLOW),
            );
        } else {
            draw.line(
                self.origin,
                self.origin - Vec3::Y * self.length,
                color(GRAY),
            );
        }
    }
}

pub(crate) fn draw_foot_lock(draw: &mut DebugDrawBuffer, foot: &FootIkTarget) {
    match foot.lock_state {
        FootLockRuntimeState::Locked => {
            draw.ring_xz(
                foot.lock_anchor_world_pos + Vec3::Y * 0.012,
                0.075,
                12,
                color(GREEN),
            );
            draw.wire_sphere(foot.lock_anchor_world_pos, 0.022, 8, color(GREEN));
            draw.line(
                foot.fk_pivot_world_pos,
                foot.lock_anchor_world_pos,
                color(YELLOW),
            );
        }
        FootLockRuntimeState::Releasing => {
            draw.ring_xz(foot.target_world_pos, 0.055, 12, color(ORANGE));
            draw.line(foot.fk_foot_world_pos, foot.target_world_pos, color(ORANGE));
        }
        FootLockRuntimeState::Free => {
            draw.wire_sphere(foot.fk_pivot_world_pos, 0.016, 8, color(GRAY));
        }
    }
}

fn arrow(draw: &mut DebugDrawBuffer, start: Vec3, vector: Vec3, color: Color) {
    let length = vector.length();
    if length < 0.001 {
        return;
    }
    let tip = start + vector;
    let dir = vector / length;
    let side = dir.cross(Vec3::Y).try_normalize().unwrap_or(Vec3::X);
    let head = (length * 0.28).min(0.12);
    let base = tip - dir * head;
    draw.line(start, tip, color);
    draw.line(tip, base + side * head * 0.55, color);
    draw.line(tip, base - side * head * 0.55, color);
}

pub(crate) fn draw_trajectory(draw: &mut DebugDrawBuffer, trajectory: &TransformTrajectory) {
    let lift = Vec3::Y * 0.045;
    let mut prev = None;
    for (i, sample) in trajectory.samples.iter().enumerate() {
        let past = sample.accumulated_seconds < -1e-4;
        let now = sample.accumulated_seconds.abs() <= 1e-4;
        let color = color(if past {
            0xef4444
        } else if now {
            YELLOW
        } else {
            0x4da3ff
        });
        let point = sample.position + lift;
        if let Some(prev) = prev {
            draw.line(prev, point, color);
        }
        prev = Some(point);
        if !past || i % 3 == 0 {
            draw.wire_sphere(point, if now { 0.04 } else { 0.024 }, 8, color);
            arrow(draw, point, sample.facing * Vec3::Z * 0.22, color);
        }
    }
}

/// Cached per authored schema in the PIE player. Drawing only visits the winning pose's channels.
pub(crate) struct FeatureLayout {
    anchors: Vec<Option<usize>>,
    trajectory: Vec<Option<usize>>,
}

fn time_key(offset: f32) -> u32 {
    if offset == 0.0 {
        0
    } else {
        offset.to_bits()
    }
}

impl FeatureLayout {
    pub(crate) fn new(schema: &CompiledSchema) -> Self {
        let mut bones = HashMap::new();
        let mut offsets = HashMap::new();
        let mut trajectory = Vec::new();
        for (i, ch) in schema.channels.iter().enumerate() {
            if ch.kind != FeatureKind::Position {
                continue;
            }
            match ch.source {
                FeatureSource::Bone => {
                    bones.insert(ch.bone_name.as_str(), i);
                }
                FeatureSource::Trajectory => {
                    offsets.insert(time_key(ch.sample_time_offset), i);
                    trajectory.push(Some(i));
                }
            }
        }
        if !offsets.contains_key(&0) {
            trajectory.push(None); // character origin at t = 0
        }
        trajectory.sort_unstable_by(|a, b| {
            let time = |i: Option<usize>| i.map_or(0.0, |i| schema.channels[i].sample_time_offset);
            time(*a).total_cmp(&time(*b))
        });
        let anchors = schema
            .channels
            .iter()
            .map(|ch| match ch.source {
                FeatureSource::Bone => bones.get(ch.bone_name.as_str()).copied(),
                FeatureSource::Trajectory => offsets.get(&time_key(ch.sample_time_offset)).copied(),
            })
            .collect();
        Self {
            anchors,
            trajectory,
        }
    }

    pub(crate) fn draw(
        &self,
        draw: &mut DebugDrawBuffer,
        schema: &CompiledSchema,
        values: &[f32],
        root: (Vec3, Quat),
        show_trajectory: bool,
        show_bones: bool,
    ) {
        let (position, facing) = root;
        let lift = Vec3::Y * 0.06;
        let decode =
            |ch: &CompiledFeatureChannel| decode_feature_vec3(values, ch.offset, ch.strip_y);
        let world_pos = |i: usize| position + facing * decode(&schema.channels[i]);
        if show_trajectory {
            let mut prev = None;
            for &point in &self.trajectory {
                let (pos, hex) = point.map_or((position, ORANGE), |i| {
                    (world_pos(i), schema.channels[i].color_hex)
                });
                let pos = pos + lift;
                if let Some(prev) = prev {
                    draw.line(prev, pos, color(hex));
                }
                prev = Some(pos);
            }
        }
        for (i, ch) in schema.channels.iter().enumerate() {
            let is_trajectory = ch.source == FeatureSource::Trajectory;
            if (is_trajectory && !show_trajectory) || (!is_trajectory && !show_bones) {
                continue;
            }
            let color = color(if show_trajectory { ch.color_hex } else { GREEN });
            if ch.kind == FeatureKind::Position {
                let (offset, radius) = if is_trajectory {
                    (lift, 0.032)
                } else {
                    (Vec3::ZERO, 0.038)
                };
                draw.wire_sphere(world_pos(i) + offset, radius, 8, color);
            } else {
                let anchor = self.anchors[i].map(world_pos);
                let (anchor, scale) = if is_trajectory {
                    (
                        anchor.unwrap_or(position) + lift,
                        match ch.kind {
                            FeatureKind::Heading => 0.28,
                            _ if ch.normalize => 0.35,
                            _ => 0.14,
                        },
                    )
                } else if let Some(anchor) = anchor {
                    (
                        anchor,
                        if ch.kind == FeatureKind::Heading {
                            0.2
                        } else {
                            0.12
                        },
                    )
                } else {
                    continue;
                };
                arrow(draw, anchor, facing * decode(ch) * scale, color);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matched_features_respect_independent_trajectory_and_bone_flags() {
        let doc = serde_json::from_str(
            r#"{"channels":[
            {"type":"trajectory","samples":[{"offset":1,"flags":["positionXZ"]}]},
            {"type":"pose","sampledBones":[{"boneName":"foot_l","flags":["position"]}]}
        ]}"#,
        )
        .unwrap();
        let schema = dojo_anim::compile_pose_search_schema(&doc);
        let layout = FeatureLayout::new(&schema);
        let values = [0.0, 2.0, 0.0, 1.0, 0.0];
        assert_eq!(values.len(), schema.feature_dim);
        let root = (Vec3::X, Quat::IDENTITY);
        let mut draw = DebugDrawBuffer::default();

        layout.draw(&mut draw, &schema, &values, root, true, false);
        assert_eq!(draw.lines()[0].start, root.0 + Vec3::Y * 0.06);
        assert_eq!(draw.lines()[0].end, root.0 + Vec3::Y * 0.06 + Vec3::Z * 2.0);
        assert!(draw.lines().iter().all(|line| line.end.y < 0.1));

        draw.clear();
        layout.draw(&mut draw, &schema, &values, root, false, true);
        assert!(!draw.lines().is_empty());
        assert!(draw
            .lines()
            .iter()
            .all(|line| (line.end.y - 1.0).abs() < 0.04));
    }

    #[test]
    fn motion_trail_is_bounded_and_starts_empty_each_run() {
        let mut trail = MotionTrail::default();
        for i in 0..(TRAIL_CAPACITY + 5) {
            trail.sample(Vec3::X * i as f32, 0.04);
        }
        trail.sample(Vec3::X * (TRAIL_CAPACITY + 4) as f32, 0.04);

        let mut draw = DebugDrawBuffer::default();
        trail.draw(&mut draw);
        assert_eq!(draw.lines().len(), TRAIL_CAPACITY - 1);
        assert_eq!(draw.lines()[0].start.x, 5.0);
        assert_eq!(
            draw.lines().last().unwrap().end.x,
            (TRAIL_CAPACITY + 4) as f32
        );

        draw.clear();
        MotionTrail::default().draw(&mut draw);
        assert!(draw.lines().is_empty());
    }
}
