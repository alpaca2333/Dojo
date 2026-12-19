//! Continuous 4-channel elemental ground surface field material & bucketed terrain-conforming
//! patch mesh builder.
//!
//! Uses in-place `RenderQueue::write_buffer` and `RenderQueue::write_texture` via
//! `ElementalSurfaceLiveSlot` so updating the 256×256 `Rgba8Unorm` field texture or uniform
//! triggers zero WebGPU `BindGroup` / `Texture` / `Buffer` recreations.

#![allow(dead_code)]

use bevy::{
    asset::RenderAssetUsages,
    camera::primitives::Aabb,
    ecs::system::{lifetimeless::SRes, SystemParamItem},
    image::{ImageAddressMode, ImageFilterMode, ImageSampler, ImageSamplerDescriptor},
    mesh::{Indices, MeshVertexBufferLayoutRef, PrimitiveTopology, VertexAttributeValues},
    pbr::{MaterialPipeline, MaterialPipelineKey},
    prelude::*,
    render::{
        render_asset::RenderAssets,
        render_resource::{
            binding_types::{sampler, texture_2d, uniform_buffer},
            encase, AsBindGroup, AsBindGroupError, BindGroupBuilder, BindGroupLayout,
            BindGroupLayoutEntries, BindGroupLayoutEntry, BlendComponent, BlendFactor,
            BlendOperation, BlendState, Buffer, BufferInitDescriptor, BufferUsages, Extent3d,
            Origin3d, RenderPipelineDescriptor, SamplerBindingType, ShaderStages, ShaderType,
            SpecializedMeshPipelineError, TexelCopyBufferLayout, TexelCopyTextureInfo,
            TextureAspect, TextureDimension, TextureFormat, TextureSampleType,
            TextureViewDimension, UnpreparedBindingResource,
        },
        renderer::{RenderDevice, RenderQueue},
        texture::GpuImage,
        Extract, ExtractSchedule, Render, RenderApp, RenderSystems,
    },
    shader::ShaderRef,
};
use std::sync::{Arc, RwLock};

use crate::vfx_material::VfxDeviceFeatures;

/// Fixed side length of the world-aligned 4-channel field texture (`256×256` = 256 KiB).
/// At `cell_size = 0.4m`, covers `102.4m × 102.4m` in a single sliding window.
pub const SURFACE_FIELD_TEX_SIZE: u32 = 256;

#[derive(Clone, Copy, Debug, ShaderType)]
pub struct ElementalSurfaceUniform {
    /// xy: world origin (min_x, min_z), z: 1.0 / (256.0 * cell_size), w: cell_size
    pub field_origin_size: Vec4,
    /// rgb: linear fire accent, w: fire hdr_boost
    pub fire_color: Vec4,
    /// rgb: linear ice accent, w: ice specular_strength
    pub ice_color: Vec4,
    /// rgb: linear electric accent, w: electric pulse_speed
    pub electric_color: Vec4,
    /// rgb: linear poison accent, w: poison bubble_speed
    pub poison_color: Vec4,
    /// x: time_offset (for globals.time + x), y: edge_softness, z: fog_density, w: master_opacity
    pub params: Vec4,
}

impl Default for ElementalSurfaceUniform {
    fn default() -> Self {
        let cell_size = 0.4_f32;
        Self {
            field_origin_size: Vec4::new(
                -0.5 * SURFACE_FIELD_TEX_SIZE as f32 * cell_size,
                -0.5 * SURFACE_FIELD_TEX_SIZE as f32 * cell_size,
                1.0 / (SURFACE_FIELD_TEX_SIZE as f32 * cell_size),
                cell_size,
            ),
            fire_color: Vec4::new(1.0, 0.28, 0.04, 2.2),
            ice_color: Vec4::new(0.45, 0.88, 1.0, 1.85),
            electric_color: Vec4::new(0.28, 0.78, 1.0, 1.0),
            poison_color: Vec4::new(0.24, 0.92, 0.22, 1.0),
            params: Vec4::new(0.0, 0.16, 0.012, 1.0),
        }
    }
}

