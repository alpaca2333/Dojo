use bevy::prelude::*;
use dojo_schema::CameraShakePreset;

use crate::{DojoOrbitCamera, PieWorldSlot};

const MAX_SUSTAINED_FADE_IN_SEC: f32 = 0.5;

fn preset_is_valid(preset: &CameraShakePreset) -> bool {
    (0.01..=5.0).contains(&preset.duration_sec)
        && (1.0..=30.0).contains(&preset.frequency_hz)
        && (0.0..=0.5).contains(&preset.horizontal_m)
        && (0.0..=0.5).contains(&preset.vertical_m)
        && (0.0..=10.0).contains(&preset.roll_deg)
        && (preset.horizontal_m > 0.0 || preset.vertical_m > 0.0 || preset.roll_deg > 0.0)
}

fn preset_strength_score(preset: &CameraShakePreset) -> f32 {
    preset.horizontal_m + preset.vertical_m + preset.roll_deg * 0.05
}

pub(crate) struct CameraShake {
    preset: CameraShakePreset,
    age: f32,
}

impl CameraShake {
    pub(crate) fn new(preset: CameraShakePreset) -> Option<Self> {
        preset_is_valid(&preset).then_some(Self { preset, age: 0.0 })
    }

    fn evaluate(&self) -> (Vec3, f32) {
        let envelope = (1.0 - self.age / self.preset.duration_sec)
            .clamp(0.0, 1.0)
            .powi(2);
        let phase = std::f32::consts::TAU * self.preset.frequency_hz * self.age;
        let offset = Vec3::new(
            phase.cos() * self.preset.horizontal_m,
            -(phase * 1.17).cos() * self.preset.vertical_m,
            0.0,
        ) * envelope;
        let roll_rad = (phase * 0.83).cos() * self.preset.roll_deg.to_radians() * envelope;
        (offset, roll_rad)
    }

    #[cfg(test)]
    fn apply(&self, pose: Transform) -> Transform {
        let (offset, roll_rad) = self.evaluate();
        apply_shake_delta(pose, offset, roll_rad)
    }
}

struct SustainedCameraShake {
    id: String,
    preset: CameraShakePreset,
    age: f32,
}

impl SustainedCameraShake {
    fn evaluate(&self, phase_age: f32) -> (Vec3, f32) {
        let fade_in_sec = self.preset.duration_sec.clamp(0.01, MAX_SUSTAINED_FADE_IN_SEC);
        let u = (self.age / fade_in_sec).clamp(0.0, 1.0);
        let envelope = u * u * (3.0 - 2.0 * u);
        let phase = std::f32::consts::TAU * self.preset.frequency_hz * phase_age;
        let offset = Vec3::new(
            phase.sin() * self.preset.horizontal_m,
            (phase * 1.29).sin() * self.preset.vertical_m,
            0.0,
        ) * envelope;
        let roll_rad = (phase * 0.73).sin() * self.preset.roll_deg.to_radians() * envelope;
        (offset, roll_rad)
    }
}

fn apply_shake_delta(mut pose: Transform, offset: Vec3, roll_rad: f32) -> Transform {
    pose.translation += pose.rotation * offset;
    pose.rotation *= Quat::from_rotation_z(roll_rad);
    pose
}

#[derive(Default)]
pub(crate) struct CameraShakeState {
    oneshot: Option<CameraShake>,
    sustained: Vec<SustainedCameraShake>,
    sustained_phase_age: f32,
    applied_last_frame: bool,
}

impl CameraShakeState {
    pub(crate) fn play(&mut self, preset: CameraShakePreset, id: Option<String>, looping: bool) {
        if looping {
            let Some(id) = id.filter(|s| !s.is_empty()) else {
                return;
            };
            if !preset_is_valid(&preset) {
                return;
            }
            if let Some(existing) = self.sustained.iter_mut().find(|s| s.id == id) {
                existing.preset = preset;
            } else {
                if self.sustained.is_empty() {
                    self.sustained_phase_age = 0.0;
                }
                self.sustained.push(SustainedCameraShake {
                    id,
                    preset,
                    age: 0.0,
                });
            }
        } else if let Some(shake) = CameraShake::new(preset) {
            self.oneshot = Some(shake);
        }
    }

    pub(crate) fn stop_sustained(&mut self, id: &str) {
        self.sustained.retain(|s| s.id != id);
        if self.sustained.is_empty() {
            self.sustained_phase_age = 0.0;
        }
    }

    fn sample_and_step(&mut self, base: Transform, dt: f32, paused: bool) -> Option<Transform> {
        if let Some(oneshot) = self.oneshot.as_ref() {
            if oneshot.age >= oneshot.preset.duration_sec {
                self.oneshot = None;
            }
        }

        let has_active = self.oneshot.is_some() || !self.sustained.is_empty();
        if !has_active {
            if self.applied_last_frame {
                self.applied_last_frame = false;
                return Some(base);
            }
            return None;
        }

        let mut total_offset = Vec3::ZERO;
        let mut total_roll = 0.0_f32;

        if let Some(oneshot) = self.oneshot.as_ref() {
            let (offset, roll) = oneshot.evaluate();
            total_offset += offset;
            total_roll += roll;
        }

        // Multiple overlapping sustained sources do not stack amplitude; use the strongest active preset.
        if let Some(strongest) = self.sustained.iter().max_by(|a, b| {
            preset_strength_score(&a.preset).total_cmp(&preset_strength_score(&b.preset))
        }) {
            let (offset, roll) = strongest.evaluate(self.sustained_phase_age);
            total_offset += offset;
            total_roll += roll;
        }

        self.applied_last_frame = true;

        if !paused {
            if let Some(oneshot) = self.oneshot.as_mut() {
                oneshot.age += dt;
            }
            if !self.sustained.is_empty() {
                self.sustained_phase_age += dt;
                for entry in &mut self.sustained {
                    entry.age += dt;
                }
            }
        }

        Some(apply_shake_delta(base, total_offset, total_roll))
    }
}

