//! The server's N-API add-on: `ipir-sp-core`'s tables for Node. The typed layer over it is
//! `src/private-sync/ipir-sp/` in the repository; `../build.sh native` builds this crate and places the library at
//! `ipir-sp-server.node` beside its manifest.
//!
//! Tables live in a registry by an integer handle; `release` removes one (an answer in flight keeps its table until it
//! ends). Nothing heavy runs on the JavaScript thread, which only copies the bytes it is given:
//!
//! - **Every array a call is given is read during the call only.** `build`, `addBuildCells`, `prepareBlock`, `write`
//!   and `respond` copy what they need from their arrays before they return, so the caller may change, reuse or
//!   detach an array once the call has returned. One call copies at most [`COPY_LIMIT_CELLS`] cells (256 MiB): a
//!   larger table is built block by block (`beginBuild`, `addBuildCells` with one or more blocks at a time,
//!   `endBuild`).
//! - `build` and `endBuild` run on rayon's pool (one per process, sized to the cores) and settle their promise from
//!   there, so no libuv thread waits on them;
//! - `compileBlock` and `prepareBlock` take the block's cells when they are called, compile on rayon's pool, one after
//!   another for one table (another table's beside them), and settle their promise from there. `compileBlock` puts
//!   its block in place in the step that settles its promise, on the JavaScript thread: code that runs before that
//!   step sees the old block, code after it the new one;
//! - `respond` checks the call's length and count and takes the table's served blocks when it is called, then answers
//!   on rayon's pool and settles its promise from there, so no libuv thread waits on an answer. Answers in flight are
//!   bounded per process (`configureAnswers`, 64 by default): above the bound a call is refused at once with `[busy]`;
//! - `serveBlocks` serves prepared blocks together, at once, on the calling thread (it only swaps them in under the
//!   table's lock).
//!
//! Every change of what a table's answers see raises its generation: `respond`, `masks` and `publishedMasks` say the
//! generation they were made or read at, and `compileBlock` and `serveBlocks` the one they made, so that a caller
//! pairs an answer with the masks that decode it.
//!
//! An error's message starts with its kind in brackets: `[refused]` (a request the scheme refuses: nothing was
//! answered), `[busy]` (too many answers in flight: nothing was answered, call again later), `[invalid]` (a use the
//! table does not allow, a released handle) or `[failed]` (the code failed). Every call catches a panic and reports
//! it as `[failed]` instead of ending the process.

use ipir_sp_client::profile;
use ipir_sp_core::{Error as CoreError, Run, Table, BLOCK_MASKS_BYTES};
use napi::bindgen_prelude::*;
use napi::JsDeferred;
use napi_derive::napi;
use std::collections::BTreeMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

mod hold;

/// The add-on's interface version: the TypeScript layer refuses an add-on of another version. Raised with every change
/// of the exports or of what they do.
const ABI: u32 = 3;

/// The most cells one call copies from the JavaScript thread: 2^27, 256 MiB (two column blocks at 32,768 rows).
pub const COPY_LIMIT_CELLS: usize = 1 << 27;

/// A table in the registry, and the bytes reported to V8 for it when it was registered.
struct Entry {
    table: Arc<Table>,
    bytes: i64,
}

static TABLES: Mutex<BTreeMap<u32, Entry>> = Mutex::new(BTreeMap::new());
static NEXT_HANDLE: AtomicU32 = AtomicU32::new(1);

/// Builds given block by block (`beginBuild`), by handle, until `endBuild` or `discardBuild`.
static BUILDERS: Mutex<BTreeMap<u32, Builder>> = Mutex::new(BTreeMap::new());
static NEXT_BUILDER: AtomicU32 = AtomicU32::new(1);

fn tables() -> MutexGuard<'static, BTreeMap<u32, Entry>> {
    TABLES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn builders() -> MutexGuard<'static, BTreeMap<u32, Builder>> {
    BUILDERS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn kind_error(kind: &str, message: impl std::fmt::Display) -> Error {
    Error::from_reason(format!("[{kind}] {message}"))
}

fn core_error(error: CoreError) -> Error {
    kind_error(error.kind().name(), error.message())
}

fn invalid(message: impl std::fmt::Display) -> Error {
    kind_error("invalid", message)
}

/// Runs `body`, turning a panic into a `[failed]` error.
fn guarded<T>(what: &str, body: impl FnOnce() -> std::result::Result<T, CoreError>) -> Result<T> {
    match catch_unwind(AssertUnwindSafe(body)) {
        Ok(result) => result.map_err(core_error),
        Err(_) => Err(kind_error("failed", format!("the IPIR+SP {what} panicked"))),
    }
}

