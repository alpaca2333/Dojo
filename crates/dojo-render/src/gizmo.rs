//! Always-on-top solid 3D Transform Gizmo (Translate / Rotate / Scale) on `LAYER_EDIT_OVERLAY`
//! with constant screen-space scaling, grazing-angle culling, analytical hit-testing,
//! and interactive drag projection + snapping.

use crate::lfp_style::KeepStandardMaterial;
use bevy::{
    pbr::{NotShadowCaster, NotShadowReceiver},
    prelude::*,
    render::view::RenderLayers,
};
use dojo_schema::{EntityTransformDoc, GizmoModeDoc, GizmoSpaceDoc};
use std::f32::consts::{FRAC_PI_2, TAU};

pub const DEFAULT_GIZMO_OVERLAY_LAYER: usize = 3;
pub const GIZMO_SNAP_TRANSLATE: f32 = 0.25;
pub const GIZMO_SNAP_ROTATE_DEG: f32 = 15.0;
pub const GIZMO_SNAP_SCALE: f32 = 0.1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum GizmoAxis {
    X,
    Y,
    Z,
    XY,
    YZ,
    XZ,
    XYZ,
    E,
}

impl GizmoAxis {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::X => "X",
            Self::Y => "Y",
            Self::Z => "Z",
            Self::XY => "XY",
            Self::YZ => "YZ",
            Self::XZ => "XZ",
            Self::XYZ => "XYZ",
            Self::E => "E",
        }
    }
}

/// Pure, lock-free snapshot of the currently rendered gizmo for synchronous WASM hit-testing
/// (`dojo_wasm_gizmo_hit_test`) and deterministic unit testing.
#[derive(Debug, Clone)]
pub struct GizmoHitSnapshot {
    pub visible: bool,
    pub mode: GizmoModeDoc,
    pub origin: Vec3,
    pub basis: Quat,
    pub scale: f32,
    pub cam_pos: Vec3,
    pub cam_rot: Quat,
    pub inv_view_proj: Mat4,
}

impl Default for GizmoHitSnapshot {
    fn default() -> Self {
        Self {
            visible: false,
            mode: GizmoModeDoc::Translate,
            origin: Vec3::ZERO,
            basis: Quat::IDENTITY,
            scale: 1.0,
            cam_pos: Vec3::new(0.0, 2.0, 6.0),
            cam_rot: Quat::IDENTITY,
            inv_view_proj: Mat4::IDENTITY,
        }
    }
}

/// Active interactive gizmo drag session state (Translate / Rotate / Scale).
#[derive(Debug, Clone)]
pub struct GizmoDragSession {
    pub entity_id: String,
    pub bevy_entity: Entity,
    pub mode: GizmoModeDoc,
    pub axis: GizmoAxis,
    pub basis: Quat,
    pub gizmo_scale: f32,
    pub start_world_pos: Vec3,
    pub start_world_rot: Quat,
    pub start_local_transform: Transform,
    pub before_doc: EntityTransformDoc,
    pub parent_inv_matrix: Mat4,
    pub parent_world_rot: Quat,
    pub drag_plane_normal: Vec3,
    pub start_hit_point: Vec3,
    pub start_ndc: Vec2,
    pub cam_pos: Vec3,
    pub cam_rot: Quat,
    pub inv_view_proj: Mat4,
    pub last_angle: f32,
    pub accumulated_angle: f32,
    pub has_moved: bool,
}

#[derive(Resource, Debug, Clone)]
pub struct GizmoState {
    pub mode: GizmoModeDoc,
    pub space: GizmoSpaceDoc,
    pub snap_enabled: bool,
    pub target_world_pos: Option<Vec3>,
    pub target_world_rot: Quat,
    pub hovered_axis: Option<GizmoAxis>,
    pub active_axis: Option<GizmoAxis>,
    pub overlay_layer: usize,
    pub cam_world_pos: Vec3,
    pub cam_world_rot: Quat,
    pub cam_fov_rad: f32,
    pub cam_inv_view_proj: Mat4,
    pub hit_snapshot: GizmoHitSnapshot,
    pub drag: Option<GizmoDragSession>,
}

impl Default for GizmoState {
    fn default() -> Self {
        Self {
            mode: GizmoModeDoc::Translate,
            space: GizmoSpaceDoc::World,
            snap_enabled: false,
            target_world_pos: None,
            target_world_rot: Quat::IDENTITY,
            hovered_axis: None,
            active_axis: None,
            overlay_layer: DEFAULT_GIZMO_OVERLAY_LAYER,
            cam_world_pos: Vec3::new(0.0, 4.0, 10.0),
            cam_world_rot: Quat::IDENTITY,
            cam_fov_rad: 48.0_f32.to_radians(),
            cam_inv_view_proj: Mat4::IDENTITY,
            hit_snapshot: GizmoHitSnapshot::default(),
            drag: None,
        }
    }
}

impl GizmoState {
    pub fn effective_basis(&self) -> Quat {
        // Scale mode always operates in Local space (matching Three.js TransformControls)
        if self.mode == GizmoModeDoc::Scale || self.space == GizmoSpaceDoc::Local {
            self.target_world_rot
        } else {
            Quat::IDENTITY
        }
    }

    pub fn compute_screen_scale(&self, origin: Vec3) -> f32 {
        let dist = (self.cam_world_pos - origin).length().max(0.25);
        let factor = (1.9 * (self.cam_fov_rad * 0.5).tan()).min(7.0) / 6.0;
        (dist * factor).max(0.05)
    }

    pub fn build_hit_snapshot(&self) -> GizmoHitSnapshot {
        let Some(origin) = self.target_world_pos else {
            return GizmoHitSnapshot {
                visible: false,
                mode: self.mode,
                ..Default::default()
            };
        };
        if self.mode == GizmoModeDoc::Select {
            return GizmoHitSnapshot {
                visible: false,
                mode: self.mode,
                origin,
                ..Default::default()
            };
        }
        GizmoHitSnapshot {
            visible: true,
            mode: self.mode,
            origin,
            basis: self.effective_basis(),
            scale: self.compute_screen_scale(origin),
            cam_pos: self.cam_world_pos,
            cam_rot: self.cam_world_rot,
            inv_view_proj: self.cam_inv_view_proj,
        }
    }
}

// ==================== Analytical Ray & Hit-Test Math ====================

