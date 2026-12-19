//! Dojo's opt-in per-render-frame pipeline creation budget and fair waiting queue.
//! Kept GPU-independent so scheduling invariants can be tested without an adapter.
use std::collections::{HashSet, VecDeque};

#[derive(Default)]
pub(super) struct PipelineCreationBudget {
    limit: Option<usize>,
    time_budget_ms: Option<f64>,
    frame_start_ms: f64,
    started: usize,
}

impl PipelineCreationBudget {
    pub(super) fn set_limit(&mut self, limit: Option<usize>) {
        // Reconfiguration must not grant a second allowance within the same frame.
        self.limit = limit;
    }

    pub(super) fn set_time_budget_ms(&mut self, budget_ms: Option<f64>) {
        self.time_budget_ms = budget_ms.filter(|ms| ms.is_finite() && *ms >= 0.0);
    }

    pub(super) fn is_limited(&self) -> bool {
        self.limit.is_some() || self.time_budget_ms.is_some()
    }

    #[cfg(test)]
    pub(super) fn begin_frame(&mut self) {
        self.begin_frame_at(0.0);
    }

    pub(super) fn begin_frame_at(&mut self, now_ms: f64) {
        self.started = 0;
        self.frame_start_ms = now_ms;
    }

    #[cfg(test)]
    pub(super) fn can_start(&self) -> bool {
        self.can_start_at(self.frame_start_ms)
    }

    pub(super) fn can_start_at(&self, now_ms: f64) -> bool {
        if let Some(limit) = self.limit
            && self.started >= limit
        {
            return false;
        }
        // Always allow at least one attempt when limit != Some(0), so a single slow
        // cold compile can never starve the queue permanently.
        if self.started == 0 {
            return true;
        }
        if let Some(budget_ms) = self.time_budget_ms {
            let elapsed = (now_ms - self.frame_start_ms).max(0.0);
            if elapsed >= budget_ms {
                return false;
            }
        }
        true
    }

    pub(super) fn record_attempt(&mut self, waiting_for_dependency: bool) {
        // Missing shaders/imports never reached GPU pipeline creation. Permanent
        // failures do consume the allowance to bound repeated expensive work.
        if !waiting_for_dependency {
            self.started = self.started.saturating_add(1);
        }
    }
}

#[derive(Default)]
pub(super) struct PipelineCreationQueue {
    order: VecDeque<usize>,
    members: HashSet<usize>,
}

impl PipelineCreationQueue {
    pub(super) fn insert(&mut self, id: usize) {
        if self.members.insert(id) {
            self.order.push_back(id);
        }
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = &usize> {
        self.order.iter()
    }

    pub(super) fn len(&self) -> usize {
        self.order.len()
    }

    pub(super) fn pop_front(&mut self) -> Option<usize> {
        let id = self.order.pop_front()?;
        self.members.remove(&id);
        Some(id)
    }

    // Used only to restore a deferred head or prioritize a newly requested output
    // blit. Normal enqueue/pop operations are O(1); promotion is not a hot path.
    pub(super) fn prioritize(&mut self, id: usize) {
        if self.order.front() == Some(&id) {
            return;
        }
        if !self.members.insert(id) {
            let index = self.order.iter().position(|entry| *entry == id).unwrap();
            self.order.remove(index);
        }
        self.order.push_front(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_queue_calls_share_one_frame_allowance() {
        let mut budget = PipelineCreationBudget::default();
        budget.set_limit(Some(1));
        assert!(budget.is_limited());
        assert!(budget.can_start());
        budget.record_attempt(false);
        assert!(!budget.can_start());
        budget.set_limit(Some(1));
        assert!(!budget.can_start());
        budget.begin_frame();
        assert!(budget.can_start());
    }

    #[test]
    fn transient_dependencies_do_not_consume_the_allowance() {
        let mut budget = PipelineCreationBudget::default();
        budget.set_limit(Some(1));
        for _ in 0..10 {
            budget.record_attempt(true);
            assert!(budget.can_start());
        }
        budget.record_attempt(false);
        assert!(!budget.can_start());
    }

    #[test]
    fn unlimited_default_and_zero_budget() {
        let mut budget = PipelineCreationBudget::default();
        assert!(!budget.is_limited());
        for _ in 0..100 {
            assert!(budget.can_start());
            budget.record_attempt(false);
        }
        budget.set_limit(Some(0));
        budget.begin_frame();
        assert!(!budget.can_start());
        budget.set_limit(None);
        assert!(budget.can_start());
    }

    #[test]
    fn queue_deduplicates_and_can_requeue_invalidated_ids() {
        let mut queue = PipelineCreationQueue::default();
        queue.insert(2);
        queue.insert(3);
        queue.insert(2);
        assert_eq!(queue.iter().copied().collect::<Vec<_>>(), [2, 3]);
        assert_eq!(queue.pop_front(), Some(2));
        queue.insert(2);
        assert_eq!(queue.pop_front(), Some(3));
        assert_eq!(queue.pop_front(), Some(2));
        assert_eq!(queue.pop_front(), None);
    }

    #[test]
    fn output_priority_and_deferred_head_preserve_remaining_tasks() {
        let mut queue = PipelineCreationQueue::default();
        for id in 0..4 {
            queue.insert(id);
        }
        queue.prioritize(3);
        queue.prioritize(3);
        assert_eq!(queue.pop_front(), Some(3));
        let deferred = queue.pop_front().unwrap();
        queue.prioritize(deferred);
        assert_eq!(queue.iter().copied().collect::<Vec<_>>(), [0, 1, 2]);
    }

    #[test]
    fn blocked_dependency_rotates_without_starvation_or_lost_tasks() {
        let mut queue = PipelineCreationQueue::default();
        let mut budget = PipelineCreationBudget::default();
        budget.set_limit(Some(1));
        for id in 0..4 {
            queue.insert(id);
        }
        let mut created = Vec::new();
        for frame in 0..4 {
            budget.begin_frame();
            let before = created.len();
            for _ in 0..queue.len() {
                let id = queue.pop_front().unwrap();
                if !budget.can_start() {
                    queue.prioritize(id);
                    break;
                }
                let dependency_missing = id == 0 && frame < 3;
                budget.record_attempt(dependency_missing);
                if dependency_missing {
                    queue.insert(id);
                } else {
                    created.push(id);
                }
            }
            assert_eq!(created.len() - before, 1);
        }
        assert_eq!(created, [1, 2, 3, 0]);
        assert_eq!(queue.len(), 0);
    }

    #[test]
    fn time_budget_batches_fast_hits_and_stops_after_slow_compile() {
        let mut budget = PipelineCreationBudget::default();
        budget.set_limit(Some(16));
        budget.set_time_budget_ms(Some(24.0));
        budget.begin_frame_at(100.0);

        // Fast cached pipelines (1ms each) continue up to the per-frame cap.
        for i in 0..16 {
            let now = 100.0 + i as f64;
            assert!(budget.can_start_at(now));
            budget.record_attempt(false);
        }
        assert!(!budget.can_start_at(116.0), "must respect max count cap");

        // Next frame: first slow pipeline takes 80ms -> stops immediately after 1.
        budget.begin_frame_at(200.0);
        assert!(budget.can_start_at(200.0));
        budget.record_attempt(false);
        assert!(!budget.can_start_at(280.0), "must yield after exceeding ms budget");

        // Zero limit (diagnostic pause) still blocks even the first attempt.
        budget.set_limit(Some(0));
        budget.begin_frame_at(300.0);
        assert!(!budget.can_start_at(300.0));
    }
}
