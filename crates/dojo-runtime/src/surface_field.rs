//! Generic PIE-isolated 4-channel ground surface field rendering runtime & batched static-ground
//! height sampler.
//!
//! Gameplay rules (elemental reactions, timers, damage) live in TypeScript (`assets/scripts/`).
//! This module only mirrors sparse cell visual states committed via zero-copy staging buffers,
//! updates the 256×256 `Rgba8Unorm` GPU field texture + terrain-conforming haloed patch mesh
//! in place, and hosts the batched particle/lightning VFX pools driven by `surface_field_vfx.rs`.

use bevy::{
    asset::RenderAssetUsages,
    camera::{primitives::Aabb, visibility::RenderLayers},
    light::{NotShadowCaster, NotShadowReceiver},
    mesh::{Indices, PrimitiveTopology, VertexAttributeValues},
    prelude::*,
};
use dojo_physics::PhysicsWorld;
use dojo_render::{
    create_surface_field_image, create_surface_patch_mesh,
    lfp_style::KeepStandardMaterial,
    vfx_particle_batch::billboard_batch_mesh, ElementalSurfaceLiveSlot, ElementalSurfaceMaterial,
    ElementalSurfacePendingWrites, ElementalSurfaceUniform, FieldTexSubRectUpload,
    LightningArcMaterial, SurfacePatchMeshWriter, VfxBuiltinAssets, VfxUberMaterial,
    SURFACE_FIELD_TEX_SIZE,
};
use dojo_schema::{CollisionChannel, PhysicsQueryFilter, PhysicsQueryRequest, ScriptVec3Doc};
use std::collections::{HashMap, HashSet};

use crate::surface_field_vfx::{
    build_surface_vfx_materials, create_dynamic_3d_surface_mesh, SurfaceFieldVfxState,
    SurfaceVfxBatchHandles,
};
use crate::{ActiveViewportState, LAYER_PIE_WORLD};

pub const ELEM_FIRE: usize = 0;
pub const ELEM_ICE: usize = 1;
pub const ELEM_ELECTRIC: usize = 2;
pub const ELEM_POISON: usize = 3;

pub const MASK_FIRE: u8 = 1 << ELEM_FIRE;
pub const MASK_ICE: u8 = 1 << ELEM_ICE;
pub const MASK_ELECTRIC: u8 = 1 << ELEM_ELECTRIC;
pub const MASK_POISON: u8 = 1 << ELEM_POISON;

/// Visual reaction state flags packed into `SurfaceCellDelta::flags`.
pub const SURFACE_FLAG_THERMO_ELECTRIC: u8 = 1 << 0;
pub const SURFACE_FLAG_CRYO_POISON: u8 = 1 << 1;
pub const SURFACE_FLAG_SUPERCONDUCT: u8 = 1 << 2;
pub const SURFACE_FLAG_SPREAD_FRONT: u8 = 1 << 3;

/// Transient visual burst event kinds (`SurfaceBurstEvent::kind`).
pub const BURST_STEAM: u32 = 1;
pub const BURST_IGNITE_BLAST: u32 = 2;
pub const BURST_THUNDER_WARN: u32 = 3;
pub const BURST_THUNDER_STRIKE: u32 = 4;
pub const BURST_SUPERCONDUCT_ARC: u32 = 5;

pub const DEFAULT_SURFACE_CELL_SIZE: f32 = 0.4;

#[derive(Clone, Copy, Debug)]
pub struct SurfaceCellDelta {
    pub gx: i32,
    pub gz: i32,
    pub ground_y: f32,
    pub mask: u8,
    pub normal: Vec3,
    pub flags: u8,
    pub target: [f32; 4],
}

/// Decodes a 4-word (`16 B`) staging record into `SurfaceCellDelta`.
pub fn unpack_surface_delta_record(words: &[u32; 4]) -> SurfaceCellDelta {
    let gx = (words[0] & 0xFFFF) as u16 as i16 as i32;
    let gz = ((words[0] >> 16) & 0xFFFF) as u16 as i16 as i32;
    let ground_y = f32::from_bits(words[1]);
    let w2 = words[2];
    let mask = (w2 & 0xFF) as u8;
    let nx = (((w2 >> 8) & 0xFF) as u8 as i8) as f32 / 127.0;
    let nz = (((w2 >> 16) & 0xFF) as u8 as i8) as f32 / 127.0;
    let ny = (1.0 - (nx * nx + nz * nz).min(0.95)).sqrt();
    let normal = Vec3::new(nx, ny, nz).normalize_or_zero();
    let normal = if normal.length_squared() < 1e-4 {
        Vec3::Y
    } else {
        normal
    };
    let flags = ((w2 >> 24) & 0xFF) as u8;

    let w3 = words[3];
    let target = [
        ((w3 & 0xFF) as f32) / 255.0,
        (((w3 >> 8) & 0xFF) as f32) / 255.0,
        (((w3 >> 16) & 0xFF) as f32) / 255.0,
        (((w3 >> 24) & 0xFF) as f32) / 255.0,
    ];
    SurfaceCellDelta {
        gx,
        gz,
        ground_y,
        mask,
        normal,
        flags,
        target,
    }
}

#[derive(Clone, Copy, Debug)]
pub struct SurfaceBurstEvent {
    pub kind: u32,
    pub pos: Vec3,
    pub end_pos: Vec3,
    pub param: f32,
}

/// Decodes an 8-word (`32 B`) staging record into `SurfaceBurstEvent`.
pub fn unpack_surface_burst_record(words: &[u32; 8]) -> SurfaceBurstEvent {
    SurfaceBurstEvent {
        kind: words[0],
        pos: Vec3::new(
            f32::from_bits(words[1]),
            f32::from_bits(words[2]),
            f32::from_bits(words[3]),
        ),
        end_pos: Vec3::new(
            f32::from_bits(words[4]),
            f32::from_bits(words[5]),
            f32::from_bits(words[6]),
        ),
        param: f32::from_bits(words[7]),
    }
}

/// Batch-samples static world ground height & normal for an in-place `[x, ref_y, z, max_step]`
/// staging buffer using Rapier `worldStatic` raycasts.
pub fn sample_ground_record_in_place(physics: &PhysicsWorld, rec: &mut [u32; 4]) {
    let x = f32::from_bits(rec[0]);
    let ref_y = f32::from_bits(rec[1]);
    let z = f32::from_bits(rec[2]);
    let max_step = f32::from_bits(rec[3]).clamp(0.4, 8.0);

    let ray_origin_y = ref_y + max_step.min(2.2);
    let max_dist = max_step * 2.0 + 1.0;

    let req = PhysicsQueryRequest::Raycast {
        origin: ScriptVec3Doc {
            x,
            y: ray_origin_y,
            z,
        },
        direction: ScriptVec3Doc {
            x: 0.0,
            y: -1.0,
            z: 0.0,
        },
        max_distance: max_dist,
        filter: PhysicsQueryFilter {
            channels: vec![CollisionChannel::WorldStatic],
            include_triggers: false,
            include_solid: true,
            include_static: true,
            include_movable: false,
            max_hits: 1,
            ..Default::default()
        },
    };
    let resp = physics.execute_query(&req);
    if let Some(hit) = resp.hits.first() {
        if (hit.point.y - ref_y).abs() <= max_step && hit.normal.y >= 0.35 {
            rec[0] = hit.point.y.to_bits();
            rec[1] = hit.normal.x.to_bits();
            rec[2] = hit.normal.z.to_bits();
            rec[3] = 1;
            return;
        }
    }
    rec[0] = ref_y.to_bits();
    rec[1] = 0.0f32.to_bits();
    rec[2] = 0.0f32.to_bits();
    rec[3] = 0;
}