#[derive(Clone, Debug)]
pub struct FieldTexSubRectUpload {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub rgba_bytes: Vec<u8>,
}

#[derive(Default, Debug)]
struct ElementalSurfaceLiveInner {
    uniform_buffer: Option<Buffer>,
    field_texture: Option<bevy::render::render_resource::Texture>,
    latest_uniform: Option<ElementalSurfaceUniform>,
}

/// Shared handle linking `ElementalSurfaceMaterial` in Main World to its GPU uniform buffer
/// and GPU 256×256 field texture in Render World for zero-allocation in-place updates.
#[derive(Clone, Default, Debug)]
pub struct ElementalSurfaceLiveSlot(Arc<RwLock<ElementalSurfaceLiveInner>>);

impl ElementalSurfaceLiveSlot {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn stage_uniform(&self, uniform: ElementalSurfaceUniform) {
        if let Ok(mut inner) = self.0.write() {
            inner.latest_uniform = Some(uniform);
        }
    }

    pub fn latest_uniform(&self) -> Option<ElementalSurfaceUniform> {
        self.0.read().ok().and_then(|inner| inner.latest_uniform)
    }

    fn bind_resources(
        &self,
        uniform_buffer: Buffer,
        field_texture: bevy::render::render_resource::Texture,
    ) {
        if let Ok(mut inner) = self.0.write() {
            inner.uniform_buffer = Some(uniform_buffer);
            inner.field_texture = Some(field_texture);
        }
    }

    fn uniform_buffer(&self) -> Option<Buffer> {
        self.0
            .read()
            .ok()
            .and_then(|inner| inner.uniform_buffer.clone())
    }

    pub fn field_texture_ready(&self) -> bool {
        self.0
            .read()
            .is_ok_and(|inner| inner.field_texture.is_some())
    }

    fn field_texture(&self) -> Option<bevy::render::render_resource::Texture> {
        self.0
            .read()
            .ok()
            .and_then(|inner| inner.field_texture.clone())
    }
}

#[derive(Resource, Default)]
pub struct ElementalSurfacePendingWrites {
    uniform_updates: Vec<(ElementalSurfaceLiveSlot, ElementalSurfaceUniform)>,
    tex_updates: Vec<(ElementalSurfaceLiveSlot, FieldTexSubRectUpload)>,
}

impl ElementalSurfacePendingWrites {
    pub fn push_uniform(
        &mut self,
        slot: &ElementalSurfaceLiveSlot,
        uniform: ElementalSurfaceUniform,
    ) {
        slot.stage_uniform(uniform);
        self.uniform_updates.push((slot.clone(), uniform));
    }

    pub fn push_tex_rect(
        &mut self,
        slot: &ElementalSurfaceLiveSlot,
        upload: FieldTexSubRectUpload,
    ) {
        if upload.width == 0 || upload.height == 0 {
            return;
        }
        self.tex_updates.push((slot.clone(), upload));
    }

    pub fn clear(&mut self) {
        self.uniform_updates.clear();
        self.tex_updates.clear();
    }
}

#[derive(Resource, Default)]
struct ExtractedSurfaceWrites {
    uniform_updates: Vec<(ElementalSurfaceLiveSlot, ElementalSurfaceUniform)>,
    tex_updates: Vec<(ElementalSurfaceLiveSlot, FieldTexSubRectUpload)>,
}

fn clear_pending_surface_writes(mut pending: ResMut<ElementalSurfacePendingWrites>) {
    pending.clear();
}

