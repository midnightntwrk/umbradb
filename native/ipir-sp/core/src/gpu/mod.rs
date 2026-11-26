//! The answer on a GPU through `wgpu` (Metal on macOS, Vulkan on Linux): the backend `wgpu`.
//!
//! A table placed here is allocated on the device once, for its capacity ([`Layout`]): its cells in chunks of whole
//! rows, laid out row-major at the capacity's row stride, two cells a word, and every block's compiled matrix as
//! signed 32-bit words, column-major, in chunks of whole blocks; zero-filled. A block set ([`TableChange::BlockCompiled`])
//! is recorded at once and copied to the device outside the table's lock, by a thread of its own or by the next call,
//! whichever comes first. A call is answered in one submission a batch of up to 32 requests: the requests unpacked,
//! the first pass of every request in one scan of the served blocks, the packing product of every block, the sums
//! rounded and packed; the host checks the requests and writes the answers' heads (the table's part).
//!
//! A call asked against blocks the device no longer holds (a block set since) is answered by the CPU, and so is a
//! call whose scratch memory does not fit the memory budget; neither is a failure. A failure of the device (a lost
//! device, an allocation it refuses, a mapping error) fails the call: its table answers it with the CPU and moves to
//! the CPU for good.

mod device;
pub mod kernels;
mod table;

use crate::backend::{AnswerBackend, AnswerFailure, CpuBackend, Encoded, TableChange, CPU};
use crate::probe::{resizable_bar_hint, DeviceLimits, Settings, WGPU};
use crate::{CheckedRequest, Table, TableView};
use device::{Gpu, Pipelines};
use ipir_sp_client::profile::RING;
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Instant;
use table::{holds, DeviceTable};
pub use table::{CallShape, Layout, Mode, MATRIX_BYTES, MAX_BATCH};

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 64-bit little-endian values.
fn u64s(bytes: &[u8]) -> Vec<u64> {
    bytes
        .chunks_exact(8)
        .map(|b| u64::from_le_bytes(b.try_into().expect("8 bytes")))
        .collect()
}

fn mib(bytes: u64) -> String {
    format!("{:.1} MiB", bytes as f64 / (1u64 << 20) as f64)
}

/// A failure a test makes happen: the next of its kind fails as an allocation the device refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    /// Opening a table (its allocation).
    Open,
    /// Setting a block (its upload).
    SetBlock,
    /// A call.
    Call,
}

#[derive(Default)]
struct Faults {
    open: u32,
    set_block: u32,
    call: u32,
}

/// What a call's scratch memory may take on the device: the budget less the tables' resident bytes, or 1 GiB without
/// a budget. Calls wait for room; one call always runs.
#[derive(Default)]
struct Gate {
    held: Mutex<u64>,
    freed: Condvar,
}

struct Permit<'a> {
    gate: &'a Gate,
    bytes: u64,
}

impl Gate {
    fn take(&self, bytes: u64, room: u64) -> Permit<'_> {
        let mut held = lock(&self.held);
        while *held > 0 && *held + bytes > room {
            held = self
                .freed
                .wait(held)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        *held += bytes;
        Permit { gate: self, bytes }
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        *lock(&self.gate.held) -= self.bytes;
        self.gate.freed.notify_all();
    }
}

/// Scratch memory calls may hold at once without a memory budget.
const SCRATCH_WITHOUT_BUDGET: u64 = 1 << 30;

struct Inner {
    gpu: Arc<Gpu>,
    pipelines: Arc<Pipelines>,
    budget: Option<u64>,
    chunk_limit: u64,
    timing: bool,
    tables: Mutex<HashMap<u64, Arc<DeviceTable>>>,
    gate: Gate,
    faults: Mutex<Faults>,
}

/// The backend `wgpu`: one device of the process, shared by the tables placed on it.
pub struct WgpuBackend {
    inner: Arc<Inner>,
}

/// What a call came to on the device.
enum Called {
    Done(Vec<u8>, Option<f64>),
    /// The device no longer holds the blocks the call was asked against: the CPU answers it.
    Stale,
    /// The call's scratch memory does not fit the budget: the CPU answers it, with this warning.
    OverBudget(String),
}

