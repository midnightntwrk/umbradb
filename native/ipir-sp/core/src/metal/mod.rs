//! The answer on an Apple GPU through Metal, called directly: the backend `metal`, the shared device bookkeeping
//! ([`DeviceBackend`]) over this device ([`Metal`]). Built on macOS with the Cargo feature `metal`.
//!
//! The kernels are the NVIDIA benchmark's Metal fetch (`shaders/fetch.metal`), compiled from source by the device
//! when the probe opens it, one library for each set of widths a call can have ([`call::variants`]). A table placed
//! here is allocated on the device once, for its capacity, zero-filled: its cells per column block, row-major inside
//! the block (cell (r, c) of block k at `(k × rows + r) × 2,048 + c`), and every block's compiled matrix, column-major
//! (entry (i, j) of block k at `(k × 4,096 + j) × 2,048 + i`), one buffer each; a call on the first `served` blocks
//! reads them as a table of `served × 2,048` columns. The blocks a copy brings are staged in shared buffers and put in
//! place by the layout kernels, in one command buffer waited for. A call of up to 32 requests is one command buffer:
//! its requests' words laid out by the host ([`call::lay_query`], [`call::lay_keys`]) in shared buffers, the first pass
//! of every request in one dispatch, the packing product of every block in one, the sums added and rounded to 22 bits
//! in the finish; the host packs the rounded coefficients as the CPU's answers. Which blocks the device holds, when a
//! step is copied, which calls the CPU answers instead and what a failure does are the shared bookkeeping's
//! ([`crate::device`]).
//!
//! The kernels index cells and add a segment's rows in 32 bits, so a table holds at most 2^30 cells and 32,768 rows
//! (the profile's own limits). A command buffer that ends in error fails its call (the table moves to the CPU);
//! one that reports the device removed, or the process's access to it revoked, loses the device for the process.
//!
//! The device also compiles column blocks ([`build`]): a block of a table placed here that is compiled alone or
//! prepared aside is compiled with the benchmark's block build kernels on a queue of the builds, apart from the
//! answers' queue, its masks and compiled matrix read back for the host's state, and its cells and matrix left on the
//! device until the step that serves the block copies them into the table there.
//!
//! `unsafe` code here is the calls into Metal that take raw pointers or bind buffers, and the host's reads and writes
//! of shared buffers; each block says why it holds.

#![allow(unsafe_code)]

mod build;

pub use build::{BuildTiming, InstallTiming, MetalBlock};

use crate::device::call::{lay_keys, lay_query, variants, Plan};
use crate::device::{
    BlockBuild, BuildFootprint, Built, Device, DeviceBackend, Footprint, Mode, NotOpened, Opened,
    KEY_WORDS, MATRIX_BYTES, MATRIX_WORDS, MAX_BATCH,
};
use crate::probe::{DeviceLimits, Settings, METAL};
use crate::{CheckedRequest, MatrixWords, ServedBlock};
use ipir_native_client::wire::encode;
use ipir_sp_client::profile::{MAX_CELLS, MAX_ROWS, RESPONSE_BITS, RING};
use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::ProtocolObject;
use objc2_foundation::{NSRange, NSString};
use objc2_metal::{
    MTLBlitCommandEncoder, MTLBuffer, MTLCommandBuffer, MTLCommandBufferError,
    MTLCommandBufferStatus, MTLCommandEncoder, MTLCommandQueue, MTLComputeCommandEncoder,
    MTLComputePipelineState, MTLCreateSystemDefaultDevice, MTLDevice, MTLLibrary,
    MTLResourceOptions, MTLSize,
};
use rayon::prelude::*;
use std::any::Any;
use std::collections::HashMap;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// The kernels' text: the benchmark's `fetch.metal` under a header that states its origin.
const SOURCE: &str = include_str!("shaders/fetch.metal");
/// The finish's rounding of a sum to 22 bits adds the top bit of its low word; the probe's negative control adds two.
const ROUNDING: &str = "(v.x >> 31)";
const ROUNDING_FAULT: &str = "(v.x >> 30)";
/// Threads of a thread group, as the benchmark launches every kernel (fewer when a kernel allows fewer).
const THREADS: usize = 256;

