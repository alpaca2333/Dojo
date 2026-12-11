use bevy::{camera::visibility::RenderLayers, prelude::*};

pub const MAX_DEBUG_LINES: usize = 65_536;
pub const LAYER_PIE_OVERLAY: usize = 4;
pub const LAYER_PREVIEW_OVERLAY: usize = 5;

#[derive(Resource, Default)]
pub struct PieDebugDrawBuffer(pub DebugDrawBuffer);

#[derive(Resource, Default)]
pub struct PreviewDebugDrawBuffer(pub DebugDrawBuffer);

#[derive(Default, Reflect, GizmoConfigGroup)]
struct PieDebugGizmos;

#[derive(Default, Reflect, GizmoConfigGroup)]
struct PreviewDebugGizmos;

#[derive(Clone, Copy, Debug)]
pub struct DebugLine {
    pub start: Vec3,
    pub end: Vec3,
    pub color: Color,
}

/// Pre-allocated line draw buffer (up to 65,536 segments, cleared each frame without reallocating).
#[derive(Resource)]
pub struct DebugDrawBuffer {
    lines: Vec<DebugLine>,
}

impl Default for DebugDrawBuffer {
    fn default() -> Self {
        Self {
            lines: Vec::with_capacity(2048),
        }
    }
}

impl DebugDrawBuffer {
    pub fn clear(&mut self) {
        self.lines.clear();
    }

    pub fn line(&mut self, start: Vec3, end: Vec3, color: Color) {
        if self.lines.len() < MAX_DEBUG_LINES {
            self.lines.push(DebugLine { start, end, color });
        }
    }

    pub fn axes(&mut self, origin: Vec3, rot: Quat, len: f32) {
        self.line(
            origin,
            origin + rot * Vec3::X * len,
            Color::srgb(0.95, 0.25, 0.25),
        );
        self.line(
            origin,
            origin + rot * Vec3::Y * len,
            Color::srgb(0.25, 0.92, 0.35),
        );
        self.line(
            origin,
            origin + rot * Vec3::Z * len,
            Color::srgb(0.28, 0.56, 0.98),
        );
    }

    pub fn wire_box(&mut self, center: Vec3, rot: Quat, half_extents: Vec3, color: Color) {
        let signs = [
            Vec3::new(-1.0, -1.0, -1.0),
            Vec3::new(1.0, -1.0, -1.0),
            Vec3::new(1.0, 1.0, -1.0),
            Vec3::new(-1.0, 1.0, -1.0),
            Vec3::new(-1.0, -1.0, 1.0),
            Vec3::new(1.0, -1.0, 1.0),
            Vec3::new(1.0, 1.0, 1.0),
            Vec3::new(-1.0, 1.0, 1.0),
        ];
        let c: [Vec3; 8] = std::array::from_fn(|i| center + rot * (signs[i] * half_extents));
        let edges = [
            (0, 1),
            (1, 2),
            (2, 3),
            (3, 0),
            (4, 5),
            (5, 6),
            (6, 7),
            (7, 4),
            (0, 4),
            (1, 5),
            (2, 6),
            (3, 7),
        ];
        for (a, b) in edges {
            self.line(c[a], c[b], color);
        }
    }

    pub fn wire_capsule(&mut self, feet_pos: Vec3, radius: f32, half_height: f32, color: Color) {
        let bot = feet_pos + Vec3::Y * radius;
        let top = bot + Vec3::Y * (half_height * 2.0);
        let segs = 16;
        for i in 0..segs {
            let a0 = (i as f32 / segs as f32) * std::f32::consts::TAU;
            let a1 = ((i + 1) as f32 / segs as f32) * std::f32::consts::TAU;
            let p0 = Vec3::new(a0.cos() * radius, 0.0, a0.sin() * radius);
            let p1 = Vec3::new(a1.cos() * radius, 0.0, a1.sin() * radius);
            self.line(bot + p0, bot + p1, color);
            self.line(top + p0, top + p1, color);
            if i % 4 == 0 {
                self.line(bot + p0, top + p0, color);
            }
        }
        for axis in [Vec3::X, Vec3::Z] {
            for i in 0..8 {
                let arc_point = |i| {
                    let theta = i as f32 * std::f32::consts::PI / 8.0;
                    (axis * theta.cos(), Vec3::Y * theta.sin())
                };
                let (x0, y0) = arc_point(i);
                let (x1, y1) = arc_point(i + 1);
                self.line(top + (x0 + y0) * radius, top + (x1 + y1) * radius, color);
                self.line(bot + (x0 - y0) * radius, bot + (x1 - y1) * radius, color);
            }
        }
    }

    pub fn spark_cross(&mut self, center: Vec3, radius: f32, color: Color) {
        self.line(center - Vec3::X * radius, center + Vec3::X * radius, color);
        self.line(center - Vec3::Y * radius, center + Vec3::Y * radius, color);
        self.line(center - Vec3::Z * radius, center + Vec3::Z * radius, color);
    }

