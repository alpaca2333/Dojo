use bytemuck::cast_slice;
use glam::{Quat, Vec3};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const DANIM_MAGIC: u32 = 0x4d4e_4144; // "DANM" little-endian
pub const DANIM_VERSION: u16 = 1;

#[derive(Debug, Error)]
pub enum DanimError {
    #[error("Invalid .danim file: smaller than 16-byte header")]
    TooShort,
    #[error("Invalid .danim magic: 0x{0:08x}")]
    BadMagic(u32),
    #[error("Unsupported .danim version: {0}")]
    UnsupportedVersion(u16),
    #[error("Corrupted .danim chunk lengths exceed file size")]
    Truncated,
    #[error("Invalid UTF-8 in .danim JSON chunk: {0}")]
    InvalidUtf8(#[from] std::str::Utf8Error),
    #[error("Invalid JSON in .danim metadata: {0}")]
    InvalidJson(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum DanimChannelDef {
    Omit,
    Constant { value: Vec<f32> },
    Sampled { offset: usize, encoding: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanimTrackDef {
    pub bone_index: usize,
    pub pos: DanimChannelDef,
    pub rot: DanimChannelDef,
    pub scale: DanimChannelDef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanimBufferSlice {
    pub offset: usize,
    pub count: usize,
    pub encoding: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DanimRootMotionAxes {
    #[serde(default = "default_true")]
    pub xz: bool,
    #[serde(default)]
    pub y: bool,
    #[serde(default = "default_true")]
    pub yaw: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DanimRootMotionDef {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub axes: DanimRootMotionAxes,
    #[serde(default)]
    pub total_displacement: [f32; 3],
    #[serde(default)]
    pub average_speed: f32,
    #[serde(default)]
    pub pos_buffer: Option<DanimBufferSlice>,
    #[serde(default)]
    pub rot_buffer: Option<DanimBufferSlice>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanimCurveKey {
    pub id: String,
    pub time: f32,
    pub value: f32,
    #[serde(default = "default_linear")]
    pub interp: String,
}

fn default_linear() -> String {
    "linear".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanimFloatCurve {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub keys: Vec<DanimCurveKey>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanimNotify {
    pub id: String,
    #[serde(default)]
    pub track_id: String,
    pub time: f32,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub min_weight: f32,
    #[serde(default)]
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanimNotifyState {
    pub id: String,
    #[serde(default)]
    pub track_id: String,
    pub start_time: f32,
    pub duration: f32,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub min_weight: f32,
    #[serde(default)]
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanimSyncMarker {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub time: f32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MarkerSyncPosition<'a> {
    pub prev_marker: &'a str,
    pub next_marker: &'a str,
    pub alpha: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DanimDocument {
    #[serde(default = "default_v1")]
    pub version: u32,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_dur")]
    pub duration: f32,
    #[serde(default = "default_sr")]
    pub sample_rate: f32,
    #[serde(default = "default_fc")]
    pub frame_count: usize,
    #[serde(default = "default_true")]
    pub loop_flag: bool,
    #[serde(default)]
    pub bone_names: Vec<String>,
    #[serde(default = "default_root")]
    pub root_bone: String,
    #[serde(default)]
    pub root_motion: DanimRootMotionDef,
    #[serde(default)]
    pub tracks: Vec<DanimTrackDef>,
    #[serde(default)]
    pub curves: Vec<DanimFloatCurve>,
    #[serde(default)]
    pub notifies: Vec<DanimNotify>,
    #[serde(default)]
    pub notify_states: Vec<DanimNotifyState>,
    #[serde(default)]
    pub sync_markers: Vec<DanimSyncMarker>,
}

// Handle JSON field `"loop"` cleanly via a small wrapper deserializer alias:
fn default_v1() -> u32 {
    1
}
fn default_dur() -> f32 {
    0.1
}
fn default_sr() -> f32 {
    60.0
}
fn default_fc() -> usize {
    2
}
fn default_root() -> String {
    "root".to_string()
}

/// Decoded `.danim` v1 clip with 4-byte-aligned `Vec<f32>` binary payload (zero per-frame decoding).
#[derive(Debug, Clone)]
pub struct DanimClip {
    pub doc: DanimDocument,
    pub binary_f32: Vec<f32>,
    pub looping: bool,
    pub root_track_index: Option<usize>,
}

impl DanimClip {
    pub fn decode(bytes: &[u8]) -> Result<Self, DanimError> {
        if bytes.len() < 16 {
            return Err(DanimError::TooShort);
        }
        let magic = u32::from_le_bytes(bytes[0..4].try_into().unwrap());
        if magic != DANIM_MAGIC {
            return Err(DanimError::BadMagic(magic));
        }
        let version = u16::from_le_bytes(bytes[4..6].try_into().unwrap());
        if version > DANIM_VERSION {
            return Err(DanimError::UnsupportedVersion(version));
        }
        let json_len = u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;
        let bin_len = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
        let json_start = 16usize;
        let bin_start = json_start + json_len;
        if bin_start + bin_len > bytes.len() {
            return Err(DanimError::Truncated);
        }

        let json_text = std::str::from_utf8(&bytes[json_start..bin_start])?;
        // Read raw Value first to cleanly capture the `"loop"` JSON boolean
        let raw_val: serde_json::Value = serde_json::from_str(json_text)?;
        let looping = raw_val
            .get("loop")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let mut doc: DanimDocument = serde_json::from_value(raw_val)?;
        doc.duration = doc.duration.max(1e-4);
        doc.frame_count = doc.frame_count.max(1);
        doc.loop_flag = looping;
        doc.sync_markers
            .sort_by(|a, b| a.time.partial_cmp(&b.time).unwrap_or(std::cmp::Ordering::Equal));

        // Copy into 4-byte-aligned Vec<f32> once at load time (O(1) slice access at runtime)
        let bin_bytes = &bytes[bin_start..bin_start + bin_len];
        let float_count = bin_len / 4;
        let mut binary_f32 = vec![0.0_f32; float_count];
        if float_count > 0 {
            let dst_bytes: &mut [u8] = bytemuck::cast_slice_mut(&mut binary_f32);
            dst_bytes.copy_from_slice(&bin_bytes[..float_count * 4]);
        }

        let root_lower = doc.root_bone.to_lowercase();
        let root_track_index = doc.tracks.iter().position(|t| {
            doc.bone_names
                .get(t.bone_index)
                .map(|n| n == &doc.root_bone || n.to_lowercase() == root_lower || n.eq_ignore_ascii_case("root"))
                .unwrap_or(false)
        });

        Ok(Self {
            doc,
            binary_f32,
            looping,
            root_track_index,
        })
    }

    #[inline]
    pub fn duration(&self) -> f32 {
        self.doc.duration
    }

    #[inline]
    pub fn frame_count(&self) -> usize {
        self.doc.frame_count
    }

    #[inline]
    pub fn sample_frame_alpha(&self, time: f32) -> (usize, usize, f32) {
        let fc = self.doc.frame_count;
        if fc <= 1 {
            return (0, 0, 0.0);
        }
        let clamped = time.clamp(0.0, self.doc.duration);
        let f_pos = (clamped / self.doc.duration) * (fc - 1) as f32;
        let f0 = (f_pos.floor() as usize).min(fc - 1);
        let f1 = (f0 + 1).min(fc - 1);
        let alpha = (f_pos - f0 as f32).clamp(0.0, 1.0);
        (f0, f1, alpha)
    }

    #[inline]
    pub fn sample_vec3(&self, ch: &DanimChannelDef, f0: usize, f1: usize, alpha: f32, fallback: Vec3) -> Vec3 {
        match ch {
            DanimChannelDef::Omit => fallback,
            DanimChannelDef::Constant { value } => {
                if value.len() >= 3 {
                    Vec3::new(value[0], value[1], value[2])
                } else {
                    fallback
                }
            }
            DanimChannelDef::Sampled { offset, .. } => {
                let base = offset / 4;
                let i0 = base + f0 * 3;
                let i1 = base + f1 * 3;
                if i1 + 2 < self.binary_f32.len() {
                    let a = Vec3::new(
                        self.binary_f32[i0],
                        self.binary_f32[i0 + 1],
                        self.binary_f32[i0 + 2],
                    );
                    let b = Vec3::new(
                        self.binary_f32[i1],
                        self.binary_f32[i1 + 1],
                        self.binary_f32[i1 + 2],
                    );
                    a.lerp(b, alpha)
                } else {
                    fallback
                }
            }
        }
    }

    #[inline]
    pub fn sample_quat(&self, ch: &DanimChannelDef, f0: usize, f1: usize, alpha: f32, fallback: Quat) -> Quat {
        match ch {
            DanimChannelDef::Omit => fallback,
            DanimChannelDef::Constant { value } => {
                if value.len() >= 4 {
                    Quat::from_xyzw(value[0], value[1], value[2], value[3]).normalize()
                } else {
                    fallback
                }
            }
            DanimChannelDef::Sampled { offset, .. } => {
                let base = offset / 4;
                let i0 = base + f0 * 4;
                let i1 = base + f1 * 4;
                if i1 + 3 < self.binary_f32.len() {
                    let q0 = Quat::from_xyzw(
                        self.binary_f32[i0],
                        self.binary_f32[i0 + 1],
                        self.binary_f32[i0 + 2],
                        self.binary_f32[i0 + 3],
                    );
                    let mut q1 = Quat::from_xyzw(
                        self.binary_f32[i1],
                        self.binary_f32[i1 + 1],
                        self.binary_f32[i1 + 2],
                        self.binary_f32[i1 + 3],
                    );
                    if q0.dot(q1) < 0.0 {
                        q1 = -q1;
                    }
                    q0.slerp(q1, alpha).normalize()
                } else {
                    fallback
                }
            }
        }
    }

    #[inline]
    pub fn has_root_motion(&self) -> bool {
        self.doc.root_motion.enabled
    }

    #[inline]
    pub fn sample_root_frame(&self, frame: usize) -> (Vec3, Quat) {
        let f = frame.min(self.doc.frame_count.saturating_sub(1));
        self.sample_root_at_frame_alpha(f, f, 0.0)
    }

    pub fn sample_root_transform(&self, time: f32) -> (Vec3, Quat) {
        let (f0, f1, alpha) = self.sample_frame_alpha(time);
        self.sample_root_at_frame_alpha(f0, f1, alpha)
    }

    fn sample_root_at_frame_alpha(&self, f0: usize, f1: usize, alpha: f32) -> (Vec3, Quat) {
        // Resolve root position: root_motion.pos_buffer -> root track pos -> ZERO
        let pos = if let Some(rm_pos) = &self.doc.root_motion.pos_buffer {
            let base = rm_pos.offset / 4;
            let i0 = base + f0 * 3;
            let i1 = base + f1 * 3;
            if i1 + 2 < self.binary_f32.len() {
                Vec3::new(
                    self.binary_f32[i0],
                    self.binary_f32[i0 + 1],
                    self.binary_f32[i0 + 2],
                )
                .lerp(
                    Vec3::new(
                        self.binary_f32[i1],
                        self.binary_f32[i1 + 1],
                        self.binary_f32[i1 + 2],
                    ),
                    alpha,
                )
            } else {
                Vec3::ZERO
            }
        } else if let Some(ti) = self.root_track_index {
            self.sample_vec3(&self.doc.tracks[ti].pos, f0, f1, alpha, Vec3::ZERO)
        } else {
            Vec3::ZERO
        };

        // Resolve root rotation: root_motion.rot_buffer -> root track rot -> IDENTITY
        let rot = if let Some(rm_rot) = &self.doc.root_motion.rot_buffer {
            let rb = rm_rot.offset / 4;
            let r0 = rb + f0 * 4;
            let r1 = rb + f1 * 4;
            if r1 + 3 < self.binary_f32.len() {
                let q0 = Quat::from_xyzw(
                    self.binary_f32[r0],
                    self.binary_f32[r0 + 1],
                    self.binary_f32[r0 + 2],
                    self.binary_f32[r0 + 3],
                );
                let mut q1 = Quat::from_xyzw(
                    self.binary_f32[r1],
                    self.binary_f32[r1 + 1],
                    self.binary_f32[r1 + 2],
                    self.binary_f32[r1 + 3],
                );
                if q0.dot(q1) < 0.0 {
                    q1 = -q1;
                }
                q0.slerp(q1, alpha).normalize()
            } else {
                Quat::IDENTITY
            }
        } else if let Some(ti) = self.root_track_index {
            self.sample_quat(&self.doc.tracks[ti].rot, f0, f1, alpha, Quat::IDENTITY)
        } else {
            Quat::IDENTITY
        };

        (pos, rot)
    }

    pub fn evaluate_curve_opt(&self, name: &str, time: f32) -> Option<f32> {
        let curve = self.doc.curves.iter().find(|c| c.name == name)?;
        if curve.keys.is_empty() {
            return Some(0.0);
        }
        if time <= curve.keys[0].time {
            return Some(curve.keys[0].value);
        }
        let last = curve.keys.len() - 1;
        if time >= curve.keys[last].time {
            return Some(curve.keys[last].value);
        }
        for w in curve.keys.windows(2) {
            if time >= w[0].time && time <= w[1].time {
                if w[0].interp == "step" || w[1].time <= w[0].time {
                    return Some(w[0].value);
                }
                let span = (w[1].time - w[0].time).max(1e-5);
                let t = (time - w[0].time) / span;
                return Some(w[0].value + (w[1].value - w[0].value) * t);
            }
        }
        Some(curve.keys[last].value)
    }

    pub fn evaluate_curve(&self, name: &str, time: f32) -> f32 {
        self.evaluate_curve_opt(name, time).unwrap_or(0.0)
    }

    pub fn raw_binary_bytes(&self) -> &[u8] {
        cast_slice(&self.binary_f32)
    }

    /// Computes the UE-style marker sync position `(prev_marker, next_marker, alpha)` at `time`.
    pub fn get_marker_sync_position(
        &self,
        time: f32,
        looping: bool,
    ) -> Option<MarkerSyncPosition<'_>> {
        let markers = &self.doc.sync_markers;
        let n = markers.len();
        if n < 2 {
            return None;
        }
        let dur = self.duration().max(1e-4);
        let t = if looping {
            time.rem_euclid(dur)
        } else {
            time.clamp(0.0, dur)
        };

        // Inside an authored interval [m[i], m[i+1]]
        for i in 0..(n - 1) {
            let a = &markers[i];
            let b = &markers[i + 1];
            if t >= a.time && t <= b.time {
                let span = (b.time - a.time).max(1e-5);
                return Some(MarkerSyncPosition {
                    prev_marker: a.name.as_str(),
                    next_marker: b.name.as_str(),
                    alpha: ((t - a.time) / span).clamp(0.0, 1.0),
                });
            }
        }

        // Before first marker or after last marker
        let first = &markers[0];
        let last = &markers[n - 1];
        if looping {
            let wrap_span = ((dur - last.time).max(0.0) + first.time.max(0.0)).max(1e-5);
            let dist = if t >= last.time {
                t - last.time
            } else {
                (dur - last.time).max(0.0) + t
            };
            Some(MarkerSyncPosition {
                prev_marker: last.name.as_str(),
                next_marker: first.name.as_str(),
                alpha: (dist / wrap_span).clamp(0.0, 1.0),
            })
        } else if t < first.time {
            // Extrapolate virtual previous marker before m[0] using first authored stride span
            let est_span = (markers[1].time - first.time).max(first.time).max(1e-4);
            let virtual_prev = first.time - est_span;
            Some(MarkerSyncPosition {
                prev_marker: last.name.as_str(),
                next_marker: first.name.as_str(),
                alpha: ((t - virtual_prev) / est_span).clamp(0.0, 1.0),
            })
        } else {
            // Extrapolate virtual next marker after m[n-1] using last authored stride span
            let est_span = (last.time - markers[n - 2].time)
                .max(dur - last.time)
                .max(1e-4);
            Some(MarkerSyncPosition {
                prev_marker: last.name.as_str(),
                next_marker: first.name.as_str(),
                alpha: ((t - last.time) / est_span).clamp(0.0, 1.0),
            })
        }
    }

    /// Resolves a clip timestamp matching the given `MarkerSyncPosition`, choosing the occurrence
    /// closest to `near_time` when multiple valid intervals exist.
    pub fn resolve_time_from_marker_sync(
        &self,
        pos: &MarkerSyncPosition<'_>,
        looping: bool,
        near_time: Option<f32>,
    ) -> Option<f32> {
        let markers = &self.doc.sync_markers;
        let n = markers.len();
        if n < 2 {
            return None;
        }
        let dur = self.duration().max(1e-4);
        let alpha = pos.alpha.clamp(0.0, 1.0);
        let mut best_t: Option<f32> = None;
        let mut best_dist = f32::INFINITY;

        let mut consider = |candidate: f32| {
            let c = if looping {
                candidate.rem_euclid(dur)
            } else {
                candidate.clamp(0.0, dur)
            };
            let d = match near_time {
                Some(ref_t) => {
                    let raw = (c - ref_t).abs();
                    if looping {
                        raw.min(dur - raw)
                    } else {
                        raw
                    }
                }
                None => 0.0,
            };
            if best_t.is_none() || d < best_dist {
                best_t = Some(c);
                best_dist = d;
            }
        };

        // Direct authored intervals [m[i], m[i+1]]
        for i in 0..(n - 1) {
            let a = &markers[i];
            let b = &markers[i + 1];
            if a.name == pos.prev_marker && b.name == pos.next_marker {
                let span = (b.time - a.time).max(0.0);
                consider(a.time + alpha * span);
            }
        }

        // Cyclic wrap interval (m[n-1] -> m[0]) for looping clips, or extrapolated boundary for non-looping
        let first = &markers[0];
        let last = &markers[n - 1];
        if last.name == pos.prev_marker && first.name == pos.next_marker {
            if looping {
                let wrap_span = ((dur - last.time).max(0.0) + first.time.max(0.0)).max(1e-5);
                consider(last.time + alpha * wrap_span);
            } else {
                let span_start = (markers[1].time - first.time).max(first.time).max(1e-4);
                let span_end = (last.time - markers[n - 2].time)
                    .max(dur - last.time)
                    .max(1e-4);
                consider(first.time - (1.0 - alpha) * span_start);
                consider(last.time + alpha * span_end);
            }
        }

        best_t
    }
}
