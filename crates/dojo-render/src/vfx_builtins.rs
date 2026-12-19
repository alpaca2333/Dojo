//! Built-in procedural VFX texture masks, noise textures, and hero meshes (`builtin://mask/*`,
//! `builtin://noise/*`, `builtin://mesh/*`) ported 1:1 from `VfxBuiltinAssets.ts`.

use crate::fire_magic_flame_mask::{FIRE_MAGIC_FLAME_MASK_B64, FIRE_MAGIC_FLAME_MASK_SIZE};
use crate::sword_slash_masks::{
    SWORD_SLASH_20_B64, SWORD_SLASH_EROSION_50_B64, SWORD_SLASH_EROSION_59_B64,
    SWORD_SLASH_MASK_SIZE,
};
use bevy::{
    asset::RenderAssetUsages,
    image::{
        CompressedImageFormats, ImageAddressMode, ImageFilterMode, ImageSampler,
        ImageSamplerDescriptor, ImageType,
    },
    mesh::{Indices, PrimitiveTopology},
    prelude::*,
    render::render_resource::{Extent3d, TextureDimension, TextureFormat},
};
use std::collections::HashMap;
use std::f32::consts::{PI, TAU};

#[derive(Resource, Default)]
pub struct VfxBuiltinAssets {
    textures: HashMap<String, Handle<Image>>,
    meshes: HashMap<String, Handle<Mesh>>,
    white_tex: Option<Handle<Image>>,
    prewarmed: bool,
}

const PREWARM_TEXTURE_URIS: &[&str] = &[
    "builtin://mask/radialHard",
    "builtin://mask/radialSoft",
    "builtin://mask/radialGlowStepped",
    "builtin://mask/ring",
    "builtin://mask/slashStreak",
    "builtin://mask/windRibbon",
    "builtin://mask/impactBurst",
    "builtin://mask/blastBloom",
    "builtin://mask/flarePocket",
    "builtin://mask/sootBillow",
    "builtin://mask/inkFlare",
    "builtin://mask/pressureWake",
    "builtin://mask/hazardDial",
    "builtin://mask/sparkDiamond",
    "builtin://mask/star4",
    "builtin://mask/smokeBlob",
    "builtin://mask/fireBlob",
    "builtin://mask/swordSlash20",
    "builtin://noise/swordSlashErosion59",
    "builtin://noise/swordSlashErosion50",
    "builtin://mask/axialRamp",
    "builtin://mask/vortexSwirl",
    "builtin://mask/radialBurstRays",
    "builtin://mask/lightningBeam",
    "builtin://noise/perlin",
    "builtin://noise/fbm",
    "builtin://noise/voronoi",
    "builtin://noise/surfaceRock",
    "builtin://noise/cellular",
];

const PREWARM_MESH_URIS: &[&str] = &[
    "builtin://mesh/quad",
    "builtin://mesh/slashArc",
    "builtin://mesh/swordSlashStraight",
    "builtin://mesh/swordSlash180",
    "builtin://mesh/swordSlash270",
    "builtin://mesh/windCrescent",
    "builtin://mesh/vortexDisc",
    "builtin://mesh/projectileBullet",
    "builtin://mesh/ringFlat",
    "builtin://mesh/hemisphere",
    "builtin://mesh/icosphere",
    "builtin://mesh/cylinderOpen",
    "builtin://mesh/coneOpen",
    "builtin://mesh/crossedPlanes",
];

impl VfxBuiltinAssets {
    /// Pre-generates all built-in procedural VFX textures and meshes once (e.g. during
    /// startup / PIE warm-up) so first-cast combat VFX never hitch the main thread with
    /// synchronous 256×256 FBM/Voronoi CPU texture synthesis.
    pub fn prewarm_all(&mut self, images: &mut Assets<Image>, meshes: &mut Assets<Mesh>) {
        if self.prewarmed {
            return;
        }
        self.prewarmed = true;
        let _ = self.white_texture(images);
        for &uri in PREWARM_TEXTURE_URIS {
            let _ = self.get_texture(uri, images);
        }
        for &uri in PREWARM_MESH_URIS {
            let _ = self.get_mesh(uri, meshes);
        }
    }

    pub fn white_texture(&mut self, images: &mut Assets<Image>) -> Handle<Image> {
        if let Some(ref h) = self.white_tex {
            return h.clone();
        }
        let img = build_rgba_image(2, true, |_, _| [1.0, 1.0, 1.0, 1.0]);
        let handle = images.add(img);
        self.white_tex = Some(handle.clone());
        handle
    }

    pub fn get_texture(&mut self, uri: &str, images: &mut Assets<Image>) -> Handle<Image> {
        let canonical = canonical_tex_uri(uri);
        if let Some(h) = self.textures.get(canonical) {
            return h.clone();
        }
        let img = generate_builtin_texture(canonical);
        let handle = images.add(img);
        self.textures.insert(canonical.to_string(), handle.clone());
        handle
    }

    pub fn get_mesh(&mut self, uri: &str, meshes: &mut Assets<Mesh>) -> Handle<Mesh> {
        let canonical = canonical_mesh_uri(uri);
        if let Some(h) = self.meshes.get(canonical) {
            return h.clone();
        }
        let mesh = generate_builtin_mesh(canonical);
        let handle = meshes.add(mesh);
        self.meshes.insert(canonical.to_string(), handle.clone());
        handle
    }
}

fn canonical_tex_uri(uri: &str) -> &str {
    match uri.trim() {
        "builtin://mask/softCircle" => "builtin://mask/radialSoft",
        "builtin://mask/hardCircle" => "builtin://mask/radialHard",
        other => other,
    }
}

fn canonical_mesh_uri(uri: &str) -> &str {
    match uri.trim() {
        "builtin://mesh/ring" => "builtin://mesh/ringFlat",
        "builtin://mesh/cylinder" => "builtin://mesh/cylinderOpen",
        "builtin://mesh/sphere" => "builtin://mesh/icosphere",
        "builtin://mesh/cone" => "builtin://mesh/coneOpen",
        other => other,
    }
}

// ==================== Deterministic Periodic Math Helpers ====================

