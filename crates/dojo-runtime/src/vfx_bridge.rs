use crate::{
    preview::AnimPreviewVfxEntry, ActiveViewportState, AssetPreviewWorld, EditWorldState,
    PieWorldSlot, PreviewAssetMode, TelemetryBuffer, LAYER_EDIT_WORLD, LAYER_PIE_WORLD,
    LAYER_PREVIEW_WORLD,
};
use bevy::{
    asset::RenderAssetUsages,
    camera::{
        primitives::{Aabb, MeshAabb},
        visibility::{NoFrustumCulling, RenderLayers},
        Exposure,
    },
    ecs::system::SystemParam,
    light::NotShadowCaster,
    mesh::{Indices, PrimitiveTopology, VertexAttributeValues},
    prelude::*,
};
use dojo_anim::FiredNotifyEvent;
use dojo_render::vfx_particle_batch::{
    billboard_batch_mesh, mesh_batch_mesh, BillboardBatchWriter, MeshBatchWriter,
    ParticleMeshTemplate,
};
use dojo_render::{
    DebugDrawBuffer, LightningArcMaterial, LightningArcUniform, LightningFlareMaterial,
    LightningFlareUniform, LightningLiveUniformSlot, LightningPendingUniformWrites, VfxBlendMode,
    VfxBuiltinAssets, VfxLiveUniformSlot, VfxPendingUniformWrites, VfxUberMaterial, VfxUberUniform,
    VFX_FLAG_DISTORTION, VFX_FLAG_REFRACTION, VFX_FLAG_REFRACTION_GRAVITY,
    VFX_FLAG_STYLIZED_OPACITY, VFX_FLAG_SUBTRACT_MASK, VFX_FLAG_USE_COLOR_RAMP,
    VFX_FLAG_USE_DISSOLVE, VFX_FLAG_USE_SHADER_CLOCK,
};
use dojo_schema::{
    parse_hex_color_srgb, PreviewVfxNotifyDoc, ResolvedEntityDoc, ViewportTargetKind,
    TELEMETRY_ACTIVE_CLIP_DURATION, TELEMETRY_ACTIVE_CLIP_TIME, TELEMETRY_VFX_ACTIVE_INSTANCES,
    TELEMETRY_VFX_ACTIVE_PARTICLES,
};
use dojo_vfx_sim::{
    eval_scalar_expr, eval_vec3_expr, ParticlePoolSoA, VfxBurstDoc, VfxDocument, VfxInstanceSim,
    VfxLayerDoc, VfxParamMap, VfxPrng, VfxSpawnDoc, VfxTimingDoc,
};
use glam::Vec3 as GlamVec3;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::f32::consts::FRAC_PI_2;

mod cel_thunder;
mod fulgur;

pub fn norm_vfx_path(p: &str) -> String {
    let s = p.trim().replace('\\', "/");
    let s = s.trim_start_matches("./").trim_start_matches('/');
    let s = s.strip_prefix("assets/").unwrap_or(s);
    s.to_string()
}

fn srgb_hex_to_linear_vec4(raw: &str, params: &VfxParamMap, fallback: [f32; 3]) -> Vec4 {
    let resolved = if let Some(pname) = raw.strip_prefix("$param.") {
        params
            .get(pname)
            .and_then(|v| v.as_str())
            .unwrap_or("#ffffff")
    } else {
        raw
    };
    let rgb = parse_hex_color_srgb(resolved, fallback);
    let lin = Color::srgb(rgb[0], rgb[1], rgb[2]).to_linear();
    Vec4::new(lin.red, lin.green, lin.blue, 1.0)
}

/// Parses static material metadata from a `.dvfx.json` layer's `material` JSON block.
#[derive(Clone)]
struct ParsedLayerMaterial {
    blend_mode: VfxBlendMode,
    double_sided: bool,
    main_tex_uri: String,
    dissolve_tex_uri: Option<String>,
    distortion_tex_uri: Option<String>,
    refraction_enabled: bool,
    base_uniform: VfxUberUniform,
    use_dissolve: bool,
    dissolve_use_custom1_x: bool,
    dissolve_progress_expr: Option<Value>,
    distortion_strength_expr: Option<Value>,
    center_erode_use_custom1_x: bool,
    subtract_use_custom1_x: bool,
    opacity_expr: Option<Value>,
    camera_offset: f32,
    uses_shader_time: bool,
}

fn parse_layer_material(mat_val: Option<&Value>, params: &VfxParamMap) -> ParsedLayerMaterial {
    let mut uniform = VfxUberUniform::default();
    let mut blend_mode = VfxBlendMode::Alpha;
    let mut double_sided = true;
    let mut main_tex_uri = "builtin://mask/radialSoft".to_string();
    let mut dissolve_tex_uri: Option<String> = None;
    let mut distortion_tex_uri: Option<String> = None;
    let mut refraction_enabled = false;
    let mut use_dissolve = false;
    let mut dissolve_use_custom1_x = false;
    let mut dissolve_progress_expr: Option<Value> = None;
    let mut distortion_strength_expr: Option<Value> = None;
    let mut center_erode_use_custom1_x = false;
    let mut subtract_use_custom1_x = false;
    let mut opacity_expr: Option<Value> = None;
    let mut camera_offset = 0.0_f32;
    let mut flags: f32 = 0.0;

    if let Some(m) = mat_val {
        if let Some(b) = m.get("blend").and_then(|v| v.as_str()) {
            blend_mode = match b {
                "premultiplied" => VfxBlendMode::Premultiplied,
                "additive" => VfxBlendMode::Additive,
                "multiply" => VfxBlendMode::Multiply,
                _ => VfxBlendMode::Alpha,
            };
        }
        if let Some(ds) = m.get("doubleSided").and_then(|v| v.as_bool()) {
            double_sided = ds;
        }
        if let Some(t) = m.get("mainTex").and_then(|v| v.as_str()) {
            main_tex_uri = t.to_string();
        }
        if let Some(dt) = m.get("dissolveTex").and_then(|v| v.as_str()) {
            if !dt.trim().is_empty() {
                dissolve_tex_uri = Some(dt.to_string());
            }
        }
        if let Some(dt) = m.get("distortionTex").and_then(|v| v.as_str()) {
            if !dt.trim().is_empty() {
                distortion_tex_uri = Some(dt.to_string());
            }
        }
        if let Some(arr) = m.get("distortionTiling").and_then(|v| v.as_array()) {
            if arr.len() >= 2 {
                uniform.uv_distortion.x = arr[0].as_f64().unwrap_or(2.0) as f32;
                uniform.uv_distortion.y = arr[1].as_f64().unwrap_or(2.0) as f32;
            }
        }
        if let Some(arr) = m.get("distortionScroll").and_then(|v| v.as_array()) {
            if arr.len() >= 2 {
                uniform.uv_distortion.z = arr[0].as_f64().unwrap_or(0.35) as f32;
                uniform.uv_distortion.w = arr[1].as_f64().unwrap_or(-0.25) as f32;
            }
        }
        // Parse screen-space refraction (`refractionStrength`, `screenSpaceRefraction`, or `refraction` object/bool/number)
        let mut refract_strength = m
            .get("refractionStrength")
            .and_then(|v| v.as_f64())
            .map(|v| v as f32)
            .unwrap_or(0.0);
        let mut gravity_refraction = m
            .get("refractionMode")
            .and_then(|v| v.as_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("gravity"));
        if let Some(rval) = m
            .get("refraction")
            .or_else(|| m.get("screenSpaceRefraction"))
        {
            if let Some(b) = rval.as_bool() {
                if b && refract_strength <= 0.0 {
                    refract_strength = 0.045;
                }
            } else if let Some(n) = rval.as_f64() {
                refract_strength = refract_strength.max(n as f32);
            } else if let Some(obj) = rval.as_object() {
                let en = obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
                if en {
                    let st = obj
                        .get("strength")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.045) as f32;
                    refract_strength = refract_strength.max(st);
                    if let Some(ca) = obj.get("chromaticAberration").and_then(|v| v.as_f64()) {
                        uniform.distortion_refraction.z = ca as f32;
                    }
                    if let Some(dt) = obj.get("distortionTex").and_then(|v| v.as_str()) {
                        distortion_tex_uri = Some(dt.to_string());
                    }
                    if let Some(rm) = obj.get("mode").and_then(|v| v.as_str()) {
                        if rm.eq_ignore_ascii_case("gravity") {
                            gravity_refraction = true;
                        }
                    }
                }
            }
        }
        if let Some(ca) = m.get("chromaticAberration").and_then(|v| v.as_f64()) {
            uniform.distortion_refraction.z = ca as f32;
        }
        if refract_strength > 0.0001 {
            refraction_enabled = true;
            uniform.distortion_refraction.y = refract_strength;
            flags += VFX_FLAG_REFRACTION;
            if gravity_refraction {
                flags += VFX_FLAG_REFRACTION_GRAVITY;
            }
            if distortion_tex_uri.is_none() {
                distortion_tex_uri = Some("builtin://noise/perlin".to_string());
            }
        }

        if let Some(ds) = m.get("distortionStrength") {
            if let Some(f) = ds.as_f64() {
                let s = f as f32;
                if s > 0.0001 {
                    uniform.distortion_refraction.x = s;
                    flags += VFX_FLAG_DISTORTION;
                    if distortion_tex_uri.is_none() {
                        distortion_tex_uri = Some("builtin://noise/perlin".to_string());
                    }
                }
            } else {
                distortion_strength_expr = Some(ds.clone());
                flags += VFX_FLAG_DISTORTION;
                if distortion_tex_uri.is_none() {
                    distortion_tex_uri = Some("builtin://noise/perlin".to_string());
                }
            }
        } else if distortion_tex_uri.is_some() && !refraction_enabled {
            uniform.distortion_refraction.x = 0.04;
            flags += VFX_FLAG_DISTORTION;
        }
        if let Some(co) = m.get("cameraOffset").and_then(|v| v.as_f64()) {
            camera_offset = co as f32;
        }
        if let Some(arr) = m.get("uvTiling").and_then(|v| v.as_array()) {
            if arr.len() >= 2 {
                uniform.uv_main.x = arr[0].as_f64().unwrap_or(1.0) as f32;
                uniform.uv_main.y = arr[1].as_f64().unwrap_or(1.0) as f32;
            }
        }
        if let Some(arr) = m.get("uvScroll").and_then(|v| v.as_array()) {
            if arr.len() >= 2 {
                uniform.uv_main.z = arr[0].as_f64().unwrap_or(0.0) as f32;
                uniform.uv_main.w = arr[1].as_f64().unwrap_or(0.0) as f32;
            }
        }
        if let Some(arr) = m.get("dissolveTiling").and_then(|v| v.as_array()) {
            if arr.len() >= 2 {
                uniform.uv_dissolve.x = arr[0].as_f64().unwrap_or(1.0) as f32;
                uniform.uv_dissolve.y = arr[1].as_f64().unwrap_or(1.0) as f32;
            }
        }
        if let Some(arr) = m.get("dissolveScroll").and_then(|v| v.as_array()) {
            if arr.len() >= 2 {
                uniform.uv_dissolve.z = arr[0].as_f64().unwrap_or(0.0) as f32;
                uniform.uv_dissolve.w = arr[1].as_f64().unwrap_or(0.0) as f32;
            }
        }
        if let Some(polar) = m.get("polarUv").and_then(|v| v.as_bool()) {
            uniform.uv_extra.w = if polar { 1.0 } else { 0.0 };
        }
        if let Some(tint) = m.get("tintColor").and_then(|v| v.as_str()) {
            uniform.base_color = srgb_hex_to_linear_vec4(tint, params, [1.0, 1.0, 1.0]);
        }
        if let Some(op) = m.get("opacity") {
            if let Some(f) = op.as_f64() {
                uniform.params0.z = f as f32;
            } else {
                opacity_expr = Some(op.clone());
            }
        }
        if let Some(ramp) = m.get("colorRamp") {
            flags += VFX_FLAG_USE_COLOR_RAMP;
            if let Some(s) = ramp.get("outer").and_then(|v| v.as_str()) {
                uniform.outer_color = srgb_hex_to_linear_vec4(s, params, [0.1, 0.02, 0.1]);
            }
            if let Some(s) = ramp.get("mid").and_then(|v| v.as_str()) {
                uniform.mid_color = srgb_hex_to_linear_vec4(s, params, [0.5, 0.2, 1.0]);
            }
            if let Some(s) = ramp.get("core").and_then(|v| v.as_str()) {
                uniform.core_color = srgb_hex_to_linear_vec4(s, params, [1.0, 0.96, 1.0]);
            }
            uniform.params0.y = ramp.get("hdrBoost").and_then(|v| v.as_f64()).unwrap_or(1.8) as f32;
            uniform.params0.w = ramp
                .get("posterizeSteps")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0) as f32;
        }
        if let Some(diss) = m.get("dissolve") {
            use_dissolve = true;
            flags += VFX_FLAG_USE_DISSOLVE;
            if dissolve_tex_uri.is_none() {
                dissolve_tex_uri = Some("builtin://noise/fbm".to_string());
            }
            dissolve_use_custom1_x = diss
                .get("useCustomData1X")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if let Some(prog) = diss.get("progress") {
                if let Some(f) = prog.as_f64() {
                    uniform.dissolve.x = f as f32;
                } else {
                    dissolve_progress_expr = Some(prog.clone());
                }
            }
            uniform.dissolve.y = diss
                .get("sharpness")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.9) as f32;
            uniform.dissolve.z = diss
                .get("edgeWidth")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.1) as f32;
            uniform.dissolve.w = diss.get("edgeHdr").and_then(|v| v.as_f64()).unwrap_or(3.0) as f32;
            if let Some(ec) = diss.get("edgeColor").and_then(|v| v.as_str()) {
                uniform.edge_color = srgb_hex_to_linear_vec4(ec, params, [1.0, 0.94, 0.77]);
            }
        }
        if let Some(sub) = m.get("subtractMask") {
            flags += VFX_FLAG_SUBTRACT_MASK;
            uniform.stylized.y = sub.get("gain").and_then(|v| v.as_f64()).unwrap_or(2.0) as f32;
            subtract_use_custom1_x = sub
                .get("useCustomData1X")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
        }
        if let Some(ce) = m.get("centerErode") {
            center_erode_use_custom1_x = ce
                .get("useCustomData1X")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            uniform.stylized.x = ce.get("scale").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
        }
        if let Some(so) = m.get("stylizedOpacity") {
            flags += VFX_FLAG_STYLIZED_OPACITY;
            uniform.stylized2.y = so.get("steps").and_then(|v| v.as_f64()).unwrap_or(4.0) as f32;
            uniform.stylized2.z = so.get("contrast").and_then(|v| v.as_f64()).unwrap_or(1.0) as f32;
            uniform.stylized2.w = so.get("softness").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
        }
        if let Some(fres) = m.get("fresnel") {
            uniform.depth_fresnel.z =
                fres.get("power").and_then(|v| v.as_f64()).unwrap_or(2.2) as f32;
            uniform.depth_fresnel.w = fres
                .get("intensity")
                .and_then(|v| v.as_f64())
                .unwrap_or(1.5) as f32;
            if let Some(fc) = fres.get("color").and_then(|v| v.as_str()) {
                uniform.fresnel_color = srgb_hex_to_linear_vec4(fc, params, [0.4, 0.85, 1.0]);
            }
        }
        if let Some(df) = m.get("depthFade").and_then(|v| v.as_f64()) {
            uniform.depth_fresnel.x = df as f32;
        }
        if let Some(inter) = m.get("intersection") {
            uniform.depth_fresnel.y =
                inter.get("width").and_then(|v| v.as_f64()).unwrap_or(0.25) as f32;
            let hdr = inter.get("hdr").and_then(|v| v.as_f64()).unwrap_or(2.4) as f32;
            if let Some(ic) = inter.get("color").and_then(|v| v.as_str()) {
                let c = srgb_hex_to_linear_vec4(ic, params, [0.6, 0.95, 1.0]);
                uniform.intersection_color = Vec4::new(c.x * hdr, c.y * hdr, c.z * hdr, 1.0);
            }
        }
    }

    uniform.stylized.z = match blend_mode {
        VfxBlendMode::Alpha => 0.0,
        VfxBlendMode::Premultiplied => 1.0,
        VfxBlendMode::Additive => 2.0,
        VfxBlendMode::Multiply => 3.0,
    };
    uniform.stylized.w = flags;
    uniform.distortion_refraction.w = if blend_mode == VfxBlendMode::Multiply {
        1.0
    } else {
        VFX_UBER_HDR_SCALE
    };

    let has_distortion_flag = (flags as u32 & VFX_FLAG_DISTORTION as u32) != 0;
    let has_gravity_refraction_flag = (flags as u32 & VFX_FLAG_REFRACTION_GRAVITY as u32) != 0;
    let uses_shader_time = uniform.uv_main.z.abs() > 1e-5
        || uniform.uv_main.w.abs() > 1e-5
        || (use_dissolve
            && (uniform.uv_dissolve.z.abs() > 1e-5 || uniform.uv_dissolve.w.abs() > 1e-5))
        || ((refraction_enabled || has_distortion_flag)
            && (uniform.uv_distortion.z.abs() > 1e-5 || uniform.uv_distortion.w.abs() > 1e-5))
        || has_gravity_refraction_flag;

    ParsedLayerMaterial {
        blend_mode,
        double_sided,
        main_tex_uri,
        dissolve_tex_uri,
        distortion_tex_uri,
        refraction_enabled,
        base_uniform: uniform,
        use_dissolve,
        dissolve_use_custom1_x,
        dissolve_progress_expr,
        distortion_strength_expr,
        center_erode_use_custom1_x,
        subtract_use_custom1_x,
        opacity_expr,
        camera_offset,
        uses_shader_time,
    }
}

/// Bridges `AnimNotifyRunner` events to `VfxInstanceSim` spawning/stopping directly in Rust
/// without bouncing through JavaScript.
#[derive(Default)]
pub struct AnimNotifyVfxBridge {
    pub doc_cache: HashMap<String, VfxDocument>,
    pub active_instances: HashMap<u32, VfxInstanceSim>,
    next_id: u32,
}

impl AnimNotifyVfxBridge {
    pub fn register_vfx_doc(&mut self, path: String, doc: VfxDocument) {
        self.doc_cache.insert(norm_vfx_path(&path), doc);
    }

    pub fn get_vfx_doc(&self, path: &str) -> Option<&VfxDocument> {
        self.doc_cache.get(&norm_vfx_path(path))
    }

    pub fn spawn(&mut self, asset_path: &str, origin: GlamVec3, seed: u32) -> Option<u32> {
        let doc = self
            .get_vfx_doc(asset_path)
            .cloned()
            .unwrap_or_else(|| fallback_procedural_vfx_doc(asset_path));
        self.next_id = self.next_id.wrapping_add(1).max(1);
        let id = self.next_id;
        let mut sim = VfxInstanceSim::new(doc, seed);
        sim.origin = origin;
        self.active_instances.insert(id, sim);
        Some(id)
    }

    pub fn handle_notifies(&mut self, events: &[FiredNotifyEvent], actor_origin: GlamVec3) {
        for ev in events {
            if ev.kind.eq_ignore_ascii_case("vfx") || ev.kind.eq_ignore_ascii_case("spawnVfx") {
                if let Some(asset_path) = ev.payload.get("vfx").and_then(|v| v.as_str()) {
                    let seed = ev
                        .payload
                        .get("seed")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(1337) as u32;
                    self.spawn(asset_path, actor_origin, seed);
                }
            }
        }
    }

    pub fn step_all(&mut self, dt: f32) -> (usize, usize) {
        let mut particles = 0usize;
        for sim in self.active_instances.values_mut() {
            if dt > 0.0 {
                sim.step(dt);
            }
            particles += sim.total_alive_particles();
        }
        (self.active_instances.len(), particles)
    }
}

/// Deterministic fallback VFX document used when a scene/preview references a `.dvfx.json`
/// that has not yet been explicitly uploaded into `VfxRenderSystemState.bridge.doc_cache`.
pub fn fallback_procedural_vfx_doc(name: &str) -> VfxDocument {
    VfxDocument {
        version: 1,
        name: name.to_string(),
        description: Some("Procedural stylized spark & ribbon fallback".to_string()),
        duration: 1.4,
        looping: true,
        playback_speed: 1.0,
        stepped_fps: 0.0,
        enable_preview_kick_arc: false,
        params: HashMap::new(),
        layers: vec![
            VfxLayerDoc {
                id: "sparks".to_string(),
                name: "HDR Sparks".to_string(),
                kind: "particle".to_string(),
                enabled: true,
                max_particles: Some(64),
                space: None,
                timing: VfxTimingDoc {
                    delay: 0.0,
                    duration: 1.4,
                },
                transform: None,
                spawn: Some(VfxSpawnDoc {
                    rate: Some(json!(26.0)),
                    spacing: None,
                    bursts: vec![VfxBurstDoc {
                        time: 0.05,
                        count: Some(json!(14.0)),
                    }],
                    max_particles: 64,
                }),
                init: Vec::new(),
                update: Vec::new(),
                render: None,
                lifetime: Some(json!(0.65)),
                size: Some(json!(0.18)),
                speed: Some(json!(2.6)),
                color: Some(json!("#8214ff")),
                intensity: None,
                distance: None,
                decay: None,
                gravity: Some(json!([0.0, -3.2, 0.0])),
                drag: Some(json!(1.2)),
                mesh: None,
                material: Some(json!({
                    "blend": "additive",
                    "mainTex": "builtin://mask/radialSoft",
                    "colorRamp": {
                        "outer": "#5e00e6",
                        "mid": "#8214ff",
                        "core": "#ffffff",
                        "hdrBoost": 2.4
                    }
                })),
                procedural_type: None,
                props: None,
                extra: HashMap::new(),
            },
            VfxLayerDoc {
                id: "ribbon".to_string(),
                name: "Aura Ribbon".to_string(),
                kind: "ribbon".to_string(),
                enabled: true,
                max_particles: None,
                space: None,
                timing: VfxTimingDoc {
                    delay: 0.0,
                    duration: 1.4,
                },
                transform: None,
                spawn: None,
                init: Vec::new(),
                update: Vec::new(),
                render: None,
                lifetime: None,
                size: None,
                speed: None,
                color: Some(json!("#5ceeff")),
                intensity: None,
                distance: None,
                decay: None,
                gravity: None,
                drag: None,
                mesh: None,
                material: None,
                procedural_type: None,
                props: None,
                extra: HashMap::new(),
            },
        ],
    }
}

/// Renders a `VfxInstanceSim`'s alive SoA particles & ribbon trails into `DebugDrawBuffer`
/// (kept as a lightweight helper for headless/notify telemetry paths).
pub fn draw_vfx_sim_to_debug_buffer(sim: &VfxInstanceSim, debug_draw: &mut DebugDrawBuffer) {
    let hdr_boost = (sim.intensity * 2.4).clamp(0.5, 6.0);
    for layer in &sim.layers {
        if let Some(ref pool) = layer.pool {
            for i in 0..pool.alive {
                let p = Vec3::new(pool.pos_x[i], pool.pos_y[i], pool.pos_z[i]);
                let v = Vec3::new(pool.vel_x[i], pool.vel_y[i], pool.vel_z[i]);
                let c = pool.color[i];
                let col = Color::linear_rgba(
                    c[0] * hdr_boost,
                    c[1] * hdr_boost,
                    c[2] * hdr_boost,
                    c[3].clamp(0.0, 1.0),
                );
                let sz = (pool.size[i] * 0.25).clamp(0.025, 0.35);
                debug_draw.spark_cross(p, sz, col);
                if v.length_squared() > 0.04 {
                    debug_draw.line(p, p - v * 0.035, col);
                }
            }
        }
        if let Some(ref ribbon) = layer.ribbon {
            if ribbon.nodes.len() >= 2 {
                for w in ribbon.nodes.windows(2) {
                    let a = &w[0];
                    let b = &w[1];
                    let fade = (1.0 - (a.age / a.max_age.max(1e-4))).clamp(0.05, 1.0);
                    let c = a.color;
                    let col = Color::linear_rgba(
                        c[0] * hdr_boost * fade,
                        c[1] * hdr_boost * fade,
                        c[2] * hdr_boost * fade,
                        c[3].clamp(0.0, 1.0) * fade,
                    );
                    let pa = Vec3::new(a.pos.x, a.pos.y, a.pos.z);
                    let pb = Vec3::new(b.pos.x, b.pos.y, b.pos.z);
                    debug_draw.line(pa, pb, col);
                }
            }
        }
    }
}

// ==================== 3D Real Mesh / Particle / Ribbon Visual Pools ====================

const VFX_MAT_UPDATE_INTERVAL: f32 = 1.0 / 60.0;
/// Dynamic particle/ribbon CPU vertex rebuild cadence (~60 Hz). Keeps particle motion crisp
/// at 60 Hz while cutting high-refresh (120-160 Hz) `meshes.get_mut` / `MeshAllocator`
/// vertex re-upload traffic by ~60%. Emitter `Transform`s still sync every frame.
const VFX_DYNAMIC_MESH_SYNC_INTERVAL: f32 = 1.0 / 60.0;
const LIGHTNING_GEO_UPDATE_INTERVAL: f32 = 1.0 / 60.0;

#[inline]
fn vec4_approx_eq(a: Vec4, b: Vec4, eps: f32) -> bool {
    (a.x - b.x).abs() <= eps
        && (a.y - b.y).abs() <= eps
        && (a.z - b.z).abs() <= eps
        && (a.w - b.w).abs() <= eps
}

