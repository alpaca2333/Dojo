//! Batched elemental surface VFX pools (stylized fire flames & embers, thin ground ice mist &
//! frost glints, crackling ground short-lightning + thunder strikes + superconduct chain arcs,
//! dense-yet-transparent poison gas, annihilation steam, and thunder warning rings).
//!
//! Only the vertex streams animate. Neither shader uses wall-clock time, so freezing PIE also
//! freezes scrolling noise, the lightning plasma and every particle's lifetime envelope.

use std::f32::consts::{FRAC_PI_2, TAU};

use bevy::{
    asset::RenderAssetUsages,
    camera::{primitives::Aabb, visibility::NoAutoAabb},
    mesh::{Indices, PrimitiveTopology, VertexAttributeValues},
    prelude::*,
};
use dojo_render::{
    vfx_material::VFX_FLAG_FLAME_PROFILE, vfx_particle_batch::BillboardBatchWriter,
    LightningArcMaterial, LightningArcUniform, VfxBlendMode, VfxBuiltinAssets, VfxUberMaterial,
    VfxUberUniform, VFX_FLAG_DISTORTION, VFX_FLAG_STYLIZED_OPACITY, VFX_FLAG_SUBTRACT_MASK,
    VFX_FLAG_USE_COLOR_RAMP, VFX_FLAG_USE_DISSOLVE,
};

use crate::surface_field::{
    LightningRibbonBatchWriter, SurfaceBurstEvent, SurfaceFieldMirror, SurfaceMirrorCell,
    BURST_IGNITE_BLAST, BURST_STEAM, BURST_SUPERCONDUCT_ARC, BURST_THUNDER_STRIKE,
    BURST_THUNDER_WARN, ELEM_ELECTRIC, ELEM_FIRE, ELEM_ICE, ELEM_POISON, MASK_ELECTRIC, MASK_ICE,
    MASK_POISON, SURFACE_FLAG_CRYO_POISON, SURFACE_FLAG_SPREAD_FRONT,
    SURFACE_FLAG_THERMO_ELECTRIC,
};

pub struct SurfaceVfxMaterials {
    pub fire_flames: Handle<VfxUberMaterial>,
    pub fire_embers: Handle<VfxUberMaterial>,
    pub ice_mist: Handle<VfxUberMaterial>,
    pub poison_gas: Handle<VfxUberMaterial>,
    pub steam_puffs: Handle<VfxUberMaterial>,
    pub warn_rings: Handle<VfxUberMaterial>,
    pub star_flares: Handle<VfxUberMaterial>,
    pub arc_electric: Handle<LightningArcMaterial>,
    pub arc_thermo: Handle<LightningArcMaterial>,
    pub arc_superconduct: Handle<LightningArcMaterial>,
    pub ice_crystals: Handle<StandardMaterial>,
    pub acid_bubbles: Handle<StandardMaterial>,
}

pub struct SurfaceVfxBatchHandles {
    pub fire_flames: (Entity, Handle<Mesh>, Handle<VfxUberMaterial>),
    pub fire_embers: (Entity, Handle<Mesh>, Handle<VfxUberMaterial>),
    pub ice_mist: (Entity, Handle<Mesh>, Handle<VfxUberMaterial>),
    pub poison_gas: (Entity, Handle<Mesh>, Handle<VfxUberMaterial>),
    pub steam_puffs: (Entity, Handle<Mesh>, Handle<VfxUberMaterial>),
    pub warn_rings: (Entity, Handle<Mesh>, Handle<VfxUberMaterial>),
    pub star_flares: (Entity, Handle<Mesh>, Handle<VfxUberMaterial>),
    pub arc_electric: (Entity, Handle<Mesh>, Handle<LightningArcMaterial>),
    pub arc_thermo: (Entity, Handle<Mesh>, Handle<LightningArcMaterial>),
    pub arc_superconduct: (Entity, Handle<Mesh>, Handle<LightningArcMaterial>),
    pub ice_crystals: (Entity, Handle<Mesh>, Handle<StandardMaterial>),
    pub acid_bubbles: (Entity, Handle<Mesh>, Handle<StandardMaterial>),
}

impl SurfaceVfxBatchHandles {
    pub fn remove_assets(
        self,
        meshes: &mut Assets<Mesh>,
        vfx_mats: &mut Assets<VfxUberMaterial>,
        lightning_mats: &mut Assets<LightningArcMaterial>,
        std_mats: &mut Assets<StandardMaterial>,
    ) {
        for (_, m, mat) in [
            self.fire_flames,
            self.fire_embers,
            self.ice_mist,
            self.poison_gas,
            self.steam_puffs,
            self.warn_rings,
            self.star_flares,
        ] {
            meshes.remove(&m);
            vfx_mats.remove(&mat);
        }
        for (_, m, mat) in [self.arc_electric, self.arc_thermo, self.arc_superconduct] {
            meshes.remove(&m);
            lightning_mats.remove(&mat);
        }
        for (_, m, mat) in [self.ice_crystals, self.acid_bubbles] {
            meshes.remove(&m);
            std_mats.remove(&mat);
        }
    }
}

pub fn create_dynamic_3d_surface_mesh(vertex_cap: usize, index_cap: usize) -> Mesh {
    Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::default(),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_POSITION,
        Vec::<[f32; 3]>::with_capacity(vertex_cap),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_NORMAL,
        Vec::<[f32; 3]>::with_capacity(vertex_cap),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_UV_0,
        Vec::<[f32; 2]>::with_capacity(vertex_cap),
    )
    .with_inserted_attribute(
        Mesh::ATTRIBUTE_COLOR,
        Vec::<[f32; 4]>::with_capacity(vertex_cap),
    )
    .with_inserted_indices(Indices::U32(Vec::with_capacity(index_cap)))
}

pub fn build_surface_vfx_materials(
    builtins: &mut VfxBuiltinAssets,
    images: &mut Assets<Image>,
    vfx_mats: &mut Assets<VfxUberMaterial>,
    lightning_mats: &mut Assets<LightningArcMaterial>,
    std_mats: &mut Assets<StandardMaterial>,
) -> SurfaceVfxMaterials {
    let white = builtins.white_texture(images);
    let fire_tex = builtins.get_texture("builtin://mask/fireBlob", images);
    let spark_tex = builtins.get_texture("builtin://mask/sparkDiamond", images);
    let star_tex = builtins.get_texture("builtin://mask/star4", images);
    let smoke_tex = builtins.get_texture("builtin://mask/smokeBlob", images);
    let ring_tex = builtins.get_texture("builtin://mask/ring", images);
    let perlin_tex = builtins.get_texture("builtin://noise/perlin", images);
    let fbm_tex = builtins.get_texture("builtin://noise/fbm", images);

    // Flag constants are distinct powers of two encoded as f32, not integer bitfields.
    let flame_u = VfxUberUniform {
        stylized: Vec4::new(
            0.0,
            2.0,
            1.0,
            VFX_FLAG_SUBTRACT_MASK
                + VFX_FLAG_STYLIZED_OPACITY
                + VFX_FLAG_DISTORTION
                + VFX_FLAG_FLAME_PROFILE,
        ),
        stylized2: Vec4::new(0.35, 6.0, 1.9, 0.05),
        uv_distortion: Vec4::new(1.35, 1.1, 0.0, 0.0),
        ..default()
    };
    let additive = VfxUberUniform {
        stylized: Vec4::new(0.0, 1.0, 2.0, 0.0),
        ..default()
    };
    let mist_u = VfxUberUniform {
        depth_fresnel: Vec4::new(0.42, 0.0, 2.0, 0.0),
        ..default()
    };
    let poison_u = VfxUberUniform {
        stylized: Vec4::new(
            0.0,
            1.0,
            1.0,
            VFX_FLAG_USE_COLOR_RAMP + VFX_FLAG_USE_DISSOLVE + VFX_FLAG_DISTORTION,
        ),
        depth_fresnel: Vec4::new(0.55, 0.0, 2.0, 0.0),
        outer_color: Vec4::new(0.58, 0.14, 0.96, 1.0),
        mid_color: Vec4::new(0.24, 0.09, 0.38, 1.0),
        core_color: Vec4::new(0.44, 0.93, 0.25, 1.0),
        edge_color: Vec4::new(0.52, 1.0, 0.12, 1.0),
        dissolve: Vec4::new(0.0, 0.88, 0.058, 1.45),
        uv_dissolve: Vec4::new(1.15, 1.15, 0.0, 0.0),
        uv_distortion: Vec4::new(0.9, 0.9, 0.0, 0.0),
        ..default()
    };
    let steam_u = VfxUberUniform {
        depth_fresnel: Vec4::new(0.30, 0.0, 2.0, 0.0),
        ..default()
    };

    let fire_flames = vfx_mats.add(VfxUberMaterial {
        uniform: flame_u,
        main_tex: fire_tex,
        dissolve_tex: fbm_tex.clone(),
        distortion_tex: perlin_tex.clone(),
        blend_mode: VfxBlendMode::Premultiplied,
        double_sided: true,
        refraction_enabled: false,
        live_uniform: None,
    });
    let fire_embers = vfx_mats.add(VfxUberMaterial {
        uniform: additive,
        main_tex: spark_tex,
        dissolve_tex: white.clone(),
        distortion_tex: white.clone(),
        blend_mode: VfxBlendMode::Additive,
        double_sided: true,
        refraction_enabled: false,
        live_uniform: None,
    });
    let ice_mist = vfx_mats.add(VfxUberMaterial {
        uniform: mist_u,
        main_tex: smoke_tex.clone(),
        dissolve_tex: fbm_tex.clone(),
        distortion_tex: perlin_tex.clone(),
        blend_mode: VfxBlendMode::Alpha,
        double_sided: true,
        refraction_enabled: false,
        live_uniform: None,
    });
    let poison_gas = vfx_mats.add(VfxUberMaterial {
        uniform: poison_u,
        main_tex: smoke_tex.clone(),
        dissolve_tex: fbm_tex,
        distortion_tex: perlin_tex,
        blend_mode: VfxBlendMode::Premultiplied,
        double_sided: true,
        refraction_enabled: false,
        live_uniform: None,
    });

    let steam_puffs = vfx_mats.add(VfxUberMaterial {
        uniform: steam_u,
        main_tex: smoke_tex,
        dissolve_tex: white.clone(),
        distortion_tex: white.clone(),
        blend_mode: VfxBlendMode::Alpha,
        double_sided: true,
        refraction_enabled: false,
        live_uniform: None,
    });
    let warn_rings = vfx_mats.add(VfxUberMaterial {
        uniform: additive,
        main_tex: ring_tex,
        dissolve_tex: white.clone(),
        distortion_tex: white.clone(),
        blend_mode: VfxBlendMode::Additive,
        double_sided: true,
        refraction_enabled: false,
        live_uniform: None,
    });
    let star_flares = vfx_mats.add(VfxUberMaterial {
        uniform: additive,
        main_tex: star_tex,
        dissolve_tex: white.clone(),
        distortion_tex: white,
        blend_mode: VfxBlendMode::Additive,
        double_sided: true,
        refraction_enabled: false,
        live_uniform: None,
    });

    // `globals.time` follows `Time<Virtual>`, which `sync_simulation_clock` scales and freezes
    // with PIE `time_scale` / `paused`; positive pulse enables animated traveling current surges.
    // Rich saturated electric blue palette: controlled HDR keeps royal/cobalt blue deep under ACES tonemapping.
    let arc_electric = lightning_mats.add(LightningArcMaterial {
        uniform: LightningArcUniform {
            core_color: Vec4::new(0.22, 0.52, 1.0, 1.02),
            mid_color: Vec4::new(0.008, 0.14, 1.0, 1.04),
            outer_color: Vec4::new(0.005, 0.05, 1.15, 2.40),
            params: Vec4::new(0.0, 1.85, 0.54, 0.014),
        },
        live_uniform: None,
    });
    let arc_thermo = lightning_mats.add(LightningArcMaterial {
        uniform: LightningArcUniform {
            core_color: Vec4::new(1.0, 0.88, 0.56, 1.28),
            mid_color: Vec4::new(1.0, 0.21, 0.025, 1.15),
            outer_color: Vec4::new(1.0, 0.025, 0.11, 3.1),
            params: Vec4::new(0.0, 2.1, 0.65, 0.014),
        },
        live_uniform: None,
    });
    let arc_superconduct = lightning_mats.add(LightningArcMaterial {
        uniform: LightningArcUniform {
            core_color: Vec4::new(0.95, 1.0, 1.0, 1.3),
            mid_color: Vec4::new(0.32, 0.95, 1.0, 1.05),
            outer_color: Vec4::new(0.06, 0.42, 0.98, 2.95),
            params: Vec4::new(0.0, 1.6, 0.58, 0.014),
        },
        live_uniform: None,
    });

    // Faceted stylized 3D ice shards along outer ice rim (strong facet contrast + crisp white tips).
    let ice_crystals = std_mats.add(StandardMaterial {
        base_color: Color::WHITE,
        emissive: LinearRgba::rgb(0.08, 0.34, 0.62),
        perceptual_roughness: 0.09,
        metallic: 0.12,
        reflectance: 0.98,
        alpha_mode: AlphaMode::Opaque,
        ..default()
    });
    // Glossy multi-scale cel-shaded 3D acid bubbles (deep emerald base, bright lime crown, comic white crescent).
    let acid_bubbles = std_mats.add(StandardMaterial {
        base_color: Color::WHITE,
        emissive: LinearRgba::rgb(0.09, 0.28, 0.01),
        perceptual_roughness: 0.05,
        metallic: 0.0,
        reflectance: 1.0,
        alpha_mode: AlphaMode::Opaque,
        ..default()
    });

    SurfaceVfxMaterials {
        fire_flames,
        fire_embers,
        ice_mist,
        poison_gas,
        steam_puffs,
        warn_rings,
        star_flares,
        arc_electric,
        arc_thermo,
        arc_superconduct,
        ice_crystals,
        acid_bubbles,
    }
}