fn hash2_periodic(ix: i32, iy: i32, period: i32, seed: f32) -> f32 {
    let px = ix.rem_euclid(period) as f32;
    let py = iy.rem_euclid(period) as f32;
    let n = (px * 127.1 + py * 311.7 + seed * 74.7).sin() * 43758.545_312_3;
    n - n.floor()
}

fn periodic_value_noise(u: f32, v: f32, freq: i32, seed: f32) -> f32 {
    let f = freq as f32;
    let x = u * f;
    let y = v * f;
    let ix = x.floor() as i32;
    let iy = y.floor() as i32;
    let fx = x - ix as f32;
    let fy = y - iy as f32;
    let sx = fx * fx * (3.0 - 2.0 * fx);
    let sy = fy * fy * (3.0 - 2.0 * fy);

    let a = hash2_periodic(ix, iy, freq, seed);
    let b = hash2_periodic(ix + 1, iy, freq, seed);
    let c = hash2_periodic(ix, iy + 1, freq, seed);
    let d = hash2_periodic(ix + 1, iy + 1, freq, seed);

    (a * (1.0 - sx) + b * sx) * (1.0 - sy) + (c * (1.0 - sx) + d * sx) * sy
}

fn periodic_fbm(u: f32, v: f32, base_freq: i32, seed: f32) -> f32 {
    let mut sum = 0.0_f32;
    let mut amp = 0.52_f32;
    let mut norm = 0.0_f32;
    let mut freq = base_freq;
    for oct in 0..4 {
        sum += periodic_value_noise(u, v, freq, seed + oct as f32 * 19.3) * amp;
        norm += amp;
        amp *= 0.5;
        freq *= 2;
    }
    sum / norm
}

fn periodic_voronoi(u: f32, v: f32, cells: i32, seed: f32) -> (f32, f32) {
    let cf = cells as f32;
    let x = u * cf;
    let y = v * cf;
    let ix = x.floor() as i32;
    let iy = y.floor() as i32;
    let mut f1 = 1e9_f32;
    let mut f2 = 1e9_f32;

    for dy in -1..=1 {
        for dx in -1..=1 {
            let cx = ix + dx;
            let cy = iy + dy;
            let rx = hash2_periodic(cx, cy, cells, seed);
            let ry = hash2_periodic(cx, cy, cells, seed + 57.1);
            let px = cx as f32 + rx - x;
            let py = cy as f32 + ry - y;
            let dist = (px * px + py * py).sqrt();
            if dist < f1 {
                f2 = f1;
                f1 = dist;
            } else if dist < f2 {
                f2 = dist;
            }
        }
    }
    (f1, f2)
}

fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0).max(1e-6)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn build_rgba_image(size: u32, wrap_repeat: bool, eval: impl Fn(f32, f32) -> [f32; 4]) -> Image {
    build_rgba_image_uv(size, wrap_repeat, wrap_repeat, eval)
}

fn build_rgba_image_uv(
    size: u32,
    wrap_u: bool,
    wrap_v: bool,
    eval: impl Fn(f32, f32) -> [f32; 4],
) -> Image {
    let mut data = vec![0u8; (size * size * 4) as usize];
    let inv = 1.0 / size as f32;
    for y in 0..size {
        let v = (y as f32 + 0.5) * inv;
        for x in 0..size {
            let u = (x as f32 + 0.5) * inv;
            let [r, g, b, a] = eval(u, v);
            let idx = ((y * size + x) * 4) as usize;
            data[idx] = (r.clamp(0.0, 1.0) * 255.0).round() as u8;
            data[idx + 1] = (g.clamp(0.0, 1.0) * 255.0).round() as u8;
            data[idx + 2] = (b.clamp(0.0, 1.0) * 255.0).round() as u8;
            data[idx + 3] = (a.clamp(0.0, 1.0) * 255.0).round() as u8;
        }
    }

    let mut img = Image::new(
        Extent3d {
            width: size,
            height: size,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        data,
        TextureFormat::Rgba8Unorm,
        RenderAssetUsages::default(),
    );
    let addr = |rep: bool| {
        if rep {
            ImageAddressMode::Repeat
        } else {
            ImageAddressMode::ClampToEdge
        }
    };
    img.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor {
        address_mode_u: addr(wrap_u),
        address_mode_v: addr(wrap_v),
        mag_filter: ImageFilterMode::Linear,
        min_filter: ImageFilterMode::Linear,
        mipmap_filter: ImageFilterMode::Linear,
        ..default()
    });
    img
}

// Offline volume projection. RGB holds linear heat or illumination, not sRGB
// paint, and alpha is independent optical coverage for the premultiplied shader.
fn volume_mask(bytes: &[u8]) -> Image {
    Image::from_buffer(
        bytes,
        ImageType::Extension("png"),
        CompressedImageFormats::NONE,
        false,
        ImageSampler::linear(),
        RenderAssetUsages::default(),
    )
    .expect("valid embedded volume mask")
}

