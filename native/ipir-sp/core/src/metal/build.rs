//! A column block compiled on the Apple GPU through Metal: the `metal` backend's [`Device::compile`] and
//! [`Device::install`].
//!
//! The kernels are the NVIDIA benchmark's block build (`shaders/build.metal` and `shaders/build32.metal`), compiled
//! from source by the device when the probe opens it, once a process: the 32-bit hint and chain kernels on the three
//! 30-bit primes of [`crate::device::rns32`], 1,024 threads a thread group (d / 2), and the aggregation, compile and
//! layout kernels. A device whose kernels do not compile, or whose thread groups cannot hold 1,024 threads, compiles no
//! block: the CPU compiles them all, as before.
//!
//! One block's compile, on a thread that may wait (the shared layer never asks it on a rayon worker):
//!
//! 1. Its buffers: the shape's constant tables ([`crate::device::BuildPrep`], made once a shape by the shared layer) in
//!    shared buffers, the block's cells copied into a shared buffer, the stages' working buffers ([`build_footprint`]'s
//!    working bytes, 352 MiB and the cells), and the block's own pair in the table's layout, made for it. Without a
//!    memory budget, the working buffers of a compile that ended are kept for the next compile of the same shape (one
//!    set a compile of that shape under way at once): made again, they cost a compile about 10 ms (the device makes
//!    the new memory resident at the commit, and the host's first touch of the shared buffers faults their pages in).
//!    With a budget nothing is kept between compiles, so the budget counts all a compile holds.
//! 2. One command buffer, on a queue of the builds apart from the answers' queue (one queue a compile under way, kept
//!    for the next), runs the stages one after another as the benchmark's `build_fused` does (hints, aggregation, the
//!    two collapse chains, the compile, 26 levels), then lays the cells and the compiled matrix out as a table holds a
//!    block (the answer kernels' `put_cells` and `put_matrix`, into the block's own pair). It is waited for.
//! 3. The two public masks (slots 0 and d/2 after the chains) and the compiled matrix (2,048 × 4,096 centred `i32`,
//!    row-major) are read back to the host; the shared layer makes the block's state from them.
//!
//! The block's own pair is the copy left on the device ([`Built::resident`], a [`MetalBlock`]): the step that serves
//! the block puts it in place with two copies on the device (a blit, no kernel and nothing from the host) on the
//! answers' queue, waited for, under the table's lock; it is freed when the shared layer drops it.
//!
//! The kernels index a block's cells in 64 bits and loop over its `rows / 2,048` polynomials, so they take any table
//! the answer kernels take (2,048 to 32,768 rows); [`build_footprint`] refuses any other shape.

use super::{
    bind, device_ms, dispatch, lock, params, Buffer, Gpu, Kernels, Metal, MetalTable, Pipeline,
};
#[cfg(doc)]
use crate::device::Device;
use crate::device::{
    BlockBuild, BuildFootprint, BuildPrep, Built, KEY_WORDS, MATRIX_BYTES, MATRIX_WORDS,
};
use ipir_sp_client::profile::{MAX_ROWS, RING};
use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::ProtocolObject;
use objc2_foundation::NSString;
use objc2_metal::{
    MTLBlitCommandEncoder, MTLCommandBuffer, MTLCommandEncoder, MTLCommandQueue,
    MTLComputeCommandEncoder, MTLComputePipelineState, MTLDevice, MTLSize,
};
use std::any::Any;
use std::collections::VecDeque;
use std::ptr::NonNull;
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// The block build's kernels: the benchmark's `build.metal`, then `build32.metal`, under headers that state their
/// origin.
const BUILD: &str = include_str!("shaders/build.metal");
const BUILD32: &str = include_str!("shaders/build32.metal");

/// Threads of a thread group of the hint and chain kernels: one butterfly a thread and stage (d / 2).
const NTT_THREADS: usize = RING / 2;

/// log2 of the ring degree.
const LOGD: usize = RING.trailing_zeros() as usize;

/// The compile's levels: hints, the aggregation's gather and its log2(d) stages, the chains, the compile's log2(d)
/// stages and the matrix.
const LEVELS: usize = 2 + LOGD + 1 + LOGD + 1;