const ARC_PERIOD: f32 = 1.0 / 24.0;
const CYAN: Vec3 = Vec3::new(0.48, 2.65, 3.8);
const GOLD: Vec3 = Vec3::new(3.8, 1.75, 0.22);
const LIME: Vec3 = Vec3::new(1.65, 3.4, 0.18);
const RUBY: Vec3 = Vec3::new(3.5, 0.22, 1.25);

/// Local deterministic stream; resetting PIE must not carry randomness across runs.
struct Rng(u32);

impl Rng {
    const INITIAL: Self = Self(0xbac4_56ad);

    fn unit(&mut self) -> f32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        (self.0 >> 8) as f32 * (1.0 / 16_777_216.0)
    }

    fn range(&mut self, lo: f32, hi: f32) -> f32 {
        lo + (hi - lo) * self.unit()
    }

    fn count(&mut self, lo: usize, hi: usize) -> usize {
        lo + (self.unit() * (1 + hi - lo) as f32) as usize
    }

    fn radial(&mut self) -> Vec3 {
        let (s, c) = (self.unit() * TAU).sin_cos();
        Vec3::new(c, 0.0, s)
    }
}

fn smooth(t: f32) -> f32 {
    let x = t.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

/// Linear density on small patches, asymptotic live-count budget on large ones.
fn coverage(area: f32, density: f32, budget: usize) -> f32 {
    let demand = area * density;
    let ratio = demand / budget as f32;
    demand / (1.0 + ratio * ratio).sqrt()
}

/// A random starting point and golden-ratio stride keep successive O(1) picks spread over
/// the whole sparse list, even when the surface consists of several disconnected islands.
#[derive(Default)]
struct CellSampler(Option<f32>);

impl CellSampler {
    fn pick<'a>(
        &mut self,
        rng: &mut Rng,
        mirror: &'a SurfaceFieldMirror,
        cells: &[(i32, i32)],
    ) -> Option<&'a SurfaceMirrorCell> {
        let phase = self.0.get_or_insert_with(|| rng.unit());
        *phase = (*phase + 0.618_034).fract();
        let &(gx, gz) = cells.get((*phase * cells.len() as f32) as usize)?;
        mirror
            .get_cell(gx, gz)
            .filter(|c| c.world_pos().is_finite())
    }
}

fn ground_point(cell: &SurfaceMirrorCell, dx: f32, dz: f32) -> Vec3 {
    let n = cell.normal;
    let dy = if n.is_finite() && n.y > 0.3 {
        -(n.x * dx + n.z * dz) / n.y
    } else {
        0.0
    };
    cell.world_pos() + Vec3::new(dx, dy, dz)
}

#[derive(Clone, Copy)]
enum Sprite {
    Flame,
    Blast { acid: bool },
    Ember,
    Spark(Vec3),
    Mist,
    Frost,
    StarFlare(Vec3),
    Gas { frozen: bool },
    Steam,
    #[allow(dead_code)]
    Ring { inner: bool },
}

struct Particle {
    kind: Sprite,
    pos: Vec3,
    velocity: Vec3,
    size: f32,
    seed: f32,
    age: f32,
    life: f32,
    distance_sq: f32,
}

impl Particle {
    fn new(kind: Sprite, pos: Vec3, velocity: Vec3, size: f32, life: f32, seed: f32) -> Self {
        Self {
            kind,
            pos,
            velocity,
            size,
            life,
            seed,
            age: 0.0,
            distance_sq: 0.0,
        }
    }

    fn advance(&mut self, dt: f32) -> bool {
        self.age += dt;
        if self.age >= self.life {
            return false;
        }
        self.pos += self.velocity * dt;
        match self.kind {
            Sprite::Ember => {
                // Integrate the rotating velocity analytically, including pre-warmed births.
                let (omega, radius) = (7.5, 0.104);
                let phase = self.seed * TAU + (self.age - 0.5 * dt) * omega;
                let (s, c) = phase.sin_cos();
                self.pos += Vec3::new(c, 0.0, s) * (2.0 * radius * (0.5 * dt * omega).sin());
            }
            Sprite::Spark(_) => {
                self.pos.y -= 3.6 * dt * dt;
                self.velocity.y -= 7.2 * dt;
            }
            _ => {}
        }
        true
    }