pub fn ray_from_ndc(
    inv_view_proj: Mat4,
    cam_pos: Vec3,
    cam_rot: Quat,
    ndc_x: f32,
    ndc_y: f32,
) -> (Vec3, Vec3) {
    let p_near = inv_view_proj.project_point3(Vec3::new(ndc_x, ndc_y, 1.0));
    let p_mid = inv_view_proj.project_point3(Vec3::new(ndc_x, ndc_y, 0.5));
    let mut dir = (p_mid - p_near).normalize_or_zero();
    let cam_fwd = cam_rot * -Vec3::Z;
    if dir.length_squared() < 1e-6 {
        dir = cam_fwd;
    } else if dir.dot(cam_fwd) < 0.0 {
        dir = -dir;
    }
    (cam_pos, dir)
}

fn intersect_ray_plane(ray_o: Vec3, ray_d: Vec3, plane_p: Vec3, plane_n: Vec3) -> Option<(f32, Vec3)> {
    let denom = ray_d.dot(plane_n);
    if denom.abs() < 1e-5 {
        return None;
    }
    let t = (plane_p - ray_o).dot(plane_n) / denom;
    if t <= 0.0 {
        return None;
    }
    Some((t, ray_o + ray_d * t))
}

/// Closest distance between ray `ray_o + t * ray_d (t >= 0)` and segment `[a, b]`.
/// Returns `(ray_t, min_dist)`.
fn ray_segment_distance(ray_o: Vec3, ray_d: Vec3, a: Vec3, b: Vec3) -> (f32, f32) {
    let u = ray_d;
    let v = b - a;
    let w = ray_o - a;
    let a_dot = u.dot(u).max(1e-6);
    let b_dot = u.dot(v);
    let c_dot = v.dot(v).max(1e-6);
    let d_dot = u.dot(w);
    let e_dot = v.dot(w);
    let denom = a_dot * c_dot - b_dot * b_dot;

    let (mut s_n, s_d, mut t_n, mut t_d);
    if denom < 1e-6 {
        s_n = 0.0;
        s_d = 1.0;
        t_n = e_dot;
        t_d = c_dot;
    } else {
        s_n = b_dot * e_dot - c_dot * d_dot;
        t_n = a_dot * e_dot - b_dot * d_dot;
        s_d = denom;
        t_d = denom;
        if s_n < 0.0 {
            s_n = 0.0;
            t_n = e_dot;
            t_d = c_dot;
        }
    }

    if t_n < 0.0 {
        t_n = 0.0;
        if -d_dot < 0.0 {
            s_n = 0.0;
        } else {
            s_n = -d_dot;
            let t_ray = (s_n / a_dot).max(0.0);
            let p_ray = ray_o + u * t_ray;
            return (t_ray, (p_ray - a).length());
        }
    } else if t_n > t_d {
        t_n = t_d;
        let dp = -d_dot + b_dot;
        if dp < 0.0 {
            s_n = 0.0;
        } else {
            let t_ray = (dp / a_dot).max(0.0);
            let p_ray = ray_o + u * t_ray;
            return (t_ray, (p_ray - b).length());
        }
    }

    let sc = (s_n / s_d).max(0.0);
    let tc = (t_n / t_d).clamp(0.0, 1.0);
    let diff = (ray_o + u * sc) - (a + v * tc);
    (sc, diff.length())
}

fn ray_sphere_hit(ray_o: Vec3, ray_d: Vec3, radius: f32) -> Option<f32> {
    let b = ray_o.dot(ray_d);
    let c = ray_o.length_squared() - radius * radius;
    let disc = b * b - c;
    if disc < 0.0 {
        return None;
    }
    let t = -b - disc.sqrt();
    if t > 0.0 {
        Some(t)
    } else {
        let t2 = -b + disc.sqrt();
        (t2 > 0.0).then_some(t2)
    }
}

/// Closest distance from a ray to a circle centered at origin with normal `n` and `radius`.
fn ray_circle_hit(ray_o: Vec3, ray_d: Vec3, normal: Vec3, radius: f32, tube_r: f32) -> Option<f32> {
    // 1. Direct plane intersection when ray isn't grazing the circle plane
    if let Some((t, p)) = intersect_ray_plane(ray_o, ray_d, Vec3::ZERO, normal) {
        if (p.length() - radius).abs() <= tube_r {
            return Some(t);
        }
    }
    // 2. Fallback edge-on sampling for grazing angles where the ring looks like a line
    let u = if normal.y.abs() < 0.9 {
        normal.cross(Vec3::Y).normalize()
    } else {
        normal.cross(Vec3::X).normalize()
    };
    let v = normal.cross(u).normalize();
    let segs = 24;
    let mut best_t: Option<f32> = None;
    let mut prev = u * radius;
    for i in 1..=segs {
        let ang = (i as f32 / segs as f32) * TAU;
        let cur = (u * ang.cos() + v * ang.sin()) * radius;
        let (t, dist) = ray_segment_distance(ray_o, ray_d, prev, cur);
        if dist <= tube_r * 0.9 {
            best_t = Some(best_t.map_or(t, |bt| bt.min(t)));
        }
        prev = cur;
    }
    best_t
}

