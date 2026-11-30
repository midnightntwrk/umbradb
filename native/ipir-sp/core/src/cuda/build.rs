//! A column block compiled on the card: the NVIDIA benchmark's CUDA block build (`cuda_build.cu`), its kernels
//! launched as the benchmark's `CudaBuilder::build_fused` launches them, from the block's cells to its hint masks, its
//! two public masks and its compiled matrix, word for word the CPU's compile.
//!
//! Each compile runs on a stream of its own, apart from the answers' stream and from the copies' stream, taken from
//! the process's idle build streams (one is made when none is idle), so the compiles of several tables run on the card
//! side by side, as the benchmark's `launch_many` runs several tables' chains in one launch. A compile allocates its
//! buffers on that stream and holds nothing on the card between compiles: the constant tables of its table's shape
//! (made once a shape on the host, `device::prep`), the block's cells, the working buffers of the four stages (the
//! hint masks, the two aggregation buffers in 64 bits and the one in 128, the slots, the two buffers of the compile's
//! transform) and the compiled matrix; [`footprint`] gives their bytes. It waits for its stream after the uploads,
//! after the kernels and after the read-back of the two masks and the matrix, then frees the working buffers, and
//! keeps the cells and the matrix on the card ([`CudaBlock`]) for the install.
//!
//! The two masks and the matrix are read back into page-locked host memory that each build stream keeps (32 MiB and
//! 32 KiB, made at the stream's first compile), then copied into the block's own memory on the compile's thread. On
//! the RTX 2060 the card writes 32 MiB there in 2.5 ms; into memory the process has not touched yet, the driver faults
//! its pages in on the copy's way and takes about 18 ms, and six compiles reading back at once that way took 152 ms
//! (they wait for one another in the driver), against 15 ms into page-locked memory.
//!
//! The install puts each block's cells and matrix in place in its table with the fetch's layout kernels, on the copies'
//! stream (as a copy from the host), and waits for that stream before it returns: the shared layer frees the block's
//! buffers once the install returns, on the stream that compiled it, and with cudarc's event tracking off nothing else
//! orders that free after the copies' stream's reads.

use super::{function, gone, lock, mib, refused_module, said, Cuda, CudaTable, Gpu, THREADS};
use crate::device::rns32::D;
use crate::device::{BlockBuild, BuildFootprint, BuildPrep, Built, KEY_WORDS, MATRIX_WORDS};
use cudarc::driver::{
    CudaFunction, CudaSlice, CudaStream, DevicePtr, DeviceRepr, LaunchArgs, LaunchConfig,
    PushKernelArg,
};
use cudarc::nvrtc::{compile_ptx, CompileError};
use ipir_sp_client::profile::RING;
use std::any::Any;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The kernels' text: the benchmark's `cuda_build.cu` under a header that states its origin.
const SOURCE: &str = include_str!("cuda_build.cu");
/// log2 of the ring degree, which the kernels are compiled for.
const LOGD: u32 = D.trailing_zeros();
/// Words of a d × d array.
const DD: usize = D * D;
/// Steps of each collapse chain: d/2 - 1.
const STEPS: usize = D / 2 - 1;
/// Aggregation stages exact in 64 bits: all but the last two, as [`BuildPrep::new`] requires of a shape.
const I64_STAGES: u32 = LOGD - 2;

/// The compiled build kernels.
pub(super) struct BuildKernels {
    hint: CudaFunction,
    agg_gather: CudaFunction,
    agg_stage64: CudaFunction,
    agg_widen: CudaFunction,
    agg_stage128: CudaFunction,
    agg_last: CudaFunction,
    zero_rows: CudaFunction,
    chains: CudaFunction,
    cmp_stage: CudaFunction,
    cmp_matrix: CudaFunction,
}

