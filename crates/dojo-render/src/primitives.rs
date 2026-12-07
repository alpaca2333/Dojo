use bevy::{
    image::{ImageAddressMode, ImageFilterMode, ImageSampler, ImageSamplerDescriptor},
    prelude::*,
    render::{
        render_asset::RenderAssetUsages,
        render_resource::{Extent3d, TextureDimension, TextureFormat},
    },
};
use dojo_schema::{parse_hex_color_srgb, ComponentDoc};

/// Generates a crisp repeating metric-grid albedo texture for `primitiveMesh` with `shape = "metricGrid"`
/// matching Three.js `DojoWorld.ts` cool slate floor (`#8b939e`) + 1m minor (`#7d8694`) + 5m major (`#6b7482`) lines.
pub fn create_metric_grid_texture(
    base_hex: &str,
    tile_pixels: u32,
    sub_divisions: u32,
) -> Image {
    let base = parse_hex_color_srgb(base_hex, [0.545, 0.576, 0.620]);
    let br = base[0] * 255.0;
    let bg = base[1] * 255.0;
    let bb = base[2] * 255.0;

    let size = tile_pixels.max(128);
    let sub = sub_divisions.max(1);
    let cell = (size as f32) / (sub as f32);
    let mut data = vec![255u8; (size * size * 4) as usize];

    for y in 0..size {
        for x in 0..size {
            let idx = ((y * size + x) * 4) as usize;
            let fx = x as f32;
            let fy = y as f32;

            // Distance to major 5m border (edges of tile)
            let d_major_x = fx.min((size - 1 - x) as f32);
            let d_major_y = fy.min((size - 1 - y) as f32);
            let d_major = d_major_x.min(d_major_y);

            // Distance to nearest 1m minor grid line
            let mod_x = (fx % cell).min(cell - (fx % cell));
            let mod_y = (fy % cell).min(cell - (fy % cell));
            let d_minor = mod_x.min(mod_y);

            let major_cov = (1.0 - ((d_major - 1.0) / 1.5).clamp(0.0, 1.0)).clamp(0.0, 1.0);
            let minor_cov = (1.0 - ((d_minor - 0.5) / 1.1).clamp(0.0, 1.0)).clamp(0.0, 1.0);

            // Keep surface clean, cool, and crisp like Three.js GridHelper over #8b939e PlaneGeometry
            let mut mul = 1.0_f32;
            mul = mul * (1.0 - minor_cov * 0.11);
            mul = mul * (1.0 - major_cov * 0.24);

            data[idx] = (br * mul).clamp(0.0, 255.0) as u8;
            data[idx + 1] = (bg * mul).clamp(0.0, 255.0) as u8;
            data[idx + 2] = (bb * mul).clamp(0.0, 255.0) as u8;
            data[idx + 3] = 255;
        }
    }

    let mut image = Image::new(
        Extent3d {
            width: size,
            height: size,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        data,
        TextureFormat::Rgba8UnormSrgb,
        RenderAssetUsages::RENDER_WORLD,
    );
    image.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor {
        address_mode_u: ImageAddressMode::Repeat,
        address_mode_v: ImageAddressMode::Repeat,
        mag_filter: ImageFilterMode::Linear,
        min_filter: ImageFilterMode::Linear,
        mipmap_filter: ImageFilterMode::Linear,
        anisotropy_clamp: 8,
        ..default()
    });
    image
}

/// Builds a Bevy `Mesh` matching Dojo's `primitiveMesh` component definition.
pub fn build_primitive_mesh(comp: &ComponentDoc) -> Mesh {
    let shape = comp.prop_str("shape").unwrap_or("box");
    let size = comp.prop_vec3("size", [1.0, 1.0, 1.0]);
    let radius = comp.prop_f32("radius", 0.5);
    let height = comp.prop_f32("height", 1.0);

    match shape {
        "plane" => Plane3d::default()
            .mesh()
            .size(size[0].max(0.01), size[2].max(0.01))
            .build(),
        "cylinder" => Cylinder::new(radius.max(0.01), height.max(0.01)).mesh().build(),
        "sphere" => Sphere::new(radius.max(0.01)).mesh().uv(32, 18),
        "capsule" => {
            let cyl_len = (height - 2.0 * radius).max(0.01);
            Capsule3d::new(radius.max(0.01), cyl_len).mesh().build()
        }
        "metricGrid" => {
            let mut mesh = Cuboid::new(size[0].max(0.01), size[1].max(0.01), size[2].max(0.01))
                .mesh()
                .build();
            let major_divs = comp.prop_f32("majorDivisions", 12.0).max(1.0);
            let span = size[0].max(size[2]).max(1.0);
            let major_step = (span / major_divs).max(0.5);
            let repeat_x = (size[0] / major_step).max(1.0);
            let repeat_z = (size[2] / major_step).max(1.0);
            if let Some(bevy::render::mesh::VertexAttributeValues::Float32x2(uvs)) =
                mesh.attribute_mut(Mesh::ATTRIBUTE_UV_0)
            {
                for uv in uvs.iter_mut() {
                    uv[0] *= repeat_x;
                    uv[1] *= repeat_z;
                }
            }
            mesh
        }
        _ => Cuboid::new(size[0].max(0.01), size[1].max(0.01), size[2].max(0.01))
            .mesh()
            .build(),
    }
}