/// Inbound queue populated by `dojo-web` (zero-copy staging) or native script VM and drained
/// once per frame by `step_surface_field_system`.
#[derive(Resource, Default)]
pub struct PendingSurfaceFieldWrites {
    pub configure_cell_size: Option<f32>,
    pub clear_requested: bool,
    pub deltas: Vec<(u64, SurfaceCellDelta)>,
    pub bursts: Vec<(u64, SurfaceBurstEvent)>,
}

impl PendingSurfaceFieldWrites {
    pub fn clear_all(&mut self) {
        self.configure_cell_size = None;
        self.clear_requested = false;
        self.deltas.clear();
        self.bursts.clear();
    }
}

/// Per-cell visual mirror maintained in Rust for smooth fade interpolation, GPU field texture
/// sync, and O(1) random sampling by the batched particle/lightning emitters.
#[derive(Clone, Copy, Debug)]
pub struct SurfaceMirrorCell {
    pub gx: i32,
    pub gz: i32,
    pub world_x: f32,
    pub world_z: f32,
    pub ground_y: f32,
    pub normal: Vec3,
    pub mask: u8,
    pub flags: u8,
    pub target: [f32; 4],
    pub current: [f32; 4],
    pub last_uploaded_rgba: [u8; 4],
}

impl SurfaceMirrorCell {
    #[inline]
    pub fn world_pos(&self) -> Vec3 {
        Vec3::new(self.world_x, self.ground_y, self.world_z)
    }

    #[inline]
    pub fn max_current(&self) -> f32 {
        self.current[0]
            .max(self.current[1])
            .max(self.current[2])
            .max(self.current[3])
    }

    #[inline]
    pub fn reaction_flags_vec4(&self) -> [f32; 4] {
        [
            if (self.flags & SURFACE_FLAG_THERMO_ELECTRIC) != 0 {
                1.0
            } else {
                0.0
            },
            if (self.flags & SURFACE_FLAG_CRYO_POISON) != 0 {
                1.0
            } else {
                0.0
            },
            if (self.flags & SURFACE_FLAG_SUPERCONDUCT) != 0 {
                1.0
            } else {
                0.0
            },
            if (self.flags & SURFACE_FLAG_SPREAD_FRONT) != 0 {
                1.0
            } else {
                0.0
            },
        ]
    }
}

/// Read-only visual mirror exposed to `surface_field_vfx.rs`.
pub struct SurfaceFieldMirror {
    cell_size: f32,
    cells: HashMap<(i32, i32), SurfaceMirrorCell>,
    active_all: Vec<(i32, i32)>,
    active_by_channel: [Vec<(i32, i32)>; 4],
    active_thermo: Vec<(i32, i32)>,
    active_superconduct: Vec<(i32, i32)>,
    lists_dirty: bool,
    mesh_dirty: bool,
    window_origin_gx: i32,
    window_origin_gz: i32,
    uniform_dirty: bool,
    tex_rgba: Vec<u8>,
    dirty_tex_min: Option<(u32, u32)>,
    dirty_tex_max: Option<(u32, u32)>,
    full_tex_dirty: bool,
}

impl Default for SurfaceFieldMirror {
    fn default() -> Self {
        Self::new(DEFAULT_SURFACE_CELL_SIZE)
    }
}

impl SurfaceFieldMirror {
    pub fn new(cell_size: f32) -> Self {
        let half = (SURFACE_FIELD_TEX_SIZE as i32) / 2;
        Self {
            cell_size: cell_size.clamp(0.15, 2.0),
            cells: HashMap::with_capacity(256),
            active_all: Vec::with_capacity(256),
            active_by_channel: [
                Vec::with_capacity(128),
                Vec::with_capacity(128),
                Vec::with_capacity(128),
                Vec::with_capacity(128),
            ],
            active_thermo: Vec::with_capacity(64),
            active_superconduct: Vec::with_capacity(64),
            lists_dirty: false,
            mesh_dirty: false,
            window_origin_gx: -half,
            window_origin_gz: -half,
            uniform_dirty: true,
            tex_rgba: vec![0u8; (SURFACE_FIELD_TEX_SIZE * SURFACE_FIELD_TEX_SIZE * 4) as usize],
            dirty_tex_min: None,
            dirty_tex_max: None,
            full_tex_dirty: true,
        }
    }

    #[inline]
    pub fn cell_size(&self) -> f32 {
        self.cell_size
    }

    pub fn set_cell_size(&mut self, cell_size: f32) {
        let clamped = cell_size.clamp(0.15, 2.0);
        if (self.cell_size - clamped).abs() > 1e-4 {
            self.cell_size = clamped;
            self.clear();
            self.uniform_dirty = true;
        }
    }

    pub fn clear(&mut self) {
        self.cells.clear();
        self.active_all.clear();
        for list in &mut self.active_by_channel {
            list.clear();
        }
        self.active_thermo.clear();
        self.active_superconduct.clear();
        self.lists_dirty = false;
        self.mesh_dirty = true;
        self.tex_rgba.fill(0);
        self.dirty_tex_min = None;
        self.dirty_tex_max = None;
        self.full_tex_dirty = true;
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.cells.is_empty()
    }

    #[inline]
    pub fn get_cell(&self, gx: i32, gz: i32) -> Option<&SurfaceMirrorCell> {
        self.cells.get(&(gx, gz))
    }

    #[inline]
    pub fn all_active(&self) -> &[(i32, i32)] {
        &self.active_all
    }

    #[inline]
    pub fn active_channel(&self, elem: usize) -> &[(i32, i32)] {
        &self.active_by_channel[elem.min(3)]
    }

    #[inline]
    pub fn active_thermo(&self) -> &[(i32, i32)] {
        &self.active_thermo
    }

    #[inline]
    pub fn active_superconduct(&self) -> &[(i32, i32)] {
        &self.active_superconduct
    }

    pub fn field_origin_world(&self) -> Vec2 {
        Vec2::new(
            self.window_origin_gx as f32 * self.cell_size,
            self.window_origin_gz as f32 * self.cell_size,
        )
    }

    pub fn apply_delta(&mut self, d: SurfaceCellDelta) {
        let key = (d.gx, d.gz);
        let any_target = d.target[0] > 0.002
            || d.target[1] > 0.002
            || d.target[2] > 0.002
            || d.target[3] > 0.002;

        if let Some(cell) = self.cells.get_mut(&key) {
            if (cell.ground_y - d.ground_y).abs() > 0.01
                || cell.flags != d.flags
                || cell.mask != d.mask
            {
                self.mesh_dirty = true;
                self.lists_dirty = true;
            }
            cell.ground_y = d.ground_y;
            cell.normal = d.normal;
            cell.mask = d.mask;
            cell.flags = d.flags;
            cell.target = d.target;
        } else if any_target {
            let cs = self.cell_size;
            let cell = SurfaceMirrorCell {
                gx: d.gx,
                gz: d.gz,
                world_x: (d.gx as f32 + 0.5) * cs,
                world_z: (d.gz as f32 + 0.5) * cs,
                ground_y: d.ground_y,
                normal: d.normal,
                mask: d.mask,
                flags: d.flags,
                target: d.target,
                // Start slightly visible so immediate paint feels snappy.
                current: [
                    d.target[0] * 0.25,
                    d.target[1] * 0.25,
                    d.target[2] * 0.25,
                    d.target[3] * 0.25,
                ],
                last_uploaded_rgba: [0; 4],
            };
            self.cells.insert(key, cell);
            self.mesh_dirty = true;
            self.lists_dirty = true;
            self.ensure_window_contains(d.gx, d.gz);
        }
    }