impl BuildKernels {
    /// The kernels for d = 2,048, compiled to PTX by NVRTC and loaded by the driver: one module. Every barrier is a
    /// block-wide one (`WARP_SYNC 0`, the benchmark's default).
    pub(super) fn compile(gpu: &Gpu) -> Result<Self, String> {
        let text = format!("#define D {D}\n#define LOGD {LOGD}\n#define WARP_SYNC 0\n{SOURCE}");
        let ptx = compile_ptx(text).map_err(|e| {
            let why = match &e {
                CompileError::CompileError { nvrtc, log, .. } => {
                    format!("{nvrtc:?}: {}", log.to_string_lossy().trim())
                }
                other => format!("{other:?}"),
            };
            format!("NVRTC refused the block build's kernels: {why}")
        })?;
        let module = gpu.ctx.load_module(ptx).map_err(|e| {
            let why = refused_module(&e, gpu.driver, gpu.nvrtc);
            if gone(e.0) {
                lock(&gpu.lost).get_or_insert_with(|| format!("the device was lost ({why})"));
            }
            why
        })?;
        let f = |name: &str| function(&module, name);
        Ok(BuildKernels {
            hint: f("hint_columns32")?,
            agg_gather: f("agg_gather")?,
            agg_stage64: f("agg_stage64")?,
            agg_widen: f("agg_stage_widen")?,
            agg_stage128: f("agg_stage128")?,
            agg_last: f("agg_stage_last")?,
            zero_rows: f("zero_rows")?,
            chains: f("trace_chains32")?,
            cmp_stage: f("cmp_stage")?,
            cmp_matrix: f("cmp_matrix")?,
        })
    }
}

/// Garner's CRT constants of the three primes, as the kernels' `Crt32`.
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
    _pad: u32,
    p01: u64,
    prod_lo: u64,
    prod_hi: u64,
    half_lo: u64,
    half_hi: u64,
    qmask: u64,
}

// SAFETY: `repr(C)` of integers only, with its padding a named field, so every byte is set and the layout is the
// kernels' `Crt32` (nine u32, four bytes of padding, six u64), which the kernels take by value.
unsafe impl DeviceRepr for Crt32 {}

impl Crt32 {
    fn of(prep: &BuildPrep) -> Self {
        let c = &prep.crt;
        let half = c.product / 2;
        Crt32 {
            p: c.p,
            inv01: c.inv01,
            inv01q: c.inv01q,
            inv012: c.inv012,
            inv012q: c.inv012q,
            p0_mod_p2: c.p0_mod_p2,
            p0_mod_p2q: c.p0_mod_p2q,
            _pad: 0,
            p01: c.p01,
            prod_lo: c.product as u64,
            prod_hi: (c.product >> 64) as u64,
            half_lo: half as u64,
            half_hi: (half >> 64) as u64,
            qmask: prep.q - 1,
        }
    }
}

/// Words of the constant tables a compile of a `rows`-row block uploads: the primes' transforms (3 × 4 × d), the query
/// masks prepared and their quotients (2 × 3 × `rows / d` × d), the gadget masks prepared and their quotients (2 × 3 × 2
/// × d), the exponents, their inverses and the compile input's rows (3 × 2 × `STEPS`), the slot of each row (d) and the
/// rows no step writes (d − 2 × `STEPS`).
pub(super) fn constant_words(rows: usize) -> usize {
    let polys = rows / D;
    12 * D + 6 * polys * D + 12 * D + 6 * STEPS + D + (D - 2 * STEPS)
}

