/// Instance-local discontinuity tracking. Preview cursors can wrap naturally; the owner
/// supplies a revision for explicit seeks/clip changes instead of guessing from cursor values.
/// PIE has a monotonic clock and can use the fallback without a revision.
#[derive(Clone, Copy, Debug, Default)]
pub struct ClothPlaybackClock {
    previous_time: Option<f32>,
    previous_revision: Option<u64>,
}
impl ClothPlaybackClock {
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    /// True only when the solver's history must be reset (including first activation).
    pub fn observe(&mut self, time: f32, dt: f32, revision: Option<u64>) -> bool {
        let reset = self.previous_time.is_none()
            || self.previous_revision != revision
            || (revision.is_none()
                && self.previous_time.is_some_and(|last| {
                    time < last - 1e-5
                        || (time - last).abs() > dt.max(0.) + 0.1
                        || (dt <= 0. && (time - last).abs() > 1e-6)
                }));
        self.previous_time = Some(time);
        self.previous_revision = revision;
        reset
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn looping_preview_preserves_history_but_explicit_seeks_reset_it() {
        let mut clock = ClothPlaybackClock::default();
        assert!(clock.observe(0., 0., Some(1)));
        for frame in 1..=360 {
            assert!(!clock.observe((frame % 36) as f32 / 60., 1. / 60., Some(1)));
        }
        assert!(!clock.observe(0., 0., Some(1)), "pause is not a seek");
        assert!(
            clock.observe(0., 0., Some(2)),
            "same-time explicit seek still resets"
        );
        assert!(!clock.observe(0., 0., Some(2)));
        assert!(clock.observe(0.3, 0., Some(3)));
        clock.clear();
        assert!(
            clock.observe(0.3, 0., Some(3)),
            "reactivated instances reset once"
        );
    }

    #[test]
    fn monotonic_pie_pause_and_discontinuities_keep_their_existing_semantics() {
        let mut clock = ClothPlaybackClock::default();
        assert!(clock.observe(0., 0., None));
        assert!(!clock.observe(0.016, 0.016, None));
        assert!(!clock.observe(0.016, 0., None));
        assert!(clock.observe(0.5, 0., None));
        assert!(clock.observe(0., 0.016, None));
        assert!(clock.observe(1., 0.016, None));
    }
}
