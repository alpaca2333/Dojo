//! Always-on-top solid 3D Transform Gizmo (Translate / Rotate / Scale) on `LAYER_EDIT_OVERLAY`
//! with constant screen-space scaling, grazing-angle culling, analytical hit-testing,
//! and interactive drag projection + snapping.

use bevy::{
    asset::RenderAssetUsages,
    camera::visibility::RenderLayers,
    light::{NotShadowCaster, NotShadowReceiver},
    mesh::PrimitiveTopology,
    prelude::*,
    render::render_resource::AsBindGroup,
    shader::ShaderRef,
    transform::TransformSystems,
};
use dojo_schema::{EntityTransformDoc, GizmoModeDoc, GizmoSpaceDoc};
use std::f32::consts::{FRAC_PI_2, TAU};

pub const DEFAULT_GIZMO_OVERLAY_LAYER: usize = 3;
pub const GIZMO_SNAP_TRANSLATE: f32 = 0.25;
pub const GIZMO_SNAP_ROTATE_DEG: f32 = 15.0;
pub const GIZMO_SNAP_SCALE: f32 = 0.1;

// Local dimensions of the original TransformControls silhouette. Hit tests use the same
// landmarks, with a little extra tolerance for picking thin handles.
const STEM_LENGTH: f32 = 0.5;
const STEM_RADIUS: f32 = 0.0075;
const MOVE_TIP_LENGTH: f32 = 0.10;
const MOVE_TIP_RADIUS: f32 = 0.04;
const SCALE_TIP_SIZE: f32 = 0.08;
const PLANE_CENTER: f32 = 0.15;
const PLANE_SIZE: f32 = 0.15;
const ROTATE_RADIUS: f32 = 0.5;
const VIEW_ROTATE_RADIUS: f32 = 0.75;

const AXES: [(Vec3, GizmoAxis); 3] = [
    (Vec3::X, GizmoAxis::X),
    (Vec3::Y, GizmoAxis::Y),
    (Vec3::Z, GizmoAxis::Z),
];
const PLANES: [(Vec3, Vec3, GizmoAxis); 3] = [
    (Vec3::X, Vec3::Y, GizmoAxis::XY),
    (Vec3::Y, Vec3::Z, GizmoAxis::YZ),
    (Vec3::X, Vec3::Z, GizmoAxis::XZ),
];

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
        let factor = (1.9 * (self.cam_fov_rad * 0.5).tan()).min(7.0) / 4.0;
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

