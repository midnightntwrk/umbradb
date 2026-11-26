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
//! - `build`, `endBuild` and `compileBlock` run on rayon's pool (one per process, sized to the cores) and settle their
//!   promise from there, so no libuv thread waits on them;
//! - `respond` takes the table's served blocks when it is called, then answers on a libuv thread, which waits while
//!   rayon's pool works, so no worker of the pool waits for anything but the work;
//! - `prepareBlock` compiles a block aside on rayon's pool; `serveBlocks` serves prepared blocks together, at once,
//!   on the calling thread (it only swaps them in under the table's lock).
//!
//! An error's message starts with its kind in brackets: `[refused]` (a request the scheme refuses: nothing was
//! answered), `[invalid]` (a use the table does not allow, a released handle) or `[failed]` (the code failed). Every
//! call catches a panic and reports it as `[failed]` instead of ending the process.

use ipir_sp_client::profile;
use ipir_sp_core::{Error as CoreError, Run, Snapshot, Table, BLOCK_MASKS_BYTES};
use napi::bindgen_prelude::*;
use napi::JsDeferred;
use napi_derive::napi;
use std::collections::BTreeMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

/// The add-on's interface version: the TypeScript layer refuses an add-on of another version. Raised with every change
/// of the exports or of what they do.
const ABI: u32 = 3;

/// The most cells one call copies from the JavaScript thread: 2^27, 256 MiB (two column blocks at 32,768 rows).
pub const COPY_LIMIT_CELLS: usize = 1 << 27;

static TABLES: Mutex<BTreeMap<u32, Arc<Table>>> = Mutex::new(BTreeMap::new());
static NEXT_HANDLE: AtomicU32 = AtomicU32::new(1);

/// Builds given block by block (`beginBuild`), by handle, until `endBuild` or `discardBuild`.
static BUILDERS: Mutex<BTreeMap<u32, Builder>> = Mutex::new(BTreeMap::new());
static NEXT_BUILDER: AtomicU32 = AtomicU32::new(1);