    fn ensure_window_contains(&mut self, gx: i32, gz: i32) {
        let size = SURFACE_FIELD_TEX_SIZE as i32;
        let margin = 12;
        let out_x =
            gx < self.window_origin_gx + margin || gx >= self.window_origin_gx + size - margin;
        let out_z =
            gz < self.window_origin_gz + margin || gz >= self.window_origin_gz + size - margin;
        if !out_x && !out_z {
            return;
        }
        // Recenter sliding window around the new active cell.
        self.window_origin_gx = gx - size / 2;
        self.window_origin_gz = gz - size / 2;
        self.uniform_dirty = true;
        self.rebake_full_texture();
    }

    fn rebake_full_texture(&mut self) {
        self.tex_rgba.fill(0);
        let size = SURFACE_FIELD_TEX_SIZE as i32;
        for cell in self.cells.values_mut() {
            let tx = cell.gx - self.window_origin_gx;
            let tz = cell.gz - self.window_origin_gz;
            if tx >= 0 && tx < size && tz >= 0 && tz < size {
                let rgba = [
                    (cell.current[0].clamp(0.0, 1.0) * 255.0).round() as u8,
                    (cell.current[1].clamp(0.0, 1.0) * 255.0).round() as u8,
                    (cell.current[2].clamp(0.0, 1.0) * 255.0).round() as u8,
                    (cell.current[3].clamp(0.0, 1.0) * 255.0).round() as u8,
                ];
                let idx = ((tz as u32 * SURFACE_FIELD_TEX_SIZE + tx as u32) * 4) as usize;
                self.tex_rgba[idx..idx + 4].copy_from_slice(&rgba);
                cell.last_uploaded_rgba = rgba;
            }
        }
        self.dirty_tex_min = None;
        self.dirty_tex_max = None;
        self.full_tex_dirty = true;
    }

    /// Smoothly interpolates visual fade envelopes in Rust so TS sends 0 bytes during steady burn.
    pub fn step_fade(&mut self, dt: f32) {
        if self.cells.is_empty() || dt <= 0.0 {
            return;
        }
        let fade_in_rate = 6.5 * dt;
        let fade_out_rate = 2.4 * dt;
        let size = SURFACE_FIELD_TEX_SIZE as i32;
        let mut removed_keys: Vec<(i32, i32)> = Vec::new();
        let mut dirty_rects: Vec<(u32, u32)> = Vec::new();

        for (&key, cell) in self.cells.iter_mut() {
            let mut any_alive = false;
            for c in 0..4 {
                let target = cell.target[c];
                let cur = cell.current[c];
                let next = if cur < target {
                    (cur + fade_in_rate).min(target)
                } else if cur > target {
                    (cur - fade_out_rate).max(target)
                } else {
                    cur
                };
                cell.current[c] = next;
                if next > 0.004 || target > 0.004 {
                    any_alive = true;
                }
            }
            let rgba = if any_alive {
                [
                    (cell.current[0].clamp(0.0, 1.0) * 255.0).round() as u8,
                    (cell.current[1].clamp(0.0, 1.0) * 255.0).round() as u8,
                    (cell.current[2].clamp(0.0, 1.0) * 255.0).round() as u8,
                    (cell.current[3].clamp(0.0, 1.0) * 255.0).round() as u8,
                ]
            } else {
                [0, 0, 0, 0]
            };

            if rgba != cell.last_uploaded_rgba {
                cell.last_uploaded_rgba = rgba;
                let tx = cell.gx - self.window_origin_gx;
                let tz = cell.gz - self.window_origin_gz;
                if tx >= 0 && tx < size && tz >= 0 && tz < size {
                    let ux = tx as u32;
                    let uz = tz as u32;
                    let idx = ((uz * SURFACE_FIELD_TEX_SIZE + ux) * 4) as usize;
                    self.tex_rgba[idx..idx + 4].copy_from_slice(&rgba);
                    dirty_rects.push((ux, uz));
                }
            }

            if !any_alive {
                removed_keys.push(key);
            }
        }

        for (ux, uz) in dirty_rects {
            self.mark_tex_dirty(ux, uz);
        }

        if !removed_keys.is_empty() {
            for k in removed_keys {
                self.cells.remove(&k);
            }
            self.mesh_dirty = true;
            self.lists_dirty = true;
        }

        if self.lists_dirty {
            self.rebuild_active_lists();
        }
    }

    fn mark_tex_dirty(&mut self, x: u32, y: u32) {
        self.dirty_tex_min = Some(match self.dirty_tex_min {
            Some((mx, my)) => (mx.min(x), my.min(y)),
            None => (x, y),
        });
        self.dirty_tex_max = Some(match self.dirty_tex_max {
            Some((mx, my)) => (mx.max(x), my.max(y)),
            None => (x, y),
        });
    }

    fn rebuild_active_lists(&mut self) {
        self.lists_dirty = false;
        self.active_all.clear();
        for list in &mut self.active_by_channel {
            list.clear();
        }
        self.active_thermo.clear();
        self.active_superconduct.clear();

        for (&key, cell) in &self.cells {
            if cell.max_current() <= 0.004 && cell.mask == 0 {
                continue;
            }
            self.active_all.push(key);
            for c in 0..4 {
                if cell.current[c] > 0.05 || (cell.mask & (1 << c)) != 0 {
                    self.active_by_channel[c].push(key);
                }
            }
            if (cell.flags & SURFACE_FLAG_THERMO_ELECTRIC) != 0 {
                self.active_thermo.push(key);
            }
            if (cell.flags & SURFACE_FLAG_SUPERCONDUCT) != 0 {
                self.active_superconduct.push(key);
            }
        }
    }

    // On cold starts the fade can finish before the first bind group is prepared.
    // Keep accumulating dirty pixels instead of draining them into a dropped GPU write.
    fn take_ready_upload(
        &mut self,
        slot: &ElementalSurfaceLiveSlot,
    ) -> Option<FieldTexSubRectUpload> {
        if (!self.full_tex_dirty && self.dirty_tex_min.is_none()) || !slot.field_texture_ready() {
            return None;
        }
        self.take_tex_upload()
    }