/// Pure analytical gizmo hit test in NDC (`[-1, 1]`, `+Y` up).
/// Used both synchronously from JS (`dojo_wasm_gizmo_hit_test`) and inside Bevy pointer commands.
pub fn hit_test_gizmo(snap: &GizmoHitSnapshot, ndc_x: f32, ndc_y: f32) -> Option<GizmoAxis> {
    if !snap.visible || snap.mode == GizmoModeDoc::Select {
        return None;
    }

    let (ray_o, ray_d) = ray_from_ndc(snap.inv_view_proj, snap.cam_pos, snap.cam_rot, ndc_x, ndc_y);
    let inv_rot = snap.basis.inverse();
    let inv_s = 1.0 / snap.scale.max(1e-4);
    let local_o = (inv_rot * (ray_o - snap.origin)) * inv_s;
    let local_d = (inv_rot * ray_d).normalize_or_zero();
    if local_d.length_squared() < 1e-6 {
        return None;
    }

    let eye_local = (inv_rot * (snap.cam_pos - snap.origin)).normalize_or_zero();

    match snap.mode {
        GizmoModeDoc::Select => None,
        GizmoModeDoc::Translate | GizmoModeDoc::Scale => {
            // Center XYZ handle gets slight priority when cursor is directly on the origin
            if ray_sphere_hit(local_o, local_d, 0.14).is_some() {
                return Some(GizmoAxis::XYZ);
            }

            let mut best: Option<(f32, GizmoAxis)> = None;
            let mut consider = |t: f32, axis: GizmoAxis| {
                if best.map_or(true, |(bt, _)| t < bt) {
                    best = Some((t, axis));
                }
            };

            // 3 Axis handles (skipping grazing-culled axes: |eye · axis| > 0.99)
            let axes = [
                (Vec3::X, GizmoAxis::X),
                (Vec3::Y, GizmoAxis::Y),
                (Vec3::Z, GizmoAxis::Z),
            ];
            for (dir, axis) in axes {
                if eye_local.dot(dir).abs() > 0.99 {
                    continue;
                }
                let (t, dist) = ray_segment_distance(local_o, local_d, dir * 0.12, dir * 1.08);
                if dist <= 0.11 {
                    consider(t, axis);
                }
            }

            // 3 Plane quads (skipping grazing-culled planes: |eye · n| < 0.15)
            // XY quad: x,y in [0.13, 0.39], z = 0
            if eye_local.z.abs() >= 0.15 {
                if let Some((t, p)) = intersect_ray_plane(local_o, local_d, Vec3::ZERO, Vec3::Z) {
                    if (0.13..=0.39).contains(&p.x) && (0.13..=0.39).contains(&p.y) {
                        consider(t, GizmoAxis::XY);
                    }
                }
            }
            // YZ quad: y,z in [0.13, 0.39], x = 0
            if eye_local.x.abs() >= 0.15 {
                if let Some((t, p)) = intersect_ray_plane(local_o, local_d, Vec3::ZERO, Vec3::X) {
                    if (0.13..=0.39).contains(&p.y) && (0.13..=0.39).contains(&p.z) {
                        consider(t, GizmoAxis::YZ);
                    }
                }
            }
            // XZ quad: x,z in [0.13, 0.39], y = 0
            if eye_local.y.abs() >= 0.15 {
                if let Some((t, p)) = intersect_ray_plane(local_o, local_d, Vec3::ZERO, Vec3::Y) {
                    if (0.13..=0.39).contains(&p.x) && (0.13..=0.39).contains(&p.z) {
                        consider(t, GizmoAxis::XZ);
                    }
                }
            }

            best.map(|(_, a)| a)
        }
        GizmoModeDoc::Rotate => {
            let mut best: Option<(f32, GizmoAxis)> = None;
            let mut consider = |t: f32, axis: GizmoAxis| {
                if best.map_or(true, |(bt, _)| t < bt) {
                    best = Some((t, axis));
                }
            };

            let rings = [
                (Vec3::X, GizmoAxis::X),
                (Vec3::Y, GizmoAxis::Y),
                (Vec3::Z, GizmoAxis::Z),
            ];
            for (n, axis) in rings {
                if let Some(t) = ray_circle_hit(local_o, local_d, n, 0.92, 0.11) {
                    consider(t, axis);
                }
            }

            // Outer camera-facing ring `E` (radius 1.12)
            let cam_fwd_local = (inv_rot * (snap.cam_rot * -Vec3::Z)).normalize_or_zero();
            if cam_fwd_local.length_squared() > 0.1 {
                if let Some(t) = ray_circle_hit(local_o, local_d, cam_fwd_local, 1.12, 0.09) {
                    consider(t, GizmoAxis::E);
                }
            }

            best.map(|(_, a)| a)
        }
    }
}

// ==================== Interactive Drag Projection Math ====================

fn axis_drag_plane_normal(axis_dir: Vec3, cam_fwd: Vec3) -> Vec3 {
    let side = cam_fwd.cross(axis_dir);
    let n = axis_dir.cross(side).normalize_or_zero();
    if n.length_squared() > 1e-4 {
        n
    } else {
        cam_fwd.normalize_or_zero()
    }
}

#[allow(clippy::too_many_arguments)]
pub fn begin_gizmo_drag_session(
    entity_id: String,
    bevy_entity: Entity,
    snap: &GizmoHitSnapshot,
    axis: GizmoAxis,
    start_world_pos: Vec3,
    start_world_rot: Quat,
    start_local_transform: Transform,
    before_doc: EntityTransformDoc,
    parent_inv_matrix: Mat4,
    parent_world_rot: Quat,
    ndc_x: f32,
    ndc_y: f32,
) -> GizmoDragSession {
    let (ray_o, ray_d) = ray_from_ndc(snap.inv_view_proj, snap.cam_pos, snap.cam_rot, ndc_x, ndc_y);
    let cam_fwd = (snap.cam_rot * -Vec3::Z).normalize_or_zero();
    let basis = snap.basis;

    let drag_plane_normal = match snap.mode {
        GizmoModeDoc::Translate | GizmoModeDoc::Scale => match axis {
            GizmoAxis::X => axis_drag_plane_normal(basis * Vec3::X, cam_fwd),
            GizmoAxis::Y => axis_drag_plane_normal(basis * Vec3::Y, cam_fwd),
            GizmoAxis::Z => axis_drag_plane_normal(basis * Vec3::Z, cam_fwd),
            GizmoAxis::XY => basis * Vec3::Z,
            GizmoAxis::YZ => basis * Vec3::X,
            GizmoAxis::XZ => basis * Vec3::Y,
            GizmoAxis::XYZ | GizmoAxis::E => cam_fwd,
        },
        GizmoModeDoc::Rotate => match axis {
            GizmoAxis::X => basis * Vec3::X,
            GizmoAxis::Y => basis * Vec3::Y,
            GizmoAxis::Z => basis * Vec3::Z,
            _ => cam_fwd,
        },
        GizmoModeDoc::Select => cam_fwd,
    };

    let start_hit_point = intersect_ray_plane(ray_o, ray_d, start_world_pos, drag_plane_normal)
        .map(|(_, p)| p)
        .unwrap_or(start_world_pos + (basis * Vec3::X) * snap.scale.max(0.25));

    GizmoDragSession {
        entity_id,
        bevy_entity,
        mode: snap.mode,
        axis,
        basis,
        gizmo_scale: snap.scale.max(0.1),
        start_world_pos,
        start_world_rot,
        start_local_transform,
        before_doc,
        parent_inv_matrix,
        parent_world_rot,
        drag_plane_normal,
        start_hit_point,
        start_ndc: Vec2::new(ndc_x, ndc_y),
        cam_pos: snap.cam_pos,
        cam_rot: snap.cam_rot,
        inv_view_proj: snap.inv_view_proj,
        last_angle: 0.0,
        accumulated_angle: 0.0,
        has_moved: false,
    }
}