    fn write(&self, writer: &mut BillboardBatchWriter, index: usize, camera: Quat) {
        let t = self.age / self.life;
        let phase = self.seed * TAU;
        let flip = if self.seed < 0.5 { -1.0 } else { 1.0 };
        let mut tr = Transform::from_translation(self.pos).with_rotation(camera);
        let mut u = VfxUberUniform::default();
        let mut noise = self.seed;
        u.uv_flip_custom.x = flip;
        let color;
        let opacity;
        let scale;
        match self.kind {
            Sprite::Flame => {
                // The spawn point is the foot, not the centre of a drifting quad.
                // Only the final torn-off wisp breaks contact with the ground.
                let rise = smooth(t / 0.18);
                let lift = smooth((t - 0.68) / 0.32);
                let draft = (self.age * (12.0 + 5.0 * self.seed) + phase).sin();
                let flick = (self.age * 29.0 - phase).sin();
                let h = self.size
                    * (0.36 + 0.64 * rise)
                    * (1.0 + 0.15 * draft + 0.08 * flick - 0.45 * lift);
                let w = self.size * (0.53 + 0.21 * rise - 0.08 * draft - 0.33 * lift);
                scale = Vec2::new(w, h);
                tr.translation +=
                    camera * Vec3::Y * (h * 0.445) + Vec3::Y * (self.size * lift * 0.45);
                u.dissolve.x = t;
                u.uv_flip_custom.z = self.age;
                color = Vec3::new(1.0, 0.87 + 0.22 * self.seed, 0.80 + 0.38 * self.seed);
                opacity = smooth(t / 0.10) * (1.0 - smooth((t - 0.72) / 0.28));
            }
            Sprite::Blast { acid } => {
                // Same batch as the rooted flames, but keep the radial blast mask.
                u.dissolve.x = -1.0;
                let attack = smooth(t / 0.15);
                let tail = smooth((t - 0.22) / 0.78);
                let curl = (phase + self.age * 12.0).sin();
                let hot = if acid {
                    Vec3::new(1.32, 2.3, 0.08)
                } else {
                    Vec3::new(2.12, 0.49, 0.018)
                };
                let ash = if acid {
                    Vec3::new(0.28, 0.62, 0.025)
                } else {
                    Vec3::new(0.49, 0.009, 0.018)
                };
                color = Vec3::new(2.3, 1.96, 0.84).lerp(hot, attack).lerp(ash, tail);
                opacity = (0.84 + 0.12 * attack) * (1.0 - smooth((t - 0.55) / 0.45));
                u.stylized2.x = 0.35 - 0.27 * attack + 1.77 * tail;
                u.distortion_refraction.x = 0.04 + 0.014 * curl;
                u.uv_flip_custom.z = 0.022 * curl;
                u.uv_flip_custom.w = 0.045 * (t - 0.5);
                tr.rotate_local_z(0.20 * curl + (self.seed - 0.5) * 1.8);
                scale = Vec2::splat(self.size * (0.48 + 0.52 * attack - 0.34 * tail));
            }
            Sprite::Ember | Sprite::Spark(_) => {
                let spark = matches!(self.kind, Sprite::Spark(_));
                color = match self.kind {
                    Sprite::Spark(rgb) => rgb,
                    _ => Vec3::new(3.6, 2.62, 0.54).lerp(Vec3::new(2.35, 0.28, 0.025), t),
                };
                opacity = (0.88 + 0.12 * (phase + self.age * 22.0).sin()) * (1.0 - smooth(t));
                let stretch = if spark {
                    1.0 + 0.32 * self.velocity.length().min(6.0)
                } else {
                    2.15
                };
                let dir = camera.inverse() * self.velocity;
                tr.rotate_local_z(-dir.x.atan2(dir.y));
                scale = Vec2::new(0.78, stretch) * self.size * (1.0 - 0.58 * t);
            }
            Sprite::Mist => {
                color = Vec3::new(0.78, 1.10, 1.28);
                opacity = (0.10 + 0.10 * self.seed) * smooth(t / 0.21) * smooth((1.0 - t) / 0.36);
                tr.rotate_local_z(0.10 * (phase + self.age).sin());
                scale = Vec2::new(1.0, 0.27 + 0.13 * self.seed) * self.size * (0.82 + 0.18 * t);
            }
            Sprite::Frost => {
                // Crisp 4-point starlight frost glint rendered on the `star4` additive batch.
                let flash = (0.5 + 0.5 * (phase + self.age * 10.5).sin()).powi(4);
                color = Vec3::new(1.85, 3.15, 4.0);
                opacity = (0.28 + 0.72 * flash) * smooth(t * 5.0) * smooth((1.0 - t) * 4.0);
                tr.rotate_local_z(phase + self.age * 0.65);
                scale = Vec2::splat(self.size * (0.72 + 0.62 * flash));
            }
            Sprite::StarFlare(rgb) => {
                // Sharp anime 4-point electric cross-flare snapping at arc contact points.
                let pop = smooth(t / 0.16) * (1.0 - smooth((t - 0.18) / 0.82));
                color = rgb;
                opacity = pop;
                tr.rotate_local_z(phase * 0.5 + self.age * 2.2);
                scale = Vec2::splat(self.size * (0.45 + 0.85 * pop));
            }
            Sprite::Gas { frozen } => {
                let roll = self.age * if frozen { 0.25 } else { 1.0 };
                let wave = (phase + roll * 2.4).sin();
                color = if frozen {
                    Vec3::new(0.28, 1.54, 2.3)
                } else {
                    Vec3::new(0.92, 1.15, 0.90)
                };
                opacity = (0.14 + 0.08 * self.seed) * smooth(t * 5.0) * smooth((1.0 - t) * 3.0);
                u.stylized.x = 0.31 + 0.07 * wave;
                u.dissolve.x = 0.245 + 0.038 * wave + 0.36 * smooth((t - 0.61) / 0.39);
                u.distortion_refraction.x = 0.048 + 0.012 * wave;
                u.uv_flip_custom.z = 0.021 * wave;
                u.uv_flip_custom.w = 0.022 * (phase + roll * 1.65).cos();
                noise += roll * 0.088;
                tr.rotate_local_z(phase + flip * roll * 0.59);
                scale = Vec2::new(0.76, 1.08) * self.size * (0.76 + 0.24 * smooth(t * 1.8));
            }
            Sprite::Steam => {
                color = Vec3::new(1.24, 1.35, 1.42);
                opacity = 0.62 * (1.0 - smooth((t - 0.12) / 0.88));
                tr.rotate_local_z(phase + flip * t * 0.83);
                scale = Vec2::splat(self.size + 0.70 * (1.0 - (1.0 - t).powi(2)));
            }
            Sprite::Ring { inner } => {
                // ring's crest is at r=0.82 in normalized texture coordinates.
                let pulse = 0.5 + 0.5 * (TAU * (2.0 * t + t * t)).sin();
                color = if inner {
                    Vec3::new(1.58, 0.13, 2.5)
                } else {
                    Vec3::new(2.95, 0.14, 0.36)
                };
                opacity = 0.42 + 0.36 * pulse + 0.22 * t;
                let radius = if inner { 0.15 + 0.85 * smooth(t) } else { 1.0 };
                scale = Vec2::splat((2.0 / 0.82) * self.size * radius);
                tr.rotation = Quat::from_rotation_x(-FRAC_PI_2);
            }
        }
        // The shader applies premultiplication after the shape/depth masks, exactly once.
        u.base_color = color.extend(1.0);
        u.params0.z = opacity;
        tr.scale = scale.extend(1.0);
        writer.write(index, tr, &u, noise);
    }
}

struct Sprites {
    particles: Vec<Particle>,
    limit: usize,
    replace: usize,
    sampler: CellSampler,
    credit: f32,
}

impl Sprites {
    fn new(limit: usize) -> Self {
        Self {
            particles: Vec::with_capacity(limit),
            limit,
            replace: 0,
            sampler: default(),
            credit: 0.0,
        }
    }

    fn clear(&mut self) {
        self.particles.clear();
        self.replace = 0;
        self.sampler = default();
        self.credit = 0.0;
    }

    // Reaction feedback must still be visible when a continuous emitter is saturated.
    fn push(&mut self, particle: Particle) {
        if self.particles.len() < self.limit {
            self.particles.push(particle);
        } else {
            self.particles[self.replace] = particle;
            self.replace = (self.replace + 1) % self.limit;
        }
    }

    fn spark(&mut self, rng: &mut Rng, pos: Vec3, color: Vec3, speed: f32) {
        let velocity =
            (rng.radial() * rng.range(0.5, 1.0) + Vec3::Y * rng.range(0.40, 1.12)) * speed;
        let life = if speed > 2.0 {
            rng.range(0.29, 0.55)
        } else {
            rng.range(0.11, 0.21)
        };
        self.push(Particle::new(
            Sprite::Spark(color),
            pos,
            velocity,
            rng.range(0.035, 0.08),
            life,
            rng.unit(),
        ));
    }

    fn emit(&mut self, mirror: &SurfaceFieldMirror, rng: &mut Rng, dt: f32, kind: Sprite) {
        let (channel, density, mean_life, budget) = match kind {
            Sprite::Flame => (ELEM_FIRE, 5.5, 0.86, 206),
            Sprite::Ember => (ELEM_FIRE, 4.8, 0.75, 138),
            Sprite::Mist => (ELEM_ICE, 1.4, 2.10, 96),
            Sprite::Frost => (ELEM_ICE, 2.8, 1.75, 64),
            Sprite::Gas { .. } => (ELEM_POISON, 2.6, 2.20, 160),
            _ => unreachable!(),
        };
        let cells = mirror.active_channel(channel);
        if cells.is_empty() {
            self.credit = 0.0;
            self.sampler = default();
            return;
        }
        let cs = mirror.cell_size();
        let target = coverage(cells.len() as f32 * cs * cs, density, budget).max(1.0);
        let prime = self.sampler.0.is_none();
        // Seed a new patch with a spread of ages rather than bringing the entire layer up
        // in lockstep. Subsequent fractional births are accounted in simulation seconds.
        self.credit += if prime {
            target
        } else {
            dt * target / mean_life
        };
        let count = (self.credit as usize).min(self.limit - self.particles.len());
        self.credit = self.credit.fract();
        for _ in 0..count {
            let Some(cell) = self.sampler.pick(rng, mirror, cells) else {
                continue;
            };
            // Fading-out keys can remain in the mirror's list until its next topology change.
            if cell.mask & (1 << channel) == 0 && cell.current[channel] <= 0.05 {
                continue;
            }
            let pos = ground_point(
                cell,
                cs * rng.range(-0.49, 0.49),
                cs * rng.range(-0.49, 0.49),
            );
            let drift = rng.radial();
            let (sprite, y, velocity, size, life) = match kind {
                Sprite::Flame => (
                    kind,
                    0.018,
                    Vec3::ZERO,
                    0.27 + 0.48 * rng.unit().powi(2),
                    rng.range(0.60, 1.12),
                ),
                Sprite::Ember => (
                    kind,
                    0.12,
                    drift * 0.24 + Vec3::Y * rng.range(1.28, 2.55),
                    rng.range(0.025, 0.066),
                    rng.range(0.5, 1.0),
                ),
                Sprite::Frost => (
                    Sprite::Frost,
                    rng.range(0.10, 0.36),
                    drift * 0.06 + Vec3::Y * rng.range(0.10, 0.26),
                    rng.range(0.075, 0.165),
                    rng.range(1.35, 2.15),
                ),
                Sprite::Mist => (
                    kind,
                    rng.range(0.06, 0.20),
                    drift * rng.range(0.05, 0.15) + Vec3::Y * 0.02,
                    rng.range(0.55, 1.05),
                    rng.range(1.65, 2.55),
                ),
                Sprite::Gas { .. } => {
                    let frozen = cell.flags & SURFACE_FLAG_CRYO_POISON != 0;
                    let life = rng.range(1.65, 2.65);
                    let velocity = (drift * rng.range(0.04, 0.12)
                        + Vec3::Y * (rng.range(0.28, 0.58) / life))
                        * if frozen { 0.25 } else { 1.0 };
                    (
                        Sprite::Gas { frozen },
                        rng.range(0.16, 0.32),
                        velocity,
                        rng.range(0.46, 0.94),
                        life,
                    )
                }
                _ => unreachable!(),
            };
            let mut p = Particle::new(sprite, pos + Vec3::Y * y, velocity, size, life, rng.unit());
            if prime {
                p.advance(life * rng.range(0.02, 0.88));
            }
            self.push(p);
        }
    }

    fn write(&mut self, mesh: &mut Mesh, camera_pos: Vec3, camera_rot: Quat, sort: bool) -> Aabb {
        if sort {
            for p in &mut self.particles {
                p.distance_sq = p.pos.distance_squared(camera_pos);
            }
            self.particles
                .sort_unstable_by(|a, b| b.distance_sq.total_cmp(&a.distance_sq));
        }
        let mut writer = BillboardBatchWriter::new(mesh, self.particles.len());
        for (i, particle) in self.particles.iter().enumerate() {
            particle.write(&mut writer, i, camera_rot);
        }
        writer.bounds()
    }
}

/// Endpoints stay pinned as the midpoint subdivisions become successively finer. Ground
/// strokes subdivide in XZ only; their vertical clearance is sampled independently below.
struct Strand {
    points: [Vec3; 21],
    segments: usize,
    width: f32,
    sharpness: f32,
    weight: f32,
    seed: f32,
    age: f32,
    life: f32,
    ground: bool,
    front_echo: bool,
}

