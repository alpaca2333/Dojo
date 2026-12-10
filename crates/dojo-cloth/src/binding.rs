use glam::{Mat3, Vec3};

/// Shared vertex frames prevent a pleat offset from jumping at proxy triangle boundaries.
/// Caller owns the output buffer; there are no allocations on the frame path.
pub fn surface_normals(positions: &[Vec3], triangles: &[[u32; 3]], output: &mut [Vec3]) {
    output.fill(Vec3::ZERO);
    for &[a, b, c] in triangles {
        let [a, b, c] = [a as usize, b as usize, c as usize];
        let normal = (positions[b] - positions[a]).cross(positions[c] - positions[a]);
        output[a] += normal;
        output[b] += normal;
        output[c] += normal;
    }
    for normal in output {
        *normal = normal.normalize_or_zero();
    }
}

fn frame_normal(a: Vec3, b: Vec3, c: Vec3, smooth: Vec3) -> Vec3 {
    let flat = (b - a).cross(c - a).normalize_or_zero();
    let smooth = smooth.normalize_or_zero();
    if smooth.dot(flat).abs() < 1e-3 {
        flat
    } else {
        smooth
    }
}

fn detail_frame(a: Vec3, b: Vec3, normal: Vec3) -> Mat3 {
    let edge = b - a;
    let tangent = (edge - normal * edge.dot(normal))
        .try_normalize()
        .unwrap_or_else(|| normal.any_orthonormal_vector());
    Mat3::from_cols(tangent, normal.cross(tangent), normal)
}

/// Immutable rest-surface correspondence. Never reconstruct offsets from the animated
/// render mesh: its skinning can stretch a skirt across the legs before simulation starts.
#[derive(Clone, Copy, Debug)]
pub struct SurfaceBinding {
    pub triangle: [u32; 3],
    pub barycentric: Vec3,
    pub rest_offset: Vec3,
}