fn table(handle: u32) -> Result<Arc<Table>> {
    tables()
        .get(&handle)
        .map(|entry| entry.table.clone())
        .ok_or_else(|| {
            invalid(format!(
                "no IPIR+SP table has handle {handle}: it was released, or never built"
            ))
        })
}

fn ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1e3
}

/// What this add-on is.
#[napi(object)]
pub struct About {
    /// The interface version.
    pub abi: u32,
    /// The crate's version.
    pub version: String,
    /// The Cargo features it was built with (`fast-block-compile`).
    pub features: Vec<String>,
    /// The answer backends it has, in the order a server would try them.
    pub backends: Vec<String>,
}

#[napi]
pub fn about() -> About {
    let mut features = Vec::new();
    if cfg!(feature = "fast-block-compile") {
        features.push("fast-block-compile".to_string());
    }
    About {
        abi: ABI,
        version: env!("CARGO_PKG_VERSION").to_string(),
        features,
        backends: ipir_sp_core::backends()
            .into_iter()
            .map(String::from)
            .collect(),
    }
}

/// The profile `ipir-sp-1`'s constants.
#[napi(object)]
pub struct Profile {
    pub name: String,
    pub ring: u32,
    pub q_bits: u32,
    pub p_bits: u32,
    pub gadget_bits: u32,
    pub gadget_digits: u32,
    pub mask_bits: u32,
    pub query_bits: u32,
    pub response_bits: u32,
    pub max_rows: u32,
    pub max_cells: f64,
    pub header_bytes: u32,
    pub key_bytes: u32,
    /// The most requests one call holds.
    pub call_requests: u32,
}

/// The public setup of every table of a row count.
#[napi(object)]
pub struct Setup {
    pub profile: Profile,
    pub rows: u32,
    /// The setup identifier (32 bytes), which does not depend on the column count.
    pub setup_id: Buffer,
}

/// The profile and the setup identifier of the tables of `rows` rows.
#[napi]
pub fn setup(rows: u32) -> Result<Setup> {
    let id = guarded("setup", || ipir_sp_core::setup_id(rows as usize))?;
    Ok(Setup {
        profile: Profile {
            name: profile::NAME.to_string(),
            ring: profile::RING as u32,
            q_bits: profile::Q_BITS as u32,
            p_bits: profile::P_BITS as u32,
            gadget_bits: profile::GADGET_BITS as u32,
            gadget_digits: profile::GADGET_DIGITS as u32,
            mask_bits: profile::MASK_BITS as u32,
            query_bits: profile::QUERY_BITS as u32,
            response_bits: profile::RESPONSE_BITS as u32,
            max_rows: profile::MAX_ROWS as u32,
            max_cells: profile::MAX_CELLS as f64,
            header_bytes: profile::HEADER_BYTES as u32,
            key_bytes: profile::KEY_BYTES as u32,
            call_requests: ipir_sp_core::CALL_REQUESTS as u32,
        },
        rows,
        setup_id: id.to_vec().into(),
    })
}

#[napi(object)]
pub struct Sizes {
    pub request_bytes: u32,
    pub response_bytes: u32,
    pub masks_bytes: u32,
    pub block_masks_bytes: u32,
}

/// The byte lengths of a request, an answer and the masks file of a `rows × cols` table, and of one block's masks.
#[napi]
pub fn sizes(rows: u32, cols: u32) -> Result<Sizes> {
    let s = guarded("sizes", || {
        ipir_sp_core::sizes(rows as usize, cols as usize)
    })?;
    Ok(Sizes {
        request_bytes: s.request_bytes as u32,
        response_bytes: s.response_bytes as u32,
        masks_bytes: s.masks_bytes as u32,
        block_masks_bytes: s.block_masks_bytes as u32,
    })
}

#[napi(object)]
pub struct BuildOptions {
    /// The answer backend (`about().backends`); the CPU's by default.
    pub backend: Option<String>,
}

#[napi(object)]
pub struct Built {
    pub handle: u32,
    /// Each served block's masks, in order (`blockMasksBytes` each, no header).
    pub block_masks: Vec<Buffer>,
    /// The table's generation: 1.
    pub generation: f64,
    /// The build, wall time from the pool's start on it.
    pub build_ms: f64,
}

