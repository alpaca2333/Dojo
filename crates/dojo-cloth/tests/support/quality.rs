use dojo_cloth::SurfaceBinding;
use glam::Vec3;

#[derive(Clone, Copy, Debug, Default)]
pub struct Quality {
    pub edge_p99: f32,
    pub area_p99: f32,
    pub max_edge_growth: f32,
    pub reversed_fraction: f32,
}
impl Quality {
    pub fn include(&mut self, other: Self) {
        self.edge_p99 = self.edge_p99.max(other.edge_p99);
        self.area_p99 = self.area_p99.max(other.area_p99);
        self.max_edge_growth = self.max_edge_growth.max(other.max_edge_growth);
        self.reversed_fraction = self.reversed_fraction.max(other.reversed_fraction);
    }
}

// Test-only mesh quality metrics, not frame-loop instrumentation. A reversal here means
// opposite to the local proxy orientation, not merely facing away from a world-space camera.
// Pleat walls almost perpendicular to the rest proxy are excluded as orientation-ambiguous.
pub fn measure(
    rest: &[Vec3],
    points: &[Vec3],
    triangles: &[[usize; 3]],
    bindings: &[SurfaceBinding],
    rest_normals: &[Vec3],
    normals: &[Vec3],
) -> Quality {
    let mut edges = Vec::new();
    let mut areas = Vec::new();
    let mut quality = Quality::default();
    let (mut considered, mut reversed) = (0usize, 0usize);
    for &[a, b, c] in triangles {
        for (i, j) in [(a, b), (b, c), (c, a)] {
            let before = rest[i].distance(rest[j]);
            let after = points[i].distance(points[j]);
            quality.max_edge_growth = quality.max_edge_growth.max(after - before);
            if before >= 0.002 {
                edges.push(after / before);
            }
        }
        let original = (rest[b] - rest[a]).cross(rest[c] - rest[a]);
        let deformed = (points[b] - points[a]).cross(points[c] - points[a]);
        if original.length_squared() < 1e-14 {
            continue;
        }
        areas.push(deformed.length() / original.length());
        let average = |ns: &[Vec3]| {
            [a, b, c]
                .map(|i| bindings[i].interpolate(ns))
                .into_iter()
                .sum::<Vec3>()
                .normalize_or_zero()
        };
        let orientation = original.normalize().dot(average(rest_normals));
        if orientation.abs() > 0.5 {
            considered += 1;
            if deformed.normalize_or_zero().dot(average(normals)) * orientation.signum() < -0.1 {
                reversed += 1;
            }
        }
    }
    edges.sort_by(f32::total_cmp);
    areas.sort_by(f32::total_cmp);
    quality.edge_p99 = edges[edges.len() * 99 / 100];
    quality.area_p99 = areas[areas.len() * 99 / 100];
    quality.reversed_fraction = reversed as f32 / considered.max(1) as f32;
    quality
}
