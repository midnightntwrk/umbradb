//! A column block compiled on the GPU through `wgpu`: the `wgpu` backend's [`Device::compile`] and [`Device::install`].
//!
//! The kernels are the NVIDIA benchmark's block build on WebGPU ([`super::build_kernels`]): the hints, the aggregation,
//! the two collapse chains and the compile, the hint and chain kernels on workgroups of 1,024 with 32 KB of workgroup
//! memory. A device opened without those workgroups ([`super::device::block_build_limits`]), or whose shader compiler
//! refuses the kernels, compiles no block: the CPU compiles them all, as before. The kernels every table shape shares
//! are compiled when the probe opens the device, once a process; the hints' kernel, whose text holds the table's rows,
//! at the first compile of each shape.
//!
//! **Sets.** `wgpu` gives a device one queue, and a chain block's compiles come at once, one block of each of several
//! tables, each on a thread of its own (the shared layer never asks on a rayon worker). A table's two collapse chains
//! are 1,023 dependent steps each on one workgroup: compiled one after another, the chains of six tables take six times
//! as long, and a queue on Vulkan runs the submissions one after another. So the compiles are gathered as the
//! benchmark's `GpuBlockBuildSet` builds a chain block's: a compile that finds the backend's builder busy waits; the one
//! that finds it free takes every compile waiting (as many as the device binds the set's slots for: 32 under 1 GiB)
//! and runs them as one set; the next set starts when it ends. No window is waited for and no compile is held back:
//! a compile alone is a set of one.
//!
//! One compile, on its caller's thread, then in a set on the thread that took it:
//!
//! 1. Its own buffers, made on its thread: the shape's constant tables (`K`, every stage's, and `KH`, the hints'
//!    operands), the table's hint masks and read-back buffer, and the block's own pair, its cells (written from the
//!    host) and its compiled matrix.
//! 2. The set, one submission: each table's constants copied into the set's `K`, then the four stages, one compute pass
//!    each, as the benchmark encodes a set: the hints of every table; the aggregation of every table, into its slots;
//!    the chains of every table in one dispatch, two workgroups a table, side by side; the compile of every table, into
//!    its matrix. Then each table's two public masks (slots 0 and d/2 after the chains) and its compiled matrix copied
//!    into its read-back buffer. The set's own buffers ([`build_footprint`]'s working bytes, counted for each compile):
//!    the slots and the compile inputs of its tables and the buffers the stages share table after table.
//! 3. Once the set ran, each caller reads its read-back buffer: the masks and the matrix, for the host's state.
//!
//! Without a memory budget the constant tables of each shape, the tables' hint masks and read-back buffers, and the
//! set's buffers (for the most tables a set held) are kept for the next compiles; with a budget nothing is kept, so the
//! budget counts all a compile holds.
//!
//! The block's own pair is the copy left on the device ([`Built::resident`], a [`WgpuBlock`]): its cells are a block's
//! cells column-major, two a word, and its matrix the 2,048 × 4,096 `i32` words row-major, the very layouts a copy from
//! the host stages a block in. So the step that serves the block puts it in place with the copy's own kernels
//! (`upload_cells`, `upload_matrix`) reading the pair instead of buffers staged from the host, in one submission on the
//! queue, under the table's lock; the pair is freed when the shared layer drops it (`wgpu` keeps it until that
//! submission has run).
//!
//! The kernels read a block's cells for any table the answer kernels take (2,048 to 32,768 rows in steps of 2,048);
//! [`build_footprint`] refuses any other shape, and a buffer above the largest a table binds.

use super::build_kernels::{self, Kernel};
use super::device::{scoped, Gpu};
use super::table::WgpuTable;
use super::Wgpu;
#[cfg(doc)]
use crate::device::Device;
use crate::device::{BlockBuild, BuildFootprint, BuildPrep, Built, MATRIX_BYTES, MATRIX_WORDS};
use ipir_sp_client::profile::{MAX_ROWS, RING};
use std::any::Any;
use std::collections::{HashMap, VecDeque};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// log2 of the ring degree: the ring-FFT stages of the aggregation and of the compile.
const LOGD: usize = RING.trailing_zeros() as usize;

/// d × d.
const DD: u64 = (RING * RING) as u64;

/// Bytes of a table's slots in a set (d slots of d words of 64 bits), and of its hint masks.
const SLOTS_BYTES: u64 = DD * 8;

/// Bytes of a table's compile input in a set (two limbs of d × d `i32`).
const DIGITS_BYTES: u64 = 2 * DD * 4;

/// Bytes of the buffers a set's stages share table after table: the compile's second buffer (also the aggregation's
/// first 64-bit buffer), the aggregation's other 64-bit buffer and its 128-bit one.
const SHARED_BYTES: u64 = DIGITS_BYTES + DD * 8 + DD * 16;