/// What one block's compile of a `rows`-row table holds on the card. `working`, from its start to its end: the constant
/// tables and the chains' table of addresses, the hint masks (d × d u64), the aggregation's two 64-bit buffers (d × d
/// each) and its 128-bit one (2 × d × d u64; the profile's one 128-bit stage before the last needs no second), the
/// slots (d × d u64) and the two buffers of the compile's transform (2 × d × d i32 each): 256 MiB and the tables.
/// `block`, from the compile until the block is installed or dropped: its cells (`rows` × d u16) and its compiled
/// matrix (d × 2d i32, 32 MiB).
pub fn footprint(rows: usize) -> BuildFootprint {
    let tables = (constant_words(rows) * 4 + 8 * 8) as u64;
    let agg128 = (2 * DD + 1) * 8;
    let working = (DD * 8 + 2 * DD * 8 + agg128 + DD * 8 + 2 * (2 * DD * 4)) as u64;
    BuildFootprint {
        working: tables + working,
        block: (rows * D * 2 + MATRIX_WORDS * 4) as u64,
    }
}

/// A block compiled on the card and not installed yet: its cells (column-major, `rows` × d) and its compiled matrix (d
/// rows of 2d words), the layouts a copy from the host takes, freed when dropped (on the stream that compiled it).
pub struct CudaBlock {
    rows: usize,
    cells: CudaSlice<u16>,
    matrix: CudaSlice<i32>,
}

/// Where a compile's time went, for measurements: each part waited for before the next starts.
#[doc(hidden)]
#[derive(Clone, Copy, Debug, Default)]
pub struct CompileTimes {
    /// Allocating the compile's buffers on the card.
    pub allocate: Duration,
    /// The constant tables and the block's cells copied to the card.
    pub upload: Duration,
    /// The kernels' launches and their run, on the host's clock.
    pub kernels: Duration,
    /// The kernels' run on the card's clock (CUDA events).
    pub device_ms: f64,
    /// The two masks and the compiled matrix read back to the host.
    pub read_back: Duration,
    /// The whole compile, freeing the working buffers included.
    pub total: Duration,
}

/// A compile with its times and, when asked, the hint masks (d words a column, column after column).
#[doc(hidden)]
pub struct Traced {
    pub built: Built,
    pub times: CompileTimes,
    pub hint_masks: Option<Vec<u64>>,
}

/// Words of a build stream's page-locked staging: both masks (u64), then the matrix (i32, counted in u64 words).
const STAGING_WORDS: usize = 2 * D + MATRIX_WORDS / 2;

/// Page-locked host memory a compile reads its block's two masks and matrix back into, kept with its build stream.
pub(super) struct Staging {
    words: *mut u64,
}

// SAFETY: the memory is the process's, owned by this value alone, and only the compile that holds its build stream
// reads or writes it (a stream and its staging go to one compile at a time).
unsafe impl Send for Staging {}
// SAFETY: as above; `&Staging` gives no access to the memory.
unsafe impl Sync for Staging {}

impl Staging {
    fn new(gpu: &Gpu) -> Result<Self, String> {
        let bytes = STAGING_WORDS * 8;
        let words = gpu
            .ctx
            .bind_to_thread()
            // SAFETY: asks the driver for `bytes` of page-locked host memory (no flag: cached, mapped for this context
            // only), which it returns page-aligned or not at all.
            .and_then(|()| unsafe { cudarc::driver::result::malloc_host(bytes, 0) })
            .map_err(|e| {
                format!(
                    "the driver gave no page-locked host memory of {bytes} bytes for a block's read-back: {}",
                    said(&e)
                )
            })? as *mut u64;
        // SAFETY: `words` points to `bytes` writable bytes the driver just gave; zeroed once so that every later view
        // of them reads initialised words.
        unsafe { words.write_bytes(0, STAGING_WORDS) };
        Ok(Staging { words })
    }

    /// The masks' part (2 × d words: the first mask, then the second) and the matrix's.
    fn parts(&mut self) -> (&mut [u64], &mut [i32]) {
        // SAFETY: the memory holds `STAGING_WORDS` initialised u64 words, page-aligned (so aligned for u64 and i32),
        // owned by this value and borrowed mutably here once; the two parts do not overlap, the matrix's being the
        // `MATRIX_WORDS` i32 after the masks' `2 × D` u64.
        unsafe {
            (
                std::slice::from_raw_parts_mut(self.words, 2 * D),
                std::slice::from_raw_parts_mut(self.words.add(2 * D) as *mut i32, MATRIX_WORDS),
            )
        }
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        // SAFETY: the memory came from `malloc_host` and is freed once; no copy into it is under way (a compile waits
        // for its stream before it gives the stream and its staging back, and only a dropped pool drops a staging).
        let _ = unsafe { cudarc::driver::result::free_host(self.words as _) };
    }
}

