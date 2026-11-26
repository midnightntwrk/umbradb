//! What a process's pools do from their first use, in a process of its own (the pools are made once a process): a main
//! pool of two threads and a build pool of two threads.
//!
//! - Each pool's builds run one after another: a second build queued while the first runs does not enter the pool,
//!   so no free thread, and no thread waiting inside the first build, takes it up before the first has ended.

use ipir_sp_core::pools;
use ipir_sp_core::Pool;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// How long a step here may take on a loaded machine before the test calls it stuck.
const STUCK: Duration = Duration::from_secs(120);

/// A gate that work waits at until it is opened.
#[derive(Clone, Default)]
struct Gate(Arc<(Mutex<bool>, Condvar)>);

impl Gate {
    fn wait(&self) {
        let (open, changed) = &*self.0;
        let mut open = open.lock().unwrap();
        while !*open {
            open = changed.wait(open).unwrap();
        }
    }

    fn open(&self) {
        let (open, changed) = &*self.0;
        *open.lock().unwrap() = true;
        changed.notify_all();
    }
}

/// Waits until `ready()` holds, checking every millisecond.
fn until(what: &str, mut ready: impl FnMut() -> bool) {
    let started = Instant::now();
    while !ready() {
        assert!(started.elapsed() < STUCK, "never saw {what}");
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// Queues a build on `pool` that marks `started`, waits for `gate`, and ends; returns the receiver of its end.
fn gated_build(pool: Pool, gate: &Gate, started: &Arc<AtomicBool>) -> mpsc::Receiver<()> {
    let (sent, received) = mpsc::channel();
    let (gate, started) = (gate.clone(), started.clone());
    pools::spawn_build(
        pool,
        move || {
            started.store(true, Ordering::SeqCst);
            gate.wait();
        },
        move |result| {
            result.unwrap();
            sent.send(()).unwrap();
        },
    )
    .unwrap();
    received
}

/// Queues a build on `pool` that only records whether `first` had ended when it started; returns that, once it ends.
fn second_build(
    pool: Pool,
    first_ended: &Arc<AtomicBool>,
    started: &Arc<AtomicBool>,
) -> mpsc::Receiver<bool> {
    let (sent, received) = mpsc::channel();
    let (first_ended, started) = (first_ended.clone(), started.clone());
    pools::spawn_build(
        pool,
        move || {
            started.store(true, Ordering::SeqCst);
            first_ended.load(Ordering::SeqCst)
        },
        move |result| sent.send(result.unwrap()).unwrap(),
    )
    .unwrap();
    received
}

/// One build after another on `pool`, two threads: while the first holds one thread, a piece of work queued after the
/// second ends on the other thread, and the second has still not started; it starts once the first has ended.
fn builds_run_one_after_another(pool: Pool, barrier: impl FnOnce()) {
    let (gate, first_started) = (Gate::default(), Arc::new(AtomicBool::new(false)));
    let first = gated_build(pool, &gate, &first_started);
    until("the first build start", || {
        first_started.load(Ordering::SeqCst)
    });
    let (first_ended, second_started) = (
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
    );
    let second = second_build(pool, &first_ended, &second_started);
    // Queued after the second build: the pool's other thread takes work in the order it reaches the pool, so had the
    // second build reached it, that thread would have run it before this.
    barrier();
    assert!(
        !second_started.load(Ordering::SeqCst),
        "on the {} pool a second build started while the first ran",
        pool.name()
    );
    if pool == Pool::Build {
        let [_, build] = pools::status().unwrap();
        assert_eq!((build.running, build.waiting), (1, 1));
    }
    first_ended.store(true, Ordering::SeqCst);
    gate.open();
    first.recv_timeout(STUCK).unwrap();
    assert!(
        second.recv_timeout(STUCK).unwrap(),
        "the second build started before the first had ended"
    );
}

#[test]
fn a_processs_pools_from_their_first_use() {
    rayon::ThreadPoolBuilder::new()
        .num_threads(2)
        .build_global()
        .unwrap();
    pools::set_build_threads(2).unwrap();

    // Each pool's builds run one after another.
    builds_run_one_after_another(Pool::Build, || {
        pools::build_pool().unwrap().install(|| ());
    });
    builds_run_one_after_another(Pool::Main, || {
        // From a thread of no pool, `rayon::join` queues its work on the global pool and waits for it.
        rayon::join(|| (), || ());
    });
    assert_eq!(pools::status().unwrap()[1].running, 0);
}
