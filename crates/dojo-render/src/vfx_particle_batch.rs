//! One dynamic mesh for an additive billboard emitter. Geometry is relative to the emitter
//! so the transparent sort can use its position. Particle style travels with the vertices.
use bevy::{
    asset::RenderAssetUsages,
    camera::primitives::Aabb,
    mesh::{Indices, MeshVertexAttribute, PrimitiveTopology, VertexAttributeValues},
    prelude::*,
    render::render_resource::VertexFormat,
};

use crate::VfxUberUniform;

pub(crate) const PARTICLE_STYLE: MeshVertexAttribute =
    MeshVertexAttribute::new("Dojo_ParticleStyle", 0xD010_0001, VertexFormat::Float32x4);
pub(crate) const PARTICLE_UV: MeshVertexAttribute =
    MeshVertexAttribute::new("Dojo_ParticleUv", 0xD010_0002, VertexFormat::Float32x4);

const CORNERS: [(f32, f32); 4] = [(-0.5, -0.5), (0.5, -0.5), (0.5, 0.5), (-0.5, 0.5)];
const QUAD_INDICES: [u32; 6] = [0, 1, 2, 0, 2, 3];

/// Quantizes dynamic batch particle counts into power-of-two buckets with hysteresis so
/// fluctuating particle counts keep constant GPU vertex/index byte sizes and reuse their
/// Bevy `MeshAllocator` slab slot in place (zero slab free/alloc or buffer recreation).
#[inline]
fn bucketed_particle_slots(prev_slots: usize, active_count: usize, min_bucket: usize) -> usize {
    if active_count == 0 {
        return 0;
    }
    let min_b = min_bucket.max(1);
    let target = active_count.max(min_b).next_power_of_two();
    if prev_slots >= active_count && prev_slots >= min_b {
        // Keep the existing bucket unless active count drops below 25% of it.
        if prev_slots <= min_b * 2 || active_count * 4 > prev_slots {
            return prev_slots;
        }
    }
    target
}

pub fn billboard_batch_mesh(capacity: usize) -> Mesh {
    let vertices = 4 * capacity;
    Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::default(),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_POSITION,
        Vec::<[f32; 3]>::with_capacity(vertices),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_NORMAL,
        Vec::<[f32; 3]>::with_capacity(vertices),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_UV_0,
        Vec::<[f32; 2]>::with_capacity(vertices),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_COLOR,
        Vec::<[f32; 4]>::with_capacity(vertices),
    )
    .with_inserted_attribute(PARTICLE_STYLE, Vec::<[f32; 4]>::with_capacity(vertices))
    .with_inserted_attribute(PARTICLE_UV, Vec::<[f32; 4]>::with_capacity(vertices))
    .with_inserted_indices(Indices::U32(Vec::with_capacity(6 * capacity)))
}

/// Fixed topology for untextured, vertex-colored strips using the batch shader.
pub fn colored_strip_mesh(vertices: usize, indices: Vec<u32>) -> Mesh {
    Mesh::new(PrimitiveTopology::TriangleList, RenderAssetUsages::default())
        .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, vec![[0_f32; 3]; vertices])
        .with_inserted_attribute(Mesh::ATTRIBUTE_NORMAL, vec![[0., 0., 1.]; vertices])
        .with_inserted_attribute(Mesh::ATTRIBUTE_UV_0, vec![[0.5, 0.5]; vertices])
        .with_inserted_attribute(Mesh::ATTRIBUTE_COLOR, vec![[0_f32; 4]; vertices])
        .with_inserted_attribute(PARTICLE_STYLE, vec![[1., 0., 0., 0.]; vertices])
        .with_inserted_attribute(PARTICLE_UV, vec![[0_f32; 4]; vertices])
        .with_inserted_indices(Indices::U32(indices))
}

pub struct BillboardBatchWriter<'a> {
    positions: &'a mut Vec<[f32; 3]>,
    normals: &'a mut Vec<[f32; 3]>,
    uvs: &'a mut Vec<[f32; 2]>,
    colors: &'a mut Vec<[f32; 4]>,
    styles: &'a mut Vec<[f32; 4]>,
    custom_uvs: &'a mut Vec<[f32; 4]>,
    min: Vec3,
    max: Vec3,
}