/// Bytes of the working buffers a compile makes besides its cells and its constant tables: the hint masks (d × d words
/// of 64 bits), the aggregation's two 64-bit and two 128-bit buffers, the slots, the compile's two input buffers (two
/// limbs of d × d `i32`) and the compiled matrix: 352 MiB, the benchmark's builder.
const STAGE_BYTES: u64 = {
    let dd = (RING * RING) as u64;
    dd * 8 + 2 * dd * 8 + 2 * dd * 16 + dd * 8 + 2 * (2 * dd * 4) + 2 * dd * 4
};

/// The most compile timings kept for measurements.
const TIMINGS_KEPT: usize = 256;

/// The compiled kernels of the block build.
pub(super) struct BuildKernels {
    hint: Pipeline,
    zero_rows: Pipeline,
    agg_gather: Pipeline,
    agg_stage64: Pipeline,
    agg_widen: Pipeline,
    agg_stage128: Pipeline,
    agg_last: Pipeline,
    chains: Pipeline,
    cmp_stage: Pipeline,
    cmp_matrix: Pipeline,
}

impl Gpu {
    /// The block build's kernels, compiled once a process; why not, when the device cannot run them.
    pub(super) fn build_kernels(&self) -> Result<Arc<BuildKernels>, String> {
        lock(&self.build)
            .get_or_insert_with(|| self.compile_build().map(Arc::new))
            .clone()
    }

    fn compile_build(&self) -> Result<BuildKernels, String> {
        let text = format!(
            "#define D {RING}\n#define LOGD {LOGD}\n#define TPB {NTT_THREADS}\n{BUILD}\n{BUILD32}"
        );
        let library = self
            .device
            .newLibraryWithSource_options_error(&NSString::from_str(&text), None)
            .map_err(|e| {
                format!(
                    "the Metal compiler refused the block build's kernels: {}",
                    e.localizedDescription()
                )
            })?;
        let pipeline = |name: &str| self.pipeline(&library, name);
        let kernels = BuildKernels {
            hint: pipeline("hint_columns32")?,
            zero_rows: pipeline("zero_rows")?,
            agg_gather: pipeline("agg_gather")?,
            agg_stage64: pipeline("agg_stage64")?,
            agg_widen: pipeline("agg_stage_widen")?,
            agg_stage128: pipeline("agg_stage128")?,
            agg_last: pipeline("agg_stage_last")?,
            chains: pipeline("trace_chains32")?,
            cmp_stage: pipeline("cmp_stage")?,
            cmp_matrix: pipeline("cmp_matrix")?,
        };
        for (name, pipeline) in [
            ("hint_columns32", &kernels.hint),
            ("trace_chains32", &kernels.chains),
        ] {
            let most = pipeline.maxTotalThreadsPerThreadgroup();
            if most < NTT_THREADS {
                return Err(format!(
                    "the Metal kernel {name} runs at most {most} threads a thread group on this device; the block \
                     build needs {NTT_THREADS}"
                ));
            }
        }
        Ok(kernels)
    }

    /// A queue of the builds, apart from the answers': one kept from an earlier compile, or a new one.
    fn build_queue(self: &Arc<Self>) -> Result<BuildQueue, String> {
        let kept = lock(&self.build_queues).pop();
        let queue = match kept {
            Some(queue) => queue,
            None => self
                .device
                .newCommandQueue()
                .ok_or("the Metal device gave no command queue for a block's compile")?,
        };
        Ok(BuildQueue {
            gpu: self.clone(),
            queue: Some(queue),
        })
    }
}

/// A queue of the builds, given back to the device's queues when the compile ends.
struct BuildQueue {
    gpu: Arc<Gpu>,
    queue: Option<Retained<ProtocolObject<dyn MTLCommandQueue>>>,
}

impl Drop for BuildQueue {
    fn drop(&mut self) {
        if let Some(queue) = self.queue.take() {
            lock(&self.gpu.build_queues).push(queue);
        }
    }
}

