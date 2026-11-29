//! The answer on a GPU through `wgpu` (Metal on macOS, Vulkan on Linux): the backend `wgpu`.
//!
//! A table placed here is allocated on the device once, for its capacity ([`Layout`]): its cells in chunks of whole
//! rows, laid out row-major at the capacity's row stride, two cells a word, and every block's compiled matrix as
//! signed 32-bit words, column-major, in chunks of whole blocks; zero-filled. The blocks of one step of a table (a
//! build, a block put in place, a set served together: one [`AnswerBackend::changes`]) are recorded at once, without
//! waiting for anything, and copied to the device together, in one submission, outside the table's lock, by a thread
//! of its own or by the next call, whichever comes first. A call is answered in one submission a batch of up to 32
//! requests: the requests unpacked, the first pass of every request in one scan of the served blocks, the packing
//! product of every block, the sums rounded and packed; the host checks the requests and writes the answers' heads
//! (the table's part).
//!
//! A call is answered on the device only when the device holds exactly the blocks it was asked against (compared by
//! identity), so a device's answer is made at the generation of the call's view ([`TableView::generation`]). A call
//! asked against blocks the device no longer holds (a step since) is answered by the CPU, and so is a call whose
//! scratch memory does not fit the memory budget; neither is a failure. A failure of the device (a lost device, an
//! allocation it refuses, a mapping error, while it answers or while it copies a step) fails the call: its table
//! answers it with the CPU and moves to the CPU for good, each later answer with a warning.

mod device;
pub mod kernels;
mod table;

use crate::backend::{AnswerBackend, AnswerFailure, Ask, CpuBackend, Encoded, TableChange, CPU};
use crate::device::table::{holds, DeviceTable};
use crate::device::{words, Device, Footprint, Mode, NotOpened, Opened, MATRIX_BYTES, MAX_BATCH};
use crate::probe::{resizable_bar_hint, DeviceLimits, Settings, WGPU};
use crate::{CheckedRequest, MatrixWords, ServedBlock, Table, TableView};
use device::{working_for, Gpu, Pipelines};
use ipir_sp_client::profile::RING;
use std::any::Any;
use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Instant;
use table::WgpuTable;
pub use table::{CallShape, Layout};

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

/// What a panic said, when it said it as text.
fn panic_text(panic: &(dyn Any + Send)) -> String {
    panic
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| panic.downcast_ref::<&str>().map(|text| text.to_string()))
        .unwrap_or_else(|| "no message".to_string())
}

/// Clears a table's "copy scheduled" mark when dropped, whatever the copy did, so a later step schedules one again.
struct Scheduled<'a>(&'a AtomicBool);

impl Drop for Scheduled<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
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
    device: Arc<Wgpu>,
    budget: Option<u64>,
    timing: bool,
    /// The tables open here. Held only to look a table up, add or remove one: never while the device works, so that
    /// a table told of a change never waits for another's allocation.
    tables: Mutex<HashMap<u64, Arc<DeviceTable<WgpuTable>>>>,
    /// Orders the tables' allocations, so that each is checked against the budget with those before it.
    opening: Mutex<()>,
    gate: Gate,
    faults: Mutex<Faults>,
    uploads: Mutex<Uploads>,
    uploads_freed: Condvar,
    /// The priority the last thread that copied steps to the device ran at, read back from the system: for tests.
    upload_priority: Mutex<Option<crate::Priority>>,
}

/// The copies of tables' steps to the device: counted, and held for tests.
#[derive(Default)]
struct Uploads {
    held: bool,
    /// The copying thread waits after each copy it ended ([`WgpuBackend::hold_ended_copies`]).
    ended_held: bool,
    /// Copies the copying thread ended and waits after.
    ended_waiting: usize,
    counts: UploadCounts,
}