/// Checks that `cells` (column-major blocks end to end) are whole blocks of `rows × RING` cells, at most
/// [`COPY_LIMIT_CELLS`] of them, and copies them, one vector a block. Runs on the calling thread, so that the caller's
/// array is read during the call only.
fn copy_blocks(cells: &[u16], rows: u32) -> Result<Vec<Vec<u16>>> {
    let block_len = rows as usize * profile::RING;
    if block_len == 0 || cells.is_empty() || !cells.len().is_multiple_of(block_len) {
        return Err(invalid(format!(
            "a table of {rows} rows is built from whole column blocks of {block_len} cells, got {} cells",
            cells.len()
        )));
    }
    if cells.len() > COPY_LIMIT_CELLS {
        return Err(invalid(format!(
            "one call copies at most {COPY_LIMIT_CELLS} cells (256 MiB), got {}: give a table's cells block by block \
             (beginBuild, addBuildCells, endBuild)",
            cells.len()
        )));
    }
    Ok(cells.chunks_exact(block_len).map(<[u16]>::to_vec).collect())
}

/// Hands a built table to the JavaScript thread, which registers it, or rejects.
fn settle_build(
    deferred: JsDeferred<Built, Box<dyn FnOnce(Env) -> Result<Built> + Send>>,
    result: Result<(Table, Vec<Vec<u8>>)>,
    started: std::time::Instant,
) {
    match result {
        Ok((table, masks)) => {
            let build_ms = ms(started.elapsed());
            deferred.resolve(Box::new(move |env| {
                let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
                let generation = table.generation() as f64;
                register(&env, handle, table);
                Ok(Built {
                    handle,
                    block_masks: masks.into_iter().map(Buffer::from).collect(),
                    generation,
                    build_ms,
                })
            }))
        }
        Err(error) => deferred.reject(error),
    }
}

/// What a build is checked against before any cell is copied: the shape and the backend.
fn build_shape(
    rows: u32,
    capacity: u32,
    options: Option<BuildOptions>,
) -> Result<Arc<dyn ipir_sp_core::AnswerBackend>> {
    let cols = (capacity as usize).saturating_mul(profile::RING);
    if capacity == 0 {
        return Err(invalid(
            "a table is allocated for at least one column block",
        ));
    }
    guarded("build", || ipir_sp_core::sizes(rows as usize, cols))?;
    let name = options
        .and_then(|o| o.backend)
        .unwrap_or_else(|| ipir_sp_core::CPU.to_string());
    ipir_sp_core::backend(&name).ok_or_else(|| {
        invalid(format!(
            "this add-on has no answer backend {name:?}; it has {:?}",
            ipir_sp_core::backends()
        ))
    })
}

/// Queues the build of a table from its blocks (copied already) on rayon's pool, and returns its promise.
fn queue_build<'env>(
    env: &'env Env,
    rows: u32,
    capacity: u32,
    blocks: Vec<Vec<u16>>,
    backend: Arc<dyn ipir_sp_core::AnswerBackend>,
) -> Result<Object<'env>> {
    if blocks.len() > capacity as usize {
        return Err(invalid(format!(
            "a table allocated for {capacity} column blocks is built with 1 to {capacity} blocks of cells, got {}",
            blocks.len()
        )));
    }
    let (deferred, promise) = env.create_deferred()?;
    rayon::spawn(move || {
        let started = std::time::Instant::now();
        let result = guarded("build", || {
            Table::build(rows as usize, capacity as usize, blocks, backend)
        });
        settle_build(deferred, result, started);
    });
    Ok(promise)
}

/// Allocates a table of `rows` rows for `capacity` column blocks, from `cells`: the served blocks' cells,
/// column-major, blocks end to end (at least one block, at most [`COPY_LIMIT_CELLS`] cells). Resolves to its handle and
/// each served block's masks. The cells are copied before the call returns; the build runs on rayon's pool. A table
/// of more cells is built block by block: `beginBuild`.
#[napi(ts_return_type = "Promise<Built>")]
pub fn build<'env>(
    env: &'env Env,
    rows: u32,
    capacity: u32,
    cells: Uint16Array,
    options: Option<BuildOptions>,
) -> Result<Object<'env>> {
    // The shape first, so that a refused one copies no cells.
    let backend = build_shape(rows, capacity, options)?;
    let blocks = copy_blocks(&cells, rows)?;
    drop(cells);
    queue_build(env, rows, capacity, blocks, backend)
}

/// A build given block by block: its shape and backend, and the blocks copied so far.
struct Builder {
    rows: u32,
    capacity: u32,
    backend: Arc<dyn ipir_sp_core::AnswerBackend>,
    blocks: Vec<Vec<u16>>,
}