/// A block compiled on the device, its cells and compiled matrix laid out as a table holds a block (`[row][2,048]`
/// cells, `[key word][2,048]` matrix): [`Built::resident`], put in place by [`install`]. Freed when dropped.
pub struct MetalBlock {
    rows: usize,
    cells: Buffer,
    mats: Buffer,
}

/// Where one compile's time went, in milliseconds: for measurements.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct BuildTiming {
    pub rows: usize,
    /// The buffers made: the constant tables written, the working buffers and the block's pair allocated.
    pub buffers: f64,
    /// The block's cells copied into the device's buffer.
    pub upload: f64,
    /// From the command buffer's commit to its completion, on the host.
    pub kernels: f64,
    /// The device's own time for the command buffer, when it tells.
    pub device: Option<f64>,
    /// The masks and the compiled matrix read back to the host.
    pub read_back: f64,
    /// The whole compile on the device's side, its buffers freed included.
    pub total: f64,
}

/// Where one install's time went, in milliseconds: for measurements.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct InstallTiming {
    pub blocks: usize,
    /// From the first copy's encoding to the command buffer's completion, on the host.
    pub wall: f64,
    /// The device's own time for the command buffer, when it tells.
    pub device: Option<f64>,
}

/// The timings kept, newest last.
#[derive(Default)]
pub(super) struct Timings {
    builds: VecDeque<BuildTiming>,
    installs: VecDeque<InstallTiming>,
}

impl Timings {
    fn build(&mut self, timing: BuildTiming) {
        if self.builds.len() == TIMINGS_KEPT {
            self.builds.pop_front();
        }
        self.builds.push_back(timing);
    }

    fn install(&mut self, timing: InstallTiming) {
        if self.installs.len() == TIMINGS_KEPT {
            self.installs.pop_front();
        }
        self.installs.push_back(timing);
    }

    pub(super) fn take(&mut self) -> (Vec<BuildTiming>, Vec<InstallTiming>) {
        (
            self.builds.drain(..).collect(),
            self.installs.drain(..).collect(),
        )
    }
}

/// Bytes of the constant tables of a table of `rows` rows on the device ([`BuildPrep::sections`]: the primes'
/// transforms, the query masks and the gadget masks prepared with their quotients, the exponents, their inverses and
/// rows, the slots and the missing rows), each section in a buffer of at least 16 bytes.
fn constant_bytes(rows: usize) -> u64 {
    let (d, polys) = (RING as u64, (rows / RING) as u64);
    let steps = d - 2;
    let words = [
        12 * d,
        3 * polys * d,
        3 * polys * d,
        6 * d,
        6 * d,
        steps,
        steps,
        steps,
        d,
        d - steps,
    ];
    words.iter().map(|&w| (4 * w).max(16)).sum()
}

/// What one block's compile of a table of `rows` rows holds on the device: its working bytes (the stages' buffers, the
/// block's cells as the kernels read them, the constant tables) while it runs, and the block's pair until it is
/// installed or dropped. Refused for a shape the kernels do not take, or a buffer longer than the device's largest.
pub(super) fn build_footprint(gpu: &Gpu, rows: usize) -> Result<BuildFootprint, String> {
    if rows == 0 || !rows.is_multiple_of(RING) || rows > MAX_ROWS {
        return Err(format!(
            "the Metal block build takes tables of {RING} to {MAX_ROWS} rows in steps of {RING}, not {rows}"
        ));
    }
    let cells = (rows * RING * 2) as u64;
    let largest = cells.max((RING * RING * 16) as u64);
    if largest > gpu.max_buffer {
        return Err(format!(
            "a block's compile of {rows} rows needs a buffer of {largest} bytes, longer than the Metal device's \
             largest ({} bytes)",
            gpu.max_buffer
        ));
    }
    Ok(BuildFootprint {
        working: STAGE_BYTES + cells + constant_bytes(rows),
        block: cells + MATRIX_BYTES,
    })
}

/// The constants of the hint kernel.
#[repr(C)]
#[derive(Clone, Copy)]
struct HintConst {
    rows: u32,
    polys: u32,
    primes: u32,
    col0: u32,
}

