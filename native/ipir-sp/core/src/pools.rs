//! The two pools of threads a server's tables work on.
//!
//! - **The main pool** is rayon's global pool: sized to the cores (or to `RAYON_NUM_THREADS`, as rayon reads it), at
//!   the process's priority. Answers, a block's compile, and a build its caller sends there run on it.
//! - **The build pool** is a second rayon pool for full builds, made at its first use and kept for the process: a
//!   quarter of the cores, at least one and at most the main pool's threads, unless [`set_build_threads`] chose its
//!   size first ([`default_build_threads`] says why a quarter); its threads are named [`BUILD_THREAD_PREFIX`] and their
//!   index, and each lowers its own priority when it starts ([`Priority`]), so that a build gives way to answers on the
//!   same cores.
//!
//! [`spawn_build`] queues a build on either pool, and every parallel part it starts stays there: a [`crate::Table`]'s
//! build names no pool. A pool's builds run one after another, in the order queued, so a thread that waits inside one
//! build's parallel loop never takes up the next build on its own stack. [`status`] gives each pool's size, its
//! threads' priority as the system reports it, and the builds waiting and running on it; it never waits for a pool.

use crate::lane::Lane;
use crate::priority::{self, Priority};
use crate::Error;
use std::collections::BTreeSet;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, Once, OnceLock};

pub use crate::priority::{thread_priority, BUILD_NICE};

/// One of the two pools.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Pool {
    /// rayon's global pool, where answers run.
    Main,
    /// The pool of full builds, at a lower priority.
    Build,
}

impl Pool {
    /// `main` or `build`.
    pub fn name(self) -> &'static str {
        match self {
            Pool::Main => "main",
            Pool::Build => "build",
        }
    }

    /// The pool named `name` (`main` or `build`).
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "main" => Some(Pool::Main),
            "build" => Some(Pool::Build),
            _ => None,
        }
    }

    fn counts(self) -> &'static Counts {
        &COUNTS[self as usize]
    }
}

/// The name of the build pool's threads, followed by the thread's index (`ipir-sp-build-0`, …).
pub const BUILD_THREAD_PREFIX: &str = "ipir-sp-build-";

/// What a pool is now ([`status`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolStatus {
    pub pool: Pool,
    pub threads: usize,
    /// Its threads' priority as the system reported it (the build pool's as each thread started, the main pool's at the
    /// first [`status`]): `nice 10`, `qos utility`, … ([`Priority`]); `mixed: …` with each value when they differ.
    pub priority: String,
    /// Whether this crate lowered its threads' priority (the build pool's, on Linux and macOS).
    pub lowered: bool,
    /// Why a thread's priority could not be lowered, when one could not: the pool then runs at the priority it had.
    pub warning: Option<String>,
    /// Builds running on it ([`spawn_build`]): at most one, since a pool's builds run one after another.
    pub running: usize,
    /// Builds queued on it and not started.
    pub waiting: usize,
}

/// The build pool, its lane of builds, and what its threads found when they started.
struct BuildPool {
    pool: &'static rayon::ThreadPool,
    lane: Arc<Lane>,
    threads: usize,
    priority: String,
    lowered: bool,
    warning: Option<String>,
}

/// The main pool's size and its threads' priority, read once.
struct MainPool {
    threads: usize,
    priority: String,
}

/// A pool's builds waiting and running, in one word so that a build is counted in one of them at every moment: the
/// waiting ones in the high 32 bits, the running ones in the low 32.
struct Counts(AtomicU64);

/// One build waiting, in [`Counts`].
const WAITING: u64 = 1 << 32;

impl Counts {
    const fn new() -> Self {
        Self(AtomicU64::new(0))
    }

    fn queued(&self) {
        self.0.fetch_add(WAITING, Ordering::SeqCst);
    }

    /// One less waiting and one more running, in one step.
    fn started(&self) {
        self.0.fetch_sub(WAITING - 1, Ordering::SeqCst);
    }

    fn ended(&self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }

    /// (running, waiting), read in one step.
    fn read(&self) -> (usize, usize) {
        let both = self.0.load(Ordering::SeqCst);
        ((both & (WAITING - 1)) as usize, (both >> 32) as usize)
    }
}