/// The copies of tables' steps to the device since the backend was opened: for tests and measurements.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UploadCounts {
    /// Times blocks were copied: each copies every block set since the last, one step's or more.
    pub copies: u64,
    /// Submissions those copies made: one each.
    pub submissions: u64,
    /// Blocks copied.
    pub blocks: u64,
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
    fn new(device: Arc<Wgpu>, timing: bool, budget: Option<u64>) -> Self {
        Self {
            inner: Arc::new(Inner {
                device,
                budget,
                timing,
                tables: Mutex::new(HashMap::new()),
                opening: Mutex::new(()),
                gate: Gate::default(),
                faults: Mutex::new(Faults::default()),
                uploads: Mutex::new(Uploads::default()),
                uploads_freed: Condvar::new(),
                upload_priority: Mutex::new(None),
            }),
        }
    }

    /// The adapter in a few words (`Apple M4 Max, integrated GPU, Metal`).
    pub fn adapter(&self) -> String {
        self.inner.device.gpu.describe()
    }

    /// The device's limits that decide how tables are laid out.
    pub fn limits(&self) -> DeviceLimits {
        self.inner.device.gpu.device_limits()
    }

    /// Bytes held on the device for every table open here.
    pub fn total_device_bytes(&self) -> u64 {
        lock(&self.inner.tables)
            .values()
            .map(|t| t.footprint.resident)
            .sum()
    }

    /// How table `table` is laid out here, if it is open here.
    pub fn layout(&self, table: u64) -> Option<Layout> {
        lock(&self.inner.tables).get(&table).map(|t| t.part.layout)
    }

    /// The buffers of cells and of matrices of table `table`, if it is open here.
    pub fn chunks(&self, table: u64) -> Option<(usize, usize)> {
        lock(&self.inner.tables)
            .get(&table)
            .map(|t| t.part.chunks())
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

    /// For tests only: while `hold` is true, the thread that copies a table's steps to the device waits before it
    /// copies, so the device keeps the blocks it holds; a call still brings the device up to date itself.
    pub fn hold_uploads(&self, hold: bool) {
        lock(&self.inner.uploads).held = hold;
        self.inner.uploads_freed.notify_all();
    }

    /// For tests only: while `hold` is true, the thread that copies a table's steps to the device waits after each copy
    /// it ended, before it goes on; [`WgpuBackend::ended_copies_waiting`] counts the copies it waits after.
    #[doc(hidden)]
    pub fn hold_ended_copies(&self, hold: bool) {
        lock(&self.inner.uploads).ended_held = hold;
        self.inner.uploads_freed.notify_all();
    }

    /// For tests only: the copies the copying thread ended and waits after ([`WgpuBackend::hold_ended_copies`]).
    #[doc(hidden)]
    pub fn ended_copies_waiting(&self) -> usize {
        lock(&self.inner.uploads).ended_waiting
    }

    /// For tests only: destroys the device, as a driver reset or a removed card loses it. Every table on it fails at its
    /// next call, and no table is placed on it again.
    #[doc(hidden)]
    pub fn destroy_device(&self) {
        let gpu = &self.inner.device.gpu;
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
        self.inner.device.gpu.provoke_uncaptured_error();
    }

    /// For tests only: the priority the last thread that copied a table's steps to the device ran at, as the system
    /// reported it on that thread.
    #[doc(hidden)]
    pub fn upload_thread_priority(&self) -> Option<crate::Priority> {
        *lock(&self.inner.upload_priority)
    }

    /// The copies of tables' steps to the device since the backend was opened.
    pub fn upload_counts(&self) -> UploadCounts {
        lock(&self.inner.uploads).counts
    }

    /// Whether the copies are held ([`WgpuBackend::hold_uploads`]).
    pub fn uploads_held(&self) -> bool {
        lock(&self.inner.uploads).held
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

    fn table(&self, number: u64) -> Option<Arc<DeviceTable<WgpuTable>>> {
        lock(&self.tables).get(&number).cloned()
    }

    fn resident(&self) -> u64 {
        lock(&self.tables)
            .values()
            .map(|t| t.footprint.resident)
            .sum()
    }

    /// Copies every block set and not yet on the device, under the table's physical lock: a call sees the device before
    /// or after the copy, never in between. The copy waits first until every call made against the blocks the device
    /// holds has been answered, so that those calls are answered by the device and not left for the CPU.
    ///
    /// - A step (the device holds the table's blocks already) is copied in one submission, its blocks' matrices turned
    ///   into the device's words before the lock is taken.
    /// - The table's first copy (its build: nothing of it is answered yet) is copied block by block, one submission a
    ///   block, each waited for before the next is staged: no more than one block is staged at a time, on the host or
    ///   on the device, and other tables' calls run between the blocks.
    ///
    /// A failure ends the table's use of the device; the table's next call reports it, and its table moves to the CPU.
    /// `copier` is true on the thread that copies steps ([`Inner::schedule_upload`]), false on a call's.
    fn bring_up_to_date(&self, table: &DeviceTable<WgpuTable>, copier: bool) -> Result<(), String> {
        // A step's matrices, turned into words outside the lock that calls read under.
        let mut converted: Vec<(Arc<crate::ServedBlock>, MatrixWords)> = Vec::new();
        {
            let physical = table.read();
            if physical.iter().any(Option::is_some) {
                for block in table.pending(&physical).unwrap_or_default() {
                    let words = words(&block).inspect_err(|why| table.fail(why))?;
                    converted.push((block, words));
                }
            }
        }
        if !table.begin_copy() {
            return Ok(());
        }
        let mut physical = table.write();
        let result = (|| {
            let pending = table.pending(&physical)?;
            let Some(first) = pending.first() else {
                return Ok(());
            };
            if self.take_fault(Fault::SetBlock) {
                return Err(format!(
                    "out of memory: the device refused a buffer while block {} was set (a test's fault)",
                    first.index()
                ));
            }
            let build = physical.iter().all(Option::is_none);
            // A panic of the copy is the copy's failure, with what it said.
            let submissions = catch_unwind(AssertUnwindSafe(|| -> Result<u64, String> {
                if build {
                    let mut submissions = 0;
                    for block in &pending {
                        let words = words(block)?;
                        submissions +=
                            self.device
                                .copy(&table.part, &[(block.clone(), words)], true)?;
                    }
                    return Ok(submissions);
                }
                let mut staged = Vec::with_capacity(pending.len());
                for block in &pending {
                    // Converted before the lock, unless a newer step came meanwhile.
                    let words = match converted.iter().position(|(c, _)| Arc::ptr_eq(c, block)) {
                        Some(at) => converted.swap_remove(at).1,
                        None => words(block)?,
                    };
                    staged.push((block.clone(), words));
                }
                self.device.copy(&table.part, &staged, false)
            }))
            .unwrap_or_else(|panic| {
                Err(format!(
                    "the copy to the device panicked ({})",
                    panic_text(&*panic)
                ))
            })?;
            let mut uploads = lock(&self.uploads);
            uploads.counts.copies += 1;
            uploads.counts.submissions += submissions;
            uploads.counts.blocks += pending.len() as u64;
            drop(uploads);
            for block in pending {
                let index = block.index();
                physical[index] = Some(block);
            }
            Ok(())
        })();
        // A failure is recorded before the copy ends: a call waiting for this copy then finds the table failed, instead
        // of finding no copy under way and the step not on the device, copying it itself and answering on the device.
        if let Err(why) = &result {
            table.fail(why);
        }
        table.end_copy(physical.clone());
        drop(physical);
        if copier {
            self.wait_after_copy();
        }
        result
    }

    /// Why a call of `requests` requests on `served` blocks of `table` is answered by the CPU instead, when its scratch
    /// on the device does not fit the memory budget beside the tables; with the scratch and the room calls may take.
    fn scratch(
        &self,
        table: &DeviceTable<WgpuTable>,
        served: usize,
        requests: usize,
        mode: Mode,
    ) -> (u64, u64, Option<String>) {
        let scratch = (0..requests)
            .step_by(MAX_BATCH)
            .map(|at| {
                self.device
                    .scratch(&table.part, served, MAX_BATCH.min(requests - at), mode)
            })
            .max()
            .unwrap_or(0);
        let resident = self.resident();
        let room = self.budget.map_or(SCRATCH_WITHOUT_BUDGET, |budget| {
            budget.saturating_sub(resident)
        });
        let over = self
            .budget
            .filter(|&budget| resident + scratch > budget)
            .map(|budget| {
                format!(
                    "a call of {requests} requests needs {} of scratch on the device, and the memory budget of {} has \
                     {} beside the tables' {}: the CPU answered it",
                    mib(scratch),
                    mib(budget),
                    mib(budget.saturating_sub(resident)),
                    mib(resident)
                )
            });
        (scratch, room, over)
    }

    /// Waits, after a copy the copying thread ended, while the tests hold the copies that ended.
    fn wait_after_copy(&self) {
        let mut uploads = lock(&self.uploads);
        if !uploads.ended_held {
            return;
        }
        uploads.ended_waiting += 1;
        while uploads.ended_held {
            uploads = self
                .uploads_freed
                .wait(uploads)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        uploads.ended_waiting -= 1;
    }

    /// Waits while the tests hold the copies.
    fn wait_for_uploads(&self) {
        let mut uploads = lock(&self.uploads);
        while uploads.held {
            uploads = self
                .uploads_freed
                .wait(uploads)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    /// Copies the blocks set to the device on a thread of its own, unless one is at it. The thread runs at the process's
    /// priority whatever thread asks (a build's runs at the build pool's lower one): its copies hold the table's device
    /// lock, which calls wait for.
    fn schedule_upload(self: &Arc<Self>, table: Arc<DeviceTable<WgpuTable>>) {
        if table.upload_scheduled.swap(true, Ordering::AcqRel) {
            return;
        }
        let inner = self.clone();
        let mine = table.clone();
        let spawned =
            crate::pools::spawn_at_process_priority("ipir-sp-wgpu-upload".to_string(), move || {
                // A refusal leaves the thread at the priority it was started with, the process's.
                let _ = crate::pools::run_at_process_priority();
                *lock(&inner.upload_priority) = Some(crate::pools::thread_priority());
                loop {
                    let table = &mine;
                    {
                        // Cleared however this copy ends, a panic included.
                        let _scheduled = Scheduled(&table.upload_scheduled);
                        inner.wait_for_uploads();
                        // A failure is recorded in the table; its next call reports it. A panic fails the table too.
                        if let Err(panic) =
                            catch_unwind(AssertUnwindSafe(|| inner.bring_up_to_date(table, true)))
                        {
                            table.fail(&format!(
                                "the copy to the device panicked ({})",
                                panic_text(&*panic)
                            ));
                        }
                    }
                    let more = !table.released.load(Ordering::Acquire)
                        && table.failed().is_none()
                        && table.pending(&table.read()).is_ok_and(|p| !p.is_empty());
                    if !more || table.upload_scheduled.swap(true, Ordering::AcqRel) {
                        break;
                    }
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
        if let Some(why) = self.device.lost() {
            return Err(AnswerFailure(why));
        }
        let blocks = view.blocks();
        let served = blocks.len();
        let (scratch, room, over) = self.scratch(&table, served, requests.len(), mode);
        if let Some(why) = over {
            return Ok(Called::OverBudget(why));
        }
        // Each turn either answers, or copies the blocks set since the last turn; blocks set without end would keep it
        // turning, so after a few turns the CPU answers. A copy is made holding no room of the gate: it may wait for
        // calls that need room.
        for _ in 0..8 {
            if table.released.load(Ordering::Acquire) {
                return Ok(Called::Stale);
            }
            if !holds(&table.read(), blocks) {
                if !table.current(blocks) {
                    return Ok(Called::Stale);
                }
                self.bring_up_to_date(&table, false)
                    .map_err(AnswerFailure)?;
                continue;
            }
            let _permit = self.gate.take(scratch, room);
            {
                let physical = table.read();
                if holds(&physical, blocks) {
                    let mut bytes = Vec::new();
                    let mut device_ms: Option<f64> = None;
                    for batch in requests.chunks(MAX_BATCH) {
                        let (out, ms) = self
                            .device
                            .run(&table.part, served, batch, mode, self.timing)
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
                    // An error the device reported outside a scope while working for this table is this table's; one
                    // raised outside any table's work fails no table.
                    let uncaptured = self.device.reported(table.number);
                    if !uncaptured.is_empty() {
                        let why = format!("the device reported {}", uncaptured.join("; "));
                        table.fail(&why);
                        return Err(AnswerFailure(why));
                    }
                    return Ok(Called::Done(bytes, device_ms));
                }
            }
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
        if let Some(why) = inner.device.lost() {
            return Err(AnswerFailure(why));
        }
        let footprint = inner
            .device
            .footprint(rows, capacity)
            .map_err(AnswerFailure)?;
        // One allocation at a time, so each is checked with those before it; the tables' map is held only to read and
        // to add, so that a table told of a change does not wait for this allocation.
        let _opening = lock(&inner.opening);
        if let Some(budget) = inner.budget {
            let (resident, scratch) = {
                let tables = lock(&inner.tables);
                let resident: u64 = tables.values().map(|t| t.footprint.resident).sum();
                let scratch = tables
                    .values()
                    .map(|t| t.footprint.scratch)
                    .chain([footprint.scratch])
                    .max()
                    .unwrap_or(0);
                (resident, scratch)
            };
            if resident + footprint.resident + scratch > budget {
                return Err(AnswerFailure(format!(
                    "it needs {} on the device ({} of cells, {} of compiled matrices) and {} for a call of 32; the \
                     memory budget of {} has {} beside the {} of the tables already there",
                    mib(footprint.resident),
                    mib((rows * capacity * RING * 2) as u64),
                    mib(capacity as u64 * MATRIX_BYTES),
                    mib(scratch),
                    mib(budget),
                    mib(budget.saturating_sub(resident)),
                    mib(resident)
                )));
            }
        }
        let part = inner
            .device
            .allocate(table, rows, capacity)
            .map_err(AnswerFailure)?;
        let allocated = DeviceTable::new(table, footprint, part, capacity);
        lock(&inner.tables).insert(table, Arc::new(allocated));
        Ok(())
    }

    fn changed(&self, table: u64, change: TableChange<'_>) {
        self.changes(table, &[change]);
    }

    /// Records a step's blocks at once and queues their copy to the device, which a thread of its own (or the
    /// table's next call) makes in one submission; returns without waiting for the device or another table.
    fn changes(&self, table: u64, changes: &[TableChange<'_>]) {
        let inner = &self.inner;
        let blocks: Vec<&Arc<crate::ServedBlock>> = changes
            .iter()
            .filter_map(|change| match change {
                TableChange::BlockCompiled { block } => Some(*block),
                _ => None,
            })
            .collect();
        if !blocks.is_empty() {
            if let Some(device) = inner.table(table) {
                device.set_step(&blocks);
                inner.schedule_upload(device);
            }
        }
        if changes
            .iter()
            .any(|change| matches!(change, TableChange::Released))
        {
            let removed = lock(&inner.tables).remove(&table);
            if let Some(device) = removed {
                device.release();
            }
        }
    }

    /// A call is queued for the device unless the CPU will answer it (the table failed, the device was lost, its scratch
    /// does not fit the budget, or the device will never hold its blocks: a step since was copied). A call made
    /// against the blocks the device holds is counted, so the copy of a later step waits until it is answered.
    fn ask(&self, table: u64, blocks: &[Arc<crate::ServedBlock>], requests: usize) -> Ask {
        let inner = &self.inner;
        let Some(device) = inner.table(table) else {
            return Ask::default();
        };
        if device.failed().is_some() || inner.device.lost().is_some() {
            return Ask::default();
        }
        if inner
            .scratch(&device, blocks.len(), requests, Mode::Answer)
            .2
            .is_some()
        {
            return Ask::default();
        }
        if let Some(present) = device.hold_present(blocks) {
            return Ask {
                on_device: true,
                hold: Some(Box::new(present)),
            };
        }
        Ask {
            on_device: device.current(blocks),
            hold: None,
        }
    }

    fn device_bytes(&self, table: u64) -> u64 {
        self.layout(table).map_or(0, |layout| layout.resident)
    }

    fn lost(&self) -> Option<String> {
        self.inner.device.lost()
    }

    fn device_errors(&self) -> Vec<String> {
        self.inner.device.unattributed()
    }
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