/// The CRT constants of the three primes, as `build32.metal`'s `Crt32`.
#[repr(C)]
#[derive(Clone, Copy)]
struct Crt32 {
    p: [u32; 3],
    inv01: u32,
    inv01q: u32,
    inv012: u32,
    inv012q: u32,
    p0_mod_p2: u32,
    p0_mod_p2q: u32,
    p01: u64,
    prod_lo: u64,
    prod_hi: u64,
    half_lo: u64,
    half_hi: u64,
    qmask: u64,
}

/// The constants of the chain kernel.
#[repr(C)]
#[derive(Clone, Copy)]
struct TraceConst {
    primes: u32,
    bits: u32,
    dropped: u32,
    steps: u32,
    qmask: u64,
    half_q: u64,
}

/// Sets `value` (a `#[repr(C)]` value the kernel takes by `constant` reference) at argument `index` of `encoder`.
fn constant<T: Copy>(
    encoder: &ProtocolObject<dyn MTLComputeCommandEncoder>,
    index: usize,
    value: &T,
) {
    // SAFETY: the pointer is to `value`, valid for the call, which copies its `size_of::<T>()` bytes; `T` is a plain
    // `#[repr(C)]` value laid out as the kernel's struct (or a scalar), and the index is that argument's.
    unsafe { encoder.setBytes_length_atIndex(NonNull::from(value).cast(), size_of::<T>(), index) };
}

/// Dispatches `groups` thread groups of `threads` threads of `pipeline`.
fn groups(
    encoder: &ProtocolObject<dyn MTLComputeCommandEncoder>,
    pipeline: &Pipeline,
    groups: [usize; 3],
    threads: [usize; 3],
) {
    encoder.setComputePipelineState(pipeline);
    let size = |s: [usize; 3]| MTLSize {
        width: s[0],
        height: s[1],
        depth: s[2],
    };
    encoder.dispatchThreadgroups_threadsPerThreadgroup(size(groups), size(threads));
}

/// One compile's buffers on the device, but the block's own pair.
pub(super) struct Working {
    tables: Buffer,
    hint_t: Buffer,
    hint_q: Buffer,
    gadget_t: Buffer,
    gadget_q: Buffer,
    exps: Buffer,
    inv_exps: Buffer,
    phat_rows: Buffer,
    slot_of_row: Buffer,
    missing_rows: Buffer,
    cells: Buffer,
    masks: Buffer,
    agg64: [Buffer; 2],
    agg128: [Buffer; 2],
    slots: Buffer,
    phat: [Buffer; 2],
    matrix: Buffer,
}

impl Working {
    /// Bytes of the buffers.
    fn bytes(&self) -> u64 {
        let all = [
            &self.tables,
            &self.hint_t,
            &self.hint_q,
            &self.gadget_t,
            &self.gadget_q,
            &self.exps,
            &self.inv_exps,
            &self.phat_rows,
            &self.slot_of_row,
            &self.missing_rows,
            &self.cells,
            &self.masks,
            &self.agg64[0],
            &self.agg64[1],
            &self.agg128[0],
            &self.agg128[1],
            &self.slots,
            &self.phat[0],
            &self.phat[1],
            &self.matrix,
        ];
        all.iter().map(|b| b.length() as u64).sum()
    }

    fn new(gpu: &Gpu, prep: &BuildPrep, rows: usize) -> Result<Self, String> {
        let dd = RING * RING;
        Ok(Self {
            tables: gpu.filled(&prep.tables)?,
            hint_t: gpu.filled(&prep.hint_t)?,
            hint_q: gpu.filled(&prep.hint_q)?,
            gadget_t: gpu.filled(&prep.gadget_t)?,
            gadget_q: gpu.filled(&prep.gadget_q)?,
            exps: gpu.filled(&prep.exps)?,
            inv_exps: gpu.filled(&prep.inv_exps)?,
            phat_rows: gpu.filled(&prep.phat_rows)?,
            slot_of_row: gpu.filled(&prep.slot_of_row)?,
            missing_rows: gpu.filled(&prep.missing_rows)?,
            cells: gpu.buffer(rows * RING * 2, true)?,
            masks: gpu.buffer(dd * 8, true)?,
            agg64: [gpu.buffer(dd * 8, false)?, gpu.buffer(dd * 8, false)?],
            agg128: [gpu.buffer(dd * 16, false)?, gpu.buffer(dd * 16, false)?],
            slots: gpu.buffer(dd * 8, true)?,
            phat: [
                gpu.buffer(2 * dd * 4, false)?,
                gpu.buffer(2 * dd * 4, false)?,
            ],
            matrix: gpu.buffer(2 * dd * 4, true)?,
        })
    }
}