/// A build stream and its staging, idle in the process's pool or held by one compile.
pub(super) struct Lane {
    stream: Arc<CudaStream>,
    staging: Option<Staging>,
}

/// A lane held by a compile, given back to the idle ones when dropped.
struct HeldLane<'a> {
    gpu: &'a Gpu,
    lane: Option<Lane>,
}

impl Drop for HeldLane<'_> {
    fn drop(&mut self) {
        if let Some(lane) = self.lane.take() {
            lock(&self.gpu.build_streams).push(lane);
        }
    }
}

impl HeldLane<'_> {
    fn lane(&mut self) -> &mut Lane {
        self.lane.as_mut().expect("a held lane")
    }
}

impl Gpu {
    /// An idle build stream with its staging, or a new stream.
    fn build_lane(&self) -> Result<HeldLane<'_>, String> {
        let idle = lock(&self.build_streams).pop();
        let lane = match idle {
            Some(lane) => lane,
            None => Lane {
                stream: self.ctx.new_stream().map_err(|e| {
                    self.failed("the CUDA device gave no stream for a block's compile", e)
                })?,
                staging: None,
            },
        };
        Ok(HeldLane {
            gpu: self,
            lane: Some(lane),
        })
    }
}

/// The constant tables of a shape on the card, from [`BuildPrep`].
struct Tables {
    tables: CudaSlice<u32>,
    hint_t: CudaSlice<u32>,
    hint_q: CudaSlice<u32>,
    slot_of_row: CudaSlice<u32>,
    missing_rows: CudaSlice<u32>,
    /// The chain kernel's table of this compile's buffers (`ChainTable`: eight addresses).
    chain_table: CudaSlice<u64>,
    /// The tables the chain kernel reads through `chain_table` alone (the gadget masks prepared and their quotients,
    /// the exponents, their inverses, the compile input's rows): kept until the compile ends.
    _chained: [CudaSlice<u32>; 5],
}

/// The working buffers of one compile, besides its block's.
struct Working {
    masks: CudaSlice<u64>,
    agg64_a: CudaSlice<i64>,
    agg64_b: CudaSlice<i64>,
    agg128_a: CudaSlice<u64>,
    agg128_b: CudaSlice<u64>,
    slots: CudaSlice<u64>,
    phat_a: CudaSlice<i32>,
    phat_b: CudaSlice<i32>,
}

/// The values the kernels take besides buffers.
struct Params {
    rows: u32,
    polys: u32,
    bits: u32,
    dropped: u32,
    steps: u32,
    qmask: u64,
    crt: Crt32,
    missing: u32,
}

/// A launch of `blocks` (x, y, z) of `threads` (x, y, z).
fn launch_grid(blocks: (u32, u32, u32), threads: (u32, u32, u32)) -> LaunchConfig {
    LaunchConfig {
        grid_dim: blocks,
        block_dim: threads,
        shared_mem_bytes: 0,
    }
}