/// Starts a build of a table of `rows` rows for `capacity` column blocks whose cells are given block by block
/// (`addBuildCells`), for a table whose cells one call would not copy. Returns the build's handle, which `endBuild`
/// or `discardBuild` ends.
#[napi]
pub fn begin_build(rows: u32, capacity: u32, options: Option<BuildOptions>) -> Result<u32> {
    let backend = build_shape(rows, capacity, options)?;
    let handle = NEXT_BUILDER.fetch_add(1, Ordering::Relaxed);
    builders().insert(
        handle,
        Builder {
            rows,
            capacity,
            backend,
            blocks: Vec::new(),
        },
    );
    Ok(handle)
}

/// Copies one or more whole column blocks of the build's cells (column-major, blocks end to end, at most
/// [`COPY_LIMIT_CELLS`] cells), after the blocks given before. Returns the count of blocks given so far.
#[napi]
pub fn add_build_cells(builder: u32, cells: Uint16Array) -> Result<u32> {
    let mut builders = builders();
    let build = builders.get_mut(&builder).ok_or_else(|| {
        invalid(format!(
            "no build has handle {builder}: it ended, was discarded, or never began"
        ))
    })?;
    let blocks = copy_blocks(&cells, build.rows)?;
    drop(cells);
    if build.blocks.len() + blocks.len() > build.capacity as usize {
        return Err(invalid(format!(
            "a table allocated for {} column blocks is built with 1 to {} blocks of cells, got {}",
            build.capacity,
            build.capacity,
            build.blocks.len() + blocks.len()
        )));
    }
    build.blocks.extend(blocks);
    Ok(build.blocks.len() as u32)
}

/// Ends a build given block by block: builds the table from the blocks given, on rayon's pool, and resolves as
/// `build` does.
#[napi(ts_return_type = "Promise<Built>")]
pub fn end_build<'env>(env: &'env Env, builder: u32) -> Result<Object<'env>> {
    let build = builders().remove(&builder).ok_or_else(|| {
        invalid(format!(
            "no build has handle {builder}: it ended, was discarded, or never began"
        ))
    })?;
    if build.blocks.is_empty() {
        return Err(invalid(
            "a table is built from at least one column block of cells, got none",
        ));
    }
    queue_build(env, build.rows, build.capacity, build.blocks, build.backend)
}

/// Drops a build given block by block, and the blocks copied for it. False if there was none of that handle.
#[napi]
pub fn discard_build(builder: u32) -> bool {
    builders().remove(&builder).is_some()
}

/// For comparisons with another server only: a table on upstream's `NativePublicSetup::new` with this seed and
/// snapshot (32 bytes each), as earlier servers of this scheme made their setups; all of its `cols` served, never
/// grown. The cells are copied before the call returns.
#[napi(ts_return_type = "Promise<Built>")]
pub fn build_on_upstream_setup<'env>(
    env: &'env Env,
    rows: u32,
    cols: u32,
    cells: Uint16Array,
    seed: Uint8Array,
    snapshot: Uint8Array,
) -> Result<Object<'env>> {
    let bytes32 = |value: &[u8], what: &str| -> Result<[u8; 32]> {
        value
            .try_into()
            .map_err(|_| invalid(format!("{what} must be 32 bytes, got {}", value.len())))
    };
    let (seed, snapshot) = (
        bytes32(&seed, "the seed")?,
        bytes32(&snapshot, "the snapshot")?,
    );
    let blocks = copy_blocks(&cells, rows)?;
    drop(cells);
    let (deferred, promise) = env.create_deferred()?;
    rayon::spawn(move || {
        let started = std::time::Instant::now();
        let result = guarded("build", || {
            Table::build_on_upstream_setup(
                rows as usize,
                cols as usize,
                seed,
                snapshot,
                blocks,
                Arc::new(ipir_sp_core::CpuBackend),
            )
        });
        settle_build(deferred, result, started);
    });
    Ok(promise)
}

/// Writes `cells` along row `row` from column `col`, in place; answers see them once each block written is compiled
/// again. Returns the blocks written. Runs on the calling thread: the first write to a served block after its compile
/// copies the block's cells (`rows × 2,048 × 2` bytes).
#[napi]
pub fn write(handle: u32, row: u32, col: u32, cells: Uint16Array) -> Result<Vec<u32>> {
    let table = table(handle)?;
    let blocks = guarded("write", || table.write(row as usize, col as usize, &cells))?;
    Ok(blocks.into_iter().map(|b| b as u32).collect())
}

