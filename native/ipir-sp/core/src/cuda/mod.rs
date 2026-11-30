//! The answer on an NVIDIA card through CUDA, called directly: the backend `cuda`, the shared device bookkeeping
//! ([`DeviceBackend`]) over this device ([`Cuda`]). Built with the Cargo feature `cuda-13` or `cuda-12`, after the
//! CUDA release of the NVRTC library the host loads (`../build.sh native` picks it); the driver library and NVRTC are
//! loaded when the probe opens the device, so a build runs on a host without them, where the probe fails.
//!
//! The kernels are the NVIDIA benchmark's CUDA fetch (`cuda_fetch.cu`), compiled to PTX by NVRTC when the probe opens
//! the device, one module for each set of widths a call can have ([`call::variants`]), and loaded by the driver. A
//! table placed here is allocated on the first CUDA device once, for its capacity, zero-filled: its cells per column
//! block, row-major inside the block (cell (r, c) of block k at `(k × rows + r) × 2,048 + c`), and every block's
//! compiled matrix, column-major (entry (i, j) of block k at `(k × 4,096 + j) × 2,048 + i`), one buffer each; a call on
//! the first `served` blocks reads them as a table of `served × 2,048` columns. The blocks a copy brings go through one
//! staging block on the device and are put in place by the layout kernels, on a stream of their own, waited for. A call
//! of up to 32 requests runs on the answers' stream: its requests' words laid out by the host ([`call::lay_query`],
//! [`call::lay_keys`]) and copied in, the first pass of every request in one launch, the packing product of every block
//! in one, the sums added and rounded to 22 bits in the finish, the coefficients copied back; the host packs them as the
//! CPU's answers. Which blocks the device holds, when a step is copied, which calls the CPU answers instead and what a
//! failure does are the shared bookkeeping's ([`crate::device`]).
//!
//! A column block of a table placed here that is compiled alone or prepared aside is compiled on the card (`build.rs`):
//! the benchmark's CUDA block build (`cuda_build.cu`, compiled by NVRTC in the probe with the fetch's kernels), on a
//! stream of its own apart from the answers' and the copies' streams, its buffers allocated for the compile alone. Its
//! two masks and its compiled matrix are read back, so the table keeps the block's state on the host as if the CPU had
//! compiled it; its cells and matrix stay on the card until the step that serves the block puts them in place with the
//! layout kernels, with no copy from the host. A compile that fails or has no room is the CPU's, with a warning.
//!
//! A CUDA error fails its call (the table moves to the CPU); one that leaves the context unusable (an illegal address,
//! a failed launch, an uncorrectable memory error: [`gone`]) loses the device for the process. A table larger than the
//! card's memory is refused before anything is allocated, and one the card has no room for now is refused by its
//! allocation: either goes to the next backend. A block's compile larger than the card is refused the same way.
//!
//! `unsafe` code here is the calls into the CUDA libraries that take raw pointers or leave memory unset, the kernel
//! launches, the block build's constants passed by value, and the page-locked host memory a compile reads back into;
//! each block says why it holds.

#![allow(unsafe_code)]

mod build;

pub use build::{footprint as build_footprint, CompileTimes, CudaBlock, Traced};

use crate::device::call::{lay_keys, lay_query, variants, Plan, PARTIAL_BUDGET};
use crate::device::{
    BlockBuild, BuildFootprint, Built, Device, DeviceBackend, Footprint, Mode, NotOpened, Opened,
    KEY_WORDS, MATRIX_BYTES, MATRIX_WORDS, MAX_BATCH,
};
use crate::probe::{DeviceLimits, Settings, CUDA};
use crate::{CheckedRequest, MatrixWords, ServedBlock};
use cudarc::driver::sys::{cudaError_enum as Code, CUdevice_attribute, CUevent_flags};
use cudarc::driver::{
    CudaContext, CudaEvent, CudaFunction, CudaModule, CudaSlice, CudaStream, DeviceRepr,
    DriverError, LaunchArgs, LaunchConfig, PushKernelArg, ValidAsZeroBits,
};
use cudarc::nvrtc::{compile_ptx, CompileError};
use ipir_native_client::wire::encode;
use ipir_sp_client::profile::{RESPONSE_BITS, RING};
use rayon::prelude::*;
use std::any::Any;
use std::collections::HashMap;
use std::panic::catch_unwind;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

/// The kernels' text: the benchmark's `cuda_fetch_native.cu` under a header that states its origin.
const SOURCE: &str = include_str!("cuda_fetch.cu");
/// The finish's rounding of a sum to 22 bits adds 2^31; the probe's negative control adds 2^30.
const ROUNDING: &str = "(1ull << 31)";
const ROUNDING_FAULT: &str = "(1ull << 30)";
/// Threads of a block in every kernel, as the benchmark launches them.
const THREADS: u32 = 256;
/// Which grid dimension holds the column groups of the first pass and of the packing (the kernels' `order`): the
/// benchmark's default for both, the request groups in x.
const ORDER: u32 = 1;
/// The CUDA release this build's bindings are for.
const BINDINGS: u32 = if cfg!(feature = "cuda-13") { 13 } else { 12 };

