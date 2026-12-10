use glam::{Mat3, Vec3};
use std::collections::HashMap;

fn dsu_find(parent: &mut [usize], mut x: usize) -> usize {
    while parent[x] != x {
        parent[x] = parent[parent[x]];
        x = parent[x];
    }
    x
}

fn dsu_union(parent: &mut [usize], a: usize, b: usize) {
    let ra = dsu_find(parent, a);
    let rb = dsu_find(parent, b);
    if ra != rb {
        parent[rb] = ra;
    }
}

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
struct TriangleGrid<'a> {
    positions: &'a [Vec3],
    normals: &'a [Vec3],
    triangles: &'a [[u32; 3]],
    origin: Vec3,
    cell_size: f32,
    inv_cell_size: f32,
    dims: [usize; 3],
    cells: Vec<Vec<u32>>,
}

impl<'a> TriangleGrid<'a> {
    fn build(positions: &'a [Vec3], normals: &'a [Vec3], triangles: &'a [[u32; 3]]) -> Self {
        let mut min = Vec3::splat(f32::INFINITY);
        let mut max = Vec3::splat(f32::NEG_INFINITY);
        for &[a, b, c] in triangles {
            let pa = positions[a as usize];
            let pb = positions[b as usize];
            let pc = positions[c as usize];
            min = min.min(pa).min(pb).min(pc);
            max = max.max(pa).max(pb).max(pc);
        }
        let extent = (max - min).max(Vec3::splat(1e-4));
        let cell_size = (extent.max_element() / 24.0).max(1e-3);
        let inv_cell_size = 1.0 / cell_size;
        let dims = [
            ((extent.x * inv_cell_size).ceil() as usize).clamp(1, 32),
            ((extent.y * inv_cell_size).ceil() as usize).clamp(1, 32),
            ((extent.z * inv_cell_size).ceil() as usize).clamp(1, 32),
        ];
        let mut cells = vec![Vec::new(); dims[0] * dims[1] * dims[2]];
        for (ti, &[a, b, c]) in triangles.iter().enumerate() {
            let pa = positions[a as usize];
            let pb = positions[b as usize];
            let pc = positions[c as usize];
            if (pb - pa).cross(pc - pa).length_squared() < 1e-14 {
                continue;
            }
            let tmin = pa.min(pb).min(pc);
            let tmax = pa.max(pb).max(pc);
            let lo = [
                (((tmin.x - min.x) * inv_cell_size).floor() as isize).clamp(0, dims[0] as isize - 1)
                    as usize,
                (((tmin.y - min.y) * inv_cell_size).floor() as isize).clamp(0, dims[1] as isize - 1)
                    as usize,
                (((tmin.z - min.z) * inv_cell_size).floor() as isize).clamp(0, dims[2] as isize - 1)
                    as usize,
            ];
            let hi = [
                (((tmax.x - min.x) * inv_cell_size).floor() as isize).clamp(0, dims[0] as isize - 1)
                    as usize,
                (((tmax.y - min.y) * inv_cell_size).floor() as isize).clamp(0, dims[1] as isize - 1)
                    as usize,
                (((tmax.z - min.z) * inv_cell_size).floor() as isize).clamp(0, dims[2] as isize - 1)
                    as usize,
            ];
            for z in lo[2]..=hi[2] {
                for y in lo[1]..=hi[1] {
                    let row = (z * dims[1] + y) * dims[0];
                    for x in lo[0]..=hi[0] {
                        cells[row + x].push(ti as u32);
                    }
                }
            }
        }
        Self {
            positions,
            normals,
            triangles,
            origin: min,
            cell_size,
            inv_cell_size,
            dims,
            cells,
        }
    }