impl Strand {
    fn new(
        rng: &mut Rng,
        start: Vec3,
        end: Vec3,
        segments: usize,
        ground: bool,
        spread: f32,
    ) -> Self {
        let segments = segments.clamp(4, 20);
        let mut points = [Vec3::ZERO; 21];
        points[0] = start;
        points[segments] = end;
        let axis = (end - start).normalize_or(Vec3::Y);
        let side = axis.cross(Vec3::Y).normalize_or(Vec3::X);
        let up = if ground { Vec3::ZERO } else { side.cross(axis) };
        fn split(points: &mut [Vec3], rng: &mut Rng, side: Vec3, up: Vec3, radius: f32) {
            let last = points.len() - 1;
            if last < 2 {
                return;
            }
            let mid = last / 2;
            let sign = if rng.unit() < 0.5 { -1.0 } else { 1.0 };
            points[mid] = points[0].lerp(points[last], mid as f32 / last as f32)
                + side * (sign * radius * rng.range(0.38, 1.0))
                + up * (radius * rng.range(-0.75, 0.75));
            split(&mut points[..=mid], rng, side, up, radius * 0.56);
            split(&mut points[mid..], rng, side, up, radius * 0.56);
        }
        split(&mut points[..=segments], rng, side, up, spread);
        if ground {
            // High-frequency crisp micro-kinks at every interior vertex so short ground arcs
            // read as sharp crackling lightning instead of stiff bent sticks.
            let seg_len = start.distance(end) / segments as f32;
            let micro_amp = (seg_len * 0.54).clamp(0.032, 0.080);
            let arch_hi = if spread > 0.16 { 0.22 } else { 0.14 };
            let mut jag_sign = if rng.unit() < 0.5 { -1.0 } else { 1.0 };
            for (i, point) in points[..=segments].iter_mut().enumerate() {
                let t = i as f32 / segments as f32;
                let end_pin = (t * 4.5).min((1.0 - t) * 4.5).min(1.0);
                if i > 0 && i < segments {
                    if rng.unit() < 0.74 {
                        jag_sign = -jag_sign;
                    }
                    *point += side * (jag_sign * micro_amp * rng.range(0.45, 1.18) * end_pin);
                    point.y += rng.range(-0.022, 0.036) * end_pin;
                }
                point.y += 0.032 + 4.0 * t * (1.0 - t) * rng.range(0.035, arch_hi);
            }
        }
        Self {
            points,
            segments,
            ground,
            front_echo: false,
            width: 0.0,
            sharpness: 1.0,
            weight: 1.0,
            seed: rng.unit(),
            life: 0.0,
            age: 0.0,
        }
    }

    fn write(&self, writer: &mut LightningRibbonBatchWriter) {
        let t = (self.age / self.life.max(1e-4)).clamp(0.0, 1.0);
        if self.ground {
            writer.write_polyline_lifecycle(
                &self.points[..=self.segments],
                self.width,
                self.weight,
                self.sharpness,
                self.seed + 0.35 * t,
                t,
            );
            return;
        }
        // White-hot leader, shorter return stroke, then a thin residual filament.
        let energy = (1.0
            + 0.45 * (1.0 - smooth(t * 6.0))
            + 0.28 * (1.0 - smooth((t - 0.36).abs() * 9.0)))
            * (1.0 - smooth((t - 0.19) / 0.81));
        writer.write_polyline(
            &self.points[..=self.segments],
            self.width,
            self.weight * energy,
            self.sharpness,
            if self.sharpness < 0.0 {
                self.seed
            } else {
                self.seed + 0.27 * t
            },
        );
    }
}

struct Ribbons {
    strands: Vec<Strand>,
    segments: usize,
    limit: usize,
    sampler: CellSampler,
    dirty: bool,
}

impl Ribbons {
    fn new(limit: usize) -> Self {
        // Even a fork has at least four segments. No per-polyline allocation.
        Self {
            strands: Vec::with_capacity(limit / 4),
            segments: 0,
            limit,
            sampler: default(),
            dirty: false,
        }
    }

    fn clear(&mut self) {
        self.strands.clear();
        self.segments = 0;
        self.sampler = default();
        self.dirty = false;
    }

    fn push(&mut self, strand: Strand) {
        debug_assert!(strand.segments >= 4 && self.segments + strand.segments <= self.limit);
        self.segments += strand.segments;
        self.strands.push(strand);
        self.dirty = true;
    }

    fn advance(&mut self, dt: f32, _ground_dt: f32) {
        if self.strands.is_empty() || dt <= 0.0 {
            return;
        }
        self.dirty = true;
        self.strands.retain_mut(|strand| {
            strand.age += dt;
            if strand.age >= strand.life {
                self.segments -= strand.segments;
                return false;
            }
            true
        });
    }

    fn short_arcs(
        &mut self,
        mirror: &SurfaceFieldMirror,
        rng: &mut Rng,
        sparks: &mut Sprites,
        flares: &mut Sprites,
        thermo: bool,
    ) {
        let cells = if thermo {
            mirror.active_thermo()
        } else {
            mirror.active_channel(ELEM_ELECTRIC)
        };
        if cells.is_empty() {
            self.sampler = default();
            return;
        }
        let cs = mirror.cell_size();
        let area = cells.len() as f32 * cs * cs;
        let target = if thermo {
            coverage(area, 1.35, 10)
        } else {
            coverage(area, 3.5, 52)
        }
        .ceil() as usize;
        let mut live = self.strands.iter().filter(|s| s.ground).count();
        let primary = live - self.strands.iter().filter(|s| s.front_echo).count();
        // Bounded attempts also handle keys still in active_channel while fading out.
        for _ in primary..target {
            if live >= 64 || self.segments + 16 > self.limit {
                break;
            }
            let Some(cell) = self.sampler.pick(rng, mirror, cells) else {
                continue;
            };
            if cell.mask & MASK_ELECTRIC == 0 && cell.current[ELEM_ELECTRIC] <= 0.05 {
                continue;
            }
            let front = !thermo && cell.flags & SURFACE_FLAG_SPREAD_FRONT != 0;
            // Extra stroke at advancing boundaries, but never more than 64 live short arcs.
            for echo in 0..=usize::from(front) {
                if self.segments + 16 > self.limit || live >= 64 {
                    break;
                }
                let dir = rng.radial();
                let span = if thermo {
                    rng.range(0.52, 1.32)
                } else {
                    rng.range(0.68, 1.78)
                };
                let dx = (dir.x * span / cs).round() as i32;
                let dz = (dir.z * span / cs).round() as i32;
                let neighbor = mirror
                    .get_cell(cell.gx.saturating_add(dx), cell.gz.saturating_add(dz))
                    .filter(|other| {
                        (dx != 0 || dz != 0)
                            && other.mask & MASK_ELECTRIC != 0
                            && (!thermo || other.flags & SURFACE_FLAG_THERMO_ELECTRIC != 0)
                            && (other.ground_y - cell.ground_y).abs() < 0.55
                    });
                let (start, end) = if let Some(other) = neighbor {
                    let a = ground_point(
                        cell,
                        rng.range(-0.32, 0.32) * cs,
                        rng.range(-0.32, 0.32) * cs,
                    );
                    let offset = other.world_pos() - a;
                    let max_len = if thermo { 1.32 } else { 1.85 };
                    (
                        a,
                        a + offset.normalize_or(dir) * offset.length().clamp(0.35, max_len),
                    )
                } else {
                    // Isolated cell: keep both contacts on its own surface, rather than
                    // throwing a full-length stroke across the edge into empty space.
                    let offset = dir * (0.5 * span.min((cs * 0.96).max(0.35)));
                    (
                        ground_point(cell, -offset.x, -offset.z),
                        ground_point(cell, offset.x, offset.z),
                    )
                };
                let arc_len = start.distance(end);
                // World-meter kink cadence (~0.125m/seg, 8..16 segments) so short & long ground arcs
                // both read as crisp high-frequency lightning instead of bent straight rods.
                let segments = ((arc_len / 0.125).round() as usize).clamp(8, 16);
                let spread_ratio = if thermo { 0.13 } else { 0.15 };
                let mut strand =
                    Strand::new(rng, start, end, segments, true, (arc_len * spread_ratio).min(0.24));
                let leader = neighbor.is_some() && rng.unit() < if thermo { 0.52 } else { 0.42 };
                strand.width = if thermo {
                    if leader {
                        rng.range(0.056, 0.086)
                    } else {
                        rng.range(0.028, 0.048)
                    }
                } else if leader {
                    // Balanced electric filaments: readable from top-down without thick whiteout blobs.
                    rng.range(0.060, 0.086)
                } else {
                    rng.range(0.028, 0.046)
                };
                // Positive sharpness enables `lightning_arc.wesl` high-frequency lateral plasma shimmer,
                // smooth 3-lobe optical falloff, and tapered ends (no blunt laser-stick notches!).
                strand.sharpness = if leader { 1.08 } else { 1.34 };
                strand.weight = if thermo {
                    rng.range(0.56, 0.90)
                } else if leader {
                    rng.range(0.66, 0.94)
                } else {
                    rng.range(0.44, 0.68)
                } * if front { 1.18 } else { 1.0 };
                strand.life = rng.range(0.22, 0.38);
                strand.front_echo = echo != 0;
                // Stagger initial batch smoothly so a newly painted patch doesn't pulse in unison;
                // steady-state replacement arcs start cleanly at age 0.0 for full birth-zip motion.
                strand.age = if primary * 2 < target {
                    rng.range(0.0, strand.life * 0.45)
                } else {
                    0.0
                };
                const ELECTRIC_BLUE: Vec3 = Vec3::new(0.04, 0.45, 2.85);
                const DEEP_COBALT: Vec3 = Vec3::new(0.08, 0.22, 3.10);
                for contact in [strand.points[0], strand.points[segments]] {
                    if rng.unit() < 0.08 && sparks.particles.len() < sparks.limit {
                        let spark_col = if thermo {
                            RUBY
                        } else if rng.unit() < 0.35 {
                            DEEP_COBALT
                        } else {
                            ELECTRIC_BLUE
                        };
                        sparks.spark(rng, contact, spark_col, 1.35);
                    }
                    if !thermo && leader && rng.unit() < 0.38 && flares.particles.len() < flares.limit {
                        let flare_col = if rng.unit() < 0.35 { DEEP_COBALT } else { ELECTRIC_BLUE };
                        flares.push(Particle::new(
                            Sprite::StarFlare(flare_col),
                            contact + Vec3::Y * 0.07,
                            Vec3::Y * 0.14,
                            rng.range(0.22, 0.38),
                            rng.range(0.13, 0.24),
                            rng.unit(),
                        ));
                    }
                }
                self.push(strand);
                live += 1;
            }
        }
    }