/// Encodes the 26 levels of one block's compile into `encoder`, one after another (a serial encoder orders each after
/// the one before): the benchmark's `GpuBuilder::encode_level` for its 32-bit kernels.
fn encode_levels(
    encoder: &ProtocolObject<dyn MTLComputeCommandEncoder>,
    kernels: &BuildKernels,
    prep: &BuildPrep,
    w: &Working,
) {
    let d = RING;
    let n64 = prep.i64_stages as usize;
    let qmask = prep.q - 1;
    let c = prep.crt;
    let crt = Crt32 {
        p: c.p,
        inv01: c.inv01,
        inv01q: c.inv01q,
        inv012: c.inv012,
        inv012q: c.inv012q,
        p0_mod_p2: c.p0_mod_p2,
        p0_mod_p2q: c.p0_mod_p2q,
        p01: c.p01,
        prod_lo: c.product as u64,
        prod_hi: (c.product >> 64) as u64,
        half_lo: (c.product / 2) as u64,
        half_hi: ((c.product / 2) >> 64) as u64,
        qmask,
    };
    let hint = HintConst {
        rows: prep.rows as u32,
        polys: prep.polys as u32,
        primes: 3,
        col0: 0,
    };
    let trace = TraceConst {
        primes: 3,
        bits: prep.gadget_bits,
        dropped: prep.dropped_bits,
        steps: prep.steps as u32,
        qmask,
        half_q: prep.q / 2,
    };
    for level in 0..LEVELS {
        match level {
            // The hint columns, and the compile input's rows no chain step writes set to zero.
            0 => {
                for (i, buffer) in [&w.cells, &w.hint_t, &w.hint_q, &w.tables, &w.masks]
                    .into_iter()
                    .enumerate()
                {
                    bind(encoder, i, buffer);
                }
                constant(encoder, 5, &hint);
                constant(encoder, 6, &crt);
                groups(encoder, &kernels.hint, [d, 1, 1], [NTT_THREADS, 1, 1]);
                if !prep.missing_rows.is_empty() {
                    bind(encoder, 0, &w.phat[0]);
                    bind(encoder, 1, &w.missing_rows);
                    dispatch(encoder, &kernels.zero_rows, [d, prep.missing_rows.len(), 2]);
                }
            }
            // The aggregation: the gather, then its stages, exact in i64 and then in 128 bits; the last writes the
            // slots.
            1 => {
                bind(encoder, 0, &w.masks);
                bind(encoder, 1, &w.agg64[0]);
                dispatch(encoder, &kernels.agg_gather, [d, d, 1]);
            }
            l if l < 2 + LOGD => {
                let s = l - 2;
                let len = 2u32 << s;
                if s < n64 {
                    bind(encoder, 0, &w.agg64[s % 2]);
                    bind(encoder, 1, &w.agg64[1 - s % 2]);
                    constant(encoder, 2, &len);
                    dispatch(encoder, &kernels.agg_stage64, [d, d / 2, 1]);
                } else if s == n64 {
                    bind(encoder, 0, &w.agg64[s % 2]);
                    bind(encoder, 1, &w.agg128[0]);
                    constant(encoder, 2, &len);
                    dispatch(encoder, &kernels.agg_widen, [d, d / 2, 1]);
                } else {
                    // Stage k = s - n64 of 128 bits reads the first buffer when k is odd.
                    let k = s - n64;
                    let from = &w.agg128[1 - k % 2];
                    if s + 1 < LOGD {
                        bind(encoder, 0, from);
                        bind(encoder, 1, &w.agg128[k % 2]);
                        constant(encoder, 2, &len);
                        dispatch(encoder, &kernels.agg_stage128, [d, d / 2, 1]);
                    } else {
                        bind(encoder, 0, from);
                        bind(encoder, 1, &w.slots);
                        bind(encoder, 2, &w.slot_of_row);
                        constant(encoder, 3, &qmask);
                        dispatch(encoder, &kernels.agg_last, [d, d / 2, 1]);
                    }
                }
            }
            // The two collapse chains, one thread group each, every step in one dispatch.
            l if l == 2 + LOGD => {
                let buffers = [
                    &w.slots,
                    &w.phat[0],
                    &w.gadget_t,
                    &w.gadget_q,
                    &w.tables,
                    &w.exps,
                    &w.inv_exps,
                    &w.phat_rows,
                ];
                for (i, buffer) in buffers.into_iter().enumerate() {
                    bind(encoder, i, buffer);
                }
                constant(encoder, 8, &trace);
                constant(encoder, 9, &crt);
                groups(encoder, &kernels.chains, [2, 1, 1], [NTT_THREADS, 1, 1]);
            }
            // The compile's stages over both limbs, then the matrix.
            l if l < 3 + 2 * LOGD => {
                let s = l - (3 + LOGD);
                let len = 2u32 << s;
                bind(encoder, 0, &w.phat[s % 2]);
                bind(encoder, 1, &w.phat[1 - s % 2]);
                constant(encoder, 2, &len);
                dispatch(encoder, &kernels.cmp_stage, [d, d / 2, 2]);
            }
            _ => {
                bind(encoder, 0, &w.phat[LOGD % 2]);
                bind(encoder, 1, &w.matrix);
                groups(
                    encoder,
                    &kernels.cmp_matrix,
                    [d / 32, d / 32, 2],
                    [32, 8, 1],
                );
            }
        }
    }
}

