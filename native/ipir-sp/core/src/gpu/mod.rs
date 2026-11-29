//! The answer on a GPU through `wgpu` (Metal on macOS, Vulkan on Linux): the backend `wgpu`, the shared device
//! bookkeeping ([`DeviceBackend`]) over this device ([`Wgpu`]).
//!
//! A table placed here is allocated on the device once, for its capacity ([`Layout`]): its cells in chunks of whole
//! rows, laid out row-major at the capacity's row stride, two cells a word, and every block's compiled matrix as
//! signed 32-bit words, column-major, in chunks of whole blocks; zero-filled. The blocks a copy brings are copied in one
//! submission (a table's build: one submission a block, each waited for before the next is staged). A call is answered
//! in one submission a batch of up to 32 requests: the requests unpacked, the first pass of every request in one scan
//! of the served blocks, the packing product of every block, the sums rounded and packed. Which blocks the device
//! holds, when a step is copied, which calls the CPU answers instead and what a failure does are the shared
//! bookkeeping's ([`crate::device`]); the device's errors raised outside an error scope are the table's whose work
//! raised them.
//!
//! A device opened with the workgroups of the block build (1,024 invocations, 32 KB of workgroup memory: asked for
//! where the adapter offers them) compiles a table's column blocks itself (`build.rs`, the NVIDIA benchmark's WGSL
//! block build of [`build_kernels`]): each compile one submission on the device's one queue, which the calls share, its
//! masks and matrix read back for the host, the block's cells and matrix left on the device and put in place by the
//! step that serves the block, with the copy's own kernels and nothing from the host.

mod build;
pub mod build_kernels;
mod device;
pub mod kernels;
mod table;

use crate::device::{
    BlockBuild, BuildFootprint, Built, Device, DeviceBackend, Footprint, Mode, NotOpened, Opened,
};
use crate::probe::{resizable_bar_hint, DeviceLimits, Settings, WGPU};
use crate::{CheckedRequest, MatrixWords, ServedBlock};
pub use build::{BuildTiming, InstallTiming, WgpuBlock};
#[doc(hidden)]
pub use device::take_compute_limits_as_defaults;
use device::{working_for, Gpu, Pipelines};
use std::any::Any;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use table::WgpuTable;
pub use table::{CallShape, Layout};

/// The `wgpu` backend: the answer backend on the process's GPU through `wgpu`.
pub type WgpuBackend = DeviceBackend<Wgpu>;

impl DeviceBackend<Wgpu> {
    /// The adapter in a few words (`Apple M4 Max, integrated GPU, Metal`).
    pub fn adapter(&self) -> String {
        self.device().gpu.describe()
    }

    /// The device's limits that decide how tables are laid out.
    pub fn limits(&self) -> DeviceLimits {
        self.device().gpu.device_limits()
    }

    /// How table `table` is laid out here, if it is open here.
    pub fn layout(&self, table: u64) -> Option<Layout> {
        self.part(table, |t| t.layout)
    }

    /// The buffers of cells and of matrices of table `table`, if it is open here.
    pub fn chunks(&self, table: u64) -> Option<(usize, usize)> {
        self.part(table, WgpuTable::chunks)
    }

    /// For tests only: destroys the device, as a driver reset or a removed card loses it. Every table on it fails at its
    /// next call, and no table is placed on it again.
    #[doc(hidden)]
    pub fn destroy_device(&self) {
        Device::lose(self.device());
    }

    /// For tests only: the device reports an error outside any error scope, raised while working for table `table`
    /// (or for no table).
    #[doc(hidden)]
    pub fn provoke_uncaptured_error(&self, table: Option<u64>) {
        let _working = table.map(working_for);
        self.device().gpu.provoke_uncaptured_error();
    }

    /// Why the device compiles no column block (it was opened without the workgroups the block build needs, or its
    /// shader compiler refused the build's kernels), or `None` when it compiles them.
    pub fn builds_refused(&self) -> Option<String> {
        self.device().build.as_ref().err().cloned()
    }