fn generate_builtin_texture(uri: &str) -> Image {
    const SIZE: u32 = 128;
    match uri {
        "builtin://mask/blastBloom" => volume_mask(include_bytes!("../textures/blast-bloom.png")),
        "builtin://mask/flarePocket" => volume_mask(include_bytes!("../textures/flare-pocket.png")),
        "builtin://mask/sootBillow" => volume_mask(include_bytes!("../textures/soot-billow.png")),
        "builtin://mask/inkFlare" => build_rgba_image(256, false, |u, v| {
            let p = Vec2::new(u, v) * 2.0 - Vec2::ONE;
            let r = p.length();
            let t = (p.y.atan2(p.x) / TAU + 0.5) * 17.0;
            let i = t.floor() as i32;
            let reach = 0.40 + 0.54 * hash2_periodic(i, 0, 17, 17.7);
            let axis = 0.29 + 0.42 * hash2_periodic(i, 1, 17, 3.4);
            let d = (t.fract() - axis).abs();
            let tooth = (1.0 - d / axis.min(1.0 - axis)).max(0.0);
            let edge = 0.11 + (reach - 0.11) * tooth.powf(3.7);
            let ray = 1.0 - smoothstep(0.24, 1.0, r / edge);
            let flare = (-p.y.abs() * 56.0 - p.x.abs() * 2.7).exp();
            let halo = (-r * r * 20.0).exp();
            let l = (ray + halo + flare).min(1.0);
            let a = (ray + halo * 0.55 + flare).min(1.0) * (1.0 - smoothstep(0.81, 0.96, r));
            [l, l, l, a]
        }),
        "builtin://mask/pressureWake" => build_rgba_image(256, false, |u, v| {
            let p = Vec2::new(u, v) * 2.0 - Vec2::ONE;
            let a = p.y.atan2(p.x);
            let n = periodic_fbm(u, v, 9, 29.0) - 0.5;
            // A narrow compression ridge followed by a broader turbulent wake.
            let r = p.length() + 0.086 * n + 0.012 * (7.0 * a).sin();
            let arc = (a * 5.0 + r * 13.0 + (3.0 * a).sin()).cos();
            let d = r - 0.79;
            let front = (-d.abs() * 54.0).exp();
            let ripple = (-(d + 0.055 + n * 0.08).abs() * 63.0).exp();
            let dust = smoothstep(-0.16, 0.25, n) * (-((d + 0.085) * 8.0).powi(2)).exp();
            let gust = smoothstep(-0.89, 0.66, arc + 1.8 * n);
            let opacity = (front + 0.55 * ripple + 0.45 * dust) * (0.15 + 0.85 * gust);
            let l = (0.22 + 0.68 * front + 0.43 * ripple + 0.44 * n).clamp(0.0, 1.0);
            [l, l, l, opacity * (1.0 - smoothstep(0.87, 0.96, p.length()))]
        }),
        "builtin://mask/hazardDial" => build_rgba_image(256, false, |u, v| {
            let p = Vec2::new(u, v) * 2.0 - Vec2::ONE;
            let r = p.length();
            let a = p.y.atan2(p.x) / TAU;
            let stripe = ((a * 36.0 + r * 2.1).rem_euclid(1.0) - 0.5).abs();
            let tick = (1.0 - smoothstep(0.26, 0.32, stripe))
                * (1.0 - smoothstep(0.022, 0.036, (r - 0.827).abs()));
            let line = 1.0 - smoothstep(0.007, 0.019, (r - 0.90).abs());
            let l = line.max(0.55 * tick);
            let fill = 0.16 * smoothstep(0.22, 0.90, r) * (1.0 - smoothstep(0.89, 0.91, r));
            [l, l, l, line.max(tick).max(fill)]
        }),
        "builtin://mask/radialHard" => build_rgba_image(SIZE, false, |u, v| {
            let dx = u * 2.0 - 1.0;
            let dy = v * 2.0 - 1.0;
            let r = (dx * dx + dy * dy).sqrt();
            let a = 1.0 - smoothstep(0.76, 0.94, r);
            let core = 1.0 - smoothstep(0.0, 0.72, r);
            let lum = a * (0.45 + 0.55 * core);
            [lum, lum, lum, a]
        }),
        "builtin://mask/lightningBeam" => build_rgba_image(SIZE, false, |u, v| {
            let d = (u * 2.0 - 1.0).abs();
            // Smooth analytical plasma beam across U (0..1) with V axial taper (1.0 at v=0.5, 0.0 at v=0/1).
            let tip = (PI * v.clamp(0.0, 1.0)).sin().max(0.0).powf(1.25);
            let core = (-(d / 0.145).powf(2.1)).exp();
            let halo = (-(d / 0.42).powf(1.45)).exp();
            let bloom = (1.0 - d).max(0.0).powf(2.6);
            let lum = (core * 0.72 + halo * 0.34 + bloom * 0.14).min(1.0) * tip;
            let a = (core * 0.65 + halo * 0.52 + bloom * 0.28).min(1.0) * tip;
            [lum, lum, lum, a]
        }),
        "builtin://mask/radialSoft" => build_rgba_image(SIZE, false, |u, v| {
            let dx = u * 2.0 - 1.0;
            let dy = v * 2.0 - 1.0;
            let r = (dx * dx + dy * dy).sqrt();
            let fall = (1.0 - r).max(0.0);
            let a = fall * fall;
            let core = (-r * r * 5.0).exp();
            let lum = (a * 0.6 + core * 0.65).min(1.0);
            [lum, lum, lum, a]
        }),
        "builtin://mask/radialGlowStepped" => build_rgba_image(SIZE, false, |u, v| {
            let dx = u * 2.0 - 1.0;
            let dy = v * 2.0 - 1.0;
            let r = (dx * dx + dy * dy).sqrt();
            let ang = dy.atan2(dx);
            let ripple = 0.015 * (ang * 7.0 + 0.5).sin()
                + 0.01 * (ang * 13.0 - 0.9).cos()
                + 0.007 * (ang * 19.0 + 1.7).sin();
            let r_eff = (r + ripple).max(0.0);
            let core = (-(r_eff / 0.11).powf(2.2)).exp();
            let halo_outer = 1.0 - smoothstep(0.45, 0.51, r_eff);
            let a = core.max(halo_outer * 0.036).min(1.0);
            [1.0, 1.0, 1.0, a]
        }),
        "builtin://mask/ring" => build_rgba_image(SIZE, false, |u, v| {
            let dx = u * 2.0 - 1.0;
            let dy = v * 2.0 - 1.0;
            let r = (dx * dx + dy * dy).sqrt();
            let outer_cut = 1.0 - smoothstep(0.86, 0.96, r);
            let inner_fade = smoothstep(0.46, 0.82, r);
            let crest = (-((r - 0.82) * 11.0).powi(2)).exp();
            let a = outer_cut * inner_fade;
            let lum = (a * 0.55 + crest * 0.75 * outer_cut).min(1.0);
            [lum, lum, lum, a]
        }),
        "builtin://mask/slashStreak" => build_rgba_image(SIZE, false, |u, v| {
            let along_head = 1.0 - smoothstep(0.82, 0.99, u);
            let along_tail = smoothstep(0.02, 0.58, u);
            let along_env = along_head * along_tail.powf(0.7);
            let outer_edge = 1.0 - smoothstep(0.82, 0.96, v);
            let inner_cut = smoothstep(0.12, 0.66, v);
            let core_band = (-((v - 0.76) * 8.5).powi(2)).exp();
            let streak = 0.72
                + 0.28
                    * periodic_value_noise(u * 0.5, v * 2.5, 8, 11.3)
                    * (0.6 + 0.4 * periodic_value_noise(u * 0.25, v * 5.0, 8, 31.7));
            let a = (along_env * outer_edge * inner_cut * streak).min(1.0);
            let lum =
                (along_env * outer_edge * (inner_cut * 0.45 + core_band * 0.85) * streak).min(1.0);
            [lum, lum, lum, a]
        }),
        "builtin://mask/windRibbon" => build_rgba_image(SIZE, false, |u, v| {
            let along = ((u * u * (1.0 - u) * (1.0 - u) * 18.0).max(0.0).powf(0.85)).min(1.0);
            let cross_t = v.clamp(0.0, 1.0);
            let cross = (PI * cross_t).sin().max(0.0).powf(5.5);
            let flow = 0.62 + 0.38 * periodic_value_noise(u * 0.45, v * 1.2, 6, 9.2);
            let val = (along * cross * flow * 1.45).min(1.0);
            let core = (val * (0.55 + 0.9 * cross)).min(1.0);
            [core, core, core, val]
        }),
        "builtin://mask/impactBurst" => build_rgba_image(256, false, |u, v| {
            let dx = u * 2.0 - 1.0;
            let dy = v * 2.0 - 1.0;
            let r = (dx * dx + dy * dy).sqrt();
            let ang = dy.atan2(dx);
            let ang01 = (ang / TAU + 1.0).rem_euclid(1.0);
            let tri = |x: f32| 1.0 - (x.rem_euclid(1.0) * 2.0 - 1.0).abs();
            let s1 = tri(ang01 * 9.0 + 0.11).powf(1.8);
            let s2 = tri(ang01 * 15.0 + 0.57).powf(2.4);
            let s3 = tri(ang01 * 5.0 + 0.33).powf(1.5);
            let reach = 0.42 + 0.32 * s1 + 0.13 * s2 + 0.12 * s3;
            let falloff = 1.0 - smoothstep(0.20, reach, r);
            let core = 1.0 - smoothstep(0.10, 0.30, r);
            let edge_env = 1.0 - smoothstep(0.84, 0.96, r);
            let a = (core.max(falloff) * edge_env).min(1.0);
            let lum = ((core * 0.92 + falloff * 0.7) * edge_env).min(1.0);
            [lum, lum, lum, a]
        }),
        "builtin://mask/sparkDiamond" => build_rgba_image(SIZE, false, |u, v| {
            let x = (u * 2.0 - 1.0).abs();
            let y = (v * 2.0 - 1.0).abs();
            let d = x + y;
            let r = (x * x + y * y).sqrt();
            let shape = 1.0 - smoothstep(0.55, 0.95, d);
            let core = (-r * r * 12.0).exp();
            let a = (shape * 0.85).max(core).min(1.0);
            let lum = (shape * 0.5 + core * 0.9).min(1.0);
            [lum, lum, lum, a]
        }),
        "builtin://mask/star4" => build_rgba_image(SIZE, false, |u, v| {
            let x = (u * 2.0 - 1.0).abs();
            let y = (v * 2.0 - 1.0).abs();
            let r = (x * x + y * y).sqrt();
            let spike_h = (-y * 14.0).exp() * (1.0 - smoothstep(0.15, 0.98, x));
            let spike_v = (-x * 14.0).exp() * (1.0 - smoothstep(0.15, 0.98, y));
            let core = (-r * r * 16.0).exp();
            let val = (core + (spike_h + spike_v) * 0.85).min(1.0);
            [val, val, val, val]
        }),
        "builtin://mask/smokeBlob" => build_rgba_image(SIZE, false, |u, v| {
            let dx = u * 2.0 - 1.0;
            let dy = v * 2.0 - 1.0;
            let r = (dx * dx + dy * dy).sqrt();
            let ang = dy.atan2(dx);
            let lobe = 0.11 * (ang * 5.0 + 0.4).sin()
                + 0.06 * (ang * 3.0 - 0.8).cos()
                + 0.04 * (ang * 7.0).sin();
            let edge = 0.74 + lobe;
            let a = 1.0 - smoothstep(edge - 0.08, edge + 0.06, r);
            let shade = 0.45 + 0.55 * smoothstep(-0.8, 0.8, -dx * 0.4 + dy * 0.6);
            [shade * a, shade * a, shade * a, a]
        }),
        "builtin://mask/fireBlob" => {
            build_sampled_mask_image(FIRE_MAGIC_FLAME_MASK_SIZE, FIRE_MAGIC_FLAME_MASK_B64, false)
        }
        "builtin://mask/swordSlash20" => {
            build_sampled_mask_image(SWORD_SLASH_MASK_SIZE, SWORD_SLASH_20_B64, false)
        }
        "builtin://noise/swordSlashErosion59" => {
            build_sampled_mask_image(SWORD_SLASH_MASK_SIZE, SWORD_SLASH_EROSION_59_B64, true)
        }
        "builtin://noise/swordSlashErosion50" => {
            build_sampled_mask_image(SWORD_SLASH_MASK_SIZE, SWORD_SLASH_EROSION_50_B64, true)
        }
        "builtin://mask/axialRamp" => build_rgba_image(SIZE, false, |u, v| {
            let base = (1.0 - u).max(0.0).powf(2.35);
            let wisp = 0.82 + 0.18 * periodic_value_noise(u * 0.5, v * 3.0, 6, 4.7);
            let g = (base * wisp).min(1.0);
            [g, g, g, g]
        }),
        "builtin://mask/vortexSwirl" => build_rgba_image_uv(256, true, false, |u, v| {
            let radial_fade = smoothstep(0.03, 0.18, v) * (1.0 - smoothstep(0.62, 0.96, v));
            let swirl = u + 0.85 * (1.0 - v).powf(1.35);
            let arm_primary = (0.5 + 0.5 * (swirl * TAU * 3.0).cos()).powf(2.2);
            let arm_secondary = (0.5 + 0.5 * ((swirl * 1.18 + 0.27) * TAU * 5.0).cos()).powf(3.0);
            let n = periodic_fbm((swirl * 2.0).rem_euclid(1.0), v * 1.8, 6, 17.3);
            let streaks = 0.45 + 0.55 * n;
            let inner_photon = (-((v - 0.16) / 0.085).powi(2)).exp() * 0.92;
            let plasma = (arm_primary * 0.82 + arm_secondary * 0.48) * streaks;
            let val = ((plasma * radial_fade + inner_photon * smoothstep(0.02, 0.10, v)) * 1.15)
                .min(1.0);
            let core = (val * (0.52 + 0.65 * (arm_primary * radial_fade + inner_photon))).min(1.0);
            [core, core, core, val]
        }),
        "builtin://mask/radialBurstRays" => build_rgba_image(256, false, |u, v| {
            let dx = u * 2.0 - 1.0;
            let dy = v * 2.0 - 1.0;
            let r = (dx * dx + dy * dy).sqrt();
            let ang01 = (dy.atan2(dx) / TAU + 1.0).rem_euclid(1.0);
            let spike = |phase: f32, freq: f32, sharp: f32| -> f32 {
                let t = 1.0 - ((ang01 * freq + phase).rem_euclid(1.0) * 2.0 - 1.0).abs();
                t.max(0.0).powf(sharp)
            };
            let p1 = spike(0.13, 16.0, 3.4);
            let p2 = spike(0.41, 24.0, 4.2);
            let p3 = spike(0.77, 9.0, 2.2);
            let reach = (0.36 + 0.42 * p1 + 0.24 * p2 + 0.14 * p3).min(0.95);
            let rays =
                (1.0 - smoothstep(0.12, reach, r)) * (0.28 + 0.72 * p1.max(p2 * 0.85));
            let core = 1.0 - smoothstep(0.05, 0.24, r);
            let hot = (-r * r * 26.0).exp();
            let edge_env = 1.0 - smoothstep(0.84, 0.96, r);
            let a = (core.max(rays) * edge_env).min(1.0);
            let lum = ((hot + core * 0.75 + rays * 0.88) * edge_env).min(1.0);
            [lum, lum, lum, a]
        }),
        "builtin://noise/perlin" => build_rgba_image(SIZE, true, |u, v| {
            let n = periodic_value_noise(u, v, 8, 3.14);
            [n, n, n, 1.0]
        }),
        "builtin://noise/fbm" => build_rgba_image(SIZE, true, |u, v| {
            let n = periodic_fbm(u, v, 4, 7.77);
            [n, n, n, 1.0]
        }),
        "builtin://noise/voronoi" | "builtin://noise/surfaceRock" => {
            // Preserve the grayscale VFX asset. Ground fields also need the distance
            // to the seam in G for variable-width rivers at a second world scale.
            let rock = uri == "builtin://noise/surfaceRock";
            build_rgba_image(SIZE, true, |u, v| {
                let (f1, f2) = periodic_voronoi(u, v, 6, 13.5);
                let val = (f1 * 1.15).min(1.0);
                [val, if rock { f2 - f1 } else { val }, val, 1.0]
            })
        }
        "builtin://noise/cellular" => build_rgba_image(SIZE, true, |u, v| {
            let (f1, f2) = periodic_voronoi(u, v, 6, 21.9);
            let edge = 1.0 - smoothstep(0.0, 0.22, f2 - f1);
            [edge, edge, edge, 1.0]
        }),
        _ => build_rgba_image(4, true, |_, _| [1.0, 1.0, 1.0, 1.0]),
    }
}