impl Cuda {
    /// A launch of `kernel` on `stream` with `args`, the kernel's in order.
    fn launch_build<'a>(
        &self,
        stream: &'a Arc<CudaStream>,
        kernel: &'a CudaFunction,
        config: LaunchConfig,
        args: impl FnOnce(&mut LaunchArgs<'a>),
    ) -> Result<(), String> {
        let mut launch = stream.launch_builder(kernel);
        args(&mut launch);
        // SAFETY: each caller passes the kernel's arguments in its order and with its types (buffers as device
        // pointers, the rest as the kernels' u32, u64 and `Crt32`), and every buffer is as long as the kernel indexes
        // for this grid (`footprint`'s sizes, the kernels' parameter comments): d × d words a stage buffer, 2 × d × d
        // for a 128-bit one and the compile's, `rows` × d cells, the shape's tables as `BuildPrep` makes them.
        unsafe { launch.launch(config) }.map(drop).map_err(|e| {
            self.gpu
                .failed("a kernel of a block's compile was not launched", e)
        })
    }

    /// The build's levels as the benchmark's `CudaBuilder::launch_level` launches them, all on `stream`: the hints
    /// (and the compile input's rows no step writes set to zero), the aggregation's gather and its stages, both
    /// chains in one launch, the compile's stages and the matrix.
    fn launch_levels(
        &self,
        stream: &Arc<CudaStream>,
        p: &Params,
        t: &Tables,
        w: &Working,
        cells: &CudaSlice<u16>,
        matrix: &CudaSlice<i32>,
    ) -> Result<(), String> {
        let k = &self.build;
        let d = D as u32;
        let logd = LOGD as usize;
        let n64 = I64_STAGES as usize;
        // Blocks of 256 threads along a row: a grid of (d, y, z) threads.
        let rows_of = |y: u32, z: u32| launch_grid((d / THREADS, y, z), (THREADS, 1, 1));
        // 1. Hints: one block of d/2 threads a column.
        self.launch_build(
            stream,
            &k.hint,
            launch_grid((d, 1, 1), (d / 2, 1, 1)),
            |a| {
                a.arg(cells)
                    .arg(&t.hint_t)
                    .arg(&t.hint_q)
                    .arg(&t.tables)
                    .arg(&w.masks)
                    .arg(&p.rows)
                    .arg(&p.polys)
                    .arg(&p.crt);
            },
        )?;
        if p.missing > 0 {
            self.launch_build(stream, &k.zero_rows, rows_of(p.missing, 2), |a| {
                a.arg(&w.phat_a).arg(&t.missing_rows);
            })?;
        }
        // 2. Aggregation: the gather, then its stages; the 64-bit ones ping-pong between two buffers, the 128-bit ones
        //    before the last between two more, and the last writes each row to its slot.
        self.launch_build(stream, &k.agg_gather, rows_of(d, 1), |a| {
            a.arg(&w.masks).arg(&w.agg64_a);
        })?;
        let agg64 = |st: usize| {
            if st.is_multiple_of(2) {
                (&w.agg64_a, &w.agg64_b)
            } else {
                (&w.agg64_b, &w.agg64_a)
            }
        };
        for st in 0..logd {
            let len = 2u32 << st;
            if st < n64 {
                let (src, dst) = agg64(st);
                self.launch_build(stream, &k.agg_stage64, rows_of(d / 2, 1), |a| {
                    a.arg(src).arg(dst).arg(&len);
                })?;
            } else if st == n64 {
                let src = agg64(st).0;
                self.launch_build(stream, &k.agg_widen, rows_of(d / 2, 1), |a| {
                    a.arg(src).arg(&w.agg128_a).arg(&len);
                })?;
            } else {
                let (src, dst) = if !(st - n64).is_multiple_of(2) {
                    (&w.agg128_a, &w.agg128_b)
                } else {
                    (&w.agg128_b, &w.agg128_a)
                };
                if st + 1 < logd {
                    self.launch_build(stream, &k.agg_stage128, rows_of(d / 2, 1), |a| {
                        a.arg(src).arg(dst).arg(&len);
                    })?;
                } else {
                    self.launch_build(stream, &k.agg_last, rows_of(d / 2, 1), |a| {
                        a.arg(src).arg(&w.slots).arg(&t.slot_of_row).arg(&p.qmask);
                    })?;
                }
            }
        }
        // 3. Both chains of this block in one launch: two blocks of d/2 threads.
        self.launch_build(
            stream,
            &k.chains,
            launch_grid((2, 1, 1), (d / 2, 1, 1)),
            |a| {
                a.arg(&t.chain_table)
                    .arg(&p.bits)
                    .arg(&p.dropped)
                    .arg(&p.steps)
                    .arg(&p.qmask)
                    .arg(&p.crt);
            },
        )?;
        // 4. The compile's transform, both limbs at once, ping-ponging from the chains' digits; then the matrix.
        for st in 0..logd {
            let len = 2u32 << st;
            let (src, dst) = if st.is_multiple_of(2) {
                (&w.phat_a, &w.phat_b)
            } else {
                (&w.phat_b, &w.phat_a)
            };
            self.launch_build(stream, &k.cmp_stage, rows_of(d / 2, 2), |a| {
                a.arg(src).arg(dst).arg(&len);
            })?;
        }
        let src = if logd.is_multiple_of(2) {
            &w.phat_a
        } else {
            &w.phat_b
        };
        self.launch_build(
            stream,
            &k.cmp_matrix,
            launch_grid((d / 32, d / 32, 2), (32, 8, 1)),
            |a| {
                a.arg(src).arg(matrix);
            },
        )
    }