/// Bytes of the stages' buffers a compile counts, besides its block's pair, its read-back buffer and its constant
/// tables: its hint masks, its slots, its compile input and the shared buffers (224 MiB, the benchmark's set of one
/// table). A set of n tables holds n tables' masks, slots and inputs and one set of shared buffers.
const STAGE_BYTES: u64 = SLOTS_BYTES + SLOTS_BYTES + DIGITS_BYTES + SHARED_BYTES;

/// Bytes of a table's read-back buffer: the two public masks (d words of 64 bits each) and the compiled matrix.
const READ_BACK_BYTES: u64 = 2 * (RING as u64) * 8 + MATRIX_BYTES;

/// How long a compile waits for the device before it is a failure.
const DEVICE_WAIT: Duration = Duration::from_secs(120);

/// The most compile and install timings kept for measurements.
const TIMINGS_KEPT: usize = 256;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The block build's kernels every table shape shares, and one uniform buffer a ring-FFT stage (its length).
pub(super) struct BuildPipelines {
    zero: wgpu::ComputePipeline,
    gather: wgpu::ComputePipeline,
    stage64: wgpu::ComputePipeline,
    widen: wgpu::ComputePipeline,
    last: wgpu::ComputePipeline,
    chains: wgpu::ComputePipeline,
    cmp_stage: wgpu::ComputePipeline,
    cmp_matrix: wgpu::ComputePipeline,
    lens: Vec<wgpu::Buffer>,
}

/// The device's block build: its shared kernels once compiled (or why the device compiles no block), and the hints'
/// kernel by table rows.
#[derive(Default)]
pub(super) struct BuildCache {
    shared: Mutex<Option<Result<Arc<BuildPipelines>, String>>>,
    hints: Mutex<HashMap<usize, Arc<wgpu::ComputePipeline>>>,
}

impl BuildCache {
    /// The shared kernels, compiled at the first call (once a process); why the device compiles no block, when it was
    /// opened without the build's workgroups or its compiler refused the kernels.
    pub(super) fn pipelines(&self, gpu: &Gpu) -> Result<Arc<BuildPipelines>, String> {
        gpu.build_limits.clone()?;
        lock(&self.shared)
            .get_or_insert_with(|| compile_shared(gpu).map(Arc::new))
            .clone()
    }

    /// The hints' kernel for a table of `prep`'s rows, compiled at its first use.
    fn hints(&self, gpu: &Gpu, prep: &BuildPrep) -> Result<Arc<wgpu::ComputePipeline>, String> {
        if let Some(pipeline) = lock(&self.hints).get(&prep.rows) {
            return Ok(pipeline.clone());
        }
        let kernel = Kernel::Hints;
        let pipeline = scoped(gpu, || {
            gpu.compute_pipeline(&kernel.label(), &kernel.wgsl(prep), kernel.entry())
        })
        .map_err(|e| {
            format!(
                "the hints' kernel of a {}-row table did not compile ({e})",
                prep.rows
            )
        })?;
        Ok(lock(&self.hints)
            .entry(prep.rows)
            .or_insert(Arc::new(pipeline))
            .clone())
    }
}

/// Compiles the kernels every shape shares, from a table shape's text (only the hints read the rows).
fn compile_shared(gpu: &Gpu) -> Result<BuildPipelines, String> {
    let prep = BuildPrep::for_rows(RING).map_err(|e| e.to_string())?;
    scoped(gpu, || {
        let pipeline = |kernel: Kernel| {
            gpu.compute_pipeline(&kernel.label(), &kernel.wgsl(&prep), kernel.entry())
        };
        let lens = (0..LOGD)
            .map(|s| {
                let words = [2u32 << s, 0, 0, 0];
                gpu.filled(
                    "IPIR+SP block build stage",
                    bytemuck::cast_slice(&words),
                    wgpu::BufferUsages::UNIFORM,
                )
            })
            .collect();
        BuildPipelines {
            zero: pipeline(Kernel::Zero),
            gather: pipeline(Kernel::Gather),
            stage64: pipeline(Kernel::Stage64),
            widen: pipeline(Kernel::Widen),
            last: pipeline(Kernel::Last),
            chains: pipeline(Kernel::Chains),
            cmp_stage: pipeline(Kernel::CmpStage),
            cmp_matrix: pipeline(Kernel::CmpMatrix),
            lens,
        }
    })
    .map_err(|e| format!("the block build's kernels did not compile ({e})"))
}

/// A block compiled on the device: its cells (column-major, two a word) and its compiled matrix (2,048 × 4,096 `i32`,
/// row-major), the layouts a block is staged in from the host ([`Built::resident`], put in place by [`install`]).
/// Freed when dropped.
pub struct WgpuBlock {
    rows: usize,
    cells: wgpu::Buffer,
    matrix: wgpu::Buffer,
}