fn extract_surface_live_writes(
    pending: Extract<Option<Res<ElementalSurfacePendingWrites>>>,
    mut extracted: ResMut<ExtractedSurfaceWrites>,
) {
    extracted.uniform_updates.clear();
    extracted.tex_updates.clear();
    if let Some(pending) = pending.as_ref() {
        extracted
            .uniform_updates
            .extend(pending.uniform_updates.iter().cloned());
        extracted
            .tex_updates
            .extend(pending.tex_updates.iter().cloned());
    }
}

fn flush_surface_live_writes(
    extracted: Res<ExtractedSurfaceWrites>,
    queue: Res<RenderQueue>,
    mut scratch: Local<Vec<u8>>,
) {
    for (slot, uniform) in &extracted.uniform_updates {
        let Some(buffer) = slot.uniform_buffer() else {
            continue;
        };
        scratch.clear();
        let mut writer = encase::UniformBuffer::new(std::mem::take(&mut *scratch));
        if writer.write(uniform).is_ok() {
            let bytes = writer.into_inner();
            queue.write_buffer(&buffer, 0, &bytes);
            *scratch = bytes;
        }
    }

    for (slot, upload) in &extracted.tex_updates {
        let Some(texture) = slot.field_texture() else {
            continue;
        };
        let expected = (upload.width * upload.height * 4) as usize;
        if upload.rgba_bytes.len() < expected
            || upload.x + upload.width > SURFACE_FIELD_TEX_SIZE
            || upload.y + upload.height > SURFACE_FIELD_TEX_SIZE
        {
            continue;
        }
        queue.write_texture(
            TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: Origin3d {
                    x: upload.x,
                    y: upload.y,
                    z: 0,
                },
                aspect: TextureAspect::All,
            },
            &upload.rgba_bytes[..expected],
            TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(upload.width * 4),
                rows_per_image: Some(upload.height),
            },
            Extent3d {
                width: upload.width,
                height: upload.height,
                depth_or_array_layers: 1,
            },
        );
    }
}

/// Creates a blank 256×256 `Rgba8Unorm` linear-filtered clamp-to-edge field texture.
pub fn create_surface_field_image() -> Image {
    let mut image = Image::new_fill(
        Extent3d {
            width: SURFACE_FIELD_TEX_SIZE,
            height: SURFACE_FIELD_TEX_SIZE,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        &[0, 0, 0, 0],
        TextureFormat::Rgba8Unorm,
        RenderAssetUsages::default(),
    );
    image.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor {
        address_mode_u: ImageAddressMode::ClampToEdge,
        address_mode_v: ImageAddressMode::ClampToEdge,
        address_mode_w: ImageAddressMode::ClampToEdge,
        mag_filter: ImageFilterMode::Linear,
        min_filter: ImageFilterMode::Linear,
        mipmap_filter: ImageFilterMode::Nearest,
        ..default()
    });
    image
}

#[derive(Asset, TypePath, Debug, Clone)]
pub struct ElementalSurfaceMaterial {
    pub uniform: ElementalSurfaceUniform,
    pub field_tex: Handle<Image>,
    pub fbm_tex: Handle<Image>,
    pub voronoi_tex: Handle<Image>,
    pub live_slot: Option<ElementalSurfaceLiveSlot>,
}

impl AsBindGroup for ElementalSurfaceMaterial {
    type Data = ();
    type Param = (SRes<RenderAssets<GpuImage>>, SRes<VfxDeviceFeatures>);