#[napi(object)]
pub struct Compiled {
    pub block: u32,
    /// The block's masks now served (`blockMasksBytes`, no header).
    pub masks: Buffer,
    /// The count of served blocks after the compile.
    pub blocks: u32,
    /// The table's generation after the compile.
    pub generation: f64,
    /// True when later cells of the block were served while it compiled: it was dropped, and `masks` are the block's
    /// served now.
    pub dropped: bool,
    pub hints_ms: f64,
    pub packing_ms: f64,
    pub compile_ms: f64,
    /// What the caller should know: the backend panicked when told of the block, and the CPU answers from now on.
    pub warnings: Vec<String>,
}

type Resolver<T> = Box<dyn FnOnce(Env) -> Result<T> + Send>;

/// Compiles block `block` from its cells as written when this is called: again, or for the first time when it is the
/// first block past the served ones, which serves it. Cells written after the call do not reach it. Runs on rayon's
/// pool; the block is put in place in the step that settles the promise, on the JavaScript thread, and answers go on
/// with the block's old state until then. The compiled state it replaces is dropped (freed once no answer uses it).
#[napi(ts_return_type = "Promise<Compiled>")]
pub fn compile_block<'env>(env: &'env Env, handle: u32, block: u32) -> Result<Object<'env>> {
    let table = table(handle)?;
    let job = guarded("compile", || table.begin_compile(block as usize))?;
    let (deferred, promise) = env.create_deferred::<Compiled, Resolver<Compiled>>()?;
    let lane = table.clone();
    lane.queue_block_work(move || {
        match guarded("compile", || {
            hold::point(hold::Work::BlockJobs);
            table.compile_aside(job)
        }) {
            Ok(aside) => {
                hold::done(hold::Work::BlockJobs);
                deferred.resolve(Box::new(move |_env| {
                    let compiled = guarded("compile", || table.put_compiled(aside))?;
                    drop(compiled.previous);
                    Ok(Compiled {
                        block: compiled.index as u32,
                        masks: compiled.masks.into(),
                        blocks: compiled.served as u32,
                        generation: compiled.generation as f64,
                        dropped: compiled.dropped,
                        hints_ms: ms(compiled.timing.hints),
                        packing_ms: ms(compiled.timing.packing),
                        compile_ms: ms(compiled.timing.total),
                        warnings: compiled.warnings,
                    })
                }))
            }
            Err(error) => {
                hold::done(hold::Work::BlockJobs);
                deferred.reject(error)
            }
        }
    });
    Ok(promise)
}

#[napi(object)]
pub struct Answers {
    /// The answers laid end to end, in the requests' order.
    pub answers: Buffer,
    pub count: u32,
    /// The table's generation they were made at: the masks of that generation decode them.
    pub generation: f64,
    /// The backend that answered.
    pub backend: String,
    pub warnings: Vec<String>,
}

/// The answers in flight in this process: called and not yet ended on the pool.
static ANSWERS_IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);

/// The most answers in flight in this process when `configureAnswers` set none.
pub const DEFAULT_ANSWERS_IN_FLIGHT: usize = 64;

static MAX_ANSWERS_IN_FLIGHT: AtomicUsize = AtomicUsize::new(DEFAULT_ANSWERS_IN_FLIGHT);

/// One answer in flight, counted until it is dropped.
struct InFlight;

impl InFlight {
    /// Counts one more answer in flight, or refuses (`[busy]`) when the bound is reached.
    fn take() -> Result<Self> {
        let max = MAX_ANSWERS_IN_FLIGHT.load(Ordering::SeqCst);
        ANSWERS_IN_FLIGHT
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                (n < max).then_some(n + 1)
            })
            .map(|_| Self)
            .map_err(|n| {
                kind_error(
                    "busy",
                    format!(
                        "{n} answers are in flight, the most this process takes: call again shortly (nothing was \
                         answered)"
                    ),
                )
            })
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        ANSWERS_IN_FLIGHT.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Answers a call: 1 to 32 requests (the profile's `callRequests`) laid end to end, each `requestBytes` of the table's
/// rows. The answer works on the blocks the table serves now, when it is called, whatever is served before it runs.
///
/// On the calling thread, before anything is copied or queued: a call that is not whole requests, or holds more than
/// 32, is refused (`[refused]`); above the bound of answers in flight in the process (`configureAnswers`), the call is
/// refused (`[busy]`), nothing answered, to be made again later. Then the call is copied and answered on rayon's pool,
/// which settles the promise: no libuv thread waits on an answer. Every request is checked first; one the scheme
/// refuses refuses the call (`[refused]`).
#[napi(ts_return_type = "Promise<Answers>")]
pub fn respond<'env>(env: &'env Env, handle: u32, call: Uint8Array) -> Result<Object<'env>> {
    let table = table(handle)?;
    guarded("answer", || table.call_requests(call.len()))?;
    let ticket = InFlight::take()?;
    let call = call.to_vec();
    let snapshot = table.snapshot();
    let (deferred, promise) = env.create_deferred::<Answers, Resolver<Answers>>()?;
    rayon::spawn(move || {
        let result = guarded("answer", || {
            hold::point(hold::Work::Answers);
            table.respond_at(&snapshot, &call)
        });
        // Counted out before the promise settles, so that a call made when it settles finds the room.
        drop(ticket);
        drop((table, snapshot, call));
        match result {
            Ok(output) => deferred.resolve(Box::new(move |_env| {
                Ok(Answers {
                    answers: output.bytes.into(),
                    count: output.count as u32,
                    generation: output.generation as f64,
                    backend: output.backend,
                    warnings: output.warnings,
                })
            })),
            Err(error) => deferred.reject(error),
        }
    });
    Ok(promise)
}