    pub fn take_tex_upload(&mut self) -> Option<FieldTexSubRectUpload> {
        if self.full_tex_dirty {
            self.full_tex_dirty = false;
            self.dirty_tex_min = None;
            self.dirty_tex_max = None;
            return Some(FieldTexSubRectUpload {
                x: 0,
                y: 0,
                width: SURFACE_FIELD_TEX_SIZE,
                height: SURFACE_FIELD_TEX_SIZE,
                rgba_bytes: self.tex_rgba.clone(),
            });
        }
        let (Some((min_x, min_y)), Some((max_x, max_y))) =
            (self.dirty_tex_min.take(), self.dirty_tex_max.take())
        else {
            return None;
        };
        let w = max_x - min_x + 1;
        let h = max_y - min_y + 1;
        let mut bytes = Vec::with_capacity((w * h * 4) as usize);
        for row in min_y..=max_y {
            let start = ((row * SURFACE_FIELD_TEX_SIZE + min_x) * 4) as usize;
            let end = start + (w * 4) as usize;
            bytes.extend_from_slice(&self.tex_rgba[start..end]);
        }
        Some(FieldTexSubRectUpload {
            x: min_x,
            y: min_y,
            width: w,
            height: h,
            rgba_bytes: bytes,
        })
    }

    pub fn rebuild_patch_mesh_if_dirty(&mut self, mesh: &mut Mesh) -> Option<Option<Aabb>> {
        if !self.mesh_dirty {
            return None;
        }
        self.mesh_dirty = false;
        if self.cells.is_empty() {
            let _ = SurfacePatchMeshWriter::new(mesh, 0);
            return Some(None);
        }

        // Include a 1-cell feather halo around active cells so bilinear shader edges dissolve
        // organically to 0 without clipping against cell quad boundaries.
        let mut halo_coords: HashSet<(i32, i32)> = HashSet::with_capacity(self.cells.len() * 2);
        for &(gx, gz) in self.cells.keys() {
            for dz in -1..=1 {
                for dx in -1..=1 {
                    let nk = (gx + dx, gz + dz);
                    if !self.cells.contains_key(&nk) {
                        halo_coords.insert(nk);
                    }
                }
            }
        }

        let total_quads = self.cells.len() + halo_coords.len();
        let cs = self.cell_size;
        let mut writer = SurfacePatchMeshWriter::new(mesh, total_quads);
        let mut idx = 0usize;

        for cell in self.cells.values() {
            writer.write_cell(
                idx,
                cell.world_x,
                cell.ground_y,
                cell.world_z,
                cs * 1.01,
                cell.normal,
                cell.reaction_flags_vec4(),
            );
            idx += 1;
        }

        for (hx, hz) in halo_coords {
            let mut sum_y = 0.0f32;
            let mut sum_n = Vec3::ZERO;
            let mut sum_flags = [0.0f32; 4];
            let mut count = 0.0f32;
            for dz in -1..=1 {
                for dx in -1..=1 {
                    if let Some(nb) = self.cells.get(&(hx + dx, hz + dz)) {
                        sum_y += nb.ground_y;
                        sum_n += nb.normal;
                        let rf = nb.reaction_flags_vec4();
                        for i in 0..4 {
                            sum_flags[i] += rf[i];
                        }
                        count += 1.0;
                    }
                }
            }
            if count > 0.0 {
                let inv = 1.0 / count;
                let normal = (sum_n * inv).normalize_or_zero();
                let normal = if normal.length_squared() < 1e-4 {
                    Vec3::Y
                } else {
                    normal
                };
                writer.write_cell(
                    idx,
                    (hx as f32 + 0.5) * cs,
                    sum_y * inv,
                    (hz as f32 + 0.5) * cs,
                    cs * 1.01,
                    normal,
                    [
                        sum_flags[0] * inv,
                        sum_flags[1] * inv,
                        sum_flags[2] * inv,
                        sum_flags[3] * inv,
                    ],
                );
                idx += 1;
            }
        }

        Some(writer.bounds())
    }
}

/// Bucketed dynamic polyline ribbon writer matching `LightningArcMaterial`'s vertex layout:
/// `POSITION` = center, `NORMAL` = tangent, `UV_0` = `[side (-1|+1), half_width]`,
/// `COLOR` = `[along_t, intensity_weight, core_sharpness, strand_seed]`.
pub fn create_lightning_ribbon_mesh(capacity_segments: usize) -> Mesh {
    let v_cap = capacity_segments * 4;
    let i_cap = capacity_segments * 6;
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

#[inline]
fn bucketed_ribbon_segments(prev: usize, active: usize) -> usize {
    if active == 0 {
        return 0;
    }
    let min_b = 32usize;
    let target = active.max(min_b).next_power_of_two();
    if prev >= active && prev >= min_b {
        if prev <= min_b * 2 || active * 4 > prev {
            return prev;
        }
    }
    target
}

pub struct LightningRibbonBatchWriter<'a> {
    positions: &'a mut Vec<[f32; 3]>,
    tangents: &'a mut Vec<[f32; 3]>,
    side_widths: &'a mut Vec<[f32; 2]>,
    metas: &'a mut Vec<[f32; 4]>,
    written_segments: usize,
    capacity_segments: usize,
    min: Vec3,
    max: Vec3,
}

impl<'a> LightningRibbonBatchWriter<'a> {
    pub fn new(mesh: &'a mut Mesh, total_segments: usize) -> Self {
        let Some(Indices::U32(indices)) = mesh.indices_mut() else {
            unreachable!("lightning ribbon requires u32 indices");
        };
        let prev_segs = indices.len() / 6;
        let padded = bucketed_ribbon_segments(prev_segs, total_segments);
        let active_i = 6 * total_segments;
        let total_i = 6 * padded;
        let total_v = 4 * padded;

        indices.resize(total_i, 0);
        for s in 0..total_segments {
            let base = 6 * s;
            let v0 = 4 * s as u32;
            if indices[base] != v0 || indices[base + 1] != v0 + 1 {
                indices[base] = v0;
                indices[base + 1] = v0 + 1;
                indices[base + 2] = v0 + 2;
                indices[base + 3] = v0 + 1;
                indices[base + 4] = v0 + 3;
                indices[base + 5] = v0 + 2;
            }
        }
        if total_i > active_i {
            indices[active_i..total_i].fill(0);
        }

        let (mut positions, mut tangents, mut side_widths, mut metas) = (None, None, None, None);
        for (attr, data) in mesh.attributes_mut() {
            match data {
                VertexAttributeValues::Float32x2(v) => {
                    v.resize(total_v, [0.0; 2]);
                    side_widths = Some(v);
                }
                VertexAttributeValues::Float32x3(v) => {
                    v.resize(total_v, [0.0; 3]);
                    if attr.id == Mesh::ATTRIBUTE_POSITION.id {
                        positions = Some(v);
                    } else {
                        tangents = Some(v);
                    }
                }
                VertexAttributeValues::Float32x4(v) => {
                    v.resize(total_v, [0.0; 4]);
                    metas = Some(v);
                }
                _ => unreachable!("unexpected lightning ribbon attribute"),
            }
        }
        Self {
            positions: positions.unwrap(),
            tangents: tangents.unwrap(),
            side_widths: side_widths.unwrap(),
            metas: metas.unwrap(),
            written_segments: 0,
            capacity_segments: total_segments,
            min: Vec3::splat(f32::INFINITY),
            max: Vec3::splat(f32::NEG_INFINITY),
        }
    }