#[inline]
fn vfx_uniform_approx_eq(a: &VfxUberUniform, b: &VfxUberUniform) -> bool {
    vec4_approx_eq(a.base_color, b.base_color, 1e-3)
        && vec4_approx_eq(a.params0, b.params0, 1e-3)
        && vec4_approx_eq(a.dissolve, b.dissolve, 1e-3)
        && vec4_approx_eq(a.stylized, b.stylized, 1e-3)
        && vec4_approx_eq(a.distortion_refraction, b.distortion_refraction, 1e-3)
        && vec4_approx_eq(a.stylized2, b.stylized2, 1e-3)
        && vec4_approx_eq(a.uv_flip_custom, b.uv_flip_custom, 1e-3)
}

#[inline]
fn set_vfx_vis_diff(
    entity: Entity,
    target: Visibility,
    xforms: &mut Query<(&mut Transform, &mut Visibility)>,
    commands: &mut Commands,
) {
    if let Ok((_, mut vis)) = xforms.get_mut(entity) {
        if *vis != target {
            *vis = target;
        }
    } else if let Ok(mut ec) = commands.get_entity(entity) {
        ec.insert(target);
    }
}

#[inline]
fn set_vfx_xform_vis_diff(
    entity: Entity,
    next: Transform,
    target: Visibility,
    xforms: &mut Query<(&mut Transform, &mut Visibility)>,
    commands: &mut Commands,
) {
    if let Ok((mut tr, mut vis)) = xforms.get_mut(entity) {
        if tr.translation.distance_squared(next.translation) > 1e-10
            || tr.rotation.dot(next.rotation).abs() < 0.999_999_5
            || tr.scale.distance_squared(next.scale) > 1e-10
        {
            *tr = next;
        }
        if *vis != target {
            *vis = target;
        }
    } else if let Ok(mut ec) = commands.get_entity(entity) {
        ec.insert((next, target));
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct VfxSyncClock {
    pub raw_dt: f32,
    pub globals_time: f32,
    pub force_exact_time: bool,
}

/// Latches a per-layer phase offset (`local_time - globals_time`) so layers running at
/// `playback_speed == 1.0` ride on Bevy's virtual `globals.time` with zero per-frame material
/// mutations, while cleanly falling back to explicit `local_time` during scrubbing or speed overrides.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct VfxShaderClockLatch {
    offset: Option<f32>,
    last_local_time: f32,
    last_globals_time: f32,
}

impl VfxShaderClockLatch {
    pub(crate) fn resolve(
        &mut self,
        uses_shader_time: bool,
        playback_speed: f32,
        local_time: f32,
        clock: VfxSyncClock,
    ) -> (bool, f32) {
        let local = local_time.max(0.0);
        if !uses_shader_time {
            self.offset = None;
            self.last_local_time = local;
            self.last_globals_time = clock.globals_time;
            return (false, 0.0);
        }
        if clock.force_exact_time || (playback_speed - 1.0).abs() > 1e-4 {
            self.offset = None;
            self.last_local_time = local;
            self.last_globals_time = clock.globals_time;
            return (false, local);
        }
        let wrapped_local = local + 1e-4 < self.last_local_time;
        let wrapped_globals = clock.globals_time + 1e-4 < self.last_globals_time;
        let offset = if wrapped_local || wrapped_globals {
            let next = local - clock.globals_time;
            self.offset = Some(next);
            next
        } else {
            *self
                .offset
                .get_or_insert_with(|| local - clock.globals_time)
        };
        self.last_local_time = local;
        self.last_globals_time = clock.globals_time;
        (true, offset)
    }
}

#[inline]
fn shader_clock_mode_changed(last_uniform: &Option<VfxUberUniform>, use_shader_clock: bool) -> bool {
    last_uniform.is_some_and(|prev| {
        let prev_clock = ((prev.stylized.w + 0.5) as u32 & VFX_FLAG_USE_SHADER_CLOCK as u32) != 0;
        prev_clock != use_shader_clock
    })
}

struct ParticleVisualSlot {
    entity: Entity,
    material: Handle<VfxUberMaterial>,
    live_uniform: VfxLiveUniformSlot,
    last_uniform: Option<VfxUberUniform>,
    mat_accum_sec: f32,
}

enum LayerVisualKind {
    Fulgur {
        entity: Entity,
        mesh: Handle<Mesh>,
        last: Option<fulgur::Frame>,
    },
    CelThunder {
        entity: Entity,
        mesh: Handle<Mesh>,
        last: Option<cel_thunder::Frame>,
    },
    SharpBolt {
        arc: Box<LightningArcVisual>,
        shader_clock: VfxShaderClockLatch,
    },
    BillboardBatch {
        entity: Entity,
        render_mode: String,
        velocity_scale: f32,
        length_scale: f32,
        mesh: Handle<Mesh>,
        material: Handle<VfxUberMaterial>,
        live_uniform: VfxLiveUniformSlot,
        parsed_mat: ParsedLayerMaterial,
        visible: bool,
        last_uniform: Option<VfxUberUniform>,
        mat_accum_sec: f32,
        mesh_accum_sec: f32,
        shader_clock: VfxShaderClockLatch,
        sort_scratch: Vec<(f32, usize)>,
    },
    MeshBatch {
        entity: Entity,
        template: ParticleMeshTemplate,
        mesh: Handle<Mesh>,
        material: Handle<VfxUberMaterial>,
        live_uniform: VfxLiveUniformSlot,
        parsed_mat: ParsedLayerMaterial,
        visible: bool,
        last_uniform: Option<VfxUberUniform>,
        mat_accum_sec: f32,
        mesh_accum_sec: f32,
        shader_clock: VfxShaderClockLatch,
        sort_scratch: Vec<(f32, usize)>,
    },
    Particles {
        render_mode: String,
        mesh_handle: Handle<Mesh>,
        main_tex: Handle<Image>,
        dissolve_tex: Handle<Image>,
        distortion_tex: Handle<Image>,
        parsed_mat: ParsedLayerMaterial,
        velocity_scale: f32,
        length_scale: f32,
        shader_clock: VfxShaderClockLatch,
        slots: Vec<ParticleVisualSlot>,
    },
    Mesh {
        entity: Entity,
        material: Handle<VfxUberMaterial>,
        live_uniform: VfxLiveUniformSlot,
        parsed_mat: ParsedLayerMaterial,
        last_uniform: Option<VfxUberUniform>,
        mat_accum_sec: f32,
        shader_clock: VfxShaderClockLatch,
    },
    Ribbon {
        entity: Entity,
        mesh: Handle<Mesh>,
        material: Handle<VfxUberMaterial>,
        live_uniform: VfxLiveUniformSlot,
        parsed_mat: ParsedLayerMaterial,
        visible: bool,
        last_uniform: Option<VfxUberUniform>,
        mat_accum_sec: f32,
        mesh_accum_sec: f32,
        shader_clock: VfxShaderClockLatch,
    },
    Light {
        entity: Entity,
        distance: f32,
    },
}

pub(crate) struct VfxPlayerVisuals {
    pub root: Entity,
    layer_visuals: Vec<Option<LayerVisualKind>>,
}

pub struct SceneVfxPlayerEntry {
    pub entity_id: String,
    pub entity: Entity,
    pub vfx_path: String,
    pub accent_color: String,
    pub using_fallback_doc: bool,
    pub sim: VfxInstanceSim,
    pub preview_in_edit: bool,
    pub auto_play: bool,
    pub render_layer: usize,
    pub(crate) visuals: Option<VfxPlayerVisuals>,
}

impl SceneVfxPlayerEntry {
    pub fn new_preview(
        owner_id: String,
        slot_entity: Entity,
        vfx_path: String,
        doc: VfxDocument,
        using_fallback_doc: bool,
        seed: u32,
    ) -> Self {
        let should_arc = doc.should_preview_kick_arc();
        let mut sim = VfxInstanceSim::new(doc, seed);
        sim.origin = GlamVec3::ZERO;
        sim.enable_preview_kick_arc = should_arc;
        sim.seek(0.0);
        Self {
            entity_id: format!("preview:{owner_id}"),
            entity: slot_entity,
            vfx_path,
            accent_color: String::new(),
            using_fallback_doc,
            sim,
            preview_in_edit: true,
            auto_play: true,
            render_layer: LAYER_PREVIEW_WORLD,
            visuals: None,
        }
    }

    pub fn has_active_refraction(&self) -> bool {
        let Some(ref visuals) = self.visuals else {
            return false;
        };
        for (li, lvis_opt) in visuals.layer_visuals.iter().enumerate() {
            let Some(lvis) = lvis_opt else {
                continue;
            };
            let is_refract = match lvis {
                LayerVisualKind::BillboardBatch { parsed_mat, .. }
                | LayerVisualKind::MeshBatch { parsed_mat, .. }
                | LayerVisualKind::Particles { parsed_mat, .. }
                | LayerVisualKind::Mesh { parsed_mat, .. }
                | LayerVisualKind::Ribbon { parsed_mat, .. } => parsed_mat.refraction_enabled,
                _ => false,
            };
            if !is_refract {
                continue;
            }
            if let Some(lstate) = self.sim.layers.get(li) {
                let alive = lstate.pool.as_ref().map_or(0, |p| p.alive);
                if alive > 0 || lstate.active {
                    return true;
                }
            }
        }
        false
    }

    pub fn take_visuals_root(&mut self) -> Option<Entity> {
        self.visuals.take().map(|v| v.root)
    }

    pub fn set_visuals_visibility(
        &self,
        visual_xforms: &mut Query<(&mut Transform, &mut Visibility)>,
        commands: &mut Commands,
        visible: bool,
    ) {
        if let Some(ref vis) = self.visuals {
            set_vfx_vis_diff(
                vis.root,
                if visible {
                    Visibility::Visible
                } else {
                    Visibility::Hidden
                },
                visual_xforms,
                commands,
            );
        }
    }
}

// ==================== 3D HDR Lightning Plasma Ribbon Showcase ====================
// 1:1 port of `src/engine/vfx/LightningEffect.ts`:
// - Single pre-allocated combined Mesh per arc (main trunk + 2 braided tendrils + 4..6 fork branches)
//   mutated strictly in-place via `meshes.get_mut` (zero per-frame mesh cloning)
// - Dedicated `LightningArcMaterial` (GPU camera-facing expansion + 3-lobe Gaussian core/sheath/corona)
// - Dedicated `LightningFlareMaterial` (rotating 4-point endpoint flares + drifting diamond micro-sparks)

// Calibrated for DOJO_ACES_PRE_EXPOSURE (1.80) + BloomPrefilter threshold 2.35:
// 1.75 * 1.65 ≈ 2.85 preserves lush white-hot HDR lightning halos while keeping sky & floor un-bloomed.
const LIGHTNING_HDR_SCALE: f32 = 2.85;
const VFX_UBER_HDR_SCALE: f32 = 1.65;
const LIGHTNING_FOG_DENSITY: f32 = 0.017;

#[inline]
fn lightning_hash_signed(n: f32) -> f32 {
    let s = (n * 127.1 + 311.7).sin() * 43758.545_312_3;
    (s - s.floor()) * 2.0 - 1.0
}

/// Shared by procedural sharp bolts and batched surface discharges.
pub(crate) fn sharp_bolt_width_scale(t: f32, i: usize, strand_seed: f32) -> f32 {
    let tooth = lightning_hash_signed(strand_seed + i as f32 * 7.17);
    let end_pin = (t.min(1.0 - t) * 14.0).min(1.0);
    (1.14 - 0.40 * t + tooth * 0.24) * (0.38 + 0.62 * end_pin)
}

#[inline]
fn lightning_hash01(n: f32) -> f32 {
    let s = (n * 269.5 + 183.3).sin() * 43758.545_312_3;
    s - s.floor()
}

#[inline]
fn lightning_smooth_noise_1d(x: f32) -> f32 {
    let i = x.floor();
    let f = x - i;
    let u = f * f * (3.0 - 2.0 * f);
    lightning_hash_signed(i) * (1.0 - u) + lightning_hash_signed(i + 1.0) * u
}

#[inline]
fn lightning_fbm_1d(x: f32) -> f32 {
    lightning_smooth_noise_1d(x) * 0.62
        + lightning_smooth_noise_1d(x * 2.17 + 13.4) * 0.28
        + lightning_smooth_noise_1d(x * 4.53 + 29.1) * 0.10
}

#[inline]
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn fill_midpoint_displacement(out: &mut [f32], seed: f32, roughness: f32) {
    let count = out.len();
    if count < 2 {
        return;
    }
    out[0] = 0.0;
    out[count - 1] = 0.0;

    let mut q_left = [0usize; 256];
    let mut q_right = [0usize; 256];
    let mut q_amp = [0.0_f32; 256];
    let mut head = 0usize;
    let mut tail = 0usize;
    q_left[tail] = 0;
    q_right[tail] = count - 1;
    q_amp[tail] = 1.0;
    tail += 1;

    let mut salt = seed * 97.31;
    while head < tail {
        let l = q_left[head];
        let r = q_right[head];
        let amp = q_amp[head];
        head += 1;

        let mid = (l + r) >> 1;
        if mid <= l || mid >= r {
            continue;
        }
        salt += 1.37;
        let jitter = lightning_hash_signed(salt + mid as f32 * 0.73) * amp;
        out[mid] = 0.5 * (out[l] + out[r]) + jitter;

        let next_amp = amp * roughness;
        if mid - l > 1 && tail < 256 {
            q_left[tail] = l;
            q_right[tail] = mid;
            q_amp[tail] = next_amp;
            tail += 1;
        }
        if r - mid > 1 && tail < 256 {
            q_left[tail] = mid;
            q_right[tail] = r;
            q_amp[tail] = next_amp;
            tail += 1;
        }
    }
}

#[derive(Clone, Copy)]
struct LightningArcSpec {
    start: Vec3,
    end: Vec3,
    core_hex: u32,
    mid_hex: u32,
    outer_hex: u32,
    light_hex: u32,
    segments: usize,
    tendril_count: usize,
    branch_count: usize,
    spark_count: usize,
    jaggedness: f32,
    arch_height: f32,
    flow_speed: f32,
    crackle_rate: f32,
    seed: f32,
    point_light_intensity: f32,
    point_light_distance: f32,
}

fn hex_to_linear_rgb(hex: u32) -> Vec3 {
    let r = ((hex >> 16) & 0xff) as f32 / 255.0;
    let g = ((hex >> 8) & 0xff) as f32 / 255.0;
    let b = (hex & 0xff) as f32 / 255.0;
    let lin = Color::srgb(r, g, b).to_linear();
    Vec3::new(lin.red, lin.green, lin.blue)
}

fn dojo_showcase_arc_specs() -> Vec<LightningArcSpec> {
    // Exact 5 curated arcs from LightningEffect.ts::createDojoLightningShowcase
    vec![
        // 1) Azure Cyan — Elevated Deck Left Arch
        LightningArcSpec {
            start: Vec3::new(2.95, 2.72, 5.25),
            end: Vec3::new(0.6, 2.96, 5.25),
            core_hex: 0xecfbff,
            mid_hex: 0x45dcff,
            outer_hex: 0x1b52ff,
            light_hex: 0x45c8ff,
            segments: 48,
            tendril_count: 2,
            branch_count: 5,
            spark_count: 18,
            jaggedness: 0.115,
            arch_height: 0.22,
            flow_speed: 1.05,
            crackle_rate: 15.0,
            seed: 1.17,
            point_light_intensity: 1.2,
            point_light_distance: 6.5,
        },
        // 2) Amethyst Violet — Elevated Deck Right Arch
        LightningArcSpec {
            start: Vec3::new(-0.6, 2.96, 5.25),
            end: Vec3::new(-2.95, 2.72, 5.25),
            core_hex: 0xf9eeff,
            mid_hex: 0xc268ff,
            outer_hex: 0x5c18ff,
            light_hex: 0xb660ff,
            segments: 48,
            tendril_count: 2,
            branch_count: 6,
            spark_count: 20,
            jaggedness: 0.125,
            arch_height: 0.24,
            flow_speed: 0.96,
            crackle_rate: 14.0,
            seed: 3.41,
            point_light_intensity: 1.3,
            point_light_distance: 6.5,
        },
        // 3) Solar Gold — High Panoramic Crown Arch above Rear Deck
        LightningArcSpec {
            start: Vec3::new(2.15, 3.45, 7.15),
            end: Vec3::new(-2.15, 3.45, 7.15),
            core_hex: 0xfffbe6,
            mid_hex: 0xffc947,
            outer_hex: 0xff5e14,
            light_hex: 0xffb838,
            segments: 56,
            tendril_count: 2,
            branch_count: 6,
            spark_count: 24,
            jaggedness: 0.105,
            arch_height: 0.42,
            flow_speed: 0.88,
            crackle_rate: 13.5,
            seed: 7.83,
            point_light_intensity: 1.4,
            point_light_distance: 7.5,
        },
        // 4) Jade Emerald — Foreground Left Rising Diagonal Conduit
        LightningArcSpec {
            start: Vec3::new(2.15, 0.52, 2.35),
            end: Vec3::new(2.55, 2.28, 3.95),
            core_hex: 0xeafff7,
            mid_hex: 0x2ef2b4,
            outer_hex: 0x0ab5a6,
            light_hex: 0x2be6aa,
            segments: 48,
            tendril_count: 2,
            branch_count: 4,
            spark_count: 16,
            jaggedness: 0.11,
            arch_height: 0.18,
            flow_speed: 1.15,
            crackle_rate: 16.0,
            seed: 11.29,
            point_light_intensity: 1.05,
            point_light_distance: 5.5,
        },
        // 5) Crimson Sakura — Foreground Right Vertical Tesla Column
        LightningArcSpec {
            start: Vec3::new(-3.55, 2.82, 3.65),
            end: Vec3::new(-3.55, 0.48, 3.65),
            core_hex: 0xfff0f5,
            mid_hex: 0xff3b78,
            outer_hex: 0xc4145e,
            light_hex: 0xff4076,
            segments: 48,
            tendril_count: 2,
            branch_count: 5,
            spark_count: 18,
            jaggedness: 0.12,
            arch_height: 0.0,
            flow_speed: 1.22,
            crackle_rate: 16.5,
            seed: 15.63,
            point_light_intensity: 1.2,
            point_light_distance: 6.0,
        },
    ]
}

#[derive(Clone, Copy)]
struct StrandRange {
    point_count: usize,
    vertex_offset: usize,
}

#[derive(Clone, Copy)]
struct LightningSparkParticle {
    t: f32,
    age: f32,
    lifetime: f32,
    offset: Vec3,
    vel: Vec3,
    size: f32,
    seed: f32,
}

struct LightningArcVisual {
    ribbon_ent: Entity,
    spec: LightningArcSpec,
    ribbon_mesh: Handle<Mesh>,
    ribbon_mat: Handle<LightningArcMaterial>,
    ribbon_live_uniform: LightningLiveUniformSlot,
    ribbon_uniform: LightningArcUniform,
    sharp: bool,
    flare: Option<(Handle<Mesh>, Handle<LightningFlareMaterial>)>,
    point_light: Option<Entity>,

    // Pre-allocated strand layout & scratch buffers (zero per-frame heap allocation)
    tendril_segments: usize,
    branch_segments: usize,
    main_range: StrandRange,
    tendril_ranges: Vec<StrandRange>,
    branch_ranges: Vec<StrandRange>,
    main_pts: Vec<Vec3>,
    scratch_pts: Vec<Vec3>,
    kink_u_a: Vec<f32>,
    kink_v_a: Vec<f32>,
    kink_u_b: Vec<f32>,
    kink_v_b: Vec<f32>,
    branch_kink_u: Vec<f32>,
    branch_kink_v: Vec<f32>,
    ribbon_pos: Vec<[f32; 3]>,
    ribbon_tan: Vec<[f32; 3]>,
    ribbon_uv: Vec<[f32; 2]>,
    ribbon_meta: Vec<[f32; 4]>,
    flare_pos: Vec<[f32; 3]>,
    flare_meta: Vec<[f32; 4]>,
    cached_step_index: i32,
    geo_accum_sec: f32,
    last_boost: f32,
    sparks: Vec<LightningSparkParticle>,
}

#[inline]
fn write_lightning_arc_uniform(
    handle: &Handle<LightningArcMaterial>,
    slot: &LightningLiveUniformSlot,
    uniform: LightningArcUniform,
    arc_mats: &mut Assets<LightningArcMaterial>,
    pending: &mut Option<&mut LightningPendingUniformWrites>,
) {
    if let Some(queue) = pending.as_deref_mut() {
        queue.push(slot, uniform);
    } else if let Some(mut mat) = arc_mats.get_mut(handle) {
        mat.uniform = uniform;
    }
}

impl LightningArcVisual {
    fn sample_main_point(&self, t: f32) -> Vec3 {
        let segs = self.spec.segments;
        let f_idx = t.clamp(0.0, 1.0) * segs as f32;
        let i0 = (f_idx.floor() as usize).min(segs - 1);
        let frac = f_idx - i0 as f32;
        self.main_pts[i0].lerp(self.main_pts[i0 + 1], frac)
    }

    #[allow(clippy::too_many_arguments)]
    fn write_strand_into_arrays(
        range: StrandRange,
        pts: &[Vec3],
        half_width: f32,
        intensity_weight: f32,
        core_sharpness: f32,
        strand_seed: f32,
        taper_to_tip: bool,
        positions: &mut [[f32; 3]],
        tangents: &mut [[f32; 3]],
        side_widths: &mut [[f32; 2]],
        metas: &mut [[f32; 4]],
    ) {
        let count = range.point_count;
        let inv_max = 1.0 / (count.saturating_sub(1).max(1) as f32);

        for i in 0..count {
            let t = i as f32 * inv_max;
            let p = pts[i];
            let p_prev = pts[i.saturating_sub(1)];
            let p_next = pts[(i + 1).min(count - 1)];
            let mut tan = p_next - p_prev;
            if tan.length_squared() > 1e-8 {
                tan = tan.normalize();
            } else {
                tan = Vec3::Y;
            }

            let (width_scale, point_intensity) = if taper_to_tip {
                (
                    (1.0 - t).powf(0.85) * 0.92 + 0.08,
                    intensity_weight * (1.0 - t).powf(0.65),
                )
            } else {
                (
                    0.86 + 0.18 * (std::f32::consts::PI * t).sin(),
                    intensity_weight,
                )
            };

            // A stepped, uneven channel reads as a fracture rather than a neon tube.
            let width_scale = if core_sharpness == -1.0 {
                sharp_bolt_width_scale(t, i, strand_seed)
            } else {
                width_scale
            };
            let w = half_width * width_scale;
            let v0 = range.vertex_offset + i * 2;
            let v1 = v0 + 1;

            let p_arr = p.to_array();
            let t_arr = tan.to_array();
            let meta = [t, point_intensity, core_sharpness, strand_seed];

            positions[v0] = p_arr;
            positions[v1] = p_arr;
            tangents[v0] = t_arr;
            tangents[v1] = t_arr;
            side_widths[v0] = [-1.0, w];
            side_widths[v1] = [1.0, w];
            metas[v0] = meta;
            metas[v1] = meta;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn update_in_place(
        &mut self,
        origin: Vec3,
        sim_dt: f32,
        raw_dt: f32,
        elapsed_time: f32,
        boost: f32,
        meshes: &mut Assets<Mesh>,
        arc_mats: &mut Assets<LightningArcMaterial>,
        mut pending_lightning: Option<&mut LightningPendingUniformWrites>,
        flare_mats: &mut Assets<LightningFlareMaterial>,
        point_lights: &mut Query<&mut PointLight>,
        visual_xforms: &mut Query<(&mut Transform, &mut Visibility)>,
    ) {
        // Lightning shaders read Bevy's virtual `globals.time`, so materials only need
        // re-uploading when `boost` actually changes (0 BindGroup rebuilds/frame via in-place write).
        if (boost - self.last_boost).abs() > 1e-4 {
            self.last_boost = boost;
            self.ribbon_uniform.core_color.w = boost;
            write_lightning_arc_uniform(
                &self.ribbon_mat,
                &self.ribbon_live_uniform,
                self.ribbon_uniform,
                arc_mats,
                &mut pending_lightning,
            );
            if let Some(mut fmat) = self
                .flare
                .as_ref()
                .and_then(|(_, mat)| flare_mats.get_mut(mat))
            {
                fmat.uniform.core_color.w = boost;
            }
        }

        // Advance sparks using scaled simulation delta; freeze completely when paused.
        if sim_dt > 0.0 {
            let spark_dt = sim_dt.min(0.05);
            for (i, sp) in self.sparks.iter_mut().enumerate() {
                sp.age += spark_dt * self.spec.flow_speed;
                if sp.age >= sp.lifetime {
                    sp.age %= sp.lifetime;
                    let reseed = self.spec.seed * 13.7 + elapsed_time * 19.3 + i as f32 * 7.11;
                    sp.t = 0.06 + lightning_hash01(reseed) * 0.88;
                    sp.offset = Vec3::new(
                        lightning_hash_signed(reseed + 1.3) * 0.06,
                        lightning_hash_signed(reseed + 2.7) * 0.06,
                        lightning_hash_signed(reseed + 4.1) * 0.06,
                    );
                    sp.vel = Vec3::new(
                        lightning_hash_signed(reseed + 5.9) * 0.45,
                        0.16 + lightning_hash01(reseed + 7.3) * 0.58,
                        lightning_hash_signed(reseed + 8.7) * 0.45,
                    );
                } else {
                    let drag = (-2.2 * spark_dt).exp();
                    sp.vel.x *= drag;
                    sp.vel.z *= drag;
                    sp.offset += sp.vel * spark_dt;
                }
            }
        }

        // Harmonic dynamic midpoint PointLight shimmer (zero GPU resource rebuild)
        if let Some(pl_ent) = self.point_light {
            if let Ok(mut pl) = point_lights.get_mut(pl_ent) {
                let lumens_per_unit = 4.0 * std::f32::consts::PI / Exposure::BLENDER.exposure();
                let flicker = 0.84
                    + 0.11 * (elapsed_time * 13.0 + self.spec.seed * 5.0).sin()
                    + 0.05 * (elapsed_time * 29.0 + self.spec.seed * 11.0).sin();
                pl.intensity =
                    self.spec.point_light_intensity * boost * lumens_per_unit * 2.2 * flicker;
            }
        }

        let step_time = elapsed_time * self.spec.crackle_rate + self.spec.seed * 7.13;
        let step_index = step_time.floor() as i32;
        if self.sharp && step_index == self.cached_step_index {
            return;
        }
        let origin = if self.sharp { Vec3::ZERO } else { origin };
        if !self.sharp && self.cached_step_index != -999_999 && sim_dt <= 0.0 {
            return;
        }
        // Stagger dynamic GPU Mesh uploads to 60Hz wall-clock per arc (smooth even in slow-motion).
        self.geo_accum_sec += raw_dt;
        if !self.sharp
            && self.cached_step_index != -999_999
            && self.geo_accum_sec < LIGHTNING_GEO_UPDATE_INTERVAL
        {
            return;
        }
        self.geo_accum_sec %= LIGHTNING_GEO_UPDATE_INTERVAL;

        let start = origin + self.spec.start;
        let end = origin + self.spec.end;
        let delta = end - start;
        let length = delta.length();
        if length < 1e-4 {
            return;
        }

        // Stable orthonormal frame (forward, right, up)
        let forward = delta / length;
        let right = if forward.y.abs() > 0.94 {
            Vec3::X.cross(forward).normalize()
        } else {
            Vec3::Y.cross(forward).normalize()
        };
        let up = forward.cross(right).normalize();

        let arch_dir = {
            let projected = Vec3::Y - forward * forward.y;
            if projected.length_squared() > 1e-5 {
                projected.normalize()
            } else {
                up
            }
        };

        let base_half_width = if self.sharp {
            (length * 0.019).min(0.14)
        } else {
            (length * 0.025).clamp(0.052, 0.115)
        };
        let disp_scale = length * self.spec.jaggedness;

        // Hold-and-snap dielectric cadence (76% crisp crystalline hold, 24% rapid snap)
        let step_frac = step_time - step_index as f32;
        let snap_t = smoothstep(0.76, 1.0, step_frac);

        if self.sharp {
            self.cached_step_index = step_index;
            // Hold the large fracture for three strikes; change fine teeth each strike.
            let seed = self.spec.seed + (step_index / 3) as f32 * 1.91;
            fill_midpoint_displacement(&mut self.kink_u_a, seed, 0.63);
            fill_midpoint_displacement(&mut self.kink_v_a, seed + 41.7, 0.63);
        } else if step_index != self.cached_step_index {
            self.cached_step_index = step_index;
            let s_cur = self.spec.seed + step_index as f32 * 1.91;
            let s_nxt = self.spec.seed + (step_index + 1) as f32 * 1.91;
            fill_midpoint_displacement(&mut self.kink_u_a, s_cur, 0.54);
            fill_midpoint_displacement(&mut self.kink_v_a, s_cur + 41.7, 0.54);
            fill_midpoint_displacement(&mut self.kink_u_b, s_nxt, 0.54);
            fill_midpoint_displacement(&mut self.kink_v_b, s_nxt + 41.7, 0.54);
        }

        // 1) Primary Main Trunk (48 segments, 56 for Solar Gold crown)
        let main_count = self.spec.segments + 1;
        let flow_phase = elapsed_time * 1.85 * self.spec.flow_speed;
        for i in 0..main_count {
            if i == 0 || i == self.spec.segments {
                self.main_pts[i] = if i == 0 { start } else { end };
                continue;
            }
            let t = i as f32 / self.spec.segments as f32;
            if self.sharp {
                let salt = step_index as f32 * 3.17 + i as f32 * 11.3;
                let tooth = if i % 4 == 0 { 0.0 } else { 0.105 };
                let u = self.kink_u_a[i] + lightning_hash_signed(salt) * tooth;
                let v = self.kink_v_a[i] + lightning_hash_signed(salt + 7.2) * tooth;
                // Constrain depth teeth so an oblique view still reads forward.
                let stagger = lightning_hash_signed(salt + 1.3) * 0.32 / self.spec.segments as f32;
                self.main_pts[i] =
                    start + delta * (t + stagger) + (right * (u * 0.52) + up * v) * disp_scale;
                continue;
            }
            let sin_pi_t = (std::f32::consts::PI * t).sin();
            let env = sin_pi_t.powf(0.76);

            let drift_u = lightning_fbm_1d(t * 2.4 - flow_phase + self.spec.seed * 3.1) * 0.58;
            let drift_v =
                lightning_fbm_1d(t * 2.4 - flow_phase + self.spec.seed * 3.1 + 17.9) * 0.58;

            let kink_u = self.kink_u_a[i] + (self.kink_u_b[i] - self.kink_u_a[i]) * snap_t;
            let kink_v = self.kink_v_a[i] + (self.kink_v_b[i] - self.kink_v_a[i]) * snap_t;

            let u_disp = (drift_u + kink_u * 0.58) * disp_scale * env;
            let v_disp = (drift_v + kink_v * 0.58) * disp_scale * env;
            let arch = sin_pi_t * self.spec.arch_height;

            self.main_pts[i] = start + delta * t + arch_dir * arch + right * u_disp + up * v_disp;
        }

        Self::write_strand_into_arrays(
            self.main_range,
            &self.main_pts[..main_count],
            base_half_width,
            if self.sharp {
                [1.35, 0.76, 0.96][step_index as usize % 3]
            } else {
                1.0
            },
            if self.sharp { -1.0 } else { 1.0 },
            self.spec.seed,
            false,
            &mut self.ribbon_pos,
            &mut self.ribbon_tan,
            &mut self.ribbon_uv,
            &mut self.ribbon_meta,
        );

        // 2) Sharp has a single offset filament instead of the showcase's helical tendrils.
        let tendril_pts_count = self.tendril_segments + 1;
        for ti in 0..self.spec.tendril_count {
            let t_seed = self.spec.seed + (ti + 1) as f32 * 19.37;
            if self.sharp {
                // Split at a trunk vertex and rejoin downstream. The split shifts
                // only with the large fracture, not with every fine tooth.
                let seed = t_seed + (step_index / 3) as f32 * 2.73;
                let side = lightning_hash_signed(seed).signum();
                fill_midpoint_displacement(&mut self.kink_v_b[..tendril_pts_count], seed, 0.66);
                let from = 2 + (lightning_hash01(seed + 1.8) * 10.0) as usize;
                let to = from + 11 + (lightning_hash01(seed + 4.2) * 8.0) as usize;
                self.scratch_pts[0] = self.main_pts[from];
                self.scratch_pts[self.tendril_segments] = self.main_pts[to];
                for i in 1..self.tendril_segments {
                    let salt = step_index as f32 * 5.31 + i as f32 * 9.77;
                    let f = (i as f32 + 0.3 * lightning_hash_signed(salt))
                        / self.tendril_segments as f32;
                    let t = (from as f32 + f * (to - from) as f32) / self.spec.segments as f32;
                    let taper = (f.min(1.0 - f) * 4.5).min(1.0);
                    let gap =
                        (0.56 + self.kink_v_b[i] * 0.28 + lightning_hash_signed(salt + 2.7) * 0.16)
                            .clamp(0.29, 1.08);
                    let depth = 0.12 + lightning_hash_signed(salt + 4.9) * 0.08;
                    let chord = self.main_pts[from].lerp(self.main_pts[to], f);
                    let spine = chord.lerp(self.sample_main_point(t), 0.48);
                    self.scratch_pts[i] =
                        spine + (up * (side * gap) + right * depth) * (disp_scale * taper);
                }
                Self::write_strand_into_arrays(
                    self.tendril_ranges[ti],
                    &self.scratch_pts[..tendril_pts_count],
                    base_half_width * 0.48,
                    [0.82, 0.44, 0.62][step_index as usize % 3],
                    -1.2,
                    t_seed,
                    false,
                    &mut self.ribbon_pos,
                    &mut self.ribbon_tan,
                    &mut self.ribbon_uv,
                    &mut self.ribbon_meta,
                );
                continue;
            }
            let dir_sign = if ti % 2 == 0 { 1.0_f32 } else { -1.0_f32 };
            let orbit_turns = 1.65 + ti as f32 * 0.65;
            let orbit_radius = disp_scale * (0.42 + ti as f32 * 0.14);

            for i in 0..tendril_pts_count {
                let t = i as f32 / self.tendril_segments as f32;
                let env = (std::f32::consts::PI * t).sin().powf(0.92);
                let base_p = self.sample_main_point(t);

                let angle = t * std::f32::consts::TAU * orbit_turns * dir_sign
                    - elapsed_time * (2.6 + ti as f32 * 0.7) * self.spec.flow_speed
                    + t_seed;
                let wobble = 0.7
                    + 0.55
                        * lightning_fbm_1d(
                            t * 4.5 - elapsed_time * 2.8 * self.spec.flow_speed + t_seed,
                        );
                let r = orbit_radius * env * wobble;

                let crackle_u =
                    lightning_smooth_noise_1d(t * 14.0 + step_index as f32 * 3.7 + t_seed)
                        * disp_scale
                        * 0.2
                        * env;
                let crackle_v =
                    lightning_smooth_noise_1d(t * 14.0 + step_index as f32 * 3.7 + t_seed + 23.1)
                        * disp_scale
                        * 0.2
                        * env;

                self.scratch_pts[i] = base_p
                    + right * (angle.cos() * r + crackle_u)
                    + up * (angle.sin() * r + crackle_v);
            }

            Self::write_strand_into_arrays(
                self.tendril_ranges[ti],
                &self.scratch_pts[..tendril_pts_count],
                base_half_width * (0.48 - ti as f32 * 0.06),
                0.42 - ti as f32 * 0.07,
                1.28,
                t_seed,
                false,
                &mut self.ribbon_pos,
                &mut self.ribbon_tan,
                &mut self.ribbon_uv,
                &mut self.ribbon_meta,
            );
        }

        // 3) Fading Acute-Angle Fork Branches (4..6 strands, 12 segments each)
        let branch_pts_count = self.branch_segments + 1;
        let branch_time = if self.sharp {
            step_index as f32 * 0.65
        } else {
            elapsed_time * (self.spec.crackle_rate * 0.65) + self.spec.seed * 3.7
        };
        let branch_step = branch_time.floor();
        let branch_frac = branch_time - branch_step;

        for bi in 0..self.spec.branch_count {
            let b_seed = self.spec.seed * 11.3 + branch_step * 7.19 + bi as f32 * 31.7;
            let slot = (bi as f32 + 0.5) / self.spec.branch_count as f32;
            let attach_t =
                (0.14 + slot * 0.72 + lightning_hash_signed(b_seed + 1.1) * 0.08).clamp(0.1, 0.9);
            let attach_t = if self.sharp {
                (attach_t * self.spec.segments as f32).round() / self.spec.segments as f32
            } else {
                attach_t
            };
            let attach_p = self.sample_main_point(attach_t);

            let idx_a = ((attach_t * self.spec.segments as f32).floor() as usize).saturating_sub(1);
            let idx_b = (idx_a + 2).min(self.spec.segments);
            let local_tan = (self.main_pts[idx_b] - self.main_pts[idx_a]).normalize_or_zero();

            let azimuth = if self.sharp {
                // Alternate successive forks to keep them clear of the core.
                let side = if (bi + branch_step as usize) % 2 == 0 {
                    1.0
                } else {
                    -1.0
                };
                side * FRAC_PI_2 + lightning_hash_signed(b_seed + 2.7) * 0.55
            } else {
                lightning_hash01(b_seed + 2.7) * std::f32::consts::TAU
            };
            let fork_spread = 0.48 + lightning_hash01(b_seed + 4.3) * 0.45;
            let branch_axis = if self.sharp {
                forward * 0.72 + local_tan * 0.28
            } else {
                local_tan
            };
            let branch_dir = (branch_axis
                + right * (azimuth.cos() * fork_spread)
                + up * (azimuth.sin() * fork_spread))
                .normalize_or_zero();

            let branch_right = if branch_dir.y.abs() > 0.92 {
                Vec3::X.cross(branch_dir).normalize_or_zero()
            } else {
                Vec3::Y.cross(branch_dir).normalize_or_zero()
            };
            let branch_up = branch_dir.cross(branch_right).normalize_or_zero();

            let branch_len = length * (0.14 + lightning_hash01(b_seed + 6.1) * 0.18);
            fill_midpoint_displacement(&mut self.branch_kink_u, b_seed + 9.4, 0.58);
            fill_midpoint_displacement(&mut self.branch_kink_v, b_seed + 21.8, 0.58);

            for i in 0..branch_pts_count {
                let bt = i as f32 / self.branch_segments as f32;
                let b_env = (std::f32::consts::PI * bt * 0.85).sin();
                let kink_scale = branch_len * b_env * if self.sharp { 0.17 } else { 0.24 };
                self.scratch_pts[i] = attach_p
                    + branch_dir * (bt * branch_len)
                    + branch_right * (self.branch_kink_u[i] * kink_scale)
                    + branch_up * (self.branch_kink_v[i] * kink_scale);
            }

            let branch_fade =
                smoothstep(0.0, 0.14, branch_frac) * (1.0 - smoothstep(0.72, 1.0, branch_frac));
            let branch_intensity = (0.32 + lightning_hash01(b_seed + 8.3) * 0.24) * branch_fade;

            Self::write_strand_into_arrays(
                self.branch_ranges[bi],
                &self.scratch_pts[..branch_pts_count],
                base_half_width * if self.sharp { 0.55 } else { 0.42 },
                if self.sharp {
                    0.46 + lightning_hash01(b_seed) * 0.25
                } else {
                    branch_intensity
                },
                if self.sharp { -1.42 } else { 1.42 },
                b_seed,
                true,
                &mut self.ribbon_pos,
                &mut self.ribbon_tan,
                &mut self.ribbon_uv,
                &mut self.ribbon_meta,
            );
        }

        if let Some(mut mesh) = meshes.get_mut(&self.ribbon_mesh) {
            if let Some(VertexAttributeValues::Float32x3(dst)) =
                mesh.attribute_mut(Mesh::ATTRIBUTE_POSITION)
            {
                dst.copy_from_slice(&self.ribbon_pos);
            }
            if let Some(VertexAttributeValues::Float32x3(dst)) =
                mesh.attribute_mut(Mesh::ATTRIBUTE_NORMAL)
            {
                dst.copy_from_slice(&self.ribbon_tan);
            }
            if let Some(VertexAttributeValues::Float32x2(dst)) =
                mesh.attribute_mut(Mesh::ATTRIBUTE_UV_0)
            {
                dst.copy_from_slice(&self.ribbon_uv);
            }
            if let Some(VertexAttributeValues::Float32x4(dst)) =
                mesh.attribute_mut(Mesh::ATTRIBUTE_COLOR)
            {
                dst.copy_from_slice(&self.ribbon_meta);
            }
        }

        let Some((flare_mesh, _)) = &self.flare else {
            return;
        };
        // 4) Update Endpoint 4-Point Plasma Flares + Drifting Diamond Micro-Sparks in-place
        let flare_scale = (length * 0.058).clamp(0.11, 0.20);
        let write_quad = |quad_idx: usize,
                          center: Vec3,
                          meta: [f32; 4],
                          pos_out: &mut [[f32; 3]],
                          meta_out: &mut [[f32; 4]]| {
            let base = quad_idx * 4;
            let c = center.to_array();
            for k in 0..4 {
                pos_out[base + k] = c;
                meta_out[base + k] = meta;
            }
        };

        write_quad(
            0,
            start,
            [flare_scale, 1.0, self.spec.seed + 0.13, 0.0],
            &mut self.flare_pos,
            &mut self.flare_meta,
        );
        write_quad(
            1,
            end,
            [flare_scale, 1.0, self.spec.seed + 0.71, 0.0],
            &mut self.flare_pos,
            &mut self.flare_meta,
        );

        for i in 0..self.sparks.len() {
            let (sp_t, sp_offset, sp_age, sp_lifetime, sp_size, sp_seed) = {
                let sp = &self.sparks[i];
                (sp.t, sp.offset, sp.age, sp.lifetime, sp.size, sp.seed)
            };
            let center = self.sample_main_point(sp_t) + sp_offset;
            let u = (sp_age / sp_lifetime.max(1e-4)).clamp(0.0, 1.0);
            let life_env = smoothstep(0.0, 0.12, u) * (1.0 - u).powf(1.85);
            write_quad(
                2 + i,
                center,
                [sp_size, life_env, sp_seed, 1.0],
                &mut self.flare_pos,
                &mut self.flare_meta,
            );
        }

        if let Some(mut fmesh) = meshes.get_mut(flare_mesh) {
            if let Some(VertexAttributeValues::Float32x3(dst)) =
                fmesh.attribute_mut(Mesh::ATTRIBUTE_POSITION)
            {
                dst.copy_from_slice(&self.flare_pos);
            }
            if let Some(VertexAttributeValues::Float32x4(dst)) =
                fmesh.attribute_mut(Mesh::ATTRIBUTE_COLOR)
            {
                dst.copy_from_slice(&self.flare_meta);
            }
        }

        // Update midpoint PointLight position via direct ECS Query
        if let Some(pl_ent) = self.point_light {
            let mid_pos = self.sample_main_point(0.5);
            if let Ok((mut tr, _)) = visual_xforms.get_mut(pl_ent) {
                tr.translation = mid_pos;
            }
        }
    }
}

struct LightningVisualGroup {
    root: Entity,
    arcs: Vec<LightningArcVisual>,
}

pub struct SceneLightningEntry {
    pub entity_id: String,
    pub entity: Entity,
    pub intensity: f32,
    pub preset: String,
    sharp_speed: f32,
    start: Vec3,
    end: Vec3,
    pub phase: f32,
    pub seed: u32,
    pub render_layer: usize,
    visuals: Option<LightningVisualGroup>,
}

fn empty_dynamic_mesh() -> Mesh {
    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, vec![[0.0_f32; 3]; 3]);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, vec![[0.0, 1.0, 0.0]; 3]);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, vec![[0.0, 0.0]; 3]);
    mesh.insert_indices(Indices::U32(vec![0, 1, 2]));
    mesh
}