fn snap_f32(val: f32, step: f32) -> f32 {
    (val / step).round() * step
}

/// Computes the updated parent-local `Transform` and world `(pos, rot)` for a pointer move.
pub fn evaluate_gizmo_drag(
    drag: &mut GizmoDragSession,
    ndc_x: f32,
    ndc_y: f32,
    snap_enabled: bool,
) -> (Transform, Vec3, Quat) {
    let (ray_o, ray_d) = ray_from_ndc(drag.inv_view_proj, drag.cam_pos, drag.cam_rot, ndc_x, ndc_y);
    let basis = drag.basis;

    let mut world_pos = drag.start_world_pos;
    let mut world_rot = drag.start_world_rot;
    let mut local_scale = drag.start_local_transform.scale;

    match drag.mode {
        GizmoModeDoc::Translate => {
            if let Some((_, hit)) =
                intersect_ray_plane(ray_o, ray_d, drag.start_world_pos, drag.drag_plane_normal)
            {
                let raw_delta = hit - drag.start_hit_point;
                let world_delta = match drag.axis {
                    GizmoAxis::X => {
                        let a = basis * Vec3::X;
                        let mut d = raw_delta.dot(a);
                        if snap_enabled {
                            d = snap_f32(d, GIZMO_SNAP_TRANSLATE);
                        }
                        a * d
                    }
                    GizmoAxis::Y => {
                        let a = basis * Vec3::Y;
                        let mut d = raw_delta.dot(a);
                        if snap_enabled {
                            d = snap_f32(d, GIZMO_SNAP_TRANSLATE);
                        }
                        a * d
                    }
                    GizmoAxis::Z => {
                        let a = basis * Vec3::Z;
                        let mut d = raw_delta.dot(a);
                        if snap_enabled {
                            d = snap_f32(d, GIZMO_SNAP_TRANSLATE);
                        }
                        a * d
                    }
                    GizmoAxis::XY => {
                        let u = basis * Vec3::X;
                        let v = basis * Vec3::Y;
                        let (mut du, mut dv) = (raw_delta.dot(u), raw_delta.dot(v));
                        if snap_enabled {
                            du = snap_f32(du, GIZMO_SNAP_TRANSLATE);
                            dv = snap_f32(dv, GIZMO_SNAP_TRANSLATE);
                        }
                        u * du + v * dv
                    }
                    GizmoAxis::YZ => {
                        let u = basis * Vec3::Y;
                        let v = basis * Vec3::Z;
                        let (mut du, mut dv) = (raw_delta.dot(u), raw_delta.dot(v));
                        if snap_enabled {
                            du = snap_f32(du, GIZMO_SNAP_TRANSLATE);
                            dv = snap_f32(dv, GIZMO_SNAP_TRANSLATE);
                        }
                        u * du + v * dv
                    }
                    GizmoAxis::XZ => {
                        let u = basis * Vec3::X;
                        let v = basis * Vec3::Z;
                        let (mut du, mut dv) = (raw_delta.dot(u), raw_delta.dot(v));
                        if snap_enabled {
                            du = snap_f32(du, GIZMO_SNAP_TRANSLATE);
                            dv = snap_f32(dv, GIZMO_SNAP_TRANSLATE);
                        }
                        u * du + v * dv
                    }
                    GizmoAxis::XYZ | GizmoAxis::E => {
                        if snap_enabled {
                            Vec3::new(
                                snap_f32(raw_delta.x, GIZMO_SNAP_TRANSLATE),
                                snap_f32(raw_delta.y, GIZMO_SNAP_TRANSLATE),
                                snap_f32(raw_delta.z, GIZMO_SNAP_TRANSLATE),
                            )
                        } else {
                            raw_delta
                        }
                    }
                };
                world_pos = drag.start_world_pos + world_delta;
            }
        }
        GizmoModeDoc::Rotate => {
            let rot_axis = drag.drag_plane_normal.normalize_or_zero();
            let raw_angle = if ray_d.dot(rot_axis).abs() > 0.08 {
                if let Some((_, hit)) =
                    intersect_ray_plane(ray_o, ray_d, drag.start_world_pos, rot_axis)
                {
                    let v0 = (drag.start_hit_point - drag.start_world_pos).normalize_or_zero();
                    let v1 = (hit - drag.start_world_pos).normalize_or_zero();
                    if v0.length_squared() > 0.01 && v1.length_squared() > 0.01 {
                        v0.cross(v1).dot(rot_axis).atan2(v0.dot(v1))
                    } else {
                        0.0
                    }
                } else {
                    0.0
                }
            } else {
                // Edge-on fallback: map horizontal + vertical screen drag to smooth rotation
                ((ndc_x - drag.start_ndc.x) + (ndc_y - drag.start_ndc.y)) * std::f32::consts::PI
            };

            // Unwrap across ±PI boundary for smooth multi-revolution drags
            let mut delta_a = raw_angle - drag.last_angle;
            if delta_a > std::f32::consts::PI {
                delta_a -= TAU;
            } else if delta_a < -std::f32::consts::PI {
                delta_a += TAU;
            }
            drag.last_angle = raw_angle;
            drag.accumulated_angle += delta_a;

            let mut eff_angle = drag.accumulated_angle;
            if snap_enabled {
                eff_angle = snap_f32(eff_angle, GIZMO_SNAP_ROTATE_DEG.to_radians());
            }
            world_rot = (Quat::from_axis_angle(rot_axis, eff_angle) * drag.start_world_rot)
                .normalize();
        }
        GizmoModeDoc::Scale => {
            let base = drag.start_local_transform.scale;
            let ref_len = (drag.start_hit_point - drag.start_world_pos)
                .length()
                .max(drag.gizmo_scale * 0.45)
                .max(0.2);

            let apply_scale_comp = |start_v: f32, factor: f32| -> f32 {
                let raw = (start_v * factor).max(0.01);
                if snap_enabled {
                    snap_f32(raw, GIZMO_SNAP_SCALE).max(0.01)
                } else {
                    raw
                }
            };

            match drag.axis {
                GizmoAxis::X | GizmoAxis::Y | GizmoAxis::Z => {
                    if let Some((_, hit)) = intersect_ray_plane(
                        ray_o,
                        ray_d,
                        drag.start_world_pos,
                        drag.drag_plane_normal,
                    ) {
                        let a = match drag.axis {
                            GizmoAxis::X => basis * Vec3::X,
                            GizmoAxis::Y => basis * Vec3::Y,
                            _ => basis * Vec3::Z,
                        };
                        let d = (hit - drag.start_hit_point).dot(a);
                        let factor = (1.0 + d / ref_len).max(0.01);
                        match drag.axis {
                            GizmoAxis::X => local_scale.x = apply_scale_comp(base.x, factor),
                            GizmoAxis::Y => local_scale.y = apply_scale_comp(base.y, factor),
                            _ => local_scale.z = apply_scale_comp(base.z, factor),
                        }
                    }
                }
                GizmoAxis::XY | GizmoAxis::YZ | GizmoAxis::XZ => {
                    if let Some((_, hit)) = intersect_ray_plane(
                        ray_o,
                        ray_d,
                        drag.start_world_pos,
                        drag.drag_plane_normal,
                    ) {
                        let r0 = (drag.start_hit_point - drag.start_world_pos)
                            .length()
                            .max(0.15);
                        let r1 = (hit - drag.start_world_pos).length();
                        let factor = (r1 / r0).max(0.01);
                        match drag.axis {
                            GizmoAxis::XY => {
                                local_scale.x = apply_scale_comp(base.x, factor);
                                local_scale.y = apply_scale_comp(base.y, factor);
                            }
                            GizmoAxis::YZ => {
                                local_scale.y = apply_scale_comp(base.y, factor);
                                local_scale.z = apply_scale_comp(base.z, factor);
                            }
                            _ => {
                                local_scale.x = apply_scale_comp(base.x, factor);
                                local_scale.z = apply_scale_comp(base.z, factor);
                            }
                        }
                    }
                }
                GizmoAxis::XYZ | GizmoAxis::E => {
                    let screen_delta = (ndc_x - drag.start_ndc.x) + (ndc_y - drag.start_ndc.y);
                    let factor = (1.0 + screen_delta * 2.4).max(0.01);
                    local_scale = Vec3::new(
                        apply_scale_comp(base.x, factor),
                        apply_scale_comp(base.y, factor),
                        apply_scale_comp(base.z, factor),
                    );
                }
            }
        }
        GizmoModeDoc::Select => {}
    }

    // Parent-local transform round-trip
    let local_pos = drag.parent_inv_matrix.transform_point3(world_pos);
    let local_rot = (drag.parent_world_rot.inverse() * world_rot).normalize();
    let next_local = Transform {
        translation: local_pos,
        rotation: local_rot,
        scale: local_scale,
    };

    if (local_pos - drag.start_local_transform.translation).length_squared() > 1e-8
        || (local_rot.dot(drag.start_local_transform.rotation).abs() < 0.999999)
        || (local_scale - drag.start_local_transform.scale).length_squared() > 1e-8
    {
        drag.has_moved = true;
    }

    (next_local, world_pos, world_rot)
}