    pub fn ring_xz(&mut self, center: Vec3, radius: f32, segs: usize, color: Color) {
        let segs = segs.max(6);
        for i in 0..segs {
            let a0 = (i as f32 / segs as f32) * std::f32::consts::TAU;
            let a1 = ((i + 1) as f32 / segs as f32) * std::f32::consts::TAU;
            let p0 = center + Vec3::new(a0.cos() * radius, 0.0, a0.sin() * radius);
            let p1 = center + Vec3::new(a1.cos() * radius, 0.0, a1.sin() * radius);
            self.line(p0, p1, color);
        }
    }

    pub fn wire_sphere(&mut self, center: Vec3, radius: f32, segs: usize, color: Color) {
        let segs = segs.max(6);
        // Three great circles (XY / XZ / YZ) form a cheap readable debug sphere.
        for axis in 0..3 {
            for i in 0..segs {
                let a0 = (i as f32 / segs as f32) * std::f32::consts::TAU;
                let a1 = ((i + 1) as f32 / segs as f32) * std::f32::consts::TAU;
                let p0 = match axis {
                    0 => Vec3::new(a0.cos(), a0.sin(), 0.0),
                    1 => Vec3::new(a0.cos(), 0.0, a0.sin()),
                    _ => Vec3::new(0.0, a0.cos(), a0.sin()),
                };
                let p1 = match axis {
                    0 => Vec3::new(a1.cos(), a1.sin(), 0.0),
                    1 => Vec3::new(a1.cos(), 0.0, a1.sin()),
                    _ => Vec3::new(0.0, a1.cos(), a1.sin()),
                };
                self.line(center + p0 * radius, center + p1 * radius, color);
            }
        }
    }

    pub fn lines(&self) -> &[DebugLine] {
        &self.lines
    }
}

#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub struct DebugDrawFlush;

pub struct DebugDrawPlugin;

impl Plugin for DebugDrawPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<DebugDrawBuffer>()
            .init_resource::<PieDebugDrawBuffer>()
            .init_resource::<PreviewDebugDrawBuffer>()
            .init_gizmo_group::<PieDebugGizmos>()
            .init_gizmo_group::<PreviewDebugGizmos>()
            .add_systems(Startup, configure_debug_gizmo_layers)
            .add_systems(
                PostUpdate,
                (
                    flush_debug_draw_gizmos,
                    flush_pie_debug_gizmos,
                    flush_preview_debug_gizmos,
                ).in_set(DebugDrawFlush),
            );
    }
}

fn configure_debug_gizmo_layers(mut store: ResMut<GizmoConfigStore>) {
    let (config, _) = store.config_mut::<DefaultGizmoConfigGroup>();
    // Render DebugDraw lines on world layers (Edit=0, PIE=1, Preview=2) so EditOverlayCamera (3)
    // stays dedicated to editor handles and icons.
    config.render_layers = RenderLayers::from_layers(&[0, 1, 2]);

    let (config, _) = store.config_mut::<PieDebugGizmos>();
    config.render_layers = RenderLayers::layer(LAYER_PIE_OVERLAY);
    // Match the old non-depth-tested debug overlay: rays and markers remain visible inside meshes.
    config.depth_bias = -1.0;

    let (config, _) = store.config_mut::<PreviewDebugGizmos>();
    // Strictly isolated to the AssetPreviewWorld overlay camera (Layer 5). That camera has its own
    // depth buffer, so collider/skeleton wireframes are never occluded by the previewed mesh and
    // never leak into Edit or PIE.
    config.render_layers = RenderLayers::layer(LAYER_PREVIEW_OVERLAY);
}

fn flush_debug_draw_gizmos(mut buf: ResMut<DebugDrawBuffer>, mut gizmos: Gizmos, features: Res<crate::render_features::RenderFeatureSettings>) {
    if !features.0.debug_draw { buf.clear(); return; }
    for seg in buf.lines() {
        gizmos.line(seg.start, seg.end, seg.color);
    }
    buf.clear();
}

fn flush_pie_debug_gizmos(mut buf: ResMut<PieDebugDrawBuffer>, mut gizmos: Gizmos<PieDebugGizmos>, features: Res<crate::render_features::RenderFeatureSettings>) {
    if !features.0.debug_draw { buf.0.clear(); return; }
    for seg in buf.0.lines() {
        gizmos.line(seg.start, seg.end, seg.color);
    }
    buf.0.clear();
}

fn flush_preview_debug_gizmos(
    mut buf: ResMut<PreviewDebugDrawBuffer>,
    mut gizmos: Gizmos<PreviewDebugGizmos>,
    features: Res<crate::render_features::RenderFeatureSettings>,
) {
    if !features.0.debug_draw { buf.0.clear(); return; }
    for seg in buf.0.lines() {
        gizmos.line(seg.start, seg.end, seg.color);
    }
    buf.0.clear();
}
