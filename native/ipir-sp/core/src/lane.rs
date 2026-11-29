//! Work that runs one piece after another on a rayon pool, in the order it was queued: a table's block work (its
//! compiles and preparations, [`crate::Table::queue_block_work`]) on rayon's global pool, and each pool's full builds
//! ([`crate::pools::spawn_build`]). A piece that waits for a device runs on a thread of its own instead, in the same
//! order ([`Lane::queue_apart`]).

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
    queued: VecDeque<Piece>,
}

/// A piece of work, and the name of the thread of its own it runs on, if it runs apart from the pool.
struct Piece {
    job: Job,
    apart: Option<String>,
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
        self.push(Piece {
            job: Box::new(job),
            apart: None,
        });
    }

    /// Queues `job` as [`Lane::queue`] does, to run on a thread of its own named `name`, started at the process's
    /// priority, instead of in the pool: work that waits for a device, which no worker of the pool should do. It runs
    /// in the lane's order all the same, one piece at a time. When no thread can be started, it runs in the pool.
    pub fn queue_apart(self: &Arc<Self>, name: String, job: impl FnOnce() + Send + 'static) {
        self.push(Piece {
            job: Box::new(job),
            apart: Some(name),
        });
    }

    fn push(self: &Arc<Self>, piece: Piece) {
        let mut state = self.state();
        if state.running {
            state.queued.push_back(piece);
            return;
        }
        state.running = true;
        drop(state);
        self.clone().start(piece);
    }

    /// Pieces queued and not started.
    pub fn queued(&self) -> usize {
        self.state().queued.len()
    }

    fn start(self: Arc<Self>, piece: Piece) {
        let lane = self.clone();
        let Piece { job, apart } = piece;
        let run: Job = Box::new(move || {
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
        });
        let Some(name) = apart else {
            (self.spawn)(run);
            return;
        };
        // Taken once: by the thread started, or, when none could be, by the pool.
        let slot = Arc::new(Mutex::new(Some(run)));
        let theirs = slot.clone();
        let started = crate::pools::spawn_at_process_priority(name, move || {
            let run = theirs
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            if let Some(run) = run {
                // A refusal leaves the thread at the priority it was started with, the process's.
                let _ = crate::pools::run_at_process_priority();
                run();
            }
        });
        if started.is_err() {
            let run = slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            if let Some(run) = run {
                (self.spawn)(run);
            }
        }
    }

    fn state(&self) -> MutexGuard<'_, LaneState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