    /// Writes a polyline arc (`points.len() >= 2`) as connected ribbon segments.
    pub fn write_polyline(
        &mut self,
        points: &[Vec3],
        half_width: f32,
        intensity_weight: f32,
        sharpness: f32,
        seed: f32,
    ) {
        if points.len() < 2 {
            return;
        }
        let segs = points.len() - 1;
        let inv_segs = 1.0 / segs as f32;
        let width_at = |i: usize| {
            if sharpness == -1.0 {
                half_width * crate::vfx_bridge::sharp_bolt_width_scale(i as f32 * inv_segs, i, seed)
            } else {
                half_width
            }
        };
        let mut w0 = width_at(0);
        for i in 0..segs {
            if self.written_segments >= self.capacity_segments {
                return;
            }
            let p0 = points[i];
            let p1 = points[i + 1];
            let tan = (p1 - p0).normalize_or_zero();
            let tan = if tan.length_squared() < 1e-5 {
                Vec3::Y
            } else {
                tan
            };
            let t0 = i as f32 * inv_segs;
            let t1 = (i + 1) as f32 * inv_segs;
            let base = self.written_segments * 4;
            let p0_arr = p0.to_array();
            let p1_arr = p1.to_array();
            let tan_arr = tan.to_array();

            self.min = self.min.min(p0).min(p1);
            self.max = self.max.max(p0).max(p1);

            self.positions[base] = p0_arr;
            self.positions[base + 1] = p0_arr;
            self.positions[base + 2] = p1_arr;
            self.positions[base + 3] = p1_arr;

            self.tangents[base] = tan_arr;
            self.tangents[base + 1] = tan_arr;
            self.tangents[base + 2] = tan_arr;
            self.tangents[base + 3] = tan_arr;

            let w1 = width_at(i + 1);
            self.side_widths[base] = [-1.0, w0];
            self.side_widths[base + 1] = [1.0, w0];
            self.side_widths[base + 2] = [-1.0, w1];
            self.side_widths[base + 3] = [1.0, w1];
            w0 = w1;

            self.metas[base] = [t0, intensity_weight, sharpness, seed];
            self.metas[base + 1] = [t0, intensity_weight, sharpness, seed];
            self.metas[base + 2] = [t1, intensity_weight, sharpness, seed];
            self.metas[base + 3] = [t1, intensity_weight, sharpness, seed];

            self.written_segments += 1;
        }
    }

    /// Writes a polyline arc with physical lightning lifecycle dynamics:
    /// 1. Stepped-leader zip from start to end (`life_t in 0.0..0.18`)
    /// 2. Return-stroke flash + rapid secondary re-strike flicker (`0.18..0.46`)
    /// 3. Bennett channel width pinching + non-uniform fragmentation into glowing plasma beads
    ///    that constrict to razor filaments and vanish cleanly to zero before expiry (`0.46..1.0`).
    pub fn write_polyline_lifecycle(
        &mut self,
        points: &[Vec3],
        half_width: f32,
        intensity_weight: f32,
        sharpness: f32,
        seed: f32,
        life_t: f32,
    ) {
        if points.len() < 2 {
            return;
        }
        let u = life_t.clamp(0.0, 1.0);
        let segs = points.len() - 1;
        let inv_segs = 1.0 / segs as f32;

        #[inline]
        fn sstep(e0: f32, e1: f32, x: f32) -> f32 {
            let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
            t * t * (3.0 - 2.0 * t)
        }
        #[inline]
        fn seg_hash(i: usize, seed: f32) -> f32 {
            let v = ((i as f32 + 1.0) * 12.9898 + seed * 78.233).sin() * 43_758.545;
            v - v.floor()
        }

        // Phase 1: fast head-to-tail stepped-leader propagation.
        let head = (u / 0.18).clamp(0.0, 1.0);
        // Phase 2: crisp return-stroke flash on connection + secondary re-strike flicker (controlled HDR so blue stays rich).
        let connect_flash = 1.0 + 0.24 * (1.0 - sstep(0.14, 0.30, (u - 0.18).abs() + 0.14));
        let dip = 1.0 - 0.34 * (-((u - 0.33) / 0.032).powi(2)).exp();
        let restrike = 1.0 + 0.22 * (-((u - 0.41) / 0.038).powi(2)).exp();
        let pulse_env = connect_flash * dip * restrike;

        // Phase 3: global channel cooling width constriction + upward ionized heat lift.
        let cool = sstep(0.40, 0.98, u);
        let cool_width = 1.0 - 0.62 * cool;
        let heat_lift = Vec3::Y * (0.028 * cool * cool);

        for i in 0..segs {
            if self.written_segments >= self.capacity_segments {
                return;
            }
            let t0 = i as f32 * inv_segs;
            let t1 = (i + 1) as f32 * inv_segs;
            let t_mid = 0.5 * (t0 + t1);

            // Birth zip visibility (smoothly unrolls from start -> end; zero hard pop-in).
            let birth_vis = if u < 0.22 {
                1.0 - sstep(head - 0.04, head + 0.07, t_mid)
            } else {
                1.0
            };
            let tip_surge = if u < 0.22 {
                1.0 + 0.48 * (-((t_mid - head) / 0.10).powi(2)).exp()
            } else {
                1.0
            };

            // Fragmented plasma breakup: combine coarse cluster hash + per-segment jitter so the
            // bolt pinches into 2–4 disjoint glowing islands that thin out and vanish unevenly.
            let cluster = seg_hash(i / 2, seed * 1.37 + 0.19);
            let local_h = seg_hash(i, seed);
            let break_order = 0.62 * cluster + 0.38 * local_h;
            let break_start = 0.40 + 0.34 * break_order;
            let break_end = (break_start + 0.23).min(0.99);
            let alive_seg = 1.0 - sstep(break_start, break_end, u);

            let vis = birth_vis * alive_seg;
            // Bennett pinch: breaking segments constrict to razor filaments before snapping to 0.
            let seg_w = if vis > 0.002 {
                half_width * cool_width * vis.powf(0.68)
            } else {
                0.0
            };
            // Smooth energy decay to exact 0.0 (zero hard pop-out).
            let seg_e = intensity_weight * pulse_env * tip_surge * vis * vis;

            let p0 = points[i] + heat_lift * (1.0 - (t0 - 0.5).abs() * 1.6).max(0.0);
            let p1 = points[i + 1] + heat_lift * (1.0 - (t1 - 0.5).abs() * 1.6).max(0.0);
            let tan = (p1 - p0).normalize_or_zero();
            let tan = if tan.length_squared() < 1e-5 {
                Vec3::Y
            } else {
                tan
            };
            let base = self.written_segments * 4;
            let p0_arr = p0.to_array();
            let p1_arr = p1.to_array();
            let tan_arr = tan.to_array();

            self.min = self.min.min(p0).min(p1);
            self.max = self.max.max(p0).max(p1);

            self.positions[base] = p0_arr;
            self.positions[base + 1] = p0_arr;
            self.positions[base + 2] = p1_arr;
            self.positions[base + 3] = p1_arr;

            self.tangents[base] = tan_arr;
            self.tangents[base + 1] = tan_arr;
            self.tangents[base + 2] = tan_arr;
            self.tangents[base + 3] = tan_arr;

            // Taper slightly at segment endpoints as a fragment pinches off into a glowing bead.
            let pinch_edge = 0.72 + 0.28 * alive_seg;
            let w0 = seg_w * if i == 0 { 0.85 } else { pinch_edge };
            let w1 = seg_w * if i + 1 == segs { 0.85 } else { pinch_edge };
            self.side_widths[base] = [-1.0, w0];
            self.side_widths[base + 1] = [1.0, w0];
            self.side_widths[base + 2] = [-1.0, w1];
            self.side_widths[base + 3] = [1.0, w1];

            // Increase sharpness as a segment cools so the core pinches to a thin hairline thread.
            let seg_sharp = sharpness + 0.55 * (1.0 - alive_seg);
            self.metas[base] = [t0, seg_e, seg_sharp, seed];
            self.metas[base + 1] = [t0, seg_e, seg_sharp, seed];
            self.metas[base + 2] = [t1, seg_e, seg_sharp, seed];
            self.metas[base + 3] = [t1, seg_e, seg_sharp, seed];

            self.written_segments += 1;
        }
    }

