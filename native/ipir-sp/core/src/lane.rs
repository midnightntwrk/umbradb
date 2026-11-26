//! Work that runs one piece after another on rayon's pool, in the order it was queued: a table's block work (its
//! compiles and preparations, [`crate::Table::queue_block_work`]).

use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, MutexGuard};

type Job = Box<dyn FnOnce() + Send + 'static>;

/// Pieces of work run one after another on rayon's pool, in the order queued. At most one of them is in the pool at a
/// time, so a worker of the pool that waits inside other work (an answer's parallel loop) finds at most one of them
/// to take up, however many are queued; the others wait here, not in the pool's queue.
#[derive(Default)]
pub struct Lane {
    state: Mutex<LaneState>,
}

#[derive(Default)]
struct LaneState {
    running: bool,
    queued: VecDeque<Job>,
}

impl Lane {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Queues `job`: it runs on rayon's pool once the work queued before it has ended. A panic of a piece ends that
    /// piece only.
    pub fn queue(self: &Arc<Self>, job: impl FnOnce() + Send + 'static) {
        let job: Job = Box::new(job);
        let mut state = self.state();
        if state.running {
            state.queued.push_back(job);
            return;
        }
        state.running = true;
        drop(state);
        self.clone().start(job);
    }

    /// Pieces queued and not started.
    pub fn queued(&self) -> usize {
        self.state().queued.len()
    }

    fn start(self: Arc<Self>, job: Job) {
        rayon::spawn(move || {
            let _ = catch_unwind(AssertUnwindSafe(job));
            let next = {
                let mut state = self.state();
                let next = state.queued.pop_front();
                state.running = next.is_some();
                next
            };
            if let Some(next) = next {
                self.start(next);
            }
        });
    }

    fn state(&self) -> MutexGuard<'_, LaneState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
