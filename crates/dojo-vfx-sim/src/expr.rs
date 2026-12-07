use crate::prng::VfxPrng;
use dojo_schema::parse_hex_color_srgb;
use glam::Vec3;
use serde_json::Value;
use std::collections::HashMap;

pub type VfxParamMap = HashMap<String, Value>;

fn smoothstep(t: f32) -> f32 {
    let x = t.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

pub fn eval_scalar_expr(
    expr: Option<&Value>,
    t: f32,
    params: &VfxParamMap,
    rng: &mut VfxPrng,
    default: f32,
) -> f32 {
    let Some(v) = expr else {
        return default;
    };
    if let Some(n) = v.as_f64() {
        return n as f32;
    }
    if let Some(s) = v.as_str() {
        if let Some(pname) = s.strip_prefix("$param.") {
            if let Some(pv) = params.get(pname).and_then(|x| x.as_f64()) {
                return pv as f32;
            }
        }
        return default;
    }
    if let Some(obj) = v.as_object() {
        if let Some(range) = obj.get("range").and_then(|r| r.as_array()) {
            if range.len() >= 2 {
                let a = range[0].as_f64().unwrap_or(default as f64) as f32;
                let b = range[1].as_f64().unwrap_or(default as f64) as f32;
                return rng.range(a, b);
            }
        }
        if let Some(curve) = obj.get("curve").and_then(|c| c.as_array()) {
            let interp = obj
                .get("interp")
                .and_then(|i| i.as_str())
                .unwrap_or("linear");
            return eval_scalar_curve(curve, t, interp, default);
        }
    }
    default
}

fn eval_scalar_curve(keys: &[Value], t: f32, interp: &str, default: f32) -> f32 {
    if keys.is_empty() {
        return default;
    }
    let read_pair = |v: &Value| -> Option<(f32, f32)> {
        let arr = v.as_array()?;
        Some((arr.first()?.as_f64()? as f32, arr.get(1)?.as_f64()? as f32))
    };
    let Some((t0, v0)) = read_pair(&keys[0]) else {
        return default;
    };
    if t <= t0 || keys.len() == 1 {
        return v0;
    }
    let Some((tn, vn)) = read_pair(&keys[keys.len() - 1]) else {
        return v0;
    };
    if t >= tn {
        return vn;
    }
    for w in keys.windows(2) {
        if let (Some((ta, va)), Some((tb, vb))) = (read_pair(&w[0]), read_pair(&w[1])) {
            if t >= ta && t <= tb {
                if interp == "step" {
                    return va;
                }
                let span = (tb - ta).max(1e-5);
                let mut u = ((t - ta) / span).clamp(0.0, 1.0);
                if interp == "smooth" {
                    u = smoothstep(u);
                }
                return va + (vb - va) * u;
            }
        }
    }
    vn
}

pub fn srgb_to_linear(c: f32) -> f32 {
    let c = c.clamp(0.0, 1.0);
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

pub fn eval_vec3_expr(
    expr: Option<&Value>,
    t: f32,
    params: &VfxParamMap,
    rng: &mut VfxPrng,
    default: Vec3,
) -> Vec3 {
    let Some(v) = expr else {
        return default;
    };
    if let Some(s) = v.as_str() {
        if let Some(pname) = s.strip_prefix("$param.") {
            if let Some(pv) = params.get(pname) {
                return eval_vec3_expr(Some(pv), t, params, rng, default);
            }
        }
        return default;
    }
    if let Some(arr) = v.as_array() {
        if arr.len() >= 3 {
            return Vec3::new(
                arr[0].as_f64().unwrap_or(default.x as f64) as f32,
                arr[1].as_f64().unwrap_or(default.y as f64) as f32,
                arr[2].as_f64().unwrap_or(default.z as f64) as f32,
            );
        }
    }
    if let Some(n) = v.as_f64() {
        return Vec3::splat(n as f32);
    }
    if let Some(obj) = v.as_object() {
        if let Some(range) = obj.get("range").and_then(|r| r.as_array()) {
            if range.len() >= 2 {
                let a = eval_vec3_expr(Some(&range[0]), t, params, rng, default);
                let b = eval_vec3_expr(Some(&range[1]), t, params, rng, default);
                return Vec3::new(rng.range(a.x, b.x), rng.range(a.y, b.y), rng.range(a.z, b.z));
            }
        }
        if let Some(curve) = obj.get("curve").and_then(|c| c.as_array()) {
            if curve.is_empty() {
                return default;
            }
            let interp = obj
                .get("interp")
                .and_then(|i| i.as_str())
                .unwrap_or("linear");
            let read_k = |kv: &Value| -> Option<(f32, Vec3)> {
                let arr = kv.as_array()?;
                let kt = arr.first()?.as_f64()? as f32;
                let val = arr.get(1)?;
                if let Some(n) = val.as_f64() {
                    return Some((kt, Vec3::splat(n as f32)));
                }
                let va = val.as_array()?;
                if va.len() >= 3 {
                    return Some((
                        kt,
                        Vec3::new(
                            va[0].as_f64()? as f32,
                            va[1].as_f64()? as f32,
                            va[2].as_f64()? as f32,
                        ),
                    ));
                }
                None
            };
            if let Some((t0, v0)) = read_k(&curve[0]) {
                if t <= t0 || curve.len() == 1 {
                    return v0;
                }
                if let Some((tn, vn)) = read_k(&curve[curve.len() - 1]) {
                    if t >= tn {
                        return vn;
                    }
                    for w in curve.windows(2) {
                        if let (Some((ta, va)), Some((tb, vb))) = (read_k(&w[0]), read_k(&w[1])) {
                            if t >= ta && t <= tb {
                                if interp == "step" {
                                    return va;
                                }
                                let mut u = ((t - ta) / (tb - ta).max(1e-5)).clamp(0.0, 1.0);
                                if interp == "smooth" {
                                    u = smoothstep(u);
                                }
                                return va.lerp(vb, u);
                            }
                        }
                    }
                    return vn;
                }
            }
        }
    }
    default
}

/// Evaluates a color/gradient expression to linear HDR `[r, g, b, a]`
/// (converting sRGB hex stops to linear BEFORE multiplying by HDR & interpolating,
/// matching Three.js `VfxValueEval.ts`).
pub fn eval_color_expr(expr: Option<&Value>, t: f32, params: &VfxParamMap) -> [f32; 4] {
    let Some(v) = expr else {
        return [1.0, 1.0, 1.0, 1.0];
    };
    if let Some(s) = v.as_str() {
        let resolved = if let Some(pname) = s.strip_prefix("$param.") {
            params.get(pname).and_then(|x| x.as_str()).unwrap_or("#ffffff")
        } else {
            s
        };
        let rgb = parse_hex_color_srgb(resolved, [1.0, 1.0, 1.0]);
        return [
            srgb_to_linear(rgb[0]),
            srgb_to_linear(rgb[1]),
            srgb_to_linear(rgb[2]),
            1.0,
        ];
    }
    if let Some(grad) = v.get("gradient").and_then(|g| g.as_array()) {
        if grad.is_empty() {
            return [1.0, 1.0, 1.0, 1.0];
        }
        let parse_stop = |sv: &Value| -> Option<(f32, [f32; 4])> {
            let arr = sv.as_array()?;
            let st = arr.first()?.as_f64()? as f32;
            let hex_raw = arr.get(1)?.as_str()?;
            let hex = if let Some(pn) = hex_raw.strip_prefix("$param.") {
                params.get(pn).and_then(|x| x.as_str()).unwrap_or("#ffffff")
            } else {
                hex_raw
            };
            let rgb = parse_hex_color_srgb(hex, [1.0, 1.0, 1.0]);
            let lr = srgb_to_linear(rgb[0]);
            let lg = srgb_to_linear(rgb[1]);
            let lb = srgb_to_linear(rgb[2]);
            let alpha = arr.get(2).and_then(|a| a.as_f64()).unwrap_or(1.0) as f32;
            let hdr = arr.get(3).and_then(|h| h.as_f64()).unwrap_or(1.0) as f32;
            Some((st, [lr * hdr, lg * hdr, lb * hdr, alpha]))
        };
        if let Some((t0, c0)) = parse_stop(&grad[0]) {
            if t <= t0 || grad.len() == 1 {
                return c0;
            }
            if let Some((tn, cn)) = parse_stop(&grad[grad.len() - 1]) {
                if t >= tn {
                    return cn;
                }
                for w in grad.windows(2) {
                    if let (Some((ta, ca)), Some((tb, cb))) =
                        (parse_stop(&w[0]), parse_stop(&w[1]))
                    {
                        if t >= ta && t <= tb {
                            let u = ((t - ta) / (tb - ta).max(1e-5)).clamp(0.0, 1.0);
                            return [
                                ca[0] + (cb[0] - ca[0]) * u,
                                ca[1] + (cb[1] - ca[1]) * u,
                                ca[2] + (cb[2] - ca[2]) * u,
                                ca[3] + (cb[3] - ca[3]) * u,
                            ];
                        }
                    }
                }
                return cn;
            }
        }
    }
    [1.0, 1.0, 1.0, 1.0]
}