    fn label() -> &'static str {
        "ElementalSurfaceMaterial"
    }

    fn bind_group_data(&self) -> Self::Data {}

    fn build_bind_group(
        &self,
        _layout: &BindGroupLayout,
        render_device: &RenderDevice,
        (images, features): &mut SystemParamItem<'_, '_, Self::Param>,
        _force_no_bindless: bool,
        builder: &mut BindGroupBuilder,
    ) -> Result<(), AsBindGroupError> {
        let bindings = &mut builder.binding_resources;
        let mut field_gpu_tex = None;
        for (binding, handle, is_field) in [
            (1, &self.field_tex, true),
            (3, &self.fbm_tex, false),
            (5, &self.voronoi_tex, false),
        ] {
            let image = images
                .get(handle)
                .ok_or(AsBindGroupError::RetryNextUpdate)?;
            let sample_type = image
                .texture_descriptor
                .format
                .sample_type(None, Some(features.0));
            if sample_type != Some(TextureSampleType::Float { filterable: true }) {
                return Err(AsBindGroupError::InvalidSamplerType(
                    binding + 1,
                    format!("{sample_type:?}"),
                    "Float { filterable: true }".into(),
                ));
            }
            if is_field {
                field_gpu_tex = Some(image.texture.clone());
            }
            bindings.push((
                binding,
                UnpreparedBindingResource::TextureView(
                    TextureViewDimension::D2,
                    image.texture_view.clone(),
                ),
            ));
            bindings.push((
                binding + 1,
                UnpreparedBindingResource::Sampler(
                    SamplerBindingType::Filtering,
                    image.sampler.clone(),
                ),
            ));
        }

        let initial_uniform = self
            .live_slot
            .as_ref()
            .and_then(ElementalSurfaceLiveSlot::latest_uniform)
            .unwrap_or(self.uniform);
        let mut uniform = encase::UniformBuffer::new(Vec::new());
        uniform.write(&initial_uniform).unwrap();
        let buffer = render_device.create_buffer_with_data(&BufferInitDescriptor {
            label: Some("ElementalSurfaceUniformBuffer"),
            usage: BufferUsages::COPY_DST | BufferUsages::UNIFORM,
            contents: uniform.as_ref(),
        });
        if let (Some(slot), Some(field_tex)) = (&self.live_slot, field_gpu_tex) {
            slot.bind_resources(buffer.clone(), field_tex);
        }
        bindings.push((0, UnpreparedBindingResource::Buffer(buffer)));
        Ok(())
    }

    fn bind_group_layout_entries(
        _render_device: &RenderDevice,
        _force_no_bindless: bool,
    ) -> Vec<BindGroupLayoutEntry> {
        let texture = texture_2d(TextureSampleType::Float { filterable: true });
        let sampler = sampler(SamplerBindingType::Filtering);
        BindGroupLayoutEntries::sequential(
            ShaderStages::FRAGMENT,
            (
                uniform_buffer::<ElementalSurfaceUniform>(false),
                texture,
                sampler,
                texture,
                sampler,
                texture,
                sampler,
            ),
        )
        .to_vec()
    }
}

impl Material for ElementalSurfaceMaterial {
    fn fragment_shader() -> ShaderRef {
        "embedded://dojo_render/shaders/elemental_surface.wesl".into()
    }

    fn alpha_mode(&self) -> AlphaMode {
        AlphaMode::Premultiplied
    }

    fn specialize(
        _pipeline: &MaterialPipeline,
        descriptor: &mut RenderPipelineDescriptor,
        _layout: &MeshVertexBufferLayoutRef,
        _key: MaterialPipelineKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        descriptor.primitive.cull_mode = None;
        if let Some(ref mut ds) = descriptor.depth_stencil {
            ds.depth_write_enabled = Some(false);
        }
        if let Some(ref mut frag) = descriptor.fragment {
            for target in frag.targets.iter_mut().flatten() {
                target.blend = Some(BlendState {
                    color: BlendComponent {
                        src_factor: BlendFactor::One,
                        dst_factor: BlendFactor::OneMinusSrcAlpha,
                        operation: BlendOperation::Add,
                    },
                    alpha: BlendComponent {
                        src_factor: BlendFactor::One,
                        dst_factor: BlendFactor::OneMinusSrcAlpha,
                        operation: BlendOperation::Add,
                    },
                });
            }
        }
        Ok(())
    }
}