impl WgpuBackend {
    fn new(
        gpu: Arc<Gpu>,
        pipelines: Arc<Pipelines>,
        settings: &Settings,
        budget: Option<u64>,
    ) -> Self {
        let binding = gpu.binding_limit();
        Self {
            inner: Arc::new(Inner {
                chunk_limit: settings
                    .testing
                    .chunk_bytes
                    .map_or(binding, |forced| forced.min(binding)),
                gpu,
                pipelines,
                budget,
                timing: settings.timing,
                tables: Mutex::new(HashMap::new()),
                gate: Gate::default(),
                faults: Mutex::new(Faults::default()),
            }),
        }
    }

    /// The adapter in a few words (`Apple M4 Max, integrated GPU, Metal`).
    pub fn adapter(&self) -> String {
        self.inner.gpu.describe()
    }

    /// The device's limits that decide how tables are laid out.
    pub fn limits(&self) -> DeviceLimits {
        self.inner.gpu.device_limits()
    }

    /// Bytes held on the device for every table open here.
    pub fn total_device_bytes(&self) -> u64 {
        lock(&self.inner.tables)
            .values()
            .map(|t| t.layout.resident)
            .sum()
    }

    /// How table `table` is laid out here, if it is open here.
    pub fn layout(&self, table: u64) -> Option<Layout> {
        lock(&self.inner.tables).get(&table).map(|t| t.layout)
    }

    /// The buffers of cells and of matrices of table `table`, if it is open here.
    pub fn chunks(&self, table: u64) -> Option<(usize, usize)> {
        lock(&self.inner.tables).get(&table).map(|t| t.chunks())
    }

    /// For tests only: the next `fault` fails as an allocation the device refused.
    pub fn inject(&self, fault: Fault) {
        let mut faults = lock(&self.inner.faults);
        match fault {
            Fault::Open => faults.open += 1,
            Fault::SetBlock => faults.set_block += 1,
            Fault::Call => faults.call += 1,
        }
    }