fn allocate_lightning_ribbon_mesh(
    spec: &LightningArcSpec,
) -> (
    Mesh,
    usize,
    usize,
    StrandRange,
    Vec<StrandRange>,
    Vec<StrandRange>,
) {
    let tendril_segments = ((spec.segments as f32 * 0.68).round() as usize).max(16);
    let branch_segments = 12usize;

    let mut total_vertices = 0usize;
    let mut total_indices = 0usize;
    let mut alloc_strand = |point_count: usize| -> StrandRange {
        let range = StrandRange {
            point_count,
            vertex_offset: total_vertices,
        };
        total_vertices += point_count * 2;
        total_indices += (point_count - 1) * 6;
        range
    };

    let main_range = alloc_strand(spec.segments + 1);
    let mut tendril_ranges = Vec::with_capacity(spec.tendril_count);
    for _ in 0..spec.tendril_count {
        tendril_ranges.push(alloc_strand(tendril_segments + 1));
    }
    let mut branch_ranges = Vec::with_capacity(spec.branch_count);
    for _ in 0..spec.branch_count {
        branch_ranges.push(alloc_strand(branch_segments + 1));
    }

    let positions = vec![[0.0_f32; 3]; total_vertices];
    let tangents = vec![[0.0_f32, 1.0, 0.0]; total_vertices];
    let mut side_widths = vec![[0.0_f32, 0.05]; total_vertices];
    let metas = vec![[0.0_f32, 0.0, 1.0, spec.seed]; total_vertices];
    let mut indices = Vec::with_capacity(total_indices);

    let mut init_topology = |range: StrandRange| {
        for i in 0..range.point_count {
            let v0 = range.vertex_offset + i * 2;
            side_widths[v0][0] = -1.0;
            side_widths[v0 + 1][0] = 1.0;
            if i + 1 < range.point_count {
                let a = v0 as u32;
                indices.extend_from_slice(&[a, a + 1, a + 2, a + 1, a + 3, a + 2]);
            }
        }
    };

    init_topology(main_range);
    for &r in &tendril_ranges {
        init_topology(r);
    }
    for &r in &branch_ranges {
        init_topology(r);
    }

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_NORMAL, tangents);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, side_widths);
    mesh.insert_attribute(Mesh::ATTRIBUTE_COLOR, metas);
    mesh.insert_indices(Indices::U32(indices));

    (
        mesh,
        tendril_segments,
        branch_segments,
        main_range,
        tendril_ranges,
        branch_ranges,
    )
}

fn allocate_lightning_flare_mesh(total_quads: usize) -> Mesh {
    let vert_count = total_quads * 4;
    let positions = vec![[0.0_f32; 3]; vert_count];
    let mut quads = Vec::with_capacity(vert_count);
    let metas = vec![[0.0_f32, 0.0, 0.0, 0.0]; vert_count];
    let mut indices = Vec::with_capacity(total_quads * 6);

    for q in 0..total_quads {
        quads.push([-1.0_f32, -1.0]);
        quads.push([1.0_f32, -1.0]);
        quads.push([1.0_f32, 1.0]);
        quads.push([-1.0_f32, 1.0]);
        let b = (q * 4) as u32;
        indices.extend_from_slice(&[b, b + 1, b + 2, b, b + 2, b + 3]);
    }

    let mut mesh = Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, positions);
    mesh.insert_attribute(Mesh::ATTRIBUTE_UV_0, quads);
    mesh.insert_attribute(Mesh::ATTRIBUTE_COLOR, metas);
    mesh.insert_indices(Indices::U32(indices));
    mesh
}

pub struct ScriptedPieVfxEntry {
    pub vfx_id: u32,
    pub parent_entity_id: Option<String>,
    pub bone_name: Option<String>,
    pub offset: GlamVec3,
    pub base_rotation: glam::Quat,
    pub auto_destroy: bool,
    pub player: SceneVfxPlayerEntry,
}

/// Runtime VFX orchestration state: manages `AnimNotifyVfxBridge`, 3D `vfxPlayer` pools,
/// and 3D `lightningVfx` plasma bolts across Edit and PIE worlds.
#[derive(Resource, Default)]
pub struct VfxRenderSystemState {
    pub bridge: AnimNotifyVfxBridge,
    pub edit_players: Vec<SceneVfxPlayerEntry>,
    pub edit_lightnings: Vec<SceneLightningEntry>,
    pub pie_players: Vec<SceneVfxPlayerEntry>,
    pub pie_lightnings: Vec<SceneLightningEntry>,
    pub pie_script_vfx: Vec<ScriptedPieVfxEntry>,
    pending_despawn_roots: Vec<Entity>,
}

impl VfxRenderSystemState {
    pub fn register_vfx_doc(&mut self, path: String, doc: VfxDocument) {
        let key = norm_vfx_path(&path);
        self.bridge.doc_cache.insert(key.clone(), doc.clone());

        // Hot-upgrade any already-spawned vfxPlayer whose path matches this doc
        for list in [&mut self.edit_players, &mut self.pie_players] {
            for entry in list.iter_mut() {
                if norm_vfx_path(&entry.vfx_path) == key {
                    let mut next_doc = doc.clone();
                    next_doc.looping = entry.sim.doc.looping;
                    next_doc.playback_speed = entry.sim.doc.playback_speed;
                    let mut sim = VfxInstanceSim::new(next_doc, entry.sim.seed);
                    sim.origin = entry.sim.origin;
                    sim.rotation = entry.sim.rotation;
                    sim.scale = entry.sim.scale;
                    sim.intensity = entry.sim.intensity;
                    if !entry.accent_color.trim().is_empty() {
                        sim.set_param_override("accentColor", json!(entry.accent_color.trim()));
                    }
                    entry.sim = sim;
                    entry.using_fallback_doc = false;
                    if let Some(vis) = entry.visuals.take() {
                        self.pending_despawn_roots.push(vis.root);
                    }
                }
            }
        }
    }

    pub fn clear_edit_vfx(&mut self) {
        for p in self.edit_players.drain(..) {
            if let Some(vis) = p.visuals {
                self.pending_despawn_roots.push(vis.root);
            }
        }
        for l in self.edit_lightnings.drain(..) {
            if let Some(vis) = l.visuals {
                self.pending_despawn_roots.push(vis.root);
            }
        }
    }

    pub fn clear_pie_vfx(&mut self) {
        for p in self.pie_players.drain(..) {
            if let Some(vis) = p.visuals {
                self.pending_despawn_roots.push(vis.root);
            }
        }
        for l in self.pie_lightnings.drain(..) {
            if let Some(vis) = l.visuals {
                self.pending_despawn_roots.push(vis.root);
            }
        }
        for s in self.pie_script_vfx.drain(..) {
            if let Some(vis) = s.player.visuals {
                self.pending_despawn_roots.push(vis.root);
            }
        }
        self.bridge.active_instances.clear();
    }

