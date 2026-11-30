//! The two pools: full builds on the build pool, of a quarter of the cores (no more than the main pool's threads),
//! named, at a lower priority read back from the system; nothing of a build on the main pool's threads, and nothing of
//! an answer or a block's compile on the build pool's; the same bytes from either pool; builds counted while they wait
//! and run, one running at a time, each in one of the two counts at every moment; a build's panic leaving the pool
//! usable; the pool's size fixed at its first use.
//!
//! Each test holds the file's lock: some hold every thread of a pool, which the others would wait for.

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::pools::{self, Witness, BUILD_THREAD_PREFIX};
use ipir_sp_core::{Error, ErrorKind, Pool, Priority, Table};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

static SERIAL: Mutex<()> = Mutex::new(());

fn serial() -> MutexGuard<'static, ()> {
    SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// How long a build or an answer here may take on a loaded machine before the test calls it stuck.
const STUCK: Duration = Duration::from_secs(300);

/// Every thread of a pool held in a broadcast until this is dropped.
struct Hold {
    gate: Arc<(Mutex<bool>, Condvar)>,
    holder: Option<JoinHandle<()>>,
}

/// Holds every thread of `pool`, or of rayon's global pool when `None`, and returns once all of them are held.
fn hold(pool: Option<&'static rayon::ThreadPool>) -> Hold {
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let arrived = Arc::new(AtomicUsize::new(0));
    let (g, a) = (gate.clone(), arrived.clone());
    let wait = move |_: rayon::BroadcastContext<'_>| {
        a.fetch_add(1, Ordering::SeqCst);
        let (open, changed) = &*g;
        let mut open = open.lock().unwrap();
        while !*open {
            open = changed.wait(open).unwrap();
        }
    };
    // From a thread of no pool, `rayon::current_num_threads` and `rayon::broadcast` are the global pool's.
    let threads = pool.map_or_else(rayon::current_num_threads, |p| p.current_num_threads());
    let holder = std::thread::spawn(move || match pool {
        Some(pool) => drop(pool.broadcast(wait)),
        None => drop(rayon::broadcast(wait)),
    });
    let started = Instant::now();
    while arrived.load(Ordering::SeqCst) < threads {
        assert!(
            started.elapsed() < STUCK,
            "the pool's threads were not all held"
        );
        std::thread::sleep(Duration::from_millis(1));
    }
    Hold {
        gate,
        holder: Some(holder),
    }
}

impl Drop for Hold {
    fn drop(&mut self) {
        let (open, changed) = &*self.gate;
        *open.lock().unwrap() = true;
        changed.notify_all();
        if let Some(holder) = self.holder.take() {
            holder.join().unwrap();
        }
    }
}

/// A build of `cells` (whole blocks) queued on `pool`, its hints' threads noted; waits for it.
fn build_on(pool: Pool, rows: usize, cells: &[u16]) -> (Table, Vec<String>) {
    let blocks = blocks(rows, cells);
    let capacity = blocks.len() + 1;
    let (sent, received) = mpsc::channel();
    pools::spawn_build(
        pool,
        move || {
            let witness = Witness::new();
            let built = Table::build_witnessed(rows, capacity, blocks, cpu(), &witness);
            (built, witness.threads())
        },
        move |result| sent.send(result).unwrap(),
    )
    .unwrap();
    let (built, threads) = received
        .recv_timeout(STUCK)
        .expect("the build ended")
        .expect("the build did not panic");
    (built.unwrap().0, threads)
}

fn is_build_thread(name: &str) -> bool {
    name.strip_prefix(BUILD_THREAD_PREFIX)
        .is_some_and(|index| index.parse::<usize>().is_ok())
}

/// The priority a build thread has once lowered, given the priority of the thread that started the pool.
fn lowered_from(start: Priority) -> Priority {
    match start {
        Priority::Nice(nice) => Priority::Nice(nice.max(pools::BUILD_NICE)),
        Priority::Qos { .. } => Priority::Qos {
            class: 0x11,
            relative: 0,
        },
        Priority::Unknown => Priority::Unknown,
    }
}