// ==================== Solid 3D Gizmo Mesh Entities ====================

struct GizmoPart {
    entity: Entity,
    material: Handle<StandardMaterial>,
    axis: GizmoAxis,
    base_color: Color,
    is_plane: bool,
}

#[derive(Resource, Default)]
struct GizmoVisualEntities {
    root: Option<Entity>,
    translate_group: Option<Entity>,
    rotate_group: Option<Entity>,
    scale_group: Option<Entity>,
    rotate_ring_e: Option<Entity>,
    translate_parts: Vec<GizmoPart>,
    rotate_parts: Vec<GizmoPart>,
    scale_parts: Vec<GizmoPart>,
}

pub struct DojoGizmoPlugin;

impl Plugin for DojoGizmoPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<GizmoState>()
            .init_resource::<GizmoVisualEntities>()
            .add_systems(PostUpdate, sync_gizmo_visuals);
    }
}

fn make_gizmo_mat(
    std_mats: &mut Assets<StandardMaterial>,
    color: Color,
    translucent: bool,
) -> Handle<StandardMaterial> {
    std_mats.add(StandardMaterial {
        base_color: color,
        unlit: true,
        alpha_mode: if translucent {
            AlphaMode::Blend
        } else {
            AlphaMode::Opaque
        },
        cull_mode: if translucent { None } else { Some(bevy::render::render_resource::Face::Back) },
        double_sided: translucent,
        ..default()
    })
}

fn spawn_gizmo_part(
    commands: &mut Commands,
    parent: Entity,
    mesh: Handle<Mesh>,
    std_mats: &mut Assets<StandardMaterial>,
    transform: Transform,
    axis: GizmoAxis,
    base_color: Color,
    is_plane: bool,
    layer: RenderLayers,
) -> GizmoPart {
    let mat = make_gizmo_mat(std_mats, base_color, is_plane);
    let ent = commands
        .spawn((
            Mesh3d(mesh),
            MeshMaterial3d(mat.clone()),
            KeepStandardMaterial,
            NotShadowCaster,
            NotShadowReceiver,
            transform,
            Visibility::Inherited,
            layer,
        ))
        .id();
    commands.entity(parent).add_child(ent);
    GizmoPart {
        entity: ent,
        material: mat,
        axis,
        base_color,
        is_plane,
    }
}