    #[allow(clippy::too_many_arguments)]
    pub fn spawn_pie_script_vfx(
        &mut self,
        vfx_id: u32,
        asset_path: &str,
        position: [f32; 3],
        rotation_deg: [f32; 3],
        scale: f32,
        intensity: f32,
        looping: Option<bool>,
        playback_speed: f32,
        seed: u32,
        auto_destroy: bool,
        parent_entity_id: Option<String>,
        bone_name: Option<String>,
        offset: [f32; 3],
        params: Option<Value>,
    ) {
        let norm_path = norm_vfx_path(asset_path);
        let (mut doc, using_fallback) = match self.bridge.get_vfx_doc(&norm_path) {
            Some(d) => (d.clone(), false),
            None => (fallback_procedural_vfx_doc(&norm_path), true),
        };
        if let Some(lp) = looping {
            doc.looping = lp;
        }
        doc.playback_speed = playback_speed.max(0.0);

        let mut sim = VfxInstanceSim::new(doc, seed);
        sim.origin = GlamVec3::new(position[0], position[1], position[2]);
        let rot = Quat::from_euler(
            EulerRot::XYZ,
            rotation_deg[0].to_radians(),
            rotation_deg[1].to_radians(),
            rotation_deg[2].to_radians(),
        );
        let base_rotation = glam::Quat::from_xyzw(rot.x, rot.y, rot.z, rot.w);
        sim.rotation = base_rotation;
        sim.scale = scale.max(0.05);
        sim.intensity = intensity.max(0.0);
        if let Some(Value::Object(map)) = params {
            for (k, v) in map {
                sim.set_param_override(&k, v);
            }
        }

        // Replace existing entry with same vfx_id if any
        self.stop_pie_script_vfx(vfx_id, false);

        self.pie_script_vfx.push(ScriptedPieVfxEntry {
            vfx_id,
            parent_entity_id,
            bone_name,
            offset: GlamVec3::new(offset[0], offset[1], offset[2]),
            base_rotation,
            auto_destroy,
            player: SceneVfxPlayerEntry {
                entity_id: format!("script_vfx:{vfx_id}"),
                entity: Entity::PLACEHOLDER,
                vfx_path: norm_path,
                accent_color: String::new(),
                using_fallback_doc: using_fallback,
                sim,
                preview_in_edit: false,
                auto_play: true,
                render_layer: LAYER_PIE_WORLD,
                visuals: None,
            },
        });
    }

    pub fn update_pie_script_vfx(
        &mut self,
        vfx_id: u32,
        position: Option<[f32; 3]>,
        rotation_deg: Option<[f32; 3]>,
        scale: Option<f32>,
        intensity: Option<f32>,
        params: Option<serde_json::Map<String, Value>>,
    ) {
        if let Some(entry) = self.pie_script_vfx.iter_mut().find(|e| e.vfx_id == vfx_id) {
            if let Some(p) = position {
                entry.player.sim.origin = GlamVec3::new(p[0], p[1], p[2]);
            }
            if let Some(r) = rotation_deg {
                let rot = Quat::from_euler(
                    EulerRot::XYZ,
                    r[0].to_radians(),
                    r[1].to_radians(),
                    r[2].to_radians(),
                );
                entry.base_rotation = glam::Quat::from_xyzw(rot.x, rot.y, rot.z, rot.w);
                if entry.parent_entity_id.is_none() {
                    entry.player.sim.rotation = entry.base_rotation;
                }
            }
            if let Some(s) = scale {
                entry.player.sim.scale = s.max(0.05);
            }
            if let Some(params) = params {
                for (key, value) in params {
                    let sim = &mut entry.player.sim;
                    if sim.doc.params.contains_key(&key) && sim.params.get(&key) != Some(&value) {
                        sim.set_param_override(&key, value);
                    }
                }
            }
            if let Some(i) = intensity {
                entry.player.sim.intensity = i.max(0.0);
            }
        }
    }

    pub fn stop_pie_script_vfx(&mut self, vfx_id: u32, graceful: bool) {
        if let Some(idx) = self.pie_script_vfx.iter().position(|e| e.vfx_id == vfx_id) {
            if graceful {
                let entry = &mut self.pie_script_vfx[idx];
                entry.player.sim.doc.looping = false;
                entry.player.sim.emission_stopped = true;
                entry.auto_destroy = true;
            } else {
                let removed = self.pie_script_vfx.swap_remove(idx);
                if let Some(vis) = removed.player.visuals {
                    self.pending_despawn_roots.push(vis.root);
                }
            }
        }
    }