#[test]
fn the_build_pool_has_a_quarter_of_the_cores_named_threads_and_a_lower_priority() {
    let _serial = serial();
    // As the add-on does when it is loaded: the main pool's priority read while it is idle.
    pools::read_main_pool();
    let [main, build] = pools::status().unwrap();
    let cores = std::thread::available_parallelism().unwrap().get();
    let quarter = (cores / 4).min(rayon::current_num_threads()).max(1);
    assert_eq!(pools::default_build_threads(), quarter);
    assert_eq!(build.pool, Pool::Build);
    assert_eq!(build.threads, quarter);
    assert_eq!(main.pool, Pool::Main);
    assert_eq!(main.threads, rayon::current_num_threads());

    let pool = pools::build_pool().unwrap();
    let mut names: Vec<String> = pool
        .broadcast(|_| std::thread::current().name().unwrap_or("").to_string())
        .into_iter()
        .collect();
    names.sort_by_key(|name| name[BUILD_THREAD_PREFIX.len()..].parse::<usize>().unwrap());
    let expected: Vec<String> = (0..build.threads)
        .map(|i| format!("{BUILD_THREAD_PREFIX}{i}"))
        .collect();
    assert_eq!(names, expected);

    // Read back from the system on each thread, not from the pool's record.
    let start = pools::thread_priority();
    let on_build = pool.broadcast(|_| pools::thread_priority());
    let on_main = rayon::broadcast(|_| pools::thread_priority());
    eprintln!("this thread {start}; build pool {on_build:?}; main pool {on_main:?}");
    assert!(
        on_build.iter().all(|&p| p == lowered_from(start)),
        "{on_build:?}"
    );
    if cfg!(target_os = "linux") {
        assert!(
            matches!(on_build[0], Priority::Nice(n) if n >= 10),
            "{on_build:?}"
        );
        assert_eq!(build.priority, on_build[0].to_string());
        assert!(on_main.iter().all(|&p| p == start), "{on_main:?}");
        assert!(build.lowered);
    }
    if cfg!(target_os = "macos") {
        assert_eq!(build.priority, "qos utility");
        assert!(on_main.iter().all(|&p| p != on_build[0]), "{on_main:?}");
        assert!(build.lowered);
    }
    assert_eq!(build.warning, None);
    assert_eq!(pools::take_warning(), None);
    assert!(!main.lowered);
    assert_eq!(main.priority, on_main[0].to_string());
    assert_eq!((build.running, build.waiting), (0, 0));
}

#[test]
fn the_build_pools_default_is_a_quarter_of_the_cores_at_most_the_main_pools_size() {
    assert_eq!(pools::build_threads_for(16, 16), 4);
    assert_eq!(pools::build_threads_for(64, 64), 16);
    // A main pool made smaller than the cores (RAYON_NUM_THREADS, a CPU quota): no more builds than answers' threads.
    assert_eq!(pools::build_threads_for(64, 4), 4);
    assert_eq!(pools::build_threads_for(16, 2), 2);
    assert_eq!(pools::build_threads_for(3, 16), 1);
    assert_eq!(pools::build_threads_for(1, 1), 1);
    assert_eq!(pools::build_threads_for(64, 0), 1);
}

#[test]
fn a_build_on_the_build_pool_uses_no_thread_of_the_main_pool() {
    let _serial = serial();
    pools::status().unwrap();
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 91);
    let (table, threads) = {
        let _main = hold(None);
        // Were any of the build's work queued on the main pool, it would wait for the hold, and this would time out.
        build_on(Pool::Build, rows, &cells)
    };
    assert!(!threads.is_empty());
    assert!(
        threads.iter().all(|t| is_build_thread(t)),
        "the hints ran on {threads:?}"
    );
    assert_eq!(table.info().pool, Pool::Build);
    assert_equals_upstream(&table, rows, &cells, 1);
}