/// Where one compile's time went, in milliseconds: for measurements.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct BuildTiming {
    pub rows: usize,
    /// The compiles of the set it ran in (1: alone).
    pub set: usize,
    /// Its own buffers made: the constant tables written, its hint masks, read-back buffer and block's pair.
    pub buffers: f64,
    /// The block's cells written to the device's buffer (queued; the copy runs with the set's submission).
    pub upload: f64,
    /// From its call until its set was submitted: waiting for the builder, then the set's buffers and encoding.
    pub waited: f64,
    /// From the set's submission to its completion, on the host.
    pub kernels: f64,
    /// The device's own time for the set's four stages, when the backend times its work and the device tells.
    pub device: Option<f64>,
    /// The masks and the compiled matrix read back to the host, from the mapped read-back buffer.
    pub read_back: f64,
    /// The whole compile on the device's side.
    pub total: f64,
}

/// Where one install's time went, in milliseconds: for measurements.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct InstallTiming {
    pub blocks: usize,
    /// From the first dispatch's encoding to the submission (and its completion, when waited for), on the host.
    pub wall: f64,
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

/// Words of one table's `K`: its sections as the kernels lay them out ([`build_kernels::kc_layout`]), the same for every
/// shape.
fn kc_words() -> u64 {
    let d = RING as u64;
    let steps = d - 2;
    (12 * d + 6 * d + 6 * d + 3 * steps + d + (d - steps)).div_ceil(64) * 64
}

/// Words of one table's `K` and `KH` for a table of `rows` rows ([`build_kernels::kh_words`]).
fn constant_words(rows: usize) -> u64 {
    let (d, polys) = (RING as u64, (rows / RING) as u64);
    kc_words() + 2 * 3 * polys * d
}

/// What one block's compile of a table of `rows` rows holds on the device: its working bytes while it runs (the
/// stages' buffers, its read-back buffer, its shape's constant tables and its place in the set's `K`), and the block's
/// pair until it is installed or dropped. Refused for a shape the kernels do not take, or a buffer above the largest a
/// table binds.
pub(super) fn build_footprint(gpu: &Gpu, rows: usize) -> Result<BuildFootprint, String> {
    if rows == 0 || !rows.is_multiple_of(RING) || rows > MAX_ROWS {
        return Err(format!(
            "the wgpu block build takes tables of {RING} to {MAX_ROWS} rows in steps of {RING}, not {rows}"
        ));
    }
    let cells = (rows * RING * 2) as u64;
    let largest = cells.max(DD * 16);
    if largest > gpu.binding_limit() {
        return Err(format!(
            "a block's compile of {rows} rows binds a buffer of {largest} bytes, more than the largest a table binds \
             on this device ({} bytes)",
            gpu.binding_limit()
        ));
    }
    Ok(BuildFootprint {
        working: STAGE_BYTES + READ_BACK_BYTES + 4 * (constant_words(rows) + kc_words()),
        block: cells + MATRIX_BYTES,
    })
}

/// The most compiles a set runs: as many tables' slots (and compile inputs) as one binding holds on the device.
fn most_in_a_set(gpu: &Gpu) -> usize {
    ((gpu.binding_limit() / SLOTS_BYTES) as usize).max(1)
}

/// A shape's constant tables on the device: `K` and `KH`.
pub(super) struct Constants {
    kc: wgpu::Buffer,
    kh: wgpu::Buffer,
}

impl Constants {
    fn new(gpu: &Gpu, prep: &BuildPrep) -> Self {
        let usage = wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC;
        Self {
            kc: gpu.filled(
                "IPIR+SP block build constants",
                bytemuck::cast_slice(&build_kernels::kc_words(prep)),
                usage,
            ),
            kh: gpu.filled(
                "IPIR+SP block build hint operands",
                bytemuck::cast_slice(&build_kernels::kh_words(prep)),
                usage,
            ),
        }
    }

    fn bytes(&self) -> u64 {
        self.kc.size() + self.kh.size()
    }
}

/// A compile's own working buffers: its table's hint masks and its read-back buffer.
pub(super) struct Part {
    masks: wgpu::Buffer,
    read_back: wgpu::Buffer,
}

impl Part {
    fn new(gpu: &Gpu) -> Self {
        Self {
            masks: gpu.buffer(
                "IPIR+SP block build hint masks",
                SLOTS_BYTES,
                wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            ),
            read_back: gpu.buffer(
                "IPIR+SP block build read-back",
                READ_BACK_BYTES,
                wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            ),
        }
    }

    fn bytes(&self) -> u64 {
        self.masks.size() + self.read_back.size()
    }
}

/// A set's buffers, for up to `capacity` tables: their slots, their compile inputs and their `K` one after another, and
/// the buffers the stages share table after table.
pub(super) struct SetWorking {
    capacity: usize,
    slots: wgpu::Buffer,
    digits: wgpu::Buffer,
    kc: wgpu::Buffer,
    /// The compile's second buffer, also the aggregation's first 64-bit buffer.
    phat_b: wgpu::Buffer,
    agg64: wgpu::Buffer,
    agg128: wgpu::Buffer,
}