    /// Compiles one block on the card ([`crate::device::Device::compile`]) and says where its time went; with
    /// `hint_masks`, also reads the hint masks back (for checks).
    #[doc(hidden)]
    pub fn compile_traced(
        &self,
        build: &BlockBuild<'_>,
        hint_masks: bool,
    ) -> Result<Traced, String> {
        let start = Instant::now();
        let (gpu, prep, rows) = (&*self.gpu, build.prep, build.rows);
        if rows != prep.rows || build.cells.len() != rows * D {
            return Err(format!(
                "block {} of a {rows}-row table has {} cells and tables of {} rows: no compile of it on the device",
                build.index,
                build.cells.len(),
                prep.rows
            ));
        }
        if prep.i64_stages != I64_STAGES || prep.steps != STEPS {
            return Err(format!(
                "the constant tables of a {rows}-row table are not of the shape the kernels are written for"
            ));
        }
        let mut held = gpu.build_lane()?;
        let s = &held.lane().stream.clone();
        let mut times = CompileTimes::default();

        // The buffers, on this compile's stream: every one is written before a kernel reads it (the stages write
        // whole buffers; the chains write every row of the compile's input but the missing ones, which `zero_rows`
        // sets), so none needs zeros.
        let part = Instant::now();
        let w = Working {
            masks: gpu.unset(s, DD)?,
            agg64_a: gpu.unset(s, DD)?,
            agg64_b: gpu.unset(s, DD)?,
            agg128_a: gpu.unset(s, 2 * DD)?,
            agg128_b: gpu.unset(s, 1)?,
            slots: gpu.unset(s, DD)?,
            phat_a: gpu.unset(s, 2 * DD)?,
            phat_b: gpu.unset(s, 2 * DD)?,
        };
        let mut cells = gpu.unset::<u16>(s, rows * D)?;
        let matrix = gpu.unset::<i32>(s, MATRIX_WORDS)?;
        gpu.wait(s)?;
        times.allocate = part.elapsed();

        let part = Instant::now();
        let up = |words: &[u32]| {
            if words.is_empty() {
                gpu.unset::<u32>(s, 1)
            } else {
                gpu.filled(s, words)
            }
        };
        let (tables, gadget_t, gadget_q, exps, inv_exps, phat_rows) = (
            up(&prep.tables)?,
            up(&prep.gadget_t)?,
            up(&prep.gadget_q)?,
            up(&prep.exps)?,
            up(&prep.inv_exps)?,
            up(&prep.phat_rows)?,
        );
        // The chain kernel reads its buffers through this table of addresses (`ChainTable`, in its order).
        let chain_row: [u64; 8] = [
            w.slots.device_ptr(s).0,
            w.phat_a.device_ptr(s).0,
            gadget_t.device_ptr(s).0,
            gadget_q.device_ptr(s).0,
            tables.device_ptr(s).0,
            exps.device_ptr(s).0,
            inv_exps.device_ptr(s).0,
            phat_rows.device_ptr(s).0,
        ];
        let t = Tables {
            hint_t: up(&prep.hint_t)?,
            hint_q: up(&prep.hint_q)?,
            slot_of_row: up(&prep.slot_of_row)?,
            missing_rows: up(&prep.missing_rows)?,
            chain_table: gpu.filled(s, &chain_row)?,
            tables,
            _chained: [gadget_t, gadget_q, exps, inv_exps, phat_rows],
        };
        s.memcpy_htod(build.cells, &mut cells)
            .map_err(|e| gpu.failed("a block's cells were not copied to the device", e))?;
        gpu.wait(s)?;
        times.upload = part.elapsed();

        let part = Instant::now();
        let p = Params {
            rows: rows as u32,
            polys: prep.polys as u32,
            bits: prep.gadget_bits,
            dropped: prep.dropped_bits,
            steps: prep.steps as u32,
            qmask: prep.q - 1,
            crt: Crt32::of(prep),
            missing: prep.missing_rows.len() as u32,
        };
        let event = || {
            s.record_event(Some(cudarc::driver::sys::CUevent_flags::CU_EVENT_DEFAULT))
                .map_err(|e| gpu.failed("an event was not recorded", e))
        };
        let before = event()?;
        self.launch_levels(s, &p, &t, &w, &cells, &matrix)?;
        let after = event()?;
        gpu.wait(s)?;
        times.kernels = part.elapsed();
        times.device_ms = before
            .elapsed_ms(&after)
            .map(f64::from)
            .map_err(|e| gpu.failed("the compile's time was not read", e))?;

        // Slot 0 is the first public mask, slot d/2 the second; both and the matrix into the stream's staging, then
        // into the block's own memory.
        let part = Instant::now();
        let read = |what: &str, e| gpu.failed(&format!("a block's {what} was not read back"), e);
        let lane = held.lane();
        if lane.staging.is_none() {
            lane.staging = Some(Staging::new(gpu)?);
        }
        let (masks, words) = lane.staging.as_mut().expect("made above").parts();
        let (first, second) = masks.split_at_mut(D);
        s.memcpy_dtoh(&w.slots.slice(0..D), first)
            .map_err(|e| read("first mask", e))?;
        s.memcpy_dtoh(&w.slots.slice(D / 2 * D..(D / 2 + 1) * D), second)
            .map_err(|e| read("second mask", e))?;
        s.memcpy_dtoh(&matrix, words)
            .map_err(|e| read("compiled matrix", e))?;
        let hints = hint_masks
            .then(|| s.memcpy_dtov(&w.masks).map_err(|e| read("hint masks", e)))
            .transpose()?;
        gpu.wait(s)?;
        let (mask, other_mask, words) = (first.to_vec(), second.to_vec(), words.to_vec());
        times.read_back = part.elapsed();
        // The working buffers and the tables are freed on this stream, after its work.
        drop((w, t));
        times.total = start.elapsed();
        debug_assert_eq!(words.len(), RING * KEY_WORDS);
        Ok(Traced {
            built: Built {
                mask,
                other_mask,
                matrix: words,
                device_ms: Some(times.device_ms),
                resident: Box::new(CudaBlock {
                    rows,
                    cells,
                    matrix,
                }),
            },
            times,
            hint_masks: hints,
        })
    }