#[test]
fn answers_and_a_block_compile_use_no_thread_of_the_build_pool() {
    let _serial = serial();
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 92);
    let (table, _) = table(rows, 3, &cells);
    let table = Arc::new(table);
    table.write(5, 2 * RING, &[7, 8, 9]).unwrap();
    let (sent, received) = mpsc::channel();
    {
        let _build = hold(Some(pools::build_pool().unwrap()));
        let t = table.clone();
        // A thread of no pool, as the add-on's libuv threads and JavaScript thread are.
        std::thread::spawn(move || {
            let witness = Witness::new();
            let compiled = t.compile_block_witnessed(2, &witness).map(|c| c.served);
            let answered = t.respond(&call(rows, 2)).map(|a| a.count);
            sent.send((compiled, answered, witness.threads())).unwrap();
        });
        let (compiled, answered, threads) = received.recv_timeout(STUCK).expect("not stuck");
        assert_eq!(compiled.unwrap(), 3);
        assert_eq!(answered.unwrap(), 4);
        assert!(
            threads.iter().all(|t| t.starts_with("rayon-")),
            "the hints ran on {threads:?}"
        );
    }
    let mut with_record = cells.clone();
    with_record.extend(std::iter::repeat_n(0, rows * RING));
    for (i, value) in [7, 8, 9].into_iter().enumerate() {
        with_record[(2 * RING + i) * rows + 5] = value;
    }
    assert_equals_upstream(&table, rows, &with_record, 3);
}

#[test]
fn a_build_on_the_main_pool_runs_there_and_equals_one_on_the_build_pool() {
    let _serial = serial();
    let rows = 4096;
    let cells = cells(rows, 2 * RING, 93);
    let (on_main, main_threads) = build_on(Pool::Main, rows, &cells);
    let (on_build, build_threads) = build_on(Pool::Build, rows, &cells);
    assert!(
        main_threads.iter().all(|t| t.starts_with("rayon-")),
        "{main_threads:?}"
    );
    assert!(
        build_threads.iter().all(|t| is_build_thread(t)),
        "{build_threads:?}"
    );
    assert_eq!(on_main.info().pool, Pool::Main);
    assert_eq!(on_build.info().pool, Pool::Build);
    assert_eq!(on_main.published_masks(), on_build.published_masks());
    for (a, b) in on_main.view().blocks().iter().zip(on_build.view().blocks()) {
        assert_eq!(a.masks(), b.masks());
        assert_eq!(a.matrix_words().unwrap(), b.matrix_words().unwrap());
    }
    let call = call(rows, 4);
    assert_eq!(
        on_main.respond(&call).unwrap().bytes,
        on_build.respond(&call).unwrap().bytes
    );
    assert_equals_upstream(&on_build, rows, &cells, 4);
    // Built on the test's thread, a table is the main pool's.
    assert_eq!(table(2048, 1, &cells_of(2048)).0.info().pool, Pool::Main);
}

fn cells_of(rows: usize) -> Vec<u16> {
    cells(rows, RING, 94)
}

#[test]
fn builds_are_counted_while_they_wait_and_run_one_at_a_time_and_a_panic_leaves_the_pool_usable() {
    let _serial = serial();
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let (sent, received) = mpsc::channel();
    {
        let _held = hold(Some(pools::build_pool().unwrap()));
        for n in 0..2 {
            let (g, s) = (gate.clone(), sent.clone());
            pools::spawn_build(
                Pool::Build,
                move || {
                    let (open, changed) = &*g;
                    let mut open = open.lock().unwrap();
                    while !*open {
                        open = changed.wait(open).unwrap();
                    }
                    n
                },
                move |result| s.send(result.unwrap()).unwrap(),
            )
            .unwrap();
        }
        let build = &pools::status().unwrap()[1];
        assert_eq!(
            (build.running, build.waiting),
            (0, 2),
            "both wait for the held pool"
        );
    }
    // Released: the first runs and waits for the gate; the second waits behind it, whatever the pool's size.
    let started = Instant::now();
    loop {
        let build = &pools::status().unwrap()[1];
        if (build.running, build.waiting) == (1, 1) {
            break;
        }
        assert!(started.elapsed() < STUCK, "{build:?}");
        assert!(build.running <= 1, "two builds ran at once: {build:?}");
        std::thread::sleep(Duration::from_millis(1));
    }
    {
        let (open, changed) = &*gate;
        *open.lock().unwrap() = true;
        changed.notify_all();
    }
    let done: Vec<i32> = (0..2)
        .map(|_| received.recv_timeout(STUCK).unwrap())
        .collect();
    assert_eq!(
        done,
        [0, 1],
        "the builds ended in the order they were queued"
    );
    // `done` runs once a build no longer counts.
    let build = &pools::status().unwrap()[1];
    assert_eq!((build.running, build.waiting), (0, 0));

    let (sent, received) = mpsc::channel();
    pools::spawn_build(
        Pool::Build,
        || -> usize { panic!("a build that panics, on purpose") },
        move |result| sent.send(result.is_err()).unwrap(),
    )
    .unwrap();
    assert!(
        received.recv_timeout(STUCK).unwrap(),
        "the panic reached done"
    );
    let rows = 2048;
    let cells = cells_of(rows);
    let (table, _) = build_on(Pool::Build, rows, &cells);
    assert_equals_upstream(&table, rows, &cells, 5);
    let build = &pools::status().unwrap()[1];
    assert_eq!((build.running, build.waiting), (0, 0));
}

