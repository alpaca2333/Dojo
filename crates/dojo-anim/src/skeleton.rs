use crate::danim::DanimClip;
use glam::{Quat, Vec3};
use std::collections::HashMap;

#[derive(Debug, Clone)]
pub struct DojoBone {
    pub index: usize,
    pub name: String,
    pub parent_index: Option<usize>,
    pub bind_pos: Vec3,
    pub bind_rot: Quat,
    pub bind_scale: Vec3,
}

#[derive(Debug, Clone)]
pub struct SkeletonMatchReport {
    pub clip_name: String,
    pub total_clip_tracks: usize,
    pub matched_tracks: usize,
    pub unmatched_bones: Vec<String>,
    pub coverage: f32,
}

/// Pre-compiled track-to-skeleton bone mapping (`Vec<Option<usize>>`) eliminating per-frame string hashing.
#[derive(Debug, Clone)]
pub struct CompiledBinding {
    pub track_to_bone: Vec<Option<usize>>,
    pub report: SkeletonMatchReport,
}

/// Topologically ordered skeleton (`parent_index < index`), derived directly from `.glb` or `.danim`.
#[derive(Debug, Clone)]
pub struct DojoSkeleton {
    pub bones: Vec<DojoBone>,
    pub name_to_index: HashMap<String, usize>,
    pub lower_to_index: HashMap<String, usize>,
    pub root_bone_index: usize,
    pub pelvis_bone_index: usize,
    pub signature: String,
}

impl DojoSkeleton {
    pub fn new(bones: Vec<DojoBone>) -> Self {
        let mut name_to_index = HashMap::with_capacity(bones.len());
        let mut lower_to_index = HashMap::with_capacity(bones.len());
        let mut root_bone_index = 0usize;
        let mut pelvis_bone_index = 0usize;
        let mut sig = String::new();

        for (i, b) in bones.iter().enumerate() {
            name_to_index.insert(b.name.clone(), i);
            let low = b.name.to_lowercase();
            lower_to_index.insert(low.clone(), i);
            if low == "root" {
                root_bone_index = i;
            }
            if low == "pelvis" || low == "hips" {
                pelvis_bone_index = i;
            }
            sig.push_str(&b.name);
            sig.push(';');
        }

        Self {
            bones,
            name_to_index,
            lower_to_index,
            root_bone_index,
            pelvis_bone_index,
            signature: sig,
        }
    }

    /// Synthesizes a flat skeleton directly from a `.danim` clip's bone table (useful for headless tests).
    pub fn from_danim(clip: &DanimClip) -> Self {
        let bones = clip
            .doc
            .bone_names
            .iter()
            .enumerate()
            .map(|(i, name)| DojoBone {
                index: i,
                name: name.clone(),
                parent_index: if i == 0 { None } else { Some(0) },
                bind_pos: Vec3::ZERO,
                bind_rot: Quat::IDENTITY,
                bind_scale: Vec3::ONE,
            })
            .collect();
        Self::new(bones)
    }

    pub fn bone_count(&self) -> usize {
        self.bones.len()
    }

    pub fn find_bone_index(&self, name: &str) -> Option<usize> {
        self.name_to_index
            .get(name)
            .copied()
            .or_else(|| self.lower_to_index.get(&name.to_lowercase()).copied())
    }

    pub fn compile_binding(&self, clip: &DanimClip) -> CompiledBinding {
        let mut track_to_bone = Vec::with_capacity(clip.doc.tracks.len());
        let mut matched = 0usize;
        let mut unmatched = Vec::new();

        for tr in &clip.doc.tracks {
            let bone_name = clip
                .doc
                .bone_names
                .get(tr.bone_index)
                .map(|s| s.as_str())
                .unwrap_or("");
            if let Some(idx) = self.find_bone_index(bone_name) {
                track_to_bone.push(Some(idx));
                matched += 1;
            } else {
                track_to_bone.push(None);
                if !bone_name.is_empty() {
                    unmatched.push(bone_name.to_string());
                }
            }
        }

        let total = clip.doc.tracks.len();
        let coverage = if total > 0 {
            matched as f32 / total as f32
        } else {
            1.0
        };

        CompiledBinding {
            track_to_bone,
            report: SkeletonMatchReport {
                clip_name: clip.doc.name.clone(),
                total_clip_tracks: total,
                matched_tracks: matched,
                unmatched_bones: unmatched,
                coverage,
            },
        }
    }
}