/// Bucketed quad mesh for terrain-conforming elemental surface patches (1 Draw Call).
/// Quantizes quad slots into power-of-two buckets with hysteresis to prevent GPU slab churn.
#[inline]
fn bucketed_quad_slots(prev_slots: usize, active_count: usize) -> usize {
    if active_count == 0 {
        return 0;
    }
    let min_b = 32usize;
    let target = active_count.max(min_b).next_power_of_two();
    if prev_slots >= active_count && prev_slots >= min_b {
        if prev_slots <= min_b * 2 || active_count * 4 > prev_slots {
            return prev_slots;
        }
    }
    target
}

pub fn create_surface_patch_mesh(capacity_quads: usize) -> Mesh {
    let v_cap = capacity_quads * 4;
    let i_cap = capacity_quads * 6;
    Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::default(),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_POSITION,
        Vec::<[f32; 3]>::with_capacity(v_cap),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_NORMAL,
        Vec::<[f32; 3]>::with_capacity(v_cap),
    )
    .with_inserted_attribute(Mesh::ATTRIBUTE_UV_0, Vec::<[f32; 2]>::with_capacity(v_cap))
    .with_inserted_attribute(Mesh::ATTRIBUTE_COLOR, Vec::<[f32; 4]>::with_capacity(v_cap))
    .with_inserted_indices(Indices::U32(Vec::with_capacity(i_cap)))
}

const QUAD_INDICES: [u32; 6] = [0, 2, 1, 0, 3, 2];

pub struct SurfacePatchMeshWriter<'a> {
    positions: &'a mut Vec<[f32; 3]>,
    normals: &'a mut Vec<[f32; 3]>,
    uvs: &'a mut Vec<[f32; 2]>,
    colors: &'a mut Vec<[f32; 4]>,
    min: Vec3,
    max: Vec3,
}

impl<'a> SurfacePatchMeshWriter<'a> {
    pub fn new(mesh: &'a mut Mesh, quad_count: usize) -> Self {
        let Some(Indices::U32(indices)) = mesh.indices_mut() else {
            unreachable!("surface patch mesh requires u32 indices");
        };
        let prev_slots = indices.len() / 6;
        let padded_slots = bucketed_quad_slots(prev_slots, quad_count);
        let active_i = 6 * quad_count;
        let total_i = 6 * padded_slots;
        let total_v = 4 * padded_slots;

        indices.resize(total_i, 0);
        for i in 0..quad_count {
            let base = 6 * i;
            let v0 = 4 * i as u32;
            if indices[base] != v0 || indices[base + 1] != v0 + 2 {
                for (k, corner) in QUAD_INDICES.into_iter().enumerate() {
                    indices[base + k] = v0 + corner;
                }
            }
        }
        if total_i > active_i {
            indices[active_i..total_i].fill(0);
        }

        let (mut positions, mut normals, mut uvs, mut colors) = (None, None, None, None);
        for (attr, data) in mesh.attributes_mut() {
            match data {
                VertexAttributeValues::Float32x2(v) => {
                    v.resize(total_v, [0.0; 2]);
                    uvs = Some(v);
                }
                VertexAttributeValues::Float32x3(v) => {
                    v.resize(total_v, [0.0; 3]);
                    if attr.id == Mesh::ATTRIBUTE_POSITION.id {
                        positions = Some(v);
                    } else {
                        normals = Some(v);
                    }
                }
                VertexAttributeValues::Float32x4(v) => {
                    v.resize(total_v, [0.0; 4]);
                    colors = Some(v);
                }
                _ => unreachable!("unexpected surface patch attribute"),
            }
        }
        Self {
            positions: positions.unwrap(),
            normals: normals.unwrap(),
            uvs: uvs.unwrap(),
            colors: colors.unwrap(),
            min: Vec3::splat(f32::INFINITY),
            max: Vec3::splat(f32::NEG_INFINITY),
        }
    }