/// The `cuda` backend: the answer backend on the process's first CUDA device.
pub type CudaBackend = DeviceBackend<Cuda>;

impl DeviceBackend<Cuda> {
    /// The device in a few words, with its memory now (`NVIDIA GeForce RTX 2060, compute 7.5, 6144 MiB (5710 MiB
    /// free), CUDA 13.0 driver, NVRTC 13.0`).
    pub fn adapter(&self) -> String {
        self.device().gpu.describe()
    }

    /// The card's free and total bytes now, used by every process.
    pub fn memory(&self) -> Result<(u64, u64), String> {
        self.device().gpu.memory()
    }

    /// For tests: the card's free and total bytes once every stream of this process's device has run its work, so that
    /// memory freed on a stream is back with the driver (its pool gives freed memory back at a synchronisation).
    #[doc(hidden)]
    pub fn memory_settled(&self) -> Result<(u64, u64), String> {
        let gpu = &self.device().gpu;
        gpu.ctx
            .synchronize()
            .map_err(|e| gpu.failed("the device's work was not waited for", e))?;
        gpu.memory()
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn mib(bytes: u64) -> u64 {
    bytes >> 20
}

/// Whether `code` leaves the context unusable: CUDA documents each of these as an error after which every later call
/// of the process returns the same error, until the process restarts (or, for the driver's shutdown, as the end of
/// CUDA in the process).
pub fn gone(code: Code) -> bool {
    matches!(
        code,
        Code::CUDA_ERROR_DEINITIALIZED
            | Code::CUDA_ERROR_ECC_UNCORRECTABLE
            | Code::CUDA_ERROR_ILLEGAL_ADDRESS
            | Code::CUDA_ERROR_LAUNCH_TIMEOUT
            | Code::CUDA_ERROR_CONTEXT_IS_DESTROYED
            | Code::CUDA_ERROR_HARDWARE_STACK_ERROR
            | Code::CUDA_ERROR_ILLEGAL_INSTRUCTION
            | Code::CUDA_ERROR_MISALIGNED_ADDRESS
            | Code::CUDA_ERROR_INVALID_ADDRESS_SPACE
            | Code::CUDA_ERROR_INVALID_PC
            | Code::CUDA_ERROR_LAUNCH_FAILED
    )
}

/// Whether the driver library was found, so that its own text of an error can be asked for.
static DRIVER_LOADED: AtomicBool = AtomicBool::new(false);

/// A driver error as the driver says it, with its name: `out of memory (CUDA_ERROR_OUT_OF_MEMORY)`; its name alone
/// before the driver library was found.
fn said(error: &DriverError) -> String {
    let text = DRIVER_LOADED
        .load(Ordering::Acquire)
        .then(|| error.error_string().ok())
        .flatten();
    match text {
        Some(text) => format!(
            "{} ({:?})",
            text.to_string_lossy().trim_end_matches('.'),
            error.0
        ),
        None => format!("{:?}", error.0),
    }
}

/// A CUDA release as `13.0`, from the driver's or NVRTC's number (`13000`).
fn release(version: i32) -> String {
    format!("{}.{}", version / 1000, version % 1000 / 10)
}

/// The text of a panic's payload.
fn panic_text(panic: &(dyn Any + Send)) -> String {
    panic
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| panic.downcast_ref::<&str>().map(|s| s.to_string()))
        .unwrap_or_else(|| "no message".to_string())
}

/// Why the library `what` (`the CUDA driver library`, `NVRTC`) could not be used, from the panic its loading raised:
/// a library found but lacking a function this build's bindings call is one of another CUDA release.
fn refused_library(what: &str, panic: &str) -> String {
    let symbol = panic.split("undefined symbol: ").nth(1).map(|rest| {
        rest.split([' ', '"', '\\', ',', ')'])
            .next()
            .unwrap_or(rest)
    });
    match symbol {
        Some(symbol) => format!(
            "{what} found lacks the function {symbol} that this add-on's bindings for CUDA {BINDINGS} call: it is of \
             another CUDA release. Build the add-on with the bindings of the host's NVRTC (`build.sh native` picks them \
             from the library it finds: the Cargo feature `cuda-13` or `cuda-12`), or put a library of CUDA {BINDINGS} \
             first in LD_LIBRARY_PATH ({panic})"
        ),
        None => format!("{what} could not be loaded ({panic})"),
    }
}

/// What a module the driver refused means, when the meaning is known: an NVRTC newer than the driver.
fn refused_module(error: &DriverError, driver: i32, nvrtc: i32) -> String {
    let text = format!(
        "the driver refused the kernels NVRTC compiled: {}",
        said(error)
    );
    if error.0 != Code::CUDA_ERROR_UNSUPPORTED_PTX_VERSION {
        return text;
    }
    format!(
        "{text}. The NVRTC library loaded is of CUDA {}, newer than the CUDA {} the driver supports, and the driver \
         cannot load what it compiles: put the NVRTC library of CUDA {} (or of an older release of CUDA {}) first in \
         LD_LIBRARY_PATH, or update the driver",
        release(nvrtc),
        release(driver),
        release(driver),
        driver / 1000
    )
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

/// NVRTC's refusal of the kernels, with its log.
fn compile_refused(error: &CompileError, ct: u32, gt: u32, it: u32) -> String {
    let why = match error {
        CompileError::CompileError { nvrtc, log, .. } => {
            format!("{nvrtc:?}: {}", log.to_string_lossy().trim())
        }
        other => format!("{other:?}"),
    };
    format!("NVRTC refused the kernels (CT {ct}, GT {gt}, IT {it}): {why}")
}

/// The compiled kernels: the finish, the layout kernels, and the first pass and the packing for each set of widths.
struct Kernels {
    finish_answer: CudaFunction,
    finish_words: CudaFunction,
    put_cells: CudaFunction,
    put_matrix: CudaFunction,
    /// `scan` by (`CT`, `GT`), `pack` by (`IT`, `GT`).
    scans: HashMap<(u32, u32), CudaFunction>,
    packs: HashMap<(u32, u32), CudaFunction>,
}

/// The process's CUDA device: the primary context of the first device, a stream for calls, one for copies and one for
/// each block's compile under way, opened once (a process opens one device), its kernels compiled once for each
/// `fault`, and the block build's once.
struct Gpu {
    ctx: Arc<CudaContext>,
    /// Calls, and the probe's buffer.
    answers: Arc<CudaStream>,
    /// A table's zero-fill, and the blocks a copy or an install puts in place.
    copies: Arc<CudaStream>,
    /// The streams of blocks' compiles with their page-locked staging, idle: a compile takes one (or a new one) and
    /// gives it back.
    build_streams: Mutex<Vec<build::Lane>>,
    name: String,
    compute: (i32, i32),
    total: u64,
    /// The CUDA release the driver supports and NVRTC's, as the libraries give them (`13000`).
    driver: i32,
    nvrtc: i32,
    lost: Mutex<Option<String>>,
    kernels: Mutex<HashMap<bool, Arc<Kernels>>>,
    build: Mutex<Option<Arc<build::BuildKernels>>>,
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

    /// Loads the driver library and NVRTC, and opens the first device's primary context with two streams.
    fn open() -> Result<Gpu, String> {
        // SAFETY: each only tries to load the vendor's shared library and read its functions' addresses.
        let driver = catch_unwind(|| unsafe { cudarc::driver::sys::is_culib_present() })
            .map_err(|panic| refused_library("the CUDA driver library", &panic_text(&*panic)))?;
        if !driver {
            return Err("the CUDA driver library (libcuda, part of the NVIDIA driver) was not found: this host has no \
                        NVIDIA driver, or its library is not on the loader's path"
                .to_string());
        }
        DRIVER_LOADED.store(true, Ordering::Release);
        // SAFETY: as above.
        let nvrtc = catch_unwind(|| unsafe { cudarc::nvrtc::sys::is_culib_present() })
            .map_err(|panic| refused_library("the NVRTC library", &panic_text(&*panic)))?;
        if !nvrtc {
            return Err(format!(
                "the NVRTC library (libnvrtc, of the CUDA toolkit or its NVRTC package) was not found: install NVRTC \
                 of CUDA {BINDINGS} at most as new as the driver, or put its folder in LD_LIBRARY_PATH"
            ));
        }
        let (mut driver, mut major, mut minor) = (0, 0, 0);
        // SAFETY: each writes the versions into the integers it is given, which live for the call.
        let versions = unsafe {
            (
                cudarc::driver::sys::cuDriverGetVersion(&mut driver),
                cudarc::nvrtc::sys::nvrtcVersion(&mut major, &mut minor),
            )
        };
        if versions.0 != Code::CUDA_SUCCESS {
            return Err(format!(
                "the CUDA driver library gave no version: {}",
                said(&DriverError(versions.0))
            ));
        }
        let nvrtc = if versions.1 == cudarc::nvrtc::sys::nvrtcResult::NVRTC_SUCCESS {
            major * 1000 + minor * 10
        } else {
            0
        };
        let ctx =
            CudaContext::new(0).map_err(|e| format!("no CUDA device opened: {}", said(&e)))?;
        // SAFETY: every buffer of a table is written on the copies' stream, which is waited for before the copy
        // returns, and read on the answers' stream only after that (the bookkeeping orders a table's copy before its
        // calls); a call's buffers live on the answers' stream alone; a block's compile allocates, writes and reads
        // its buffers on its own stream and waits for it before it returns, and the install that reads the block's
        // cells and matrix on the copies' stream waits for that stream before the shared layer frees them (on the
        // compile's stream); so cudarc's events between streams are not needed.
        unsafe { ctx.disable_event_tracking() };
        let stream = || {
            ctx.new_stream()
                .map_err(|e| format!("the CUDA device gave no stream: {}", said(&e)))
        };
        let (answers, copies) = (stream()?, stream()?);
        let attribute = |a| ctx.attribute(a).unwrap_or(0);
        let total = ctx
            .bind_to_thread()
            .and_then(|()| cudarc::driver::result::mem_get_info())
            .map_err(|e| format!("the CUDA device gave no memory size: {}", said(&e)))?
            .1 as u64;
        Ok(Gpu {
            name: ctx
                .name()
                .unwrap_or_else(|e| format!("a CUDA device ({})", said(&e))),
            compute: (
                attribute(CUdevice_attribute::CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR),
                attribute(CUdevice_attribute::CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR),
            ),
            total,
            driver,
            nvrtc,
            ctx,
            answers,
            copies,
            build_streams: Mutex::new(Vec::new()),
            lost: Mutex::new(None),
            kernels: Mutex::new(HashMap::new()),
            build: Mutex::new(None),
        })
    }

    /// The card's free and total bytes now.
    fn memory(&self) -> Result<(u64, u64), String> {
        self.ctx
            .bind_to_thread()
            .and_then(|()| cudarc::driver::result::mem_get_info())
            .map(|(free, total)| (free as u64, total as u64))
            .map_err(|e| self.failed("the card's memory could not be read", e))
    }

    /// The device in a few words, with its free memory now when the card gives it.
    fn describe(&self) -> String {
        let free = self
            .memory()
            .map(|(free, _)| format!(" ({} MiB free)", mib(free)))
            .unwrap_or_default();
        format!(
            "{}, compute {}.{}, {} MiB{free}, CUDA {} driver, NVRTC {}",
            self.name,
            self.compute.0,
            self.compute.1,
            mib(self.total),
            release(self.driver),
            release(self.nvrtc)
        )
    }

    fn limits(&self) -> DeviceLimits {
        DeviceLimits {
            max_buffer_size: self.total,
            max_storage_buffer_binding_size: self.total,
            timestamps: true,
        }
    }

    /// `what` failed with `error`: its text; an error that leaves the context unusable loses the device for the
    /// process.
    fn failed(&self, what: &str, error: DriverError) -> String {
        let why = format!("{what}: {}", said(&error));
        if gone(error.0) {
            lock(&self.lost).get_or_insert_with(|| format!("the device was lost ({why})"));
        }
        why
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

    /// The block build's kernels, compiled once.
    fn build_kernels(&self) -> Result<Arc<build::BuildKernels>, String> {
        let mut compiled = lock(&self.build);
        if let Some(kernels) = compiled.as_ref() {
            return Ok(kernels.clone());
        }
        let kernels = Arc::new(build::BuildKernels::compile(self)?);
        *compiled = Some(kernels.clone());
        Ok(kernels)
    }

    fn compile(&self, fault: bool) -> Result<Kernels, String> {
        let source = source(fault)?;
        let mut scans = HashMap::new();
        let mut packs = HashMap::new();
        let mut base = None;
        for (ct, gt, it, pgt) in variants(MAX_BATCH) {
            // One module gives both kernels of a call when both answer as many requests a thread.
            let scan = self.module(&source, ct, gt, if gt == pgt { it } else { 1 })?;
            scans.insert((ct, gt), function(&scan, "scan")?);
            let pack = if gt == pgt {
                scan.clone()
            } else {
                self.module(&source, 1, pgt, it)?
            };
            packs.insert((it, pgt), function(&pack, "pack")?);
            base.get_or_insert(scan);
        }
        let base = base.expect("a call has widths");
        Ok(Kernels {
            finish_answer: function(&base, "finish_answer")?,
            finish_words: function(&base, "finish_words")?,
            put_cells: function(&base, "put_cells")?,
            put_matrix: function(&base, "put_matrix")?,
            scans,
            packs,
        })
    }

    /// The kernels with the widths `ct`, `gt`, `it` defined, compiled to PTX by NVRTC and loaded by the driver.
    fn module(&self, source: &str, ct: u32, gt: u32, it: u32) -> Result<Arc<CudaModule>, String> {
        let text = format!("#define CT {ct}\n#define GT {gt}\n#define IT {it}\n{source}");
        let ptx = compile_ptx(text).map_err(|e| compile_refused(&e, ct, gt, it))?;
        self.ctx.load_module(ptx).map_err(|e| {
            let why = refused_module(&e, self.driver, self.nvrtc);
            if gone(e.0) {
                lock(&self.lost).get_or_insert_with(|| format!("the device was lost ({why})"));
            }
            why
        })
    }

    /// A buffer of `len` values on `stream`, its contents unset.
    fn unset<T: DeviceRepr>(
        &self,
        stream: &Arc<CudaStream>,
        len: usize,
    ) -> Result<CudaSlice<T>, String> {
        let bytes = len.max(1) * size_of::<T>();
        // SAFETY: every caller writes the buffer on the same stream before a kernel or a copy reads it, and the values
        // are plain integers, for which any bits are valid.
        unsafe { stream.alloc::<T>(len.max(1)) }.map_err(|e| self.refused(bytes, e))
    }

    /// A buffer of `len` zeros on `stream`.
    fn zeros<T: DeviceRepr + ValidAsZeroBits>(
        &self,
        stream: &Arc<CudaStream>,
        len: usize,
    ) -> Result<CudaSlice<T>, String> {
        let bytes = len.max(1) * size_of::<T>();
        stream
            .alloc_zeros::<T>(len.max(1))
            .map_err(|e| self.refused(bytes, e))
    }

    /// A buffer on `stream` holding `values`.
    fn filled<T: DeviceRepr>(
        &self,
        stream: &Arc<CudaStream>,
        values: &[T],
    ) -> Result<CudaSlice<T>, String> {
        let mut buffer = self.unset(stream, values.len())?;
        stream
            .memcpy_htod(values, &mut buffer)
            .map_err(|e| self.failed("a copy to the device failed", e))?;
        Ok(buffer)
    }

    /// An allocation of `bytes` the device refused.
    fn refused(&self, bytes: usize, error: DriverError) -> String {
        if error.0 == Code::CUDA_ERROR_OUT_OF_MEMORY {
            format!(
                "out of memory: the CUDA device refused a buffer of {bytes} bytes ({})",
                said(&error)
            )
        } else {
            self.failed(
                &format!("a buffer of {bytes} bytes was not allocated"),
                error,
            )
        }
    }

    /// Waits until `stream`'s work has run, and fails with the device's error if it did not.
    fn wait(&self, stream: &CudaStream) -> Result<(), String> {
        stream
            .synchronize()
            .map_err(|e| self.failed("the CUDA device failed", e))
    }
}

/// `name` of `module`.
fn function(module: &Arc<CudaModule>, name: &str) -> Result<CudaFunction, String> {
    module
        .load_function(name)
        .map_err(|e| format!("the CUDA kernels have no function {name}: {}", said(&e)))
}

/// A launch of `blocks` (x, y, z) of [`THREADS`] threads along x.
fn grid(blocks: (u32, u32, u32)) -> LaunchConfig {
    LaunchConfig {
        grid_dim: blocks,
        block_dim: (THREADS, 1, 1),
        shared_mem_bytes: 0,
    }
}

/// The `cuda` backend's device: the process's first CUDA device, and its kernels.
pub struct Cuda {
    gpu: Arc<Gpu>,
    kernels: Arc<Kernels>,
    build: Arc<build::BuildKernels>,
}

/// A table's part on the device: its cells and its blocks' compiled matrices, allocated for its capacity.
pub struct CudaTable {
    /// The table's number in the process.
    pub number: u64,
    pub rows: usize,
    pub capacity: usize,
    /// `[block][row][2048]`.
    cells: CudaSlice<u16>,
    /// `[block][key word][2048]`.
    mats: CudaSlice<i32>,
}

impl Cuda {
    /// A launch of `kernel` on `stream` over `blocks` with `args`, the kernel's in order.
    fn launch<'a>(
        &self,
        stream: &'a Arc<CudaStream>,
        kernel: &'a CudaFunction,
        blocks: (u32, u32, u32),
        args: impl FnOnce(&mut LaunchArgs<'a>),
    ) -> Result<(), String> {
        let mut launch = stream.launch_builder(kernel);
        args(&mut launch);
        // SAFETY: each caller passes the kernel's arguments in its order and with its types (device buffers as
        // pointers, the rest as 32-bit words), and the buffers are as long as the kernel indexes for this grid: the
        // table's for its capacity, a block's staging for one block, a call's for its plan.
        unsafe { launch.launch(grid(blocks)) }
            .map(drop)
            .map_err(|e| self.gpu.failed("a kernel was not launched", e))
    }

    /// Puts one block in place at `index` of `table` on `stream`, from its cells (column-major, `rows` × 2,048) and its
    /// compiled matrix (2,048 rows of 4,096 words) on the device, with the layout kernels.
    fn put(
        &self,
        stream: &Arc<CudaStream>,
        table: &CudaTable,
        index: usize,
        cells: &CudaSlice<u16>,
        matrix: &CudaSlice<i32>,
    ) -> Result<(), String> {
        let (rows32, at) = (table.rows as u32, index as u32);
        self.launch(
            stream,
            &self.kernels.put_cells,
            (rows32.div_ceil(THREADS), RING as u32, 1),
            |a| {
                a.arg(cells).arg(&table.cells).arg(&rows32).arg(&at);
            },
        )?;
        self.launch(
            stream,
            &self.kernels.put_matrix,
            (KEY_WORDS as u32 / THREADS, RING as u32, 1),
            |a| {
                a.arg(matrix).arg(&table.mats).arg(&at);
            },
        )
    }

    /// The bytes of a table of `rows` rows for `capacity` blocks: its cells and its matrices.
    fn sizes(rows: usize, capacity: usize) -> (u64, u64) {
        (
            (rows * capacity * RING * 2) as u64,
            capacity as u64 * MATRIX_BYTES,
        )
    }
}

impl Device for Cuda {
    const NAME: &'static str = CUDA;
    type Table = CudaTable;

    /// Opens the first CUDA device (once a process) and compiles the kernels with NVRTC (the fetch's once a process for
    /// each `kernel_fault`, the block build's once).
    fn open(settings: &Settings) -> Result<Opened<Self>, NotOpened> {
        let gpu = Gpu::process().map_err(|why| NotOpened {
            why,
            adapter: None,
            limits: None,
        })?;
        let (adapter, limits) = (gpu.describe(), gpu.limits());
        let not_opened = |why| NotOpened {
            why,
            adapter: Some(adapter.clone()),
            limits: Some(limits),
        };
        let kernels = gpu
            .kernels(settings.testing.kernel_fault)
            .map_err(not_opened)?;
        let build = gpu.build_kernels().map_err(not_opened)?;
        Ok(Opened {
            device: Cuda {
                gpu,
                kernels,
                build,
            },
            adapter,
            limits: Some(limits),
        })
    }

    /// The cells and the matrices, and a call of 32's scratch at the full capacity; refused when they are more than
    /// the card's memory.
    fn footprint(&self, rows: usize, capacity: usize) -> Result<Footprint, String> {
        let cols = capacity * RING;
        let (cells, matrices) = Self::sizes(rows, capacity);
        let scratch = Plan::new(rows, cols, MAX_BATCH).scratch_bytes(rows, cols, Mode::Answer);
        let total = self.gpu.total;
        if cells + matrices + scratch > total {
            return Err(format!(
                "a table of {rows} rows for {capacity} column blocks needs {} MiB on the device ({} MiB of cells, {} MiB \
                 of compiled matrices, {} MiB for a call of 32), more than the card's {} MiB",
                mib(cells + matrices + scratch),
                mib(cells),
                mib(matrices),
                mib(scratch),
                mib(total)
            ));
        }
        Ok(Footprint {
            resident: cells + matrices,
            scratch,
        })
    }

    /// The cells and the matrices, one buffer each, filled with zeros on the copies' stream and waited for.
    fn allocate(&self, number: u64, rows: usize, capacity: usize) -> Result<CudaTable, String> {
        let gpu = &self.gpu;
        let cells = gpu.zeros::<u16>(&gpu.copies, rows * capacity * RING)?;
        let mats = gpu.zeros::<i32>(&gpu.copies, capacity * MATRIX_WORDS)?;
        gpu.wait(&gpu.copies)?;
        Ok(CudaTable {
            number,
            rows,
            capacity,
            cells,
            mats,
        })
    }

    fn scratch(&self, table: &CudaTable, served: usize, count: usize, mode: Mode) -> u64 {
        let cols = served * RING;
        Plan::new(table.rows, cols, count).scratch_bytes(table.rows, cols, mode)
    }

    /// Copies each block into one staging block and puts it in place with the layout kernels, all on the copies'
    /// stream, which orders each block's copy after the kernels that read the one before; waited for whatever `wait`
    /// asks (so the staging is freed before this returns).
    fn copy(
        &self,
        table: &CudaTable,
        blocks: &[(Arc<ServedBlock>, MatrixWords)],
        _wait: bool,
    ) -> Result<u64, String> {
        let (gpu, rows) = (&self.gpu, table.rows);
        let stream = &gpu.copies;
        let mut staged: Option<(CudaSlice<u16>, CudaSlice<i32>)> = None;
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
            if staged.is_none() {
                staged = Some((
                    gpu.unset(stream, rows * RING)?,
                    gpu.unset(stream, MATRIX_WORDS)?,
                ));
            }
            let (cells, matrix) = staged.as_mut().expect("staged above");
            stream
                .memcpy_htod(block.cells(), cells)
                .and_then(|()| stream.memcpy_htod(&words.words, matrix))
                .map_err(|e| gpu.failed("a block's copy to the device failed", e))?;
            self.put(stream, table, index, cells, matrix)?;
        }
        gpu.wait(stream)?;
        drop(staged);
        Ok(1)
    }

    fn run(
        &self,
        table: &CudaTable,
        served: usize,
        requests: &[CheckedRequest],
        mode: Mode,
        timing: bool,
    ) -> Result<(Vec<u8>, Option<f64>), String> {
        let (gpu, kernels) = (&self.gpu, &self.kernels);
        let stream = &gpu.answers;
        let (rows, cols, count) = (table.rows, served * RING, requests.len());
        let plan = Plan::new(rows, cols, count);
        let (scan_segs, segs) = (plan.scan_segments(mode), plan.segments(mode));
        let query = if mode.scans() {
            let mut words = vec![0u64; plan.query_words(rows)];
            lay_query(&plan, rows, requests, &mut words);
            Some(gpu.filled(stream, &words)?)
        } else {
            None
        };
        let keys = if mode.packs() {
            let mut words = vec![0u64; plan.key_words()];
            lay_keys(&plan, requests, &mut words);
            Some(gpu.filled(stream, &words)?)
        } else {
            None
        };
        let partial = gpu.unset::<u64>(stream, plan.partial_bytes(cols, mode) / 8)?;
        let event = |stream: &CudaStream| {
            stream
                .record_event(Some(CUevent_flags::CU_EVENT_DEFAULT))
                .map_err(|e| gpu.failed("an event was not recorded", e))
        };
        let start = timing.then(|| event(stream)).transpose()?;
        let (rows32, cols32, requests32) = (rows as u32, cols as u32, plan.requests as u32);
        if let Some(query) = &query {
            let [threads, groups, segments] = plan.scan_grid(cols);
            let seg_rows = plan.seg_rows as u32;
            self.launch(
                stream,
                &kernels.scans[&(plan.ct, plan.gt)],
                (
                    groups as u32,
                    (threads as u32).div_ceil(THREADS),
                    segments as u32,
                ),
                |a| {
                    a.arg(&table.cells)
                        .arg(query)
                        .arg(&partial)
                        .arg(&rows32)
                        .arg(&cols32)
                        .arg(&seg_rows)
                        .arg(&requests32)
                        .arg(&ORDER);
                },
            )?;
        }
        if let Some(keys) = &keys {
            let [threads, groups, segments] = plan.pack_grid(cols);
            let (seg_words, seg0) = ((KEY_WORDS / plan.pack_segs) as u32, scan_segs as u32);
            self.launch(
                stream,
                &kernels.packs[&(plan.it, plan.pgt)],
                (
                    groups as u32,
                    (threads as u32).div_ceil(THREADS),
                    segments as u32,
                ),
                |a| {
                    a.arg(&table.mats)
                        .arg(keys)
                        .arg(&partial)
                        .arg(&cols32)
                        .arg(&seg_words)
                        .arg(&requests32)
                        .arg(&seg0)
                        .arg(&ORDER);
                },
            )?;
        }
        let finished = (cols32.div_ceil(THREADS), count as u32, 1);
        let (s0, s1) = (0u32, segs as u32);
        let bytes = if mode == Mode::Answer {
            let out = gpu.unset::<u32>(stream, count * cols)?;
            self.launch(stream, &kernels.finish_answer, finished, |a| {
                a.arg(&partial)
                    .arg(&out)
                    .arg(&cols32)
                    .arg(&requests32)
                    .arg(&s0)
                    .arg(&s1);
            })?;
            let end = timing.then(|| event(stream)).transpose()?;
            let coefficients = stream
                .memcpy_dtov(&out)
                .map_err(|e| gpu.failed("a call's answers were not read back", e))?;
            gpu.wait(stream)?;
            let ms = elapsed(gpu, start.as_ref(), end.as_ref())?;
            let bytes = coefficients
                .par_chunks_exact(cols)
                .map(|answer| {
                    let words: Vec<u64> = answer.iter().map(|&c| u64::from(c)).collect();
                    encode(&words, RESPONSE_BITS)
                })
                .collect::<Vec<_>>()
                .concat();
            (bytes, ms)
        } else {
            let out = gpu.unset::<u64>(stream, count * cols)?;
            self.launch(stream, &kernels.finish_words, finished, |a| {
                a.arg(&partial)
                    .arg(&out)
                    .arg(&cols32)
                    .arg(&requests32)
                    .arg(&s0)
                    .arg(&s1);
            })?;
            let end = timing.then(|| event(stream)).transpose()?;
            let sums = stream
                .memcpy_dtov(&out)
                .map_err(|e| gpu.failed("a call's sums were not read back", e))?;
            gpu.wait(stream)?;
            let ms = elapsed(gpu, start.as_ref(), end.as_ref())?;
            (sums.iter().flat_map(|w| w.to_le_bytes()).collect(), ms)
        };
        Ok(bytes)
    }

    fn lost(&self) -> Option<String> {
        lock(&self.gpu.lost).clone()
    }

    /// The largest buffer of partial sums a call makes (256 MiB), within the card's memory. CUDA limits a buffer only
    /// by the card's memory: a table larger than the card is refused by its footprint, and one the card has no room
    /// for now by its allocation; the probe's buffer shows the card has room to work, without holding much of a card
    /// that other work may share.
    fn largest_buffer(&self) -> u64 {
        (PARTIAL_BUDGET as u64).min(self.gpu.total)
    }

    fn try_allocate(&self, bytes: u64) -> Result<(), String> {
        let gpu = &self.gpu;
        let buffer = gpu.unset::<u8>(&gpu.answers, bytes as usize)?;
        drop(buffer);
        gpu.wait(&gpu.answers)
    }

    /// Marks the process's CUDA device lost, as an error that leaves the context unusable does.
    fn lose(&self) -> bool {
        lock(&self.gpu.lost)
            .get_or_insert_with(|| "the device was lost (a test's switch)".to_string());
        true
    }

    /// The card compiles column blocks: every block of a table placed here that is compiled alone or prepared aside.
    fn compiles(&self) -> bool {
        true
    }

    /// A compile's working buffers and its block's cells and matrix ([`crate::cuda::build_footprint`]); refused when they are more
    /// than the card's memory, or the rows are not whole polynomials.
    fn build_footprint(&self, rows: usize) -> Result<BuildFootprint, String> {
        build::fits(rows, self.gpu.total)
    }

    /// Compiles the block on a build stream of its own, reads its masks and matrix back, and keeps its cells and
    /// matrix on the card ([`CudaBlock`]).
    fn compile(&self, build: &BlockBuild<'_>) -> Result<Built, String> {
        self.compile_traced(build, false).map(|traced| traced.built)
    }

    /// Puts each block a compile left on the card in place with the layout kernels, on the copies' stream, and waits
    /// for it (each block's buffers are freed on its compile's stream once this returns); one submission.
    fn install(
        &self,
        table: &CudaTable,
        blocks: &[(usize, &(dyn Any + Send + Sync))],
        _wait: bool,
    ) -> Result<u64, String> {
        self.install_blocks(table, blocks)
    }
}

/// The device's milliseconds between two recorded events, when both were.
fn elapsed(
    gpu: &Gpu,
    start: Option<&CudaEvent>,
    end: Option<&CudaEvent>,
) -> Result<Option<f64>, String> {
    match (start, end) {
        (Some(start), Some(end)) => start
            .elapsed_ms(end)
            .map(|ms| Some(f64::from(ms)))
            .map_err(|e| gpu.failed("the call's time was not read", e)),
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    /// The SHA-256 of the benchmark's `ipir/bench/src/cuda_fetch_native.cu` at commit `88fe02c`.
    const BENCHMARK_SHA256: &str =
        "a151a5f0c9cdb2af2e21c5b2a3949cced196ec752087fc426f011966f33cf8a8";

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

    #[test]
    fn the_errors_that_leave_the_context_unusable_lose_the_device_and_no_other_does() {
        for code in [
            Code::CUDA_ERROR_ILLEGAL_ADDRESS,
            Code::CUDA_ERROR_LAUNCH_FAILED,
            Code::CUDA_ERROR_ECC_UNCORRECTABLE,
            Code::CUDA_ERROR_MISALIGNED_ADDRESS,
        ] {
            assert!(gone(code), "{code:?}");
        }
        for code in [
            Code::CUDA_ERROR_OUT_OF_MEMORY,
            Code::CUDA_ERROR_INVALID_VALUE,
            Code::CUDA_ERROR_UNSUPPORTED_PTX_VERSION,
            Code::CUDA_ERROR_NO_DEVICE,
        ] {
            assert!(!gone(code), "{code:?}");
        }
    }

    #[test]
    fn the_known_failures_say_what_they_mean() {
        // CUDA 12's bindings over CUDA 13's NVRTC, as the loader words it.
        let panic = "Expected symbol in library: DlSym { desc: \"/usr/local/cuda/lib64/libnvrtc.so.13: undefined \
                     symbol: nvrtcGetNVVM\" }";
        let why = refused_library("the NVRTC library", panic);
        assert!(
            why.starts_with("the NVRTC library found lacks the function nvrtcGetNVVM that this add-on's bindings"),
            "{why}"
        );
        assert!(why.contains("another CUDA release") && why.contains("LD_LIBRARY_PATH"));
        assert_eq!(
            refused_library("the NVRTC library", "no such file"),
            "the NVRTC library could not be loaded (no such file)"
        );
        // An NVRTC newer than the driver.
        let why = refused_module(
            &DriverError(Code::CUDA_ERROR_UNSUPPORTED_PTX_VERSION),
            13000,
            13040,
        );
        assert!(why.contains("CUDA_ERROR_UNSUPPORTED_PTX_VERSION"), "{why}");
        assert!(
            why.contains(
                "The NVRTC library loaded is of CUDA 13.4, newer than the CUDA 13.0 the driver supports"
            ),
            "{why}"
        );
        assert!(why.contains(
            "put the NVRTC library of CUDA 13.0 (or of an older release of CUDA 13) first"
        ));
        let other = refused_module(&DriverError(Code::CUDA_ERROR_INVALID_IMAGE), 13000, 13000);
        assert!(!other.contains("newer"), "{other}");
        assert_eq!(
            (release(13000), release(12090)),
            ("13.0".to_string(), "12.9".to_string())
        );
    }
}