impl<'a> BillboardBatchWriter<'a> {
    pub fn new(mesh: &'a mut Mesh, count: usize) -> Self {
        let Some(Indices::U32(indices)) = mesh.indices_mut() else {
            unreachable!("billboard batch requires u32 indices");
        };
        let prev_slots = indices.len() / 6;
        let padded_slots = bucketed_particle_slots(prev_slots, count, 8);
        let total_i = 6 * padded_slots;
        let total_v = 4 * padded_slots;

        // Populate quad indices once per bucket size so the index buffer stays 100% immutable
        // across particle count fluctuations (allowing MeshAllocator to skip index re-uploads).
        if indices.len() != total_i {
            indices.resize(total_i, 0);
            for i in 0..padded_slots {
                let base = 6 * i;
                for (k, corner) in QUAD_INDICES.into_iter().enumerate() {
                    indices[base + k] = 4 * i as u32 + corner;
                }
            }
        }

        let (mut positions, mut normals, mut uvs, mut colors, mut styles, mut custom_uvs) =
            (None, None, None, None, None, None);
        for (attr, data) in mesh.attributes_mut() {
            match data {
                VertexAttributeValues::Float32x2(v) => {
                    v.resize(total_v, [0.0; 2]);
                    uvs = Some(v);
                }
                VertexAttributeValues::Float32x3(v) => {
                    v.resize(total_v, [0.0; 3]);
                    if attr.id == Mesh::ATTRIBUTE_POSITION.id {
                        // Collapse trailing inactive slots into degenerate zero-area triangles.
                        if count < padded_slots {
                            v[4 * count..total_v].fill([0.0; 3]);
                        }
                        positions = Some(v);
                    } else {
                        normals = Some(v);
                    }
                }
                VertexAttributeValues::Float32x4(v) => {
                    v.resize(total_v, [0.0; 4]);
                    if attr.id == Mesh::ATTRIBUTE_COLOR.id {
                        colors = Some(v);
                    } else if attr.id == PARTICLE_STYLE.id {
                        styles = Some(v);
                    } else {
                        custom_uvs = Some(v);
                    }
                }
                _ => unreachable!("unexpected billboard batch attribute"),
            }
        }
        Self {
            positions: positions.unwrap(),
            normals: normals.unwrap(),
            uvs: uvs.unwrap(),
            colors: colors.unwrap(),
            styles: styles.unwrap(),
            custom_uvs: custom_uvs.unwrap(),
            min: Vec3::splat(f32::INFINITY),
            max: Vec3::splat(f32::NEG_INFINITY),
        }
    }

    pub fn write(
        &mut self,
        i: usize,
        transform: Transform,
        uniform: &VfxUberUniform,
        dissolve_seed: f32,
    ) {
        let right = (transform.rotation * Vec3::X) * transform.scale.x;
        let up = (transform.rotation * Vec3::Y) * transform.scale.y;
        let normal = (transform.rotation * Vec3::Z).to_array();
        let style = [
            uniform.params0.z,
            uniform.dissolve.x,
            uniform.stylized.x,
            uniform.stylized2.x,
        ];
        let custom_uv = [
            uniform.uv_flip_custom.z,
            uniform.uv_flip_custom.w,
            uniform.distortion_refraction.x,
            dissolve_seed,
        ];
        for (vertex, (x, y)) in CORNERS.into_iter().enumerate() {
            let j = 4 * i + vertex;
            let position = transform.translation + right * x + up * y;
            self.min = self.min.min(position);
            self.max = self.max.max(position);
            self.positions[j] = position.to_array();
            self.normals[j] = normal;
            self.uvs[j] = [
                0.5 + if uniform.uv_flip_custom.x < -0.5 {
                    -x
                } else {
                    x
                },
                0.5 + if uniform.uv_flip_custom.y < -0.5 {
                    y
                } else {
                    -y
                },
            ];
            self.colors[j] = uniform.base_color.to_array();
            self.styles[j] = style;
            self.custom_uvs[j] = custom_uv;
        }
    }

    pub fn bounds(&self) -> Aabb {
        // Keep degenerate planar bounds nonzero on every axis.
        Aabb::from_min_max(self.min - Vec3::splat(0.001), self.max + Vec3::splat(0.001))
    }
}

pub struct ParticleMeshTemplate {
    pub positions: Vec<[f32; 3]>,
    pub normals: Vec<[f32; 3]>,
    pub uvs: Vec<[f32; 2]>,
    pub indices: Vec<u32>,
}

