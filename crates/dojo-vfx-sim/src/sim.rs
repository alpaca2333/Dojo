use crate::{
    document::{VfxDocument, VfxLayerDoc},
    expr::{
        eval_color_expr, eval_scalar_expr, eval_vec3_expr, srgb_to_linear, CompiledColorExpr,
        CompiledScalarExpr, VfxParamMap,
    },
    prng::VfxPrng,
};
use dojo_schema::parse_hex_color_srgb;
use glam::{EulerRot, Quat, Vec3};
use serde_json::Value;

// Fast smooth 3D pseudo-curl noise ported 1:1 from `ParticleEmitterRuntime.ts:72-100`.
#[inline]
fn sin_noise3(x: f32, y: f32, z: f32) -> f32 {
    (x * 1.13 + (y * 1.47 + z * 0.91).cos()).sin() * 0.55
        + (y * 1.71 + (z * 1.29 - x * 1.07).cos()).sin() * 0.45
}

#[inline]
fn eval_curl_noise(x: f32, y: f32, z: f32, freq: f32, time: f32) -> Vec3 {
    let px = x * freq + time;
    let py = y * freq - time * 0.7;
    let pz = z * freq + time * 0.43;
    let e = 0.08_f32;
    let inv_2e = 1.0 / (2.0 * e);

    let dfz_dy = (sin_noise3(px, py + e, pz + 13.7) - sin_noise3(px, py - e, pz + 13.7)) * inv_2e;
    let dfy_dz = (sin_noise3(px + 7.1, py, pz + e) - sin_noise3(px + 7.1, py, pz - e)) * inv_2e;
    let dfx_dz = (sin_noise3(px, py + 3.3, pz + e) - sin_noise3(px, py + 3.3, pz - e)) * inv_2e;
    let dfz_dx = (sin_noise3(px + e, py, pz + 13.7) - sin_noise3(px - e, py, pz + 13.7)) * inv_2e;
    let dfy_dx = (sin_noise3(px + e + 7.1, py, pz) - sin_noise3(px - e + 7.1, py, pz)) * inv_2e;
    let dfx_dy = (sin_noise3(px, py + e + 3.3, pz) - sin_noise3(px, py - e + 3.3, pz)) * inv_2e;

    Vec3::new(dfz_dy - dfy_dz, dfx_dz - dfz_dx, dfy_dx - dfx_dy)
}

/// Cache-friendly Structure-of-Arrays (SoA) particle pool: zero per-frame allocations.
#[derive(Debug, Clone)]
pub struct ParticlePoolSoA {
    pub capacity: usize,
    pub alive: usize,
    pub pos_x: Vec<f32>,
    pub pos_y: Vec<f32>,
    pub pos_z: Vec<f32>,
    pub vel_x: Vec<f32>,
    pub vel_y: Vec<f32>,
    pub vel_z: Vec<f32>,
    /// Spawn-time initial velocity so `scaleVelocity` resets from initial vector each step.
    pub init_vel_x: Vec<f32>,
    pub init_vel_y: Vec<f32>,
    pub init_vel_z: Vec<f32>,
    pub age: Vec<f32>,
    pub lifetime: Vec<f32>,
    pub base_size: Vec<f32>,
    pub size: Vec<f32>,
    /// 2D billboard roll angle (radians) and angular velocity (rad/s).
    pub rot: Vec<f32>,
    pub rot_vel: Vec<f32>,
    pub base_color: Vec<[f32; 4]>,
    pub color: Vec<[f32; 4]>,
    pub orientation: Vec<Quat>,
    pub custom1: Vec<[f32; 4]>,
    pub custom2: Vec<[f32; 4]>,
}

impl ParticlePoolSoA {
    pub fn with_capacity(cap: usize) -> Self {
        let cap = cap.clamp(1, 16_384);
        Self {
            capacity: cap,
            alive: 0,
            pos_x: vec![0.0; cap],
            pos_y: vec![0.0; cap],
            pos_z: vec![0.0; cap],
            vel_x: vec![0.0; cap],
            vel_y: vec![0.0; cap],
            vel_z: vec![0.0; cap],
            init_vel_x: vec![0.0; cap],
            init_vel_y: vec![0.0; cap],
            init_vel_z: vec![0.0; cap],
            age: vec![0.0; cap],
            lifetime: vec![1.0; cap],
            base_size: vec![0.1; cap],
            size: vec![0.1; cap],
            rot: vec![0.0; cap],
            rot_vel: vec![0.0; cap],
            base_color: vec![[1.0; 4]; cap],
            color: vec![[1.0; 4]; cap],
            orientation: vec![Quat::IDENTITY; cap],
            custom1: vec![[0.0, 0.0, 0.0, 1.0]; cap],
            custom2: vec![[0.0; 4]; cap],
        }
    }

    pub fn clear(&mut self) {
        self.alive = 0;
    }

    #[allow(clippy::too_many_arguments)]
    pub fn spawn_full(
        &mut self,
        pos: Vec3,
        vel: Vec3,
        lifetime: f32,
        size: f32,
        rot: f32,
        rot_vel: f32,
        color: [f32; 4],
        orientation: Quat,
        custom1: [f32; 4],
        custom2: [f32; 4],
    ) {
        if self.alive >= self.capacity {
            return;
        }
        let i = self.alive;
        self.pos_x[i] = pos.x;
        self.pos_y[i] = pos.y;
        self.pos_z[i] = pos.z;
        self.vel_x[i] = vel.x;
        self.vel_y[i] = vel.y;
        self.vel_z[i] = vel.z;
        self.init_vel_x[i] = vel.x;
        self.init_vel_y[i] = vel.y;
        self.init_vel_z[i] = vel.z;
        self.age[i] = 0.0;
        self.lifetime[i] = lifetime.max(0.02);
        self.base_size[i] = size;
        self.size[i] = size;
        self.rot[i] = rot;
        self.rot_vel[i] = rot_vel;
        self.base_color[i] = color;
        self.color[i] = color;
        self.orientation[i] = orientation;
        self.custom1[i] = custom1;
        self.custom2[i] = custom2;
        self.alive += 1;
    }

    pub fn spawn(&mut self, pos: Vec3, vel: Vec3, lifetime: f32, size: f32, color: [f32; 4]) {
        self.spawn_full(
            pos,
            vel,
            lifetime,
            size,
            0.0,
            0.0,
            color,
            Quat::IDENTITY,
            [0.0, 0.0, 0.0, 1.0],
            [0.0; 4],
        );
    }

