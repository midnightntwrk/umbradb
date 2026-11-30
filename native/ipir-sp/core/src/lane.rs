//! Work that runs one piece after another on a rayon pool, in the order it was queued: a table's block work (its
//! compiles and preparations, [`crate::Table::queue_block_work`]) on rayon's global pool, and each pool's full builds
//! ([`crate::pools::spawn_build`]).

use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, MutexGuard};

pub(crate) type Job = Box<dyn FnOnce() + Send + 'static>;

/// How a lane puts a piece of work in its pool.
type Spawn = Box<dyn Fn(Job) + Send + Sync + 'static>;

/// Pieces of work run one after another on a rayon pool, in the order queued. At most one of them is in the pool at a
/// time, so a worker of the pool that waits inside other work (an answer's or another piece's parallel loop) finds at
/// most one of them to take up, however many are queued; the others wait here, not in the pool's queue.
pub struct Lane {
    spawn: Spawn,
    state: Mutex<LaneState>,
}

#[derive(Default)]
struct LaneState {
    running: bool,
    queued: VecDeque<Job>,
}

impl Lane {
    /// A lane on rayon's global pool (`rayon::spawn`: called on a thread of another pool, it would queue there).
    pub fn new() -> Arc<Self> {
        Self::with(rayon::spawn)
    }

    /// A lane on the pool `spawn` puts work in.
    pub fn with(spawn: impl Fn(Job) + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            spawn: Box::new(spawn),
            state: Mutex::default(),
        })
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
        let lane = self.clone();
        (self.spawn)(Box::new(move || {
            let _ = catch_unwind(AssertUnwindSafe(job));
            let next = {
                let mut state = lane.state();
                let next = state.queued.pop_front();
                state.running = next.is_some();
                next
            };
            if let Some(next) = next {
                lane.start(next);
            }
        }));
    }

    fn state(&self) -> MutexGuard<'_, LaneState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