impl ParticleMeshTemplate {
    pub fn from_mesh(mesh: &Mesh, max_verts: usize) -> Option<Self> {
        let VertexAttributeValues::Float32x3(positions) =
            mesh.attribute(Mesh::ATTRIBUTE_POSITION)?
        else {
            return None;
        };
        if positions.is_empty() || positions.len() > max_verts {
            return None;
        }
        let normals = match mesh.attribute(Mesh::ATTRIBUTE_NORMAL) {
            Some(VertexAttributeValues::Float32x3(n)) if n.len() == positions.len() => n.clone(),
            _ => vec![[0.0, 1.0, 0.0]; positions.len()],
        };
        let uvs = match mesh.attribute(Mesh::ATTRIBUTE_UV_0) {
            Some(VertexAttributeValues::Float32x2(u)) if u.len() == positions.len() => u.clone(),
            _ => vec![[0.5, 0.5]; positions.len()],
        };
        let indices: Vec<u32> = match mesh.indices() {
            Some(Indices::U32(idx)) => idx.clone(),
            Some(Indices::U16(idx)) => idx.iter().map(|&i| i as u32).collect(),
            None => (0..positions.len() as u32).collect(),
        };
        if indices.is_empty() {
            return None;
        }
        Some(Self {
            positions: positions.clone(),
            normals,
            uvs,
            indices,
        })
    }
}

pub fn mesh_batch_mesh(template: &ParticleMeshTemplate, capacity: usize) -> Mesh {
    let vertices = template.positions.len() * capacity;
    let indices = template.indices.len() * capacity;
    Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::default(),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_POSITION,
        Vec::<[f32; 3]>::with_capacity(vertices),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_NORMAL,
        Vec::<[f32; 3]>::with_capacity(vertices),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_UV_0,
        Vec::<[f32; 2]>::with_capacity(vertices),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_COLOR,
        Vec::<[f32; 4]>::with_capacity(vertices),
    )
    .with_inserted_attribute(PARTICLE_STYLE, Vec::<[f32; 4]>::with_capacity(vertices))
    .with_inserted_attribute(PARTICLE_UV, Vec::<[f32; 4]>::with_capacity(vertices))
    .with_inserted_indices(Indices::U32(Vec::with_capacity(indices)))
}

pub struct MeshBatchWriter<'a> {
    template: &'a ParticleMeshTemplate,
    positions: &'a mut Vec<[f32; 3]>,
    normals: &'a mut Vec<[f32; 3]>,
    uvs: &'a mut Vec<[f32; 2]>,
    colors: &'a mut Vec<[f32; 4]>,
    styles: &'a mut Vec<[f32; 4]>,
    custom_uvs: &'a mut Vec<[f32; 4]>,
    min: Vec3,
    max: Vec3,
}

impl<'a> MeshBatchWriter<'a> {
    pub fn new(mesh: &'a mut Mesh, template: &'a ParticleMeshTemplate, count: usize) -> Self {
        let v_per = template.positions.len();
        let i_per = template.indices.len();
        let Some(Indices::U32(indices)) = mesh.indices_mut() else {
            unreachable!("mesh batch requires u32 indices");
        };
        let prev_slots = if i_per > 0 { indices.len() / i_per } else { 0 };
        let padded_slots = bucketed_particle_slots(prev_slots, count, 4);
        let total_v = v_per * padded_slots;
        let total_i = i_per * padded_slots;

        if indices.len() != total_i {
            indices.resize(total_i, 0);
            for p in 0..padded_slots {
                let base_i = p * i_per;
                let base_v = (p * v_per) as u32;
                for (k, &idx) in template.indices.iter().enumerate() {
                    indices[base_i + k] = base_v + idx;
                }
            }
        }

        let (mut positions, mut normals, mut uvs, mut colors, mut styles, mut custom_uvs) =
            (None, None, None, None, None, None);
        for (attr, data) in mesh.attributes_mut() {
            match data {
                VertexAttributeValues::Float32x2(v) => {
                    v.resize(total_v, [0.0; 2]);
                    uvs = Some(v);
                }
                VertexAttributeValues::Float32x3(v) => {
                    v.resize(total_v, [0.0; 3]);
                    if attr.id == Mesh::ATTRIBUTE_POSITION.id {
                        if count < padded_slots {
                            v[count * v_per..total_v].fill([0.0; 3]);
                        }
                        positions = Some(v);
                    } else {
                        normals = Some(v);
                    }
                }
                VertexAttributeValues::Float32x4(v) => {
                    v.resize(total_v, [0.0; 4]);
                    if attr.id == Mesh::ATTRIBUTE_COLOR.id {
                        colors = Some(v);
                    } else if attr.id == PARTICLE_STYLE.id {
                        styles = Some(v);
                    } else {
                        custom_uvs = Some(v);
                    }
                }
                _ => unreachable!("unexpected mesh batch attribute"),
            }
        }
        Self {
            template,
            positions: positions.unwrap(),
            normals: normals.unwrap(),
            uvs: uvs.unwrap(),
            colors: colors.unwrap(),
            styles: styles.unwrap(),
            custom_uvs: custom_uvs.unwrap(),
            min: Vec3::splat(f32::INFINITY),
            max: Vec3::splat(f32::NEG_INFINITY),
        }
    }