// ==================== Procedural Hero Meshes ====================

fn generate_builtin_mesh(uri: &str) -> Mesh {
    match uri {
        "builtin://mesh/slashArc" => build_slash_arc_mesh(),
        "builtin://mesh/swordSlashStraight" => build_sword_slash_straight_mesh(),
        "builtin://mesh/swordSlash180" => build_sword_slash_180_mesh(),
        "builtin://mesh/swordSlash270" => build_sword_slash_270_mesh(),
        "builtin://mesh/windCrescent" => build_wind_crescent_mesh(),
        "builtin://mesh/vortexDisc" => build_vortex_disc_mesh(),
        "builtin://mesh/projectileBullet" => build_projectile_bullet_mesh(),
        "builtin://mesh/ringFlat" => Plane3d::default().mesh().size(2.0, 2.0).build(),
        "builtin://mesh/hemisphere" => build_hemisphere_mesh(1.0, 32, 16),
        "builtin://mesh/icosphere" => Sphere::new(0.65)
            .mesh()
            .ico(3)
            .unwrap_or_else(|_| Sphere::new(0.65).mesh().uv(24, 16)),
        "builtin://mesh/cylinderOpen" => Cylinder::new(0.75, 1.8).mesh().resolution(32).build(),
        "builtin://mesh/coneOpen" => ConicalFrustum {
            radius_top: 0.15,
            radius_bottom: 0.85,
            height: 1.5,
        }
        .mesh()
        .resolution(32)
        .build(),
        "builtin://mesh/crossedPlanes" => build_crossed_planes_mesh(),
        "builtin://mesh/quad" | _ => build_unit_quad_mesh(),
    }
}