pub(crate) fn apply_pie_camera_shake(
    time: Res<Time<Real>>,
    mut slot: ResMut<PieWorldSlot>,
    mut cameras: Query<(&DojoOrbitCamera, &mut Transform)>,
) {
    let Some(pie) = slot.active.as_mut() else {
        return;
    };
    if pie.camera_shake.oneshot.is_none()
        && pie.camera_shake.sustained.is_empty()
        && !pie.camera_shake.applied_last_frame
    {
        return;
    }
    let Ok((orbit, mut pose)) = cameras.get_mut(pie.camera_entity) else {
        return;
    };
    // Rebuild from orbit (not last frame's shaken transform) to prevent drift.
    // Orbit stays authoritative for movement, camera controls and gameplay aim.
    let base = orbit.compute_transform();
    let (step_dt, paused) = if let Some(sdt) = pie.active_step_dt {
        (sdt, false)
    } else {
        (time.delta_secs() * pie.time_scale, pie.paused)
    };
    if let Some(next_pose) = pie.camera_shake.sample_and_step(base, step_dt, paused) {
        pose.set_if_neq(next_pose);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_at_impact_and_decays_to_the_unmodified_pose() {
        let preset = CameraShakePreset {
            duration_sec: 0.2,
            frequency_hz: 12.0,
            horizontal_m: 0.03,
            vertical_m: 0.05,
            roll_deg: 1.0,
        };
        let mut shake = CameraShake::new(preset).unwrap();
        let base = Transform::from_xyz(3., 2., 5.).with_rotation(Quat::from_rotation_y(1.));
        assert_ne!(shake.apply(base), base);
        shake.age = 0.1;
        assert!((shake.apply(base).translation - base.translation).length() < 0.02);
        shake.age = preset.duration_sec;
        assert_eq!(shake.apply(base), base);
        assert!(CameraShake::new(CameraShakePreset {
            frequency_hz: f32::NAN,
            ..preset
        })
        .is_none());
    }

    #[test]
    fn sustained_shake_persists_across_oneshot_and_restores_pose_on_stop() {
        let sustained = CameraShakePreset {
            duration_sec: 0.25,
            frequency_hz: 15.0,
            horizontal_m: 0.014,
            vertical_m: 0.01,
            roll_deg: 0.15,
        };
        let hit = CameraShakePreset {
            duration_sec: 0.18,
            frequency_hz: 10.0,
            horizontal_m: 0.075,
            vertical_m: 0.05,
            roll_deg: 0.55,
        };
        let base = Transform::from_xyz(3., 2., 5.).with_rotation(Quat::from_rotation_y(0.5));
        let mut state = CameraShakeState::default();

        // Starting without an id is ignored for looping shakes.
        state.play(sustained, None, true);
        assert!(state.sample_and_step(base, 1.0 / 60.0, false).is_none());

        state.play(sustained, Some("bh_1".into()), true);
        // Advance past fade-in (0.3s) and verify continuous vibration.
        let mut max_disp = 0.0_f32;
        for _ in 0..30 {
            let p = state.sample_and_step(base, 1.0 / 60.0, false).unwrap();
            max_disp = max_disp.max((p.translation - base.translation).length());
        }
        assert!(max_disp > 0.008 && max_disp <= 0.02, "unexpected sustained disp {max_disp}");

        // A one-shot hit plays on top without canceling the sustained shake.
        state.play(hit, None, false);
        let hit_pose = state.sample_and_step(base, 1.0 / 60.0, false).unwrap();
        assert!((hit_pose.translation - base.translation).length() > 0.05);

        // After the one-shot expires (~0.25s later), the sustained shake is still active.
        for _ in 0..20 {
            state.sample_and_step(base, 1.0 / 60.0, false);
        }
        assert!(state.oneshot.is_none());
        let mut post_hit_disp = 0.0_f32;
        for _ in 0..10 {
            let p = state.sample_and_step(base, 1.0 / 60.0, false).unwrap();
            post_hit_disp = post_hit_disp.max((p.translation - base.translation).length());
        }
        assert!(post_hit_disp > 0.008, "sustained shake must survive after oneshot finishes");

        // Second overlapping sustained shake does not stack amplitude; stopping the first keeps it running.
        state.play(sustained, Some("bh_2".into()), true);
        let mut two_bh_disp = 0.0_f32;
        for _ in 0..15 {
            let p = state.sample_and_step(base, 1.0 / 60.0, false).unwrap();
            two_bh_disp = two_bh_disp.max((p.translation - base.translation).length());
        }
        assert!(two_bh_disp <= 0.02, "overlapping sustained shakes must not stack amplitude: {two_bh_disp}");

        state.stop_sustained("bh_1");
        assert!(state.sample_and_step(base, 1.0 / 60.0, false).is_some());

        // Stopping the last sustained shake restores exact base pose once, then becomes idle.
        state.stop_sustained("bh_2");
        assert_eq!(state.sample_and_step(base, 1.0 / 60.0, false), Some(base));
        assert_eq!(state.sample_and_step(base, 1.0 / 60.0, false), None);
    }
}