static COUNTS: [Counts; 2] = [Counts::new(), Counts::new()];
/// The build pool's size, fixed by [`set_build_threads`] or by the pool's first use.
static SIZE: OnceLock<usize> = OnceLock::new();
static BUILD: OnceLock<&'static BuildPool> = OnceLock::new();
/// Held while the build pool is made, so that it is made once.
static MAKING: Mutex<()> = Mutex::new(());
/// The lane of the builds sent to the main pool.
static MAIN_BUILDS: OnceLock<Arc<Lane>> = OnceLock::new();
static MAIN: OnceLock<MainPool> = OnceLock::new();
/// Started once, by the first [`status`] that finds the main pool not read yet.
static READING_MAIN: Once = Once::new();
/// Whether [`take_warning`] gave the build pool's warning already.
static WARNED: AtomicBool = AtomicBool::new(false);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The build pool's size when none is set: a quarter of the cores the system gives this process, at least one, and no
/// more than the main pool's threads ([`build_threads_for`]).
///
/// The private sync's design gives full builds half the cores. Measured with `bench/private-sync/build-pools.ts` on an
/// Apple M4 Max (16 cores), back-to-back full builds on a build pool of half the cores raised the p99 of the answers
/// running beside them to 1.78 times their p99 alone, over the bound of 1.5 set for it; with a quarter of the cores it
/// was 1.43, and a build took about as long (5.0 s against 4.8 s). A server that wants faster builds raises the size
/// with [`set_build_threads`].
pub fn default_build_threads() -> usize {
    let cores = std::thread::available_parallelism().map_or(1, |cores| cores.get());
    build_threads_for(cores, main_threads())
}

/// The build pool's default size for `cores` cores and a main pool of `main` threads: a quarter of the cores, at least
/// one, and no more than `main`, so that a main pool made smaller than the cores (`RAYON_NUM_THREADS`, a CPU quota)
/// is not outnumbered by the builds beside it.
pub fn build_threads_for(cores: usize, main: usize) -> usize {
    (cores / 4).min(main).max(1)
}

/// The main pool's thread count, read from a thread of no pool: rayon's calls on a pool's thread name that pool.
fn main_threads() -> usize {
    if rayon::current_thread_index().is_none() {
        return rayon::current_num_threads();
    }
    std::thread::scope(|scope| scope.spawn(rayon::current_num_threads).join().unwrap_or(1))
}

/// Sets the build pool's size. It is fixed once: by the first call, or by the pool's first use (a build or [`status`])
/// with [`default_build_threads`]. A call with the size in force succeeds; another size, or one outside 1 to rayon's
/// limit, is refused.
pub fn set_build_threads(threads: usize) -> Result<(), Error> {
    let max = rayon::max_num_threads();
    if threads == 0 || threads > max {
        return Err(Error::invalid(format!(
            "the build pool's size is a whole number of threads from 1 to {max}, got {threads}"
        )));
    }
    let set = *SIZE.get_or_init(|| threads);
    if set != threads {
        return Err(Error::invalid(format!(
            "the build pool has {set} threads already: its size is set once, before the pool's first use"
        )));
    }
    Ok(())
}

/// The build pool, made at its first use. Fails when its threads cannot be started (a later call tries again).
pub fn build_pool() -> Result<&'static rayon::ThreadPool, Error> {
    Ok(build_state()?.pool)
}

fn build_state() -> Result<&'static BuildPool, Error> {
    if let Some(state) = BUILD.get() {
        return Ok(state);
    }
    let _making = lock(&MAKING);
    if let Some(state) = BUILD.get() {
        return Ok(state);
    }
    let state: &'static BuildPool = Box::leak(Box::new(make_build_pool()?));
    let _ = BUILD.set(state);
    Ok(state)
}

/// The lane of `pool`'s builds.
fn lane(pool: Pool) -> Result<&'static Arc<Lane>, Error> {
    match pool {
        Pool::Main => Ok(MAIN_BUILDS.get_or_init(Lane::new)),
        Pool::Build => Ok(&build_state()?.lane),
    }
}

/// What one build thread found when it started: whether its priority was lowered, and its priority then.
type Started = (Result<bool, String>, Priority);

fn make_build_pool() -> Result<BuildPool, Error> {
    let threads = *SIZE.get_or_init(default_build_threads);
    let started: Arc<Mutex<Vec<Option<Started>>>> = Arc::new(Mutex::new(vec![None; threads]));
    let record = started.clone();
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .thread_name(|index| format!("{BUILD_THREAD_PREFIX}{index}"))
        .start_handler(move |index| {
            let lowered = priority::lower_current_thread();
            lock(&record)[index] = Some((lowered, priority::thread_priority()));
        })
        // A build's own panics are caught in `spawn_build`; nothing else may end the process from this pool.
        .panic_handler(|_| {})
        .build()
        .map_err(|e| {
            Error::failed(format!(
                "the build pool's threads could not be started: {e}"
            ))
        })?;
    let pool: &'static rayon::ThreadPool = Box::leak(Box::new(pool));
    // A broadcast runs on every thread after its start handler: every thread has then set its priority.
    pool.broadcast(|_| ());
    let started: Vec<Started> = lock(&started).iter().flatten().cloned().collect();
    let warning = started
        .iter()
        .find_map(|(lowered, _)| lowered.as_ref().err())
        .map(|reason| {
            format!("the build pool's threads run at the priority they had: lowering it failed ({reason})")
        });
    Ok(BuildPool {
        lane: Lane::with(move |job| pool.spawn(job)),
        threads,
        priority: describe(started.iter().map(|(_, priority)| *priority)),
        lowered: started.len() == threads
            && started
                .iter()
                .all(|(lowered, _)| matches!(lowered, Ok(true))),
        warning,
        pool,
    })
}

