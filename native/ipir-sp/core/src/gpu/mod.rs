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

mod device;
pub mod kernels;
mod table;

use crate::backend::{AnswerBackend, CpuBackend};
use crate::device::{Device, DeviceBackend, Footprint, Mode, NotOpened, Opened};
use crate::probe::{resizable_bar_hint, DeviceLimits, Settings, WGPU};
use crate::{CheckedRequest, MatrixWords, ServedBlock, Table};
use device::{working_for, Gpu, Pipelines};
use ipir_sp_client::profile::RING;
use std::any::Any;
use std::sync::Arc;
use std::time::Instant;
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
        let gpu = &self.device().gpu;
        gpu.device.destroy();
        // The device reports its loss through its callback as it is polled.
        let _ = gpu.device.poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(std::time::Duration::from_secs(10)),
        });
    }

    /// For tests only: the device reports an error outside any error scope, raised while working for table `table`
    /// (or for no table).
    #[doc(hidden)]
    pub fn provoke_uncaptured_error(&self, table: Option<u64>) {
        let _working = table.map(working_for);
        self.device().gpu.provoke_uncaptured_error();
    }
}

/// What a panic said, when it said it as text.
fn panic_text(panic: &(dyn Any + Send)) -> String {
    panic
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| panic.downcast_ref::<&str>().map(|text| text.to_string()))
        .unwrap_or_else(|| "no message".to_string())
}

/// The `wgpu` backend's device: the process's GPU through `wgpu`, its kernels, and the largest buffer a table binds
/// (the device's limit, or a test's smaller one).
pub struct Wgpu {
    gpu: Arc<Gpu>,
    pipelines: Arc<Pipelines>,
    chunk_limit: u64,
}

impl Wgpu {
    fn layout(&self, rows: usize, capacity: usize) -> Result<Layout, String> {
        Layout::new(rows, capacity, self.chunk_limit, self.gpu.binding_limit())
    }
}

impl Device for Wgpu {
    const NAME: &'static str = WGPU;
    type Table = WgpuTable;