fn ensure_gizmo_visuals(
    visuals: &mut GizmoVisualEntities,
    overlay_layer: usize,
    commands: &mut Commands,
    meshes: &mut Assets<Mesh>,
    std_mats: &mut Assets<StandardMaterial>,
) {
    if visuals.root.is_some() {
        return;
    }

    let layer = RenderLayers::layer(overlay_layer);
    let root = commands
        .spawn((
            Name::new("DojoTransformGizmoRoot"),
            Transform::default(),
            Visibility::Hidden,
            layer.clone(),
        ))
        .id();

    let col_x = Color::srgb(0.98, 0.22, 0.24);
    let col_y = Color::srgb(0.20, 0.90, 0.32);
    let col_z = Color::srgb(0.22, 0.52, 1.0);
    let col_xy = Color::srgba(0.98, 0.92, 0.22, 0.36);
    let col_yz = Color::srgba(0.22, 0.90, 0.96, 0.36);
    let col_xz = Color::srgba(0.94, 0.28, 0.88, 0.36);
    let col_xyz = Color::srgba(0.94, 0.94, 0.96, 0.88);
    let col_e = Color::srgba(0.94, 0.92, 0.34, 0.82);

    let shaft_mesh = meshes.add(Cylinder::new(0.022, 0.82));
    let cone_mesh = meshes.add(Cone::new(0.072, 0.24));
    let tip_cube_mesh = meshes.add(Cuboid::from_length(0.13));
    let center_sphere_mesh = meshes.add(Sphere::new(0.088));
    let center_cube_mesh = meshes.add(Cuboid::from_length(0.16));
    let plane_mesh = meshes.add(Rectangle::new(0.26, 0.26));
    // Note: Bevy `Torus::new(inner_radius, outer_radius)` takes hole radius & outer radius,
    // NOT `(minor_radius, major_radius)`!
    let ring_mesh = meshes.add(
        Torus::new(0.92 - 0.016, 0.92 + 0.016)
            .mesh()
            .major_resolution(64)
            .minor_resolution(16),
    );
    let outer_ring_mesh = meshes.add(
        Torus::new(1.12 - 0.013, 1.12 + 0.013)
            .mesh()
            .major_resolution(64)
            .minor_resolution(16),
    );

    // ---- 1. Translate Group ----
    let translate_group = commands
        .spawn((
            Name::new("GizmoTranslateGroup"),
            Transform::default(),
            Visibility::Hidden,
            layer.clone(),
        ))
        .id();
    commands.entity(root).add_child(translate_group);

    let mut translate_parts = Vec::with_capacity(10);
    // Shafts & Cones along +X, +Y, +Z
    let axis_defs = [
        (GizmoAxis::X, col_x, Quat::from_rotation_z(-FRAC_PI_2), Vec3::X),
        (GizmoAxis::Y, col_y, Quat::IDENTITY, Vec3::Y),
        (GizmoAxis::Z, col_z, Quat::from_rotation_x(FRAC_PI_2), Vec3::Z),
    ];
    for (axis, col, rot, dir) in axis_defs {
        translate_parts.push(spawn_gizmo_part(
            commands,
            translate_group,
            shaft_mesh.clone(),
            std_mats,
            Transform::from_translation(dir * 0.41).with_rotation(rot),
            axis,
            col,
            false,
            layer.clone(),
        ));
        translate_parts.push(spawn_gizmo_part(
            commands,
            translate_group,
            cone_mesh.clone(),
            std_mats,
            Transform::from_translation(dir * 0.92).with_rotation(rot),
            axis,
            col,
            false,
            layer.clone(),
        ));
    }
    // Translucent plane quads (XY, YZ, XZ)
    translate_parts.push(spawn_gizmo_part(
        commands,
        translate_group,
        plane_mesh.clone(),
        std_mats,
        Transform::from_xyz(0.26, 0.26, 0.0),
        GizmoAxis::XY,
        col_xy,
        true,
        layer.clone(),
    ));
    translate_parts.push(spawn_gizmo_part(
        commands,
        translate_group,
        plane_mesh.clone(),
        std_mats,
        Transform::from_xyz(0.0, 0.26, 0.26).with_rotation(Quat::from_rotation_y(FRAC_PI_2)),
        GizmoAxis::YZ,
        col_yz,
        true,
        layer.clone(),
    ));
    translate_parts.push(spawn_gizmo_part(
        commands,
        translate_group,
        plane_mesh.clone(),
        std_mats,
        Transform::from_xyz(0.26, 0.0, 0.26).with_rotation(Quat::from_rotation_x(-FRAC_PI_2)),
        GizmoAxis::XZ,
        col_xz,
        true,
        layer.clone(),
    ));
    // Center XYZ handle
    translate_parts.push(spawn_gizmo_part(
        commands,
        translate_group,
        center_sphere_mesh,
        std_mats,
        Transform::IDENTITY,
        GizmoAxis::XYZ,
        col_xyz,
        true,
        layer.clone(),
    ));

    // ---- 2. Rotate Group ----
    let rotate_group = commands
        .spawn((
            Name::new("GizmoRotateGroup"),
            Transform::default(),
            Visibility::Hidden,
            layer.clone(),
        ))
        .id();
    commands.entity(root).add_child(rotate_group);

    let mut rotate_parts = Vec::with_capacity(4);
    // Bevy Torus lies in XZ plane (normal = Y)
    rotate_parts.push(spawn_gizmo_part(
        commands,
        rotate_group,
        ring_mesh.clone(),
        std_mats,
        Transform::from_rotation(Quat::from_rotation_z(-FRAC_PI_2)),
        GizmoAxis::X,
        col_x,
        false,
        layer.clone(),
    ));
    rotate_parts.push(spawn_gizmo_part(
        commands,
        rotate_group,
        ring_mesh.clone(),
        std_mats,
        Transform::IDENTITY,
        GizmoAxis::Y,
        col_y,
        false,
        layer.clone(),
    ));
    rotate_parts.push(spawn_gizmo_part(
        commands,
        rotate_group,
        ring_mesh,
        std_mats,
        Transform::from_rotation(Quat::from_rotation_x(FRAC_PI_2)),
        GizmoAxis::Z,
        col_z,
        false,
        layer.clone(),
    ));
    let ring_e = spawn_gizmo_part(
        commands,
        rotate_group,
        outer_ring_mesh,
        std_mats,
        Transform::IDENTITY,
        GizmoAxis::E,
        col_e,
        true,
        layer.clone(),
    );
    let rotate_ring_e = Some(ring_e.entity);
    rotate_parts.push(ring_e);

    // ---- 3. Scale Group ----
    let scale_group = commands
        .spawn((
            Name::new("GizmoScaleGroup"),
            Transform::default(),
            Visibility::Hidden,
            layer.clone(),
        ))
        .id();
    commands.entity(root).add_child(scale_group);

    let mut scale_parts = Vec::with_capacity(10);
    for (axis, col, rot, dir) in axis_defs {
        scale_parts.push(spawn_gizmo_part(
            commands,
            scale_group,
            shaft_mesh.clone(),
            std_mats,
            Transform::from_translation(dir * 0.41).with_rotation(rot),
            axis,
            col,
            false,
            layer.clone(),
        ));
        scale_parts.push(spawn_gizmo_part(
            commands,
            scale_group,
            tip_cube_mesh.clone(),
            std_mats,
            Transform::from_translation(dir * 0.89),
            axis,
            col,
            false,
            layer.clone(),
        ));
    }
    scale_parts.push(spawn_gizmo_part(
        commands,
        scale_group,
        plane_mesh.clone(),
        std_mats,
        Transform::from_xyz(0.26, 0.26, 0.0),
        GizmoAxis::XY,
        col_xy,
        true,
        layer.clone(),
    ));
    scale_parts.push(spawn_gizmo_part(
        commands,
        scale_group,
        plane_mesh.clone(),
        std_mats,
        Transform::from_xyz(0.0, 0.26, 0.26).with_rotation(Quat::from_rotation_y(FRAC_PI_2)),
        GizmoAxis::YZ,
        col_yz,
        true,
        layer.clone(),
    ));
    scale_parts.push(spawn_gizmo_part(
        commands,
        scale_group,
        plane_mesh,
        std_mats,
        Transform::from_xyz(0.26, 0.0, 0.26).with_rotation(Quat::from_rotation_x(-FRAC_PI_2)),
        GizmoAxis::XZ,
        col_xz,
        true,
        layer.clone(),
    ));
    scale_parts.push(spawn_gizmo_part(
        commands,
        scale_group,
        center_cube_mesh,
        std_mats,
        Transform::IDENTITY,
        GizmoAxis::XYZ,
        col_xyz,
        true,
        layer,
    ));

    visuals.root = Some(root);
    visuals.translate_group = Some(translate_group);
    visuals.rotate_group = Some(rotate_group);
    visuals.scale_group = Some(scale_group);
    visuals.rotate_ring_e = rotate_ring_e;
    visuals.translate_parts = translate_parts;
    visuals.rotate_parts = rotate_parts;
    visuals.scale_parts = scale_parts;
}