/// What a compile read back, and for tests the hint masks too.
pub(super) struct Compiled {
    pub(super) built: Built,
    pub(super) hints: Option<Vec<u64>>,
}

/// The working buffers kept between compiles, by table shape (rows): `None` with a memory budget, which keeps none.
pub(super) type Kept = Option<Mutex<Vec<(usize, Working)>>>;

impl Metal {
    /// Working buffers for a compile of `rows` rows: kept from an earlier compile of that shape, or made.
    fn working(&self, prep: &BuildPrep, rows: usize) -> Result<Working, String> {
        let kept = self.kept.as_ref().and_then(|kept| {
            let mut kept = lock(kept);
            let at = kept.iter().position(|(r, _)| *r == rows)?;
            Some(kept.swap_remove(at).1)
        });
        match kept {
            Some(working) => Ok(working),
            None => Working::new(&self.gpu, prep, rows),
        }
    }

    /// Keeps a compile's working buffers for the next compile of its shape, when the backend keeps them.
    fn keep(&self, rows: usize, working: Working) {
        if let Some(kept) = &self.kept {
            lock(kept).push((rows, working));
        }
    }

    /// Bytes of the working buffers kept between compiles.
    pub(super) fn kept_bytes(&self) -> u64 {
        self.kept
            .as_ref()
            .map_or(0, |kept| lock(kept).iter().map(|(_, w)| w.bytes()).sum())
    }