    pub fn bounds(&self) -> Option<Aabb> {
        if self.written_segments == 0 || !self.min.is_finite() || !self.max.is_finite() {
            return None;
        }
        Some(Aabb::from_min_max(
            self.min - Vec3::splat(0.15),
            self.max + Vec3::splat(0.15),
        ))
    }
}

struct SpawnedSurfaceRenderEntities {
    ground_entity: Entity,
    ground_mesh: Handle<Mesh>,
    ground_material: Handle<ElementalSurfaceMaterial>,
    ground_field_image: Handle<Image>,
    ground_live_slot: ElementalSurfaceLiveSlot,
    vfx_handles: SurfaceVfxBatchHandles,
    all_entities: Vec<Entity>,
}

/// PIE-scoped surface field rendering runtime. Cleared & despawned cleanly on `ExitPlayMode`.
#[derive(Resource, Default)]
pub struct SurfaceFieldRuntime {
    pub active_run_id: u64,
    pub mirror: SurfaceFieldMirror,
    pub vfx_state: SurfaceFieldVfxState,
    entities: Option<SpawnedSurfaceRenderEntities>,
    frame_bursts: Vec<SurfaceBurstEvent>,
}

impl SurfaceFieldRuntime {
    pub fn reset_for_run(
        &mut self,
        run_id: u64,
        commands: &mut Commands,
        meshes: &mut Assets<Mesh>,
        images: &mut Assets<Image>,
        surface_mats: &mut Assets<ElementalSurfaceMaterial>,
        vfx_mats: &mut Assets<VfxUberMaterial>,
        lightning_mats: &mut Assets<LightningArcMaterial>,
        std_mats: &mut Assets<StandardMaterial>,
    ) {
        self.teardown(
            commands,
            meshes,
            images,
            surface_mats,
            vfx_mats,
            lightning_mats,
            std_mats,
        );
        self.active_run_id = run_id;
        self.mirror = SurfaceFieldMirror::new(DEFAULT_SURFACE_CELL_SIZE);
        self.vfx_state = SurfaceFieldVfxState::default();
        self.frame_bursts.clear();
    }

    pub fn teardown(
        &mut self,
        commands: &mut Commands,
        meshes: &mut Assets<Mesh>,
        images: &mut Assets<Image>,
        surface_mats: &mut Assets<ElementalSurfaceMaterial>,
        vfx_mats: &mut Assets<VfxUberMaterial>,
        lightning_mats: &mut Assets<LightningArcMaterial>,
        std_mats: &mut Assets<StandardMaterial>,
    ) {
        if let Some(spawned) = self.entities.take() {
            for entity in spawned.all_entities {
                commands.entity(entity).despawn();
            }
            meshes.remove(&spawned.ground_mesh);
            images.remove(&spawned.ground_field_image);
            surface_mats.remove(&spawned.ground_material);
            spawned
                .vfx_handles
                .remove_assets(meshes, vfx_mats, lightning_mats, std_mats);
        }
        self.mirror.clear();
        self.vfx_state.clear();
        self.frame_bursts.clear();
        self.active_run_id = 0;
    }