/// The `metal` backend: the answer backend on the process's Apple GPU through Metal.
pub type MetalBackend = DeviceBackend<Metal>;

impl DeviceBackend<Metal> {
    /// The device in a few words (`Apple M4 Max, integrated GPU, Metal`).
    pub fn adapter(&self) -> String {
        self.device().gpu.describe.clone()
    }

    /// Why the device compiles no column block (its block build's kernels did not compile, or its thread groups are too
    /// small for them), or `None` when it compiles them.
    pub fn builds_refused(&self) -> Option<String> {
        self.device().build.as_ref().err().cloned()
    }

    /// For measurements: where the time of each compile and each install since the last call went (the latest 256 of
    /// each), taken.
    #[doc(hidden)]
    pub fn take_timings(&self) -> (Vec<BuildTiming>, Vec<InstallTiming>) {
        lock(&self.device().timings).take()
    }

    /// Bytes of the working buffers kept between compiles for the next compile of the same table shape (only without a
    /// memory budget; outside the budget's count, as no budget is set).
    pub fn kept_build_bytes(&self) -> u64 {
        self.device().kept_bytes()
    }

    /// For tests only: the next `count` compiles on the device fail once their command buffer has run, as one that
    /// ends in error does.
    #[doc(hidden)]
    pub fn fail_next_builds(&self, count: u32) {
        self.device()
            .build_faults
            .fetch_add(count, Ordering::SeqCst);
    }

    /// For tests only: while `held`, compiles on the device wait at their start, before any work on the GPU.
    #[doc(hidden)]
    pub fn hold_compiles(&self, held: bool) {
        let gate = &self.device().gate;
        lock(&gate.state).held = held;
        gate.changed.notify_all();
    }