    fn swap_remove(&mut self, i: usize) {
        let last = self.alive - 1;
        if i != last {
            self.pos_x[i] = self.pos_x[last];
            self.pos_y[i] = self.pos_y[last];
            self.pos_z[i] = self.pos_z[last];
            self.vel_x[i] = self.vel_x[last];
            self.vel_y[i] = self.vel_y[last];
            self.vel_z[i] = self.vel_z[last];
            self.init_vel_x[i] = self.init_vel_x[last];
            self.init_vel_y[i] = self.init_vel_y[last];
            self.init_vel_z[i] = self.init_vel_z[last];
            self.age[i] = self.age[last];
            self.lifetime[i] = self.lifetime[last];
            self.base_size[i] = self.base_size[last];
            self.size[i] = self.size[last];
            self.rot[i] = self.rot[last];
            self.rot_vel[i] = self.rot_vel[last];
            self.base_color[i] = self.base_color[last];
            self.color[i] = self.color[last];
            self.orientation[i] = self.orientation[last];
            self.custom1[i] = self.custom1[last];
            self.custom2[i] = self.custom2[last];
        }
        self.alive -= 1;
    }
}

#[derive(Debug, Clone)]
pub struct RibbonNode {
    pub pos: Vec3,
    pub tip_pos: Vec3,
    pub age: f32,
    pub max_age: f32,
    pub width: f32,
    pub color: [f32; 4],
}

#[derive(Debug, Clone)]
pub struct RibbonTrailState {
    pub nodes: Vec<RibbonNode>,
}

impl RibbonTrailState {
    pub fn new() -> Self {
        Self {
            nodes: Vec::with_capacity(64),
        }
    }

    pub fn clear(&mut self) {
        self.nodes.clear();
    }

    pub fn push_sample(&mut self, pos: Vec3, width: f32, max_age: f32, color: [f32; 4]) {
        self.push_blade_sample(pos, pos + Vec3::Y * width, width, max_age, color);
    }

    pub fn push_blade_sample(
        &mut self,
        base_pos: Vec3,
        tip_pos: Vec3,
        width: f32,
        max_age: f32,
        color: [f32; 4],
    ) {
        self.nodes.push(RibbonNode {
            pos: base_pos,
            tip_pos,
            age: 0.0,
            max_age: max_age.max(0.02),
            width,
            color,
        });
    }

    pub fn step(&mut self, dt: f32) {
        for n in &mut self.nodes {
            n.age += dt;
        }
        self.nodes.retain(|n| n.age < n.max_age);
    }
}