    #[allow(clippy::too_many_arguments)]
    fn ensure_entities(
        &mut self,
        commands: &mut Commands,
        builtins: &mut VfxBuiltinAssets,
        meshes: &mut Assets<Mesh>,
        images: &mut Assets<Image>,
        surface_mats: &mut Assets<ElementalSurfaceMaterial>,
        vfx_mats: &mut Assets<VfxUberMaterial>,
        lightning_mats: &mut Assets<LightningArcMaterial>,
        std_mats: &mut Assets<StandardMaterial>,
    ) {
        if self.entities.is_some() {
            return;
        }
        let pie_layer = RenderLayers::layer(LAYER_PIE_WORLD);

        // 1. Ground continuous 4-channel field entity
        let field_img = images.add(create_surface_field_image());
        let fbm_tex = builtins.get_texture("builtin://noise/fbm", images);
        let voronoi_tex = builtins.get_texture("builtin://noise/surfaceRock", images);
        let live_slot = ElementalSurfaceLiveSlot::new();
        let mut uniform = ElementalSurfaceUniform::default();
        let origin = self.mirror.field_origin_world();
        let cs = self.mirror.cell_size();
        uniform.field_origin_size = Vec4::new(
            origin.x,
            origin.y,
            1.0 / (SURFACE_FIELD_TEX_SIZE as f32 * cs),
            cs,
        );
        live_slot.stage_uniform(uniform);

        let ground_mat = surface_mats.add(ElementalSurfaceMaterial {
            uniform,
            field_tex: field_img.clone(),
            fbm_tex,
            voronoi_tex,
            live_slot: Some(live_slot.clone()),
        });
        let ground_mesh = meshes.add(create_surface_patch_mesh(64));
        let ground_entity = commands
            .spawn((
                Name::new("ElementalSurfaceGroundField"),
                Mesh3d(ground_mesh.clone()),
                MeshMaterial3d(ground_mat.clone()),
                Transform::IDENTITY,
                Visibility::Hidden,
                NotShadowCaster,
                NotShadowReceiver,
                pie_layer.clone(),
            ))
            .id();

        // 2. Shared batched VFX entities (billboard particles + lightning ribbons + 3D ice/bubble geometry)
        let mats = build_surface_vfx_materials(builtins, images, vfx_mats, lightning_mats, std_mats);

        let spawn_bb = |commands: &mut Commands,
                        meshes: &mut Assets<Mesh>,
                        name: &'static str,
                        cap: usize,
                        mat: Handle<VfxUberMaterial>|
         -> (Entity, Handle<Mesh>) {
            let mesh_h = meshes.add(billboard_batch_mesh(cap.next_power_of_two()));
            let ent = commands
                .spawn((
                    Name::new(name),
                    Mesh3d(mesh_h.clone()),
                    MeshMaterial3d(mat),
                    Transform::IDENTITY,
                    Visibility::Hidden,
                    NotShadowCaster,
                    NotShadowReceiver,
                    pie_layer.clone(),
                ))
                .id();
            (ent, mesh_h)
        };

        let spawn_arc = |commands: &mut Commands,
                         meshes: &mut Assets<Mesh>,
                         name: &'static str,
                         cap: usize,
                         mat: Handle<LightningArcMaterial>|
         -> (Entity, Handle<Mesh>) {
            let mesh_h = meshes.add(create_lightning_ribbon_mesh(cap.next_power_of_two()));
            let ent = commands
                .spawn((
                    Name::new(name),
                    Mesh3d(mesh_h.clone()),
                    MeshMaterial3d(mat),
                    Transform::IDENTITY,
                    Visibility::Hidden,
                    NotShadowCaster,
                    NotShadowReceiver,
                    pie_layer.clone(),
                ))
                .id();
            (ent, mesh_h)
        };

        let (fire_flame_e, fire_flame_m) = spawn_bb(
            commands,
            meshes,
            "SurfaceVfx_FireFlames",
            220,
            mats.fire_flames.clone(),
        );
        let (fire_ember_e, fire_ember_m) = spawn_bb(
            commands,
            meshes,
            "SurfaceVfx_FireEmbers",
            180,
            mats.fire_embers.clone(),
        );
        let (ice_mist_e, ice_mist_m) = spawn_bb(
            commands,
            meshes,
            "SurfaceVfx_IceMist",
            140,
            mats.ice_mist.clone(),
        );
        let (poison_gas_e, poison_gas_m) = spawn_bb(
            commands,
            meshes,
            "SurfaceVfx_PoisonGas",
            220,
            mats.poison_gas.clone(),
        );
        let (steam_puff_e, steam_puff_m) = spawn_bb(
            commands,
            meshes,
            "SurfaceVfx_SteamPuffs",
            120,
            mats.steam_puffs.clone(),
        );
        let (warn_ring_e, warn_ring_m) = spawn_bb(
            commands,
            meshes,
            "SurfaceVfx_WarnRings",
            64,
            mats.warn_rings.clone(),
        );
        let (star_flare_e, star_flare_m) = spawn_bb(
            commands,
            meshes,
            "SurfaceVfx_StarFlares",
            160,
            mats.star_flares.clone(),
        );
        let (arc_electric_e, arc_electric_m) = spawn_arc(
            commands,
            meshes,
            "SurfaceVfx_ElectricShortArcs",
            768,
            mats.arc_electric.clone(),
        );
        let (arc_thermo_e, arc_thermo_m) = spawn_arc(
            commands,
            meshes,
            "SurfaceVfx_ThermoThunderArcs",
            320,
            mats.arc_thermo.clone(),
        );
        let (arc_super_e, arc_super_m) = spawn_arc(
            commands,
            meshes,
            "SurfaceVfx_SuperconductArcs",
            128,
            mats.arc_superconduct.clone(),
        );

        let spawn_3d = |commands: &mut Commands,
                        meshes: &mut Assets<Mesh>,
                        name: &'static str,
                        v_cap: usize,
                        i_cap: usize,
                        mat: Handle<StandardMaterial>|
         -> (Entity, Handle<Mesh>) {
            let mesh_h = meshes.add(create_dynamic_3d_surface_mesh(v_cap, i_cap));
            let ent = commands
                .spawn((
                    Name::new(name),
                    KeepStandardMaterial,
                    Mesh3d(mesh_h.clone()),
                    MeshMaterial3d(mat),
                    Transform::IDENTITY,
                    Visibility::Hidden,
                    NotShadowCaster,
                    NotShadowReceiver,
                    pie_layer.clone(),
                ))
                .id();
            (ent, mesh_h)
        };
        let (ice_crystal_e, ice_crystal_m) = spawn_3d(
            commands,
            meshes,
            "SurfaceVfx_IceCrystals",
            2048,
            2048,
            mats.ice_crystals.clone(),
        );
        let (acid_bubble_e, acid_bubble_m) = spawn_3d(
            commands,
            meshes,
            "SurfaceVfx_AcidBubbles",
            2048,
            4096,
            mats.acid_bubbles.clone(),
        );

        let all_entities = vec![
            ground_entity,
            fire_flame_e,
            fire_ember_e,
            ice_mist_e,
            poison_gas_e,
            steam_puff_e,
            warn_ring_e,
            star_flare_e,
            arc_electric_e,
            arc_thermo_e,
            arc_super_e,
            ice_crystal_e,
            acid_bubble_e,
        ];

        let vfx_handles = SurfaceVfxBatchHandles {
            fire_flames: (fire_flame_e, fire_flame_m, mats.fire_flames),
            fire_embers: (fire_ember_e, fire_ember_m, mats.fire_embers),
            ice_mist: (ice_mist_e, ice_mist_m, mats.ice_mist),
            poison_gas: (poison_gas_e, poison_gas_m, mats.poison_gas),
            steam_puffs: (steam_puff_e, steam_puff_m, mats.steam_puffs),
            warn_rings: (warn_ring_e, warn_ring_m, mats.warn_rings),
            star_flares: (star_flare_e, star_flare_m, mats.star_flares),
            arc_electric: (arc_electric_e, arc_electric_m, mats.arc_electric),
            arc_thermo: (arc_thermo_e, arc_thermo_m, mats.arc_thermo),
            arc_superconduct: (arc_super_e, arc_super_m, mats.arc_superconduct),
            ice_crystals: (ice_crystal_e, ice_crystal_m, mats.ice_crystals),
            acid_bubbles: (acid_bubble_e, acid_bubble_m, mats.acid_bubbles),
        };

        self.entities = Some(SpawnedSurfaceRenderEntities {
            ground_entity,
            ground_mesh,
            ground_material: ground_mat,
            ground_field_image: field_img,
            ground_live_slot: live_slot,
            vfx_handles,
            all_entities,
        });
    }
}

// All batches spawn hidden via deferred commands. On the first paint they are
// not queryable yet, and a static ground patch may never be rebuilt again.
pub(super) fn set_surface_visibility(
    entity: Entity,
    visibility: Visibility,
    commands: &mut Commands,
    vis_query: &mut Query<&mut Visibility>,
) {
    if let Ok(mut current) = vis_query.get_mut(entity) {
        if *current != visibility {
            *current = visibility;
        }
    } else if visibility == Visibility::Inherited {
        commands.entity(entity).insert(visibility);
    }
}