impl SetWorking {
    fn new(gpu: &Gpu, capacity: usize) -> Self {
        let n = capacity as u64;
        let storage = wgpu::BufferUsages::STORAGE;
        Self {
            capacity,
            slots: gpu.buffer(
                "IPIR+SP block build slots",
                n * SLOTS_BYTES,
                storage | wgpu::BufferUsages::COPY_SRC,
            ),
            digits: gpu.buffer("IPIR+SP block build digits", n * DIGITS_BYTES, storage),
            kc: gpu.buffer(
                "IPIR+SP block build set constants",
                n * 4 * kc_words(),
                storage | wgpu::BufferUsages::COPY_DST,
            ),
            phat_b: gpu.buffer("IPIR+SP block build compile", DIGITS_BYTES, storage),
            agg64: gpu.buffer("IPIR+SP block build aggregation", DD * 8, storage),
            agg128: gpu.buffer("IPIR+SP block build aggregation", DD * 16, storage),
        }
    }

    fn bytes(&self) -> u64 {
        [
            &self.slots,
            &self.digits,
            &self.kc,
            &self.phat_b,
            &self.agg64,
            &self.agg128,
        ]
        .iter()
        .map(|b| b.size())
        .sum()
    }
}

/// What is kept between compiles without a memory budget: each shape's constant tables, the parts of compiles that
/// ended (one a compile under way at once; they do not depend on the shape), and the set's buffers for the most tables
/// a set held.
#[derive(Default)]
pub(super) struct Kept {
    constants: HashMap<usize, Arc<Constants>>,
    parts: Vec<Part>,
    set: Option<SetWorking>,
}

/// One compile in a set: what its caller made, and the set's outcome once it ran.
struct Job {
    missing_rows: usize,
    i64_stages: usize,
    constants: Arc<Constants>,
    hint: Arc<wgpu::ComputePipeline>,
    cells: wgpu::Buffer,
    matrix: wgpu::Buffer,
    masks: wgpu::Buffer,
    read_back: wgpu::Buffer,
    /// For tests: the hint masks copied out too.
    hint_read: Option<wgpu::Buffer>,
    ran: Mutex<Option<Result<SetRan, String>>>,
}

/// A set that ran: its submission (done), its tables, and its time.
#[derive(Clone)]
struct SetRan {
    index: wgpu::SubmissionIndex,
    tables: usize,
    /// When it was submitted.
    submitted: Instant,
    /// From its submission to its completion, on the host, in milliseconds.
    kernels: f64,
    /// The device's own time for its four stages, when timed.
    device: Option<f64>,
}

/// The builder of a backend's sets: whether a set runs, and the compiles waiting for the next.
#[derive(Default)]
pub(super) struct Builder {
    state: Mutex<BuilderState>,
    free: Condvar,
}

#[derive(Default)]
struct BuilderState {
    busy: bool,
    /// For tests only: no set starts while held.
    held: bool,
    waiting: VecDeque<Arc<Job>>,
}

impl Builder {
    /// For tests only: while `held`, no set starts (compiles wait as behind a set); let go, the next takes all waiting.
    pub(super) fn hold(&self, held: bool) {
        lock(&self.state).held = held;
        self.free.notify_all();
    }

    /// For tests only: the compiles waiting for a set.
    pub(super) fn waiting(&self) -> usize {
        lock(&self.state).waiting.len()
    }

    /// Runs `job` in a set: waits while another set runs, and when the builder is free takes the compiles waiting (its
    /// own among them, unless more wait than a set holds) and runs them as one set, or finds its own run by the thread
    /// that took it. Gives the set's outcome.
    fn run(&self, wgpu: &Wgpu, job: &Arc<Job>) -> Result<SetRan, String> {
        let mut state = lock(&self.state);
        state.waiting.push_back(job.clone());
        loop {
            if let Some(ran) = lock(&job.ran).take() {
                return ran;
            }
            if state.busy || state.held {
                state = self
                    .free
                    .wait(state)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                continue;
            }
            state.busy = true;
            let take = state.waiting.len().min(most_in_a_set(&wgpu.gpu));
            let set: Vec<Arc<Job>> = state.waiting.drain(..take).collect();
            drop(state);
            // A panic of the set is its compiles' failure, with what it said.
            let ran =
                catch_unwind(AssertUnwindSafe(|| wgpu.run_set(&set))).unwrap_or_else(|panic| {
                    let text = panic
                        .downcast_ref::<&str>()
                        .map(|s| s.to_string())
                        .or_else(|| panic.downcast_ref::<String>().cloned())
                        .unwrap_or_default();
                    Err(format!("the set's compile panicked ({text})"))
                });
            for compile in &set {
                *lock(&compile.ran) = Some(ran.clone());
            }
            state = lock(&self.state);
            state.busy = false;
            self.free.notify_all();
        }
    }
}

/// A bind group entry of a whole buffer.
fn whole(buffer: &wgpu::Buffer) -> wgpu::BufferBinding<'_> {
    wgpu::BufferBinding {
        buffer,
        offset: 0,
        size: None,
    }
}