fn intersect_ray_plane(
    ray_o: Vec3,
    ray_d: Vec3,
    plane_p: Vec3,
    plane_n: Vec3,
) -> Option<(f32, Vec3)> {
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

fn arc_front(normal: Vec3, eye: Vec3) -> Vec3 {
    let front = eye - normal * eye.dot(normal);
    front
        .try_normalize()
        .unwrap_or_else(|| normal.any_orthonormal_vector())
}

/// Hit the displayed arc, not the invisible back half of an axis ring.
fn ray_circle_hit(
    ray_o: Vec3,
    ray_d: Vec3,
    normal: Vec3,
    radius: f32,
    tube_r: f32,
    front: Option<Vec3>,
) -> Option<f32> {
    if ray_d.dot(normal).abs() >= 0.08 {
        let (t, p) = intersect_ray_plane(ray_o, ray_d, Vec3::ZERO, normal)?;
        return ((p.length() - radius).abs() <= tube_r
            && front.is_none_or(|u| p.dot(u) >= -STEM_RADIUS))
        .then_some(t);
    }
    // Edge-on rings are almost a line. Sample only the arc that is actually drawn.
    let u = front.unwrap_or_else(|| normal.any_orthonormal_vector());
    let v = normal.cross(u);
    let (start, span) = if front.is_some() {
        (-FRAC_PI_2, 2.0 * FRAC_PI_2)
    } else {
        (0.0, TAU)
    };
    let point = |angle: f32| (u * angle.cos() + v * angle.sin()) * radius;
    let mut prev = point(start);
    let mut best: Option<f32> = None;
    for i in 1..=24 {
        let next = point(start + span * i as f32 / 24.0);
        let (t, dist) = ray_segment_distance(ray_o, ray_d, prev, next);
        if dist <= tube_r * 0.9 {
            best = Some(best.map_or(t, |b| b.min(t)));
        }
        prev = next;
    }
    best
}

fn linear_handle_visible(axis: GizmoAxis, eye: Vec3) -> bool {
    match axis {
        GizmoAxis::X => eye.x.abs() <= 0.99,
        GizmoAxis::Y => eye.y.abs() <= 0.99,
        GizmoAxis::Z => eye.z.abs() <= 0.99,
        GizmoAxis::XY => eye.z.abs() >= 0.20,
        GizmoAxis::YZ => eye.x.abs() >= 0.20,
        GizmoAxis::XZ => eye.y.abs() >= 0.20,
        _ => true,
    }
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
            if ray_sphere_hit(local_o, local_d, 0.09).is_some() {
                return Some(GizmoAxis::XYZ);
            }

            let mut best: Option<(f32, GizmoAxis)> = None;
            let mut consider = |t: f32, axis: GizmoAxis| {
                if best.map_or(true, |(bt, _)| t < bt) {
                    best = Some((t, axis));
                }
            };

            let tip_length = if snap.mode == GizmoModeDoc::Translate {
                MOVE_TIP_LENGTH
            } else {
                SCALE_TIP_SIZE
            };
            for (dir, axis) in AXES {
                if !linear_handle_visible(axis, eye_local) {
                    continue;
                }
                let (t, dist) =
                    ray_segment_distance(local_o, local_d, dir * 0.08, dir * STEM_LENGTH);
                if dist <= 0.038 {
                    consider(t, axis);
                }
                // Only the negative tip is drawn, so the empty space between it and the
                // pivot doesn't capture clicks on other objects.
                for sign in [1.0, -1.0] {
                    let dir = dir * sign;
                    let (t, dist) = ray_segment_distance(
                        local_o,
                        local_d,
                        dir * STEM_LENGTH,
                        dir * (STEM_LENGTH + tip_length),
                    );
                    if dist <= 0.052 {
                        consider(t, axis);
                    }
                }
            }

            let half = PLANE_SIZE * 0.5 + 0.018;
            for (u, v, axis) in PLANES {
                if !linear_handle_visible(axis, eye_local) {
                    continue;
                }
                if let Some((t, p)) = intersect_ray_plane(local_o, local_d, Vec3::ZERO, u.cross(v))
                {
                    if (p.dot(u) - PLANE_CENTER).abs() <= half
                        && (p.dot(v) - PLANE_CENTER).abs() <= half
                    {
                        consider(t, axis);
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

            for (normal, axis) in AXES {
                let front = arc_front(normal, eye_local);
                if let Some(t) =
                    ray_circle_hit(local_o, local_d, normal, ROTATE_RADIUS, 0.058, Some(front))
                {
                    consider(t, axis);
                }
            }

            if eye_local.length_squared() > 0.1 {
                if let Some(t) =
                    ray_circle_hit(local_o, local_d, eye_local, VIEW_ROTATE_RADIUS, 0.052, None)
                {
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
            // Match the billboard ring's pivot-facing plane, including off-center pivots.
            _ => (start_world_pos - snap.cam_pos)
                .try_normalize()
                .unwrap_or(cam_fwd),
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
            world_rot =
                (Quat::from_axis_angle(rot_axis, eff_angle) * drag.start_world_rot).normalize();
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
                        let side = if (drag.start_hit_point - drag.start_world_pos).dot(a) < 0.0 {
                            -1.0
                        } else {
                            1.0
                        };
                        let d = (hit - drag.start_hit_point).dot(a) * side;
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

// Handles are flat editor colors, not scene surfaces. StandardMaterial's unlit flag
// still compiles the PBR fragment shader on first visibility (synchronously on WASM).
#[derive(Asset, TypePath, AsBindGroup, Debug, Clone)]
struct GizmoMaterial {
    #[uniform(0)]
    base_color: LinearRgba,
    alpha_mode: AlphaMode,
}

impl Material for GizmoMaterial {
    fn fragment_shader() -> ShaderRef {
        "embedded://dojo_render/shaders/gizmo.wesl".into()
    }

    fn alpha_mode(&self) -> AlphaMode {
        self.alpha_mode
    }

    fn enable_prepass() -> bool {
        false
    }

    fn enable_shadows() -> bool {
        false
    }
}

struct GizmoPart {
    entity: Entity,
    material: Handle<GizmoMaterial>,
    axis: GizmoAxis,
    base_color: Color,
}

#[derive(Resource, Default)]
struct GizmoVisualEntities {
    root: Option<Entity>,
    translate_group: Option<Entity>,
    rotate_group: Option<Entity>,
    scale_group: Option<Entity>,
    rotate_guide: Option<Entity>,
    translate_parts: Vec<GizmoPart>,
    rotate_parts: Vec<GizmoPart>,
    scale_parts: Vec<GizmoPart>,
}

pub struct DojoGizmoPlugin;

impl Plugin for DojoGizmoPlugin {
    fn build(&self, app: &mut App) {
        crate::register_embedded_shader(
            app,
            "shaders/gizmo.wesl",
            include_bytes!("shaders/gizmo.wesl"),
        );
        app.add_plugins(MaterialPlugin::<GizmoMaterial>::default());
        app.init_resource::<GizmoState>()
            .init_resource::<GizmoVisualEntities>()
            .add_systems(
                PostUpdate,
                sync_gizmo_visuals.before(TransformSystems::Propagate),
            );
    }
}

fn make_gizmo_mat(
    std_mats: &mut Assets<GizmoMaterial>,
    color: Color,
    translucent: bool,
) -> Handle<GizmoMaterial> {
    std_mats.add(GizmoMaterial {
        base_color: color.to_linear(),
        alpha_mode: if translucent {
            AlphaMode::Blend
        } else {
            AlphaMode::Opaque
        },
    })
}

fn spawn_gizmo_part(
    commands: &mut Commands,
    parent: Entity,
    mesh: Handle<Mesh>,
    std_mats: &mut Assets<GizmoMaterial>,
    transform: Transform,
    axis: GizmoAxis,
    base_color: Color,
    translucent: bool,
    layer: RenderLayers,
) -> GizmoPart {
    let mat = make_gizmo_mat(std_mats, base_color, translucent);
    let ent = commands
        .spawn((
            Mesh3d(mesh),
            MeshMaterial3d(mat.clone()),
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
    }
}

fn octahedron_mesh(radius: f32) -> Mesh {
    let mut vertices = Vec::with_capacity(24);
    for x in [-1.0, 1.0] {
        for y in [-1.0, 1.0] {
            for z in [-1.0, 1.0] {
                let mut face = [
                    Vec3::X * (radius * x),
                    Vec3::Y * (radius * y),
                    Vec3::Z * (radius * z),
                ];
                if x * y * z < 0.0 {
                    face.swap(1, 2);
                }
                vertices.extend(face.map(|p| p.to_array()));
            }
        }
    }
    Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD,
    )
    .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, vertices)
    .with_computed_flat_normals()
}

fn ensure_gizmo_visuals(
    visuals: &mut GizmoVisualEntities,
    overlay_layer: usize,
    commands: &mut Commands,
    meshes: &mut Assets<Mesh>,
    std_mats: &mut Assets<GizmoMaterial>,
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

    let col_x = Color::srgb_u8(255, 34, 33);
    let col_y = Color::srgb_u8(159, 237, 100);
    let col_z = Color::srgb_u8(25, 24, 246);
    let col_xy = col_z.with_alpha(0.5);
    let col_yz = col_x.with_alpha(0.5);
    let col_xz = col_y.with_alpha(0.5);
    let col_xyz = Color::WHITE.with_alpha(0.28);
    let col_e = Color::srgba(1.0, 1.0, 0.0, 0.28);

    let shaft_mesh = meshes.add(Cylinder::new(STEM_RADIUS, STEM_LENGTH).mesh().resolution(3));
    let cone_mesh = meshes.add(
        Cone::new(MOVE_TIP_RADIUS, MOVE_TIP_LENGTH)
            .mesh()
            .resolution(12),
    );
    let tip_cube_mesh = meshes.add(Cuboid::from_length(SCALE_TIP_SIZE));
    let center_diamond_mesh = meshes.add(octahedron_mesh(0.10));
    let center_cube_mesh = meshes.add(Cuboid::from_length(0.10));
    let plane_mesh = meshes.add(Cuboid::new(PLANE_SIZE, PLANE_SIZE, 0.01));
    let ring = |radius| {
        Torus::new(radius - STEM_RADIUS, radius + STEM_RADIUS)
            .mesh()
            .major_resolution(64)
            .minor_resolution(4)
    };
    let ring_mesh = meshes.add(ring(ROTATE_RADIUS).angle_range(-FRAC_PI_2..=FRAC_PI_2));
    let guide_mesh = meshes.add(ring(ROTATE_RADIUS));
    let outer_ring_mesh = meshes.add(ring(VIEW_ROTATE_RADIUS));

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

    let mut translate_parts = Vec::with_capacity(13);
    let axis_defs = AXES.into_iter().zip([col_x, col_y, col_z]);
    // Classic silhouette: a thin shaft on +axis, a solid tip in both directions.
    for ((dir, axis), col) in axis_defs.clone() {
        let rot = Quat::from_rotation_arc(Vec3::Y, dir);
        translate_parts.push(spawn_gizmo_part(
            commands,
            translate_group,
            shaft_mesh.clone(),
            std_mats,
            Transform::from_translation(dir * (STEM_LENGTH * 0.5)).with_rotation(rot),
            axis,
            col,
            false,
            layer.clone(),
        ));
        for sign in [1.0, -1.0] {
            let tip_dir = dir * sign;
            translate_parts.push(spawn_gizmo_part(
                commands,
                translate_group,
                cone_mesh.clone(),
                std_mats,
                Transform::from_translation(tip_dir * (STEM_LENGTH + MOVE_TIP_LENGTH * 0.5))
                    .with_rotation(Quat::from_rotation_arc(Vec3::Y, tip_dir)),
                axis,
                col,
                false,
                layer.clone(),
            ));
        }
    }
    // Plane color denotes the missing (normal) axis.
    let plane_defs = PLANES
        .map(|(u, v, axis)| {
            (
                axis,
                Transform::from_translation((u + v) * PLANE_CENTER)
                    .with_rotation(Quat::from_mat3(&Mat3::from_cols(u, v, u.cross(v)))),
            )
        })
        .into_iter()
        .zip([col_xy, col_yz, col_xz]);
    for ((axis, transform), col) in plane_defs.clone() {
        translate_parts.push(spawn_gizmo_part(
            commands,
            translate_group,
            plane_mesh.clone(),
            std_mats,
            transform,
            axis,
            col,
            true,
            layer.clone(),
        ));
    }
    // Center XYZ handle
    translate_parts.push(spawn_gizmo_part(
        commands,
        translate_group,
        center_diamond_mesh,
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
    rotate_parts.push(ring_e);
    let rotate_guide = spawn_gizmo_part(
        commands,
        rotate_group,
        guide_mesh,
        std_mats,
        Transform::IDENTITY,
        GizmoAxis::E,
        Color::srgb_u8(120, 120, 120),
        false,
        layer.clone(),
    )
    .entity;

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

    let mut scale_parts = Vec::with_capacity(13);
    for ((dir, axis), col) in axis_defs {
        let rot = Quat::from_rotation_arc(Vec3::Y, dir);
        scale_parts.push(spawn_gizmo_part(
            commands,
            scale_group,
            shaft_mesh.clone(),
            std_mats,
            Transform::from_translation(dir * (STEM_LENGTH * 0.5)).with_rotation(rot),
            axis,
            col,
            false,
            layer.clone(),
        ));
        for sign in [1.0, -1.0] {
            scale_parts.push(spawn_gizmo_part(
                commands,
                scale_group,
                tip_cube_mesh.clone(),
                std_mats,
                Transform::from_translation(dir * (sign * (STEM_LENGTH + SCALE_TIP_SIZE * 0.5))),
                axis,
                col,
                false,
                layer.clone(),
            ));
        }
    }
    for ((axis, transform), col) in plane_defs {
        scale_parts.push(spawn_gizmo_part(
            commands,
            scale_group,
            plane_mesh.clone(),
            std_mats,
            transform,
            axis,
            col,
            true,
            layer.clone(),
        ));
    }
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
    visuals.rotate_guide = Some(rotate_guide);
    visuals.translate_parts = translate_parts;
    visuals.rotate_parts = rotate_parts;
    visuals.scale_parts = scale_parts;
}

fn set_gizmo_vis_diff(
    entity: Entity,
    target: Visibility,
    xforms: &mut Query<(&mut Transform, &mut Visibility)>,
    commands: &mut Commands,
) {
    if let Ok((_, mut vis)) = xforms.get_mut(entity) {
        if *vis != target {
            *vis = target;
        }
    } else {
        commands.entity(entity).insert(target);
    }
}

fn set_gizmo_xform_diff(
    entity: Entity,
    target: Transform,
    xforms: &mut Query<(&mut Transform, &mut Visibility)>,
    commands: &mut Commands,
) {
    if let Ok((mut tr, _)) = xforms.get_mut(entity) {
        if *tr != target {
            *tr = target;
        }
    } else {
        commands.entity(entity).insert(target);
    }
}

fn update_parts_style_and_cull(
    parts: &[GizmoPart],
    eye_local: Vec3,
    cull_grazing: bool,
    hovered: Option<GizmoAxis>,
    active: Option<GizmoAxis>,
    xforms: &mut Query<(&mut Transform, &mut Visibility)>,
    commands: &mut Commands,
    std_mats: &mut Assets<GizmoMaterial>,
) {
    use GizmoAxis::*;
    let highlight = active.or(hovered);
    for part in parts {
        let visible = !cull_grazing || linear_handle_visible(part.axis, eye_local);
        set_gizmo_vis_diff(
            part.entity,
            if visible {
                Visibility::Inherited
            } else {
                Visibility::Hidden
            },
            xforms,
            commands,
        );

        let lit = highlight == Some(part.axis)
            || matches!(
                (part.axis, highlight),
                (X, Some(XY | XZ | XYZ)) | (Y, Some(XY | YZ | XYZ)) | (Z, Some(XZ | YZ | XYZ))
            );
        let color = if lit {
            Color::srgb(1.0, 1.0, 0.0)
        } else {
            part.base_color
        }
        .to_linear();
        // `Assets::get_mut` emits a material-modified event even if the color isn't changed.
        if std_mats
            .get(&part.material)
            .is_some_and(|mat| mat.base_color != color)
        {
            if let Some(mut mat) = std_mats.get_mut(&part.material) {
                mat.base_color = color;
            }
        }
    }
}

fn sync_gizmo_visuals(
    mut commands: Commands,
    mut state: ResMut<GizmoState>,
    mut visuals: ResMut<GizmoVisualEntities>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut std_mats: ResMut<Assets<GizmoMaterial>>,
    mut xforms: Query<(&mut Transform, &mut Visibility)>,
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
        set_gizmo_vis_diff(root, Visibility::Hidden, &mut xforms, &mut commands);
        return;
    }

    let root_tr = Transform {
        translation: snap.origin,
        rotation: snap.basis,
        scale: Vec3::splat(snap.scale),
    };
    set_gizmo_xform_diff(root, root_tr, &mut xforms, &mut commands);
    set_gizmo_vis_diff(root, Visibility::Visible, &mut xforms, &mut commands);

    if let Some(tg) = visuals.translate_group {
        set_gizmo_vis_diff(
            tg,
            if state.mode == GizmoModeDoc::Translate {
                Visibility::Inherited
            } else {
                Visibility::Hidden
            },
            &mut xforms,
            &mut commands,
        );
    }
    if let Some(rg) = visuals.rotate_group {
        set_gizmo_vis_diff(
            rg,
            if state.mode == GizmoModeDoc::Rotate {
                Visibility::Inherited
            } else {
                Visibility::Hidden
            },
            &mut xforms,
            &mut commands,
        );
    }
    if let Some(sg) = visuals.scale_group {
        set_gizmo_vis_diff(
            sg,
            if state.mode == GizmoModeDoc::Scale {
                Visibility::Inherited
            } else {
                Visibility::Hidden
            },
            &mut xforms,
            &mut commands,
        );
    }

    let eye_local = (snap.basis.inverse() * (snap.cam_pos - snap.origin)).normalize_or_zero();
    if state.mode == GizmoModeDoc::Rotate {
        let view_normal = eye_local.try_normalize().unwrap_or(Vec3::Z);
        let facing_rotation = Quat::from_rotation_arc(Vec3::Y, view_normal);
        for part in &visuals.rotate_parts {
            let rotation =
                if let Some(&(normal, _)) = AXES.iter().find(|(_, axis)| *axis == part.axis) {
                    let front = arc_front(normal, eye_local);
                    // Bevy torus: +Y normal, with the middle of the half-torus along +X.
                    Quat::from_mat3(&Mat3::from_cols(front, normal, front.cross(normal)))
                } else {
                    facing_rotation
                };
            set_gizmo_xform_diff(
                part.entity,
                Transform::from_rotation(rotation),
                &mut xforms,
                &mut commands,
            );
        }
        if let Some(guide) = visuals.rotate_guide {
            // Keep the neutral guide behind a coincident axis arc when viewed head-on.
            set_gizmo_xform_diff(
                guide,
                Transform::from_translation(-view_normal * (2.0 * STEM_RADIUS))
                    .with_rotation(facing_rotation),
                &mut xforms,
                &mut commands,
            );
        }
    }
    match state.mode {
        GizmoModeDoc::Translate => {
            update_parts_style_and_cull(
                &visuals.translate_parts,
                eye_local,
                true,
                state.hovered_axis,
                state.active_axis,
                &mut xforms,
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
                &mut xforms,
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
                &mut xforms,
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

    #[test]
    fn gizmo_material_preserves_linear_colors_and_blending_without_scene_passes() {
        let mut materials = Assets::<GizmoMaterial>::default();
        for (color, translucent) in [
            (Color::srgb_u8(255, 34, 33), false),
            (Color::srgb_u8(159, 237, 100), false),
            (Color::srgb_u8(25, 24, 246).with_alpha(0.5), true),
            (Color::WHITE.with_alpha(0.28), true),
            (Color::srgb(1.0, 1.0, 0.0), false), // hovered / active axis
        ] {
            let handle = make_gizmo_mat(&mut materials, color, translucent);
            let material = materials.get(&handle).unwrap();
            assert_eq!(material.base_color, color.to_linear());
            assert_eq!(
                material.alpha_mode(),
                if translucent {
                    AlphaMode::Blend
                } else {
                    AlphaMode::Opaque
                }
            );
        }
        assert!(!GizmoMaterial::enable_prepass());
        assert!(!GizmoMaterial::enable_shadows());
    }

    fn make_test_snapshot(mode: GizmoModeDoc) -> (GizmoHitSnapshot, Mat4) {
        let cam_pos = Vec3::new(0.0, 2.0, 6.0);
        let cam_tr = Transform::from_translation(cam_pos).looking_at(Vec3::ZERO, Vec3::Y);
        let proj = Mat4::perspective_infinite_reverse_rh(48.0_f32.to_radians(), 16.0 / 9.0, 0.1);
        let view = cam_tr.to_matrix().inverse();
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

        let (nx, ny) = world_to_ndc(vp, Vec3::X * 0.55);
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::X));

        let (nx, ny) = world_to_ndc(vp, Vec3::Y * 0.55);
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::Y));

        let (nx, ny) = world_to_ndc(vp, Vec3::Z * 0.55);
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::Z));

        let (nx, ny) = world_to_ndc(vp, Vec3::new(PLANE_CENTER, PLANE_CENTER, 0.0));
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
        let diagonal = ROTATE_RADIUS * std::f32::consts::FRAC_1_SQRT_2;
        let (nx, ny) = world_to_ndc(vp, Vec3::new(diagonal, 0.0, diagonal));
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::Y));

        let (nx, ny) = world_to_ndc(vp, Vec3::new(-diagonal, diagonal, 0.0));
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::Z));

        let (nx, ny) = world_to_ndc(vp, Vec3::X * VIEW_ROTATE_RADIUS);
        assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::E));
    }

    #[test]
    fn negative_tip_is_pickable_but_the_undrawn_shaft_is_not() {
        for mode in [GizmoModeDoc::Translate, GizmoModeDoc::Scale] {
            let (snap, vp) = make_test_snapshot(mode);
            let (nx, ny) = world_to_ndc(vp, Vec3::NEG_X * 0.54);
            assert_eq!(hit_test_gizmo(&snap, nx, ny), Some(GizmoAxis::X));
            let (nx, ny) = world_to_ndc(vp, Vec3::NEG_X * 0.26);
            assert_eq!(hit_test_gizmo(&snap, nx, ny), None);
        }
    }

    #[test]
    fn only_the_camera_facing_half_of_a_rotation_ring_is_pickable() {
        let origin = Vec3::new(0.0, 3.0, 3.0);
        let front = arc_front(Vec3::Y, origin.normalize());
        for sign in [1.0, -1.0] {
            let ray = (Vec3::Z * ROTATE_RADIUS * sign - origin).normalize();
            assert_eq!(
                ray_circle_hit(origin, ray, Vec3::Y, ROTATE_RADIUS, 0.05, Some(front)).is_some(),
                sign > 0.0
            );
        }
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
        let (sx, sy) = world_to_ndc(vp, Vec3::X * ROTATE_RADIUS);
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
        let (ex, ey) = world_to_ndc(vp, Vec3::new(ang.cos(), 0.0, -ang.sin()) * ROTATE_RADIUS);
        let (snapped_tr, _, _) = evaluate_gizmo_drag(&mut drag, ex, ey, true);
        let (_, ry, _) = snapped_tr.rotation.to_euler(EulerRot::XYZ);
        assert!(
            (ry.to_degrees() - 30.0).abs() < 1.0,
            "Expected 15deg snap to 30deg, got {}",
            ry.to_degrees()
        );

        // Dragging either tip outward grows the selection by the same amount.
        let (s_snap, s_vp) = make_test_snapshot(GizmoModeDoc::Scale);
        for sign in [1.0, -1.0] {
            let start = Vec3::X * (sign * (STEM_LENGTH + SCALE_TIP_SIZE * 0.5));
            let (sx, sy) = world_to_ndc(s_vp, start);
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
            let (ex, ey) = world_to_ndc(s_vp, start * 2.0);
            let (scaled_tr, _, _) = evaluate_gizmo_drag(&mut s_drag, ex, ey, true);
            assert_eq!(scaled_tr.scale, Vec3::new(2.0, 1.0, 1.0));
        }
    }
}