    fn discharge(&mut self, rng: &mut Rng, start: Vec3, end: Vec3, thunder: bool) {
        let length = start.distance(end);
        if !length.is_finite() || length < 0.001 {
            return;
        }
        let (segments, forks, life, width) = if thunder {
            (rng.count(10, 12), rng.count(2, 3), 0.28, 0.255)
        } else {
            (rng.count(7, 9), rng.count(1, 2), 0.30, 0.092)
        };
        // Reserve a complete silhouette before admitting it; don't truncate a bolt midair.
        if self.segments + segments + forks * 6 > self.limit {
            return;
        }
        let spread = if thunder {
            0.84
        } else {
            (length * 0.12).min(0.55)
        };
        let mut main = Strand::new(rng, start, end, segments, false, spread);
        main.life = life;
        main.width = width;
        let points = main.points;
        self.push(main);
        for i in 0..forks {
            let (a, b) = if thunder {
                let at = 2 + i * 2 + rng.count(0, 1);
                let from = points[at];
                let to = from + rng.radial() * rng.range(0.92, 2.25)
                    - Vec3::Y * rng.range(1.7, 4.4).min((from.y - end.y).max(0.0));
                (from, to)
            } else {
                (points[i + 1], points[segments - i])
            };
            let count = rng.count(4, 6);
            let mut branch = Strand::new(rng, a, b, count, false, spread * 0.72);
            branch.sharpness = if thunder { -1.42 } else { 1.15 };
            branch.weight = 0.68;
            branch.width = width * rng.range(0.33, 0.52);
            branch.life = life;
            self.push(branch);
        }
    }

    fn write(&mut self, mesh: &mut Mesh) -> Option<Aabb> {
        let mut writer = LightningRibbonBatchWriter::new(mesh, self.segments);
        for strand in &self.strands {
            strand.write(&mut writer);
        }
        self.dirty = false;
        writer.bounds()
    }
}

fn hash_cell(gx: i32, gz: i32, salt: u32) -> u32 {
    let mut h = (gx as u32).wrapping_mul(0x27d4_eb2d)
        ^ (gz as u32).wrapping_mul(0x1656_67b1)
        ^ salt.wrapping_mul(0x9e37_79b9);
    h ^= h >> 15;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2_ae35);
    h ^ (h >> 16)
}

#[inline]
fn hash_f32(gx: i32, gz: i32, salt: u32) -> f32 {
    (hash_cell(gx, gz, salt) >> 8) as f32 * (1.0 / 16_777_216.0)
}

fn bucketed_count(prev: usize, active: usize, min_b: usize) -> usize {
    if active == 0 {
        return 0;
    }
    let target = active.max(min_b).next_power_of_two();
    if prev >= active && prev >= min_b && (prev <= min_b * 2 || active * 4 > prev) {
        return prev;
    }
    target
}

struct Dynamic3dMeshWriter<'a> {
    positions: &'a mut Vec<[f32; 3]>,
    normals: &'a mut Vec<[f32; 3]>,
    uvs: &'a mut Vec<[f32; 2]>,
    colors: &'a mut Vec<[f32; 4]>,
    indices: &'a mut Vec<u32>,
    v_count: usize,
    i_count: usize,
    min: Vec3,
    max: Vec3,
}

impl<'a> Dynamic3dMeshWriter<'a> {
    fn new(mesh: &'a mut Mesh, verts_needed: usize, indices_needed: usize) -> Self {
        let Some(Indices::U32(indices)) = mesh.indices_mut() else {
            unreachable!("dynamic 3d mesh requires u32 indices");
        };
        let padded_i = bucketed_count(indices.len(), indices_needed, 128);
        indices.resize(padded_i, 0);
        let indices_ptr: *mut Vec<u32> = indices;

        let (mut positions, mut normals, mut uvs, mut colors) = (None, None, None, None);
        for (attr, data) in mesh.attributes_mut() {
            match data {
                VertexAttributeValues::Float32x2(v) => {
                    let padded_v = bucketed_count(v.len(), verts_needed, 128);
                    v.resize(padded_v, [0.0; 2]);
                    uvs = Some(v);
                }
                VertexAttributeValues::Float32x3(v) => {
                    let padded_v = bucketed_count(v.len(), verts_needed, 128);
                    v.resize(padded_v, [0.0; 3]);
                    if attr.id == Mesh::ATTRIBUTE_POSITION.id {
                        positions = Some(v);
                    } else {
                        normals = Some(v);
                    }
                }
                VertexAttributeValues::Float32x4(v) => {
                    let padded_v = bucketed_count(v.len(), verts_needed, 128);
                    v.resize(padded_v, [0.0; 4]);
                    colors = Some(v);
                }
                _ => unreachable!("unexpected 3d surface mesh attribute"),
            }
        }
        // SAFETY: `indices` and vertex attribute vectors live in disjoint fields of `Mesh`.
        let indices = unsafe { &mut *indices_ptr };
        Self {
            positions: positions.unwrap(),
            normals: normals.unwrap(),
            uvs: uvs.unwrap(),
            colors: colors.unwrap(),
            indices,
            v_count: 0,
            i_count: 0,
            min: Vec3::splat(f32::INFINITY),
            max: Vec3::splat(f32::NEG_INFINITY),
        }
    }

    #[inline]
    fn push_vertex(&mut self, pos: Vec3, normal: Vec3, uv: [f32; 2], color: [f32; 4]) -> u32 {
        let vi = self.v_count;
        self.positions[vi] = pos.to_array();
        self.normals[vi] = normal.to_array();
        self.uvs[vi] = uv;
        self.colors[vi] = color;
        self.min = self.min.min(pos);
        self.max = self.max.max(pos);
        self.v_count += 1;
        vi as u32
    }

    #[inline]
    fn push_tri(&mut self, a: u32, b: u32, c: u32) {
        let ii = self.i_count;
        self.indices[ii] = a;
        self.indices[ii + 1] = b;
        self.indices[ii + 2] = c;
        self.i_count += 3;
    }

    #[inline]
    fn push_flat_tri(&mut self, p0: Vec3, c0: [f32; 4], p1: Vec3, c1: [f32; 4], p2: Vec3, c2: [f32; 4]) {
        let n = (p1 - p0).cross(p2 - p0).normalize_or(Vec3::Y);
        let a = self.push_vertex(p0, n, [0.0, 0.0], c0);
        let b = self.push_vertex(p1, n, [1.0, 0.0], c1);
        let c = self.push_vertex(p2, n, [0.5, 1.0], c2);
        self.push_tri(a, b, c);
    }

    fn finish(self) -> Option<Aabb> {
        if self.i_count < self.indices.len() {
            self.indices[self.i_count..].fill(0);
        }
        if self.i_count == 0 || !self.min.is_finite() || !self.max.is_finite() {
            return None;
        }
        Some(Aabb::from_min_max(
            self.min - Vec3::splat(0.12),
            self.max + Vec3::splat(0.12),
        ))
    }
}

/// Sculpted 5-sided faceted ice crystal shard (15 flat-shaded tris = 45 verts).
const CRYSTAL_VERTS: usize = 45;
const CRYSTAL_INDICES: usize = 45;
const MAX_ICE_SHARDS: usize = 220;
const MAX_PERIMETER_ICE_SHARDS: usize = 148;

struct IceShardSpec {
    root: Vec3,
    outward: Vec3,
    tilt_rad: f32,
    length: f32,
    radius: f32,
    spin: f32,
    frozen: bool,
}

#[derive(Default)]
struct IceCrystalBatch {
    shards: Vec<IceShardSpec>,
    last_signature: u64,
    dirty: bool,
}

impl IceCrystalBatch {
    fn clear(&mut self) {
        self.shards.clear();
        self.last_signature = 0;
        self.dirty = true;
    }