fn update_parts_style_and_cull(
    parts: &[GizmoPart],
    eye_local: Vec3,
    cull_grazing: bool,
    hovered: Option<GizmoAxis>,
    active: Option<GizmoAxis>,
    commands: &mut Commands,
    std_mats: &mut Assets<StandardMaterial>,
) {
    let highlight = active.or(hovered);
    for part in parts {
        let mut visible = true;
        if cull_grazing {
            match part.axis {
                GizmoAxis::X => visible = eye_local.x.abs() <= 0.99,
                GizmoAxis::Y => visible = eye_local.y.abs() <= 0.99,
                GizmoAxis::Z => visible = eye_local.z.abs() <= 0.99,
                GizmoAxis::XY => visible = eye_local.z.abs() >= 0.15,
                GizmoAxis::YZ => visible = eye_local.x.abs() >= 0.15,
                GizmoAxis::XZ => visible = eye_local.y.abs() >= 0.15,
                GizmoAxis::XYZ | GizmoAxis::E => {}
            }
        }
        commands.entity(part.entity).insert(if visible {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        });

        if let Some(mat) = std_mats.get_mut(&part.material) {
            let is_highlighted = highlight == Some(part.axis);
            let is_dimmed = active.is_some() && active != Some(part.axis);
            if is_highlighted {
                mat.base_color = if part.is_plane {
                    Color::srgba(1.0, 1.0, 0.0, 0.68)
                } else {
                    Color::srgb(1.0, 1.0, 0.0)
                };
            } else if is_dimmed {
                let srgba = part.base_color.to_srgba();
                mat.base_color = Color::srgba(
                    srgba.red * 0.35,
                    srgba.green * 0.35,
                    srgba.blue * 0.35,
                    (srgba.alpha * 0.28).max(0.12),
                );
            } else {
                mat.base_color = part.base_color;
            }
        }
    }
}