fn build_unit_quad_mesh() -> Mesh {
    let positions = vec![
        [-0.5, -0.5, 0.0],
        [0.5, -0.5, 0.0],
        [0.5, 0.5, 0.0],
        [-0.5, 0.5, 0.0],
    ];
    let normals = vec![[0.0, 0.0, 1.0]; 4];
    let uvs = vec![[0.0, 1.0], [1.0, 1.0], [1.0, 0.0], [0.0, 0.0]];
    let indices = vec![0u32, 1, 2, 0, 2, 3];

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, normals);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, uvs);
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

fn build_slash_arc_mesh() -> Mesh {
    let arc_segs = 24usize;
    let radial_segs = 2usize;
    let inner_r = 0.55_f32;
    let outer_r = 1.45_f32;
    let start_angle = -PI * 0.62;
    let end_angle = PI * 0.62;

    let mut positions = Vec::with_capacity((arc_segs + 1) * (radial_segs + 1));
    let mut normals = Vec::with_capacity((arc_segs + 1) * (radial_segs + 1));
    let mut uvs = Vec::with_capacity((arc_segs + 1) * (radial_segs + 1));
    let mut indices = Vec::with_capacity(arc_segs * radial_segs * 6);

    for i in 0..=arc_segs {
        let u = i as f32 / arc_segs as f32;
        let ang = start_angle + (end_angle - start_angle) * u;
        let ca = ang.cos();
        let sa = ang.sin();
        let width_scale = 0.35 + 0.65 * (PI * u).sin();

        for j in 0..=radial_segs {
            let v = j as f32 / radial_segs as f32;
            let r = outer_r - (outer_r - inner_r) * width_scale * (1.0 - v);
            let y = (PI * v).sin() * 0.08 * width_scale;
            positions.push([ca * r, y, sa * r]);
            normals.push([0.0, 1.0, 0.0]);
            uvs.push([u, v]);
        }
    }

    let stride = (radial_segs + 1) as u32;
    for i in 0..arc_segs as u32 {
        for j in 0..radial_segs as u32 {
            let a = i * stride + j;
            let b = (i + 1) * stride + j;
            let c = (i + 1) * stride + (j + 1);
            let d = i * stride + (j + 1);
            indices.extend_from_slice(&[a, b, d, b, c, d]);
        }
    }

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, normals);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, uvs);
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