    /// Puts each block a compile left on the card in its place in `table` ([`crate::device::Device::install`]), with
    /// the layout kernels of a copy, on the copies' stream; waits for that stream whatever happened, since each block's
    /// buffers are freed on its own stream once this returns.
    pub(super) fn install_blocks(
        &self,
        table: &CudaTable,
        blocks: &[(usize, &(dyn Any + Send + Sync))],
    ) -> Result<u64, String> {
        let gpu = &self.gpu;
        let stream = &gpu.copies;
        let put = blocks.iter().try_for_each(|&(index, resident)| {
            let block = resident.downcast_ref::<CudaBlock>().ok_or_else(|| {
                format!("block {index}'s copy on the device was not made by the cuda backend")
            })?;
            if index >= table.capacity || block.rows != table.rows {
                return Err(format!(
                    "block {index} compiled for {} rows does not fit table {}'s layout on the device",
                    block.rows, table.number
                ));
            }
            self.put(stream, table, index, &block.cells, &block.matrix)
        });
        let waited = gpu.wait(stream);
        put.and(waited).map(|()| 1)
    }
}

/// What a compile of `rows`-row blocks needs beside the card's total memory: refused when more.
pub(super) fn fits(rows: usize, total: u64) -> Result<BuildFootprint, String> {
    if rows == 0 || !rows.is_multiple_of(D) {
        return Err(format!(
            "the cuda backend compiles blocks of a multiple of {D} rows, not {rows}"
        ));
    }
    let need = footprint(rows);
    if need.working + need.block > total {
        return Err(format!(
            "a block's compile of {rows} rows needs {} MiB on the device ({} MiB while it runs, {} MiB for the block \
             until it is installed), more than the card's {} MiB",
            mib(need.working + need.block),
            mib(need.working),
            mib(need.block),
            mib(total)
        ));
    }
    Ok(need)
}