    /// Writes one ground-conforming cell quad centered at `(cx, cy, cz)` with cell width `size`,
    /// tilted along `normal`, lifted slightly along `normal` to prevent Z-fighting.
    /// `reaction_flags` is `[thermo_electric, cryo_poison, superconduct, spread_front]`.
    pub fn write_cell(
        &mut self,
        index: usize,
        cx: f32,
        cy: f32,
        cz: f32,
        size: f32,
        normal: Vec3,
        reaction_flags: [f32; 4],
    ) {
        let half = size * 0.5;
        let lift = 0.024;
        let ny = normal.y.max(0.25);
        // Project corner offsets onto the local tangent plane `dot(n, p - center) = 0`.
        let corners = [
            (-half, -half, [0.0, 0.0]),
            (half, -half, [1.0, 0.0]),
            (half, half, [1.0, 1.0]),
            (-half, half, [0.0, 1.0]),
        ];
        let n_arr = normal.to_array();
        for (k, (dx, dz, uv)) in corners.into_iter().enumerate() {
            let dy = -(normal.x * dx + normal.z * dz) / ny;
            let p = Vec3::new(
                cx + dx + normal.x * lift,
                cy + dy + normal.y * lift,
                cz + dz + normal.z * lift,
            );
            self.min = self.min.min(p);
            self.max = self.max.max(p);
            let vi = index * 4 + k;
            self.positions[vi] = p.to_array();
            self.normals[vi] = n_arr;
            self.uvs[vi] = uv;
            self.colors[vi] = reaction_flags;
        }
    }

    pub fn bounds(&self) -> Option<Aabb> {
        if !self.min.is_finite() || !self.max.is_finite() {
            return None;
        }
        Some(Aabb::from_min_max(
            self.min - Vec3::splat(0.1),
            self.max + Vec3::splat(0.1),
        ))
    }
}

pub struct ElementalSurfacePlugin;

impl Plugin for ElementalSurfacePlugin {
    fn build(&self, app: &mut App) {
        crate::register_embedded_shader(
            app,
            "shaders/elemental_surface.wesl",
            include_bytes!("shaders/elemental_surface.wesl"),
        );
        app.init_resource::<ElementalSurfacePendingWrites>()
            .add_plugins(MaterialPlugin::<ElementalSurfaceMaterial>::default())
            .add_systems(First, clear_pending_surface_writes);

        if let Some(render_app) = app.get_sub_app_mut(RenderApp) {
            render_app
                .init_resource::<ExtractedSurfaceWrites>()
                .add_systems(ExtractSchedule, extract_surface_live_writes)
                .add_systems(
                    Render,
                    flush_surface_live_writes.in_set(RenderSystems::PrepareResources),
                );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bucketed_surface_patch_writer_reuses_slots_and_computes_bounds() {
        let mut mesh = create_surface_patch_mesh(0);
        {
            let mut w = SurfacePatchMeshWriter::new(&mut mesh, 10);
            for i in 0..10 {
                w.write_cell(
                    i,
                    i as f32 * 0.4,
                    0.0,
                    0.0,
                    0.4,
                    Vec3::Y,
                    [1.0, 0.0, 0.0, 0.0],
                );
            }
            let aabb = w.bounds().expect("valid bounds");
            assert!(aabb.max().x > 3.5);
        }
        let len_after_10 = mesh.indices().unwrap().len();
        assert_eq!(len_after_10, 32 * 6);

        // Fluctuating within [9..32] keeps the exact GPU index buffer size.
        {
            let mut w = SurfacePatchMeshWriter::new(&mut mesh, 18);
            for i in 0..18 {
                w.write_cell(i, 0.0, 0.0, i as f32 * 0.4, 0.4, Vec3::Y, [0.0; 4]);
            }
        }
        assert_eq!(mesh.indices().unwrap().len(), 32 * 6);

        // Clearing to 0 empties indices cleanly.
        let _ = SurfacePatchMeshWriter::new(&mut mesh, 0);
        assert_eq!(mesh.indices().unwrap().len(), 0);
    }
}