#[test]
fn a_build_is_counted_as_waiting_or_running_at_every_moment_until_it_ends() {
    let _serial = serial();
    const BUILDS: usize = 4000;
    let finished = Arc::new(AtomicUsize::new(0));
    let (sent, received) = mpsc::channel();
    {
        // Nothing starts until every build is queued.
        let _held = hold(Some(pools::build_pool().unwrap()));
        for _ in 0..BUILDS {
            let (f, s) = (finished.clone(), sent.clone());
            pools::spawn_build(
                Pool::Build,
                // A build's work ends before it stops counting as running.
                move || f.fetch_add(1, Ordering::SeqCst),
                move |_| s.send(()).unwrap(),
            )
            .unwrap();
        }
        let build = &pools::status().unwrap()[1];
        assert_eq!(build.running + build.waiting, BUILDS);
    }
    // While the builds start and end one after another, every reading of the two counts holds each build not ended:
    // the builds whose work has not finished, read after the counts, are at most the counts' sum.
    let mut readings = 0usize;
    loop {
        let build = &pools::status().unwrap()[1];
        let unfinished = BUILDS - finished.load(Ordering::SeqCst);
        assert!(
            build.running + build.waiting >= unfinished,
            "a build was counted neither waiting nor running: {build:?} with {unfinished} builds not ended"
        );
        assert!(build.running <= 1, "{build:?}");
        readings += 1;
        if unfinished == 0 {
            break;
        }
    }
    for _ in 0..BUILDS {
        received.recv_timeout(STUCK).unwrap();
    }
    let build = &pools::status().unwrap()[1];
    assert_eq!((build.running, build.waiting), (0, 0));
    eprintln!("{readings} readings of the counts while {BUILDS} builds ran");
}

#[test]
fn the_build_pool_keeps_the_size_it_was_made_with() {
    let _serial = serial();
    let threads = pools::status().unwrap()[1].threads;
    assert_eq!(pools::set_build_threads(threads), Ok(()));
    let refused = |result: Result<(), Error>| {
        let error = result.unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Invalid);
        error.message().to_string()
    };
    assert_eq!(
        refused(pools::set_build_threads(threads + 1)),
        format!(
            "the build pool has {threads} threads already: its size is set once, before the pool's first use"
        )
    );
    let max = rayon::max_num_threads();
    for bad in [0, max + 1] {
        assert_eq!(
            refused(pools::set_build_threads(bad)),
            format!(
                "the build pool's size is a whole number of threads from 1 to {max}, got {bad}"
            )
        );
    }
    assert_eq!(pools::status().unwrap()[1].threads, threads);
}

#[test]
fn a_pool_is_named_by_main_or_build() {
    assert_eq!(Pool::from_name("main"), Some(Pool::Main));
    assert_eq!(Pool::from_name("build"), Some(Pool::Build));
    assert_eq!(Pool::from_name("other"), None);
    assert_eq!((Pool::Main.name(), Pool::Build.name()), ("main", "build"));
    assert_eq!(Priority::Nice(10).to_string(), "nice 10");
    assert_eq!(
        Priority::Qos {
            class: 0x11,
            relative: 0
        }
        .to_string(),
        "qos utility"
    );
    assert_eq!(
        Priority::Qos {
            class: 0x15,
            relative: -1
        }
        .to_string(),
        "qos default -1"
    );
    assert_eq!(
        Priority::Qos {
            class: 0x07,
            relative: 0
        }
        .to_string(),
        "qos 0x07"
    );
    assert_eq!(Priority::Unknown.to_string(), "unknown");
}