/// The kernels' text as NVRTC is given it, for the tests.
#[cfg(test)]
pub(super) fn source() -> &'static str {
    SOURCE
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    /// The SHA-256 of the benchmark's `ipir/bench/src/cuda_build.cu` at commit `88fe02c`.
    const BENCHMARK_SHA256: &str =
        "310120cf7c35e19ea7a26c8ac33087c8b6e2817d1c90cec89cbb48105b103878";

    #[test]
    fn the_build_kernels_text_is_the_benchmarks_file_after_its_header() {
        let dashes = format!("// {}\n", "-".repeat(117));
        let (_, file) = source()
            .split_once(&dashes)
            .expect("the header's dashed line");
        let digest: String = Sha256::digest(file.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(digest, BENCHMARK_SHA256);
    }

    #[test]
    fn a_compile_counts_every_buffer_it_allocates() {
        for rows in [2048, 4096, 14336, 32768] {
            let prep = BuildPrep::for_rows(rows).unwrap();
            let words: usize = prep.sections().iter().map(|(_, w)| w.len()).sum();
            assert_eq!(constant_words(rows), words, "{rows} rows");
            let need = footprint(rows);
            // 256 MiB of stage buffers, the tables, the chains' eight addresses and the 128-bit stage's spare word.
            assert_eq!(
                need.working,
                (256 << 20) + (words * 4) as u64 + 64 + 8,
                "{rows} rows"
            );
            assert_eq!(need.block, (rows * D * 2) as u64 + (32 << 20));
        }
        assert_eq!(footprint(4096).working >> 20, 256);
        assert_eq!(footprint(4096).block >> 20, 48);
    }

    #[test]
    fn a_compile_larger_than_the_card_is_refused_before_anything_is_allocated() {
        let need = footprint(4096);
        assert_eq!(fits(4096, need.working + need.block).unwrap(), need);
        let refused = fits(4096, need.working + need.block - 1).unwrap_err();
        assert!(
            refused.starts_with("a block's compile of 4096 rows needs 304 MiB on the device (256 MiB while it runs, 48 MiB for the block"),
            "{refused}"
        );
        assert!(fits(3000, 1 << 40).is_err());
        assert!(fits(0, 1 << 40).is_err());
    }
}