fn build_wind_crescent_mesh() -> Mesh {
    // Matches VfxBuiltinAssets.ts buildWindCrescentGeometry (~250deg curved cylindrical wind band)
    let arc_segs = 20usize;
    let height_segs = 2usize;
    let radius = 1.0_f32;
    let half_height = 0.145_f32;
    let start_angle = PI * 0.30;
    let end_angle = PI * 1.70;

    let mut positions = Vec::with_capacity((arc_segs + 1) * (height_segs + 1));
    let mut normals = Vec::with_capacity((arc_segs + 1) * (height_segs + 1));
    let mut uvs = Vec::with_capacity((arc_segs + 1) * (height_segs + 1));
    let mut indices = Vec::with_capacity(arc_segs * height_segs * 6);

    for i in 0..=arc_segs {
        let u = i as f32 / arc_segs as f32;
        let ang = start_angle + (end_angle - start_angle) * u;
        let ca = ang.cos();
        let sa = ang.sin();
        let height_env = 0.55 + 0.45 * (PI * u).sin();

        for j in 0..=height_segs {
            let v = j as f32 / height_segs as f32;
            let y = (v * 2.0 - 1.0) * half_height * height_env;
            let r = radius * (1.0 - 0.08 * (v * 2.0 - 1.0).powi(2));
            positions.push([ca * r, y, sa * r]);
            normals.push([ca, 0.0, sa]);
            uvs.push([u, v]);
        }
    }

    let stride = (height_segs + 1) as u32;
    for i in 0..arc_segs as u32 {
        for j in 0..height_segs as u32 {
            let a = i * stride + j;
            let b = (i + 1) * stride + j;
            let c = (i + 1) * stride + (j + 1);
            let d = i * stride + (j + 1);
            indices.extend_from_slice(&[a, b, d, b, c, d]);
        }
    }

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, normals);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, uvs);
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

/// Annular gravitational accretion & shockwave funnel disc (165 verts <= 512 MeshBatch cap).
fn build_vortex_disc_mesh() -> Mesh {
    let segs_u = 32usize;
    let segs_v = 4usize;
    let inner_r = 0.44_f32;
    let outer_r = 1.85_f32;
    let dr = outer_r - inner_r;

    let vert_count = (segs_u + 1) * (segs_v + 1);
    let mut positions = Vec::with_capacity(vert_count);
    let mut normals = Vec::with_capacity(vert_count);
    let mut uvs = Vec::with_capacity(vert_count);
    let mut indices = Vec::with_capacity(segs_u * segs_v * 6);

    for iu in 0..=segs_u {
        let u = iu as f32 / segs_u as f32;
        let ang = u * TAU;
        let ca = ang.cos();
        let sa = ang.sin();
        for iv in 0..=segs_v {
            let v = iv as f32 / segs_v as f32;
            let r = inner_r + dr * v;
            let y = -0.14 * (1.0 - v).powi(2);
            let slope = 0.28 * (1.0 - v);
            let n = Vec3::new(-ca * slope, dr, -sa * slope).normalize_or_zero();
            positions.push([ca * r, y, sa * r]);
            normals.push([n.x, n.y, n.z]);
            uvs.push([u, v]);
        }
    }

    let stride = (segs_v + 1) as u32;
    for iu in 0..segs_u as u32 {
        for iv in 0..segs_v as u32 {
            let a = iu * stride + iv;
            let b = (iu + 1) * stride + iv;
            let c = (iu + 1) * stride + (iv + 1);
            let d = iu * stride + (iv + 1);
            indices.extend_from_slice(&[a, b, d, b, c, d]);
        }
    }

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, normals);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, uvs);
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

fn build_hemisphere_mesh(radius: f32, segs_u: usize, segs_v: usize) -> Mesh {
    let mut positions = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut normals = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut uvs = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut indices = Vec::with_capacity(segs_u * segs_v * 6);

    for iv in 0..=segs_v {
        let v = iv as f32 / segs_v as f32;
        let phi = v * PI * 0.5;
        let y = phi.cos();
        let sin_phi = phi.sin();
        for iu in 0..=segs_u {
            let u = iu as f32 / segs_u as f32;
            let theta = u * TAU;
            let x = sin_phi * theta.cos();
            let z = sin_phi * theta.sin();
            positions.push([x * radius, y * radius, z * radius]);
            normals.push([x, y, z]);
            uvs.push([u, v]);
        }
    }

    let stride = (segs_u + 1) as u32;
    for iv in 0..segs_v as u32 {
        for iu in 0..segs_u as u32 {
            let a = iv * stride + iu;
            let b = a + stride;
            let c = b + 1;
            let d = a + 1;
            indices.extend_from_slice(&[a, b, d, b, c, d]);
        }
    }

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, normals);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, uvs);
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