/// A bind group entry of `bytes` of `buffer` from table `table`'s place (`table × bytes`).
fn slice(buffer: &wgpu::Buffer, table: usize, bytes: u64) -> wgpu::BufferBinding<'_> {
    wgpu::BufferBinding {
        buffer,
        offset: table as u64 * bytes,
        size: wgpu::BufferSize::new(bytes),
    }
}

/// One dispatch of a stage: its pipeline, its buffers in binding order, its workgroups.
struct Pass<'a> {
    pipeline: &'a wgpu::ComputePipeline,
    group: wgpu::BindGroup,
    workgroups: [u32; 3],
}

fn pass<'a>(
    gpu: &Gpu,
    pipeline: &'a wgpu::ComputePipeline,
    buffers: &[wgpu::BufferBinding<'_>],
    workgroups: [usize; 3],
) -> Pass<'a> {
    let layout = pipeline.get_bind_group_layout(0);
    let entries: Vec<wgpu::BindGroupEntry<'_>> = buffers
        .iter()
        .enumerate()
        .map(|(binding, buffer)| wgpu::BindGroupEntry {
            binding: binding as u32,
            resource: wgpu::BindingResource::Buffer(buffer.clone()),
        })
        .collect();
    let group = gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: None,
        layout: &layout,
        entries: &entries,
    });
    Pass {
        pipeline,
        group,
        workgroups: workgroups.map(|n| n as u32),
    }
}

/// Encodes `passes` as one compute pass, with the timestamps given.
fn encode_stage(
    encoder: &mut wgpu::CommandEncoder,
    passes: &[Pass<'_>],
    timestamp_writes: Option<wgpu::ComputePassTimestampWrites<'_>>,
) {
    let mut compute = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
        label: None,
        timestamp_writes,
    });
    for p in passes {
        compute.set_pipeline(p.pipeline);
        compute.set_bind_group(0, &p.group, &[]);
        let [x, y, z] = p.workgroups;
        compute.dispatch_workgroups(x, y, z);
    }
}

/// The four stages of a set's compiles ([`super::build_kernels`]), as the benchmark's `GpuBlockBuildSet` encodes them:
/// hints (and each compile input's rows no step writes, zeroed) table after table; aggregation table after table, into
/// each table's slots; the chains of every table in one dispatch; the compile table after table, into each matrix.
fn stages<'a>(
    gpu: &Gpu,
    kernels: &'a BuildPipelines,
    set: &'a [Arc<Job>],
    w: &SetWorking,
) -> [Vec<Pass<'a>>; 4] {
    let d = RING;
    let x = d / 256;
    let lens: Vec<wgpu::BufferBinding<'_>> = kernels.lens.iter().map(whole).collect();
    // The aggregation's 64-bit buffers: the first is the compile's second buffer.
    let agg64 = [whole(&w.phat_b), whole(&w.agg64)];
    let (mut hints, mut aggregation, mut compile) = (Vec::new(), Vec::new(), Vec::new());
    for (t, job) in set.iter().enumerate() {
        let kc = whole(&job.constants.kc);
        let slots = slice(&w.slots, t, SLOTS_BYTES);
        // The table's compile input (the digits its chains write) and the compile's second buffer.
        let phat = [slice(&w.digits, t, DIGITS_BYTES), whole(&w.phat_b)];
        let n64 = job.i64_stages;
        hints.push(pass(
            gpu,
            &job.hint,
            &[
                whole(&job.cells),
                kc.clone(),
                whole(&job.constants.kh),
                whole(&job.masks),
            ],
            [d, 1, 1],
        ));
        if job.missing_rows > 0 {
            hints.push(pass(
                gpu,
                &kernels.zero,
                &[phat[0].clone(), kc.clone()],
                [x, job.missing_rows, 2],
            ));
        }
        aggregation.push(pass(
            gpu,
            &kernels.gather,
            &[whole(&job.masks), agg64[0].clone()],
            [x, d, 1],
        ));
        for s in 0..n64 {
            aggregation.push(pass(
                gpu,
                &kernels.stage64,
                &[
                    agg64[s % 2].clone(),
                    agg64[(s + 1) % 2].clone(),
                    lens[s].clone(),
                ],
                [x, d / 2, 1],
            ));
        }
        aggregation.push(pass(
            gpu,
            &kernels.widen,
            &[agg64[n64 % 2].clone(), whole(&w.agg128), lens[n64].clone()],
            [x, d / 2, 1],
        ));
        aggregation.push(pass(
            gpu,
            &kernels.last,
            &[whole(&w.agg128), slots, kc],
            [x, d / 2, 1],
        ));
        for s in 0..LOGD {
            compile.push(pass(
                gpu,
                &kernels.cmp_stage,
                &[
                    phat[s % 2].clone(),
                    phat[(s + 1) % 2].clone(),
                    lens[s].clone(),
                ],
                [x, d / 2, 2],
            ));
        }
        compile.push(pass(
            gpu,
            &kernels.cmp_matrix,
            &[phat[LOGD % 2].clone(), whole(&job.matrix)],
            [d / 32, d / 32, 2],
        ));
    }
    // The two chains of every table, a workgroup each, every step in one dispatch.
    let chains = vec![pass(
        gpu,
        &kernels.chains,
        &[whole(&w.slots), whole(&w.digits), whole(&w.kc)],
        [2 * set.len(), 1, 1],
    )];
    [hints, aggregation, chains, compile]
}