#[napi(object)]
pub struct AnswerOptions {
    /// The most answers in flight in the process (called, not yet ended): a whole number of 1 or more; 64 by default.
    pub max_in_flight: Option<f64>,
}

/// Sets the bound of answers in flight in the process; a call above it is refused at once (`[busy]`). It applies to
/// calls made after it; answers in flight are not touched.
#[napi]
pub fn configure_answers(options: AnswerOptions) -> Result<()> {
    if let Some(max) = options.max_in_flight {
        if !(max.is_finite() && max.fract() == 0.0 && max >= 1.0 && max <= u32::MAX as f64) {
            return Err(invalid(format!(
                "the most answers in flight is a whole number from 1 to 2^32 - 1, got {max}"
            )));
        }
        MAX_ANSWERS_IN_FLIGHT.store(max as usize, Ordering::SeqCst);
    }
    Ok(())
}

/// A run of cells along one row from column `col` of the table, inside the block prepared.
#[napi(object)]
pub struct BlockRun {
    pub row: u32,
    pub col: u32,
    pub cells: Uint16Array,
}

/// A block's new cells: all of them (`rows × 2,048`, column-major), or runs written over its cells as they are, or
/// both (the runs over the cells given).
#[napi(object)]
pub struct BlockEdits {
    pub cells: Option<Uint16Array>,
    pub runs: Option<Vec<BlockRun>>,
}

#[napi(object)]
pub struct Prepared {
    /// The number `serveBlocks` and `discardPrepared` take, unique in the process.
    pub prepared: u32,
    /// The number of the table it was prepared for (`info(handle).number`).
    pub table: f64,
    pub block: u32,
    /// The block's masks once served (`blockMasksBytes`, no header).
    pub masks: Buffer,
    pub hints_ms: f64,
    pub packing_ms: f64,
    pub compile_ms: f64,
}

/// Compiles block `block` aside, without serving it, from its new cells or the runs written into it (`edits`), over
/// its cells as written when this is called. The cells and the runs are copied before the call returns, and a write
/// after it does not reach the block; it is compiled on rayon's pool. Answers do not see the block, and the table's
/// cells do not change, until `serveBlocks`.
#[napi(ts_return_type = "Promise<Prepared>")]
pub fn prepare_block<'env>(
    env: &'env Env,
    handle: u32,
    block: u32,
    edits: Option<BlockEdits>,
) -> Result<Object<'env>> {
    let table = table(handle)?;
    let (cells, runs) = edits.map_or((None, Vec::new()), |e| {
        (e.cells, e.runs.unwrap_or_default())
    });
    let job = guarded("compile", || {
        let runs: Vec<Run<'_>> = runs
            .iter()
            .map(|run| Run {
                row: run.row as usize,
                col: run.col as usize,
                cells: &run.cells,
            })
            .collect();
        table.begin_prepare(block as usize, cells.as_deref(), &runs)
    })?;
    drop((cells, runs));
    let (deferred, promise) = env.create_deferred::<Prepared, Resolver<Prepared>>()?;
    let lane = table.clone();
    lane.queue_block_work(move || {
        let result = guarded("compile", || {
            hold::point(hold::Work::BlockJobs);
            table.finish_prepare(job)
        });
        hold::done(hold::Work::BlockJobs);
        match result.and_then(|p| {
            u32::try_from(p.id)
                .map(|id| (id, p))
                .map_err(|_| kind_error("failed", "prepared block numbers ran out"))
        }) {
            Ok((id, p)) => deferred.resolve(Box::new(move |_env| {
                Ok(Prepared {
                    prepared: id,
                    table: p.table as f64,
                    block: p.index as u32,
                    masks: p.masks.into(),
                    hints_ms: ms(p.timing.hints),
                    packing_ms: ms(p.timing.packing),
                    compile_ms: ms(p.timing.total),
                })
            })),
            Err(error) => deferred.reject(error),
        }
    });
    Ok(promise)
}