    pub fn write(
        &mut self,
        i: usize,
        transform: Transform,
        uniform: &VfxUberUniform,
        dissolve_seed: f32,
    ) {
        let v_per = self.template.positions.len();
        let base = i * v_per;
        let flip_u = uniform.uv_flip_custom.x < -0.5;
        let flip_v = uniform.uv_flip_custom.y < -0.5;
        let color = uniform.base_color.to_array();
        let style = [
            uniform.params0.z,
            uniform.dissolve.x,
            uniform.stylized.x,
            uniform.stylized2.x,
        ];
        let custom_uv = [
            uniform.uv_flip_custom.z,
            uniform.uv_flip_custom.w,
            uniform.distortion_refraction.x,
            dissolve_seed,
        ];
        for v in 0..v_per {
            let j = base + v;
            let p = transform.transform_point(Vec3::from_array(self.template.positions[v]));
            self.min = self.min.min(p);
            self.max = self.max.max(p);
            self.positions[j] = p.to_array();
            self.normals[j] = (transform.rotation * Vec3::from_array(self.template.normals[v]))
                .normalize_or_zero()
                .to_array();
            let uv = self.template.uvs[v];
            self.uvs[j] = [
                if flip_u { 1.0 - uv[0] } else { uv[0] },
                if flip_v { 1.0 - uv[1] } else { uv[1] },
            ];
            self.colors[j] = color;
            self.styles[j] = style;
            self.custom_uvs[j] = custom_uv;
        }
    }

    pub fn bounds(&self) -> Aabb {
        Aabb::from_min_max(self.min - Vec3::splat(0.001), self.max + Vec3::splat(0.001))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_preserves_particle_style_and_resizes_active_indices() {
        let mut mesh = billboard_batch_mesh(2);
        let mut u = VfxUberUniform::default();
        u.base_color = Vec4::new(2.0, 0.25, 0.0, 0.5);
        u.uv_flip_custom = Vec4::new(-1.0, 1.0, 0.125, 0.0);
        u.stylized2.x = 0.75;
        let mut writer = BillboardBatchWriter::new(&mut mesh, 2);
        writer.write(0, Transform::from_xyz(1.0, 0.0, 0.0), &u, 0.42);
        writer.write(1, Transform::from_xyz(3.0, 0.0, 0.0), &u, 0.84);
        assert_eq!(writer.positions[0], [0.5, -0.5, 0.0]);
        assert_eq!(writer.uvs[0], [1.0, 1.0]);
        assert_eq!(writer.colors[0], u.base_color.to_array());
        assert_eq!(writer.styles[0][3], 0.75);
        assert_eq!(writer.custom_uvs[0][0], 0.125);
        assert_eq!(writer.custom_uvs[0][3], 0.42);
        assert_eq!(writer.bounds().center.x, 2.0);

        BillboardBatchWriter::new(&mut mesh, 1);
        let idx_one: Vec<u32> = mesh.indices().unwrap().iter().map(|v| v as u32).collect();
        // Bucket stays constant (8 quads = 48 indices) with immutable indices so MeshAllocator
        // skips index re-uploads; trailing slots collapse to degenerate [0,0,0] positions.
        assert_eq!(idx_one.len(), 48);
        assert_eq!(&idx_one[0..12], &[0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
        let Some(VertexAttributeValues::Float32x3(pos_one)) =
            mesh.attribute(Mesh::ATTRIBUTE_POSITION)
        else {
            panic!("missing positions");
        };
        assert!(pos_one[4..].iter().all(|&p| p == [0.0; 3]));

        BillboardBatchWriter::new(&mut mesh, 2);
        let idx_two: Vec<u32> = mesh.indices().unwrap().iter().map(|v| v as u32).collect();
        assert_eq!(idx_two, idx_one);
    }
}