/// Maps `buffer` for reading once submission `index` has run, and hands its mapped bytes to `read`.
fn read_mapped<T>(
    gpu: &Gpu,
    buffer: &wgpu::Buffer,
    index: wgpu::SubmissionIndex,
    read: impl FnOnce(&[u8]) -> T,
) -> Result<T, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    scoped(gpu, || {
        buffer.map_async(wgpu::MapMode::Read, .., move |result| {
            let _ = tx.send(result);
        })
    })?;
    wait_for(gpu, Some(index))?;
    let mapped = match rx.try_recv() {
        Ok(result) => result,
        Err(_) => {
            wait_for(gpu, None)?;
            rx.recv_timeout(DEVICE_WAIT)
                .map_err(|_| "the device did not hand back a compile's read-back".to_string())?
        }
    };
    mapped.map_err(|e| format!("reading a compile back: {e}"))?;
    gpu.check_lost()?;
    let value = {
        let range = buffer
            .get_mapped_range(..)
            .map_err(|e| format!("reading a compile back: {e}"))?;
        read(&range)
    };
    buffer.unmap();
    Ok(value)
}

/// Waits until the device has run submission `index` (or all, without one).
fn wait_for(gpu: &Gpu, index: Option<wgpu::SubmissionIndex>) -> Result<(), String> {
    gpu.device
        .poll(wgpu::PollType::Wait {
            submission_index: index,
            timeout: Some(DEVICE_WAIT),
        })
        .map(drop)
        .map_err(|e| format!("waiting for the device: {e}"))
}

/// `bytes` as little-endian words of `T`.
fn words_of<T: bytemuck::Pod>(bytes: &[u8]) -> Vec<T> {
    match bytemuck::try_cast_slice::<u8, T>(bytes) {
        Ok(words) => words.to_vec(),
        Err(_) => bytes
            .chunks_exact(size_of::<T>())
            .map(bytemuck::pod_read_unaligned)
            .collect(),
    }
}

/// 2,048 words of 54 bits as the kernels hold them, (low, high) `u32` pairs, as `u64`.
fn mask_words(bytes: &[u8]) -> Vec<u64> {
    words_of::<u32>(bytes)
        .chunks_exact(2)
        .map(|w| u64::from(w[0]) | (u64::from(w[1]) << 32))
        .collect()
}

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1e3
}

/// What a compile read back, and for tests the hint masks too.
pub(super) struct Compiled {
    pub(super) built: Built,
    pub(super) hints: Option<Vec<u64>>,
}

impl Wgpu {
    /// The constant tables of `prep`'s shape on the device: kept from an earlier compile, or made.
    fn constants(&self, prep: &BuildPrep) -> Arc<Constants> {
        if let Some(kept) = &self.kept {
            if let Some(constants) = lock(kept).constants.get(&prep.rows) {
                return constants.clone();
            }
        }
        let constants = Arc::new(Constants::new(&self.gpu, prep));
        if let Some(kept) = &self.kept {
            lock(kept)
                .constants
                .entry(prep.rows)
                .or_insert(constants.clone());
        }
        constants
    }

    /// A compile's part: kept from an earlier compile, or made.
    fn part(&self) -> Part {
        let kept = self.kept.as_ref().and_then(|kept| lock(kept).parts.pop());
        kept.unwrap_or_else(|| Part::new(&self.gpu))
    }

    /// A set's buffers for `tables` tables: those kept, if they hold as many, or made.
    fn set_working(&self, tables: usize) -> SetWorking {
        let kept = self
            .kept
            .as_ref()
            .and_then(|kept| lock(kept).set.take())
            .filter(|w| w.capacity >= tables);
        kept.unwrap_or_else(|| SetWorking::new(&self.gpu, tables))
    }

    /// Keeps a compile's part, or a set's buffers (the larger), for the next, when the backend keeps them.
    fn keep(&self, part: Option<Part>, set: Option<SetWorking>) {
        if let Some(kept) = &self.kept {
            let mut kept = lock(kept);
            kept.parts.extend(part);
            if let Some(set) = set {
                if kept.set.as_ref().is_none_or(|k| k.capacity < set.capacity) {
                    kept.set = Some(set);
                }
            }
        }
    }

    /// Bytes kept between compiles: constant tables, parts, a set's buffers.
    pub(super) fn kept_bytes(&self) -> u64 {
        self.kept.as_ref().map_or(0, |kept| {
            let kept = lock(kept);
            kept.constants.values().map(|c| c.bytes()).sum::<u64>()
                + kept.parts.iter().map(Part::bytes).sum::<u64>()
                + kept.set.as_ref().map_or(0, SetWorking::bytes)
        })
    }