    fn sync(&mut self, mirror: &SurfaceFieldMirror) {
        let ice_cells = mirror.active_channel(ELEM_ICE);
        if ice_cells.is_empty() {
            if !self.shards.is_empty() || self.last_signature != 0 {
                self.shards.clear();
                self.last_signature = 0;
                self.dirty = true;
            }
            return;
        }

        // Fast order-independent digest over ice perimeter cells so steady-state ice does zero rebuilds.
        let mut sig = (ice_cells.len() as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        for &(gx, gz) in ice_cells {
            if let Some(cell) = mirror.get_cell(gx, gz) {
                let q = (cell.current[ELEM_ICE].clamp(0.0, 1.0) * 31.0).round() as u64;
                let frozen_bit = u64::from(cell.flags & SURFACE_FLAG_CRYO_POISON != 0);
                let h = hash_cell(gx, gz, (q as u32) | ((frozen_bit as u32) << 6)) as u64;
                sig ^= h.wrapping_mul(0xbf58_476d_1ce4_e5b9);
            }
        }
        if sig == self.last_signature {
            return;
        }
        self.last_signature = sig;
        self.shards.clear();
        self.dirty = true;

        let cs = mirror.cell_size();
        let dirs = [(1, 0, Vec3::X), (-1, 0, Vec3::NEG_X), (0, 1, Vec3::Z), (0, -1, Vec3::NEG_Z)];
        let cell_outward = |gx: i32, gz: i32| -> Vec3 {
            let mut out = Vec3::ZERO;
            for (dx, dz, vec) in dirs {
                let has_ice = mirror
                    .get_cell(gx + dx, gz + dz)
                    .is_some_and(|n| (n.mask & MASK_ICE) != 0 && n.current[ELEM_ICE] >= 0.20);
                if !has_ice {
                    out += vec;
                }
            }
            out
        };

        // Pass 1: Collect deterministic outward-angled hero shards along perimeter ice cells.
        for &(gx, gz) in ice_cells {
            if self.shards.len() >= MAX_PERIMETER_ICE_SHARDS {
                break;
            }
            let Some(cell) = mirror.get_cell(gx, gz) else {
                continue;
            };
            let strength = smooth(cell.current[ELEM_ICE]);
            if strength < 0.08 || !cell.world_pos().is_finite() {
                continue;
            }
            let outward = cell_outward(gx, gz);
            if outward.length_squared() < 0.25 {
                continue;
            }
            let outward = outward.normalize();
            // Thin slightly so clusters have dramatic gaps & rhythm instead of a picket fence.
            if hash_f32(gx, gz, 11) > 0.78 {
                continue;
            }
            let frozen = (cell.flags & SURFACE_FLAG_CRYO_POISON) != 0;
            let perp = Vec3::new(-outward.z, 0.0, outward.x);
            let jitter_p = (hash_f32(gx, gz, 1) - 0.5) * cs * 0.42;
            let root_base = ground_point(
                cell,
                outward.x * cs * 0.34 + perp.x * jitter_p,
                outward.z * cs * 0.34 + perp.z * jitter_p,
            );

            // Primary hero ice shard jutting dramatically outward from the frozen rim.
            let yaw_j = (hash_f32(gx, gz, 2) - 0.5) * 0.42;
            let main_dir = (outward * yaw_j.cos() + perp * yaw_j.sin()).normalize();
            let main_len = (0.34 + 0.42 * hash_f32(gx, gz, 3)) * strength;
            let main_rad = (0.056 + 0.048 * hash_f32(gx, gz, 4)) * (0.55 + 0.45 * strength);
            let main_tilt = 0.68 + 0.44 * hash_f32(gx, gz, 5); // ~39°..64° outward
            self.shards.push(IceShardSpec {
                root: root_base,
                outward: main_dir,
                tilt_rad: main_tilt,
                length: main_len,
                radius: main_rad,
                spin: hash_f32(gx, gz, 6) * TAU,
                frozen,
            });

            // 1-2 smaller flanking crystal splinters to form a sculptural cluster.
            let sub_count = if hash_f32(gx, gz, 7) < 0.62 { 2 } else { 1 };
            for s in 0..sub_count {
                if self.shards.len() >= MAX_PERIMETER_ICE_SHARDS {
                    break;
                }
                let side_sign = if s == 0 { 1.0 } else { -1.0 };
                let fan = side_sign * (0.42 + 0.36 * hash_f32(gx, gz, 20 + s as u32));
                let dir = (main_dir * fan.cos() + perp * fan.sin()).normalize();
                let sub_root = root_base + perp * (side_sign * 0.08) - main_dir * 0.04;
                self.shards.push(IceShardSpec {
                    root: sub_root,
                    outward: dir,
                    tilt_rad: (main_tilt + 0.22 + 0.18 * hash_f32(gx, gz, 30 + s as u32)).min(1.26),
                    length: main_len * (0.46 + 0.24 * hash_f32(gx, gz, 40 + s as u32)),
                    radius: main_rad * (0.58 + 0.20 * hash_f32(gx, gz, 50 + s as u32)),
                    spin: hash_f32(gx, gz, 60 + s as u32) * TAU,
                    frozen,
                });
            }
        }

        // Pass 2: Sparse sculptural crystal outcrops scattered organically inside the ice interior.
        for &(gx, gz) in ice_cells {
            if self.shards.len() >= MAX_ICE_SHARDS {
                break;
            }
            let Some(cell) = mirror.get_cell(gx, gz) else {
                continue;
            };
            let strength = smooth(cell.current[ELEM_ICE]);
            if strength < 0.16 || !cell.world_pos().is_finite() {
                continue;
            }
            if cell_outward(gx, gz).length_squared() >= 0.25 {
                continue;
            }
            // Coarse 2x2 patch gate + per-cell pick gives natural crystal clusters with open glassy lanes.
            if hash_f32(gx.div_euclid(2), gz.div_euclid(2), 71) > 0.56 {
                continue;
            }
            if hash_f32(gx, gz, 73) > 0.30 {
                continue;
            }
            let frozen = (cell.flags & SURFACE_FLAG_CRYO_POISON) != 0;
            let jx = (hash_f32(gx, gz, 74) - 0.5) * cs * 0.65;
            let jz = (hash_f32(gx, gz, 75) - 0.5) * cs * 0.65;
            let root_base = ground_point(cell, jx, jz);

            let yaw = hash_f32(gx, gz, 76) * TAU;
            let main_dir = Vec3::new(yaw.cos(), 0.0, yaw.sin());
            let main_len = (0.22 + 0.26 * hash_f32(gx, gz, 77)) * strength;
            let main_rad = (0.044 + 0.034 * hash_f32(gx, gz, 78)) * (0.55 + 0.45 * strength);
            let main_tilt = 0.20 + 0.34 * hash_f32(gx, gz, 79); // ~11°..31° upright-angled spire
            self.shards.push(IceShardSpec {
                root: root_base,
                outward: main_dir,
                tilt_rad: main_tilt,
                length: main_len,
                radius: main_rad,
                spin: hash_f32(gx, gz, 80) * TAU,
                frozen,
            });

            // 1-2 lower flanking splinters fanning outward around the base like a natural crystal druse.
            let sub_count = if hash_f32(gx, gz, 81) < 0.58 { 2 } else { 1 };
            for s in 0..sub_count {
                if self.shards.len() >= MAX_ICE_SHARDS {
                    break;
                }
                let ang = yaw
                    + (s as f32 + 1.0) * (TAU / 3.0)
                    + (hash_f32(gx, gz, 82 + s as u32) - 0.5) * 0.85;
                let dir = Vec3::new(ang.cos(), 0.0, ang.sin());
                let sub_root = root_base + dir * 0.055;
                self.shards.push(IceShardSpec {
                    root: sub_root,
                    outward: dir,
                    tilt_rad: (0.48 + 0.44 * hash_f32(gx, gz, 90 + s as u32)).min(1.08),
                    length: main_len * (0.48 + 0.24 * hash_f32(gx, gz, 95 + s as u32)),
                    radius: main_rad * (0.58 + 0.22 * hash_f32(gx, gz, 100 + s as u32)),
                    spin: hash_f32(gx, gz, 105 + s as u32) * TAU,
                    frozen,
                });
            }
        }
    }

    fn write(&mut self, mesh: &mut Mesh) -> Option<Aabb> {
        self.dirty = false;
        let total_v = self.shards.len() * CRYSTAL_VERTS;
        let total_i = self.shards.len() * CRYSTAL_INDICES;
        let mut w = Dynamic3dMeshWriter::new(mesh, total_v, total_i);

        for shard in &self.shards {
            let side = Vec3::Y.cross(shard.outward).normalize_or(Vec3::X);
            let (st, ct) = shard.tilt_rad.sin_cos();
            let up = (Vec3::Y * ct + shard.outward * st).normalize();
            let fwd = side.cross(up).normalize();

            let root = shard.root - up * 0.045;
            let shoulder_h = shard.length * 0.42;
            let apex = root + up * shard.length;

            let mut base_ring = [Vec3::ZERO; 5];
            let mut mid_ring = [Vec3::ZERO; 5];
            for k in 0..5 {
                let a = shard.spin + k as f32 * (TAU / 5.0);
                let (sa, ca) = a.sin_cos();
                let radial = side * ca + fwd * sa;
                // Slightly asymmetric crystal cross-section reads much more sculptural than regular cylinder.
                let asym = 0.84 + 0.28 * ((k * 2) % 5) as f32 * 0.25;
                base_ring[k] = root + radial * (shard.radius * asym);
                mid_ring[k] = root + up * shoulder_h + radial * (shard.radius * 1.06 * asym);
            }

            let (c_base, c_mid, c_tip) = if shard.frozen {
                (
                    [0.14, 0.56, 0.52, 1.0],
                    [0.36, 0.94, 0.82, 1.0],
                    [0.92, 1.0, 0.96, 1.0],
                )
            } else {
                // Prismatic deep sapphire-blue base -> vivid turquoise mid -> crisp glacial-white tip.
                (
                    [0.09, 0.32, 0.84, 1.0],
                    [0.34, 0.84, 1.0, 1.0],
                    [1.0, 1.0, 1.0, 1.0],
                )
            };

            for k in 0..5 {
                let next = (k + 1) % 5;
                let facet_tint = 0.72 + 0.36 * (k as f32 / 4.0);
                let cb = [
                    (c_base[0] * facet_tint).min(1.0),
                    (c_base[1] * facet_tint).min(1.0),
                    (c_base[2] * facet_tint).min(1.0),
                    1.0,
                ];
                let cm = [
                    (c_mid[0] * facet_tint).min(1.0),
                    (c_mid[1] * facet_tint).min(1.0),
                    (c_mid[2] * facet_tint).min(1.0),
                    1.0,
                ];
                // Lower prism bevel quad (outward CCW)
                w.push_flat_tri(base_ring[next], cb, base_ring[k], cb, mid_ring[k], cm);
                w.push_flat_tri(base_ring[next], cb, mid_ring[k], cm, mid_ring[next], cm);
                // Upper crystal spear tip facet
                w.push_flat_tri(mid_ring[next], cm, mid_ring[k], cm, apex, c_tip);
            }
        }
        w.finish()
    }
}

/// Smooth 3-ring × 10-segment glossy acid bubble dome (31 verts, 50 tris = 150 indices).
const BUBBLE_SEGS: usize = 10;
const BUBBLE_VERTS: usize = 1 + BUBBLE_SEGS * 3;
const BUBBLE_INDICES: usize = BUBBLE_SEGS * 15;
const MAX_ACID_BUBBLES: usize = 52;

struct AcidBubble {
    pos: Vec3,
    radius: f32,
    age: f32,
    life: f32,
    seed: f32,
    frozen: bool,
}

#[derive(Default)]
struct AcidBubblePool {
    bubbles: Vec<AcidBubble>,
    sampler: CellSampler,
    credit: f32,
}

impl AcidBubblePool {
    fn clear(&mut self) {
        self.bubbles.clear();
        self.sampler = default();
        self.credit = 0.0;
    }

    fn step(
        &mut self,
        mirror: &SurfaceFieldMirror,
        rng: &mut Rng,
        sparks: &mut Sprites,
        dt: f32,
    ) {
        // Advance existing bubbles; when one pops, emit a crisp neon-lime splash crown!
        self.bubbles.retain_mut(|b| {
            let speed = if b.frozen { 0.14 } else { 1.0 };
            b.age += dt * speed;
            if b.age >= b.life {
                if !b.frozen {
                    let splash_n = if b.radius > 0.15 { 4 } else { 2 };
                    for k in 0..splash_n {
                        if sparks.particles.len() >= sparks.limit {
                            break;
                        }
                        let a = b.seed * TAU + k as f32 * (TAU / splash_n as f32) + rng.range(-0.3, 0.3);
                        let (sa, ca) = a.sin_cos();
                        let dir = Vec3::new(ca, 0.0, sa);
                        let p = b.pos + dir * (b.radius * 0.72) + Vec3::Y * (b.radius * 0.45);
                        let vel = dir * rng.range(0.65, 1.35) + Vec3::Y * rng.range(1.45, 2.35);
                        sparks.push(Particle::new(
                            Sprite::Spark(LIME),
                            p,
                            vel,
                            rng.range(0.032, 0.058),
                            rng.range(0.16, 0.28),
                            rng.unit(),
                        ));
                    }
                }
                return false;
            }
            true
        });

        let cells = mirror.active_channel(ELEM_POISON);
        if cells.is_empty() {
            self.credit = 0.0;
            self.sampler = default();
            return;
        }
        let cs = mirror.cell_size();
        let target = coverage(cells.len() as f32 * cs * cs, 3.0, 46).max(1.0);
        let prime = self.sampler.0.is_none();
        self.credit += if prime { target } else { dt * target / 1.12 };
        let count = (self.credit as usize).min(MAX_ACID_BUBBLES - self.bubbles.len());
        self.credit = self.credit.fract();

        for _ in 0..count {
            let Some(cell) = self.sampler.pick(rng, mirror, cells) else {
                continue;
            };
            if cell.mask & MASK_POISON == 0 && cell.current[ELEM_POISON] <= 0.10 {
                continue;
            }
            let pos = ground_point(
                cell,
                cs * rng.range(-0.42, 0.42),
                cs * rng.range(-0.42, 0.42),
            );
            // Multi-scale sizes: 30% big glossy hero domes (0.17..0.27m), 70% smaller bubbling domes.
            let hero = rng.unit() < 0.30;
            let radius = if hero {
                rng.range(0.17, 0.265)
            } else {
                rng.range(0.075, 0.155)
            };
            let life = if hero {
                rng.range(1.05, 1.65)
            } else {
                rng.range(0.68, 1.25)
            };
            let frozen = (cell.flags & SURFACE_FLAG_CRYO_POISON) != 0;
            let mut bubble = AcidBubble {
                pos,
                radius,
                age: 0.0,
                life,
                seed: rng.unit(),
                frozen,
            };
            if prime {
                bubble.age = life * rng.range(0.05, 0.85);
            }
            self.bubbles.push(bubble);
        }
    }