    /// Compiles one block on the device ([`Device::compile`]); with `hints`, also reads the hint masks back (tests).
    pub(super) fn compile_block(
        &self,
        build: &BlockBuild<'_>,
        hints: bool,
    ) -> Result<Compiled, String> {
        let start = Instant::now();
        let kernels = self.build.as_ref().map_err(Clone::clone)?;
        let (gpu, prep, rows) = (&self.gpu, build.prep, build.rows);
        if let Some(why) = lock(&gpu.lost).clone() {
            return Err(why);
        }
        if prep.rows != rows || prep.d != RING || build.cells.len() != rows * RING {
            return Err(format!(
                "block {} of a {rows}-row table came with {} cells and the tables of {} rows",
                build.index,
                build.cells.len(),
                prep.rows
            ));
        }
        build_footprint(gpu, rows)?;
        let mut timing = BuildTiming {
            rows,
            ..BuildTiming::default()
        };
        let mut w = self.working(prep, rows)?;
        let block = MetalBlock {
            rows,
            cells: gpu.buffer(rows * RING * 2, false)?,
            mats: gpu.buffer(MATRIX_BYTES as usize, false)?,
        };
        timing.buffers = ms(start);
        let at = Instant::now();
        // SAFETY: the buffer is shared and as long as the block's cells (made for this shape); no device work uses it
        // now (a kept one's compile has ended).
        unsafe { w.cells.host_mut::<u16>(build.cells.len()) }.copy_from_slice(build.cells);
        timing.upload = ms(at);
        let queue = gpu.build_queue()?;
        let at = Instant::now();
        let device = autoreleasepool(|_| {
            let command = queue
                .queue
                .as_ref()
                .expect("a queue until dropped")
                .commandBuffer()
                .ok_or("the Metal queue of the builds gave no command buffer")?;
            let encoder = command
                .computeCommandEncoder()
                .ok_or("the Metal command buffer gave no compute encoder")?;
            encode_levels(&encoder, kernels, prep, &w);
            put_block(&encoder, &self.kernels, rows, &w, &block);
            encoder.endEncoding();
            gpu.run(&command)?;
            Ok::<_, String>(device_ms(&command))
        })?;
        drop(queue);
        timing.kernels = ms(at);
        timing.device = device;
        if self.take_build_fault() {
            return Err(
                "the Metal command buffer of the block's compile failed (a test's switch)"
                    .to_string(),
            );
        }
        // A device lost while the block compiled gives no block.
        if let Some(why) = lock(&gpu.lost).clone() {
            return Err(why);
        }
        let at = Instant::now();
        let half = RING / 2;
        // SAFETY: the chains wrote the slots and the compile the matrix into these shared buffers, and the command
        // buffer has completed; each read is within the buffer (d × d words of 64 bits, 2 × d × d words of 32 bits).
        let (slots, matrix) = unsafe {
            (
                w.slots.host::<u64>(RING * RING),
                w.matrix.host::<i32>(MATRIX_WORDS),
            )
        };
        let mask = slots[..RING].to_vec();
        let other_mask = slots[half * RING..(half + 1) * RING].to_vec();
        let matrix = matrix.to_vec();
        // SAFETY: the hint kernel wrote d × d words into this shared buffer; the command buffer has completed.
        let hints = hints.then(|| unsafe { w.masks.host::<u64>(RING * RING) }.to_vec());
        timing.read_back = ms(at);
        self.keep(rows, w);
        timing.total = ms(start);
        lock(&self.timings).build(timing);
        Ok(Compiled {
            built: Built {
                mask,
                other_mask,
                matrix,
                device_ms: device,
                resident: Box::new(block),
            },
            hints,
        })
    }
}

/// Lays the block's cells (column-major) and compiled matrix (row-major) out into the block's own pair as a table holds
/// a block, with the answer kernels' layout kernels: the same layout a copy from the host gives.
fn put_block(
    encoder: &ProtocolObject<dyn MTLComputeCommandEncoder>,
    kernels: &Kernels,
    rows: usize,
    w: &Working,
    block: &MetalBlock,
) {
    let at = [rows as u32, 0, 0, 0];
    bind(encoder, 0, &w.cells);
    bind(encoder, 1, &block.cells);
    params(encoder, 2, at);
    dispatch(encoder, &kernels.put_cells, [rows, RING, 1]);
    bind(encoder, 0, &w.matrix);
    bind(encoder, 1, &block.mats);
    params(encoder, 2, at);
    dispatch(encoder, &kernels.put_matrix, [KEY_WORDS, RING, 1]);
}