    /// Runs a set of compiles: its buffers, its one submission, waited for; the time it took (the stages' own, when
    /// timed). Each compile's read-back is its caller's.
    fn run_set(&self, set: &[Arc<Job>]) -> Result<SetRan, String> {
        let gpu = &self.gpu;
        let kernels = self.build.as_ref().map_err(Clone::clone)?;
        gpu.check_lost()?;
        let timed = self.timing && gpu.timestamps;
        let w = scoped(gpu, || self.set_working(set.len()))?;
        let kc_bytes = 4 * kc_words();
        let (index, stamps, submitted) = scoped(gpu, || {
            let mut encoder = gpu.device.create_command_encoder(&Default::default());
            for (t, job) in set.iter().enumerate() {
                encoder.copy_buffer_to_buffer(
                    &job.constants.kc,
                    0,
                    &w.kc,
                    t as u64 * kc_bytes,
                    kc_bytes,
                );
            }
            let query_set = timed.then(|| {
                gpu.device.create_query_set(&wgpu::QuerySetDescriptor {
                    label: Some("IPIR+SP block build time"),
                    ty: wgpu::QueryType::Timestamp,
                    count: 2,
                })
            });
            let stamp = |begin: Option<u32>, end: Option<u32>| {
                query_set
                    .as_ref()
                    .map(|query_set| wgpu::ComputePassTimestampWrites {
                        query_set,
                        beginning_of_pass_write_index: begin,
                        end_of_pass_write_index: end,
                    })
            };
            let passes = stages(gpu, kernels, set, &w);
            for (i, stage) in passes.iter().enumerate() {
                let writes = match i {
                    0 => stamp(Some(0), None),
                    3 => stamp(None, Some(1)),
                    _ => None,
                };
                encode_stage(&mut encoder, stage, writes);
            }
            let row = (RING * 8) as u64;
            for (t, job) in set.iter().enumerate() {
                let at = t as u64 * SLOTS_BYTES;
                encoder.copy_buffer_to_buffer(&w.slots, at, &job.read_back, 0, row);
                let other = at + (RING / 2) as u64 * row;
                encoder.copy_buffer_to_buffer(&w.slots, other, &job.read_back, row, row);
                encoder.copy_buffer_to_buffer(
                    &job.matrix,
                    0,
                    &job.read_back,
                    2 * row,
                    MATRIX_BYTES,
                );
                if let Some(read) = &job.hint_read {
                    encoder.copy_buffer_to_buffer(&job.masks, 0, read, 0, SLOTS_BYTES);
                }
            }
            let stamps = query_set.as_ref().map(|query_set| {
                let resolved = gpu.buffer(
                    "IPIR+SP block build time",
                    16,
                    wgpu::BufferUsages::QUERY_RESOLVE | wgpu::BufferUsages::COPY_SRC,
                );
                let read = gpu.buffer(
                    "IPIR+SP block build time read-back",
                    16,
                    wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                );
                encoder.resolve_query_set(query_set, 0..2, &resolved, 0);
                encoder.copy_buffer_to_buffer(&resolved, 0, &read, 0, 16);
                read
            });
            let submitted = Instant::now();
            (gpu.queue.submit([encoder.finish()]), stamps, submitted)
        })?;
        wait_for(gpu, Some(index.clone()))?;
        gpu.check_lost()?;
        let kernels_ms = ms(submitted);
        let device = match stamps {
            Some(read) => {
                let period = f64::from(gpu.queue.get_timestamp_period());
                let ticks: Vec<u64> = read_mapped(gpu, &read, index.clone(), words_of::<u64>)?;
                (ticks[0] != 0 && ticks[1] > ticks[0])
                    .then(|| (ticks[1] - ticks[0]) as f64 * period / 1e6)
            }
            None => None,
        };
        // The set's buffers are free once it ran: the callers read their own read-back buffers.
        self.keep(None, Some(w));
        Ok(SetRan {
            index,
            tables: set.len(),
            submitted,
            kernels: kernels_ms,
            device,
        })
    }