    /// Opens the process's GPU (see `device::open` for the test switches it honours) and compiles the kernels.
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
        Ok(Opened {
            device: Wgpu {
                gpu,
                pipelines,
                chunk_limit,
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
}

/// What the probe of `wgpu` found.
pub(crate) struct ProbeOutcome {
    pub adapter: Option<String>,
    pub limits: Option<DeviceLimits>,
    pub ms: f64,
    pub result: Result<Arc<WgpuBackend>, String>,
    /// What to check on the card without resizable BAR, when that is the likely cause.
    pub hint: Option<String>,
}

/// Rows and columns of the probe's table.
const PROBE_ROWS: usize = 2048;
/// Requests of the probe's call.
const PROBE_REQUESTS: usize = 32;

/// A fixed stream of 32-bit words (the low bits of `lowbias32` of the position and a salt).
fn stream(index: u32, salt: u32) -> u32 {
    let mut x = index ^ salt.wrapping_mul(0x9e37_79b9);
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb_352d);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846c_a68b);
    x ^ (x >> 16)
}

/// The probe's call: 32 requests to a table of `rows` rows with the profile's magic and the table's setup identifier,
/// their key and selection words from the fixed stream (an answer is a function of a request's bytes alone).
fn probe_call(rows: usize) -> Result<Vec<u8>, String> {
    let id = crate::setup_id(rows).map_err(|e| e.to_string())?;
    let magic = *ipir_sp_client::native_profile(rows, RING)
        .map_err(|e| e.to_string())?
        .request_magic();
    let each = ipir_sp_client::profile::request_bytes(rows);
    let mut call = Vec::with_capacity(PROBE_REQUESTS * each);
    for r in 0..PROBE_REQUESTS {
        call.extend(magic);
        call.extend(id);
        let body = each - 36;
        call.extend((0..body).map(|i| stream((r * each + i) as u32, 2) as u8));
    }
    Ok(call)
}

/// Opens the device, answers the probe's call on a table of 2,048 × 2,048 and compares its bytes with the CPU's, then
/// allocates and frees one buffer of the largest size a table will bind (the smaller of the device's limit, 1 GiB and
/// the memory budget).
pub(crate) fn probe(settings: &Settings) -> ProbeOutcome {
    let start = Instant::now();
    let fail = |adapter, limits, why: String, hint| ProbeOutcome {
        adapter,
        limits,
        ms: start.elapsed().as_secs_f64() * 1e3,
        result: Err(why),
        hint,
    };
    let opened = match Wgpu::open(settings) {
        Ok(opened) => opened,
        Err(not) => return fail(not.adapter, not.limits, not.why, None),
    };
    let device = Arc::new(opened.device);
    let (adapter, limits) = (Some(opened.adapter), opened.limits);
    // The probe's table on a backend of its own, outside the budget: the budget is for the tables of the process.
    let trial = Arc::new(WgpuBackend::new(device.clone(), settings.timing, None));
    if let Err(why) = check_answers(&trial) {
        let hint = device.hint(&why);
        return fail(adapter, limits, why, hint);
    }
    // The largest buffer a table allocates, within the budget.
    let largest = device.largest_buffer();
    let largest = settings
        .memory_budget
        .map_or(largest, |budget| budget.min(largest));
    if let Err(why) = device.try_allocate(largest) {
        let why = format!(
            "the device refused a buffer of {largest} bytes, the largest a table binds ({why})"
        );
        let hint = device.hint(&why);
        return fail(adapter, limits, why, hint);
    }
    let backend = Arc::new(WgpuBackend::new(
        device,
        settings.timing,
        settings.memory_budget,
    ));
    ProbeOutcome {
        adapter,
        limits,
        ms: start.elapsed().as_secs_f64() * 1e3,
        result: Ok(backend),
        hint: None,
    }
}

/// The outcome of a probe that panicked: the backend failed, with what the panic said.
pub(crate) fn probe_panicked(panic: &(dyn Any + Send)) -> ProbeOutcome {
    ProbeOutcome {
        adapter: None,
        limits: None,
        ms: 0.0,
        result: Err(format!("the probe panicked ({})", panic_text(panic))),
        hint: None,
    }
}

/// Builds the probe's table on `trial`, answers the probe's call there and on the CPU, and compares the bytes.
fn check_answers(trial: &Arc<WgpuBackend>) -> Result<(), String> {
    let rows = PROBE_ROWS;
    let cells: Vec<u16> = (0..rows * RING)
        .map(|i| stream(i as u32, 1) as u16)
        .collect();
    let backend: Arc<dyn AnswerBackend> = trial.clone();
    let (table, _) = Table::build(rows, 1, vec![cells], backend).map_err(|e| e.to_string())?;
    if table.backend() != WGPU {
        return Err(table
            .info()
            .backend_reason
            .unwrap_or_else(|| "the probe's table was not placed on the device".to_string()));
    }
    let call = probe_call(rows)?;
    let requests = table.check_call(&call).map_err(|e| e.to_string())?;
    let view = table.view();
    let on_device = trial.answer_encoded(&view, &requests).map_err(|f| f.0)?;
    if on_device.by.is_some() {
        return Err("the probe's call was not answered on the device".to_string());
    }
    let on_cpu = CpuBackend
        .answer_encoded(&view, &requests)
        .map_err(|f| f.0)?;
    if on_device.bodies != on_cpu.bodies {
        let each = on_cpu.bodies.len() / PROBE_REQUESTS;
        let differ = on_device
            .bodies
            .chunks(each)
            .zip(on_cpu.bodies.chunks(each))
            .filter(|(a, b)| a != b)
            .count();
        return Err(format!(
            "answers differ from the CPU's on the probe's table ({differ} of {PROBE_REQUESTS} answers)"
        ));
    }
    Ok(())
}