    fn bind_point(&self, point: Vec3, visited: &mut [u32], stamp: u32) -> Option<SurfaceBinding> {
        let gx = (((point.x - self.origin.x) * self.inv_cell_size).floor() as isize)
            .clamp(0, self.dims[0] as isize - 1);
        let gy = (((point.y - self.origin.y) * self.inv_cell_size).floor() as isize)
            .clamp(0, self.dims[1] as isize - 1);
        let gz = (((point.z - self.origin.z) * self.inv_cell_size).floor() as isize)
            .clamp(0, self.dims[2] as isize - 1);
        let max_r = self.dims[0].max(self.dims[1]).max(self.dims[2]) as isize;
        let mut best: Option<SurfaceBinding> = None;
        let mut best_dist_sq = f32::INFINITY;

        for r in 0..max_r {
            let x0 = (gx - r).max(0);
            let x1 = (gx + r).min(self.dims[0] as isize - 1);
            let y0 = (gy - r).max(0);
            let y1 = (gy + r).min(self.dims[1] as isize - 1);
            let z0 = (gz - r).max(0);
            let z1 = (gz + r).min(self.dims[2] as isize - 1);

            for z in z0..=z1 {
                let z_on_shell = z == gz - r || z == gz + r;
                for y in y0..=y1 {
                    let yz_on_shell = z_on_shell || y == gy - r || y == gy + r;
                    let row = (z as usize * self.dims[1] + y as usize) * self.dims[0];
                    for x in x0..=x1 {
                        if r > 0 && !yz_on_shell && x != gx - r && x != gx + r {
                            continue;
                        }
                        for &ti in &self.cells[row + x as usize] {
                            let ti = ti as usize;
                            if visited[ti] == stamp {
                                continue;
                            }
                            visited[ti] = stamp;
                            let tri = self.triangles[ti];
                            let [a, b, c] = tri.map(|i| self.positions[i as usize]);
                            let w = closest_triangle_barycentric(point, a, b, c);
                            let anchor = a * w.x + b * w.y + c * w.z;
                            let d = anchor.distance_squared(point);
                            if d < best_dist_sq {
                                let [na, nb, nc] = tri.map(|i| self.normals[i as usize]);
                                let normal = frame_normal(a, b, c, na * w.x + nb * w.y + nc * w.z);
                                let frame = detail_frame(a, b, normal);
                                if frame.determinant().abs() < 1e-10 {
                                    continue;
                                }
                                best_dist_sq = d;
                                best = Some(SurfaceBinding {
                                    triangle: tri,
                                    barycentric: w,
                                    rest_offset: frame.transpose() * (point - anchor),
                                });
                            }
                        }
                    }
                }
            }

            if best.is_some() {
                // Compute exact lower bound on distance from `point` to any cell outside radius `r`.
                let mut outside_min = f32::INFINITY;
                if x0 > 0 {
                    let plane = self.origin.x + x0 as f32 * self.cell_size;
                    outside_min = outside_min.min((point.x - plane).max(0.0));
                }
                if x1 < self.dims[0] as isize - 1 {
                    let plane = self.origin.x + (x1 + 1) as f32 * self.cell_size;
                    outside_min = outside_min.min((plane - point.x).max(0.0));
                }
                if y0 > 0 {
                    let plane = self.origin.y + y0 as f32 * self.cell_size;
                    outside_min = outside_min.min((point.y - plane).max(0.0));
                }
                if y1 < self.dims[1] as isize - 1 {
                    let plane = self.origin.y + (y1 + 1) as f32 * self.cell_size;
                    outside_min = outside_min.min((plane - point.y).max(0.0));
                }
                if z0 > 0 {
                    let plane = self.origin.z + z0 as f32 * self.cell_size;
                    outside_min = outside_min.min((point.z - plane).max(0.0));
                }
                if z1 < self.dims[2] as isize - 1 {
                    let plane = self.origin.z + (z1 + 1) as f32 * self.cell_size;
                    outside_min = outside_min.min((plane - point.z).max(0.0));
                }
                if best_dist_sq <= outside_min * outside_min {
                    break;
                }
            }
        }
        best
    }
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
    /// Binds every render vertex to its nearest proxy triangle while keeping disconnected
    /// source components (such as individual hair strands) bound to their own proxy
    /// component via each proxy vertex's `source_vertex`. Coincident UV/shading seams
    /// within 1µm are welded when identifying source components, matching offline proxy
    /// generation. Falls back to all proxy triangles for any component with no mapped proxy.
    pub fn bind_mesh(
        render_positions: &[Vec3],
        render_triangles: &[[u32; 3]],
        proxy_positions: &[Vec3],
        proxy_source_vertices: &[u32],
        proxy_triangles: &[[u32; 3]],
        proxy_normals: &[Vec3],
    ) -> Option<Vec<Self>> {
        if render_positions.is_empty() {
            return Some(Vec::new());
        }
        if render_triangles.is_empty() || proxy_source_vertices.len() != proxy_positions.len() {
            return render_positions
                .iter()
                .map(|p| Self::bind(*p, proxy_positions, proxy_triangles, proxy_normals))
                .collect();
        }
        let n = render_positions.len();
        let mut parent: Vec<usize> = (0..n).collect();
        let mut by_point: HashMap<[i64; 3], usize> = HashMap::with_capacity(n);
        for (i, p) in render_positions.iter().enumerate() {
            if p.is_finite() {
                let key = [
                    (p.x * 1_000_000.0).round() as i64,
                    (p.y * 1_000_000.0).round() as i64,
                    (p.z * 1_000_000.0).round() as i64,
                ];
                if let Some(&first) = by_point.get(&key) {
                    dsu_union(&mut parent, i, first);
                } else {
                    by_point.insert(key, i);
                }
            }
        }
        for &[a, b, c] in render_triangles {
            let [a, b, c] = [a as usize, b as usize, c as usize];
            if a < n && b < n && c < n {
                dsu_union(&mut parent, a, b);
                dsu_union(&mut parent, b, c);
            }
        }
        let render_comp: Vec<usize> = (0..n).map(|i| dsu_find(&mut parent, i)).collect();
        let mut comp_tris: HashMap<usize, Vec<[u32; 3]>> = HashMap::new();
        for &tri in proxy_triangles {
            let mut comps = [usize::MAX; 3];
            let mut count = 0;
            for idx in tri {
                if let Some(&src) = proxy_source_vertices.get(idx as usize) {
                    if (src as usize) < n {
                        let comp = render_comp[src as usize];
                        if !comps[..count].contains(&comp) {
                            comps[count] = comp;
                            count += 1;
                        }
                    }
                }
            }
            for &comp in &comps[..count] {
                comp_tris.entry(comp).or_default().push(tri);
            }
        }
        let mut comp_grids: HashMap<usize, (TriangleGrid<'_>, Vec<u32>)> = HashMap::new();
        for (&comp, tris) in &comp_tris {
            if tris.len() > 64 {
                let grid = TriangleGrid::build(proxy_positions, proxy_normals, tris);
                let visited = vec![0u32; tris.len()];
                comp_grids.insert(comp, (grid, visited));
            }
        }
        let mut fallback_grid = (proxy_triangles.len() > 64).then(|| {
            (
                TriangleGrid::build(proxy_positions, proxy_normals, proxy_triangles),
                vec![0u32; proxy_triangles.len()],
            )
        });
        let mut out = Vec::with_capacity(n);
        for (i, &p) in render_positions.iter().enumerate() {
            let stamp = (i as u32) + 1;
            let comp = render_comp[i];
            let bound = if let Some((grid, visited)) = comp_grids.get_mut(&comp) {
                grid.bind_point(p, visited, stamp)
            } else if let Some(tris) = comp_tris.get(&comp).filter(|tris| !tris.is_empty()) {
                Self::bind(p, proxy_positions, tris, proxy_normals)
            } else {
                None
            }
            .or_else(|| {
                if let Some((grid, visited)) = fallback_grid.as_mut() {
                    grid.bind_point(p, visited, stamp)
                } else {
                    Self::bind(p, proxy_positions, proxy_triangles, proxy_normals)
                }
            })?;
            out.push(bound);
        }
        Some(out)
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
        let (mut point, fallback) = self.deform_with_anchor(simulated, normals, scale);
        if !colliders.is_empty() && self.weight(weights) > 1e-6 {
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
    #[inline]
    fn deform_with_anchor(&self, simulated: &[Vec3], normals: &[Vec3], scale: f32) -> (Vec3, Vec3) {
        let [a, b, c] = self.triangle.map(|i| simulated[i as usize]);
        let anchor = a * self.barycentric.x + b * self.barycentric.y + c * self.barycentric.z;
        let normal = frame_normal(a, b, c, self.interpolate(normals));
        if normal.length_squared() < 1e-10 {
            return (anchor, anchor);
        }
        (
            anchor + detail_frame(a, b, normal) * self.rest_offset * scale,
            anchor,
        )
    }
    pub fn deform(&self, simulated: &[Vec3], normals: &[Vec3], scale: f32) -> Vec3 {
        self.deform_with_anchor(simulated, normals, scale).0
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
    #[test]
    fn bind_mesh_keeps_disconnected_strands_bound_to_their_own_proxy() {
        // Strand A sits at z=0 with a mid vertex bulging to z=0.008 (closer to Strand B at z=0.01).
        // Vertex 4 is a UV-seam duplicate of vertex 3 on Strand A (within 1µm).
        // Vertex 8 is an unmapped orphan island that must fall back to global binding.
        let render_positions = vec![
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(0.1, 0.0, 0.0),
            Vec3::new(0.05, 0.1, 0.0),
            Vec3::new(0.05, 0.05, 0.008),
            Vec3::new(0.05, 0.05, 0.008), // UV seam duplicate of 3
            Vec3::new(0.0, 0.0, 0.01),    // Strand B
            Vec3::new(0.1, 0.0, 0.01),
            Vec3::new(0.05, 0.1, 0.01),
            Vec3::new(0.05, 0.05, 0.02),  // Unmapped island
        ];
        let render_triangles = vec![
            [0, 1, 3],
            [1, 2, 3],
            [2, 0, 3],
            [5, 6, 7],
        ];
        let proxy_positions = vec![
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(0.1, 0.0, 0.0),
            Vec3::new(0.05, 0.1, 0.0),
            Vec3::new(0.0, 0.0, 0.01),
            Vec3::new(0.1, 0.0, 0.01),
            Vec3::new(0.05, 0.1, 0.01),
        ];
        let proxy_sources = vec![0, 1, 2, 5, 6, 7];
        let proxy_triangles = vec![[0, 1, 2], [3, 4, 5]];
        let mut normals = vec![Vec3::ZERO; proxy_positions.len()];
        surface_normals(&proxy_positions, &proxy_triangles, &mut normals);

        // Global nearest-triangle binding wrongly binds Strand A's vertex 3 to Strand B ([3,4,5]).
        let global = SurfaceBinding::bind(
            render_positions[3],
            &proxy_positions,
            &proxy_triangles,
            &normals,
        )
        .unwrap();
        assert_eq!(global.triangle, [3, 4, 5]);

        // Component-aware bind_mesh keeps Strand A (including UV-seam duplicate 4) on [0,1,2],
        // Strand B on [3,4,5], and falls back cleanly for the unmapped island 8.
        let bindings = SurfaceBinding::bind_mesh(
            &render_positions,
            &render_triangles,
            &proxy_positions,
            &proxy_sources,
            &proxy_triangles,
            &normals,
        )
        .unwrap();
        assert_eq!(bindings[3].triangle, [0, 1, 2]);
        assert_eq!(bindings[4].triangle, [0, 1, 2]);
        assert_eq!(bindings[5].triangle, [3, 4, 5]);
        assert_eq!(bindings[8].triangle, [3, 4, 5]);
        for (binding, point) in bindings.iter().zip(&render_positions) {
            assert!(binding.deform(&proxy_positions, &normals, 1.).distance(*point) < 1e-5);
        }
    }
}