    fn write(&self, mesh: &mut Mesh) -> Option<Aabb> {
        let total_v = self.bubbles.len() * BUBBLE_VERTS;
        let total_i = self.bubbles.len() * BUBBLE_INDICES;
        let mut w = Dynamic3dMeshWriter::new(mesh, total_v, total_i);

        let key_dir = Vec3::new(0.42, 0.82, 0.38).normalize();
        // Elevation angles for the 3 dome rings (slightly rooted into sludge -> smooth dome cap).
        let phis = [0.06_f32, 0.56_f32, 1.08_f32];

        for b in &self.bubbles {
            let t = (b.age / b.life).clamp(0.0, 1.0);
            let grow = smooth(t / 0.32);
            let tension = smooth((t - 0.72) / 0.28);
            let wobble = 1.0 + 0.075 * tension * (t * 28.0 + b.seed * TAU).sin();
            let r_xz = b.radius * (0.28 + 0.72 * grow) * (1.0 + 0.10 * tension);
            let r_y = b.radius * (0.22 + 0.74 * grow) * wobble;

            let color_for = |n: Vec3, ring_t: f32| -> [f32; 4] {
                let spec = n.dot(key_dir);
                // Crisp comic white crescent highlight on the upper-sunward dome quadrant.
                let crescent = if spec > 0.76 { 1.0 } else { 0.0 };
                let rim_glow = (1.0 - n.y.clamp(0.0, 1.0)).powi(2) * 0.20;
                let (base, top) = if b.frozen {
                    (Vec3::new(0.04, 0.32, 0.34), Vec3::new(0.28, 0.98, 0.80))
                } else {
                    (Vec3::new(0.04, 0.26, 0.02), Vec3::new(0.56, 0.98, 0.06))
                };
                let c = base
                    .lerp(top, ring_t)
                    .lerp(Vec3::new(1.0, 1.0, 0.94), crescent)
                    + Vec3::new(0.14, 0.30, 0.02) * rim_glow;
                [c.x.min(1.0), c.y.min(1.0), c.z.min(1.0), 1.0]
            };

            let mut rings = [[0u32; BUBBLE_SEGS]; 3];
            for (ri, &phi) in phis.iter().enumerate() {
                let (sp, cp) = phi.sin_cos();
                let ring_t = (ri as f32 + 0.35) / 2.6;
                for s in 0..BUBBLE_SEGS {
                    let a = s as f32 * (TAU / BUBBLE_SEGS as f32);
                    let (sa, ca) = a.sin_cos();
                    let n = Vec3::new(ca * cp, sp, sa * cp).normalize();
                    let p = b.pos + Vec3::new(ca * cp * r_xz, (sp - 0.06) * r_y + 0.015, sa * cp * r_xz);
                    rings[ri][s] = w.push_vertex(p, n, [s as f32 / BUBBLE_SEGS as f32, ring_t], color_for(n, ring_t));
                }
            }
            let apex_pos = b.pos + Vec3::Y * (r_y * 0.94 + 0.015);
            let apex = w.push_vertex(apex_pos, Vec3::Y, [0.5, 1.0], color_for(Vec3::Y, 1.0));

            for s in 0..BUBBLE_SEGS {
                let next = (s + 1) % BUBBLE_SEGS;
                // Ring 0 -> Ring 1 (outward CCW)
                w.push_tri(rings[0][next], rings[0][s], rings[1][s]);
                w.push_tri(rings[0][next], rings[1][s], rings[1][next]);
                // Ring 1 -> Ring 2
                w.push_tri(rings[1][next], rings[1][s], rings[2][s]);
                w.push_tri(rings[1][next], rings[2][s], rings[2][next]);
                // Ring 2 -> Apex
                w.push_tri(rings[2][next], rings[2][s], apex);
            }
        }
        w.finish()
    }
}

pub struct SurfaceFieldVfxState {
    rng: Rng,
    flames: Sprites,
    embers: Sprites,
    ice: Sprites,
    gas: Sprites,
    steam: Sprites,
    rings: Sprites,
    star_flares: Sprites,
    electric: Ribbons,
    thermo: Ribbons,
    superconduct: Ribbons,
    ice_crystals: IceCrystalBatch,
    acid_bubbles: AcidBubblePool,
    arc_clock: f32,
    bounds: [Option<Aabb>; 12],
}

impl Default for SurfaceFieldVfxState {
    fn default() -> Self {
        Self {
            rng: Rng::INITIAL,
            flames: Sprites::new(220),
            embers: Sprites::new(180),
            ice: Sprites::new(140),
            gas: Sprites::new(220),
            steam: Sprites::new(120),
            rings: Sprites::new(64),
            star_flares: Sprites::new(160),
            electric: Ribbons::new(768),
            thermo: Ribbons::new(320),
            superconduct: Ribbons::new(128),
            ice_crystals: IceCrystalBatch::default(),
            acid_bubbles: AcidBubblePool::default(),
            arc_clock: ARC_PERIOD,
            bounds: [None; 12],
        }
    }
}

impl SurfaceFieldVfxState {
    pub fn clear(&mut self) {
        for pool in [
            &mut self.flames,
            &mut self.embers,
            &mut self.ice,
            &mut self.gas,
            &mut self.steam,
            &mut self.rings,
            &mut self.star_flares,
        ] {
            pool.clear();
        }
        self.electric.clear();
        self.thermo.clear();
        self.superconduct.clear();
        self.ice_crystals.clear();
        self.acid_bubbles.clear();
        self.rng = Rng::INITIAL;
        self.arc_clock = ARC_PERIOD;
        self.bounds.fill(None);
    }

    fn burst(&mut self, b: &SurfaceBurstEvent) {
        if !b.pos.is_finite() {
            return;
        }
        let rng = &mut self.rng;
        let pos = b.pos + Vec3::Y * 0.10;
        match b.kind {
            BURST_STEAM => {
                for _ in 0..rng.count(4, 5) {
                    let dir = rng.radial();
                    let drift = dir * rng.range(0.19, 0.57) + Vec3::Y * rng.range(0.65, 1.42);
                    self.steam.push(Particle::new(
                        Sprite::Steam,
                        pos + dir * rng.range(0.0, 0.19),
                        drift,
                        0.45,
                        rng.range(0.55, 0.85),
                        rng.unit(),
                    ));
                }
            }
            BURST_IGNITE_BLAST => {
                for i in 0..rng.count(5, 6) {
                    let dir = rng.radial();
                    let velocity = dir * rng.range(0.52, 1.65) + Vec3::Y * rng.range(0.74, 2.08);
                    self.flames.push(Particle::new(
                        Sprite::Blast { acid: i % 3 == 1 },
                        pos + dir * 0.12,
                        velocity,
                        rng.range(0.65, 1.15),
                        rng.range(0.32, 0.57),
                        rng.unit(),
                    ));
                }
                for i in 0..rng.count(10, 14) {
                    self.embers
                        .spark(rng, pos, if i % 3 == 1 { LIME } else { GOLD }, 4.35);
                }
            }
            BURST_THUNDER_WARN => {
                // Ground warning ring intentionally omitted; strike visual impact is driven by
                // `VFX_ThermoThunderStrike.dvfx.json` + ground impact sparks on `BURST_THUNDER_STRIKE`.
            }
            BURST_THUNDER_STRIKE => {
                // Main sky-to-ground lightning uses `VFX_ThermoThunderStrike.dvfx.json` (`builtin/cel_thunder`),
                // spawned on `thermo_strike` in `ElementalSurfaceManager.ts`; keep fast red+gold explosion sparks here.
                const CRIMSON_SPARK: Vec3 = Vec3::new(1.55, 0.14, 0.04);
                for i in 0..24 {
                    self.embers.spark(
                        rng,
                        pos,
                        if i % 2 == 0 { GOLD } else { CRIMSON_SPARK },
                        5.2,
                    );
                }
            }
            BURST_SUPERCONDUCT_ARC if b.end_pos.is_finite() => {
                self.superconduct.discharge(rng, b.pos, b.end_pos, false);
                for p in [b.pos, b.end_pos] {
                    for _ in 0..4 {
                        self.embers.spark(rng, p, CYAN, 1.95);
                    }
                }
            }
            _ => {}
        }
    }