    /// Compiles one block on the device in a set ([`Device::compile`]); with `hints`, also reads the hint masks back
    /// (tests).
    pub(super) fn compile_block(
        &self,
        build: &BlockBuild<'_>,
        hints: bool,
    ) -> Result<Compiled, String> {
        let start = Instant::now();
        self.build.as_ref().map_err(Clone::clone)?;
        let (gpu, prep, rows) = (&self.gpu, build.prep, build.rows);
        gpu.check_lost()?;
        if prep.rows != rows || prep.d != RING || build.cells.len() != rows * RING {
            return Err(format!(
                "block {} of a {rows}-row table came with {} cells and the tables of {} rows",
                build.index,
                build.cells.len(),
                prep.rows
            ));
        }
        build_footprint(gpu, rows)?;
        let hint = gpu.build.hints(gpu, prep)?;
        let mut timing = BuildTiming {
            rows,
            ..BuildTiming::default()
        };
        // What the compile makes on its thread, inside one error scope: a buffer the device refuses fails the compile.
        let (constants, part, block, hint_read) = scoped(gpu, || {
            let constants = self.constants(prep);
            let part = self.part();
            let block = WgpuBlock {
                rows,
                cells: gpu.buffer(
                    "IPIR+SP block cells",
                    (rows * RING * 2) as u64,
                    wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                ),
                matrix: gpu.buffer(
                    "IPIR+SP block matrix",
                    MATRIX_BYTES,
                    wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
                ),
            };
            let hint_read = hints.then(|| {
                gpu.buffer(
                    "IPIR+SP block build hint masks read-back",
                    SLOTS_BYTES,
                    wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                )
            });
            (constants, part, block, hint_read)
        })?;
        timing.buffers = ms(start);
        let at = Instant::now();
        // Written before the set's submission, whichever thread submits it.
        gpu.queue
            .write_buffer(&block.cells, 0, bytemuck::cast_slice(build.cells));
        timing.upload = ms(at);
        let job = Arc::new(Job {
            missing_rows: prep.missing_rows.len(),
            i64_stages: prep.i64_stages as usize,
            constants,
            hint,
            cells: block.cells.clone(),
            matrix: block.matrix.clone(),
            masks: part.masks.clone(),
            read_back: part.read_back.clone(),
            hint_read: hint_read.clone(),
            ran: Mutex::new(None),
        });
        let called = Instant::now();
        let ran = self.builder.run(self, &job)?;
        timing.waited = ran.submitted.duration_since(called).as_secs_f64() * 1e3;
        (timing.set, timing.kernels, timing.device) = (ran.tables, ran.kernels, ran.device);
        let at = Instant::now();
        let (mask, other_mask, matrix) =
            read_mapped(gpu, &part.read_back, ran.index.clone(), |bytes| {
                let row = RING * 8;
                (
                    mask_words(&bytes[..row]),
                    mask_words(&bytes[row..2 * row]),
                    words_of::<i32>(&bytes[2 * row..2 * row + MATRIX_BYTES as usize]),
                )
            })?;
        timing.read_back = ms(at);
        let hints = match &hint_read {
            Some(buffer) => Some(read_mapped(gpu, buffer, ran.index, mask_words)?),
            None => None,
        };
        if self.take_build_fault() {
            return Err(
                "the wgpu submission of the block's compile failed (a test's switch)".to_string(),
            );
        }
        debug_assert_eq!(matrix.len(), MATRIX_WORDS);
        self.keep(Some(part), None);
        timing.total = ms(start);
        lock(&self.timings).build(timing);
        Ok(Compiled {
            built: Built {
                mask,
                other_mask,
                matrix,
                device_ms: ran.device,
                resident: Box::new(block),
            },
            hints,
        })
    }
}

/// Puts each block compiled on this device in its place in `table` with the copy's kernels reading the block's pair, all
/// in one submission on the queue, waited for with `wait` ([`Device::install`]).
pub(super) fn install(
    wgpu: &Wgpu,
    table: &WgpuTable,
    blocks: &[(usize, &(dyn Any + Send + Sync))],
    wait: bool,
) -> Result<u64, String> {
    let start = Instant::now();
    let mut placed = Vec::with_capacity(blocks.len());
    for &(index, copy) in blocks {
        let block = copy.downcast_ref::<WgpuBlock>().ok_or_else(|| {
            format!("block {index}'s copy on the device was not made by the wgpu backend")
        })?;
        if index >= table.layout.capacity || block.rows != table.layout.rows {
            return Err(format!(
                "block {index} of {} rows does not fit table {}'s layout on the device ({} rows, {} blocks)",
                block.rows, table.number, table.layout.rows, table.layout.capacity
            ));
        }
        placed.push((index, &block.cells, &block.matrix));
    }
    let submission = table.install(&wgpu.gpu, &wgpu.pipelines, &placed)?;
    if wait {
        table.wait_for(&wgpu.gpu, submission)?;
    }
    lock(&wgpu.timings).install(InstallTiming {
        blocks: blocks.len(),
        wall: ms(start),
    });
    Ok(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_constant_words_are_the_kernels_sections() {
        for rows in [2048, 6144, 32_768] {
            let prep = BuildPrep::for_rows(rows).unwrap();
            let kc = build_kernels::kc_words(&prep).len();
            assert_eq!(kc_words(), kc as u64, "{rows} rows");
            let words = kc + build_kernels::kh_words(&prep).len();
            assert_eq!(constant_words(rows), words as u64, "{rows} rows");
        }
        assert_eq!(STAGE_BYTES, 224 << 20);
        assert_eq!(SHARED_BYTES, 128 << 20);
        assert_eq!(READ_BACK_BYTES, (32 << 20) + 32 * 1024);
    }
}