/// Puts each block compiled on this device in its place in `table`: two copies on the device each (cells, matrix), all
/// in one command buffer on the answers' queue, waited for ([`Device::install`]).
pub(super) fn install(
    metal: &Metal,
    table: &MetalTable,
    blocks: &[(usize, &(dyn Any + Send + Sync))],
) -> Result<u64, String> {
    let gpu = &metal.gpu;
    let start = Instant::now();
    let mut placed = Vec::with_capacity(blocks.len());
    for &(index, copy) in blocks {
        let block = copy.downcast_ref::<MetalBlock>().ok_or_else(|| {
            format!("block {index}'s copy on the device was not made by the metal backend")
        })?;
        if index >= table.capacity || block.rows != table.rows {
            return Err(format!(
                "block {index} of {} rows does not fit table {}'s layout on the device ({} rows, {} blocks)",
                block.rows, table.number, table.rows, table.capacity
            ));
        }
        placed.push((index, block));
    }
    let cell_bytes = table.rows * RING * 2;
    let device = autoreleasepool(|_| {
        let command = gpu.command()?;
        let blit = command
            .blitCommandEncoder()
            .ok_or("the Metal command buffer gave no blit encoder")?;
        for &(index, block) in &placed {
            // SAFETY: each source is a whole buffer of the block's pair (its cells, its matrix: the lengths copied),
            // and each destination range is block `index`'s place in the table's buffers, which `index < capacity`
            // keeps inside them; the command buffer retains every buffer it references until it has run.
            unsafe {
                blit.copyFromBuffer_sourceOffset_toBuffer_destinationOffset_size(
                    &block.cells.0,
                    0,
                    &table.cells.0,
                    index * cell_bytes,
                    cell_bytes,
                );
                blit.copyFromBuffer_sourceOffset_toBuffer_destinationOffset_size(
                    &block.mats.0,
                    0,
                    &table.mats.0,
                    index * MATRIX_BYTES as usize,
                    MATRIX_BYTES as usize,
                );
            }
        }
        blit.endEncoding();
        gpu.run(&command)?;
        Ok::<_, String>(device_ms(&command))
    })?;
    lock(&metal.timings).install(InstallTiming {
        blocks: blocks.len(),
        wall: ms(start),
        device,
    });
    Ok(1)
}

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1e3
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn after_header(text: &str) -> String {
        let dashes = format!("// {}\n", "-".repeat(117));
        let (_, file) = text.split_once(&dashes).expect("the header's dashed line");
        Sha256::digest(file.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    #[test]
    fn the_build_kernels_text_is_the_benchmarks_files_after_their_headers() {
        // The SHA-256 of the benchmark's `metal/shaders/build.metal` and `build32.metal` at commit `88fe02c`.
        assert_eq!(
            after_header(BUILD),
            "8682d4d1c9a7560be22ce9b3f823941571b2c4fde045328e76e9e90f111f134d"
        );
        assert_eq!(
            after_header(BUILD32),
            "9c63e04a09e765563fd6d5f4dafe591693221e8ef49a01f11f004d7e657328e1"
        );
    }

    #[test]
    fn the_constant_tables_bytes_are_the_sections_of_the_tables() {
        for rows in [2048, 6144] {
            let prep = BuildPrep::for_rows(rows).unwrap();
            let bytes: u64 = prep
                .sections()
                .iter()
                .map(|(_, words)| (4 * words.len() as u64).max(16))
                .sum();
            assert_eq!(constant_bytes(rows), bytes, "{rows} rows");
        }
        assert_eq!(STAGE_BYTES, 352 << 20);
        assert_eq!(LEVELS, 26);
    }

    #[test]
    fn the_kernels_constants_are_laid_out_as_the_kernels_structs() {
        // `Crt32`: six and three `uint`s, then six `ulong`s from byte 40; `TraceConst`: four `uint`s and two `ulong`s.
        assert_eq!(
            (size_of::<Crt32>(), std::mem::offset_of!(Crt32, p01)),
            (88, 40)
        );
        assert_eq!(
            (
                size_of::<TraceConst>(),
                std::mem::offset_of!(TraceConst, qmask)
            ),
            (32, 16)
        );
        assert_eq!(size_of::<HintConst>(), 16);
    }
}
