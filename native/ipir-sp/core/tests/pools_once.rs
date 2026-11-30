//! What a process's pools do from their first use, in a process of its own (the pools are made once a process): a main
//! pool of two threads, a build pool of two threads whose priority the system refuses to lower.
//!
//! - The first `status()` returns at once while every thread of the main pool is busy, and the main pool's priority,
//!   read once its threads are free, is filled in afterwards.
//! - A build thread that could not lower its priority leaves a warning, given once.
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
    pools::refuse_lowering();

    // The first status() while both threads of the main pool are each inside one piece of work: it waits for neither.
    let gate = Gate::default();
    let (arrived, all) = (Arc::new(Mutex::new(0usize)), 2usize);
    for _ in 0..all {
        let (gate, arrived) = (gate.clone(), arrived.clone());
        rayon::spawn(move || {
            *arrived.lock().unwrap() += 1;
            gate.wait();
        });
    }
    until("both main threads busy", || *arrived.lock().unwrap() == all);
    let (sent, received) = mpsc::channel();
    // From a thread of no pool, as the add-on's JavaScript thread is.
    std::thread::spawn(move || sent.send(pools::status()).unwrap());
    let [main, build] = received
        .recv_timeout(STUCK)
        .expect("the first status() returned while the main pool was busy")
        .unwrap();
    assert_eq!(main.threads, 2);
    assert_eq!(
        main.priority, "unknown",
        "the main pool's priority cannot have been read yet"
    );
    assert_eq!(build.threads, 2);
    gate.open();
    // Read on a thread of its own once the main pool's threads were free.
    until("the main pool's priority read", || {
        pools::status().unwrap()[0].priority != "unknown"
    });
    let on_main: Vec<String> = rayon::broadcast(|_| pools::thread_priority().to_string());
    assert_eq!(pools::status().unwrap()[0].priority, on_main[0]);

    // The build pool's threads could not lower their priority: said by status(), and given once.
    let warning = "the build pool's threads run at the priority they had: lowering it failed (refused, for a test)";
    let [_, build] = pools::status().unwrap();
    assert!(!build.lowered);
    assert_eq!(build.warning.as_deref(), Some(warning));
    assert_eq!(pools::take_warning().as_deref(), Some(warning));
    assert_eq!(pools::take_warning(), None);
    if cfg!(target_os = "macos") {
        assert_ne!(build.priority, "qos utility");
    }
    if cfg!(target_os = "linux") {
        assert_eq!(build.priority, pools::thread_priority().to_string());
    }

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