pub fn closest_triangle_barycentric(p: Vec3, a: Vec3, b: Vec3, c: Vec3) -> Vec3 {
    let ab = b - a;
    let ac = c - a;
    let ap = p - a;
    let d1 = ab.dot(ap);
    let d2 = ac.dot(ap);
    if d1 <= 0. && d2 <= 0. {
        return Vec3::X;
    }
    let bp = p - b;
    let d3 = ab.dot(bp);
    let d4 = ac.dot(bp);
    if d3 >= 0. && d4 <= d3 {
        return Vec3::Y;
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0. && d1 >= 0. && d3 <= 0. {
        let v = d1 / (d1 - d3);
        return Vec3::new(1. - v, v, 0.);
    }
    let cp = p - c;
    let d5 = ab.dot(cp);
    let d6 = ac.dot(cp);
    if d6 >= 0. && d5 <= d6 {
        return Vec3::Z;
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0. && d2 >= 0. && d6 <= 0. {
        let w = d2 / (d2 - d6);
        return Vec3::new(1. - w, 0., w);
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0. && d4 - d3 >= 0. && d5 - d6 >= 0. {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return Vec3::new(0., 1. - w, w);
    }
    let denom = va + vb + vc;
    if denom.abs() < 1e-20 {
        return Vec3::X;
    }
    let v = vb / denom;
    let w = vc / denom;
    Vec3::new(1. - v - w, v, w)
}
impl SurfaceBinding {
    pub fn bind(
        point: Vec3,
        positions: &[Vec3],
        triangles: &[[u32; 3]],
        normals: &[Vec3],
    ) -> Option<Self> {
        let mut best = None;
        let mut distance = f32::INFINITY;
        for &tri in triangles {
            let [a, b, c] = tri.map(|i| positions[i as usize]);
            if (b - a).cross(c - a).length_squared() < 1e-14 {
                continue;
            }
            let w = closest_triangle_barycentric(point, a, b, c);
            let d = (a * w.x + b * w.y + c * w.z).distance_squared(point);
            if d < distance {
                let [na, nb, nc] = tri.map(|i| normals[i as usize]);
                let normal = frame_normal(a, b, c, na * w.x + nb * w.y + nc * w.z);
                // Transport detail by rotation, not by an ill-conditioned triangle-edge basis.
                // Skinny or stretched proxy faces must not amplify a millimetre offset into metres.
                let frame = detail_frame(a, b, normal);
                if frame.determinant().abs() < 1e-10 {
                    continue;
                }
                distance = d;
                let offset = point - (a * w.x + b * w.y + c * w.z);
                best = Some(Self {
                    triangle: tri,
                    barycentric: w,
                    rest_offset: frame.transpose() * offset,
                });
            }
        }
        best
    }
    pub fn weight(&self, weights: &[f32]) -> f32 {
        let [a, b, c] = self.triangle.map(|i| weights[i as usize]);
        a * self.barycentric.x + b * self.barycentric.y + c * self.barycentric.z
    }
    /// Render offsets can cross the body even when the sparse proxy is outside it.
    /// This final shell projection never blends back toward an intersecting animated position.
    pub fn deform_with_body(
        &self,
        simulated: &[Vec3],
        normals: &[Vec3],
        weights: &[f32],
        colliders: &[crate::CollisionCapsule],
        thickness: f32,
        scale: f32,
    ) -> Vec3 {
        let mut point = self.deform(simulated, normals, scale);
        let fallback = self.interpolate(simulated);
        if self.weight(weights) > 1e-6 {
            for _ in 0..32 {
                let mut corrected = false;
                for collider in colliders {
                    corrected |= collider.project(&mut point, thickness, fallback).is_some();
                }
                if !corrected {
                    break;
                }
            }
        }
        point
    }
    pub fn interpolate(&self, positions: &[Vec3]) -> Vec3 {
        let [a, b, c] = self.triangle.map(|i| positions[i as usize]);
        a * self.barycentric.x + b * self.barycentric.y + c * self.barycentric.z
    }
    pub fn deform(&self, simulated: &[Vec3], normals: &[Vec3], scale: f32) -> Vec3 {
        let [a, b, c] = self.triangle.map(|i| simulated[i as usize]);
        let normal = frame_normal(a, b, c, self.interpolate(normals));
        let anchor = self.interpolate(simulated);
        if normal.length_squared() < 1e-10 {
            return anchor;
        }
        anchor + detail_frame(a, b, normal) * self.rest_offset * scale
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn skinny_proxy_faces_cannot_amplify_detail_offsets() {
        let rest = [Vec3::ZERO, Vec3::X, Vec3::new(0.5, 0.00001, 0.)];
        let normals = [Vec3::new(0., 0.99, 0.1).normalize(); 3];
        let point = Vec3::new(0.25, 0.000001, 0.01);
        let binding = SurfaceBinding::bind(point, &rest, &[[0, 1, 2]], &normals).unwrap();
        assert!(binding.deform(&rest, &normals, 1.).distance(point) < 1e-6);
        let posed = [Vec3::ZERO, Vec3::X * 2., Vec3::new(0.5, 0.1, 0.1)];
        let output = binding.deform(&posed, &[Vec3::Z; 3], 1.);
        let original_detail = point.distance(binding.interpolate(&rest));
        assert!((output.distance(binding.interpolate(&posed)) - original_detail).abs() < 1e-6);
    }
    #[test]
    fn binding_preserves_offset_and_transports_rotation() {
        let rest = [Vec3::ZERO, Vec3::X, Vec3::Y];
        let p = Vec3::new(0.2, 0.3, 0.1);
        let normals = [Vec3::Z; 3];
        let b = SurfaceBinding::bind(p, &rest, &[[0, 1, 2]], &normals).unwrap();
        assert!(b.deform(&rest, &normals, 1.).distance(p) < 1e-6);
        let q = glam::Quat::from_rotation_y(0.8);
        let shift = Vec3::new(1., 2., 3.);
        let posed = rest.map(|p| q * p + shift);
        let normals = normals.map(|n| q * n);
        assert!(b.deform(&posed, &normals, 1.).distance(q * p + shift) < 1e-6);
        let scaled = rest.map(|p| q * p * 2. + shift);
        assert!(b.deform(&scaled, &normals, 2.).distance(q * p * 2. + shift) < 1e-6);
        // A collapsing proxy must not produce NaNs or resurrect any animated-mesh residual.
        assert!(b.deform(&[shift; 3], &[Vec3::ZERO; 3], 1.).is_finite());
        let fallback = SurfaceBinding::bind(p, &rest, &[[0, 1, 2]], &[Vec3::ZERO; 3]).unwrap();
        assert!(fallback.deform(&rest, &[Vec3::ZERO; 3], 1.).distance(p) < 1e-6);
    }
}