impl Default for RibbonTrailState {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CustomDataSlot {
    Custom1X,
    Custom1Y,
    Custom1Z,
    Custom1W,
    Custom2X,
    Custom2Y,
    Custom2Z,
    Custom2W,
}

#[derive(Debug, Clone)]
pub enum CompiledUpdateModule {
    SizeOverLife(CompiledScalarExpr),
    ColorOverLife(CompiledColorExpr),
    RotationOverLife {
        axis: Vec3,
        angular_vel_deg: CompiledScalarExpr,
    },
    CustomDataOverLife {
        slot: CustomDataSlot,
        expr: CompiledScalarExpr,
    },
}

fn compile_layer_update_modules(
    layer: &VfxLayerDoc,
    params: &VfxParamMap,
) -> Vec<CompiledUpdateModule> {
    let mut dummy_rng = VfxPrng::new(1);
    let mut out = Vec::with_capacity(layer.update.len());
    for module in &layer.update {
        let Some(mtype) = module.get("type").and_then(|v| v.as_str()) else {
            continue;
        };
        match mtype {
            "sizeOverLife" => {
                out.push(CompiledUpdateModule::SizeOverLife(
                    CompiledScalarExpr::compile(Some(module), params, 1.0),
                ));
            }
            "colorOverLife" => {
                out.push(CompiledUpdateModule::ColorOverLife(
                    CompiledColorExpr::compile(Some(module), params),
                ));
            }
            "rotationOverLife" => {
                let axis = eval_vec3_expr(
                    module.get("axis"),
                    0.0,
                    params,
                    &mut dummy_rng,
                    Vec3::Y,
                )
                .normalize_or_zero();
                let angular_vel_deg =
                    CompiledScalarExpr::compile(module.get("angularVelDeg"), params, 0.0);
                out.push(CompiledUpdateModule::RotationOverLife {
                    axis,
                    angular_vel_deg,
                });
            }
            "customDataOverLife" => {
                let slot = match module.get("slot").and_then(|v| v.as_str()) {
                    Some("custom1.y") => CustomDataSlot::Custom1Y,
                    Some("custom1.z") => CustomDataSlot::Custom1Z,
                    Some("custom1.w") => CustomDataSlot::Custom1W,
                    Some("custom2.x") => CustomDataSlot::Custom2X,
                    Some("custom2.y") => CustomDataSlot::Custom2Y,
                    Some("custom2.z") => CustomDataSlot::Custom2Z,
                    Some("custom2.w") => CustomDataSlot::Custom2W,
                    _ => CustomDataSlot::Custom1X,
                };
                out.push(CompiledUpdateModule::CustomDataOverLife {
                    slot,
                    expr: CompiledScalarExpr::compile(Some(module), params, 0.0),
                });
            }
            _ => {}
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct LayerSimState {
    pub layer_index: usize,
    pub pool: Option<ParticlePoolSoA>,
    pub ribbon: Option<RibbonTrailState>,
    pub spawn_accum: f32,
    pub spacing_carry: f32,
    pub has_owner_sample: bool,
    pub last_owner_pos: Vec3,
    pub bursts_fired: Vec<bool>,
    pub active: bool,
    pub local_time: f32,
    pub norm_time: f32,
    pub eval_pos: Vec3,
    pub eval_rot: Quat,
    pub eval_scale: Vec3,
    pub eval_light_intensity: f32,
    pub eval_light_color: [f32; 3],
    pub compiled_color: CompiledColorExpr,
    pub compiled_updates: Vec<CompiledUpdateModule>,
}

fn eval_layer_transform(
    layer: &VfxLayerDoc,
    norm_t: f32,
    params: &VfxParamMap,
    rng: &mut VfxPrng,
) -> (Vec3, Quat, Vec3) {
    let Some(ref tr) = layer.transform else {
        return (Vec3::ZERO, Quat::IDENTITY, Vec3::ONE);
    };
    let pos = eval_vec3_expr(tr.position.as_ref(), norm_t, params, rng, Vec3::ZERO);
    let rot_deg = eval_vec3_expr(tr.rotation_deg.as_ref(), norm_t, params, rng, Vec3::ZERO);
    let rot = Quat::from_euler(
        EulerRot::XYZ,
        rot_deg.x.to_radians(),
        rot_deg.y.to_radians(),
        rot_deg.z.to_radians(),
    );
    let scale = eval_vec3_expr(tr.scale.as_ref(), norm_t, params, rng, Vec3::ONE);
    (pos, rot, scale)
}

fn resolve_hex_param_linear(raw: &str, params: &VfxParamMap) -> [f32; 3] {
    let resolved = if let Some(pname) = raw.strip_prefix("$param.") {
        params
            .get(pname)
            .and_then(|v| v.as_str())
            .unwrap_or("#ffffff")
    } else {
        raw
    };
    let srgb = parse_hex_color_srgb(resolved, [1.0, 1.0, 1.0]);
    [
        srgb_to_linear(srgb[0]),
        srgb_to_linear(srgb[1]),
        srgb_to_linear(srgb[2]),
    ]
}

/// Deterministic VFX Instance simulation supporting `step(dt)` and bit-for-bit `seek(t)`.
#[derive(Debug, Clone)]
pub struct VfxInstanceSim {
    pub doc: VfxDocument,
    pub seed: u32,
    pub params: VfxParamMap,
    pub time: f32,
    pub origin: Vec3,
    pub rotation: Quat,
    pub scale: f32,
    pub intensity: f32,
    pub enable_preview_kick_arc: bool,
    pub emission_stopped: bool,
    pub rng: VfxPrng,
    pub layers: Vec<LayerSimState>,
}

impl VfxInstanceSim {
    pub fn new(doc: VfxDocument, seed: u32) -> Self {
        let params = doc.default_param_values();
        let enable_preview_kick_arc = doc.enable_preview_kick_arc;
        let layers = doc
            .layers
            .iter()
            .enumerate()
            .map(|(idx, l)| {
                let bursts_len = l.spawn.as_ref().map(|s| s.bursts.len()).unwrap_or(0);
                LayerSimState {
                    layer_index: idx,
                    pool: if l.is_particle_kind() {
                        Some(ParticlePoolSoA::with_capacity(l.effective_max_particles()))
                    } else {
                        None
                    },
                    ribbon: if l.kind == "ribbon" {
                        Some(RibbonTrailState::new())
                    } else {
                        None
                    },
                    spawn_accum: 0.0,
                    spacing_carry: 0.0,
                    has_owner_sample: false,
                    last_owner_pos: Vec3::ZERO,
                    bursts_fired: vec![false; bursts_len],
                    active: false,
                    local_time: 0.0,
                    norm_time: 0.0,
                    eval_pos: Vec3::ZERO,
                    eval_rot: Quat::IDENTITY,
                    eval_scale: Vec3::ONE,
                    eval_light_intensity: 0.0,
                    eval_light_color: [1.0, 1.0, 1.0],
                    compiled_color: CompiledColorExpr::compile(l.color.as_ref(), &params),
                    compiled_updates: compile_layer_update_modules(l, &params),
                }
            })
            .collect();

        Self {
            doc,
            seed,
            params,
            time: 0.0,
            origin: Vec3::ZERO,
            rotation: Quat::IDENTITY,
            scale: 1.0,
            intensity: 1.0,
            enable_preview_kick_arc,
            emission_stopped: false,
            rng: VfxPrng::new(seed),
            layers,
        }
    }

    pub fn set_param_override(&mut self, key: &str, value: Value) {
        self.params.insert(key.to_string(), value);
        for (idx, lstate) in self.layers.iter_mut().enumerate() {
            if let Some(ldoc) = self.doc.layers.get(idx) {
                lstate.compiled_color = CompiledColorExpr::compile(ldoc.color.as_ref(), &self.params);
                lstate.compiled_updates = compile_layer_update_modules(ldoc, &self.params);
            }
        }
    }

    /// Editor-only kick arc ported 1:1 from `VfxInstance.ts::applyPreviewKickArc`.
    /// Sweeps a curved arc (speed=8, radius=1.9, swing=0.52s) with local +X aligned to tangent.
    pub fn apply_preview_kick_arc(&mut self) {
        if !self.enable_preview_kick_arc {
            return;
        }
        let sys_duration = self.doc.duration.max(0.05);
        let cycle_time = if self.doc.looping {
            self.time % sys_duration
        } else {
            self.time
        };
        let speed = 8.0_f32;
        let radius = 1.9_f32;
        let swing = 0.52_f32;
        let travel = cycle_time.min(swing);
        let ang = (travel * speed) / radius;
        self.origin = Vec3::new(ang.sin() * radius, 0.0, (1.0 - ang.cos()) * radius);
        self.rotation = Quat::from_rotation_y(-ang);
    }

    pub fn reset(&mut self) {
        self.time = 0.0;
        self.emission_stopped = false;
        self.rng = VfxPrng::new(self.seed);
        if self.enable_preview_kick_arc {
            self.apply_preview_kick_arc();
        }
        for l in &mut self.layers {
            if let Some(ref mut p) = l.pool {
                p.clear();
            }
            if let Some(ref mut r) = l.ribbon {
                r.clear();
            }
            l.spawn_accum = 0.0;
            l.spacing_carry = 0.0;
            l.has_owner_sample = false;
            l.last_owner_pos = Vec3::ZERO;
            l.active = false;
            l.local_time = 0.0;
            l.norm_time = 0.0;
            l.eval_light_intensity = 0.0;
            for b in &mut l.bursts_fired {
                *b = false;
            }
        }
    }

    pub fn step(&mut self, dt: f32) {
        if dt < 0.0 {
            return;
        }
        let eff_dt = dt * self.doc.playback_speed.max(0.0);
        if eff_dt > 0.0 {
            self.time += eff_dt;
            if self.doc.looping && self.doc.duration > 1e-4 && self.time >= self.doc.duration {
                self.time %= self.doc.duration;
                for l in &mut self.layers {
                    l.has_owner_sample = false;
                    l.spacing_carry = 0.0;
                    for b in &mut l.bursts_fired {
                        *b = false;
                    }
                }
            }
        }
        self.apply_preview_kick_arc();

        let owner_origin = self.origin;
        let owner_rot = self.rotation;

        for li in 0..self.layers.len() {
            let layer_doc = &self.doc.layers[li];
            if !layer_doc.enabled {
                self.layers[li].active = false;
                self.layers[li].eval_light_intensity = 0.0;
                continue;
            }
            let local_t = self.time - layer_doc.timing.delay;
            let dur = layer_doc.timing.duration.max(1e-4);
            let active = !self.emission_stopped && local_t >= 0.0 && local_t <= dur;
            let norm_t = (local_t / dur).clamp(0.0, 1.0);

            let (eval_pos, eval_rot, eval_scale) =
                eval_layer_transform(layer_doc, norm_t, &self.params, &mut self.rng);

            let layer_state = &mut self.layers[li];
            layer_state.active = active;
            layer_state.local_time = local_t.max(0.0);
            layer_state.norm_time = norm_t;
            layer_state.eval_pos = eval_pos;
            layer_state.eval_rot = eval_rot;
            layer_state.eval_scale = eval_scale;

            if layer_doc.kind == "light" {
                if active {
                    let light_int = eval_scalar_expr(
                        layer_doc.intensity.as_ref(),
                        norm_t,
                        &self.params,
                        &mut self.rng,
                        0.0,
                    );
                    let col = eval_color_expr(layer_doc.color.as_ref(), norm_t, &self.params);
                    layer_state.eval_light_intensity = light_int * self.intensity;
                    layer_state.eval_light_color = [col[0], col[1], col[2]];
                } else {
                    layer_state.eval_light_intensity = 0.0;
                }
                continue;
            }

            let compiled_color = &layer_state.compiled_color;
            let compiled_updates = &layer_state.compiled_updates;
            let is_local_space = layer_doc.space.as_deref() == Some("local");
            let eff_origin = if is_local_space { Vec3::ZERO } else { owner_origin };
            let eff_rot = if is_local_space { Quat::IDENTITY } else { owner_rot };
            let eff_scale = if is_local_space { 1.0 } else { self.scale };
            if let Some(ref mut pool) = layer_state.pool {
                let emitter_world_origin = eff_origin + eff_rot * (eval_pos * eff_scale);

                // 1) Spawn rate + SpawnPerUnit (`spacing`) + bursts
                if active {
                    if let Some(ref sp) = layer_doc.spawn {
                        if eff_dt > 0.0 {
                            let rate = eval_scalar_expr(
                                sp.rate.as_ref(),
                                norm_t,
                                &self.params,
                                &mut self.rng,
                                0.0,
                            );
                            if rate > 0.0 {
                                layer_state.spawn_accum += rate * eff_dt;
                                let to_spawn = layer_state.spawn_accum.floor() as u32;
                                layer_state.spawn_accum -= to_spawn as f32;
                                for _ in 0..to_spawn {
                                    Self::emit_one(
                                        pool,
                                        layer_doc,
                                        eff_origin,
                                        eff_rot,
                                        eval_pos,
                                        Vec3::ZERO,
                                        eff_scale,
                                        &self.params,
                                        &mut self.rng,
                                    );
                                }
                            }
                        }

                        // SpawnPerUnit (`spacing`) with interpolated segment births
                        let spacing = sp.spacing.unwrap_or(0.0).max(0.0);
                        if spacing > 0.0 {
                            if !layer_state.has_owner_sample {
                                layer_state.has_owner_sample = true;
                                layer_state.last_owner_pos = eff_origin;
                            } else {
                                let delta = eff_origin - layer_state.last_owner_pos;
                                let dist = delta.length();
                                if dist > 1e-6 {
                                    layer_state.spacing_carry += dist / spacing;
                                    let along = (layer_state.spacing_carry.floor() as usize).min(24);
                                    layer_state.spacing_carry -= along as f32;
                                    let covered = dist.min(along as f32 * spacing);
                                    let inv_dist = 1.0 / dist;
                                    for s in 0..along {
                                        let back = covered
                                            * (1.0 - (s as f32 + 0.5) / along.max(1) as f32);
                                        let slide = delta * (inv_dist * back);
                                        Self::emit_one(
                                            pool,
                                            layer_doc,
                                            eff_origin,
                                            eff_rot,
                                            eval_pos,
                                            slide,
                                            eff_scale,
                                            &self.params,
                                            &mut self.rng,
                                        );
                                    }
                                }
                                layer_state.last_owner_pos = eff_origin;
                            }
                        }

                        for (bi, burst) in sp.bursts.iter().enumerate() {
                            let fired = layer_state.bursts_fired.get(bi).copied().unwrap_or(true);
                            if !fired && local_t >= burst.time - 1e-5 {
                                layer_state.bursts_fired[bi] = true;
                                let burst_count = eval_scalar_expr(
                                    burst.count.as_ref(),
                                    norm_t,
                                    &self.params,
                                    &mut self.rng,
                                    8.0,
                                )
                                .round()
                                .max(0.0) as u32;
                                for _ in 0..burst_count {
                                    Self::emit_one(
                                        pool,
                                        layer_doc,
                                        eff_origin,
                                        eff_rot,
                                        eval_pos,
                                        Vec3::ZERO,
                                        eff_scale,
                                        &self.params,
                                        &mut self.rng,
                                    );
                                }
                            }
                        }
                    }
                }

                // 2) Gather update modules (modern `update: [...]` array or legacy top-level gravity/drag)
                let has_modules = !layer_doc.update.is_empty() || !layer_doc.init.is_empty();
                let mut gravity = if has_modules {
                    Vec3::ZERO
                } else {
                    eval_vec3_expr(
                        layer_doc.gravity.as_ref(),
                        norm_t,
                        &self.params,
                        &mut self.rng,
                        Vec3::new(0.0, -4.0, 0.0),
                    )
                };
                let mut drag = if has_modules {
                    0.0_f32
                } else {
                    eval_scalar_expr(
                        layer_doc.drag.as_ref(),
                        0.0,
                        &self.params,
                        &mut self.rng,
                        0.5,
                    )
                };
                let mut curl_cfg: Option<(f32, f32, f32)> = None;
                #[derive(Clone, Copy)]
                struct VortexCfg {
                    strength: f32,
                    pull: f32,
                    axis: Vec3,
                    pull_3d: bool,
                    radius_falloff: f32,
                    kill_radius: f32,
                }
                let mut vortex_cfg: Option<VortexCfg> = None;
                let mut vel_scale_mod: Option<&Value> = None;

                for module in &layer_doc.update {
                    let Some(mtype) = module.get("type").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    match mtype {
                        "scaleVelocity" => {
                            vel_scale_mod = Some(module);
                        }
                        "gravity" => {
                            gravity = eval_vec3_expr(
                                module.get("value"),
                                norm_t,
                                &self.params,
                                &mut self.rng,
                                Vec3::new(0.0, -9.8, 0.0),
                            );
                        }
                        "drag" => {
                            drag = eval_scalar_expr(
                                module.get("coefficient"),
                                norm_t,
                                &self.params,
                                &mut self.rng,
                                0.0,
                            );
                        }
                        "curlNoise" => {
                            let strength = module
                                .get("strength")
                                .and_then(|v| v.as_f64())
                                .unwrap_or(1.0) as f32;
                            let freq = module
                                .get("frequency")
                                .and_then(|v| v.as_f64())
                                .unwrap_or(1.5) as f32;
                            let scroll = module
                                .get("scrollSpeed")
                                .and_then(|v| v.as_f64())
                                .unwrap_or(0.5) as f32;
                            curl_cfg = Some((strength, freq, scroll));
                        }
                        "vortex" => {
                            let strength = eval_scalar_expr(
                                module.get("strength"),
                                norm_t,
                                &self.params,
                                &mut self.rng,
                                2.0,
                            );
                            let pull = eval_scalar_expr(
                                module.get("pull"),
                                norm_t,
                                &self.params,
                                &mut self.rng,
                                0.5,
                            );
                            let mut axis = eval_vec3_expr(
                                module.get("axis"),
                                norm_t,
                                &self.params,
                                &mut self.rng,
                                Vec3::Y,
                            )
                            .normalize_or_zero();
                            if axis.length_squared() < 1e-4 {
                                axis = Vec3::Y;
                            }
                            let pull_3d = module
                                .get("pull3d")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            let radius_falloff = module
                                .get("radiusFalloff")
                                .and_then(|v| v.as_f64())
                                .unwrap_or(0.0) as f32;
                            let kill_radius = module
                                .get("killRadius")
                                .and_then(|v| v.as_f64())
                                .unwrap_or(0.0) as f32;
                            vortex_cfg = Some(VortexCfg {
                                strength,
                                pull,
                                axis,
                                pull_3d,
                                radius_falloff,
                                kill_radius,
                            });
                        }
                        _ => {}
                    }
                }

                let damp = if drag > 0.0 && eff_dt > 0.0 {
                    (-drag * eff_dt).exp()
                } else {
                    1.0
                };

                let mut i = 0;
                while i < pool.alive {
                    if eff_dt > 0.0 {
                        pool.age[i] += eff_dt;
                        if pool.age[i] >= pool.lifetime[i] {
                            pool.swap_remove(i);
                            continue;
                        }
                    }
                    let norm_age = (pool.age[i] / pool.lifetime[i]).clamp(0.0, 1.0);

                    if eff_dt > 0.0 {
                        let mut vx = pool.vel_x[i];
                        let mut vy = pool.vel_y[i];
                        let mut vz = pool.vel_z[i];

                        // `scaleVelocity` resets from spawn-time initial velocity BEFORE forces/curl/drag
                        // (exact match to ParticleEmitterRuntime.ts:641-647).
                        if let Some(vs_mod) = vel_scale_mod {
                            let vel_scale = eval_scalar_expr(
                                Some(vs_mod),
                                norm_age,
                                &self.params,
                                &mut self.rng,
                                1.0,
                            );
                            vx = pool.init_vel_x[i] * vel_scale;
                            vy = pool.init_vel_y[i] * vel_scale;
                            vz = pool.init_vel_z[i] * vel_scale;
                        }

                        vx += gravity.x * eff_dt;
                        vy += gravity.y * eff_dt;
                        vz += gravity.z * eff_dt;

                        if let Some((strength, freq, scroll)) = curl_cfg {
                            let curl = eval_curl_noise(
                                pool.pos_x[i],
                                pool.pos_y[i],
                                pool.pos_z[i],
                                freq,
                                local_t.max(0.0) * scroll,
                            );
                            let cs = strength * eff_dt;
                            vx += curl.x * cs;
                            vy += curl.y * cs;
                            vz += curl.z * cs;
                        }

                        if let Some(cfg) = vortex_cfg {
                            let rel = Vec3::new(
                                pool.pos_x[i] - emitter_world_origin.x,
                                pool.pos_y[i] - emitter_world_origin.y,
                                pool.pos_z[i] - emitter_world_origin.z,
                            );
                            if cfg.kill_radius > 0.0
                                && pool.age[i] > 0.05
                                && rel.length_squared() < cfg.kill_radius * cfg.kill_radius
                            {
                                pool.swap_remove(i);
                                continue;
                            }
                            let r_perp = rel - cfg.axis * rel.dot(cfg.axis);
                            let r_perp_len = r_perp.length().max(0.05);
                            let tangent = r_perp.cross(cfg.axis) / r_perp_len;
                            let (dist, pull_dir) = if cfg.pull_3d {
                                let d = rel.length().max(0.05);
                                (d, -rel / d)
                            } else {
                                (r_perp_len, -r_perp / r_perp_len)
                            };
                            let accel_scale = if cfg.radius_falloff > 0.0 {
                                (1.0 + cfg.radius_falloff / (dist + 0.35)).min(6.0)
                            } else {
                                1.0
                            };
                            let acc =
                                (tangent * cfg.strength + pull_dir * cfg.pull) * accel_scale * eff_dt;
                            vx += acc.x;
                            vy += acc.y;
                            vz += acc.z;
                        }

                        if damp != 1.0 {
                            vx *= damp;
                            vy *= damp;
                            vz *= damp;
                        }

                        pool.vel_x[i] = vx;
                        pool.vel_y[i] = vy;
                        pool.vel_z[i] = vz;
                        pool.pos_x[i] += vx * eff_dt;
                        pool.pos_y[i] += vy * eff_dt;
                        pool.pos_z[i] += vz * eff_dt;
                        pool.rot[i] += pool.rot_vel[i] * eff_dt;
                    }

                    // Evaluate per-particle update curves via pre-compiled expressions (zero JSON/hex/powf on hot path)
                    if !has_modules {
                        pool.color[i] = compiled_color.eval(norm_age);
                    } else {
                        let mut cur_size = pool.base_size[i];
                        let mut cur_color = pool.base_color[i];
                        for module in compiled_updates.iter() {
                            match module {
                                CompiledUpdateModule::SizeOverLife(expr) => {
                                    cur_size = pool.base_size[i] * expr.eval(norm_age, &mut self.rng);
                                }
                                CompiledUpdateModule::ColorOverLife(expr) => {
                                    let grad = expr.eval(norm_age);
                                    cur_color = [
                                        pool.base_color[i][0] * grad[0],
                                        pool.base_color[i][1] * grad[1],
                                        pool.base_color[i][2] * grad[2],
                                        pool.base_color[i][3] * grad[3],
                                    ];
                                }
                                CompiledUpdateModule::RotationOverLife {
                                    axis,
                                    angular_vel_deg,
                                } => {
                                    if eff_dt > 0.0 {
                                        let deg_per_sec =
                                            angular_vel_deg.eval(norm_age, &mut self.rng);
                                        if deg_per_sec.abs() > 1e-4 {
                                            let d_angle = (deg_per_sec * eff_dt).to_radians();
                                            pool.rot[i] += d_angle;
                                            if axis.length_squared() > 0.01 {
                                                let delta_q = Quat::from_axis_angle(*axis, d_angle);
                                                pool.orientation[i] =
                                                    (pool.orientation[i] * delta_q).normalize();
                                            }
                                        }
                                    }
                                }
                                CompiledUpdateModule::CustomDataOverLife { slot, expr } => {
                                    let val = expr.eval(norm_age, &mut self.rng);
                                    match slot {
                                        CustomDataSlot::Custom1X => pool.custom1[i][0] = val,
                                        CustomDataSlot::Custom1Y => pool.custom1[i][1] = val,
                                        CustomDataSlot::Custom1Z => pool.custom1[i][2] = val,
                                        CustomDataSlot::Custom1W => pool.custom1[i][3] = val,
                                        CustomDataSlot::Custom2X => pool.custom2[i][0] = val,
                                        CustomDataSlot::Custom2Y => pool.custom2[i][1] = val,
                                        CustomDataSlot::Custom2Z => pool.custom2[i][2] = val,
                                        CustomDataSlot::Custom2W => pool.custom2[i][3] = val,
                                    }
                                }
                            }
                        }
                        pool.size[i] = cur_size;
                        pool.color[i] = cur_color;
                    }
                    i += 1;
                }
            }

            if let Some(ref mut ribbon) = self.layers[li].ribbon {
                if eff_dt > 0.0 {
                    ribbon.step(eff_dt);
                }
                if active {
                    let col = eval_color_expr(
                        layer_doc
                            .extra
                            .get("colorOverTrail")
                            .or(layer_doc.color.as_ref()),
                        norm_t,
                        &self.params,
                    );
                    let max_age = eval_scalar_expr(
                        layer_doc.lifetime.as_ref(),
                        norm_t,
                        &self.params,
                        &mut self.rng,
                        0.32,
                    );
                    let center = owner_origin + owner_rot * (eval_pos * self.scale);
                    if layer_doc.extra.get("mode").and_then(|v| v.as_str()) == Some("weaponArc") {
                        let start_off = layer_doc
                            .extra
                            .get("bladeStartOffset")
                            .and_then(|v| v.as_f64())
                            .unwrap_or(0.45) as f32;
                        let blade_len = layer_doc
                            .extra
                            .get("bladeLength")
                            .and_then(|v| v.as_f64())
                            .unwrap_or(1.05) as f32;
                        let axis = eval_vec3_expr(
                            layer_doc.extra.get("bladeAxis"),
                            norm_t,
                            &self.params,
                            &mut self.rng,
                            Vec3::Z,
                        )
                        .normalize_or_zero();
                        let dir = (owner_rot * eval_rot) * axis;
                        let p0 = center + dir * (start_off * self.scale);
                        let p1 = center + dir * ((start_off + blade_len) * self.scale);
                        ribbon.push_blade_sample(p0, p1, blade_len * self.scale, max_age, col);
                    } else {
                        ribbon.push_sample(center, 0.25 * self.scale, max_age, col);
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_one(
        pool: &mut ParticlePoolSoA,
        layer: &VfxLayerDoc,
        owner_origin: Vec3,
        owner_rot: Quat,
        emitter_local_pos: Vec3,
        slide: Vec3,
        scale: f32,
        params: &VfxParamMap,
        rng: &mut VfxPrng,
    ) {
        if layer.init.is_empty() {
            // Legacy simple layer fallback
            let life = eval_scalar_expr(layer.lifetime.as_ref(), 0.0, params, rng, 0.6);
            let size = eval_scalar_expr(layer.size.as_ref(), 0.0, params, rng, 0.14) * scale;
            let speed = eval_scalar_expr(layer.speed.as_ref(), 0.0, params, rng, 2.5);
            let theta = rng.range(0.0, std::f32::consts::TAU);
            let phi = rng.range(0.15, 1.35);
            let dir = Vec3::new(phi.sin() * theta.cos(), phi.cos(), phi.sin() * theta.sin());
            let col = eval_color_expr(layer.color.as_ref(), 0.0, params);
            let pos = owner_origin + owner_rot * (emitter_local_pos * scale) - slide;
            let vel = owner_rot * (dir * speed * scale);
            pool.spawn(pos, vel, life, size, col);
            return;
        }

        let mut local_pos = Vec3::ZERO;
        let mut vel = Vec3::ZERO;
        let mut life = 0.6_f32;
        let mut size = 0.25_f32;
        let mut rot = 0.0_f32;
        let mut rot_vel = 0.0_f32;
        let mut col = [1.0_f32, 1.0, 1.0, 1.0];
        let mut orientation = Quat::IDENTITY;
        let mut has_orientation3d = false;
        let mut custom1 = [0.0_f32, 0.0, 0.0, 1.0];
        let mut custom2 = [0.0_f32; 4];

        for module in &layer.init {
            let Some(mtype) = module.get("type").and_then(|v| v.as_str()) else {
                continue;
            };
            match mtype {
                "shapePoint" => {
                    let off = eval_vec3_expr(module.get("offset"), 0.0, params, rng, Vec3::ZERO);
                    local_pos += off;
                }
                "shapeSphere" => {
                    let radius = eval_scalar_expr(module.get("radius"), 0.0, params, rng, 0.5);
                    let surface_only = module
                        .get("surfaceOnly")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let u = rng.next_f32();
                    let v = rng.next_f32();
                    let theta = u * std::f32::consts::TAU;
                    let phi = (2.0 * v - 1.0).clamp(-1.0, 1.0).acos();
                    let dist = if surface_only {
                        radius
                    } else {
                        radius * rng.next_f32().cbrt()
                    };
                    let mut sx = phi.sin() * theta.cos() * dist;
                    let mut sy = phi.cos() * dist;
                    let mut sz = phi.sin() * theta.sin() * dist;
                    match module
                        .get("hemisphere")
                        .and_then(|v| v.as_str())
                        .unwrap_or("none")
                    {
                        "x" | "+x" => sx = sx.abs(),
                        "-x" => sx = -sx.abs(),
                        "y" | "+y" => sy = sy.abs(),
                        "-y" => sy = -sy.abs(),
                        "z" | "+z" => sz = sz.abs(),
                        "-z" => sz = -sz.abs(),
                        _ => {}
                    }
                    let ns =
                        eval_vec3_expr(module.get("nonUniformScale"), 0.0, params, rng, Vec3::ONE);
                    sx *= ns.x;
                    sy *= ns.y;
                    sz *= ns.z;
                    let off = eval_vec3_expr(module.get("offset"), 0.0, params, rng, Vec3::ZERO);
                    local_pos += Vec3::new(sx, sy, sz) + off;
                }
                "shapeRing" => {
                    let radius = eval_scalar_expr(module.get("radius"), 0.0, params, rng, 1.0);
                    let thickness =
                        eval_scalar_expr(module.get("thickness"), 0.0, params, rng, 0.1);
                    let off = eval_vec3_expr(module.get("offset"), 0.0, params, rng, Vec3::ZERO);
                    let ang = rng.range(0.0, std::f32::consts::TAU);
                    let r = radius + rng.range(-thickness * 0.5, thickness * 0.5);
                    local_pos += off + Vec3::new(ang.cos() * r, 0.0, ang.sin() * r);
                }
                "shapeArc" => {
                    let radius = eval_scalar_expr(module.get("radius"), 0.0, params, rng, 1.0);
                    let angle_deg =
                        eval_scalar_expr(module.get("angleDeg"), 0.0, params, rng, 120.0);
                    let start_deg =
                        eval_scalar_expr(module.get("startAngleDeg"), 0.0, params, rng, -60.0);
                    let thickness =
                        eval_scalar_expr(module.get("thickness"), 0.0, params, rng, 0.15);
                    let ang = (start_deg + rng.range(0.0, angle_deg)).to_radians();
                    let r = radius + rng.range(-thickness * 0.5, thickness * 0.5);
                    local_pos += Vec3::new(ang.cos() * r, rng.range(-0.08, 0.08), ang.sin() * r);
                }
                "shapeBox" => {
                    let sz = eval_vec3_expr(module.get("size"), 0.0, params, rng, Vec3::ONE);
                    let off = eval_vec3_expr(module.get("offset"), 0.0, params, rng, Vec3::ZERO);
                    local_pos += off
                        + Vec3::new(
                            rng.range(-0.5, 0.5) * sz.x,
                            rng.range(-0.5, 0.5) * sz.y,
                            rng.range(-0.5, 0.5) * sz.z,
                        );
                }
                "velocityRadial" => {
                    let speed = eval_scalar_expr(module.get("speed"), 0.0, params, rng, 3.0);
                    let up_bias =
                        eval_scalar_expr(module.get("upwardBias"), 0.0, params, rng, 0.0);
                    let dir = if local_pos.length_squared() > 1e-4 {
                        (local_pos.normalize() + Vec3::Y * up_bias).normalize()
                    } else {
                        let u = rng.range(-1.0, 1.0);
                        let theta = rng.range(0.0, std::f32::consts::TAU);
                        let s = (1.0 - u * u).max(0.0).sqrt();
                        (Vec3::new(s * theta.cos(), u + up_bias, s * theta.sin()))
                            .normalize_or_zero()
                    };
                    vel += dir * speed;
                }
                "velocityDirectional" => {
                    let mut dir =
                        eval_vec3_expr(module.get("direction"), 0.0, params, rng, Vec3::Y)
                            .normalize_or_zero();
                    if dir.length_squared() < 1e-6 {
                        dir = Vec3::Y;
                    }
                    let speed = eval_scalar_expr(module.get("speed"), 0.0, params, rng, 2.0);
                    let spread_rad =
                        eval_scalar_expr(module.get("spreadDeg"), 0.0, params, rng, 15.0)
                            .to_radians();
                    if spread_rad > 1e-4 {
                        let az = rng.next_f32() * std::f32::consts::TAU;
                        let cone = rng.next_f32() * spread_rad;
                        let right = if dir.y.abs() < 0.92 {
                            Vec3::Y.cross(dir).normalize()
                        } else {
                            Vec3::X.cross(dir).normalize()
                        };
                        let fwd = dir.cross(right).normalize();
                        dir = (dir * cone.cos()
                            + right * (az.cos() * cone.sin())
                            + fwd * (az.sin() * cone.sin()))
                        .normalize_or_zero();
                    }
                    vel += dir * speed;
                }
                "velocityBox" => {
                    let mn = eval_vec3_expr(module.get("min"), 0.0, params, rng, Vec3::splat(-1.0));
                    let mx = eval_vec3_expr(module.get("max"), 0.0, params, rng, Vec3::splat(1.0));
                    vel += Vec3::new(
                        rng.range(mn.x, mx.x),
                        rng.range(mn.y, mx.y),
                        rng.range(mn.z, mx.z),
                    );
                }
                "lifetime" => {
                    life = eval_scalar_expr(module.get("value"), 0.0, params, rng, 0.6);
                }
                "size" => {
                    size = eval_scalar_expr(module.get("value"), 0.0, params, rng, 0.25);
                }
                "rotation" => {
                    rot = eval_scalar_expr(module.get("angleDeg"), 0.0, params, rng, 0.0)
                        .to_radians();
                    rot_vel = eval_scalar_expr(module.get("angularVelDeg"), 0.0, params, rng, 0.0)
                        .to_radians();
                }
                "uvFlip" => {
                    if module
                        .get("randomU")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                    {
                        custom2[2] = if rng.next_f32() < 0.5 { -1.0 } else { 1.0 };
                    }
                    if module
                        .get("randomV")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                    {
                        custom2[3] = if rng.next_f32() < 0.5 { -1.0 } else { 1.0 };
                    }
                }
                "color" => {
                    let hdr = eval_scalar_expr(module.get("hdr"), 0.0, params, rng, 1.0);
                    if let Some(hex) = module.get("value").and_then(|v| v.as_str()) {
                        let rgb = resolve_hex_param_linear(hex, params);
                        col = [rgb[0] * hdr, rgb[1] * hdr, rgb[2] * hdr, 1.0];
                    } else {
                        let c = eval_color_expr(module.get("value"), 0.0, params);
                        col = [c[0] * hdr, c[1] * hdr, c[2] * hdr, c[3]];
                    }
                }
                "orientation3D" => {
                    has_orientation3d = true;
                    let mode = module.get("mode").and_then(|v| v.as_str());
                    if mode == Some("randomSphere") {
                        // Shoemake uniform random unit quaternion
                        let u1 = rng.range(0.0, 1.0);
                        let u2 = rng.range(0.0, std::f32::consts::TAU);
                        let u3 = rng.range(0.0, std::f32::consts::TAU);
                        let s1 = (1.0 - u1).sqrt();
                        let s2 = u1.sqrt();
                        orientation = Quat::from_xyzw(
                            s1 * u2.sin(),
                            s1 * u2.cos(),
                            s2 * u3.sin(),
                            s2 * u3.cos(),
                        )
                        .normalize();
                    } else if mode == Some("euler") {
                        let deg = eval_vec3_expr(
                            module.get("eulerDeg"),
                            0.0,
                            params,
                            rng,
                            Vec3::ZERO,
                        );
                        orientation = Quat::from_euler(
                            EulerRot::XYZ,
                            deg.x.to_radians(),
                            deg.y.to_radians(),
                            deg.z.to_radians(),
                        )
                        .normalize();
                    }
                }
                "customData1" => {
                    custom1 = [
                        eval_scalar_expr(module.get("x"), 0.0, params, rng, 0.0),
                        eval_scalar_expr(module.get("y"), 0.0, params, rng, 0.0),
                        eval_scalar_expr(module.get("z"), 0.0, params, rng, 0.0),
                        eval_scalar_expr(module.get("w"), 0.0, params, rng, 1.0),
                    ];
                }
                "customData2" => {
                    custom2 = [
                        eval_scalar_expr(module.get("x"), 0.0, params, rng, 0.0),
                        eval_scalar_expr(module.get("y"), 0.0, params, rng, 0.0),
                        eval_scalar_expr(module.get("z"), 0.0, params, rng, 0.0),
                        eval_scalar_expr(module.get("w"), 0.0, params, rng, 0.0),
                    ];
                }
                _ => {}
            }
        }

        if !has_orientation3d {
            orientation = (owner_rot * Quat::from_rotation_y(rot)).normalize();
        }

        let world_pos = owner_origin + owner_rot * ((emitter_local_pos + local_pos) * scale) - slide;
        let world_vel = owner_rot * (vel * scale);

        pool.spawn_full(
            world_pos,
            world_vel,
            life,
            size * scale,
            rot,
            rot_vel,
            col,
            orientation,
            custom1,
            custom2,
        );
    }

    /// Deterministic scrub to arbitrary time `target_time` by replaying from `t = 0` at 60Hz substeps.
    pub fn seek(&mut self, target_time: f32) {
        self.reset();
        let dt = 1.0 / 60.0;
        let clamped = target_time.max(0.0);
        let full_steps = (clamped / dt).floor() as u32;
        let rem = clamped - full_steps as f32 * dt;
        if full_steps == 0 && rem <= 1e-5 {
            self.step(0.0);
            return;
        }
        for _ in 0..full_steps {
            self.step(dt);
        }
        if rem > 1e-5 {
            self.step(rem);
        }
    }

    pub fn total_alive_particles(&self) -> usize {
        self.layers
            .iter()
            .filter_map(|l| l.pool.as_ref().map(|p| p.alive))
            .sum()
    }

    /// Computes a deterministic floating-point digest across all active particles & ribbons.
    pub fn compute_digest(&self) -> f64 {
        let mut sum = 0.0_f64;
        for l in &self.layers {
            if let Some(ref p) = l.pool {
                for i in 0..p.alive {
                    sum += p.pos_x[i] as f64
                        + p.pos_y[i] as f64 * 2.0
                        + p.pos_z[i] as f64 * 3.0
                        + p.size[i] as f64 * 5.0;
                }
            }
            if let Some(ref r) = l.ribbon {
                for n in &r.nodes {
                    sum += n.pos.x as f64 + n.pos.y as f64 + n.age as f64;
                }
            }
        }
        sum
    }
}

/// Deterministic jagged procedural lightning arc generator (midpoint displacement).
pub fn generate_lightning_arc(
    start: Vec3,
    end: Vec3,
    subdivisions: usize,
    jitter: f32,
    seed: u32,
) -> Vec<Vec3> {
    let mut rng = VfxPrng::new(seed);
    let mut pts = vec![start, end];
    let mut amp = jitter;
    for _ in 0..subdivisions.min(6) {
        let mut next = Vec::with_capacity(pts.len() * 2 - 1);
        for w in pts.windows(2) {
            next.push(w[0]);
            let mid = w[0].lerp(w[1], 0.5)
                + Vec3::new(
                    rng.range(-amp, amp),
                    rng.range(-amp, amp),
                    rng.range(-amp, amp),
                );
            next.push(mid);
        }
        next.push(*pts.last().unwrap());
        pts = next;
        amp *= 0.55;
    }
    pts
}