    fn step(&mut self, mirror: &SurfaceFieldMirror, bursts: &[SurfaceBurstEvent], dt: f32) {
        if !dt.is_finite() || dt <= 0.0 {
            return;
        }
        for pool in [
            &mut self.flames,
            &mut self.embers,
            &mut self.ice,
            &mut self.gas,
            &mut self.steam,
            &mut self.rings,
            &mut self.star_flares,
        ] {
            pool.particles.retain_mut(|p| p.advance(dt));
        }
        self.arc_clock += dt;
        let ground_dt = self.arc_clock - self.arc_clock % ARC_PERIOD;
        self.arc_clock -= ground_dt;
        self.electric.advance(dt, ground_dt);
        self.thermo.advance(dt, ground_dt);
        self.superconduct.advance(dt, ground_dt);
        for burst in bursts {
            self.burst(burst);
        }
        if ground_dt > 0.0 {
            self.electric.short_arcs(
                mirror,
                &mut self.rng,
                &mut self.embers,
                &mut self.star_flares,
                false,
            );
            self.thermo.short_arcs(
                mirror,
                &mut self.rng,
                &mut self.embers,
                &mut self.star_flares,
                true,
            );
        }
        self.flames.emit(mirror, &mut self.rng, dt, Sprite::Flame);
        self.embers.emit(mirror, &mut self.rng, dt, Sprite::Ember);
        self.ice.emit(mirror, &mut self.rng, dt, Sprite::Mist);
        self.star_flares
            .emit(mirror, &mut self.rng, dt, Sprite::Frost);
        self.gas
            .emit(mirror, &mut self.rng, dt, Sprite::Gas { frozen: false });
        self.ice_crystals.sync(mirror);
        self.acid_bubbles
            .step(mirror, &mut self.rng, &mut self.embers, dt);
    }
}

/// Keep a conservative culling box until it is escaped or becomes substantially too big.
/// The first upload may precede the deferred entity spawn, hence the visibility fallback.
fn publish(
    entity: Entity,
    cached: &mut Option<Aabb>,
    next: Option<Aabb>,
    commands: &mut Commands,
    vis_query: &mut Query<&mut Visibility>,
) {
    let visibility = if let Some(bounds) = next {
        let update = cached.is_none_or(|old| {
            bounds.min().cmplt(old.min()).any()
                || bounds.max().cmpgt(old.max()).any()
                || (old.half_extents - bounds.half_extents * 2.0).max_element() > 0.6
        });
        if update {
            let mut padded = bounds;
            padded.half_extents = padded.half_extents * 1.15 + bevy::math::Vec3A::splat(0.22);
            commands.entity(entity).insert((NoAutoAabb, padded));
            *cached = Some(padded);
        }
        Visibility::Inherited
    } else {
        Visibility::Hidden
    };
    crate::surface_field::set_surface_visibility(entity, visibility, commands, vis_query);
}

/// Steps all elemental surface particle & ribbon pools and uploads active batches into their
/// bucketed meshes.
#[allow(clippy::too_many_arguments)]
pub fn step_and_upload_surface_vfx(
    state: &mut SurfaceFieldVfxState,
    mirror: &SurfaceFieldMirror,
    bursts: &[SurfaceBurstEvent],
    dt: f32,
    camera_gt: GlobalTransform,
    handles: &SurfaceVfxBatchHandles,
    commands: &mut Commands,
    meshes: &mut Assets<Mesh>,
    vis_query: &mut Query<&mut Visibility>,
) {
    let running = dt.is_finite() && dt > 0.0;
    state.step(mirror, bursts, dt);
    let camera_pos = camera_gt.translation();
    let rotation = camera_gt.rotation();
    let camera_rot = if rotation.is_finite() && rotation.is_normalized() {
        rotation
    } else {
        Quat::IDENTITY
    };
    for (i, (pool, (ent, mesh, _), sort)) in [
        (&mut state.flames, &handles.fire_flames, true),
        (&mut state.embers, &handles.fire_embers, false),
        (&mut state.ice, &handles.ice_mist, true),
        (&mut state.gas, &handles.poison_gas, true),
        (&mut state.steam, &handles.steam_puffs, true),
        (&mut state.rings, &handles.warn_rings, false),
        (&mut state.star_flares, &handles.star_flares, false),
    ]
    .into_iter()
    .enumerate()
    {
        if !running && !pool.particles.is_empty() {
            continue;
        }
        let bounds = if pool.particles.is_empty() {
            None
        } else {
            meshes
                .get_mut(mesh)
                .map(|m| pool.write(m.into_inner(), camera_pos, camera_rot, sort))
        };
        publish(*ent, &mut state.bounds[i], bounds, commands, vis_query);
    }
    for (i, (pool, (ent, mesh, _))) in [
        (&mut state.electric, &handles.arc_electric),
        (&mut state.thermo, &handles.arc_thermo),
        (&mut state.superconduct, &handles.arc_superconduct),
    ]
    .into_iter()
    .enumerate()
    {
        if pool.segments > 0 && (!running || !pool.dirty) {
            continue;
        }
        let bounds = if pool.segments == 0 {
            None
        } else {
            meshes
                .get_mut(mesh)
                .and_then(|m| pool.write(m.into_inner()))
        };
        publish(*ent, &mut state.bounds[7 + i], bounds, commands, vis_query);
    }

    // 3D sculpted ice crystal rim shards (zero uploads during steady-state ice).
    if state.ice_crystals.dirty {
        let (ent, mesh, _) = &handles.ice_crystals;
        let bounds = if state.ice_crystals.shards.is_empty() {
            state.ice_crystals.dirty = false;
            None
        } else {
            meshes
                .get_mut(mesh)
                .and_then(|m| state.ice_crystals.write(m.into_inner()))
        };
        publish(*ent, &mut state.bounds[10], bounds, commands, vis_query);
    }

    // 3D glossy multi-scale acid bubbles.
    {
        let (ent, mesh, _) = &handles.acid_bubbles;
        if running || state.acid_bubbles.bubbles.is_empty() {
            let bounds = if state.acid_bubbles.bubbles.is_empty() {
                None
            } else {
                meshes
                    .get_mut(mesh)
                    .and_then(|m| state.acid_bubbles.write(m.into_inner()))
            };
            publish(*ent, &mut state.bounds[11], bounds, commands, vis_query);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::surface_field::{create_lightning_ribbon_mesh, SurfaceCellDelta};
    use dojo_render::vfx_particle_batch::billboard_batch_mesh;

    fn field(count: i32) -> SurfaceFieldMirror {
        let mut field = SurfaceFieldMirror::default();
        for i in 0..count {
            field.apply_delta(SurfaceCellDelta {
                gx: i % 30,
                gz: i / 30,
                ground_y: 0.0,
                mask: 0xf,
                normal: Vec3::Y,
                flags: SURFACE_FLAG_THERMO_ELECTRIC
                    | SURFACE_FLAG_CRYO_POISON
                    | SURFACE_FLAG_SPREAD_FRONT,
                target: [1.0; 4],
            });
        }
        field.step_fade(0.2);
        field
    }

    fn event(kind: u32) -> SurfaceBurstEvent {
        SurfaceBurstEvent {
            kind,
            pos: Vec3::X,
            end_pos: Vec3::Z * 3.0,
            param: 0.35,
        }
    }

    #[test]
    fn area_budget_and_stepped_ground_arcs_survive_pause_and_clear() {
        let mut s = SurfaceFieldVfxState::default();
        let small = field(5);
        let large = field(600);
        s.step(&small, &[], 0.01);
        let small_count = s.flames.particles.len();
        let storage = s.flames.particles.as_ptr();
        s.clear();
        s.step(&large, &[], 0.01);
        assert!(s.flames.particles.len() > small_count);
        assert_eq!(s.electric.strands.len(), 64);
        assert!(s
            .gas
            .particles
            .iter()
            .all(|p| matches!(p.kind, Sprite::Gas { frozen: true })));
        let mut ribbon = create_lightning_ribbon_mesh(1024);
        assert!(s.electric.write(&mut ribbon).is_some());
        let age = s.flames.particles[0].age;
        let seed = s.rng.0;
        s.step(&large, &[event(BURST_THUNDER_WARN)], 0.0);
        assert_eq!(s.flames.particles[0].age, age);
        assert!(s.rings.particles.is_empty());
        assert_eq!(s.rng.0, seed);
        assert!(!s.electric.dirty);
        s.step(&large, &[], 0.01);
        assert!(s.electric.dirty);
        for _ in 0..120 {
            s.step(
                &large,
                &[
                    event(BURST_IGNITE_BLAST),
                    event(BURST_THUNDER_STRIKE),
                    event(BURST_SUPERCONDUCT_ARC),
                ],
                1.0 / 60.0,
            );
            assert!(s.flames.particles.len() <= 220 && s.embers.particles.len() <= 180);
            assert!(s.ice.particles.len() <= 140 && s.gas.particles.len() <= 220);
            assert!(
                s.electric.segments <= 768
                    && s.thermo.segments <= 320
                    && s.superconduct.segments <= 128
            );
        }
        assert_eq!(s.flames.particles.as_ptr(), storage);
        s.clear();
        assert!(s.flames.particles.is_empty() && s.thermo.strands.is_empty());
        assert_eq!(s.rng.0, Rng::INITIAL.0);
    }

    #[test]
    fn bursts_pin_endpoints_and_expire_on_pie_time() {
        let mut s = SurfaceFieldVfxState::default();
        let mirror = SurfaceFieldMirror::default();
        let bursts = [
            BURST_STEAM,
            BURST_IGNITE_BLAST,
            BURST_THUNDER_WARN,
            BURST_THUNDER_STRIKE,
            BURST_SUPERCONDUCT_ARC,
        ]
        .map(event);
        s.step(&mirror, &bursts, 0.01);
        assert!((4..=5).contains(&s.steam.particles.len()));
        assert!((5..=6).contains(&s.flames.particles.len()));
        assert!((42..=46).contains(&s.embers.particles.len()));
        assert!(
            s.rings.particles.is_empty(),
            "Ground red warning ring intentionally removed for BURST_THUNDER_WARN"
        );
        assert!(
            s.thermo.strands.is_empty(),
            "Thermo strike main lightning now spawns via VFX_ThermoThunderStrike (builtin/cel_thunder)"
        );
        let chain = &s.superconduct.strands[0];
        assert_eq!(chain.points[0], bursts[4].pos);
        assert_eq!(chain.points[chain.segments], bursts[4].end_pos);
        s.step(&mirror, &[], 0.29);
        assert!(!s.superconduct.strands.is_empty());
        s.step(&mirror, &[], 0.07);
        assert!(s.superconduct.strands.is_empty() && s.rings.particles.is_empty());
    }

    #[test]
    fn ice_crystals_acid_bubbles_and_star_flares_build_bounded_meshes() {
        let mut s = SurfaceFieldVfxState::default();
        let mirror = field(64);
        s.step(&mirror, &[], 0.05);
        assert!(
            !s.ice_crystals.shards.is_empty() && s.ice_crystals.shards.len() <= MAX_ICE_SHARDS,
            "Ice perimeter must spawn bounded 3D crystal shards"
        );
        assert!(
            !s.acid_bubbles.bubbles.is_empty() && s.acid_bubbles.bubbles.len() <= MAX_ACID_BUBBLES,
            "Poison surface must spawn bounded 3D acid bubbles"
        );
        assert!(
            !s.star_flares.particles.is_empty(),
            "Ice/Electric must populate 4-point star flares"
        );
        let mut crystal_mesh = create_dynamic_3d_surface_mesh(128, 128);
        assert!(s.ice_crystals.write(&mut crystal_mesh).is_some());
        assert!(!s.ice_crystals.dirty);
        // Steady-state re-step does not dirty crystal geometry.
        s.step(&mirror, &[], 0.016);
        assert!(!s.ice_crystals.dirty);

        let mut bubble_mesh = create_dynamic_3d_surface_mesh(128, 128);
        assert!(s.acid_bubbles.write(&mut bubble_mesh).is_some());

        s.clear();
        assert!(s.ice_crystals.shards.is_empty());
        assert!(s.acid_bubbles.bubbles.is_empty());
        assert!(s.star_flares.particles.is_empty());
    }
}