    /// The first pass alone, unrounded: `count × cols` values modulo 2^54, request-major (upstream's `dot` a column).
    /// For checks only.
    pub fn first_pass(
        &self,
        view: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<u64>, AnswerFailure> {
        self.words(view, requests, Mode::FirstPass)
    }

    /// The packing product alone (the compiled matrices times the key words, modulo 2^54): `count × cols` values,
    /// request-major. For checks only.
    pub fn packing_product(
        &self,
        view: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<u64>, AnswerFailure> {
        self.words(view, requests, Mode::Packing)
    }

    fn words(
        &self,
        view: &TableView<'_>,
        requests: &[CheckedRequest],
        mode: Mode,
    ) -> Result<Vec<u64>, AnswerFailure> {
        match self.inner.call(view, requests, mode)? {
            Called::Done(bytes, _) => Ok(u64s(&bytes)),
            Called::Stale => Err(AnswerFailure(
                "the device no longer holds the blocks asked against".to_string(),
            )),
            Called::OverBudget(why) => Err(AnswerFailure(why)),
        }
    }
}

impl Inner {
    fn take_fault(&self, fault: Fault) -> bool {
        let mut faults = lock(&self.faults);
        let count = match fault {
            Fault::Open => &mut faults.open,
            Fault::SetBlock => &mut faults.set_block,
            Fault::Call => &mut faults.call,
        };
        if *count > 0 {
            *count -= 1;
            true
        } else {
            false
        }
    }

    fn table(&self, number: u64) -> Option<Arc<DeviceTable>> {
        lock(&self.tables).get(&number).cloned()
    }

    fn resident(&self) -> u64 {
        lock(&self.tables).values().map(|t| t.layout.resident).sum()
    }

    /// Copies every block set and not yet on the device. A failure ends the table's use of the device.
    fn bring_up_to_date(&self, table: &DeviceTable) -> Result<(), String> {
        let mut physical = table.write();
        if table.released.load(Ordering::Acquire) {
            return Ok(());
        }
        let result = (|| {
            for block in table.pending(&physical)? {
                if self.take_fault(Fault::SetBlock) {
                    return Err(format!(
                        "out of memory: the device refused a buffer while block {} was set (a test's fault)",
                        block.index()
                    ));
                }
                table.upload(&self.gpu, &self.pipelines, &block)?;
                let index = block.index();
                physical[index] = Some(block);
            }
            Ok(())
        })();
        if let Err(why) = &result {
            table.fail(why);
        }
        result
    }

    /// Copies the blocks set to the device on a thread of its own, unless one is at it.
    fn schedule_upload(self: &Arc<Self>, table: Arc<DeviceTable>) {
        if table.upload_scheduled.swap(true, Ordering::AcqRel) {
            return;
        }
        let inner = self.clone();
        let mine = table.clone();
        let spawned = std::thread::Builder::new()
            .name("ipir-sp-wgpu-upload".to_string())
            .spawn(move || loop {
                let table = &mine;
                // A failure is recorded in the table; its next call reports it.
                let _ = inner.bring_up_to_date(table);
                table.upload_scheduled.store(false, Ordering::Release);
                let more = !table.released.load(Ordering::Acquire)
                    && table.failed().is_none()
                    && table.pending(&table.read()).is_ok_and(|p| !p.is_empty());
                if !more || table.upload_scheduled.swap(true, Ordering::AcqRel) {
                    break;
                }
            });
        if spawned.is_err() {
            // The next call copies them.
            table.upload_scheduled.store(false, Ordering::Release);
        }
    }

    /// A call in batches of at most [`MAX_BATCH`] requests, under the device's read lock, against the blocks of
    /// `view`.
    fn call(
        &self,
        view: &TableView<'_>,
        requests: &[CheckedRequest],
        mode: Mode,
    ) -> Result<Called, AnswerFailure> {
        let table = self.table(view.number()).ok_or_else(|| {
            AnswerFailure("the wgpu backend does not hold this table".to_string())
        })?;
        if let Some(why) = table.failed() {
            return Err(AnswerFailure(why));
        }
        if self.take_fault(Fault::Call) {
            let why = "out of memory: the device refused a buffer during a call (a test's fault)"
                .to_string();
            table.fail(&why);
            return Err(AnswerFailure(why));
        }
        self.gpu.check_lost().map_err(AnswerFailure)?;
        let blocks = view.blocks();
        let served = blocks.len();
        let scratch = requests
            .chunks(MAX_BATCH)
            .map(|batch| table.layout.call(served, batch.len(), mode).scratch_bytes)
            .max()
            .unwrap_or(0);
        let resident = self.resident();
        if let Some(budget) = self.budget {
            if resident + scratch > budget {
                return Ok(Called::OverBudget(format!(
                    "a call of {} requests needs {} of scratch on the device, and the memory budget of {} has {} \
                     beside the tables' {}: the CPU answered it",
                    requests.len(),
                    mib(scratch),
                    mib(budget),
                    mib(budget.saturating_sub(resident)),
                    mib(resident)
                )));
            }
        }
        let room = self.budget.map_or(SCRATCH_WITHOUT_BUDGET, |budget| {
            budget.saturating_sub(resident)
        });
        let _permit = self.gate.take(scratch, room);
        // Each turn either answers, or copies the blocks set since the last turn; blocks set without end would keep it
        // turning, so after a few turns the CPU answers.
        for _ in 0..8 {
            if table.released.load(Ordering::Acquire) {
                return Ok(Called::Stale);
            }
            {
                let physical = table.read();
                if holds(&physical, blocks) {
                    let mut bytes = Vec::new();
                    let mut device_ms: Option<f64> = None;
                    for batch in requests.chunks(MAX_BATCH) {
                        let (out, ms) = table
                            .run(&self.gpu, &self.pipelines, served, batch, mode, self.timing)
                            .map_err(|why| {
                                table.fail(&why);
                                AnswerFailure(why)
                            })?;
                        bytes.extend(out);
                        device_ms = match (device_ms, ms) {
                            (Some(a), Some(b)) => Some(a + b),
                            (None, ms) => ms,
                            (a, None) => a,
                        };
                    }
                    let uncaptured = self.gpu.take_uncaptured();
                    if !uncaptured.is_empty() {
                        let why = format!("the device reported {}", uncaptured.join("; "));
                        table.fail(&why);
                        return Err(AnswerFailure(why));
                    }
                    return Ok(Called::Done(bytes, device_ms));
                }
            }
            if !table.current(blocks) {
                return Ok(Called::Stale);
            }
            self.bring_up_to_date(&table).map_err(AnswerFailure)?;
        }
        Ok(Called::Stale)
    }
}

impl AnswerBackend for WgpuBackend {
    fn name(&self) -> &str {
        WGPU
    }

    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure> {
        match self.inner.call(table, requests, Mode::Sums)? {
            Called::Done(bytes, _) => Ok(u64s(&bytes)
                .chunks_exact(table.cols())
                .map(<[u64]>::to_vec)
                .collect()),
            Called::Stale | Called::OverBudget(_) => CpuBackend.answer(table, requests),
        }
    }

    fn answer_encoded(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Encoded, AnswerFailure> {
        match self.inner.call(table, requests, Mode::Answer)? {
            Called::Done(bodies, device_ms) => Ok(Encoded {
                bodies,
                device_ms,
                ..Encoded::default()
            }),
            Called::Stale => Ok(Encoded {
                by: Some(CPU.to_string()),
                ..CpuBackend.answer_encoded(table, requests)?
            }),
            Called::OverBudget(warning) => Ok(Encoded {
                by: Some(CPU.to_string()),
                warnings: vec![warning],
                ..CpuBackend.answer_encoded(table, requests)?
            }),
        }
    }

    fn open(&self, table: u64, rows: usize, capacity: usize) -> Result<(), AnswerFailure> {
        let inner = &self.inner;
        if inner.take_fault(Fault::Open) {
            return Err(AnswerFailure(
                "out of memory: the device refused a buffer of the table (a test's fault)"
                    .to_string(),
            ));
        }
        inner.gpu.check_lost().map_err(AnswerFailure)?;
        let layout = Layout::new(rows, capacity, inner.chunk_limit, inner.gpu.binding_limit())
            .map_err(AnswerFailure)?;
        let mut tables = lock(&inner.tables);
        if let Some(budget) = inner.budget {
            let resident: u64 = tables.values().map(|t| t.layout.resident).sum();
            let scratch = tables
                .values()
                .map(|t| t.layout.scratch)
                .chain([layout.scratch])
                .max()
                .unwrap_or(0);
            if resident + layout.resident + scratch > budget {
                return Err(AnswerFailure(format!(
                    "it needs {} on the device ({} of cells, {} of compiled matrices) and {} for a call of 32; the \
                     memory budget of {} has {} beside the {} of the tables already there",
                    mib(layout.resident),
                    mib((rows * capacity * RING * 2) as u64),
                    mib(capacity as u64 * MATRIX_BYTES),
                    mib(scratch),
                    mib(budget),
                    mib(budget.saturating_sub(resident)),
                    mib(resident)
                )));
            }
        }
        let allocated = DeviceTable::allocate(&inner.gpu, layout).map_err(AnswerFailure)?;
        tables.insert(table, Arc::new(allocated));
        Ok(())
    }

    fn changed(&self, table: u64, change: TableChange<'_>) {
        let inner = &self.inner;
        match change {
            TableChange::BlockCompiled { block } => {
                if let Some(device) = inner.table(table) {
                    device.set(block);
                    inner.schedule_upload(device);
                }
            }
            TableChange::Released => {
                if let Some(device) = lock(&inner.tables).remove(&table) {
                    device.released.store(true, Ordering::Release);
                }
            }
            TableChange::Built { .. } | TableChange::Served { .. } => {}
        }
    }

    fn device_bytes(&self, table: u64) -> u64 {
        self.layout(table).map_or(0, |layout| layout.resident)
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
    let gpu = match device::open(&settings.testing) {
        Ok(gpu) => gpu,
        Err(why) => return fail(None, None, why, None),
    };
    let (adapter, limits) = (Some(gpu.describe()), Some(gpu.device_limits()));
    let hint = |why: &str| resizable_bar_hint(gpu.info.vendor, &device::api(&gpu.info), why);
    let pipelines = match gpu.pipelines(settings.testing.kernel_fault) {
        Ok(pipelines) => pipelines,
        Err(why) => return fail(adapter, limits, why, None),
    };
    // The probe's table on a backend of its own, outside the budget: the budget is for the tables of the process.
    let trial = Arc::new(WgpuBackend::new(
        gpu.clone(),
        pipelines.clone(),
        settings,
        None,
    ));
    if let Err(why) = check_answers(&trial) {
        let hint = hint(&why);
        return fail(adapter, limits, why, hint);
    }
    let largest = settings
        .memory_budget
        .map_or(gpu.binding_limit(), |budget| {
            budget.min(gpu.binding_limit())
        });
    if let Err(why) = gpu.try_allocate(largest) {
        let why = format!(
            "the device refused a buffer of {largest} bytes, the largest a table binds ({why})"
        );
        let hint = hint(&why);
        return fail(adapter, limits, why, hint);
    }
    let backend = Arc::new(WgpuBackend::new(
        gpu,
        pipelines,
        settings,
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