#[napi(object)]
pub struct ServedBlocks {
    /// The count of served blocks after it.
    pub blocks: u32,
    /// The table's generation after it.
    pub generation: f64,
    /// The blocks served, in increasing order.
    pub served: Vec<u32>,
    /// The other prepared blocks of the blocks served, which could no longer be served: dropped.
    pub dropped: Vec<u32>,
    /// What the caller should know: the backend panicked when told of the set, and the CPU answers from now on.
    pub warnings: Vec<String>,
}

/// Serves the prepared blocks `prepared` of the table together, at once: an answer called before sees none of them,
/// one called after sees all. All are checked first; a refusal serves none and keeps them prepared (a number of
/// another table's prepared block is refused: numbers are unique in the process). The blocks they replace are dropped
/// (freed once no answer uses them), and so are the table's other prepared blocks of the blocks served.
#[napi]
pub fn serve_blocks(handle: u32, prepared: Vec<u32>) -> Result<ServedBlocks> {
    let table = table(handle)?;
    let ids: Vec<u64> = prepared.into_iter().map(u64::from).collect();
    let served = guarded("serve", || table.serve(&ids))?;
    Ok(ServedBlocks {
        blocks: served.served as u32,
        generation: served.generation as f64,
        served: served.indexes.into_iter().map(|i| i as u32).collect(),
        dropped: served.dropped.into_iter().map(|id| id as u32).collect(),
        warnings: served.warnings,
    })
}

/// Drops a prepared block. False if the table has none of that number (another table's is left alone).
#[napi]
pub fn discard_prepared(handle: u32, prepared: u32) -> Result<bool> {
    Ok(table(handle)?.discard(u64::from(prepared)))
}

/// Masks with the generation they belong to.
#[napi(object)]
pub struct Masks {
    pub bytes: Buffer,
    /// The table's generation they were read at: they decode the answers of that generation.
    pub generation: f64,
}

/// A served block's masks (`blockMasksBytes`, no header), with their generation, read in one step.
#[napi]
pub fn masks(handle: u32, block: u32) -> Result<Masks> {
    let table = table(handle)?;
    let snapshot = table.snapshot();
    let masks = guarded("masks", || snapshot.block_masks(block as usize))?;
    debug_assert_eq!(masks.len(), BLOCK_MASKS_BYTES);
    Ok(Masks {
        bytes: masks.into(),
        generation: snapshot.generation() as f64,
    })
}

/// The table's published masks file for its served blocks, as a wallet's client loads it, with its generation, read
/// in one step.
#[napi]
pub fn published_masks(handle: u32) -> Result<Masks> {
    let table = table(handle)?;
    let snapshot = table.snapshot();
    let bytes = guarded("masks", || Ok(snapshot.published_masks()))?;
    Ok(Masks {
        bytes: bytes.into(),
        generation: snapshot.generation() as f64,
    })
}

/// Adds a table to the registry under `handle`, and tells V8 of the memory behind it (its cells for the whole
/// capacity and its served blocks' compiled state), so that a forgotten table's small JavaScript object is collected
/// as soon as that memory warrants.
fn register(env: &Env, handle: u32, table: Table) {
    let info = table.info();
    let bytes = i64::try_from(info.cells_bytes + info.packing_bytes).unwrap_or(i64::MAX);
    // A failed report changes nothing but when V8 collects.
    let _ = env.adjust_external_memory(bytes);
    tables().insert(
        handle,
        Entry {
            table: Arc::new(table),
            bytes,
        },
    );
}

/// Removes a table from the registry, and its memory from what V8 is told of; it is freed once no answer or block
/// work is in flight. False if there was none.
#[napi]
pub fn release(env: Env, handle: u32) -> bool {
    match tables().remove(&handle) {
        Some(entry) => {
            let _ = env.adjust_external_memory(-entry.bytes);
            true
        }
        None => false,
    }
}