fn tables() -> MutexGuard<'static, BTreeMap<u32, Arc<Table>>> {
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
    tables().get(&handle).cloned().ok_or_else(|| {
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
            deferred.resolve(Box::new(move |_env| {
                let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
                tables().insert(handle, Arc::new(table));
                Ok(Built {
                    handle,
                    block_masks: masks.into_iter().map(Buffer::from).collect(),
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
    pub hints_ms: f64,
    pub packing_ms: f64,
    pub compile_ms: f64,
}

/// Compiles block `block` from its cells as written: again, or for the first time when it is the first block past
/// the served ones, which serves it. Runs on rayon's pool; answers go on with the block's old state until it is in
/// place. The compiled state it replaces is dropped (freed once no answer uses it).
#[napi(ts_return_type = "Promise<Compiled>")]
pub fn compile_block<'env>(env: &'env Env, handle: u32, block: u32) -> Result<Object<'env>> {
    let table = table(handle)?;
    let (deferred, promise) = env.create_deferred()?;
    rayon::spawn(
        move || match guarded("compile", || table.compile_block(block as usize)) {
            Ok(compiled) => {
                drop(compiled.previous);
                let (index, masks, blocks, timing) = (
                    compiled.index,
                    compiled.masks,
                    compiled.served,
                    compiled.timing,
                );
                deferred.resolve(Box::new(move |_env| {
                    Ok(Compiled {
                        block: index as u32,
                        masks: masks.into(),
                        blocks: blocks as u32,
                        hints_ms: ms(timing.hints),
                        packing_ms: ms(timing.packing),
                        compile_ms: ms(timing.total),
                    })
                })
                    as Box<dyn FnOnce(Env) -> Result<Compiled> + Send>)
            }
            Err(error) => deferred.reject(error),
        },
    );
    Ok(promise)
}

#[napi(object)]
pub struct Answers {
    /// The answers laid end to end, in the requests' order.
    pub answers: Buffer,
    pub count: u32,
    /// The backend that answered.
    pub backend: String,
    pub warnings: Vec<String>,
}

pub struct RespondTask {
    table: Arc<Table>,
    snapshot: Snapshot,
    call: Vec<u8>,
}

impl Task for RespondTask {
    type Output = ipir_sp_core::Answers;
    type JsValue = Answers;

    fn compute(&mut self) -> Result<Self::Output> {
        guarded("answer", || {
            self.table.respond_at(&self.snapshot, &self.call)
        })
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Answers> {
        Ok(Answers {
            answers: output.bytes.into(),
            count: output.count as u32,
            backend: output.backend,
            warnings: output.warnings,
        })
    }
}

/// Answers a call: requests laid end to end, each `requestBytes` of the table's rows. The answer works on the blocks
/// the table serves now, when it is called, whatever is served before it runs. Every request is checked first; one
/// the scheme refuses refuses the call (`[refused]`). Copies the call on the calling thread and answers on a libuv
/// thread with rayon's pool.
#[napi(ts_return_type = "Promise<Answers>")]
pub fn respond(handle: u32, call: Uint8Array) -> Result<AsyncTask<RespondTask>> {
    let table = table(handle)?;
    let snapshot = table.snapshot();
    Ok(AsyncTask::new(RespondTask {
        table,
        snapshot,
        call: call.to_vec(),
    }))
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
    /// The number `serveBlocks` and `discardPrepared` take.
    pub prepared: u32,
    pub block: u32,
    /// The block's masks once served (`blockMasksBytes`, no header).
    pub masks: Buffer,
    pub hints_ms: f64,
    pub packing_ms: f64,
    pub compile_ms: f64,
}

/// Compiles block `block` aside, without serving it, from its new cells or the runs written into it (`edits`). The
/// cells and the runs are copied before the call returns; the block is compiled on rayon's pool. Answers do not see
/// the block, and the table's cells do not change, until `serveBlocks`.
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
    let cells: Option<Vec<u16>> = cells.map(|cells| cells.to_vec());
    let runs: Vec<(usize, usize, Vec<u16>)> = runs
        .into_iter()
        .map(|run| (run.row as usize, run.col as usize, run.cells.to_vec()))
        .collect();
    let (deferred, promise) = env.create_deferred()?;
    rayon::spawn(move || {
        let result = guarded("compile", || {
            let runs: Vec<Run<'_>> = runs
                .iter()
                .map(|(row, col, cells)| Run {
                    row: *row,
                    col: *col,
                    cells,
                })
                .collect();
            table.prepare_block(block as usize, cells.as_deref(), &runs)
        });
        match result.and_then(|p| {
            u32::try_from(p.id)
                .map(|id| (id, p))
                .map_err(|_| kind_error("failed", "prepared block numbers ran out"))
        }) {
            Ok((id, p)) => deferred.resolve(Box::new(move |_env| {
                Ok(Prepared {
                    prepared: id,
                    block: p.index as u32,
                    masks: p.masks.into(),
                    hints_ms: ms(p.timing.hints),
                    packing_ms: ms(p.timing.packing),
                    compile_ms: ms(p.timing.total),
                })
            })
                as Box<dyn FnOnce(Env) -> Result<Prepared> + Send>),
            Err(error) => deferred.reject(error),
        }
    });
    Ok(promise)
}

#[napi(object)]
pub struct ServedBlocks {
    /// The count of served blocks after it.
    pub blocks: u32,
    /// The blocks served, in increasing order.
    pub served: Vec<u32>,
}

/// Serves the prepared blocks `prepared` of the table together, at once: an answer called before sees none of them,
/// one called after sees all. All are checked first; a refusal serves none and keeps them prepared. The blocks they
/// replace are dropped (freed once no answer uses them).
#[napi]
pub fn serve_blocks(handle: u32, prepared: Vec<u32>) -> Result<ServedBlocks> {
    let table = table(handle)?;
    let ids: Vec<u64> = prepared.into_iter().map(u64::from).collect();
    let served = guarded("serve", || table.serve(&ids))?;
    Ok(ServedBlocks {
        blocks: served.served as u32,
        served: served.indexes.into_iter().map(|i| i as u32).collect(),
    })
}

/// Drops a prepared block. False if the table has none of that number.
#[napi]
pub fn discard_prepared(handle: u32, prepared: u32) -> Result<bool> {
    Ok(table(handle)?.discard(u64::from(prepared)))
}

/// A served block's masks (`blockMasksBytes`, no header).
#[napi]
pub fn masks(handle: u32, block: u32) -> Result<Buffer> {
    let table = table(handle)?;
    let masks = guarded("masks", || table.block_masks(block as usize))?;
    debug_assert_eq!(masks.len(), BLOCK_MASKS_BYTES);
    Ok(masks.into())
}

/// The table's published masks file for its served blocks, as a wallet's client loads it.
#[napi]
pub fn published_masks(handle: u32) -> Result<Buffer> {
    let table = table(handle)?;
    Ok(guarded("masks", || Ok(table.published_masks()))?.into())
}

/// Removes a table from the registry; it is freed once no answer is in flight. False if there was none.
#[napi]
pub fn release(handle: u32) -> bool {
    tables().remove(&handle).is_some()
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
    let table = tables().get(&handle).cloned()?;
    let info = table.info();
    Some(TableInfo {
        number: info.number as f64,
        rows: info.rows as u32,
        capacity: info.capacity as u32,
        blocks: info.served as u32,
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