    pub fn rebuild_world_vfx(
        &mut self,
        is_pie: bool,
        resolved: &[ResolvedEntityDoc],
        entity_map: &HashMap<String, Entity>,
    ) {
        if is_pie {
            self.clear_pie_vfx();
        } else {
            self.clear_edit_vfx();
        }

        let render_layer = if is_pie {
            LAYER_PIE_WORLD
        } else {
            LAYER_EDIT_WORLD
        };
        let mut players = Vec::new();
        let mut lightnings = Vec::new();

        for r in resolved {
            let e = &r.entity;
            if !e.enabled {
                continue;
            }
            let Some(&bevy_ent) = entity_map.get(&e.id) else {
                continue;
            };
            let pos = e.transform.position;
            let origin = GlamVec3::new(pos[0], pos[1], pos[2]);

            for comp in &e.components {
                if !comp.enabled {
                    continue;
                }
                if comp.kind == "vfxPlayer" {
                    let vfx_path = norm_vfx_path(comp.prop_str("vfx").unwrap_or(""));
                    let auto_play = comp.prop_bool("autoPlay", true);
                    let preview_in_edit = comp.prop_bool("previewInEdit", true);
                    let looping = comp.prop_bool("loop", true);
                    let playback_speed = comp.prop_f32("playbackSpeed", 1.0).max(0.0);
                    let scale = comp.prop_f32("scale", 1.0).max(0.05);
                    let intensity = comp.prop_f32("intensity", 1.0).max(0.0);
                    let seed = comp.prop_f32("seed", 1337.0).max(0.0) as u32;
                    let accent_color = comp
                        .prop_str("accentColor")
                        .unwrap_or("")
                        .trim()
                        .to_string();

                    let (mut doc, using_fallback) = match self.bridge.get_vfx_doc(&vfx_path) {
                        Some(d) => (d.clone(), false),
                        None => (fallback_procedural_vfx_doc(&vfx_path), true),
                    };
                    doc.looping = looping;
                    doc.playback_speed = playback_speed;

                    let mut sim = VfxInstanceSim::new(doc, seed);
                    sim.origin = origin;
                    sim.scale = scale;
                    sim.intensity = intensity;
                    if !accent_color.is_empty() {
                        sim.set_param_override("accentColor", json!(accent_color));
                    }

                    players.push(SceneVfxPlayerEntry {
                        entity_id: e.id.clone(),
                        entity: bevy_ent,
                        vfx_path,
                        accent_color,
                        using_fallback_doc: using_fallback,
                        sim,
                        preview_in_edit,
                        auto_play,
                        render_layer,
                        visuals: None,
                    });
                } else if comp.kind == "lightningVfx" {
                    let enabled = comp.prop_bool("enabled", true);
                    if !enabled {
                        continue;
                    }
                    let intensity = comp.prop_f32("intensity", 1.0).max(0.0);
                    let preset = comp
                        .prop_str("preset")
                        .unwrap_or("dojo_showcase")
                        .to_string();
                    lightnings.push(SceneLightningEntry {
                        entity_id: e.id.clone(),
                        entity: bevy_ent,
                        intensity,
                        preset,
                        sharp_speed: comp.prop_f32("sharpSpeed", 1.5).clamp(0.1, 3.0),
                        start: comp.prop_vec3("start", [-1.8, 2.1, 0.0]).into(),
                        end: comp.prop_vec3("end", [1.8, 0.45, 0.0]).into(),
                        phase: 0.0,
                        seed: 4242,
                        render_layer,
                        visuals: None,
                    });
                }
            }
        }

        if is_pie {
            self.pie_players = players;
            self.pie_lightnings = lightnings;
        } else {
            self.edit_players = players;
            self.edit_lightnings = lightnings;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn ensure_player_visuals(
    entry: &mut SceneVfxPlayerEntry,
    commands: &mut Commands,
    builtins: &mut VfxBuiltinAssets,
    meshes: &mut Assets<Mesh>,
    images: &mut Assets<Image>,
    vfx_mats: &mut Assets<VfxUberMaterial>,
    arc_mats: &mut Assets<LightningArcMaterial>,
    flare_mats: &mut Assets<LightningFlareMaterial>,
) {
    if entry.visuals.is_some() {
        return;
    }
    let layer = RenderLayers::layer(entry.render_layer);
    let root = commands
        .spawn((
            Name::new(format!("VfxPlayerVisuals:{}", entry.entity_id)),
            Transform::default(),
            Visibility::Visible,
            layer.clone(),
        ))
        .id();

    let white_tex = builtins.white_texture(images);
    let mut layer_visuals = Vec::with_capacity(entry.sim.doc.layers.len());

    for ldoc in &entry.sim.doc.layers {
        if !ldoc.enabled {
            layer_visuals.push(None);
            continue;
        }
        if ldoc.kind == "procedural"
            && ldoc.procedural_type.as_deref() == Some("builtin/cel_thunder")
        {
            let mesh = meshes.add(cel_thunder::mesh());
            let beam_tex = builtins.get_texture("builtin://mask/lightningBeam", images);
            let mut uniform = VfxUberUniform::default();
            // Per-vertex HDR color + concentric white core strip enables both single-color and
            // dual-color plasma bolts in one additive draw call with smooth analytical beam glow.
            uniform.stylized.z = 2.0; // Additive blend
            uniform.stylized.w = 0.0; // Direct vertex-colored HDR modulation
            let material = vfx_mats.add(VfxUberMaterial {
                uniform,
                main_tex: beam_tex,
                dissolve_tex: white_tex.clone(),
                distortion_tex: white_tex.clone(),
                blend_mode: VfxBlendMode::Additive,
                double_sided: true,
                refraction_enabled: false,
                live_uniform: None,
            });
            let entity = commands
                .spawn((
                    Mesh3d(mesh.clone()),
                    MeshMaterial3d(material),
                    NotShadowCaster,
                    NoFrustumCulling,
                    Transform::default(),
                    Visibility::Hidden,
                    layer.clone(),
                ))
                .id();
            commands.entity(root).add_child(entity);
            layer_visuals.push(Some(LayerVisualKind::CelThunder {
                entity,
                mesh,
                last: None,
            }));
            continue;
        }
        if ldoc.kind == "procedural" && ldoc.procedural_type.as_deref() == Some("builtin/fulgur") {
            let mesh = meshes.add(fulgur::mesh());
            let mut uniform = VfxUberUniform::default();
            uniform.stylized.z = 2.0;
            let material = vfx_mats.add(VfxUberMaterial {
                uniform,
                main_tex: white_tex.clone(),
                dissolve_tex: white_tex.clone(),
                distortion_tex: white_tex.clone(),
                blend_mode: VfxBlendMode::Additive,
                double_sided: true,
                refraction_enabled: false,
                live_uniform: None,
            });
            let entity = commands.spawn((
                Mesh3d(mesh.clone()), MeshMaterial3d(material), NotShadowCaster,
                NoFrustumCulling, Transform::default(), Visibility::Hidden, layer.clone(),
            )).id();
            commands.entity(root).add_child(entity);
            layer_visuals.push(Some(LayerVisualKind::Fulgur { entity, mesh, last: None }));
            continue;
        }
        if ldoc.kind == "procedural"
            && ldoc.procedural_type.as_deref() == Some("builtin/sharp_bolt")
        {
            let seed = (entry.sim.seed % 10007) as f32 * 0.01;
            let arc = spawn_lightning_arc(
                sharp_bolt_spec(Vec3::ZERO, Vec3::X, 1.5, seed),
                true,
                1.0,
                0.0,
                root,
                &layer,
                commands,
                meshes,
                arc_mats,
                flare_mats,
            );
            layer_visuals.push(Some(LayerVisualKind::SharpBolt {
                arc: Box::new(arc),
                shader_clock: VfxShaderClockLatch::default(),
            }));
        } else if ldoc.is_particle_kind() {
            let parsed_mat = parse_layer_material(ldoc.effective_material(), &entry.sim.params);
            let render_mode = ldoc
                .render
                .as_ref()
                .and_then(|r| r.mode.as_deref())
                .unwrap_or("billboard")
                .to_string();
            let mesh_uri = if render_mode == "mesh" {
                ldoc.effective_mesh_uri().unwrap_or("builtin://mesh/quad")
            } else {
                "builtin://mesh/quad"
            };
            let main_tex = builtins.get_texture(&parsed_mat.main_tex_uri, images);
            let dissolve_tex = parsed_mat
                .dissolve_tex_uri
                .as_deref()
                .map(|u| builtins.get_texture(u, images))
                .unwrap_or_else(|| white_tex.clone());
            let distortion_tex = parsed_mat
                .distortion_tex_uri
                .as_deref()
                .map(|u| builtins.get_texture(u, images))
                .unwrap_or_else(|| white_tex.clone());
            let velocity_scale = ldoc
                .render
                .as_ref()
                .and_then(|r| r.velocity_scale)
                .unwrap_or(0.055);
            let length_scale = ldoc
                .render
                .as_ref()
                .and_then(|r| r.length_scale)
                .unwrap_or(1.1);

            // Batch ALL billboard layers (billboard / horizontalBillboard / stretchedBillboard,
            // any blend mode + screen-space refraction) into a single dynamic mesh with ONE static
            // VfxUberMaterial so per-particle updates never trigger WebGPU bind-group recreation.
            // Non-additive blend modes are sorted back-to-front per frame inside `sync_player_visuals`.
            let capacity = entry.sim.layers[layer_visuals.len()]
                .pool
                .as_ref()
                .map_or(0, |pool| pool.capacity.min(512));
            if render_mode == "billboard"
                || render_mode == "horizontalBillboard"
                || render_mode == "stretchedBillboard"
            {
                let mesh = meshes.add(billboard_batch_mesh(capacity));
                let live_uniform = VfxLiveUniformSlot::new();
                let material = vfx_mats.add(VfxUberMaterial {
                    uniform: parsed_mat.base_uniform,
                    main_tex,
                    dissolve_tex,
                    distortion_tex,
                    blend_mode: parsed_mat.blend_mode,
                    double_sided: parsed_mat.double_sided,
                    refraction_enabled: parsed_mat.refraction_enabled,
                    live_uniform: Some(live_uniform.clone()),
                });
                let entity = commands
                    .spawn((
                        Mesh3d(mesh.clone()),
                        MeshMaterial3d(material.clone()),
                        Aabb::from_min_max(Vec3::splat(-0.5), Vec3::splat(0.5)),
                        NotShadowCaster,
                        Transform::default(),
                        Visibility::Hidden,
                        layer.clone(),
                    ))
                    .id();
                commands.entity(root).add_child(entity);
                layer_visuals.push(Some(LayerVisualKind::BillboardBatch {
                    entity,
                    render_mode,
                    velocity_scale,
                    length_scale,
                    mesh,
                    material,
                    live_uniform,
                    parsed_mat,
                    visible: false,
                    last_uniform: None,
                    mat_accum_sec: VFX_MAT_UPDATE_INTERVAL,
                    mesh_accum_sec: VFX_DYNAMIC_MESH_SYNC_INTERVAL,
                    shader_clock: VfxShaderClockLatch::default(),
                    sort_scratch: Vec::with_capacity(capacity.min(64)),
                }));
                continue;
            }

            // Batch small procedural mesh particle emitters (e.g. `windCrescent`, `slashArc`)
            // into ONE dynamic mesh with ONE static VfxUberMaterial using the same vertex-attribute
            // path as `BillboardBatch` (zero per-particle material bind-group churn).
            let template_mesh_handle = builtins.get_mesh(mesh_uri, meshes);
            if render_mode == "mesh" {
                if let Some(template) = meshes
                    .get(&template_mesh_handle)
                    .and_then(|m| ParticleMeshTemplate::from_mesh(m, 512))
                {
                    let mesh = meshes.add(mesh_batch_mesh(&template, capacity));
                    let live_uniform = VfxLiveUniformSlot::new();
                    let material = vfx_mats.add(VfxUberMaterial {
                        uniform: parsed_mat.base_uniform,
                        main_tex,
                        dissolve_tex,
                        distortion_tex,
                        blend_mode: parsed_mat.blend_mode,
                        double_sided: parsed_mat.double_sided,
                        refraction_enabled: parsed_mat.refraction_enabled,
                        live_uniform: Some(live_uniform.clone()),
                    });
                    let entity = commands
                        .spawn((
                            Mesh3d(mesh.clone()),
                            MeshMaterial3d(material.clone()),
                            Aabb::from_min_max(Vec3::splat(-0.5), Vec3::splat(0.5)),
                            NotShadowCaster,
                            Transform::default(),
                            Visibility::Hidden,
                            layer.clone(),
                        ))
                        .id();
                    commands.entity(root).add_child(entity);
                    layer_visuals.push(Some(LayerVisualKind::MeshBatch {
                        entity,
                        template,
                        mesh,
                        material,
                        live_uniform,
                        parsed_mat,
                        visible: false,
                        last_uniform: None,
                        mat_accum_sec: VFX_MAT_UPDATE_INTERVAL,
                        mesh_accum_sec: VFX_DYNAMIC_MESH_SYNC_INTERVAL,
                        shader_clock: VfxShaderClockLatch::default(),
                        sort_scratch: Vec::with_capacity(capacity.min(64)),
                    }));
                    continue;
                }
            }

            layer_visuals.push(Some(LayerVisualKind::Particles {
                render_mode,
                mesh_handle: template_mesh_handle,
                main_tex,
                dissolve_tex,
                distortion_tex,
                parsed_mat,
                velocity_scale,
                length_scale,
                shader_clock: VfxShaderClockLatch::default(),
                slots: Vec::new(),
            }));
        } else if ldoc.kind == "mesh" {
            let parsed_mat = parse_layer_material(ldoc.effective_material(), &entry.sim.params);
            let mesh_uri = ldoc
                .effective_mesh_uri()
                .unwrap_or("builtin://mesh/slashArc");
            let mesh_handle = builtins.get_mesh(mesh_uri, meshes);
            let main_tex = builtins.get_texture(&parsed_mat.main_tex_uri, images);
            let dissolve_tex = parsed_mat
                .dissolve_tex_uri
                .as_deref()
                .map(|u| builtins.get_texture(u, images))
                .unwrap_or_else(|| white_tex.clone());
            let distortion_tex = parsed_mat
                .distortion_tex_uri
                .as_deref()
                .map(|u| builtins.get_texture(u, images))
                .unwrap_or_else(|| white_tex.clone());
            let live_uniform = VfxLiveUniformSlot::new();
            let mat_handle = vfx_mats.add(VfxUberMaterial {
                uniform: parsed_mat.base_uniform,
                main_tex,
                dissolve_tex,
                distortion_tex,
                blend_mode: parsed_mat.blend_mode,
                double_sided: parsed_mat.double_sided,
                refraction_enabled: parsed_mat.refraction_enabled,
                live_uniform: Some(live_uniform.clone()),
            });
            let initial_aabb = meshes
                .get(&mesh_handle)
                .and_then(|m| m.get_aabb())
                .unwrap_or_else(|| Aabb::from_min_max(Vec3::splat(-0.5), Vec3::splat(0.5)));
            let ent = commands
                .spawn((
                    Mesh3d(mesh_handle),
                    MeshMaterial3d(mat_handle.clone()),
                    initial_aabb,
                    NotShadowCaster,
                    Transform::default(),
                    Visibility::Hidden,
                    layer.clone(),
                ))
                .id();
            commands.entity(root).add_child(ent);
            layer_visuals.push(Some(LayerVisualKind::Mesh {
                entity: ent,
                material: mat_handle,
                live_uniform,
                parsed_mat,
                last_uniform: None,
                mat_accum_sec: VFX_MAT_UPDATE_INTERVAL,
                shader_clock: VfxShaderClockLatch::default(),
            }));
        } else if ldoc.kind == "ribbon" {
            let parsed_mat = parse_layer_material(ldoc.effective_material(), &entry.sim.params);
            let mesh_handle = meshes.add(empty_dynamic_mesh());
            let main_tex = builtins.get_texture(&parsed_mat.main_tex_uri, images);
            let dissolve_tex = parsed_mat
                .dissolve_tex_uri
                .as_deref()
                .map(|u| builtins.get_texture(u, images))
                .unwrap_or_else(|| white_tex.clone());
            let distortion_tex = parsed_mat
                .distortion_tex_uri
                .as_deref()
                .map(|u| builtins.get_texture(u, images))
                .unwrap_or_else(|| white_tex.clone());
            let live_uniform = VfxLiveUniformSlot::new();
            let mat_handle = vfx_mats.add(VfxUberMaterial {
                uniform: parsed_mat.base_uniform,
                main_tex,
                dissolve_tex,
                distortion_tex,
                blend_mode: parsed_mat.blend_mode,
                double_sided: true,
                refraction_enabled: parsed_mat.refraction_enabled,
                live_uniform: Some(live_uniform.clone()),
            });
            let ent = commands
                .spawn((
                    Mesh3d(mesh_handle.clone()),
                    MeshMaterial3d(mat_handle.clone()),
                    Aabb::from_min_max(Vec3::splat(-0.5), Vec3::splat(0.5)),
                    NotShadowCaster,
                    Transform::default(),
                    Visibility::Hidden,
                    layer.clone(),
                ))
                .id();
            commands.entity(root).add_child(ent);
            layer_visuals.push(Some(LayerVisualKind::Ribbon {
                entity: ent,
                mesh: mesh_handle,
                material: mat_handle,
                live_uniform,
                parsed_mat,
                visible: false,
                last_uniform: None,
                mat_accum_sec: VFX_MAT_UPDATE_INTERVAL,
                mesh_accum_sec: VFX_DYNAMIC_MESH_SYNC_INTERVAL,
                shader_clock: VfxShaderClockLatch::default(),
            }));
        } else if ldoc.kind == "light" {
            let distance = ldoc.distance.unwrap_or(8.0).max(1.0);
            let ent = commands
                .spawn((
                    PointLight {
                        color: Color::WHITE,
                        intensity: 0.0,
                        range: distance,
                        shadow_maps_enabled: false,
                        ..default()
                    },
                    Transform::default(),
                    Visibility::Hidden,
                    layer.clone(),
                ))
                .id();
            commands.entity(root).add_child(ent);
            layer_visuals.push(Some(LayerVisualKind::Light {
                entity: ent,
                distance,
            }));
        } else {
            layer_visuals.push(None);
        }
    }

    entry.visuals = Some(VfxPlayerVisuals {
        root,
        layer_visuals,
    });
}

fn particle_position(pool: &ParticlePoolSoA, i: usize, camera_offset: f32, cam_pos: Vec3) -> Vec3 {
    let mut pos = Vec3::new(pool.pos_x[i], pool.pos_y[i], pool.pos_z[i]);
    if camera_offset.abs() > 1e-4 {
        pos += (cam_pos - pos).normalize_or_zero() * camera_offset;
    }
    pos
}

fn facing_billboard(pos: Vec3, size: f32, roll: f32, cam_rot: Quat) -> Transform {
    Transform {
        translation: pos,
        rotation: cam_rot * Quat::from_rotation_z(roll),
        scale: Vec3::splat(size),
    }
}

fn particle_layer_uniform(
    parsed: &ParsedLayerMaterial,
    sim: &VfxInstanceSim,
    local_time: f32,
    clock: VfxSyncClock,
    shader_clock: &mut VfxShaderClockLatch,
) -> (VfxUberUniform, bool) {
    let mut u = parsed.base_uniform;
    // When running at playback_speed == 1.0, latch a constant phase offset onto `globals.time`
    // (VFX_FLAG_USE_SHADER_CLOCK) so Bevy's virtual clock drives UV/refraction shaders with
    // zero per-frame GPUBuffer/GPUBindGroup recreation, even across PIE slomo and pause.
    let (use_shader_clock, time_param) = shader_clock.resolve(
        parsed.uses_shader_time,
        sim.doc.playback_speed,
        local_time,
        clock,
    );
    u.params0.x = time_param;
    let mut flag_bits = (u.stylized.w + 0.5) as u32 & !(VFX_FLAG_USE_SHADER_CLOCK as u32);
    if use_shader_clock {
        flag_bits |= VFX_FLAG_USE_SHADER_CLOCK as u32;
    }
    u.stylized.w = flag_bits as f32;
    u.distortion_refraction.w = sim.intensity
        * if parsed.blend_mode == VfxBlendMode::Multiply {
            1.0
        } else {
            VFX_UBER_HDR_SCALE
        };
    (u, use_shader_clock)
}

fn particle_uniform(
    parsed: &ParsedLayerMaterial,
    mut u: VfxUberUniform,
    sim: &VfxInstanceSim,
    pool: &ParticlePoolSoA,
    i: usize,
    rng: &mut VfxPrng,
) -> VfxUberUniform {
    let pc = pool.color[i];
    u.base_color = Vec4::new(
        u.base_color.x * pc[0],
        u.base_color.y * pc[1],
        u.base_color.z * pc[2],
        pc[3].clamp(0.0, 1.0),
    );
    let norm_age = (pool.age[i] / pool.lifetime[i].max(1e-4)).clamp(0.0, 1.0);
    if let Some(expr) = &parsed.distortion_strength_expr {
        u.distortion_refraction.x = eval_scalar_expr(Some(expr), norm_age, &sim.params, rng, 0.04);
    }
    if let Some(expr) = &parsed.opacity_expr {
        u.params0.z = eval_scalar_expr(Some(expr), norm_age, &sim.params, rng, 1.0);
    }
    if parsed.use_dissolve {
        if parsed.dissolve_use_custom1_x {
            u.dissolve.x = pool.custom1[i][0];
        } else if let Some(expr) = &parsed.dissolve_progress_expr {
            u.dissolve.x = eval_scalar_expr(Some(expr), norm_age, &sim.params, rng, u.dissolve.x);
        }
    }
    if parsed.center_erode_use_custom1_x {
        u.stylized.x += pool.custom1[i][0];
    }
    if parsed.subtract_use_custom1_x {
        u.stylized2.x = pool.custom1[i][0];
    }
    u.uv_flip_custom = Vec4::new(
        pool.custom2[i][2],
        pool.custom2[i][3],
        pool.custom1[i][1],
        pool.custom1[i][2],
    );
    u
}

fn write_vfx_material_uniform(
    material: &Handle<VfxUberMaterial>,
    live_uniform: &VfxLiveUniformSlot,
    uniform: VfxUberUniform,
    vfx_mats: &mut Assets<VfxUberMaterial>,
    pending_uniforms: &mut Option<&mut VfxPendingUniformWrites>,
) {
    if let Some(pending) = pending_uniforms.as_deref_mut() {
        pending.push(live_uniform, uniform);
    } else if let Some(mut mat) = vfx_mats.get_mut(material) {
        mat.uniform = uniform;
    }
}

fn update_batch_aabb_hysteresis(
    entity: Entity,
    next_bounds: Aabb,
    aabbs: &mut Query<&mut Aabb>,
    commands: &mut Commands,
) {
    if let Ok(mut aabb) = aabbs.get_mut(entity) {
        let cur_min = aabb.min();
        let cur_max = aabb.max();
        let next_min = next_bounds.min();
        let next_max = next_bounds.max();
        let outside = next_min.cmplt(cur_min).any() || next_max.cmpgt(cur_max).any();
        let cur_ext = (cur_max - cur_min).max(Vec3A::splat(0.01));
        let next_ext = (next_max - next_min).max(Vec3A::splat(0.01));
        let shrunk = cur_ext.x > next_ext.x * 2.0
            || cur_ext.y > next_ext.y * 2.0
            || cur_ext.z > next_ext.z * 2.0;
        if outside || shrunk {
            let pad = next_ext * 0.15 + Vec3A::splat(0.05);
            *aabb = Aabb::from_min_max(Vec3::from(next_min - pad), Vec3::from(next_max + pad));
        }
    } else if let Ok(mut ec) = commands.get_entity(entity) {
        ec.insert(next_bounds);
    }
}

#[inline]
fn is_vfx_batch_culled_behind_camera(
    entity: Entity,
    visible: bool,
    force_exact_time: bool,
    sim_origin: Vec3,
    cam_pos: Vec3,
    cam_rot: Quat,
    view_vis: &Query<&ViewVisibility>,
) -> bool {
    if !visible || force_exact_time {
        return false;
    }
    if !view_vis.get(entity).is_ok_and(|v| !v.get()) {
        return false;
    }
    let to_origin = sim_origin - cam_pos;
    let cam_forward = cam_rot * Vec3::NEG_Z;
    to_origin.dot(cam_forward) < -4.0 || to_origin.length_squared() > 22.0 * 22.0
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn sync_player_visuals(
    entry: &mut SceneVfxPlayerEntry,
    clock: VfxSyncClock,
    cam_pos: Vec3,
    cam_rot: Quat,
    commands: &mut Commands,
    builtins: &mut VfxBuiltinAssets,
    meshes: &mut Assets<Mesh>,
    images: &mut Assets<Image>,
    vfx_mats: &mut Assets<VfxUberMaterial>,
    mut pending_uniforms: Option<&mut VfxPendingUniformWrites>,
    arc_mats: &mut Assets<LightningArcMaterial>,
    mut pending_lightning: Option<&mut LightningPendingUniformWrites>,
    flare_mats: &mut Assets<LightningFlareMaterial>,
    point_lights: &mut Query<&mut PointLight>,
    visual_xforms: &mut Query<(&mut Transform, &mut Visibility)>,
    aabbs: &mut Query<&mut Aabb>,
    mesh_handles: &mut Query<&mut Mesh3d>,
    view_vis: &Query<&ViewVisibility>,
) {
    ensure_player_visuals(
        entry, commands, builtins, meshes, images, vfx_mats, arc_mats, flare_mats,
    );
    let Some(ref mut visuals) = entry.visuals else {
        return;
    };
    let layer = RenderLayers::layer(entry.render_layer);
    let sim = &entry.sim;
    let sim_origin = Vec3::new(sim.origin.x, sim.origin.y, sim.origin.z);
    let sim_rot = Quat::from_xyzw(
        sim.rotation.x,
        sim.rotation.y,
        sim.rotation.z,
        sim.rotation.w,
    );
    let mut dummy_rng = VfxPrng::new(sim.seed);

    for (li, lvis_opt) in visuals.layer_visuals.iter_mut().enumerate() {
        let Some(lvis) = lvis_opt else {
            continue;
        };
        let Some(lstate) = sim.layers.get(li) else {
            continue;
        };
        let is_local = sim
            .doc
            .layers
            .get(li)
            .and_then(|l| l.space.as_deref())
            == Some("local");
        let inv_sim_scale = 1.0 / sim.scale.max(1e-4);
        let eff_cam_pos = if is_local {
            sim_rot.inverse() * (cam_pos - sim_origin) * inv_sim_scale
        } else {
            cam_pos
        };
        let eff_cam_rot = if is_local {
            sim_rot.inverse() * cam_rot
        } else {
            cam_rot
        };

        match lvis {
            LayerVisualKind::CelThunder { entity, mesh, last } => {
                let frame = cel_thunder::Frame::resolve(sim, li, cam_rot);
                let Some((frame, tr)) = frame else {
                    set_vfx_vis_diff(*entity, Visibility::Hidden, visual_xforms, commands);
                    continue;
                };
                if last.as_ref() != Some(&frame) {
                    if let Some(mut data) = meshes.get_mut(&*mesh) {
                        frame.write(&mut data);
                        *last = Some(frame);
                    }
                }
                set_vfx_xform_vis_diff(*entity, tr, Visibility::Inherited, visual_xforms, commands);
            }
            LayerVisualKind::Fulgur { entity, mesh, last } => {
                let frame = fulgur::Frame::resolve(sim, li, cam_rot);
                let Some((frame, tr)) = frame else {
                    set_vfx_vis_diff(*entity, Visibility::Hidden, visual_xforms, commands);
                    continue;
                };
                if last.as_ref() != Some(&frame) {
                    if let Some(mut data) = meshes.get_mut(&*mesh) {
                        frame.write(&mut data);
                        *last = Some(frame);
                    }
                }
                set_vfx_xform_vis_diff(*entity, tr, Visibility::Inherited, visual_xforms, commands);
            }
            LayerVisualKind::SharpBolt { arc, shader_clock } => {
                if !lstate.active {
                    set_vfx_vis_diff(arc.ribbon_ent, Visibility::Hidden, visual_xforms, commands);
                    continue;
                }
                let props = sim.doc.layers[li].props.as_ref().unwrap_or(&Value::Null);
                let t = lstate.norm_time;
                let mut endpoint = |name: &str, default: Vec3| {
                    eval_vec3_expr(props.get(name), t, &sim.params, &mut dummy_rng, default)
                };
                let start = endpoint("start", Vec3::new(-1.8, 2.1, 0.0));
                let end = endpoint("end", Vec3::new(1.8, 0.45, 0.0));
                let mut scalar = |key: &str, default| {
                    eval_scalar_expr(props.get(key), t, &sim.params, &mut dummy_rng, default)
                };
                let boost = (scalar("intensity", 1.0) * sim.intensity).clamp(0.0, 16.0);
                let width = scalar("width", 1.0).clamp(0.0, 4.0);
                let distance_sq = start.distance_squared(end);
                if !distance_sq.is_finite() || distance_sq < 1e-8 || boost == 0.0 || width == 0.0 {
                    set_vfx_vis_diff(arc.ribbon_ent, Visibility::Hidden, visual_xforms, commands);
                    continue;
                }
                let tr = Transform {
                    translation: sim_origin + sim_rot * (lstate.eval_pos * sim.scale),
                    rotation: sim_rot * lstate.eval_rot,
                    scale: lstate.eval_scale * sim.scale,
                };
                set_vfx_xform_vis_diff(
                    arc.ribbon_ent,
                    tr,
                    Visibility::Inherited,
                    visual_xforms,
                    commands,
                );
                let speed = scalar("speed", 1.5).clamp(0.1, 3.0);
                let jaggedness = scalar("jaggedness", 0.14).clamp(0.0, 0.4);
                if arc.spec.start != start
                    || arc.spec.end != end
                    || arc.spec.jaggedness != jaggedness
                {
                    arc.spec.start = start;
                    arc.spec.end = end;
                    arc.spec.jaggedness = jaggedness;
                    arc.cached_step_index = -999_999;
                }
                arc.spec.crackle_rate = speed * 12.0;
                arc.spec.flow_speed = speed * 1.6;
                let (gpu_time, time) =
                    shader_clock.resolve(true, sim.doc.playback_speed, lstate.local_time, clock);
                let color = srgb_hex_to_linear_vec4(
                    props
                        .get("accentColor")
                        .and_then(Value::as_str)
                        .unwrap_or("#36cbff"),
                    &sim.params,
                    [0.21, 0.8, 1.0],
                )
                .truncate();
                let mid = color.extend(width);
                // Shift blue discharges toward indigo without tinting warm overrides.
                let violet = (color.z - color.x).max(0.0) * 0.13;
                let outer = (color * color * Vec3::new(1.0, 0.13, 1.0) + Vec3::X * violet)
                    .extend(LIGHTNING_HDR_SCALE);
                let params = Vec4::new(
                    time,
                    arc.spec.flow_speed,
                    if gpu_time { 0.42 } else { -1.0 },
                    LIGHTNING_FOG_DENSITY,
                );
                if arc.ribbon_uniform.mid_color != mid
                    || arc.ribbon_uniform.params != params
                    || arc.ribbon_uniform.outer_color != outer
                {
                    arc.ribbon_uniform.mid_color = mid;
                    arc.ribbon_uniform.outer_color = outer;
                    arc.ribbon_uniform.params = params;
                    write_lightning_arc_uniform(
                        &arc.ribbon_mat,
                        &arc.ribbon_live_uniform,
                        arc.ribbon_uniform,
                        arc_mats,
                        &mut pending_lightning,
                    );
                }
                arc.update_in_place(
                    Vec3::ZERO,
                    0.0,
                    clock.raw_dt,
                    lstate.local_time,
                    boost,
                    meshes,
                    arc_mats,
                    pending_lightning.as_deref_mut(),
                    flare_mats,
                    point_lights,
                    visual_xforms,
                );
            }
            LayerVisualKind::BillboardBatch {
                entity,
                render_mode,
                velocity_scale,
                length_scale,
                mesh,
                material,
                live_uniform,
                parsed_mat,
                visible,
                last_uniform,
                mat_accum_sec,
                mesh_accum_sec,
                shader_clock,
                sort_scratch,
            } => {
                let Some(pool) = &lstate.pool else {
                    continue;
                };
                let count = pool.alive.min(pool.capacity.min(512));
                if count == 0 {
                    if *visible {
                        set_vfx_vis_diff(*entity, Visibility::Hidden, visual_xforms, commands);
                        *visible = false;
                        *mesh_accum_sec = VFX_DYNAMIC_MESH_SYNC_INTERVAL;
                    }
                    continue;
                }
                if is_vfx_batch_culled_behind_camera(
                    *entity,
                    *visible,
                    clock.force_exact_time,
                    sim_origin,
                    cam_pos,
                    cam_rot,
                    view_vis,
                ) {
                    continue;
                }
                let batch_xform = if is_local {
                    Transform {
                        translation: sim_origin,
                        rotation: sim_rot,
                        scale: Vec3::splat(sim.scale.max(0.05)),
                    }
                } else {
                    Transform::from_translation(sim_origin)
                };
                let was_visible = *visible;
                *mesh_accum_sec += clock.raw_dt;
                let should_rebuild_mesh = clock.force_exact_time
                    || !was_visible
                    || *mesh_accum_sec >= VFX_DYNAMIC_MESH_SYNC_INTERVAL;
                if !should_rebuild_mesh {
                    set_vfx_xform_vis_diff(
                        *entity,
                        batch_xform,
                        Visibility::Inherited,
                        visual_xforms,
                        commands,
                    );
                    continue;
                }
                if !was_visible {
                    // Phase-stagger layers across high-refresh frames so multiple VFX layers
                    // do not all rebuild & upload vertex buffers on the exact same frame.
                    *mesh_accum_sec =
                        (li % 3) as f32 * (VFX_DYNAMIC_MESH_SYNC_INTERVAL / 3.0);
                } else if *mesh_accum_sec >= VFX_DYNAMIC_MESH_SYNC_INTERVAL {
                    *mesh_accum_sec %= VFX_DYNAMIC_MESH_SYNC_INTERVAL;
                }
                let Some(mesh) = meshes.get_mut(mesh) else {
                    continue;
                };
                let (common, use_shader_clock) = particle_layer_uniform(
                    parsed_mat,
                    sim,
                    lstate.local_time,
                    clock,
                    shader_clock,
                );
                *mat_accum_sec += clock.raw_dt;
                let should_eval_mat = clock.force_exact_time
                    || last_uniform.is_none()
                    || use_shader_clock
                    || shader_clock_mode_changed(last_uniform, use_shader_clock)
                    || *mat_accum_sec >= VFX_MAT_UPDATE_INTERVAL;
                if should_eval_mat {
                    if *mat_accum_sec >= VFX_MAT_UPDATE_INTERVAL {
                        *mat_accum_sec %= VFX_MAT_UPDATE_INTERVAL;
                    }
                    let mat_changed = match last_uniform {
                        Some(ref prev) => !vfx_uniform_approx_eq(prev, &common),
                        None => true,
                    };
                    if mat_changed {
                        *last_uniform = Some(common);
                        write_vfx_material_uniform(
                            material,
                            live_uniform,
                            common,
                            vfx_mats,
                            &mut pending_uniforms,
                        );
                    }
                }
                let needs_sort = parsed_mat.blend_mode != VfxBlendMode::Additive && count > 1;
                if needs_sort {
                    sort_scratch.clear();
                    for i in 0..count {
                        let pos = particle_position(pool, i, parsed_mat.camera_offset, eff_cam_pos);
                        sort_scratch.push((pos.distance_squared(eff_cam_pos), i));
                    }
                    // Back-to-front draw order for alpha/premul/multiply blending
                    sort_scratch.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
                }
                let mesh_ref = mesh.into_inner();
                let prev_index_len = mesh_ref.indices().map_or(0, |i| i.len());
                let mut writer = BillboardBatchWriter::new(mesh_ref, count);
                for slot in 0..count {
                    let i = if needs_sort {
                        sort_scratch[slot].1
                    } else {
                        slot
                    };
                    let pos = particle_position(pool, i, parsed_mat.camera_offset, eff_cam_pos);
                    let rel_pos = if is_local { pos } else { pos - sim_origin };
                    let sz = pool.size[i].max(0.004);
                    let tr = if render_mode == "horizontalBillboard" {
                        Transform {
                            translation: rel_pos,
                            rotation: Quat::from_rotation_y(pool.rot[i])
                                * Quat::from_rotation_x(-FRAC_PI_2),
                            scale: Vec3::splat(sz),
                        }
                    } else if render_mode == "stretchedBillboard" {
                        let vel = Vec3::new(pool.vel_x[i], pool.vel_y[i], pool.vel_z[i]);
                        let spd = vel.length();
                        let to_cam = (eff_cam_pos - pos).normalize_or_zero();
                        let rot = if spd > 0.05 {
                            let axis_y = vel / spd;
                            let axis_x = axis_y.cross(to_cam).normalize_or_zero();
                            let axis_z = axis_x.cross(axis_y).normalize_or_zero();
                            if axis_x.length_squared() > 0.01 {
                                Quat::from_mat3(&Mat3::from_cols(axis_x, axis_y, axis_z))
                            } else {
                                eff_cam_rot
                            }
                        } else {
                            eff_cam_rot
                        };
                        let stretch_y =
                            sz * (*length_scale + spd * *velocity_scale * 10.0).max(1.0);
                        Transform {
                            translation: rel_pos,
                            rotation: rot,
                            scale: Vec3::new(sz, stretch_y.max(sz), sz),
                        }
                    } else {
                        facing_billboard(rel_pos, sz, pool.rot[i], eff_cam_rot)
                    };
                    let uniform =
                        particle_uniform(parsed_mat, common, sim, pool, i, &mut dummy_rng);
                    writer.write(slot, tr, &uniform, pool.custom2[i][0]);
                }
                let next_bounds = writer.bounds();
                drop(writer);
                if mesh_ref.indices().map_or(0, |i| i.len()) != prev_index_len {
                    if let Ok(mut mh) = mesh_handles.get_mut(*entity) {
                        mh.set_changed();
                    }
                }
                set_vfx_xform_vis_diff(
                    *entity,
                    batch_xform,
                    Visibility::Inherited,
                    visual_xforms,
                    commands,
                );
                update_batch_aabb_hysteresis(*entity, next_bounds, aabbs, commands);
                *visible = true;
            }
            LayerVisualKind::MeshBatch {
                entity,
                template,
                mesh,
                material,
                live_uniform,
                parsed_mat,
                visible,
                last_uniform,
                mat_accum_sec,
                mesh_accum_sec,
                shader_clock,
                sort_scratch,
            } => {
                let Some(pool) = &lstate.pool else {
                    continue;
                };
                let count = pool.alive.min(pool.capacity.min(512));
                if count == 0 {
                    if *visible {
                        set_vfx_vis_diff(*entity, Visibility::Hidden, visual_xforms, commands);
                        *visible = false;
                        *mesh_accum_sec = VFX_DYNAMIC_MESH_SYNC_INTERVAL;
                    }
                    continue;
                }
                if is_vfx_batch_culled_behind_camera(
                    *entity,
                    *visible,
                    clock.force_exact_time,
                    sim_origin,
                    cam_pos,
                    cam_rot,
                    view_vis,
                ) {
                    continue;
                }
                let batch_xform = if is_local {
                    Transform {
                        translation: sim_origin,
                        rotation: sim_rot,
                        scale: Vec3::splat(sim.scale.max(0.05)),
                    }
                } else {
                    Transform::from_translation(sim_origin)
                };
                let was_visible = *visible;
                *mesh_accum_sec += clock.raw_dt;
                let should_rebuild_mesh = clock.force_exact_time
                    || !was_visible
                    || *mesh_accum_sec >= VFX_DYNAMIC_MESH_SYNC_INTERVAL;
                if !should_rebuild_mesh {
                    set_vfx_xform_vis_diff(
                        *entity,
                        batch_xform,
                        Visibility::Inherited,
                        visual_xforms,
                        commands,
                    );
                    continue;
                }
                if !was_visible {
                    *mesh_accum_sec =
                        (li % 3) as f32 * (VFX_DYNAMIC_MESH_SYNC_INTERVAL / 3.0);
                } else if *mesh_accum_sec >= VFX_DYNAMIC_MESH_SYNC_INTERVAL {
                    *mesh_accum_sec %= VFX_DYNAMIC_MESH_SYNC_INTERVAL;
                }
                let Some(mesh) = meshes.get_mut(mesh) else {
                    continue;
                };
                let (common, use_shader_clock) = particle_layer_uniform(
                    parsed_mat,
                    sim,
                    lstate.local_time,
                    clock,
                    shader_clock,
                );
                *mat_accum_sec += clock.raw_dt;
                let should_eval_mat = clock.force_exact_time
                    || last_uniform.is_none()
                    || use_shader_clock
                    || shader_clock_mode_changed(last_uniform, use_shader_clock)
                    || *mat_accum_sec >= VFX_MAT_UPDATE_INTERVAL;
                if should_eval_mat {
                    if *mat_accum_sec >= VFX_MAT_UPDATE_INTERVAL {
                        *mat_accum_sec %= VFX_MAT_UPDATE_INTERVAL;
                    }
                    let mat_changed = match last_uniform {
                        Some(ref prev) => !vfx_uniform_approx_eq(prev, &common),
                        None => true,
                    };
                    if mat_changed {
                        *last_uniform = Some(common);
                        write_vfx_material_uniform(
                            material,
                            live_uniform,
                            common,
                            vfx_mats,
                            &mut pending_uniforms,
                        );
                    }
                }
                let needs_sort = parsed_mat.blend_mode != VfxBlendMode::Additive && count > 1;
                if needs_sort {
                    sort_scratch.clear();
                    for i in 0..count {
                        let pos = particle_position(pool, i, parsed_mat.camera_offset, eff_cam_pos);
                        sort_scratch.push((pos.distance_squared(eff_cam_pos), i));
                    }
                    sort_scratch.sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
                }
                let layer_rot = Quat::from_xyzw(
                    lstate.eval_rot.x,
                    lstate.eval_rot.y,
                    lstate.eval_rot.z,
                    lstate.eval_rot.w,
                );
                let layer_scale = Vec3::new(
                    lstate.eval_scale.x,
                    lstate.eval_scale.y,
                    lstate.eval_scale.z,
                );
                let mesh_ref = mesh.into_inner();
                let prev_index_len = mesh_ref.indices().map_or(0, |i| i.len());
                let mut writer = MeshBatchWriter::new(mesh_ref, template, count);
                for slot in 0..count {
                    let i = if needs_sort {
                        sort_scratch[slot].1
                    } else {
                        slot
                    };
                    let pos = particle_position(pool, i, parsed_mat.camera_offset, eff_cam_pos);
                    let rel_pos = if is_local { pos } else { pos - sim_origin };
                    let sz = pool.size[i].max(0.004);
                    let q = pool.orientation[i];
                    let part_rot = Quat::from_xyzw(q.x, q.y, q.z, q.w);
                    let tr = Transform {
                        translation: rel_pos,
                        rotation: part_rot * layer_rot,
                        scale: Vec3::splat(sz) * layer_scale,
                    };
                    let uniform =
                        particle_uniform(parsed_mat, common, sim, pool, i, &mut dummy_rng);
                    writer.write(slot, tr, &uniform, pool.custom2[i][0]);
                }
                let next_bounds = writer.bounds();
                drop(writer);
                if mesh_ref.indices().map_or(0, |i| i.len()) != prev_index_len {
                    if let Ok(mut mh) = mesh_handles.get_mut(*entity) {
                        mh.set_changed();
                    }
                }
                set_vfx_xform_vis_diff(
                    *entity,
                    batch_xform,
                    Visibility::Inherited,
                    visual_xforms,
                    commands,
                );
                update_batch_aabb_hysteresis(*entity, next_bounds, aabbs, commands);
                *visible = true;
            }
            LayerVisualKind::Particles {
                render_mode,
                mesh_handle,
                main_tex,
                dissolve_tex,
                distortion_tex,
                parsed_mat,
                velocity_scale,
                length_scale,
                shader_clock,
                slots,
            } => {
                let Some(ref pool) = lstate.pool else {
                    continue;
                };
                let needed = pool.alive.min(pool.capacity.min(512));
                while slots.len() < needed {
                    let slot_idx = slots.len();
                    let live_uniform = VfxLiveUniformSlot::new();
                    let mat_handle = vfx_mats.add(VfxUberMaterial {
                        uniform: parsed_mat.base_uniform,
                        main_tex: main_tex.clone(),
                        dissolve_tex: dissolve_tex.clone(),
                        distortion_tex: distortion_tex.clone(),
                        blend_mode: parsed_mat.blend_mode,
                        double_sided: parsed_mat.double_sided,
                        refraction_enabled: parsed_mat.refraction_enabled,
                        live_uniform: Some(live_uniform.clone()),
                    });
                    let ent = commands
                        .spawn((
                            Mesh3d(mesh_handle.clone()),
                            MeshMaterial3d(mat_handle.clone()),
                            NotShadowCaster,
                            Transform::default(),
                            Visibility::Hidden,
                            layer.clone(),
                        ))
                        .id();
                    commands.entity(visuals.root).add_child(ent);
                    slots.push(ParticleVisualSlot {
                        entity: ent,
                        material: mat_handle,
                        live_uniform,
                        last_uniform: None,
                        mat_accum_sec: VFX_MAT_UPDATE_INTERVAL
                            + (slot_idx % 4) as f32 * (VFX_MAT_UPDATE_INTERVAL * 0.25),
                    });
                }

                let (common, use_shader_clock) = particle_layer_uniform(
                    parsed_mat,
                    sim,
                    lstate.local_time,
                    clock,
                    shader_clock,
                );
                for (i, slot) in slots.iter_mut().enumerate() {
                    if i >= needed {
                        set_vfx_vis_diff(slot.entity, Visibility::Hidden, visual_xforms, commands);
                        continue;
                    }
                    let pos_raw = particle_position(pool, i, parsed_mat.camera_offset, eff_cam_pos);
                    let pos = if is_local {
                        sim_origin + sim_rot * (pos_raw * sim.scale.max(0.05))
                    } else {
                        pos_raw
                    };
                    let sz = pool.size[i].max(0.004) * if is_local { sim.scale.max(0.05) } else { 1.0 };
                    let tr = if render_mode == "mesh" {
                        let q = pool.orientation[i];
                        let part_rot = Quat::from_xyzw(q.x, q.y, q.z, q.w);
                        let layer_rot = Quat::from_xyzw(
                            lstate.eval_rot.x,
                            lstate.eval_rot.y,
                            lstate.eval_rot.z,
                            lstate.eval_rot.w,
                        );
                        let layer_scale = Vec3::new(
                            lstate.eval_scale.x,
                            lstate.eval_scale.y,
                            lstate.eval_scale.z,
                        );
                        Transform {
                            translation: pos,
                            rotation: (if is_local { sim_rot } else { Quat::IDENTITY }) * part_rot * layer_rot,
                            scale: Vec3::splat(sz) * layer_scale,
                        }
                    } else if render_mode == "horizontalBillboard" {
                        Transform {
                            translation: pos,
                            rotation: Quat::from_rotation_y(pool.rot[i])
                                * Quat::from_rotation_x(-FRAC_PI_2),
                            scale: Vec3::splat(sz),
                        }
                    } else if render_mode == "stretchedBillboard" {
                        let vel = Vec3::new(pool.vel_x[i], pool.vel_y[i], pool.vel_z[i]);
                        let spd = vel.length();
                        let to_cam = (cam_pos - pos).normalize_or_zero();
                        let rot = if spd > 0.05 {
                            let axis_y = vel / spd;
                            let axis_x = axis_y.cross(to_cam).normalize_or_zero();
                            let axis_z = axis_x.cross(axis_y).normalize_or_zero();
                            if axis_x.length_squared() > 0.01 {
                                Quat::from_mat3(&Mat3::from_cols(axis_x, axis_y, axis_z))
                            } else {
                                cam_rot
                            }
                        } else {
                            cam_rot
                        };
                        let stretch_y =
                            sz * (*length_scale + spd * *velocity_scale * 10.0).max(1.0);
                        Transform {
                            translation: pos,
                            rotation: rot,
                            scale: Vec3::new(sz, stretch_y.max(sz), sz),
                        }
                    } else {
                        facing_billboard(pos, sz, pool.rot[i], cam_rot)
                    };

                    set_vfx_xform_vis_diff(
                        slot.entity,
                        tr,
                        Visibility::Inherited,
                        visual_xforms,
                        commands,
                    );

                    slot.mat_accum_sec += clock.raw_dt;
                    let should_eval_mat = clock.force_exact_time
                        || slot.last_uniform.is_none()
                        || shader_clock_mode_changed(&slot.last_uniform, use_shader_clock)
                        || slot.mat_accum_sec >= VFX_MAT_UPDATE_INTERVAL;
                    if !should_eval_mat {
                        continue;
                    }
                    if slot.mat_accum_sec >= VFX_MAT_UPDATE_INTERVAL {
                        slot.mat_accum_sec %= VFX_MAT_UPDATE_INTERVAL;
                    }

                    let u = particle_uniform(parsed_mat, common, sim, pool, i, &mut dummy_rng);
                    if let Some(ref prev) = slot.last_uniform {
                        if vfx_uniform_approx_eq(prev, &u) {
                            continue;
                        }
                    }
                    slot.last_uniform = Some(u);
                    write_vfx_material_uniform(
                        &slot.material,
                        &slot.live_uniform,
                        u,
                        vfx_mats,
                        &mut pending_uniforms,
                    );
                }
            }
            LayerVisualKind::Mesh {
                entity,
                material,
                live_uniform,
                parsed_mat,
                last_uniform,
                mat_accum_sec,
                shader_clock,
            } => {
                if !lstate.active {
                    set_vfx_vis_diff(*entity, Visibility::Hidden, visual_xforms, commands);
                    continue;
                }
                let local_offset =
                    Vec3::new(lstate.eval_pos.x, lstate.eval_pos.y, lstate.eval_pos.z) * sim.scale;
                let mut pos = sim_origin + sim_rot * local_offset;
                if parsed_mat.camera_offset.abs() > 1e-4 {
                    pos += (cam_pos - pos).normalize_or_zero() * parsed_mat.camera_offset;
                }
                let q = lstate.eval_rot;
                let layer_rot = Quat::from_xyzw(q.x, q.y, q.z, q.w);
                let sc = Vec3::new(
                    lstate.eval_scale.x,
                    lstate.eval_scale.y,
                    lstate.eval_scale.z,
                ) * sim.scale;
                let tr = Transform {
                    translation: pos,
                    rotation: sim_rot * layer_rot,
                    scale: sc,
                };
                set_vfx_xform_vis_diff(*entity, tr, Visibility::Inherited, visual_xforms, commands);

                let (mut u, use_shader_clock) = particle_layer_uniform(
                    parsed_mat,
                    sim,
                    lstate.local_time,
                    clock,
                    shader_clock,
                );
                *mat_accum_sec += clock.raw_dt;
                let should_eval_mat = clock.force_exact_time
                    || last_uniform.is_none()
                    || shader_clock_mode_changed(last_uniform, use_shader_clock)
                    || *mat_accum_sec >= VFX_MAT_UPDATE_INTERVAL;
                if !should_eval_mat {
                    continue;
                }
                if *mat_accum_sec >= VFX_MAT_UPDATE_INTERVAL {
                    *mat_accum_sec %= VFX_MAT_UPDATE_INTERVAL;
                }
                if let Some(ref ds_expr) = parsed_mat.distortion_strength_expr {
                    u.distortion_refraction.x = eval_scalar_expr(
                        Some(ds_expr),
                        lstate.norm_time,
                        &sim.params,
                        &mut dummy_rng,
                        0.04,
                    );
                }
                if let Some(ref op_expr) = parsed_mat.opacity_expr {
                    u.params0.z = eval_scalar_expr(
                        Some(op_expr),
                        lstate.norm_time,
                        &sim.params,
                        &mut dummy_rng,
                        1.0,
                    );
                }
                if parsed_mat.use_dissolve {
                    if let Some(ref dexpr) = parsed_mat.dissolve_progress_expr {
                        u.dissolve.x = eval_scalar_expr(
                            Some(dexpr),
                            lstate.norm_time,
                            &sim.params,
                            &mut dummy_rng,
                            u.dissolve.x,
                        );
                    }
                }
                if let Some(ref prev) = *last_uniform {
                    if vfx_uniform_approx_eq(prev, &u) {
                        continue;
                    }
                }
                *last_uniform = Some(u);
                write_vfx_material_uniform(
                    material,
                    live_uniform,
                    u,
                    vfx_mats,
                    &mut pending_uniforms,
                );
            }
            LayerVisualKind::Ribbon {
                entity,
                mesh,
                material,
                live_uniform,
                parsed_mat,
                visible,
                last_uniform,
                mat_accum_sec,
                mesh_accum_sec,
                shader_clock,
            } => {
                let Some(ref ribbon) = lstate.ribbon else {
                    continue;
                };
                if ribbon.nodes.len() < 2 {
                    if *visible {
                        set_vfx_vis_diff(*entity, Visibility::Hidden, visual_xforms, commands);
                        *visible = false;
                        *mesh_accum_sec = VFX_DYNAMIC_MESH_SYNC_INTERVAL;
                    }
                    continue;
                }
                let was_visible = *visible;
                *mesh_accum_sec += clock.raw_dt;
                let should_rebuild_mesh = clock.force_exact_time
                    || !was_visible
                    || *mesh_accum_sec >= VFX_DYNAMIC_MESH_SYNC_INTERVAL;
                if !should_rebuild_mesh {
                    continue;
                }
                if !was_visible {
                    *mesh_accum_sec =
                        (li % 3) as f32 * (VFX_DYNAMIC_MESH_SYNC_INTERVAL / 3.0);
                } else if *mesh_accum_sec >= VFX_DYNAMIC_MESH_SYNC_INTERVAL {
                    *mesh_accum_sec %= VFX_DYNAMIC_MESH_SYNC_INTERVAL;
                }
                *visible = true;
                let n = ribbon.nodes.len();
                let denom = (n - 1) as f32;
                if let Some(mut m) = meshes.get_mut(mesh) {
                    let prev_index_len = m.indices().map_or(0, |i| i.len());
                    let prev_nodes = if prev_index_len > 0 {
                        prev_index_len / 6 + 1
                    } else {
                        0
                    };
                    let min_nodes = 16usize;
                    let padded_nodes = if prev_nodes >= n
                        && prev_nodes >= min_nodes
                        && (prev_nodes <= min_nodes * 2 || n * 4 > prev_nodes)
                    {
                        prev_nodes
                    } else {
                        n.max(min_nodes).next_power_of_two()
                    };
                    let total_v = padded_nodes * 2;
                    let total_i = (padded_nodes - 1) * 6;

                    let needs_init = !matches!(
                        m.attribute(Mesh::ATTRIBUTE_POSITION),
                        Some(VertexAttributeValues::Float32x3(_))
                    );
                    if needs_init {
                        m.insert_attribute(Mesh::ATTRIBUTE_POSITION, vec![[0.0_f32; 3]; total_v]);
                        m.insert_attribute(
                            Mesh::ATTRIBUTE_NORMAL,
                            vec![[0.0_f32, 1.0, 0.0]; total_v],
                        );
                        m.insert_attribute(Mesh::ATTRIBUTE_UV_0, vec![[0.0_f32; 2]; total_v]);
                        m.insert_indices(Indices::U32(Vec::new()));
                    }
                    if let Some(VertexAttributeValues::Float32x3(positions)) =
                        m.attribute_mut(Mesh::ATTRIBUTE_POSITION)
                    {
                        positions.resize(total_v, [0.0; 3]);
                        for (i, node) in ribbon.nodes.iter().enumerate() {
                            positions[i * 2] = [node.pos.x, node.pos.y, node.pos.z];
                            positions[i * 2 + 1] = [node.tip_pos.x, node.tip_pos.y, node.tip_pos.z];
                        }
                        if n < padded_nodes {
                            let last = &ribbon.nodes[n - 1];
                            let tail = [last.pos.x, last.pos.y, last.pos.z];
                            positions[n * 2..total_v].fill(tail);
                        }
                    }
                    if let Some(VertexAttributeValues::Float32x3(normals)) =
                        m.attribute_mut(Mesh::ATTRIBUTE_NORMAL)
                    {
                        if normals.len() != total_v {
                            normals.resize(total_v, [0.0, 1.0, 0.0]);
                        }
                    }
                    if let Some(VertexAttributeValues::Float32x2(uvs)) =
                        m.attribute_mut(Mesh::ATTRIBUTE_UV_0)
                    {
                        uvs.resize(total_v, [1.0, 0.0]);
                        for i in 0..n {
                            let u = i as f32 / denom;
                            uvs[i * 2] = [u, 0.0];
                            uvs[i * 2 + 1] = [u, 1.0];
                        }
                    }
                    if let Some(Indices::U32(indices)) = m.indices_mut() {
                        if indices.len() != total_i {
                            indices.clear();
                            indices.reserve(total_i);
                            for i in 0..(padded_nodes as u32 - 1) {
                                let a = i * 2;
                                indices.extend_from_slice(&[a, a + 1, a + 2, a + 1, a + 3, a + 2]);
                            }
                        }
                    }
                    if total_i != prev_index_len {
                        if let Ok(mut mh) = mesh_handles.get_mut(*entity) {
                            mh.set_changed();
                        }
                    }
                }
                set_vfx_vis_diff(*entity, Visibility::Inherited, visual_xforms, commands);

                let (mut u, use_shader_clock) = particle_layer_uniform(
                    parsed_mat,
                    sim,
                    lstate.local_time,
                    clock,
                    shader_clock,
                );
                *mat_accum_sec += clock.raw_dt;
                let should_eval_mat = clock.force_exact_time
                    || last_uniform.is_none()
                    || shader_clock_mode_changed(last_uniform, use_shader_clock)
                    || *mat_accum_sec >= VFX_MAT_UPDATE_INTERVAL;
                if !should_eval_mat {
                    continue;
                }
                if *mat_accum_sec >= VFX_MAT_UPDATE_INTERVAL {
                    *mat_accum_sec %= VFX_MAT_UPDATE_INTERVAL;
                }
                if parsed_mat.use_dissolve {
                    if let Some(ref dexpr) = parsed_mat.dissolve_progress_expr {
                        u.dissolve.x = eval_scalar_expr(
                            Some(dexpr),
                            lstate.norm_time,
                            &sim.params,
                            &mut dummy_rng,
                            u.dissolve.x,
                        );
                    }
                }
                if let Some(ref prev) = *last_uniform {
                    if vfx_uniform_approx_eq(prev, &u) {
                        continue;
                    }
                }
                *last_uniform = Some(u);
                write_vfx_material_uniform(
                    material,
                    live_uniform,
                    u,
                    vfx_mats,
                    &mut pending_uniforms,
                );
            }
            LayerVisualKind::Light { entity, distance } => {
                if lstate.eval_light_intensity > 0.01 {
                    let local_offset =
                        Vec3::new(lstate.eval_pos.x, lstate.eval_pos.y, lstate.eval_pos.z)
                            * sim.scale;
                    let pos = sim_origin + sim_rot * local_offset;
                    set_vfx_xform_vis_diff(
                        *entity,
                        Transform::from_translation(pos),
                        Visibility::Inherited,
                        visual_xforms,
                        commands,
                    );
                    if let Ok(mut pl) = point_lights.get_mut(*entity) {
                        let c = lstate.eval_light_color;
                        // Match Three.js physical point light intensity under Exposure::BLENDER
                        let lumens_per_unit =
                            4.0 * std::f32::consts::PI / Exposure::BLENDER.exposure();
                        let next_color = Color::linear_rgb(c[0], c[1], c[2]);
                        let next_intensity = lstate.eval_light_intensity * lumens_per_unit * 1.4;
                        let next_range = (*distance * sim.scale).max(2.0);
                        if pl.color != next_color
                            || (pl.intensity - next_intensity).abs() > 1e-3
                            || (pl.range - next_range).abs() > 1e-3
                        {
                            pl.color = next_color;
                            pl.intensity = next_intensity;
                            pl.range = next_range;
                        }
                    }
                } else {
                    set_vfx_vis_diff(*entity, Visibility::Hidden, visual_xforms, commands);
                }
            }
        }
    }
}

fn sharp_bolt_spec(start: Vec3, end: Vec3, speed: f32, seed: f32) -> LightningArcSpec {
    LightningArcSpec {
        start,
        end,
        core_hex: 0xf3ffff,
        mid_hex: 0x39caff,
        outer_hex: 0x403aff,
        light_hex: 0,
        segments: 32,
        tendril_count: 1,
        branch_count: 3,
        spark_count: 0,
        jaggedness: 0.135,
        arch_height: 0.0,
        flow_speed: 1.6 * speed,
        crackle_rate: 12.0 * speed,
        seed,
        point_light_intensity: 0.0,
        point_light_distance: 0.0,
    }
}

fn ensure_lightning_visuals(
    bolt: &mut SceneLightningEntry,
    commands: &mut Commands,
    meshes: &mut Assets<Mesh>,
    arc_mats: &mut Assets<LightningArcMaterial>,
    flare_mats: &mut Assets<LightningFlareMaterial>,
) {
    if bolt.visuals.is_some() {
        return;
    }
    let layer = RenderLayers::layer(bolt.render_layer);
    let root = commands
        .spawn((
            Name::new(format!("LightningVisuals:{}", bolt.entity_id)),
            Transform::default(),
            Visibility::Visible,
            layer.clone(),
        ))
        .id();

    let sharp = bolt.preset == "sharp_bolt";
    let specs = if sharp {
        // Local geometry follows the full entity transform without rebaking on movement.
        commands.entity(bolt.entity).add_child(root);
        vec![sharp_bolt_spec(
            bolt.start,
            bolt.end,
            bolt.sharp_speed,
            bolt.seed as f32 * 0.01,
        )]
    } else if bolt.preset == "dojo_showcase" {
        dojo_showcase_arc_specs()
    } else {
        vec![LightningArcSpec {
            start: Vec3::new(0.0, 3.6, 0.0),
            end: Vec3::new(0.0, 0.08, 0.0),
            core_hex: 0xecfbff,
            mid_hex: 0x45dcff,
            outer_hex: 0x1b52ff,
            light_hex: 0x45c8ff,
            segments: 48,
            tendril_count: 2,
            branch_count: 5,
            spark_count: 18,
            jaggedness: 0.12,
            arch_height: 0.0,
            flow_speed: 1.0,
            crackle_rate: 15.0,
            seed: bolt.seed as f32 * 0.01,
            point_light_intensity: 1.2,
            point_light_distance: 6.0,
        }]
    };

    let boost = bolt.intensity.clamp(
        if bolt.preset == "sharp_bolt" {
            0.0
        } else {
            0.25
        },
        4.0,
    );
    let arc_count = specs.len().max(1);
    let mut arcs = Vec::with_capacity(specs.len());

    for (arc_idx, spec) in specs.into_iter().enumerate() {
        let stagger = arc_idx as f32 * (LIGHTNING_GEO_UPDATE_INTERVAL / arc_count as f32);
        arcs.push(spawn_lightning_arc(
            spec, sharp, boost, stagger, root, &layer, commands, meshes, arc_mats, flare_mats,
        ));
    }
    bolt.visuals = Some(LightningVisualGroup { root, arcs });
}

#[allow(clippy::too_many_arguments)]
fn spawn_lightning_arc(
    spec: LightningArcSpec,
    sharp: bool,
    boost: f32,
    geo_accum_sec: f32,
    root: Entity,
    layer: &RenderLayers,
    commands: &mut Commands,
    meshes: &mut Assets<Mesh>,
    arc_mats: &mut Assets<LightningArcMaterial>,
    flare_mats: &mut Assets<LightningFlareMaterial>,
) -> LightningArcVisual {
    let (
        ribbon_mesh_data,
        tendril_segments,
        branch_segments,
        main_range,
        tendril_ranges,
        branch_ranges,
    ) = allocate_lightning_ribbon_mesh(&spec);
    let ribbon_vert_count = (main_range.point_count
        + tendril_ranges.iter().map(|r| r.point_count).sum::<usize>()
        + branch_ranges.iter().map(|r| r.point_count).sum::<usize>())
        * 2;
    let ribbon_mesh = meshes.add(ribbon_mesh_data);

    let core_lin = hex_to_linear_rgb(spec.core_hex);
    let mid_lin = hex_to_linear_rgb(spec.mid_hex);
    let outer_lin = hex_to_linear_rgb(spec.outer_hex);

    let ribbon_uniform = LightningArcUniform {
        core_color: Vec4::new(core_lin.x, core_lin.y, core_lin.z, boost),
        mid_color: Vec4::new(mid_lin.x, mid_lin.y, mid_lin.z, 1.0),
        outer_color: Vec4::new(outer_lin.x, outer_lin.y, outer_lin.z, LIGHTNING_HDR_SCALE),
        params: Vec4::new(0.0, spec.flow_speed, 0.42, LIGHTNING_FOG_DENSITY),
    };
    let ribbon_live_uniform = LightningLiveUniformSlot::new();
    let ribbon_mat = arc_mats.add(LightningArcMaterial {
        uniform: ribbon_uniform,
        live_uniform: Some(ribbon_live_uniform.clone()),
    });

    let ribbon_ent = commands
        .spawn((
            Mesh3d(ribbon_mesh.clone()),
            MeshMaterial3d(ribbon_mat.clone()),
            NotShadowCaster,
            NoFrustumCulling,
            Transform::default(),
            Visibility::Visible,
            layer.clone(),
        ))
        .id();

    let total_quads = if sharp { 0 } else { 2 + spec.spark_count };
    commands.entity(root).add_child(ribbon_ent);
    let (flare, point_light) = if sharp {
        (None, None)
    } else {
        let flare_mesh = meshes.add(allocate_lightning_flare_mesh(total_quads));
        let flare_mat = flare_mats.add(LightningFlareMaterial {
            uniform: LightningFlareUniform {
                core_color: Vec4::new(core_lin.x, core_lin.y, core_lin.z, boost),
                mid_color: Vec4::new(mid_lin.x, mid_lin.y, mid_lin.z, LIGHTNING_HDR_SCALE),
                outer_color: Vec4::new(outer_lin.x, outer_lin.y, outer_lin.z, 0.0),
                params: Vec4::new(0.0, LIGHTNING_FOG_DENSITY, 0.0, 0.0),
            },
        });

        let flare_ent = commands
            .spawn((
                Mesh3d(flare_mesh.clone()),
                MeshMaterial3d(flare_mat.clone()),
                NotShadowCaster,
                NoFrustumCulling,
                Transform::default(),
                Visibility::Visible,
                layer.clone(),
            ))
            .id();

        let mid_pos = (spec.start + spec.end) * 0.5 + Vec3::Y * (spec.arch_height * 0.5);
        let l_lin = hex_to_linear_rgb(spec.light_hex);
        let lumens_per_unit = 4.0 * std::f32::consts::PI / Exposure::BLENDER.exposure();
        let pl_ent = commands
            .spawn((
                PointLight {
                    color: Color::linear_rgb(l_lin.x, l_lin.y, l_lin.z),
                    intensity: spec.point_light_intensity * boost * lumens_per_unit * 2.2,
                    range: spec.point_light_distance.max(7.5),
                    shadow_maps_enabled: false,
                    ..default()
                },
                Transform::from_translation(mid_pos),
                layer.clone(),
            ))
            .id();
        commands.entity(root).add_children(&[flare_ent, pl_ent]);
        (Some((flare_mesh, flare_mat)), Some(pl_ent))
    };

    let main_count = spec.segments + 1;
    let max_scratch = (tendril_segments + 1).max(branch_segments + 1);
    let mut sparks = Vec::with_capacity(spec.spark_count);
    for i in 0..spec.spark_count {
        let s = spec.seed * 17.0 + i as f32 * 3.19;
        let lifetime = 0.45 + lightning_hash01(s + 1.1) * 0.65;
        sparks.push(LightningSparkParticle {
            t: 0.08 + lightning_hash01(s + 2.3) * 0.84,
            age: lightning_hash01(s + 3.7) * lifetime,
            lifetime,
            offset: Vec3::ZERO,
            vel: Vec3::new(
                lightning_hash_signed(s + 4.1) * 0.42,
                0.18 + lightning_hash01(s + 5.3) * 0.55,
                lightning_hash_signed(s + 6.7) * 0.42,
            ),
            size: 0.045 + lightning_hash01(s + 7.9) * 0.065,
            seed: lightning_hash01(s + 9.2),
        });
    }

    let flare_vert_count = total_quads * 4;
    LightningArcVisual {
        ribbon_ent,
        spec,
        ribbon_mesh,
        ribbon_mat,
        ribbon_live_uniform,
        ribbon_uniform,
        sharp,
        flare,
        point_light,
        tendril_segments,
        branch_segments,
        main_range,
        tendril_ranges,
        branch_ranges,
        main_pts: vec![Vec3::ZERO; main_count],
        scratch_pts: vec![Vec3::ZERO; max_scratch],
        kink_u_a: vec![0.0; main_count],
        kink_v_a: vec![0.0; main_count],
        kink_u_b: vec![0.0; main_count],
        kink_v_b: vec![0.0; main_count],
        branch_kink_u: vec![0.0; branch_segments + 1],
        branch_kink_v: vec![0.0; branch_segments + 1],
        ribbon_pos: vec![[0.0; 3]; ribbon_vert_count],
        ribbon_tan: vec![[0.0, 1.0, 0.0]; ribbon_vert_count],
        ribbon_uv: vec![[0.0, 0.05]; ribbon_vert_count],
        ribbon_meta: vec![[0.0; 4]; ribbon_vert_count],
        flare_pos: vec![[0.0; 3]; flare_vert_count],
        flare_meta: vec![[0.0; 4]; flare_vert_count],
        cached_step_index: -999_999,
        geo_accum_sec,
        last_boost: boost,
        sparks,
    }
}

#[allow(clippy::too_many_arguments)]
fn sync_lightning_visuals(
    bolt: &mut SceneLightningEntry,
    origin: Vec3,
    sim_dt: f32,
    raw_dt: f32,
    commands: &mut Commands,
    meshes: &mut Assets<Mesh>,
    arc_mats: &mut Assets<LightningArcMaterial>,
    mut pending_lightning: Option<&mut LightningPendingUniformWrites>,
    flare_mats: &mut Assets<LightningFlareMaterial>,
    point_lights: &mut Query<&mut PointLight>,
    visual_xforms: &mut Query<(&mut Transform, &mut Visibility)>,
) -> usize {
    if bolt.preset == "sharp_bolt"
        && (bolt.start.distance_squared(bolt.end) < 1e-8 || bolt.intensity == 0.0)
    {
        return 0;
    }
    ensure_lightning_visuals(bolt, commands, meshes, arc_mats, flare_mats);
    let Some(ref mut vis) = bolt.visuals else {
        return 0;
    };
    let boost = bolt.intensity.clamp(
        if bolt.preset == "sharp_bolt" {
            0.0
        } else {
            0.25
        },
        4.0,
    );
    let mut total_particles = 0usize;
    for arc in &mut vis.arcs {
        arc.update_in_place(
            origin,
            sim_dt,
            raw_dt,
            bolt.phase,
            boost,
            meshes,
            arc_mats,
            pending_lightning.as_deref_mut(),
            flare_mats,
            point_lights,
            visual_xforms,
        );
        total_particles += arc.spec.segments + arc.spec.spark_count + 2;
    }
    total_particles
}

#[derive(SystemParam)]
pub struct VfxRenderAssets<'w> {
    builtins: ResMut<'w, VfxBuiltinAssets>,
    meshes: ResMut<'w, Assets<Mesh>>,
    images: ResMut<'w, Assets<Image>>,
    vfx_mats: ResMut<'w, Assets<VfxUberMaterial>>,
    pending_vfx_uniforms: Option<ResMut<'w, VfxPendingUniformWrites>>,
    lightning_arc_mats: ResMut<'w, Assets<LightningArcMaterial>>,
    pending_lightning_uniforms: Option<ResMut<'w, LightningPendingUniformWrites>>,
    lightning_flare_mats: ResMut<'w, Assets<LightningFlareMaterial>>,
    active_refraction: Option<ResMut<'w, dojo_render::render_features::ActiveRefractionVfx>>,
}

#[derive(SystemParam)]
pub struct VfxRenderQueries<'w, 's> {
    globals: Query<'w, 's, &'static GlobalTransform>,
    point_lights: Query<'w, 's, &'static mut PointLight>,
    visual_xforms: Query<'w, 's, (&'static mut Transform, &'static mut Visibility)>,
    aabbs: Query<'w, 's, &'static mut Aabb>,
    mesh_handles: Query<'w, 's, &'static mut Mesh3d>,
    view_vis: Query<'w, 's, &'static ViewVisibility>,
}

/// Bevy system stepping `VfxInstanceSim` / `AnimNotifyVfxBridge` / `lightningVfx` for the active
/// viewport (`Edit`, `Pie`, or `Preview`), syncing real 3D `VfxUberMaterial` & HDR plasma ribbon
/// meshes, and publishing live particle/instance counts to telemetry.
#[allow(clippy::too_many_arguments)]
pub fn step_vfx_render_system(
    mut commands: Commands,
    real_time: Res<Time<Real>>,
    sim_time: Res<Time>,
    active_viewport: Res<ActiveViewportState>,
    edit_world: Res<EditWorldState>,
    pie_slot: Res<PieWorldSlot>,
    mut vfx_state: ResMut<VfxRenderSystemState>,
    mut preview_world: ResMut<AssetPreviewWorld>,
    mut assets: VfxRenderAssets,
    mut debug_draw: ResMut<DebugDrawBuffer>,
    mut telemetry: ResMut<TelemetryBuffer>,
    queries: VfxRenderQueries,
) {
    let VfxRenderQueries {
        globals,
        mut point_lights,
        mut visual_xforms,
        mut aabbs,
        mut mesh_handles,
        view_vis,
    } = queries;
    // Prewarm procedural VFX textures & meshes once on startup so first-cast combat VFX
    // never hitch the main thread with synchronous 256×256 CPU texture synthesis.
    assets.builtins.prewarm_all(&mut assets.images, &mut assets.meshes);

    // Clean up any stale visual roots queued on scene reload / PIE exit / hot-doc upgrade / preview reload
    for old_root in vfx_state
        .pending_despawn_roots
        .drain(..)
        .chain(preview_world.pending_despawn_roots.drain(..))
    {
        if let Ok(mut ec) = commands.get_entity(old_root) {
            ec.despawn();
        }
    }

    let raw_dt = real_time.delta_secs().min(1.0 / 20.0);
    let globals_time = sim_time.elapsed_secs_wrapped();
    let mut active_instances = 0usize;
    let mut active_particles = 0usize;

    let cam_ent = match active_viewport.target {
        ViewportTargetKind::Preview => preview_world.camera_entity.or(edit_world.camera_entity),
        ViewportTargetKind::Pie => pie_slot
            .active
            .as_ref()
            .map(|p| p.camera_entity)
            .or(edit_world.camera_entity),
        ViewportTargetKind::Edit => edit_world.camera_entity,
    };
    let (cam_pos, cam_rot) = cam_ent
        .and_then(|e| globals.get(e).ok())
        .map(|g| {
            let (_, rot, pos) = g.to_scale_rotation_translation();
            (pos, rot)
        })
        .unwrap_or((Vec3::new(0.0, 4.0, 10.0), Quat::IDENTITY));

    match active_viewport.target {
        ViewportTargetKind::Edit => {
            for entry in &mut vfx_state.edit_players {
                if !entry.preview_in_edit {
                    continue;
                }
                if let Ok(gtr) = globals.get(entry.entity) {
                    let (_, rot, p) = gtr.to_scale_rotation_translation();
                    entry.sim.origin = GlamVec3::new(p.x, p.y, p.z);
                    entry.sim.rotation = glam::Quat::from_xyzw(rot.x, rot.y, rot.z, rot.w);
                }
                if entry.auto_play && raw_dt > 0.0 {
                    entry.sim.step(raw_dt);
                }
                sync_player_visuals(
                    entry,
                    VfxSyncClock {
                        raw_dt,
                        globals_time,
                        force_exact_time: !entry.auto_play,
                    },
                    cam_pos,
                    cam_rot,
                    &mut commands,
                    &mut assets.builtins,
                    &mut assets.meshes,
                    &mut assets.images,
                    &mut assets.vfx_mats,
                    assets.pending_vfx_uniforms.as_deref_mut(),
                    &mut assets.lightning_arc_mats,
                    assets.pending_lightning_uniforms.as_deref_mut(),
                    &mut assets.lightning_flare_mats,
                    &mut point_lights,
                    &mut visual_xforms,
                    &mut aabbs,
                    &mut mesh_handles,
                    &view_vis,
                );
                active_instances += 1;
                active_particles += entry.sim.total_alive_particles();
            }
            for bolt in &mut vfx_state.edit_lightnings {
                if raw_dt > 0.0 {
                    bolt.phase += raw_dt;
                }
                let origin = globals
                    .get(bolt.entity)
                    .map(|g| g.translation())
                    .unwrap_or(Vec3::ZERO);
                let pts = sync_lightning_visuals(
                    bolt,
                    origin,
                    raw_dt,
                    raw_dt,
                    &mut commands,
                    &mut assets.meshes,
                    &mut assets.lightning_arc_mats,
                    assets.pending_lightning_uniforms.as_deref_mut(),
                    &mut assets.lightning_flare_mats,
                    &mut point_lights,
                    &mut visual_xforms,
                );
                active_instances += 1;
                active_particles += pts;
            }
        }
        ViewportTargetKind::Pie => {
            let (pie_paused, pie_time_scale, manual_step_dt) = match pie_slot.active.as_ref() {
                Some(pie) => (
                    pie.paused
                        || pie
                            .browser_scripts
                            .as_ref()
                            .is_some_and(|host| !host.ready),
                    if pie.time_scale.is_finite() {
                        pie.time_scale.clamp(0.0, 4.0)
                    } else {
                        1.0
                    },
                    pie.active_step_dt,
                ),
                None => (true, 0.0, None),
            };
            let pie_dt = if let Some(step_dt) = manual_step_dt {
                step_dt
            } else if pie_paused {
                0.0
            } else {
                (real_time.delta_secs() * pie_time_scale).min(1.0 / 20.0)
            };
            let eff_raw_dt = manual_step_dt.unwrap_or(raw_dt);
            let force_exact_pie = manual_step_dt.is_some() || pie_paused;

            let (bridge_inst, bridge_parts) = vfx_state.bridge.step_all(pie_dt);
            for sim in vfx_state.bridge.active_instances.values() {
                draw_vfx_sim_to_debug_buffer(sim, &mut debug_draw);
            }
            active_instances += bridge_inst;
            active_particles += bridge_parts;

            {
                let _span = bevy::log::tracing::info_span!("vfx_pie_players").entered();
                for entry in &mut vfx_state.pie_players {
                    if let Ok(gtr) = globals.get(entry.entity) {
                        let (_, rot, p) = gtr.to_scale_rotation_translation();
                        entry.sim.origin = GlamVec3::new(p.x, p.y, p.z);
                        entry.sim.rotation = glam::Quat::from_xyzw(rot.x, rot.y, rot.z, rot.w);
                    }
                    if entry.auto_play && pie_dt > 0.0 {
                        entry.sim.step(pie_dt);
                    }
                    sync_player_visuals(
                        entry,
                        VfxSyncClock {
                            raw_dt: eff_raw_dt,
                            globals_time,
                            force_exact_time: force_exact_pie || !entry.auto_play,
                        },
                        cam_pos,
                        cam_rot,
                        &mut commands,
                        &mut assets.builtins,
                        &mut assets.meshes,
                        &mut assets.images,
                        &mut assets.vfx_mats,
                        assets.pending_vfx_uniforms.as_deref_mut(),
                        &mut assets.lightning_arc_mats,
                        assets.pending_lightning_uniforms.as_deref_mut(),
                        &mut assets.lightning_flare_mats,
                        &mut point_lights,
                        &mut visual_xforms,
                        &mut aabbs,
                        &mut mesh_handles,
                        &view_vis,
                    );
                    active_instances += 1;
                    active_particles += entry.sim.total_alive_particles();
                }
            }
            if !vfx_state.pie_script_vfx.is_empty() {
                let _span = bevy::log::tracing::info_span!("vfx_pie_script_vfx").entered();
                let pie_ref = pie_slot.active.as_ref();
                let mut i = 0;
                while i < vfx_state.pie_script_vfx.len() {
                    let remove_now = {
                        let entry = &mut vfx_state.pie_script_vfx[i];
                        if let (Some(pie), Some(ref pid)) = (pie_ref, &entry.parent_entity_id) {
                            let mut attached_pos = None;
                            let mut attached_rot: Option<glam::Quat> = None;
                            if let Some(ref bone_name) = entry.bone_name {
                                if pie.player_entity_id.as_deref() == Some(pid.as_str()) {
                                    if let (Some(ref anim), Some(ref cc)) =
                                        (&pie.player_anim, &pie.player_cc)
                                    {
                                        let cq = glam::Quat::from_xyzw(
                                            cc.quaternion.x,
                                            cc.quaternion.y,
                                            cc.quaternion.z,
                                            cc.quaternion.w,
                                        );
                                        attached_rot = Some(cq);
                                        attached_pos = anim
                                            .bone_world_position(bone_name, cc.position, cc.quaternion)
                                            .map(|p| {
                                                GlamVec3::new(p.x, p.y, p.z) + cq * entry.offset
                                            });
                                    }
                                } else if let (Some(anim), Some(&ent)) =
                                    (pie.entity_anims.get(pid), pie.entity_map.get(pid))
                                {
                                    if let Ok(gtr) = globals.get(ent) {
                                        let (sc, rot, p) = gtr.to_scale_rotation_translation();
                                        let gp = GlamVec3::new(p.x, p.y, p.z);
                                        let gq = glam::Quat::from_xyzw(rot.x, rot.y, rot.z, rot.w);
                                        let gs = GlamVec3::new(sc.x, sc.y, sc.z);
                                        if let Some((bpos, brot)) =
                                            anim.bone_world_pose(bone_name, gp, gq, gs)
                                        {
                                            attached_rot = Some(brot);
                                            attached_pos = Some(bpos + brot * entry.offset);
                                        }
                                    }
                                }
                            }
                            if attached_pos.is_none() {
                                if let Some(&ent) = pie.entity_map.get(pid) {
                                    if let Ok(gtr) = globals.get(ent) {
                                        let (_, rot, p) = gtr.to_scale_rotation_translation();
                                        let gq = glam::Quat::from_xyzw(rot.x, rot.y, rot.z, rot.w);
                                        attached_rot = Some(gq);
                                        attached_pos = Some(
                                            GlamVec3::new(p.x, p.y, p.z) + gq * entry.offset,
                                        );
                                    }
                                }
                            }
                            if let Some(pos) = attached_pos {
                                entry.player.sim.origin = pos;
                            }
                            if let Some(parent_rot) = attached_rot {
                                entry.player.sim.rotation = parent_rot * entry.base_rotation;
                            }
                        }
                        if pie_dt > 0.0 {
                            entry.player.sim.step(pie_dt);
                        }
                        sync_player_visuals(
                            &mut entry.player,
                            VfxSyncClock {
                                raw_dt: eff_raw_dt,
                                globals_time,
                                force_exact_time: force_exact_pie,
                            },
                            cam_pos,
                            cam_rot,
                            &mut commands,
                            &mut assets.builtins,
                            &mut assets.meshes,
                            &mut assets.images,
                            &mut assets.vfx_mats,
                            assets.pending_vfx_uniforms.as_deref_mut(),
                            &mut assets.lightning_arc_mats,
                            assets.pending_lightning_uniforms.as_deref_mut(),
                            &mut assets.lightning_flare_mats,
                            &mut point_lights,
                            &mut visual_xforms,
                            &mut aabbs,
                            &mut mesh_handles,
                            &view_vis,
                        );
                        active_instances += 1;
                        active_particles += entry.player.sim.total_alive_particles();
                        pie_dt > 0.0
                            && entry.auto_destroy
                            && !entry.player.sim.doc.looping
                            && (entry.player.sim.emission_stopped
                                || entry.player.sim.time >= entry.player.sim.doc.duration)
                            && entry.player.sim.total_alive_particles() == 0
                    };
                    if remove_now {
                        let removed = vfx_state.pie_script_vfx.swap_remove(i);
                        if let Some(vis) = removed.player.visuals {
                            vfx_state.pending_despawn_roots.push(vis.root);
                        }
                    } else {
                        i += 1;
                    }
                }
            }
            for bolt in &mut vfx_state.pie_lightnings {
                if pie_dt > 0.0 {
                    bolt.phase += pie_dt;
                }
                let origin = globals
                    .get(bolt.entity)
                    .map(|g| g.translation())
                    .unwrap_or(Vec3::ZERO);
                let pts = sync_lightning_visuals(
                    bolt,
                    origin,
                    pie_dt,
                    raw_dt,
                    &mut commands,
                    &mut assets.meshes,
                    &mut assets.lightning_arc_mats,
                    assets.pending_lightning_uniforms.as_deref_mut(),
                    &mut assets.lightning_flare_mats,
                    &mut point_lights,
                    &mut visual_xforms,
                );
                active_instances += 1;
                active_particles += pts;
            }
        }
        ViewportTargetKind::Preview => {
            let paused = preview_world.paused;
            let time_scale = if preview_world.time_scale.is_finite() {
                preview_world.time_scale.clamp(0.0, 4.0)
            } else {
                1.0
            };
            let active_owner = preview_world.active_owner_id.clone();

            let build_anim_vfx_entry = |slot_ent: Entity,
                                        vn: &PreviewVfxNotifyDoc,
                                        placement: Transform,
                                        bone_local_pos: Option<Vec3>,
                                        bridge: &AnimNotifyVfxBridge,
                                        seq: usize|
             -> AnimPreviewVfxEntry {
                let norm_path = norm_vfx_path(&vn.vfx);
                let (mut doc, using_fallback) = match bridge.get_vfx_doc(&norm_path) {
                    Some(d) => (d.clone(), false),
                    None => (fallback_procedural_vfx_doc(&norm_path), true),
                };
                doc.looping = vn.is_state;
                let mut player = SceneVfxPlayerEntry::new_preview(
                    format!("anim_preview:{}:{}:{}", vn.id, seq, norm_path),
                    slot_ent,
                    norm_path,
                    doc,
                    using_fallback,
                    1337,
                );
                let rot_q = Quat::from_euler(
                    EulerRot::XYZ,
                    vn.rotation_deg[0].to_radians(),
                    vn.rotation_deg[1].to_radians(),
                    vn.rotation_deg[2].to_radians(),
                );
                let base_rotation = glam::Quat::from_xyzw(rot_q.x, rot_q.y, rot_q.z, rot_q.w);
                let offset = GlamVec3::new(vn.offset[0], vn.offset[1], vn.offset[2]);
                let char_pos = GlamVec3::new(
                    placement.translation.x,
                    placement.translation.y,
                    placement.translation.z,
                );
                let char_rot = glam::Quat::from_xyzw(
                    placement.rotation.x,
                    placement.rotation.y,
                    placement.rotation.z,
                    placement.rotation.w,
                );
                let local_anchor = bone_local_pos
                    .map(|bp| GlamVec3::new(bp.x, bp.y, bp.z) + offset)
                    .unwrap_or(offset);
                player.sim.origin = char_pos + char_rot * local_anchor;
                player.sim.rotation = char_rot * base_rotation;
                player.sim.scale = vn.scale.max(0.05);
                AnimPreviewVfxEntry {
                    notify_id: vn.id.clone(),
                    is_state: vn.is_state,
                    start_sec: vn.start_sec,
                    end_sec: vn.end_sec,
                    bone_name: vn.bone.clone(),
                    offset,
                    base_rotation,
                    scale: vn.scale.max(0.05),
                    attached: vn.attached,
                    destroy_at_end: vn.destroy_at_end,
                    player,
                }
            };

            let despawn_anim_vfx = |players: &mut Vec<AnimPreviewVfxEntry>, commands: &mut Commands| {
                for mut e in players.drain(..) {
                    if let Some(old_root) = e.player.take_visuals_root() {
                        if let Ok(mut ec) = commands.get_entity(old_root) {
                            ec.despawn();
                        }
                    }
                }
            };

            let slot_entities: Vec<Entity> = preview_world.pool.iter().map(|s| s.entity).collect();
            for (owner_id, sess) in preview_world.sessions.iter_mut() {
                let is_active = active_owner.as_deref() == Some(owner_id.as_str())
                    && active_viewport.id == *owner_id;
                if let Some(ref mut entry) = sess.vfx_player {
                    if !is_active {
                        entry.set_visuals_visibility(&mut visual_xforms, &mut commands, false);
                        continue;
                    }
                    if !paused {
                        let step_dt = raw_dt * time_scale;
                        if step_dt > 0.0 {
                            entry.sim.step(step_dt);
                            sess.time_sec = entry.sim.time;
                        }
                    }
                    telemetry.slots[TELEMETRY_ACTIVE_CLIP_TIME] = sess.time_sec;
                    telemetry.slots[TELEMETRY_ACTIVE_CLIP_DURATION] = sess.duration_sec;
                    // Always sync 3D VfxUberMaterial visuals (force_exact_time when paused so seek(t) updates immediately)
                    sync_player_visuals(
                        entry,
                        VfxSyncClock {
                            raw_dt: if paused {
                                VFX_MAT_UPDATE_INTERVAL
                            } else {
                                raw_dt
                            },
                            globals_time,
                            force_exact_time: paused,
                        },
                        cam_pos,
                        cam_rot,
                        &mut commands,
                        &mut assets.builtins,
                        &mut assets.meshes,
                        &mut assets.images,
                        &mut assets.vfx_mats,
                        assets.pending_vfx_uniforms.as_deref_mut(),
                        &mut assets.lightning_arc_mats,
                        assets.pending_lightning_uniforms.as_deref_mut(),
                        &mut assets.lightning_flare_mats,
                        &mut point_lights,
                        &mut visual_xforms,
                        &mut aabbs,
                        &mut mesh_handles,
                        &view_vis,
                    );
                    entry.set_visuals_visibility(&mut visual_xforms, &mut commands, true);
                    active_instances += 1;
                    active_particles += entry.sim.total_alive_particles();
                }

                if sess.mode == PreviewAssetMode::Animation {
                    if !is_active {
                        for anim_vfx in &sess.anim_vfx_players {
                            anim_vfx
                                .player
                                .set_visuals_visibility(&mut visual_xforms, &mut commands, false);
                        }
                        continue;
                    }
                    let slot_ent = slot_entities
                        .get(sess.slot_index)
                        .copied()
                        .unwrap_or(Entity::PLACEHOLDER);
                    let Some(ref skeletal_preview) = sess.skeletal_preview else {
                        continue;
                    };
                    let notifies = skeletal_preview.animation_vfx_notifies();
                    let anim_looping = skeletal_preview.animation_looping();
                    let curr_t = sess.time_sec;
                    let dur = sess.duration_sec.max(1e-4);
                    let prev_t = sess.anim_vfx_prev_time;
                    let rev_changed = sess.anim_vfx_last_revision != sess.timeline_revision;
                    let is_loop_wrap = !paused
                        && !rev_changed
                        && anim_looping
                        && prev_t.is_some_and(|pt| curr_t < pt);
                    let needs_scrub_rebuild = rev_changed
                        || prev_t.is_none()
                        || (paused && prev_t != Some(curr_t))
                        || (!paused && !is_loop_wrap && prev_t.is_some_and(|pt| curr_t < pt));

                    if needs_scrub_rebuild {
                        despawn_anim_vfx(&mut sess.anim_vfx_players, &mut commands);
                        for (idx, vn) in notifies.iter().enumerate() {
                            let (placement, bone_pos) =
                                skeletal_preview.active_placement_and_bone_pos(vn.bone.as_deref());
                            if vn.is_state {
                                if curr_t >= vn.start_sec && curr_t <= vn.end_sec {
                                    let mut e = build_anim_vfx_entry(
                                        slot_ent,
                                        vn,
                                        placement,
                                        bone_pos,
                                        &vfx_state.bridge,
                                        idx,
                                    );
                                    e.player.sim.seek((curr_t - vn.start_sec).max(0.0));
                                    sess.anim_vfx_players.push(e);
                                }
                            } else if curr_t >= vn.start_sec {
                                let mut e = build_anim_vfx_entry(
                                    slot_ent,
                                    vn,
                                    placement,
                                    bone_pos,
                                    &vfx_state.bridge,
                                    idx,
                                );
                                let vfx_dur = e.player.sim.doc.duration.max(0.1);
                                if curr_t <= vn.start_sec + vfx_dur {
                                    e.player.sim.seek((curr_t - vn.start_sec).max(0.0));
                                    sess.anim_vfx_players.push(e);
                                }
                            }
                        }
                    } else if !paused {
                        let pt = prev_t.unwrap_or(0.0);
                        for (idx, vn) in notifies.iter().enumerate() {
                            if !vn.is_state {
                                let hit = if is_loop_wrap {
                                    (vn.start_sec > pt && vn.start_sec <= dur)
                                        || (vn.start_sec >= 0.0 && vn.start_sec <= curr_t)
                                } else {
                                    let include_start = pt == 0.0 && curr_t > 0.0;
                                    if include_start {
                                        vn.start_sec >= pt && vn.start_sec <= curr_t
                                    } else {
                                        vn.start_sec > pt && vn.start_sec <= curr_t
                                    }
                                };
                                if hit {
                                    let (placement, bone_pos) = skeletal_preview
                                        .active_placement_and_bone_pos(vn.bone.as_deref());
                                    let mut e = build_anim_vfx_entry(
                                        slot_ent,
                                        vn,
                                        placement,
                                        bone_pos,
                                        &vfx_state.bridge,
                                        idx,
                                    );
                                    let elapsed_since = if curr_t >= vn.start_sec {
                                        curr_t - vn.start_sec
                                    } else {
                                        0.0
                                    };
                                    if elapsed_since > 1e-4 {
                                        e.player.sim.seek(elapsed_since);
                                    }
                                    sess.anim_vfx_players.push(e);
                                }
                            } else {
                                let inside = curr_t >= vn.start_sec && curr_t <= vn.end_sec;
                                let active_idx = sess.anim_vfx_players.iter().position(|p| {
                                    p.is_state
                                        && p.notify_id == vn.id
                                        && !p.player.sim.emission_stopped
                                });
                                if inside && active_idx.is_none() {
                                    let (placement, bone_pos) = skeletal_preview
                                        .active_placement_and_bone_pos(vn.bone.as_deref());
                                    let mut e = build_anim_vfx_entry(
                                        slot_ent,
                                        vn,
                                        placement,
                                        bone_pos,
                                        &vfx_state.bridge,
                                        idx,
                                    );
                                    e.player.sim.seek((curr_t - vn.start_sec).max(0.0));
                                    sess.anim_vfx_players.push(e);
                                } else if !inside {
                                    if let Some(ai) = active_idx {
                                        if sess.anim_vfx_players[ai].destroy_at_end {
                                            let mut removed = sess.anim_vfx_players.swap_remove(ai);
                                            if let Some(old_root) = removed.player.take_visuals_root()
                                            {
                                                if let Ok(mut ec) = commands.get_entity(old_root) {
                                                    ec.despawn();
                                                }
                                            }
                                        } else {
                                            let e = &mut sess.anim_vfx_players[ai];
                                            e.player.sim.doc.looping = false;
                                            e.player.sim.emission_stopped = true;
                                        }
                                    }
                                }
                            }
                        }
                    }

                    let step_dt = if paused || needs_scrub_rebuild {
                        0.0
                    } else {
                        raw_dt * time_scale
                    };
                    let force_mat = paused || needs_scrub_rebuild;
                    let mut i = 0;
                    while i < sess.anim_vfx_players.len() {
                        let remove_now = {
                            let anim_vfx = &mut sess.anim_vfx_players[i];
                            if anim_vfx.attached {
                                let (placement, bone_pos) = skeletal_preview
                                    .active_placement_and_bone_pos(anim_vfx.bone_name.as_deref());
                                let char_pos = GlamVec3::new(
                                    placement.translation.x,
                                    placement.translation.y,
                                    placement.translation.z,
                                );
                                let char_rot = glam::Quat::from_xyzw(
                                    placement.rotation.x,
                                    placement.rotation.y,
                                    placement.rotation.z,
                                    placement.rotation.w,
                                );
                                let local_anchor = bone_pos
                                    .map(|bp| GlamVec3::new(bp.x, bp.y, bp.z) + anim_vfx.offset)
                                    .unwrap_or(anim_vfx.offset);
                                anim_vfx.player.sim.origin = char_pos + char_rot * local_anchor;
                                anim_vfx.player.sim.rotation = char_rot * anim_vfx.base_rotation;
                            }
                            if step_dt > 0.0 {
                                anim_vfx.player.sim.step(step_dt);
                            }
                            sync_player_visuals(
                                &mut anim_vfx.player,
                                VfxSyncClock {
                                    raw_dt: if force_mat {
                                        VFX_MAT_UPDATE_INTERVAL
                                    } else {
                                        raw_dt
                                    },
                                    globals_time,
                                    force_exact_time: force_mat,
                                },
                                cam_pos,
                                cam_rot,
                                &mut commands,
                                &mut assets.builtins,
                                &mut assets.meshes,
                                &mut assets.images,
                                &mut assets.vfx_mats,
                                assets.pending_vfx_uniforms.as_deref_mut(),
                                &mut assets.lightning_arc_mats,
                                assets.pending_lightning_uniforms.as_deref_mut(),
                                &mut assets.lightning_flare_mats,
                                &mut point_lights,
                                &mut visual_xforms,
                                &mut aabbs,
                                &mut mesh_handles,
                                &view_vis,
                            );
                            anim_vfx.player.set_visuals_visibility(
                                &mut visual_xforms,
                                &mut commands,
                                true,
                            );
                            active_instances += 1;
                            active_particles += anim_vfx.player.sim.total_alive_particles();
                            !anim_vfx.player.sim.doc.looping
                                && (anim_vfx.player.sim.emission_stopped
                                    || anim_vfx.player.sim.time >= anim_vfx.player.sim.doc.duration)
                                && anim_vfx.player.sim.total_alive_particles() == 0
                        };
                        if remove_now {
                            let mut removed = sess.anim_vfx_players.swap_remove(i);
                            if let Some(old_root) = removed.player.take_visuals_root() {
                                if let Ok(mut ec) = commands.get_entity(old_root) {
                                    ec.despawn();
                                }
                            }
                        } else {
                            i += 1;
                        }
                    }

                    sess.anim_vfx_prev_time = Some(curr_t);
                    sess.anim_vfx_last_revision = sess.timeline_revision;
                }
            }
        }
    }

    let any_refraction = match active_viewport.target {
        ViewportTargetKind::Pie => {
            vfx_state.pie_players.iter().any(SceneVfxPlayerEntry::has_active_refraction)
                || vfx_state
                    .pie_script_vfx
                    .iter()
                    .any(|s| s.player.has_active_refraction())
        }
        ViewportTargetKind::Edit => vfx_state
            .edit_players
            .iter()
            .any(|p| p.preview_in_edit && p.has_active_refraction()),
        ViewportTargetKind::Preview => preview_world.sessions.values().any(|s| {
            s.vfx_player
                .as_ref()
                .is_some_and(SceneVfxPlayerEntry::has_active_refraction)
                || s.anim_vfx_players
                    .iter()
                    .any(|a| a.player.has_active_refraction())
        }),
    };
    if let Some(ref mut active_refract) = assets.active_refraction {
        if active_refract.0 != any_refraction {
            active_refract.0 = any_refraction;
        }
    }

    telemetry.slots[TELEMETRY_VFX_ACTIVE_INSTANCES] = active_instances as f32;
    telemetry.slots[TELEMETRY_VFX_ACTIVE_PARTICLES] = active_particles as f32;
}

#[cfg(test)]
mod tests {
    use super::{
        fallback_procedural_vfx_doc, parse_layer_material, step_vfx_render_system, LayerVisualKind,
        SceneLightningEntry, SceneVfxPlayerEntry, ScriptedPieVfxEntry, VfxRenderSystemState,
        VfxShaderClockLatch, VfxSyncClock,
    };
    use crate::{
        ActiveViewportState, AssetPreviewWorld, BrowserPieScripts, EditWorldState, MotionTrail,
        PieRuntimeState, PieWorldSlot, TelemetryBuffer, LAYER_PIE_WORLD,
    };
    use bevy::{ecs::system::RunSystemOnce, prelude::*};
    use dojo_physics::PhysicsWorld;
    use dojo_render::{
        DebugDrawBuffer, LightningArcMaterial, LightningFlareMaterial, VfxBuiltinAssets,
        VfxUberMaterial, VFX_FLAG_DISTORTION, VFX_FLAG_REFRACTION, VFX_FLAG_REFRACTION_GRAVITY,
        VFX_FLAG_USE_SHADER_CLOCK,
    };
    use dojo_schema::ViewportTargetKind;
    use dojo_vfx_sim::{VfxBurstDoc, VfxDocument, VfxInstanceSim};
    use glam::Vec3 as GlamVec3;
    use serde_json::json;
    use std::{
        collections::{HashMap, HashSet},
        sync::{Arc, RwLock},
        time::Duration,
    };

    #[test]
    fn refraction_mode_gravity_sets_flag_only_when_requested() {
        let params = HashMap::new();
        let gravity_mat = json!({
            "preset": "anime_uber",
            "blend": "alpha",
            "distortionTex": "builtin://noise/perlin",
            "distortionScroll": [0.0, 0.0],
            "refraction": {
                "enabled": true,
                "strength": 0.14,
                "chromaticAberration": 0.48,
                "mode": "gravity"
            }
        });
        let parsed_gravity = parse_layer_material(Some(&gravity_mat), &params);
        let flags_g = parsed_gravity.base_uniform.stylized.w as u32;
        assert!(parsed_gravity.refraction_enabled);
        assert_ne!(flags_g & VFX_FLAG_REFRACTION as u32, 0);
        assert_ne!(flags_g & VFX_FLAG_REFRACTION_GRAVITY as u32, 0);
        assert_eq!(flags_g & VFX_FLAG_DISTORTION as u32, 0);
        assert!(
            parsed_gravity.uses_shader_time,
            "gravity refraction shimmer reads shader `time` even without UV scroll speeds"
        );

        let shockwave_mat = json!({
            "preset": "anime_uber",
            "blend": "alpha",
            "distortionTex": "builtin://noise/perlin",
            "distortionScroll": [0.0, 0.0],
            "refractionStrength": 0.085
        });
        let parsed_shock = parse_layer_material(Some(&shockwave_mat), &params);
        let flags_s = parsed_shock.base_uniform.stylized.w as u32;
        assert!(parsed_shock.refraction_enabled);
        assert_ne!(flags_s & VFX_FLAG_REFRACTION as u32, 0);
        assert_eq!(flags_s & VFX_FLAG_REFRACTION_GRAVITY as u32, 0);
        assert_eq!(flags_s & VFX_FLAG_DISTORTION as u32, 0);
        assert!(!parsed_shock.uses_shader_time);
    }

    #[test]
    fn vfx_shader_clock_latch_handles_slomo_wraps_playback_speed_and_scrub() {
        let mut latch = VfxShaderClockLatch::default();

        // First active frame at playback_speed == 1.0 latches `offset = local_time - globals_time`.
        let (use_clock, offset) = latch.resolve(
            true,
            1.0,
            0.05,
            VfxSyncClock {
                raw_dt: 0.016,
                globals_time: 10.0,
                force_exact_time: false,
            },
        );
        assert!(use_clock);
        assert!((offset - (-9.95)).abs() < 1e-5);
        assert!(((10.0 + offset) - 0.05).abs() < 1e-5);

        // Subsequent slomo frames keep the latched offset identical (0 uniform mutations).
        let (use_clock_2, offset_2) = latch.resolve(
            true,
            1.0,
            0.06,
            VfxSyncClock {
                raw_dt: 0.04,
                globals_time: 10.01,
                force_exact_time: false,
            },
        );
        assert!(use_clock_2);
        assert_eq!(offset_2, offset);
        assert!(((10.01 + offset_2) - 0.06).abs() < 1e-5);

        // Loop wrap (`local_time` moves backwards) cleanly re-latches offset.
        let (use_clock_wrap, offset_wrap) = latch.resolve(
            true,
            1.0,
            0.01,
            VfxSyncClock {
                raw_dt: 0.016,
                globals_time: 10.5,
                force_exact_time: false,
            },
        );
        assert!(use_clock_wrap);
        assert!(((10.5 + offset_wrap) - 0.01).abs() < 1e-5);

        // Bevy 1-hour `globals.time` wrap cleanly re-latches offset.
        let (use_clock_gwrap, offset_gwrap) = latch.resolve(
            true,
            1.0,
            0.03,
            VfxSyncClock {
                raw_dt: 0.016,
                globals_time: 0.02,
                force_exact_time: false,
            },
        );
        assert!(use_clock_gwrap);
        assert!(((0.02 + offset_gwrap) - 0.03).abs() < 1e-5);

        // Custom per-asset playback_speed != 1.0 switches to explicit `local_time`.
        let (use_clock_speed, explicit_t) = latch.resolve(
            true,
            2.0,
            0.42,
            VfxSyncClock {
                raw_dt: 0.016,
                globals_time: 1.0,
                force_exact_time: false,
            },
        );
        assert!(!use_clock_speed);
        assert!((explicit_t - 0.42).abs() < 1e-5);

        // Scrubbing/pausing (`force_exact_time = true`) returns explicit `local_time`,
        // and resuming transitions seamlessly without UV jump.
        let (use_clock_scrub, scrub_t) = latch.resolve(
            true,
            1.0,
            0.75,
            VfxSyncClock {
                raw_dt: 0.016,
                globals_time: 2.0,
                force_exact_time: true,
            },
        );
        assert!(!use_clock_scrub);
        assert!((scrub_t - 0.75).abs() < 1e-5);

        let (use_clock_resume, resume_offset) = latch.resolve(
            true,
            1.0,
            0.77,
            VfxSyncClock {
                raw_dt: 0.016,
                globals_time: 2.02,
                force_exact_time: false,
            },
        );
        assert!(use_clock_resume);
        assert!(((2.02 + resume_offset) - 0.77).abs() < 1e-5);
    }

    fn scrolling_test_vfx_doc() -> VfxDocument {
        let mut doc = fallback_procedural_vfx_doc("slomo_test");
        doc.looping = true;
        doc.duration = 2.0;
        let layer = &mut doc.layers[0];
        if let Some(ref mut spawn) = layer.spawn {
            spawn.bursts = vec![VfxBurstDoc {
                time: 0.0,
                count: Some(json!(4.0)),
            }];
        }
        if let Some(ref mut mat) = layer.material {
            mat["uvScroll"] = json!([0.5, 0.25]);
        }
        doc
    }

    #[test]
    fn sharp_bolt_tracks_endpoints_even_when_time_is_frozen() {
        let doc: VfxDocument =
            serde_json::from_str(include_str!("../../../assets/vfx/VFX_SharpBolt.dvfx.json"))
                .unwrap();
        let mut state = VfxRenderSystemState::default();
        state.register_vfx_doc("bolt".into(), doc);
        state.spawn_pie_script_vfx(
            1,
            "bolt",
            [0.0; 3],
            [0.0; 3],
            1.0,
            1.0,
            None,
            1.0,
            1337,
            false,
            None,
            None,
            [0.0; 3],
            Some(json!({"start": [1, 2, 3]})),
        );
        state.update_pie_script_vfx(
            1,
            None,
            None,
            None,
            None,
            Some(serde_json::from_value(json!({"end": [1, 5, 3]})).unwrap()),
        );
        let mut player = state.pie_script_vfx.pop().unwrap().player;
        player.preview_in_edit = true;
        player.auto_play = false;
        player.sim.seek(0.25);
        state.edit_players.push(player);
        let mut world = World::new();
        world.insert_resource(state);
        world.init_resource::<Time<Real>>();
        world.init_resource::<Time<()>>();
        world.insert_resource(ActiveViewportState {
            target: ViewportTargetKind::Edit,
            id: "bolt".into(),
        });
        world.init_resource::<EditWorldState>();
        world.init_resource::<AssetPreviewWorld>();
        world.insert_resource(PieWorldSlot { active: None });
        world.init_resource::<VfxBuiltinAssets>();
        world.init_resource::<DebugDrawBuffer>();
        world.init_resource::<TelemetryBuffer>();
        world.init_resource::<Assets<Mesh>>();
        world.init_resource::<Assets<Image>>();
        world.init_resource::<Assets<VfxUberMaterial>>();
        world.init_resource::<Assets<LightningArcMaterial>>();
        world.init_resource::<Assets<LightningFlareMaterial>>();
        let mut ribbon = None;
        for end in [Vec3::new(1., 5., 3.), Vec3::new(1., 2., 3.), Vec3::X] {
            if ribbon.is_some() {
                world.resource_mut::<VfxRenderSystemState>().edit_players[0]
                    .sim
                    .set_param_override("end", json!(end.to_array()));
            }
            world.run_system_once(step_vfx_render_system).unwrap();
            let player = &world.resource::<VfxRenderSystemState>().edit_players[0];
            let layer = &player.visuals.as_ref().unwrap().layer_visuals[0];
            let Some(LayerVisualKind::SharpBolt { arc, .. }) = layer else {
                panic!("missing bolt")
            };
            assert_eq!(*ribbon.get_or_insert(arc.ribbon_ent), arc.ribbon_ent);
            let start = Vec3::new(1., 2., 3.);
            let hidden = world.get::<Visibility>(arc.ribbon_ent) == Some(&Visibility::Hidden);
            assert_eq!(hidden, end == start);
            if !hidden {
                assert_eq!(arc.main_pts.first(), Some(&start));
                assert_eq!(arc.main_pts.last(), Some(&end));
                assert!(arc.main_pts.iter().all(|p| p.is_finite()));
            }
        }
    }

    #[test]
    fn pie_vfx_system_respects_time_scale_pause_and_script_readiness() {
        let mut world = World::new();
        world.insert_resource(Time::<Real>::default());
        world.insert_resource(Time::<()>::default());
        world.insert_resource(ActiveViewportState {
            target: ViewportTargetKind::Pie,
            id: "pie_test".into(),
        });
        world.init_resource::<EditWorldState>();
        world.init_resource::<AssetPreviewWorld>();
        world.init_resource::<VfxBuiltinAssets>();
        world.init_resource::<DebugDrawBuffer>();
        world.init_resource::<TelemetryBuffer>();
        world.insert_resource(Assets::<Mesh>::default());
        world.insert_resource(Assets::<Image>::default());
        world.insert_resource(Assets::<VfxUberMaterial>::default());
        world.insert_resource(Assets::<LightningArcMaterial>::default());
        world.insert_resource(Assets::<LightningFlareMaterial>::default());

        let player_ent = world.spawn((Transform::default(), GlobalTransform::default())).id();
        let bolt_ent = world.spawn((Transform::default(), GlobalTransform::default())).id();

        let doc = scrolling_test_vfx_doc();
        let mut vfx_state = VfxRenderSystemState::default();
        vfx_state.register_vfx_doc("vfx/slomo_test.dvfx.json".into(), doc.clone());
        let bridge_id = vfx_state
            .bridge
            .spawn("vfx/slomo_test.dvfx.json", GlamVec3::ZERO, 11)
            .unwrap();
        vfx_state.pie_players.push(SceneVfxPlayerEntry {
            entity_id: "pie_vfx_player".into(),
            entity: player_ent,
            vfx_path: "vfx/slomo_test.dvfx.json".into(),
            accent_color: String::new(),
            using_fallback_doc: false,
            sim: VfxInstanceSim::new(doc.clone(), 22),
            preview_in_edit: false,
            auto_play: true,
            render_layer: LAYER_PIE_WORLD,
            visuals: None,
        });
        vfx_state.spawn_pie_script_vfx(
            1,
            "vfx/slomo_test.dvfx.json",
            [0.0, 0.0, 0.0],
            [0.0, 0.0, 0.0],
            1.0,
            1.0,
            Some(true),
            1.0,
            33,
            false,
            None,
            None,
            [0.0, 0.0, 0.0],
            None,
        );
        // Non-looping script VFX with 0 particles: stays alive through frames 1-2, then gets marked
        // emission_stopped right before paused Frame 3 to ensure paused frames never auto-destroy it.
        let mut one_shot_doc = doc.clone();
        one_shot_doc.looping = false;
        one_shot_doc.duration = 0.5;
        one_shot_doc.layers[0].enabled = false;
        vfx_state.pie_script_vfx.push(ScriptedPieVfxEntry {
            vfx_id: 2,
            parent_entity_id: None,
            bone_name: None,
            offset: GlamVec3::ZERO,
            base_rotation: glam::Quat::IDENTITY,
            auto_destroy: true,
            player: SceneVfxPlayerEntry {
                entity_id: "script_vfx:2".into(),
                entity: Entity::PLACEHOLDER,
                vfx_path: "vfx/one_shot.dvfx.json".into(),
                accent_color: String::new(),
                using_fallback_doc: false,
                sim: VfxInstanceSim::new(one_shot_doc, 44),
                preview_in_edit: false,
                auto_play: true,
                render_layer: LAYER_PIE_WORLD,
                visuals: None,
            },
        });
        vfx_state.pie_lightnings.push(SceneLightningEntry {
            entity_id: "pie_bolt".into(),
            entity: bolt_ent,
            intensity: 1.5,
            preset: "default".into(),
            sharp_speed: 1.0,
            start: Vec3::ZERO,
            end: Vec3::Y * 3.0,
            phase: 0.0,
            seed: 9,
            render_layer: LAYER_PIE_WORLD,
            visuals: None,
        });
        world.insert_resource(vfx_state);

        world.insert_resource(PieWorldSlot {
            active: Some(PieRuntimeState {
                session_id: "pie_test".into(),
                root_entity: Entity::PLACEHOLDER,
                camera_entity: Entity::PLACEHOLDER,
                camera_pivot_offset: Vec3::new(0.0, 1.35, 0.0),
                entity_map: HashMap::new(),
                entity_meta: Vec::new(),
                entity_mobility: HashMap::new(),
                movable_meta_indices: Vec::new(),
                dirty_physics_transforms: HashSet::new(),
                runtime_moved_entities: HashSet::new(),
                static_move_warned: HashSet::new(),
                physics: Arc::new(RwLock::new(PhysicsWorld::new([0.0, -9.81, 0.0]))),
                player_entity_id: None,
                player_cc: None,
                player_anim: None,
                entity_anims: HashMap::new(),
                bone_poses: Arc::new(RwLock::new(crate::entity_anim::PieBonePoseCache::default())),
                entity_anim_events_scratch: Vec::new(),
                deferred_player_models: Vec::new(),
                motion_trail: MotionTrail::default(),
                script_vm: None,
                script_run_id: Some(1),
                browser_scripts: Some(BrowserPieScripts {
                    run_id: 1,
                    ready: true,
                }),
                health_bars: HashMap::new(),
                afterimages: Default::default(),
                camera_shake: Default::default(),
                trigger_events_scratch: Vec::new(),
                space_jump_enabled: true,
                dynamic_entities: Vec::new(),
                active_impulses: Vec::new(),
                kinematic_gravity: Vec::new(),
                pending_native_damage: Vec::new(),
                deferred_asset_invalidations: Vec::new(),
                elapsed_time: 0.0,
                paused: false,
                time_scale: 0.25,
                pending_step_dt: None,
                active_step_dt: None,
            }),
        });

        // Frame 1: 40ms real dt at 0.25x slomo -> 10ms scaled dt across all 4 pools.
        world
            .resource_mut::<Time<Real>>()
            .advance_by(Duration::from_millis(40));
        world
            .resource_mut::<Time<()>>()
            .advance_by(Duration::from_millis(10));
        world.run_system_once(step_vfx_render_system).unwrap();

        let mat_handle = {
            let st = world.resource::<VfxRenderSystemState>();
            assert!((st.bridge.active_instances[&bridge_id].time - 0.01).abs() < 1e-5);
            assert!((st.pie_players[0].sim.time - 0.01).abs() < 1e-5);
            assert!((st.pie_script_vfx[0].player.sim.time - 0.01).abs() < 1e-5);
            assert!((st.pie_lightnings[0].phase - 0.01).abs() < 1e-5);

            match st.pie_players[0].visuals.as_ref().unwrap().layer_visuals[0].as_ref().unwrap() {
                LayerVisualKind::BillboardBatch { material, .. } => material.clone(),
                _ => panic!("expected BillboardBatch"),
            }
        };

        {
            let mut mats = world.resource_mut::<Assets<VfxUberMaterial>>();
            let mut mat = mats.get_mut(&mat_handle).unwrap();
            let flags = (mat.uniform.stylized.w + 0.5) as u32;
            assert_ne!(flags & VFX_FLAG_USE_SHADER_CLOCK as u32, 0);
            // Set a marker in `params0.y` (`hdr_boost`); steady-state frame 2 must NOT touch `Assets::get_mut`.
            mat.uniform.params0.y = 999.0;
        }

        // Frame 2: another 40ms real dt at 0.25x slomo -> 10ms scaled dt, 0 material writes.
        world
            .resource_mut::<Time<Real>>()
            .advance_by(Duration::from_millis(40));
        world
            .resource_mut::<Time<()>>()
            .advance_by(Duration::from_millis(10));
        world.run_system_once(step_vfx_render_system).unwrap();

        let spark_age_before_pause = {
            let st = world.resource::<VfxRenderSystemState>();
            assert!((st.bridge.active_instances[&bridge_id].time - 0.02).abs() < 1e-5);
            assert!((st.pie_players[0].sim.time - 0.02).abs() < 1e-5);
            assert!((st.pie_script_vfx[0].player.sim.time - 0.02).abs() < 1e-5);
            assert!((st.pie_lightnings[0].phase - 0.02).abs() < 1e-5);
            let mats = world.resource::<Assets<VfxUberMaterial>>();
            assert_eq!(
                mats.get(&mat_handle).unwrap().uniform.params0.y,
                999.0,
                "steady-state shader clock must perform zero material writes across slomo frames"
            );
            st.pie_lightnings[0].visuals.as_ref().unwrap().arcs[0].sparks[0].age
        };

        // Frame 3: PIE paused -> all 4 pools, lightning sparks, and auto-destroy freeze.
        world
            .resource_mut::<VfxRenderSystemState>()
            .pie_script_vfx[1]
            .player
            .sim
            .emission_stopped = true;
        world
            .resource_mut::<PieWorldSlot>()
            .active
            .as_mut()
            .unwrap()
            .paused = true;
        world
            .resource_mut::<Time<Real>>()
            .advance_by(Duration::from_millis(40));
        world.run_system_once(step_vfx_render_system).unwrap();
        {
            let st = world.resource::<VfxRenderSystemState>();
            assert!((st.bridge.active_instances[&bridge_id].time - 0.02).abs() < 1e-5);
            assert!((st.pie_players[0].sim.time - 0.02).abs() < 1e-5);
            assert!((st.pie_script_vfx[0].player.sim.time - 0.02).abs() < 1e-5);
            assert!((st.pie_lightnings[0].phase - 0.02).abs() < 1e-5);
            assert_eq!(
                st.pie_lightnings[0].visuals.as_ref().unwrap().arcs[0].sparks[0].age,
                spark_age_before_pause
            );
            assert_eq!(
                st.pie_script_vfx.len(),
                2,
                "paused frame must not auto-destroy script VFX"
            );
        }

        // Frame 4: unpaused, but BrowserPieScripts not ready -> remains frozen.
        {
            let mut slot = world.resource_mut::<PieWorldSlot>();
            let pie = slot.active.as_mut().unwrap();
            pie.paused = false;
            pie.browser_scripts.as_mut().unwrap().ready = false;
        }
        world
            .resource_mut::<Time<Real>>()
            .advance_by(Duration::from_millis(40));
        world.run_system_once(step_vfx_render_system).unwrap();
        {
            let st = world.resource::<VfxRenderSystemState>();
            assert!((st.bridge.active_instances[&bridge_id].time - 0.02).abs() < 1e-5);
            assert!((st.pie_players[0].sim.time - 0.02).abs() < 1e-5);
            assert!((st.pie_script_vfx[0].player.sim.time - 0.02).abs() < 1e-5);
            assert!((st.pie_lightnings[0].phase - 0.02).abs() < 1e-5);
        }

        // Frame 5: BrowserPieScripts ready -> resumes advancing by scaled dt (and expires one-shot script VFX #2).
        world
            .resource_mut::<PieWorldSlot>()
            .active
            .as_mut()
            .unwrap()
            .browser_scripts
            .as_mut()
            .unwrap()
            .ready = true;
        world
            .resource_mut::<Time<Real>>()
            .advance_by(Duration::from_millis(40));
        world
            .resource_mut::<Time<()>>()
            .advance_by(Duration::from_millis(10));
        world.run_system_once(step_vfx_render_system).unwrap();
        {
            let st = world.resource::<VfxRenderSystemState>();
            assert!((st.bridge.active_instances[&bridge_id].time - 0.03).abs() < 1e-5);
            assert!((st.pie_players[0].sim.time - 0.03).abs() < 1e-5);
            assert!((st.pie_script_vfx[0].player.sim.time - 0.03).abs() < 1e-5);
            assert!((st.pie_lightnings[0].phase - 0.03).abs() < 1e-5);
            assert_eq!(st.pie_script_vfx.len(), 1);
        }
    }
}