fn build_crossed_planes_mesh() -> Mesh {
    let positions = vec![
        [-0.5, -0.5, 0.0],
        [0.5, -0.5, 0.0],
        [0.5, 0.5, 0.0],
        [-0.5, 0.5, 0.0],
        [0.0, -0.5, -0.5],
        [0.0, -0.5, 0.5],
        [0.0, 0.5, 0.5],
        [0.0, 0.5, -0.5],
    ];
    let normals = vec![
        [0.0, 0.0, 1.0],
        [0.0, 0.0, 1.0],
        [0.0, 0.0, 1.0],
        [0.0, 0.0, 1.0],
        [1.0, 0.0, 0.0],
        [1.0, 0.0, 0.0],
        [1.0, 0.0, 0.0],
        [1.0, 0.0, 0.0],
    ];
    let uvs = vec![
        [0.0, 0.0],
        [1.0, 0.0],
        [1.0, 1.0],
        [0.0, 1.0],
        [0.0, 0.0],
        [1.0, 0.0],
        [1.0, 1.0],
        [0.0, 1.0],
    ];
    let indices = vec![0u32, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7];

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, normals);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, uvs);
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

fn decode_base64(input: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for &b in input.as_bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            _ => continue,
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    out
}

/// Decodes a packed 1-channel base64 mask (e.g. UE `T_VFX_FireMagic_FlameP` or `T_Sword_Slash_20`)
/// into linear RGBA8 with selectable Repeat vs ClampToEdge filtering.
fn build_sampled_mask_image(size: u32, b64: &str, wrap_repeat: bool) -> Image {
    let raw = decode_base64(b64);
    let count = (size * size) as usize;
    let mut data = vec![0u8; count * 4];
    for i in 0..count {
        let v = raw.get(i).copied().unwrap_or(0);
        let o = i * 4;
        data[o] = v;
        data[o + 1] = v;
        data[o + 2] = v;
        data[o + 3] = v;
    }
    let mut img = Image::new(
        Extent3d {
            width: size,
            height: size,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        data,
        TextureFormat::Rgba8Unorm,
        RenderAssetUsages::default(),
    );
    let mode = if wrap_repeat {
        ImageAddressMode::Repeat
    } else {
        ImageAddressMode::ClampToEdge
    };
    img.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor {
        address_mode_u: mode,
        address_mode_v: mode,
        mag_filter: ImageFilterMode::Linear,
        min_filter: ImageFilterMode::Linear,
        mipmap_filter: ImageFilterMode::Linear,
        ..default()
    });
    img
}

/// Ported 1:1 from UE `SM_Sword_Slash_Straight` bounds (`X[-255.6,255.6] Y[-155.0,4.5] Z[-34.4,34.4] cm`
/// -> Dojo meters `(X_ue, Z_ue, Y_ue)/100`). 165 vertices (<= 512 MeshBatch cap).
fn build_sword_slash_straight_mesh() -> Mesh {
    let segs_u = 32usize;
    let segs_v = 4usize;
    let mut positions = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut normals = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut uvs = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut indices = Vec::with_capacity(segs_u * segs_v * 6);

    for iu in 0..=segs_u {
        let u = iu as f32 / segs_u as f32;
        let x = -2.556 + 5.112 * u;
        let arc_z = 0.08 * (PI * u).sin();
        let width_taper = 0.06 + 0.94 * (PI * u).sin().max(0.0).powf(0.45);
        for iv in 0..=segs_v {
            let v = iv as f32 / segs_v as f32;
            let z = 0.045 - 1.595 * width_taper * v + arc_z * (1.0 - v * 0.4);
            let y = (0.5 - v) * 0.56 * width_taper + 0.064 * (PI * u).sin();
            positions.push([x, y, z]);
            normals.push([0.0, 1.0, 0.0]);
            uvs.push([u, v]);
        }
    }

    let stride = (segs_v + 1) as u32;
    for iu in 0..segs_u as u32 {
        for iv in 0..segs_v as u32 {
            let a = iu * stride + iv;
            let b = (iu + 1) * stride + iv;
            let c = (iu + 1) * stride + (iv + 1);
            let d = iu * stride + (iv + 1);
            indices.extend_from_slice(&[a, b, d, b, c, d]);
        }
    }

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, normals);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, uvs);
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

/// Ported 1:1 from UE `SM_Sword_Slash_180` bounds (`X[-347.8,347.8] Y[-143.6,203.7] Z[-59.7,59.7] cm`
/// -> Dojo meters `(X_ue, Z_ue, Y_ue)/100`). 165 vertices (<= 512 MeshBatch cap).
fn build_sword_slash_180_mesh() -> Mesh {
    let segs_u = 32usize;
    let segs_v = 4usize;
    let r_outer = 3.478_f32;
    let center_z = -1.436_f32;
    let mut positions = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut normals = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut uvs = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut indices = Vec::with_capacity(segs_u * segs_v * 6);

    for iu in 0..=segs_u {
        let u = iu as f32 / segs_u as f32;
        let ang = PI * (1.0 - u);
        let ca = ang.cos();
        let sa = ang.sin();
        let blade_width = 0.08 + 1.48 * u.powf(0.75);
        for iv in 0..=segs_v {
            let v = iv as f32 / segs_v as f32;
            let r = r_outer - blade_width * v;
            let x = ca * r;
            let z = center_z + sa * r;
            let y = (0.5 - v) * 0.90 + 0.14 * (PI * u).sin();
            positions.push([x, y, z]);
            normals.push([0.0, 1.0, 0.0]);
            uvs.push([u, v]);
        }
    }

    let stride = (segs_v + 1) as u32;
    for iu in 0..segs_u as u32 {
        for iv in 0..segs_v as u32 {
            let a = iu * stride + iv;
            let b = (iu + 1) * stride + iv;
            let c = (iu + 1) * stride + (iv + 1);
            let d = iu * stride + (iv + 1);
            indices.extend_from_slice(&[a, b, d, b, c, d]);
        }
    }

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, normals);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, uvs);
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

