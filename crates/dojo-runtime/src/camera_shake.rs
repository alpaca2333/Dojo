use bevy::prelude::*;
use dojo_schema::CameraShakePreset;

use crate::{DojoOrbitCamera, PieWorldSlot};

pub(crate) struct CameraShake {
    preset: CameraShakePreset,
    age: f32,
}

impl CameraShake {
    pub(crate) fn new(preset: CameraShakePreset) -> Option<Self> {
        let valid = (0.01..=5.0).contains(&preset.duration_sec)
            && (1.0..=30.0).contains(&preset.frequency_hz)
            && (0.0..=0.5).contains(&preset.horizontal_m)
            && (0.0..=0.5).contains(&preset.vertical_m)
            && (0.0..=10.0).contains(&preset.roll_deg)
            && (preset.horizontal_m > 0.0 || preset.vertical_m > 0.0 || preset.roll_deg > 0.0);
        valid.then_some(Self { preset, age: 0.0 })
    }

    fn apply(&self, mut pose: Transform) -> Transform {
        let envelope = (1.0 - self.age / self.preset.duration_sec)
            .clamp(0.0, 1.0)
            .powi(2);
        let phase = std::f32::consts::TAU * self.preset.frequency_hz * self.age;
        let offset = Vec3::new(
            phase.cos() * self.preset.horizontal_m,
            -(phase * 1.17).cos() * self.preset.vertical_m,
            0.0,
        ) * envelope;
        pose.translation += pose.rotation * offset;
        pose.rotation *= Quat::from_rotation_z(
            (phase * 0.83).cos() * self.preset.roll_deg.to_radians() * envelope,
        );
        pose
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
    let Some(shake) = pie.camera_shake.as_mut() else {
        return;
    };
    let Ok((orbit, mut pose)) = cameras.get_mut(pie.camera_entity) else {
        return;
    };
    // Rebuild from orbit (not last frame's shaken transform) to prevent drift.
    // Orbit stays authoritative for movement, camera controls and gameplay aim.
    let base = orbit.compute_transform();
    if shake.age >= shake.preset.duration_sec {
        pose.set_if_neq(base);
        pie.camera_shake = None;
    } else {
        pose.set_if_neq(shake.apply(base));
        if !pie.paused {
            shake.age += time.delta_secs();
        }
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
}