/// One priority for threads that agree, `mixed: …` otherwise.
fn describe(priorities: impl IntoIterator<Item = Priority>) -> String {
    let mut seen: Vec<String> = Vec::new();
    for priority in priorities {
        let text = priority.to_string();
        if !seen.contains(&text) {
            seen.push(text);
        }
    }
    match seen.len() {
        0 => Priority::Unknown.to_string(),
        1 => seen.remove(0),
        _ => format!("mixed: {}", seen.join(", ")),
    }
}

/// Reads the main pool's size and its threads' priority, on each of its threads, and keeps them for [`status`]. It
/// waits for every thread of the main pool to be free once, so it is called where nothing runs there yet: the add-on
/// calls it when it is loaded, before it has queued any work. Called again, it returns what it read. Called on a
/// thread of the main pool it would wait for itself, so it is called from a thread of no pool.
pub fn read_main_pool() {
    main_state();
}

fn main_state() -> &'static MainPool {
    MAIN.get_or_init(|| {
        // On a thread of no pool, rayon's calls reach its global pool, whatever pool the caller is on.
        std::thread::scope(|scope| {
            scope
                .spawn(|| MainPool {
                    threads: rayon::current_num_threads(),
                    priority: describe(rayon::broadcast(|_| priority::thread_priority())),
                })
                .join()
                .unwrap_or(MainPool {
                    threads: 0,
                    priority: Priority::Unknown.to_string(),
                })
        })
    })
}

/// The main pool's size and priority: as read, or, before they were read, its size and `unknown`, with the reading
/// started on a thread of its own, which waits for the pool's threads to be free.
fn main_now() -> (usize, String) {
    if let Some(main) = MAIN.get() {
        return (main.threads, main.priority.clone());
    }
    READING_MAIN.call_once(|| {
        // A thread that cannot be started leaves the priority unknown; the next status() does not try again.
        let _ = std::thread::Builder::new()
            .name("ipir-sp-read-main-pool".to_string())
            .spawn(read_main_pool);
    });
    (main_threads(), Priority::Unknown.to_string())
}

/// Each pool now: the main pool, then the build pool (made by this call if it was not). It does not wait for either
/// pool's threads: until the main pool's priority was read ([`read_main_pool`], which the add-on calls when it is
/// loaded), it is `unknown`, and this call starts reading it on a thread of its own.
pub fn status() -> Result<[PoolStatus; 2], Error> {
    let build = build_state()?;
    let (main_threads, main_priority) = main_now();
    let (main_running, main_waiting) = Pool::Main.counts().read();
    let (build_running, build_waiting) = Pool::Build.counts().read();
    Ok([
        PoolStatus {
            pool: Pool::Main,
            threads: main_threads,
            priority: main_priority,
            lowered: false,
            warning: None,
            running: main_running,
            waiting: main_waiting,
        },
        PoolStatus {
            pool: Pool::Build,
            threads: build.threads,
            priority: build.priority.clone(),
            lowered: build.lowered,
            warning: build.warning.clone(),
            running: build_running,
            waiting: build_waiting,
        },
    ])
}

/// The build pool's warning ([`PoolStatus::warning`]), the first time it is asked for, so that it is reported once.
pub fn take_warning() -> Option<String> {
    let warning = BUILD.get()?.warning.clone()?;
    (!WARNED.swap(true, Ordering::SeqCst)).then_some(warning)
}

/// A thread to start: run on the thread that starts threads at the process's priority ([`spawn_at_process_priority`]).
type Start = Box<dyn FnOnce() + Send + 'static>;

/// The thread that starts threads at the process's priority, made once.
static STARTER: OnceLock<Option<mpsc::Sender<Start>>> = OnceLock::new();