/// Per-frame Bevy system driving elemental surface field texture sync, terrain patch mesh rebuilds,
/// and batched particle / short-lightning simulation synchronized with PIE `time_scale` & `paused`.
#[allow(clippy::too_many_arguments)]
pub fn step_surface_field_system(
    mut commands: Commands,
    active_viewport: Res<ActiveViewportState>,
    pie_slot: Res<crate::PieWorldSlot>,
    real_time: Res<Time<Real>>,
    mut pending: ResMut<PendingSurfaceFieldWrites>,
    mut runtime: ResMut<SurfaceFieldRuntime>,
    mut gpu_writes: ResMut<ElementalSurfacePendingWrites>,
    mut builtins: ResMut<VfxBuiltinAssets>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut images: ResMut<Assets<Image>>,
    mut surface_mats: ResMut<Assets<ElementalSurfaceMaterial>>,
    mut vfx_mats: ResMut<Assets<VfxUberMaterial>>,
    mut lightning_mats: ResMut<Assets<LightningArcMaterial>>,
    mut std_mats: ResMut<Assets<StandardMaterial>>,
    pie_cameras: Query<&GlobalTransform, With<crate::PieCameraMarker>>,
    mut vis_query: Query<&mut Visibility>,
) {
    let Some(pie) = pie_slot.active.as_ref() else {
        if runtime.active_run_id != 0 || runtime.entities.is_some() {
            runtime.teardown(
                &mut commands,
                &mut meshes,
                &mut images,
                &mut surface_mats,
                &mut vfx_mats,
                &mut lightning_mats,
                &mut std_mats,
            );
        }
        pending.clear_all();
        return;
    };

    let session_key = pie.root_entity.to_bits();
    if runtime.active_run_id != session_key {
        runtime.reset_for_run(
            session_key,
            &mut commands,
            &mut meshes,
            &mut images,
            &mut surface_mats,
            &mut vfx_mats,
            &mut lightning_mats,
            &mut std_mats,
        );
    }

    if let Some(cell_size) = pending.configure_cell_size.take() {
        runtime.mirror.set_cell_size(cell_size);
    }
    if pending.clear_requested {
        pending.clear_requested = false;
        runtime.mirror.clear();
        runtime.vfx_state.clear();
    }

    let expected_script_run_id = pie.script_run_id.map(u64::from);
    let accepts_run = |run_id: u64| -> bool {
        run_id == 0 || expected_script_run_id.map_or(true, |exp| exp == run_id)
    };
    for (run_id, delta) in pending.deltas.drain(..) {
        if accepts_run(run_id) {
            runtime.mirror.apply_delta(delta);
        }
    }
    runtime.frame_bursts.clear();
    for (run_id, burst) in pending.bursts.drain(..) {
        if accepts_run(run_id) {
            runtime.frame_bursts.push(burst);
        }
    }

    if active_viewport.target != dojo_schema::ViewportTargetKind::Pie {
        return;
    }

    // Stay completely idle (zero spawned entities / zero GPU uploads) until any surface is painted.
    if runtime.entities.is_none() && runtime.mirror.is_empty() && runtime.frame_bursts.is_empty() {
        return;
    }

    runtime.ensure_entities(
        &mut commands,
        &mut builtins,
        &mut meshes,
        &mut images,
        &mut surface_mats,
        &mut vfx_mats,
        &mut lightning_mats,
        &mut std_mats,
    );

    let pie_dt = if pie.paused {
        0.0
    } else {
        (real_time.delta_secs() * pie.time_scale).min(1.0 / 20.0)
    };

    runtime.mirror.step_fade(pie_dt);

    let camera_gt = pie_cameras
        .iter()
        .next()
        .copied()
        .unwrap_or(GlobalTransform::IDENTITY);

    let SurfaceFieldRuntime {
        mirror,
        vfx_state,
        entities,
        frame_bursts,
        ..
    } = &mut *runtime;

    let Some(spawned) = entities.as_ref() else {
        return;
    };

    // 1. Uniform & texture in-place updates (zero BindGroup recreation)
    if mirror.uniform_dirty {
        mirror.uniform_dirty = false;
        let mut uniform = spawned
            .ground_live_slot
            .latest_uniform()
            .unwrap_or_default();
        let origin = mirror.field_origin_world();
        let cs = mirror.cell_size();
        uniform.field_origin_size = Vec4::new(
            origin.x,
            origin.y,
            1.0 / (SURFACE_FIELD_TEX_SIZE as f32 * cs),
            cs,
        );
        gpu_writes.push_uniform(&spawned.ground_live_slot, uniform);
    }
    if let Some(tex_upload) = mirror.take_ready_upload(&spawned.ground_live_slot) {
        gpu_writes.push_tex_rect(&spawned.ground_live_slot, tex_upload);
    }

    // 2. Terrain-conforming patch mesh (rebuilt only when topology changes)
    if mirror.mesh_dirty {
        if let Some(mut mesh) = meshes.get_mut(&spawned.ground_mesh) {
            if let Some(bounds) = mirror.rebuild_patch_mesh_if_dirty(&mut mesh) {
                let visibility = if let Some(aabb) = bounds {
                    commands.entity(spawned.ground_entity).insert(aabb);
                    Visibility::Inherited
                } else {
                    Visibility::Hidden
                };
                set_surface_visibility(
                    spawned.ground_entity,
                    visibility,
                    &mut commands,
                    &mut vis_query,
                );
            }
        }
    }

    // 3. Batched particles & short-lightning / thunder / superconduct arcs
    crate::surface_field_vfx::step_and_upload_surface_vfx(
        vfx_state,
        mirror,
        frame_bursts,
        pie_dt,
        camera_gt,
        &spawned.vfx_handles,
        &mut commands,
        &mut meshes,
        &mut vis_query,
    );
    frame_bursts.clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn surface_delta_and_burst_unpack_round_trip() {
        let gx = -12i16;
        let gz = 25i16;
        let w0 = (gx as u16 as u32) | ((gz as u16 as u32) << 16);
        let w1 = 2.5f32.to_bits();
        let w2 = (MASK_FIRE | MASK_ELECTRIC) as u32
            | (((0i8 as u8) as u32) << 8)
            | (((0i8 as u8) as u32) << 16)
            | ((SURFACE_FLAG_THERMO_ELECTRIC as u32) << 24);
        let w3 = 255u32 | (0u32 << 8) | (200u32 << 16) | (0u32 << 24);
        let d = unpack_surface_delta_record(&[w0, w1, w2, w3]);
        assert_eq!(d.gx, -12);
        assert_eq!(d.gz, 25);
        assert!((d.ground_y - 2.5).abs() < 1e-5);
        assert_eq!(d.mask, MASK_FIRE | MASK_ELECTRIC);
        assert_eq!(d.flags, SURFACE_FLAG_THERMO_ELECTRIC);
        assert!((d.target[ELEM_FIRE] - 1.0).abs() < 1e-4);
        assert!((d.target[ELEM_ELECTRIC] - (200.0 / 255.0)).abs() < 1e-4);
    }

    #[test]
    fn first_paint_reveals_a_deferred_surface_without_a_second_patch() {
        use bevy::ecs::system::RunSystemOnce;
        let mut world = World::new();
        let entity = world
            .run_system_once(
                |mut commands: Commands, mut query: Query<&mut Visibility>| {
                    let entity = commands.spawn(Visibility::Hidden).id();
                    set_surface_visibility(
                        entity,
                        Visibility::Inherited,
                        &mut commands,
                        &mut query,
                    );
                    entity
                },
            )
            .unwrap();
        assert_eq!(
            world.get::<Visibility>(entity),
            Some(&Visibility::Inherited)
        );
    }

    #[test]
    fn mirror_fade_reaches_steady_state_with_zero_dirty_uploads() {
        let mut mirror = SurfaceFieldMirror::new(0.4);
        let _ = mirror.take_tex_upload(); // flush initial clear
        mirror.apply_delta(SurfaceCellDelta {
            gx: 0,
            gz: 0,
            ground_y: 0.0,
            mask: MASK_FIRE,
            normal: Vec3::Y,
            flags: 0,
            target: [1.0, 0.0, 0.0, 0.0],
        });
        for _ in 0..30 {
            mirror.step_fade(1.0 / 60.0);
        }
        let unbound = ElementalSurfaceLiveSlot::new();
        assert!(mirror.take_ready_upload(&unbound).is_none());
        let upload = mirror
            .take_tex_upload()
            .expect("unbound slot retained the dirty area");
        assert_eq!(&upload.rgba_bytes[..4], &[255, 0, 0, 0]);
        // Steady state: no further texture uploads when target does not change.
        mirror.step_fade(1.0 / 60.0);
        assert!(mirror.take_tex_upload().is_none());
    }
}