    /// For measurements: where the time of each compile and each install since the last call went (the latest 256 of
    /// each), taken.
    #[doc(hidden)]
    pub fn take_timings(&self) -> (Vec<BuildTiming>, Vec<InstallTiming>) {
        lock(&self.device().timings).take()
    }

    /// Bytes kept between compiles for the next ones: working buffers and each shape's constant tables (only without a
    /// memory budget; outside the budget's count, as no budget is set).
    pub fn kept_build_bytes(&self) -> u64 {
        self.device().kept_bytes()
    }

    /// For tests only: the next `count` compiles on the device fail once their submission has run, as one the device
    /// fails does.
    #[doc(hidden)]
    pub fn fail_next_builds(&self, count: u32) {
        self.device()
            .build_faults
            .fetch_add(count, Ordering::SeqCst);
    }

    /// For tests only: while `held`, the device's compiles wait and no set of them starts; let go, the next set takes
    /// every compile waiting.
    #[doc(hidden)]
    pub fn hold_sets(&self, held: bool) {
        self.device().builder.hold(held);
    }

    /// For tests only: the compiles waiting for a set.
    #[doc(hidden)]
    pub fn compiles_waiting(&self) -> usize {
        self.device().builder.waiting()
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

/// The `wgpu` backend's device: the process's GPU through `wgpu`, its kernels, and the largest buffer a table binds
/// (the device's limit, or a test's smaller one); the block build's kernels and what its compiles keep.
pub struct Wgpu {
    gpu: Arc<Gpu>,
    pipelines: Arc<Pipelines>,
    chunk_limit: u64,
    /// The block build's kernels every shape shares, or why the device compiles no block.
    build: Result<Arc<build::BuildPipelines>, String>,
    /// Whether compiles are timed on the device (timestamp queries), as calls are.
    timing: bool,
    /// Without a memory budget, what compiles that ended leave for the next ones.
    kept: Option<Mutex<build::Kept>>,
    /// Where the latest compiles' and installs' time went.
    timings: Mutex<build::Timings>,
    /// For tests only: compiles left to fail.
    build_faults: AtomicU32,
    /// The compiles waiting, gathered into sets.
    builder: build::Builder,
}

impl Wgpu {
    fn layout(&self, rows: usize, capacity: usize) -> Result<Layout, String> {
        Layout::new(rows, capacity, self.chunk_limit, self.gpu.binding_limit())
    }

    /// Takes one of the compiles the tests asked to fail, if any is left.
    fn take_build_fault(&self) -> bool {
        self.build_faults
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
            .is_ok()
    }
}

impl Device for Wgpu {
    const NAME: &'static str = WGPU;
    type Table = WgpuTable;

    /// Opens the process's GPU (a software adapter only with `settings.testing.allow_software`; with a test's buffer
    /// limit, `settings.testing.device_buffer_bytes`) and compiles the kernels, and the block build's (once a process; a
    /// device that cannot run them compiles no block, and answers all the same).
    fn open(settings: &Settings) -> Result<Opened<Self>, NotOpened> {
        let gpu = device::open(&settings.testing).map_err(|why| NotOpened {
            why,
            adapter: None,
            limits: None,
        })?;
        let (adapter, limits) = (gpu.describe(), gpu.device_limits());
        let pipelines = gpu
            .pipelines(settings.testing.kernel_fault)
            .map_err(|why| NotOpened {
                why,
                adapter: Some(adapter.clone()),
                limits: Some(limits),
            })?;
        let binding = gpu.binding_limit();
        let chunk_limit = settings
            .testing
            .chunk_bytes
            .map_or(binding, |forced| forced.min(binding));
        let build = gpu.build.pipelines(&gpu);
        Ok(Opened {
            device: Wgpu {
                gpu,
                pipelines,
                chunk_limit,
                build,
                timing: settings.timing,
                kept: settings
                    .memory_budget
                    .is_none()
                    .then(|| Mutex::new(build::Kept::default())),
                timings: Mutex::new(build::Timings::default()),
                build_faults: AtomicU32::new(0),
                builder: build::Builder::default(),
            },
            adapter,
            limits: Some(limits),
        })
    }

    fn footprint(&self, rows: usize, capacity: usize) -> Result<Footprint, String> {
        let layout = self.layout(rows, capacity)?;
        Ok(Footprint {
            resident: layout.resident,
            scratch: layout.scratch,
        })
    }

    fn allocate(&self, number: u64, rows: usize, capacity: usize) -> Result<WgpuTable, String> {
        let layout = self.layout(rows, capacity)?;
        let _working = working_for(number);
        WgpuTable::allocate(&self.gpu, number, layout)
    }

    fn scratch(&self, table: &WgpuTable, served: usize, count: usize, mode: Mode) -> u64 {
        table.layout.call(served, count, mode).scratch_bytes
    }

    /// One submission for all of `blocks`, waited for with `wait`.
    fn copy(
        &self,
        table: &WgpuTable,
        blocks: &[(Arc<ServedBlock>, MatrixWords)],
        wait: bool,
    ) -> Result<u64, String> {
        let _working = working_for(table.number);
        let submission = table.upload(&self.gpu, &self.pipelines, blocks)?;
        if wait {
            table.wait_for(&self.gpu, submission)?;
        }
        Ok(1)
    }

    fn run(
        &self,
        table: &WgpuTable,
        served: usize,
        requests: &[CheckedRequest],
        mode: Mode,
        timing: bool,
    ) -> Result<(Vec<u8>, Option<f64>), String> {
        let _working = working_for(table.number);
        table.run(&self.gpu, &self.pipelines, served, requests, mode, timing)
    }

    fn lost(&self) -> Option<String> {
        self.gpu.check_lost().err()
    }

    /// The chunk limit: no buffer of a table is larger.
    fn largest_buffer(&self) -> u64 {
        self.chunk_limit
    }

    fn try_allocate(&self, bytes: u64) -> Result<(), String> {
        self.gpu.try_allocate(bytes)
    }

    /// Errors outside an error scope raised while working for table `number`.
    fn reported(&self, number: u64) -> Vec<String> {
        self.gpu.take_uncaptured_for(number)
    }

    fn unattributed(&self) -> Vec<String> {
        self.gpu.unattributed()
    }

    /// Resizable BAR, on an NVIDIA card under Vulkan that refused a buffer for memory.
    fn hint(&self, why: &str) -> Option<String> {
        resizable_bar_hint(self.gpu.info.vendor, &device::api(&self.gpu.info), why)
    }

    /// Destroys the device, as a driver reset or a removed card loses it.
    fn lose(&self) -> bool {
        self.gpu.device.destroy();
        // The device reports its loss through its callback as it is polled.
        let _ = self.gpu.device.poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(std::time::Duration::from_secs(10)),
        });
        true
    }

    /// When the device was opened with the block build's workgroups and its kernels compiled.
    fn compiles(&self) -> bool {
        self.build.is_ok()
    }

    fn build_footprint(&self, rows: usize) -> Result<BuildFootprint, String> {
        build::build_footprint(&self.gpu, rows)
    }

    fn compile(&self, build: &BlockBuild<'_>) -> Result<Built, String> {
        self.compile_block(build, false)
            .map(|compiled| compiled.built)
    }

    /// One submission for all of `blocks`, waited for with `wait`.
    fn install(
        &self,
        table: &WgpuTable,
        blocks: &[(usize, &(dyn Any + Send + Sync))],
        wait: bool,
    ) -> Result<u64, String> {
        let _working = working_for(table.number);
        build::install(self, table, blocks, wait)
    }
}