/// Makes, once, the thread that starts threads at the process's priority, from the calling thread, whose priority it
/// takes: the add-on calls it when it is loaded, on the JavaScript thread. A later call does nothing.
pub fn make_thread_starter() {
    STARTER.get_or_init(|| {
        let (sender, starts) = mpsc::channel::<Start>();
        std::thread::Builder::new()
            .name("ipir-sp-thread-starter".to_string())
            .spawn(move || {
                for start in starts {
                    start();
                }
            })
            .ok()
            .map(|_| sender)
    });
}

/// Starts `work` on a thread of its own named `name`, at the process's priority whatever thread asks: on Linux a thread
/// starts at the nice value of the thread that starts it, so a thread a build's thread started would run at the build
/// pool's lower priority. The thread is started by the thread [`make_thread_starter`] made (made here, from the calling
/// thread, if it was not); this returns once it has started.
pub fn spawn_at_process_priority(
    name: String,
    work: impl FnOnce() + Send + 'static,
) -> std::io::Result<()> {
    make_thread_starter();
    let starter = STARTER
        .get()
        .and_then(Option::as_ref)
        .ok_or_else(|| std::io::Error::other("the thread that starts threads could not be made"))?;
    let (sent, started) = mpsc::channel();
    let start: Start = Box::new(move || {
        let _ = sent.send(std::thread::Builder::new().name(name).spawn(work).map(drop));
    });
    starter
        .send(start)
        .map_err(|_| std::io::Error::other("the thread that starts threads has stopped"))?;
    started
        .recv()
        .map_err(|_| std::io::Error::other("the thread that starts threads has stopped"))?
}

/// Sets the calling thread's priority to the process's own (on macOS the default QoS class; on Linux the main thread's
/// nice value, when the system lets it be raised back). `Err` with the system's reason when it refused.
pub fn run_at_process_priority() -> Result<(), String> {
    priority::run_at_process_priority()
}

/// For tests only: makes every later lowering of a build thread's priority fail, as a system that refuses it would, so
/// that what such a failure leaves (the pool's warning, given once) can be seen. To be called before the build pool is
/// made, in a process of its own: it cannot be undone.
#[doc(hidden)]
pub fn refuse_lowering() {
    priority::refuse_lowering();
}

/// The pool the calling thread is a thread of: the build pool's, or else the main pool (rayon's global pool, or a
/// pool a caller made).
pub fn current() -> Pool {
    match BUILD.get() {
        Some(state) if state.pool.current_thread_index().is_some() => Pool::Build,
        _ => Pool::Main,
    }
}

/// Queues `work` on `pool` and returns at once. A pool's builds run one after another, in the order queued: `work`
/// runs on one of the pool's threads once the builds queued before it on that pool have ended, and every parallel
/// part it starts runs on the pool too; then `done` gets its result, or its panic, on the same thread, once [`status`]
/// no longer counts it as running. Queues nothing and fails when the build pool's threads cannot be started.
///
/// Called on a thread of no pool (the add-on calls it on the JavaScript thread): `Pool::Main` queues `work` with
/// `rayon::spawn`, which a thread of another pool would send to that pool instead.
pub fn spawn_build<T: Send + 'static>(
    pool: Pool,
    work: impl FnOnce() -> T + Send + 'static,
    done: impl FnOnce(std::thread::Result<T>) + Send + 'static,
) -> Result<(), Error> {
    let lane = lane(pool)?;
    let counts = pool.counts();
    counts.queued();
    lane.queue(move || {
        counts.started();
        let result = catch_unwind(AssertUnwindSafe(work));
        counts.ended();
        // A panic of `done` is dropped: one escaping a job of rayon's global pool would end the process.
        let _ = catch_unwind(AssertUnwindSafe(|| done(result)));
    });
    Ok(())
}

/// The names of the threads that ran a piece of work's own parallel parts: a block's hints, column by column. A thread
/// with no name is `rayon-<index>` (rayon's global pool names none) or `unnamed`. For tests only.
#[doc(hidden)]
#[derive(Debug, Default)]
pub struct Witness(Mutex<BTreeSet<String>>);

impl Witness {
    pub fn new() -> Self {
        Self::default()
    }

    /// Notes the calling thread.
    pub(crate) fn note(&self) {
        let thread = std::thread::current();
        let name = match (thread.name(), rayon::current_thread_index()) {
            (Some(name), _) => name.to_string(),
            (None, Some(index)) => format!("rayon-{index}"),
            (None, None) => "unnamed".to_string(),
        };
        lock(&self.0).insert(name);
    }

    /// The names noted, sorted.
    pub fn threads(&self) -> Vec<String> {
        lock(&self.0).iter().cloned().collect()
    }
}