fn sync_gizmo_visuals(
    mut commands: Commands,
    mut state: ResMut<GizmoState>,
    mut visuals: ResMut<GizmoVisualEntities>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut std_mats: ResMut<Assets<StandardMaterial>>,
) {
    ensure_gizmo_visuals(
        &mut visuals,
        state.overlay_layer,
        &mut commands,
        &mut meshes,
        &mut std_mats,
    );

    let snap = state.build_hit_snapshot();
    state.hit_snapshot = snap.clone();

    let Some(root) = visuals.root else {
        return;
    };

    if !snap.visible || state.mode == GizmoModeDoc::Select {
        commands.entity(root).insert(Visibility::Hidden);
        return;
    }

    commands.entity(root).insert((
        Transform {
            translation: snap.origin,
            rotation: snap.basis,
            scale: Vec3::splat(snap.scale),
        },
        Visibility::Visible,
    ));

    if let Some(tg) = visuals.translate_group {
        commands.entity(tg).insert(if state.mode == GizmoModeDoc::Translate {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        });
    }
    if let Some(rg) = visuals.rotate_group {
        commands.entity(rg).insert(if state.mode == GizmoModeDoc::Rotate {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        });
    }
    if let Some(sg) = visuals.scale_group {
        commands.entity(sg).insert(if state.mode == GizmoModeDoc::Scale {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        });
    }

    // Orient camera-facing outer rotation ring `E` perpendicular to view forward
    if state.mode == GizmoModeDoc::Rotate {
        if let Some(re) = visuals.rotate_ring_e {
            let local_e_rot =
                snap.basis.inverse() * snap.cam_rot * Quat::from_rotation_x(FRAC_PI_2);
            commands
                .entity(re)
                .insert(Transform::from_rotation(local_e_rot));
        }
    }

    let eye_local = (snap.basis.inverse() * (snap.cam_pos - snap.origin)).normalize_or_zero();
    match state.mode {
        GizmoModeDoc::Translate => {
            update_parts_style_and_cull(
                &visuals.translate_parts,
                eye_local,
                true,
                state.hovered_axis,
                state.active_axis,
                &mut commands,
                &mut std_mats,
            );
        }
        GizmoModeDoc::Rotate => {
            update_parts_style_and_cull(
                &visuals.rotate_parts,
                eye_local,
                false,
                state.hovered_axis,
                state.active_axis,
                &mut commands,
                &mut std_mats,
            );
        }
        GizmoModeDoc::Scale => {
            update_parts_style_and_cull(
                &visuals.scale_parts,
                eye_local,
                true,
                state.hovered_axis,
                state.active_axis,
                &mut commands,
                &mut std_mats,
            );
        }
        GizmoModeDoc::Select => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scene_spawner::doc_from_transform;

    fn make_test_snapshot(mode: GizmoModeDoc) -> (GizmoHitSnapshot, Mat4) {
        let cam_pos = Vec3::new(0.0, 2.0, 6.0);
        let cam_tr = Transform::from_translation(cam_pos).looking_at(Vec3::ZERO, Vec3::Y);
        let proj = Mat4::perspective_infinite_reverse_rh(48.0_f32.to_radians(), 16.0 / 9.0, 0.1);
        let view = cam_tr.compute_matrix().inverse();
        let vp = proj * view;
        let snap = GizmoHitSnapshot {
            visible: true,
            mode,
            origin: Vec3::ZERO,
            basis: Quat::IDENTITY,
            scale: 1.0,
            cam_pos,
            cam_rot: cam_tr.rotation,
            inv_view_proj: vp.inverse(),
        };
        (snap, vp)
    }

    fn world_to_ndc(vp: Mat4, p: Vec3) -> (f32, f32) {
        let clip = vp * Vec4::new(p.x, p.y, p.z, 1.0);
        (clip.x / clip.w, clip.y / clip.w)
    }

    #[test]
    fn hit_test_gizmo_picks_translate_axes_planes_center_and_misses_empty() {
        let (snap, vp) = make_test_snapshot(GizmoModeDoc::Translate);

        let (nx, ny) = world_to_ndc(vp, Vec3::new(0.75, 0.0, 0.0));
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::X));

        let (nx, ny) = world_to_ndc(vp, Vec3::new(0.0, 0.75, 0.0));
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::Y));

        let (nx, ny) = world_to_ndc(vp, Vec3::new(0.0, 0.0, 0.75));
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::Z));

        let (nx, ny) = world_to_ndc(vp, Vec3::new(0.26, 0.26, 0.0));
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::XY));

        let (nx, ny) = world_to_ndc(vp, Vec3::ZERO);
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::XYZ));

        // Far corner should miss
        assert_eq!(hit_test_gizmo(&snap, 0.95, 0.95), None);

        // Select mode must never hit
        let mut sel_snap = snap.clone();
        sel_snap.mode = GizmoModeDoc::Select;
        assert_eq!(hit_test_gizmo(&sel_snap, 0.0, 0.0), None);
    }

    #[test]
    fn hit_test_gizmo_picks_rotate_rings() {
        let (snap, vp) = make_test_snapshot(GizmoModeDoc::Rotate);
        // Point on Y ring (XZ plane, r=0.92) at +X/+Z diagonal
        let (nx, ny) = world_to_ndc(vp, Vec3::new(0.65, 0.0, 0.65));
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::Y));

        // Point on Z ring (XY plane, r=0.92) at top-left
        let (nx, ny) = world_to_ndc(vp, Vec3::new(-0.65, 0.65, 0.0));
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::Z));
    }

    #[test]
    fn drag_translate_x_with_and_without_snapping() {
        let (snap, vp) = make_test_snapshot(GizmoModeDoc::Translate);
        let start_tr = Transform::IDENTITY;
        let (sx, sy) = world_to_ndc(vp, Vec3::new(0.6, 0.0, 0.0));
        let mut drag = begin_gizmo_drag_session(
            "e1".to_string(),
            Entity::PLACEHOLDER,
            &snap,
            GizmoAxis::X,
            Vec3::ZERO,
            Quat::IDENTITY,
            start_tr,
            doc_from_transform(&start_tr),
            Mat4::IDENTITY,
            Quat::IDENTITY,
            sx,
            sy,
        );

        let (ex, ey) = world_to_ndc(vp, Vec3::new(1.93, 0.0, 0.0));
        let (free_tr, _, _) = evaluate_gizmo_drag(&mut drag, ex, ey, false);
        assert!(
            (free_tr.translation.x - 1.33).abs() < 0.05,
            "Expected free translate ~1.33m, got {}",
            free_tr.translation.x
        );
        assert!(free_tr.translation.y.abs() < 1e-4);
        assert!(free_tr.translation.z.abs() < 1e-4);

        let (snapped_tr, _, _) = evaluate_gizmo_drag(&mut drag, ex, ey, true);
        assert!(
            (snapped_tr.translation.x - 1.25).abs() < 1e-4,
            "Expected snapped translate 1.25m, got {}",
            snapped_tr.translation.x
        );
    }

    #[test]
    fn drag_rotate_y_and_scale_x_respect_snapping() {
        let (snap, vp) = make_test_snapshot(GizmoModeDoc::Rotate);
        let start_tr = Transform::IDENTITY;
        let (sx, sy) = world_to_ndc(vp, Vec3::new(0.92, 0.0, 0.0));
        let mut drag = begin_gizmo_drag_session(
            "e1".to_string(),
            Entity::PLACEHOLDER,
            &snap,
            GizmoAxis::Y,
            Vec3::ZERO,
            Quat::IDENTITY,
            start_tr,
            doc_from_transform(&start_tr),
            Mat4::IDENTITY,
            Quat::IDENTITY,
            sx,
            sy,
        );

        // Rotate ~32 degrees around Y (from +X toward -Z -> positive Y rotation)
        let ang = 32.0_f32.to_radians();
        let (ex, ey) = world_to_ndc(vp, Vec3::new(0.92 * ang.cos(), 0.0, -0.92 * ang.sin()));
        let (snapped_tr, _, _) = evaluate_gizmo_drag(&mut drag, ex, ey, true);
        let (_, ry, _) = snapped_tr.rotation.to_euler(EulerRot::XYZ);
        assert!(
            (ry.to_degrees() - 30.0).abs() < 1.0,
            "Expected 15deg snap to 30deg, got {}",
            ry.to_degrees()
        );

        // Scale X
        let (s_snap, s_vp) = make_test_snapshot(GizmoModeDoc::Scale);
        let (sx, sy) = world_to_ndc(s_vp, Vec3::new(0.8, 0.0, 0.0));
        let mut s_drag = begin_gizmo_drag_session(
            "e1".to_string(),
            Entity::PLACEHOLDER,
            &s_snap,
            GizmoAxis::X,
            Vec3::ZERO,
            Quat::IDENTITY,
            start_tr,
            doc_from_transform(&start_tr),
            Mat4::IDENTITY,
            Quat::IDENTITY,
            sx,
            sy,
        );
        let (ex, ey) = world_to_ndc(s_vp, Vec3::new(1.6, 0.0, 0.0));
        let (scaled_tr, _, _) = evaluate_gizmo_drag(&mut s_drag, ex, ey, true);
        assert!(
            (scaled_tr.scale.x - 2.0).abs() < 0.15,
            "Expected ~2.0 X scale, got {}",
            scaled_tr.scale.x
        );
        assert!((scaled_tr.scale.y - 1.0).abs() < 1e-4);
    }
}