/// Ported 1:1 from UE `SM_Sword_Slash_270` bounds (`X[-382.0,382.0] Y[-190.8,461.1] Z[-51.2,51.2] cm`
/// -> Dojo meters `(X_ue, Z_ue, Y_ue)/100`). 245 vertices (<= 512 MeshBatch cap).
fn build_sword_slash_270_mesh() -> Mesh {
    let segs_u = 48usize;
    let segs_v = 4usize;
    let r_outer = 3.820_f32;
    let center_z = 0.790_f32;
    let start_ang = 1.25 * PI;
    let end_ang = -0.25 * PI;
    let mut positions = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut normals = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut uvs = Vec::with_capacity((segs_u + 1) * (segs_v + 1));
    let mut indices = Vec::with_capacity(segs_u * segs_v * 6);

    for iu in 0..=segs_u {
        let u = iu as f32 / segs_u as f32;
        let ang = start_ang + (end_ang - start_ang) * u;
        let ca = ang.cos();
        let sa = ang.sin();
        let blade_width = 0.12 + 1.85 * (u.powf(0.70) * (1.0 - 0.12 * (u - 0.85).max(0.0)));
        for iv in 0..=segs_v {
            let v = iv as f32 / segs_v as f32;
            let r = r_outer - blade_width * v;
            let x = ca * r;
            let z = center_z + sa * r;
            let y = (0.5 - v) * 0.82 + 0.10 * (PI * u).sin();
            positions.push([x, y, z]);
            normals.push([0.0, 1.0, 0.0]);
            uvs.push([u, v]);
        }
    }

    let stride = (segs_v + 1) as u32;
    for iu in 0..segs_u as u32 {
        for iv in 0..segs_v as u32 {
            let a = iu * stride + iv;
            let b = (iu + 1) * stride + iv;
            let c = (iu + 1) * stride + (iv + 1);
            let d = iu * stride + (iv + 1);
            indices.extend_from_slice(&[a, b, d, b, c, d]);
        }
    }

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, normals);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, uvs);
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

/// Rounded projectile ogive shell hanging along `-X`, matching `VfxBuiltinAssets.ts::buildProjectileBulletGeometry`
/// (`length = 1.6 m`, `radius = 0.35 m`, U runs from nose at `x = 0` to tail at `x = -1.6`).
fn build_projectile_bullet_mesh() -> Mesh {
    let radius = 0.35_f32;
    let length = 1.6_f32;
    let around = 24usize;
    let along = 20usize;

    let mut positions = Vec::with_capacity((along + 1) * (around + 1));
    let mut normals = Vec::with_capacity((along + 1) * (around + 1));
    let mut uvs = Vec::with_capacity((along + 1) * (around + 1));
    let mut indices = Vec::with_capacity(along * around * 6);

    let radius_at = |d: f32| -> f32 {
        let t = (d / length).clamp(0.0, 1.0);
        radius * (t * PI * 0.56).sin().max(0.0).powf(0.62)
    };

    for i in 0..=along {
        let d = (i as f32 / along as f32) * length;
        let r = radius_at(d);
        let d0 = (d - 0.02).max(0.0);
        let d1 = (d + 0.02).min(length);
        let dr = radius_at(d1) - radius_at(d0);
        let nx = -dr;
        let nr = 0.04_f32;
        let n_len = nx.hypot(nr).max(1e-5);
        for j in 0..=around {
            let a = (j as f32 / around as f32) * TAU;
            let ca = a.cos();
            let sa = a.sin();
            positions.push([-d, r * ca, r * sa]);
            normals.push([nx / n_len, (nr * ca) / n_len, (nr * sa) / n_len]);
            uvs.push([d / length, j as f32 / around as f32]);
        }
    }

    let stride = (around + 1) as u32;
    for i in 0..along as u32 {
        for j in 0..around as u32 {
            let a = i * stride + j;
            indices.extend_from_slice(&[a, a + stride, a + 1, a + 1, a + stride, a + stride + 1]);
        }
    }

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, normals);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, uvs);
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

#[cfg(test)]
mod tests {
    use super::generate_builtin_texture;

    #[test]
    fn volume_masks_store_continuous_linear_heat_and_coverage() {
        for uri in [
            "builtin://mask/blastBloom",
            "builtin://mask/flarePocket",
            "builtin://mask/sootBillow",
        ] {
            let img = generate_builtin_texture(uri);
            assert_eq!(img.texture_descriptor.format, super::TextureFormat::Rgba8Unorm);
            let mut tones = [false; 256];
            let mut soft_edge = false;
            for pixel in img.data.as_ref().unwrap().chunks_exact(4) {
                if pixel[3] > 128 {
                    tones[pixel[0] as usize] = true;
                }
                soft_edge |= (16..240).contains(&pixel[3]);
            }
            assert!(soft_edge && tones.into_iter().filter(|v| *v).count() > 100, "{uri}");
        }
    }

    #[test]
    fn radial_burst_and_impact_masks_have_zero_border_alpha() {
        for uri in [
            "builtin://mask/radialBurstRays",
            "builtin://mask/impactBurst",
            "builtin://mask/blastBloom",
            "builtin://mask/flarePocket",
            "builtin://mask/sootBillow",
            "builtin://mask/inkFlare",
            "builtin://mask/pressureWake",
            "builtin://mask/hazardDial",
        ] {
            let img = generate_builtin_texture(uri);
            let w = img.width() as usize;
            let h = img.height() as usize;
            let data = img.data.as_ref().expect("procedural mask should have RGBA bytes");
            for x in 0..w {
                for y in [0usize, h - 1] {
                    let a = data[(y * w + x) * 4 + 3];
                    assert_eq!(a, 0, "{uri} border pixel ({x},{y}) must have zero alpha");
                }
            }
            for y in 0..h {
                for x in [0usize, w - 1] {
                    let a = data[(y * w + x) * 4 + 3];
                    assert_eq!(a, 0, "{uri} border pixel ({x},{y}) must have zero alpha");
                }
            }
        }
    }
}