    /// For tests only: waits until `count` compiles wait at their start; false if they have not after `limit`.
    #[doc(hidden)]
    pub fn wait_for_held_compiles(&self, count: usize, limit: Duration) -> bool {
        let gate = &self.device().gate;
        let deadline = Instant::now() + limit;
        let mut state = lock(&gate.state);
        while state.waiting < count {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            state = gate
                .changed
                .wait_timeout(state, left)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
        true
    }

    /// For tests only: compiles one column block on the device as [`Device::compile`] does, and also reads back its
    /// hint masks (2,048 words a column, column after column).
    #[doc(hidden)]
    pub fn compile_with_hints(&self, build: &BlockBuild<'_>) -> Result<(Built, Vec<u64>), String> {
        let compiled = self.device().compile_block(build, true)?;
        Ok((compiled.built, compiled.hints.unwrap_or_default()))
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

type Pipeline = Retained<ProtocolObject<dyn MTLComputePipelineState>>;

/// A Metal buffer, held by a table or a call.
struct Buffer(Retained<ProtocolObject<dyn MTLBuffer>>);

// SAFETY: Metal's resources may be used from any thread (Apple documents `MTLBuffer` as thread-safe to reference and
// encode); this backend writes a buffer's contents on the host only before committing the work that reads them, and
// reads them only after the work that writes them has completed, under the bookkeeping's table lock.
unsafe impl Send for Buffer {}
// SAFETY: as for `Send`: no `&Buffer` gives unsynchronised access to the contents.
unsafe impl Sync for Buffer {}

impl Buffer {
    fn length(&self) -> usize {
        self.0.length()
    }

    /// The contents of a shared buffer as `n` values of `T`, to write before the device reads them.
    ///
    /// # Safety
    ///
    /// The buffer is shared with the host, at least `n × size_of::<T>()` bytes long, and no device work that uses it
    /// is under way.
    unsafe fn host_mut<T>(&mut self, n: usize) -> &mut [T] {
        debug_assert!(n * size_of::<T>() <= self.length());
        // SAFETY: the caller's conditions; a buffer's contents are aligned to at least 16 bytes.
        unsafe { std::slice::from_raw_parts_mut(self.0.contents().as_ptr().cast::<T>(), n) }
    }

    /// The contents of a shared buffer as `n` values of `T`, once the device work that wrote them has completed.
    ///
    /// # Safety
    ///
    /// As for [`Buffer::host_mut`].
    unsafe fn host<T>(&self, n: usize) -> &[T] {
        debug_assert!(n * size_of::<T>() <= self.length());
        // SAFETY: the caller's conditions.
        unsafe { std::slice::from_raw_parts(self.0.contents().as_ptr().cast::<T>(), n) }
    }
}

/// The compiled kernels: the finish, the layout kernels, and the first pass and the packing for each set of widths.
struct Kernels {
    finish_answer: Pipeline,
    finish_words: Pipeline,
    put_cells: Pipeline,
    put_matrix: Pipeline,
    /// `scan` by (`CT`, `GT`), `pack` by (`IT`, `GT`).
    scans: HashMap<(u32, u32), Pipeline>,
    packs: HashMap<(u32, u32), Pipeline>,
}

/// The process's Apple GPU: its default Metal device and one command queue for the answers, opened once (a process
/// opens one device), its kernels compiled once for each `fault`, its block build's kernels once, and the queues of the
/// builds.
struct Gpu {
    device: Retained<ProtocolObject<dyn MTLDevice>>,
    queue: Retained<ProtocolObject<dyn MTLCommandQueue>>,
    describe: String,
    max_buffer: u64,
    lost: Mutex<Option<String>>,
    kernels: Mutex<HashMap<bool, Arc<Kernels>>>,
    /// The block build's kernels once compiled, or why they were not.
    build: Mutex<Option<Result<Arc<build::BuildKernels>, String>>>,
    /// Queues of the builds not in use: a compile takes one (or makes one) and gives it back, so compiles under way at
    /// once each run on a queue of its own, none on the answers'.
    build_queues: Mutex<Vec<Retained<ProtocolObject<dyn MTLCommandQueue>>>>,
}

/// The device opened in this process, or why none was.
static OPENED: Mutex<Option<Result<Arc<Gpu>, String>>> = Mutex::new(None);

impl Gpu {
    /// The process's device, opened at the first call.
    fn process() -> Result<Arc<Gpu>, String> {
        lock(&OPENED)
            .get_or_insert_with(|| Gpu::open().map(Arc::new))
            .clone()
    }

    fn open() -> Result<Gpu, String> {
        let device = MTLCreateSystemDefaultDevice()
            .ok_or("no Metal device: the system's default device is none")?;
        let queue = device
            .newCommandQueue()
            .ok_or("the Metal device gave no command queue")?;
        let kind = if device.hasUnifiedMemory() {
            "integrated GPU"
        } else if device.isRemovable() {
            "external GPU"
        } else {
            "discrete GPU"
        };
        Ok(Gpu {
            describe: format!("{}, {kind}, Metal", device.name()),
            max_buffer: device.maxBufferLength() as u64,
            device,
            queue,
            lost: Mutex::new(None),
            kernels: Mutex::new(HashMap::new()),
            build: Mutex::new(None),
            build_queues: Mutex::new(Vec::new()),
        })
    }

    fn limits(&self) -> DeviceLimits {
        DeviceLimits {
            max_buffer_size: self.max_buffer,
            max_storage_buffer_binding_size: self.max_buffer,
            timestamps: true,
        }
    }

    /// The kernels, compiled once (`fault`: the probe's negative control, the finish's rounding moved by one bit).
    fn kernels(&self, fault: bool) -> Result<Arc<Kernels>, String> {
        let mut compiled = lock(&self.kernels);
        if let Some(kernels) = compiled.get(&fault) {
            return Ok(kernels.clone());
        }
        let kernels = Arc::new(self.compile(fault)?);
        compiled.insert(fault, kernels.clone());
        Ok(kernels)
    }

    fn compile(&self, fault: bool) -> Result<Kernels, String> {
        let source = source(fault)?;
        let mut scans = HashMap::new();
        let mut packs = HashMap::new();
        let mut base = None;
        for (ct, gt, it, pgt) in variants(MAX_BATCH) {
            // One library gives both kernels of a call when both answer as many requests a thread.
            let scan = self.library(&source, ct, gt, if gt == pgt { it } else { 1 })?;
            scans.insert((ct, gt), self.pipeline(&scan, "scan")?);
            let pack = if gt == pgt {
                scan.clone()
            } else {
                self.library(&source, 1, pgt, it)?
            };
            packs.insert((it, pgt), self.pipeline(&pack, "pack")?);
            base.get_or_insert(scan);
        }
        let base = base.expect("a call has widths");
        Ok(Kernels {
            finish_answer: self.pipeline(&base, "finish_answer")?,
            finish_words: self.pipeline(&base, "finish_words")?,
            put_cells: self.pipeline(&base, "put_cells")?,
            put_matrix: self.pipeline(&base, "put_matrix")?,
            scans,
            packs,
        })
    }

    fn library(
        &self,
        source: &str,
        ct: u32,
        gt: u32,
        it: u32,
    ) -> Result<Retained<ProtocolObject<dyn MTLLibrary>>, String> {
        let text = format!("#define CT {ct}\n#define GT {gt}\n#define IT {it}\n{source}");
        self.device
            .newLibraryWithSource_options_error(&NSString::from_str(&text), None)
            .map_err(|e| {
                format!(
                    "the Metal compiler refused the kernels (CT {ct}, GT {gt}, IT {it}): {}",
                    e.localizedDescription()
                )
            })
    }

    fn pipeline(
        &self,
        library: &ProtocolObject<dyn MTLLibrary>,
        name: &str,
    ) -> Result<Pipeline, String> {
        let function = library
            .newFunctionWithName(&NSString::from_str(name))
            .ok_or_else(|| format!("the Metal kernels have no function {name}"))?;
        self.device
            .newComputePipelineStateWithFunction_error(&function)
            .map_err(|e| format!("Metal: the kernel {name}: {}", e.localizedDescription()))
    }

    /// A buffer of `bytes` (at least 16), shared with the host or private to the device.
    fn buffer(&self, bytes: usize, shared: bool) -> Result<Buffer, String> {
        if bytes as u64 > self.max_buffer {
            return Err(format!(
                "out of memory: a buffer of {bytes} bytes is longer than the Metal device's largest ({} bytes)",
                self.max_buffer
            ));
        }
        let options = if shared {
            MTLResourceOptions::StorageModeShared
        } else {
            MTLResourceOptions::StorageModePrivate
        };
        self.device
            .newBufferWithLength_options(bytes.max(16), options)
            .map(Buffer)
            .ok_or_else(|| {
                format!("out of memory: the Metal device refused a buffer of {bytes} bytes")
            })
    }

    /// A shared buffer holding `values`.
    fn filled<T: Copy>(&self, values: &[T]) -> Result<Buffer, String> {
        let mut buffer = self.buffer(size_of_val(values), true)?;
        // SAFETY: the buffer was made shared for these values just now, and no device work uses it yet.
        unsafe { buffer.host_mut::<T>(values.len()) }.copy_from_slice(values);
        Ok(buffer)
    }

    /// A new command buffer of the queue.
    fn command(&self) -> Result<Retained<ProtocolObject<dyn MTLCommandBuffer>>, String> {
        self.queue
            .commandBuffer()
            .ok_or_else(|| "the Metal queue gave no command buffer".to_string())
    }

    /// Commits `command`, waits until it has run, and fails with the device's error if it did not complete. An error
    /// that means the device is gone (removed, or the process's access revoked) loses it for the process.
    fn run(&self, command: &ProtocolObject<dyn MTLCommandBuffer>) -> Result<(), String> {
        command.commit();
        command.waitUntilCompleted();
        if command.status() == MTLCommandBufferStatus::Completed {
            return Ok(());
        }
        let (text, code) = match command.error() {
            Some(error) => (error.localizedDescription().to_string(), Some(error.code())),
            None => ("no error given".to_string(), None),
        };
        let why = format!("a Metal command buffer failed: {text}");
        if code.is_some_and(|code| {
            [
                MTLCommandBufferError::DeviceRemoved.0,
                MTLCommandBufferError::AccessRevoked.0,
            ]
            .contains(&(code as usize))
        }) {
            lock(&self.lost).get_or_insert_with(|| format!("the device was lost ({why})"));
        }
        Err(why)
    }
}

/// The kernels' text, or with `fault` a copy with the finish's rounding moved by one bit, so answers differ from the
/// CPU's.
fn source(fault: bool) -> Result<String, String> {
    if !fault {
        return Ok(SOURCE.to_string());
    }
    if SOURCE.matches(ROUNDING).count() != 1 {
        return Err(format!(
            "the kernels' text does not hold the finish's rounding `{ROUNDING}` once"
        ));
    }
    Ok(SOURCE.replacen(ROUNDING, ROUNDING_FAULT, 1))
}

/// Binds `buffer` at argument `index` of `encoder`.
fn bind(encoder: &ProtocolObject<dyn MTLComputeCommandEncoder>, index: usize, buffer: &Buffer) {
    // SAFETY: the index is one of the kernel's buffer arguments (below Metal's 31), and the command buffer keeps the
    // buffer alive until it has run (a command buffer made by `commandBuffer` retains what it references).
    unsafe { encoder.setBuffer_offset_atIndex(Some(&buffer.0), 0, index) };
}

/// Sets the kernel's parameters (four 32-bit words) at argument `index` of `encoder`.
fn params(encoder: &ProtocolObject<dyn MTLComputeCommandEncoder>, index: usize, words: [u32; 4]) {
    // SAFETY: the pointer is to the 16 bytes of `words`, valid for the call, which copies them; the index is the
    // kernel's parameter argument.
    unsafe { encoder.setBytes_length_atIndex(NonNull::from(&words).cast(), 16, index) };
}

/// Dispatches `pipeline` over a grid of `grid` threads in thread groups of up to [`THREADS`].
fn dispatch(
    encoder: &ProtocolObject<dyn MTLComputeCommandEncoder>,
    pipeline: &Pipeline,
    grid: [usize; 3],
) {
    encoder.setComputePipelineState(pipeline);
    let threads = THREADS.min(pipeline.maxTotalThreadsPerThreadgroup());
    encoder.dispatchThreads_threadsPerThreadgroup(
        MTLSize {
            width: grid[0],
            height: grid[1],
            depth: grid[2],
        },
        MTLSize {
            width: threads,
            height: 1,
            depth: 1,
        },
    );
}

/// The device's time for `command`, which has run, in milliseconds.
fn device_ms(command: &ProtocolObject<dyn MTLCommandBuffer>) -> Option<f64> {
    // SAFETY: `GPUStartTime` and `GPUEndTime` are properties of every command buffer that return a `CFTimeInterval`
    // (an `f64`) and take no argument.
    let (start, end): (f64, f64) = unsafe {
        (
            objc2::msg_send![command, GPUStartTime],
            objc2::msg_send![command, GPUEndTime],
        )
    };
    (end > start && start > 0.0).then_some((end - start) * 1e3)
}

/// The `metal` backend's device: the process's Apple GPU through Metal, and its kernels.
pub struct Metal {
    gpu: Arc<Gpu>,
    kernels: Arc<Kernels>,
    /// The block build's kernels, or why the device compiles no block.
    build: Result<Arc<build::BuildKernels>, String>,
    /// Where the latest compiles' and installs' time went.
    timings: Mutex<build::Timings>,
    /// For tests only: compiles left to fail.
    build_faults: AtomicU32,
    /// For tests only: holds compiles at their start.
    gate: Gate,
    /// Without a memory budget, the working buffers of compiles that ended, for the next compile of their shape.
    kept: build::Kept,
}

/// For tests only: while held, compiles wait at their start, counted.
#[derive(Default)]
struct Gate {
    state: Mutex<GateState>,
    changed: Condvar,
}

#[derive(Default)]
struct GateState {
    held: bool,
    waiting: usize,
}

impl Gate {
    /// Waits while held.
    fn pass(&self) {
        let mut state = lock(&self.state);
        if !state.held {
            return;
        }
        state.waiting += 1;
        self.changed.notify_all();
        while state.held {
            state = self
                .changed
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        state.waiting -= 1;
    }
}

impl Metal {
    /// Takes one of the compiles the tests asked to fail, if any is left.
    fn take_build_fault(&self) -> bool {
        self.build_faults
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
            .is_ok()
    }
}

/// A table's part on the device: its cells and its blocks' compiled matrices, allocated for its capacity.
pub struct MetalTable {
    /// The table's number in the process.
    pub number: u64,
    pub rows: usize,
    pub capacity: usize,
    cells: Buffer,
    mats: Buffer,
}

impl Metal {
    /// A table of `rows` rows for `capacity` blocks: its cells' bytes, its matrices' bytes, and a call of 32's plan at
    /// the full capacity. Fails past the kernels' limits or the device's largest buffer.
    fn shape(&self, rows: usize, capacity: usize) -> Result<(usize, usize, Plan), String> {
        let cols = capacity * RING;
        let cells = rows * cols;
        if rows > MAX_ROWS || cells > MAX_CELLS {
            return Err(format!(
                "the Metal kernels add at most {MAX_ROWS} rows and index at most {MAX_CELLS} cells in 32 bits: a table \
                 of {rows} rows for {capacity} column blocks has {cells} cells"
            ));
        }
        let full = Plan::new(rows, cols, MAX_BATCH);
        let (cell_bytes, matrix_bytes) = (cells * 2, capacity * MATRIX_BYTES as usize);
        let largest = cell_bytes
            .max(matrix_bytes)
            .max(full.partial_bytes(cols, Mode::Answer));
        if largest as u64 > self.gpu.max_buffer {
            return Err(format!(
                "a table of {rows} rows for {capacity} column blocks needs a buffer of {largest} bytes, longer than \
                 the Metal device's largest ({} bytes)",
                self.gpu.max_buffer
            ));
        }
        Ok((cell_bytes, matrix_bytes, full))
    }
}

impl Device for Metal {
    const NAME: &'static str = METAL;
    type Table = MetalTable;

    /// Opens the system's default Metal device (once a process) and compiles the kernels from source (once a process
    /// for each `kernel_fault`), and the block build's kernels (once a process; a device that cannot run them compiles
    /// no block, and answers all the same).
    fn open(settings: &Settings) -> Result<Opened<Self>, NotOpened> {
        let gpu = Gpu::process().map_err(|why| NotOpened {
            why,
            adapter: None,
            limits: None,
        })?;
        let (adapter, limits) = (gpu.describe.clone(), gpu.limits());
        let kernels = gpu
            .kernels(settings.testing.kernel_fault)
            .map_err(|why| NotOpened {
                why,
                adapter: Some(adapter.clone()),
                limits: Some(limits),
            })?;
        let build = gpu.build_kernels();
        Ok(Opened {
            device: Metal {
                gpu,
                kernels,
                build,
                timings: Mutex::new(build::Timings::default()),
                build_faults: AtomicU32::new(0),
                gate: Gate::default(),
                kept: settings
                    .memory_budget
                    .is_none()
                    .then(|| Mutex::new(Vec::new())),
            },
            adapter,
            limits: Some(limits),
        })
    }

    fn footprint(&self, rows: usize, capacity: usize) -> Result<Footprint, String> {
        let (cells, matrices, full) = self.shape(rows, capacity)?;
        Ok(Footprint {
            resident: (cells + matrices) as u64,
            scratch: full.scratch_bytes(rows, capacity * RING, Mode::Answer),
        })
    }

    /// The cells and the matrices, one private buffer each, filled with zeros on the device before they are used.
    fn allocate(&self, number: u64, rows: usize, capacity: usize) -> Result<MetalTable, String> {
        let (cell_bytes, matrix_bytes, _) = self.shape(rows, capacity)?;
        let gpu = &self.gpu;
        let cells = gpu.buffer(cell_bytes, false)?;
        let mats = gpu.buffer(matrix_bytes, false)?;
        autoreleasepool(|_| {
            let command = gpu.command()?;
            let blit = command
                .blitCommandEncoder()
                .ok_or("the Metal command buffer gave no blit encoder")?;
            for buffer in [&cells, &mats] {
                blit.fillBuffer_range_value(&buffer.0, NSRange::new(0, buffer.length()), 0);
            }
            blit.endEncoding();
            gpu.run(&command)
        })?;
        Ok(MetalTable {
            number,
            rows,
            capacity,
            cells,
            mats,
        })
    }

    fn scratch(&self, table: &MetalTable, served: usize, count: usize, mode: Mode) -> u64 {
        let cols = served * RING;
        Plan::new(table.rows, cols, count).scratch_bytes(table.rows, cols, mode)
    }

    /// Stages every block in shared buffers and puts it in place with the layout kernels, all in one command buffer,
    /// waited for whatever `wait` asks (so the staging is freed before this returns).
    fn copy(
        &self,
        table: &MetalTable,
        blocks: &[(Arc<ServedBlock>, MatrixWords)],
        _wait: bool,
    ) -> Result<u64, String> {
        let (gpu, kernels, rows) = (&self.gpu, &self.kernels, table.rows);
        autoreleasepool(|_| {
            let command = gpu.command()?;
            let encoder = command
                .computeCommandEncoder()
                .ok_or("the Metal command buffer gave no compute encoder")?;
            let mut staged = Vec::with_capacity(blocks.len());
            let result = (|| {
                for (block, words) in blocks {
                    let index = block.index();
                    if index >= table.capacity
                        || block.cells().len() != rows * RING
                        || words.words.len() != MATRIX_WORDS
                    {
                        return Err(format!(
                            "block {index} does not fit table {}'s layout on the device",
                            table.number
                        ));
                    }
                    let cells = gpu.filled(block.cells())?;
                    let matrix = gpu.filled(&words.words)?;
                    let at = [rows as u32, index as u32, 0, 0];
                    bind(&encoder, 0, &cells);
                    bind(&encoder, 1, &table.cells);
                    params(&encoder, 2, at);
                    dispatch(&encoder, &kernels.put_cells, [rows, RING, 1]);
                    bind(&encoder, 0, &matrix);
                    bind(&encoder, 1, &table.mats);
                    params(&encoder, 2, at);
                    dispatch(&encoder, &kernels.put_matrix, [KEY_WORDS, RING, 1]);
                    staged.push((cells, matrix));
                }
                Ok(())
            })();
            encoder.endEncoding();
            result?;
            gpu.run(&command)?;
            drop(staged);
            Ok(1)
        })
    }

    fn run(
        &self,
        table: &MetalTable,
        served: usize,
        requests: &[CheckedRequest],
        mode: Mode,
        timing: bool,
    ) -> Result<(Vec<u8>, Option<f64>), String> {
        let (gpu, kernels) = (&self.gpu, &self.kernels);
        let (rows, cols, count) = (table.rows, served * RING, requests.len());
        let plan = Plan::new(rows, cols, count);
        let (scan_segs, segs) = (plan.scan_segments(mode), plan.segments(mode));
        let mut query = mode
            .scans()
            .then(|| gpu.buffer(plan.query_words(rows) * 8, true))
            .transpose()?;
        let mut keys = mode
            .packs()
            .then(|| gpu.buffer(plan.key_words() * 8, true))
            .transpose()?;
        let partial = gpu.buffer(plan.partial_bytes(cols, mode), false)?;
        let out = gpu.buffer(plan.out_bytes(cols, mode), true)?;
        if let Some(query) = &mut query {
            // SAFETY: the buffer was made shared for the plan's query words just now; no device work uses it yet.
            lay_query(&plan, rows, requests, unsafe {
                query.host_mut(plan.query_words(rows))
            });
        }
        if let Some(keys) = &mut keys {
            // SAFETY: as above, for the plan's key words.
            lay_keys(&plan, requests, unsafe { keys.host_mut(plan.key_words()) });
        }
        let ms = autoreleasepool(|_| {
            let command = gpu.command()?;
            let encoder = command
                .computeCommandEncoder()
                .ok_or("the Metal command buffer gave no compute encoder")?;
            let (rows32, cols32, requests32) = (rows as u32, cols as u32, plan.requests as u32);
            if let Some(query) = &query {
                bind(&encoder, 0, &table.cells);
                bind(&encoder, 1, query);
                bind(&encoder, 2, &partial);
                params(
                    &encoder,
                    3,
                    [rows32, cols32, plan.seg_rows as u32, requests32],
                );
                dispatch(
                    &encoder,
                    &kernels.scans[&(plan.ct, plan.gt)],
                    plan.scan_grid(cols),
                );
            }
            if let Some(keys) = &keys {
                bind(&encoder, 0, &table.mats);
                bind(&encoder, 1, keys);
                bind(&encoder, 2, &partial);
                params(
                    &encoder,
                    3,
                    [
                        cols32,
                        (KEY_WORDS / plan.pack_segs) as u32,
                        requests32,
                        scan_segs as u32,
                    ],
                );
                dispatch(
                    &encoder,
                    &kernels.packs[&(plan.it, plan.pgt)],
                    plan.pack_grid(cols),
                );
            }
            bind(&encoder, 0, &partial);
            bind(&encoder, 1, &out);
            params(&encoder, 2, [cols32, requests32, 0, segs as u32]);
            let finish = match mode {
                Mode::Answer => &kernels.finish_answer,
                _ => &kernels.finish_words,
            };
            dispatch(&encoder, finish, [cols, count, 1]);
            encoder.endEncoding();
            gpu.run(&command)?;
            Ok::<_, String>(if timing { device_ms(&command) } else { None })
        })?;
        let bytes = match mode {
            Mode::Answer => {
                // SAFETY: the finish wrote the call's coefficients into the shared buffer, and has completed.
                let coefficients: &[u32] = unsafe { out.host(count * cols) };
                coefficients
                    .par_chunks_exact(cols)
                    .map(|answer| {
                        let words: Vec<u64> = answer.iter().map(|&c| u64::from(c)).collect();
                        encode(&words, RESPONSE_BITS)
                    })
                    .collect::<Vec<_>>()
                    .concat()
            }
            // SAFETY: as above, for the call's 64-bit sums.
            _ => unsafe { out.host::<u8>(count * cols * 8) }.to_vec(),
        };
        Ok((bytes, ms))
    }

    fn lost(&self) -> Option<String> {
        lock(&self.gpu.lost).clone()
    }

    /// The matrices of the widest table the kernels allow (256 blocks at 2,048 rows, 8 GiB), within the device's
    /// largest buffer: no table allocates a larger buffer.
    fn largest_buffer(&self) -> u64 {
        let widest = (MAX_CELLS / (RING * RING)) as u64 * MATRIX_BYTES;
        widest.min(self.gpu.max_buffer)
    }

    fn try_allocate(&self, bytes: u64) -> Result<(), String> {
        self.gpu.buffer(bytes as usize, false).map(drop)
    }

    /// Marks the process's Metal device lost, as a removed device's command buffers report it.
    fn lose(&self) -> bool {
        lock(&self.gpu.lost)
            .get_or_insert_with(|| "the device was lost (a test's switch)".to_string());
        true
    }

    /// When the block build's kernels compiled and the device's thread groups hold them.
    fn compiles(&self) -> bool {
        self.build.is_ok()
    }

    fn build_footprint(&self, rows: usize) -> Result<BuildFootprint, String> {
        build::build_footprint(&self.gpu, rows)
    }

    fn compile(&self, build: &BlockBuild<'_>) -> Result<Built, String> {
        self.gate.pass();
        self.compile_block(build, false)
            .map(|compiled| compiled.built)
    }

    fn install(
        &self,
        table: &MetalTable,
        blocks: &[(usize, &(dyn Any + Send + Sync))],
        _wait: bool,
    ) -> Result<u64, String> {
        build::install(self, table, blocks)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    /// The SHA-256 of the benchmark's `metal/shaders/fetch.metal` at commit `88fe02c`.
    const BENCHMARK_SHA256: &str =
        "ae8baff1c89056342f648f742036629ca9852f9e331f389cb4cc78d05c212f6c";

    #[test]
    fn the_kernels_text_is_the_benchmarks_file_after_its_header() {
        let dashes = format!("// {}\n", "-".repeat(117));
        let (_, file) = SOURCE
            .split_once(&dashes)
            .expect("the header's dashed line");
        let digest: String = Sha256::digest(file.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(digest, BENCHMARK_SHA256);
    }

    #[test]
    fn the_probes_fault_moves_one_constant_of_the_finish() {
        let faulty = source(true).unwrap();
        assert_ne!(faulty, SOURCE);
        assert_eq!(faulty.matches(ROUNDING).count(), 0);
        assert_eq!(faulty.replacen(ROUNDING_FAULT, ROUNDING, 1), SOURCE);
        assert_eq!(source(false).unwrap(), SOURCE);
    }
}