#[napi(object)]
pub struct TableInfo {
    /// The table's number in the process (answer backends name tables by it).
    pub number: f64,
    pub rows: u32,
    /// Column blocks allocated.
    pub capacity: u32,
    /// Column blocks served: the first ones.
    pub blocks: u32,
    /// The table's generation: raised by every change of what answers see.
    pub generation: f64,
    pub setup_id: Buffer,
    pub backend: String,
    pub growable: bool,
    pub cells_bytes: f64,
    pub packing_bytes: f64,
    /// Blocks written since they were last compiled.
    pub pending: Vec<u32>,
    /// The numbers of the blocks prepared and not served yet.
    pub prepared: Vec<u32>,
}

/// The table under `handle`, or null when there is none.
#[napi]
pub fn info(handle: u32) -> Option<TableInfo> {
    let table = tables().get(&handle).map(|entry| entry.table.clone())?;
    let info = table.info();
    Some(TableInfo {
        number: info.number as f64,
        rows: info.rows as u32,
        capacity: info.capacity as u32,
        blocks: info.served as u32,
        generation: info.generation as f64,
        setup_id: info.setup_id.to_vec().into(),
        backend: info.backend,
        growable: info.growable,
        cells_bytes: info.cells_bytes as f64,
        packing_bytes: info.packing_bytes as f64,
        pending: info.pending.into_iter().map(|b| b as u32).collect(),
        prepared: info.prepared.into_iter().map(|(id, _)| id as u32).collect(),
    })
}

/// Tables in the registry.
#[napi]
pub fn table_count() -> u32 {
    tables().len() as u32
}

/// How a kind of pool work behaves at its hold point, for tests only: `run` (the default), `hold` (wait there until
/// set to `run` again) or `panic`.
#[doc(hidden)]
#[napi(object)]
pub struct TestHold {
    /// `respond`'s work.
    pub answers: Option<String>,
    /// `compileBlock`'s and `prepareBlock`'s work.
    pub block_jobs: Option<String>,
}

/// For tests only: makes pool work wait at its hold point (after what it took at its call, before it compiles or
/// answers), panic there, or run.
#[doc(hidden)]
#[napi]
pub fn test_hold(options: TestHold) -> Result<()> {
    for (work, mode) in [
        (hold::Work::Answers, options.answers),
        (hold::Work::BlockJobs, options.block_jobs),
    ] {
        if let Some(mode) = mode {
            let mode = hold::Mode::from_name(&mode)
                .ok_or_else(|| invalid(format!("a hold is run, hold or panic, not {mode:?}")))?;
            hold::set(work, mode);
        }
    }
    Ok(())
}

/// Counts of pool work, for tests only.
#[doc(hidden)]
#[napi(object)]
pub struct TestHolds {
    /// Answers in flight in the process.
    pub answers_in_flight: u32,
    /// `respond`'s work waiting at its hold point.
    pub answers_waiting: u32,
    /// `compileBlock`'s and `prepareBlock`'s work waiting at its hold point.
    pub block_jobs_waiting: u32,
    /// `compileBlock`'s and `prepareBlock`'s work ended on the pool (their promise is settled after).
    pub block_jobs_done: f64,
}

/// For tests only: the pool work waiting at its hold point, and the block work ended.
#[doc(hidden)]
#[napi]
pub fn test_holds() -> TestHolds {
    let (answers_waiting, _) = hold::counts(hold::Work::Answers);
    let (block_jobs_waiting, block_jobs_done) = hold::counts(hold::Work::BlockJobs);
    TestHolds {
        answers_in_flight: ANSWERS_IN_FLIGHT.load(Ordering::SeqCst) as u32,
        answers_waiting: answers_waiting as u32,
        block_jobs_waiting: block_jobs_waiting as u32,
        block_jobs_done: block_jobs_done as f64,
    }
}

/// What V8 is told of the tables' memory, for tests only.
#[doc(hidden)]
#[napi(object)]
pub struct TestExternalMemory {
    /// V8's count of the external memory it was told of in this process, as `napi_adjust_external_memory` returns it
    /// when told of no change. Node's own buffers move it too.
    pub told: f64,
    /// The bytes the add-on told V8 of for the tables it holds now.
    pub reported: f64,
}

/// For tests only: what V8 is told of the tables' memory. A table's registration raises both counts by the table's
/// bytes, its release lowers them by as many.
#[doc(hidden)]
#[napi]
pub fn test_external_memory(env: Env) -> Result<TestExternalMemory> {
    let reported: i64 = tables().values().map(|entry| entry.bytes).sum();
    Ok(TestExternalMemory {
        told: env.adjust_external_memory(0)? as f64,
        reported: reported as f64,
    })
}
