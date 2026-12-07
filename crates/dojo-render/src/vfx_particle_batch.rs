//! One dynamic mesh for an additive billboard emitter. Geometry is relative to the emitter
//! so the transparent sort can use its position. Particle style travels with the vertices.
use bevy::{
    prelude::*,
    render::{
        mesh::{Indices, MeshVertexAttribute, PrimitiveTopology, VertexAttributeValues},
        primitives::Aabb,
        render_asset::RenderAssetUsages,
        render_resource::VertexFormat,
    },
};

use crate::VfxUberUniform;

pub(crate) const PARTICLE_STYLE: MeshVertexAttribute =
    MeshVertexAttribute::new("Dojo_ParticleStyle", 0xD010_0001, VertexFormat::Float32x4);
pub(crate) const PARTICLE_UV: MeshVertexAttribute =
    MeshVertexAttribute::new("Dojo_ParticleUv", 0xD010_0002, VertexFormat::Float32x4);

const CORNERS: [(f32, f32); 4] = [(-0.5, -0.5), (0.5, -0.5), (0.5, 0.5), (-0.5, 0.5)];
const QUAD_INDICES: [u32; 6] = [0, 1, 2, 0, 2, 3];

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
        indices.truncate(6 * count);
        for i in indices.len() / 6..count {
            indices.extend(QUAD_INDICES.map(|corner| 4 * i as u32 + corner));
        }

        let (mut positions, mut normals, mut uvs, mut colors, mut styles, mut custom_uvs) =
            (None, None, None, None, None, None);
        for (attr, data) in mesh.attributes_mut() {
            match data {
                VertexAttributeValues::Float32x2(v) => {
                    v.resize(4 * count, [0.0; 2]);
                    uvs = Some(v);
                }
                VertexAttributeValues::Float32x3(v) => {
                    v.resize(4 * count, [0.0; 3]);
                    if attr.id == Mesh::ATTRIBUTE_POSITION.id {
                        positions = Some(v);
                    } else {
                        normals = Some(v);
                    }
                }
                VertexAttributeValues::Float32x4(v) => {
                    v.resize(4 * count, [0.0; 4]);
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

    pub fn write(&mut self, i: usize, transform: Transform, uniform: &VfxUberUniform) {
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
            0.0,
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
        writer.write(0, Transform::from_xyz(1.0, 0.0, 0.0), &u);
        writer.write(1, Transform::from_xyz(3.0, 0.0, 0.0), &u);
        assert_eq!(writer.positions[0], [0.5, -0.5, 0.0]);
        assert_eq!(writer.uvs[0], [1.0, 1.0]);
        assert_eq!(writer.colors[0], u.base_color.to_array());
        assert_eq!(writer.styles[0][3], 0.75);
        assert_eq!(writer.custom_uvs[0][0], 0.125);
        assert_eq!(writer.bounds().center.x, 2.0);

        BillboardBatchWriter::new(&mut mesh, 1);
        assert_eq!(mesh.indices().unwrap().len(), 6);
        BillboardBatchWriter::new(&mut mesh, 2);
        assert_eq!(
            mesh.indices().unwrap().iter().collect::<Vec<_>>(),
            [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]
        );
    }
}
