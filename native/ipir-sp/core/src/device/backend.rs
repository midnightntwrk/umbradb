//! An answer backend on a device ([`DeviceBackend`]), shared by the device backends over the operations each device
//! supplies ([`Device`]).
//!
//! A table placed on a device is allocated there once, for its capacity, zero-filled. The blocks of one step of a
//! table (a build, a block put in place, a set served together: one [`AnswerBackend::changes`]) are recorded at once,
//! without waiting for anything, and copied to the device together, outside the table's lock, by a thread of its own or
//! by the next call, whichever comes first. A call is answered on the device in batches of up to 32 requests; the host
//! checks the requests and writes the answers' heads (the table's part).
//!
//! A call is answered on the device only when the device holds exactly the blocks it was asked against (compared by
//! identity), so a device's answer is made at the generation of the call's view ([`TableView::generation`]). A call
//! asked against blocks the device no longer holds (a step since) is answered by the CPU, and so is a call whose
//! scratch memory does not fit the memory budget; neither is a failure. A failure of the device (a lost device, an
//! allocation it refuses, a mapping error, while it answers or while it copies a step) fails the call: its table
//! answers it with the CPU and moves to the CPU for good, each later answer with a warning.
//!
//! A device that compiles column blocks ([`Device::compiles`]) is asked to compile each block of a table placed here,
//! those of its build and each compiled alone or prepared aside, off rayon's workers and without the table's lock
//! ([`AnswerBackend::compile`]);
//! the block's state is made on the host from the parts the device read back, and its copy left on the device is put
//! in place by the copy of the step that serves the block ([`Device::install`]), under the same lock and with the same
//! failure handling as a copy from the host. A compile that fails, or has no room in the budget, is the CPU's.

use super::compile::{self, BlockBuild, BuildFootprint, Builds, CompileCounts, Reserved, Taken};
use super::ops::{words, Device, Mode, MATRIX_BYTES, MAX_BATCH};
use super::table::{holds, DeviceTable};
use crate::backend::{AnswerBackend, AnswerFailure, Ask, CpuBackend, Encoded, TableChange, CPU};
use crate::{CheckedRequest, MatrixWords, ServedBlock, TableView};
use ipir_sp::native::NativePublicSetup;
use ipir_sp_client::profile::RING;
use std::any::Any;
use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Instant;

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

/// What compiles on the device hold beside the tables, said after the tables' bytes: nothing when they hold none.
fn compiles_held(building: u64) -> String {
    if building == 0 {
        String::new()
    } else {
        format!(" and the {} of blocks compiled on it", mib(building))
    }
}

/// What a panic said, when it said it as text.
pub(super) fn panic_text(panic: &(dyn Any + Send)) -> String {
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
    /// A block's compile on the device (on a device that compiles): the CPU compiles the block instead.
    Compile,
}

#[derive(Default)]
struct Faults {
    open: u32,
    set_block: u32,
    call: u32,
    compile: u32,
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

struct Inner<D: Device> {
    device: Arc<D>,
    budget: Option<u64>,
    timing: bool,
    /// The tables open here. Held only to look a table up, add or remove one: never while the device works, so that
    /// a table told of a change never waits for another's allocation.
    tables: Mutex<HashMap<u64, Arc<DeviceTable<D::Table>>>>,
    /// Orders the tables' allocations, so that each is checked against the budget with those before it.
    opening: Mutex<()>,
    gate: Gate,
    faults: Mutex<Faults>,
    uploads: Mutex<Uploads>,
    uploads_freed: Condvar,
    /// The priority the last thread that copied steps to the device ran at, read back from the system: for tests.
    upload_priority: Mutex<Option<crate::Priority>>,
    /// The compiles on the device: the constant tables by shape, the bytes they hold, their counts.
    builds: Builds,
}

/// The copies of tables' steps to the device: counted, and held for tests.
#[derive(Default)]
struct Uploads {
    held: bool,
    /// The copying thread waits after each copy it ended ([`DeviceBackend::hold_ended_copies`]).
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
    /// Submissions those copies made, as the device counts them (`wgpu`: one a step, one a block of a build).
    pub submissions: u64,
    /// Blocks copied.
    pub blocks: u64,
}

/// An answer backend on a device: one device of the process, shared by the tables placed on it, with the
/// bookkeeping every device backend shares over the operations its device supplies.
pub struct DeviceBackend<D: Device> {
    inner: Arc<Inner<D>>,
}

/// What a call came to on the device.
enum Called {
    Done(Vec<u8>, Option<f64>),
    /// The device no longer holds the blocks the call was asked against: the CPU answers it.
    Stale,
    /// The call's scratch memory does not fit the budget: the CPU answers it, with this warning.
    OverBudget(String),
}

impl<D: Device> DeviceBackend<D> {
    /// A backend on `device`, timing each call on the device with `timing`, its tables held within `budget` bytes.
    pub(crate) fn new(device: Arc<D>, timing: bool, budget: Option<u64>) -> Self {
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
                builds: Builds::default(),
            }),
        }
    }

    /// The device the backend answers on.
    pub fn device(&self) -> &D {
        &self.inner.device
    }

    /// What `look` finds in the device's part of table `table`, if the table is open here: for a backend's own
    /// reports and test hooks.
    pub fn part<R>(&self, table: u64, look: impl FnOnce(&D::Table) -> R) -> Option<R> {
        self.inner.table(table).map(|t| look(&t.part))
    }

    /// Bytes held on the device for every table open here.
    pub fn total_device_bytes(&self) -> u64 {
        lock(&self.inner.tables)
            .values()
            .map(|t| t.footprint.resident)
            .sum()
    }

    /// For tests only: the next `fault` fails as an allocation the device refused.
    pub fn inject(&self, fault: Fault) {
        let mut faults = lock(&self.inner.faults);
        match fault {
            Fault::Open => faults.open += 1,
            Fault::SetBlock => faults.set_block += 1,
            Fault::Call => faults.call += 1,
            Fault::Compile => faults.compile += 1,
        }
    }

    /// For tests only: while `hold` is true, the thread that copies a table's steps to the device waits before it
    /// copies, so the device keeps the blocks it holds; a call still brings the device up to date itself.
    pub fn hold_uploads(&self, hold: bool) {
        lock(&self.inner.uploads).held = hold;
        self.inner.uploads_freed.notify_all();
    }

    /// For tests only: while `hold` is true, the thread that copies a table's steps to the device waits after each copy
    /// it ended, before it goes on; [`DeviceBackend::ended_copies_waiting`] counts the copies it waits after.
    #[doc(hidden)]
    pub fn hold_ended_copies(&self, hold: bool) {
        lock(&self.inner.uploads).ended_held = hold;
        self.inner.uploads_freed.notify_all();
    }

    /// For tests only: the copies the copying thread ended and waits after ([`DeviceBackend::hold_ended_copies`]).
    #[doc(hidden)]
    pub fn ended_copies_waiting(&self) -> usize {
        lock(&self.inner.uploads).ended_waiting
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

    /// Whether the copies are held ([`DeviceBackend::hold_uploads`]).
    pub fn uploads_held(&self) -> bool {
        lock(&self.inner.uploads).held
    }

    /// For tests only: while `on_cpu` is true, every block is compiled on the CPU, on a device that compiles too.
    pub fn compile_on_cpu(&self, on_cpu: bool) {
        self.inner.builds.on_cpu.store(on_cpu, Ordering::Release);
    }

    /// The compiles on the device since the backend was opened.
    pub fn compile_counts(&self) -> CompileCounts {
        *lock(&self.inner.builds.counts)
    }

    /// Why a device that compiles blocks compiles none in this process: its probe compiled the probe's block on the
    /// device and the result failed or differed from the CPU's. `None` when it compiles them, or compiles none anyway.
    pub fn compiles_refused(&self) -> Option<String> {
        self.inner.builds.refused()
    }

    /// Every block is compiled on the CPU from now on, for `why` (the probe's check of a compile on the device).
    pub(crate) fn refuse_compiles(&self, why: String) {
        *lock(&self.inner.builds.refused) = Some(why);
    }

    /// Bytes the memory budget counts for compiles on the device under way and blocks compiled there and not installed.
    pub fn building_bytes(&self) -> u64 {
        self.inner.builds.bytes()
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

/// What every device backend has beyond [`AnswerBackend`], whatever its device: [`crate::Backends`] keeps its device
/// backends by name as this, and tests reach a backend's shared hooks by its name. Each method is the
/// [`DeviceBackend`] method of that name.
pub trait DeviceAnswerBackend: AnswerBackend {
    /// Bytes held on the device for every table open here.
    fn total_device_bytes(&self) -> u64;
    /// For tests only: the next `fault` fails as an allocation the device refused.
    fn inject(&self, fault: Fault);
    /// For tests only: holds the thread that copies tables' steps to the device before it copies, or lets it go.
    fn hold_uploads(&self, hold: bool);
    /// Whether the copies are held.
    fn uploads_held(&self) -> bool;
    /// The copies of tables' steps to the device since the backend was opened.
    fn upload_counts(&self) -> UploadCounts;
    /// For tests only: holds the copying thread after each copy it ended, or lets it go.
    fn hold_ended_copies(&self, hold: bool);
    /// For tests only: the copies the copying thread ended and waits after.
    fn ended_copies_waiting(&self) -> usize;
    /// For tests only: the priority the last thread that copied a table's steps to the device ran at.
    fn upload_thread_priority(&self) -> Option<crate::Priority>;
    /// For tests only: loses the device for the rest of the process ([`Device::lose`]); false when the backend cannot.
    fn lose(&self) -> bool;
    /// For tests only: while `on_cpu` is true, every block is compiled on the CPU, on a device that compiles too.
    fn compile_on_cpu(&self, on_cpu: bool);
    /// The compiles on the device since the backend was opened.
    fn compile_counts(&self) -> CompileCounts;
    /// Why a device that compiles blocks compiles none in this process (its probe's check of a compile), if so.
    fn compiles_refused(&self) -> Option<String>;
    /// Bytes the memory budget counts for compiles on the device under way and blocks compiled and not installed.
    fn building_bytes(&self) -> u64;
    /// The first pass alone, unrounded. For checks only.
    fn first_pass(
        &self,
        view: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<u64>, AnswerFailure>;
    /// The packing product alone. For checks only.
    fn packing_product(
        &self,
        view: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<u64>, AnswerFailure>;
}

impl<D: Device> DeviceAnswerBackend for DeviceBackend<D> {
    fn total_device_bytes(&self) -> u64 {
        DeviceBackend::total_device_bytes(self)
    }

    fn inject(&self, fault: Fault) {
        DeviceBackend::inject(self, fault)
    }

    fn hold_uploads(&self, hold: bool) {
        DeviceBackend::hold_uploads(self, hold)
    }

    fn uploads_held(&self) -> bool {
        DeviceBackend::uploads_held(self)
    }

    fn upload_counts(&self) -> UploadCounts {
        DeviceBackend::upload_counts(self)
    }

    fn hold_ended_copies(&self, hold: bool) {
        DeviceBackend::hold_ended_copies(self, hold)
    }

    fn ended_copies_waiting(&self) -> usize {
        DeviceBackend::ended_copies_waiting(self)
    }

    fn upload_thread_priority(&self) -> Option<crate::Priority> {
        DeviceBackend::upload_thread_priority(self)
    }

    fn lose(&self) -> bool {
        self.inner.device.lose()
    }

    fn compile_on_cpu(&self, on_cpu: bool) {
        DeviceBackend::compile_on_cpu(self, on_cpu)
    }

    fn compile_counts(&self) -> CompileCounts {
        DeviceBackend::compile_counts(self)
    }

    fn compiles_refused(&self) -> Option<String> {
        DeviceBackend::compiles_refused(self)
    }

    fn building_bytes(&self) -> u64 {
        DeviceBackend::building_bytes(self)
    }

    fn first_pass(
        &self,
        view: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<u64>, AnswerFailure> {
        DeviceBackend::first_pass(self, view, requests)
    }

    fn packing_product(
        &self,
        view: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<u64>, AnswerFailure> {
        DeviceBackend::packing_product(self, view, requests)
    }
}

impl<D: Device> Inner<D> {
    fn take_fault(&self, fault: Fault) -> bool {
        let mut faults = lock(&self.faults);
        let count = match fault {
            Fault::Open => &mut faults.open,
            Fault::SetBlock => &mut faults.set_block,
            Fault::Call => &mut faults.call,
            Fault::Compile => &mut faults.compile,
        };
        if *count > 0 {
            *count -= 1;
            true
        } else {
            false
        }
    }

    fn table(&self, number: u64) -> Option<Arc<DeviceTable<D::Table>>> {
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
    /// - A step (the device holds the table's blocks already) is copied in one [`Device::copy`] of all its blocks, their
    ///   matrices turned into the device's words before the lock is taken.
    /// - The table's first copy (its build: nothing of it is answered yet) is copied block by block, one
    ///   [`Device::copy`] a block, each waited for before the next is staged: no more than one block is staged at a
    ///   time, on the host or on the device, and other tables' calls run between the blocks.
    ///
    /// A block compiled on the device is put in place from its copy there ([`Device::install`], in the same copy and
    /// under the same lock as the step's other blocks), not copied from the host; its copy is freed once it is.
    ///
    /// A failure ends the table's use of the device; the table's next call reports it, and its table moves to the CPU.
    /// `copier` is true on the thread that copies steps ([`Inner::schedule_upload`]), false on a call's.
    fn bring_up_to_date(&self, table: &DeviceTable<D::Table>, copier: bool) -> Result<(), String> {
        // A step's matrices, turned into words outside the lock that calls read under.
        let mut converted: Vec<(Arc<crate::ServedBlock>, MatrixWords)> = Vec::new();
        {
            let physical = table.read();
            if physical.iter().any(Option::is_some) {
                for block in table.pending(&physical).unwrap_or_default() {
                    // A block compiled on the device is installed from its copy there: nothing to turn into words.
                    if table.residents.holds(&block) {
                        continue;
                    }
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
            // The blocks compiled on the device are installed from their copies there, the others copied from the host.
            let mut installs: Vec<Taken> = Vec::new();
            let mut copies: Vec<&Arc<ServedBlock>> = Vec::with_capacity(pending.len());
            for block in &pending {
                match table.residents.take(block) {
                    Some(taken) => installs.push(taken),
                    None => copies.push(block),
                }
            }
            // A panic of the copy is the copy's failure, with what it said.
            let (submissions, installed) =
                catch_unwind(AssertUnwindSafe(|| -> Result<(u64, u64), String> {
                    let mut submissions = 0;
                    if build {
                        for &block in &copies {
                            let words = words(block)?;
                            submissions +=
                                self.device
                                    .copy(&table.part, &[(block.clone(), words)], true)?;
                        }
                    } else if !copies.is_empty() {
                        let mut staged = Vec::with_capacity(copies.len());
                        for &block in &copies {
                            // Converted before the lock, unless a newer step came meanwhile.
                            let words =
                                match converted.iter().position(|(c, _)| Arc::ptr_eq(c, block)) {
                                    Some(at) => converted.swap_remove(at).1,
                                    None => words(block)?,
                                };
                            staged.push((block.clone(), words));
                        }
                        submissions = self.device.copy(&table.part, &staged, false)?;
                    }
                    let installed = if installs.is_empty() {
                        0
                    } else {
                        let blocks: Vec<(usize, &(dyn Any + Send + Sync))> = installs
                            .iter()
                            .map(|taken| (taken.index(), taken.copy()))
                            .collect();
                        self.device.install(&table.part, &blocks, build)?
                    };
                    Ok((submissions, installed))
                }))
                .unwrap_or_else(|panic| {
                    Err(format!(
                        "the copy to the device panicked ({})",
                        panic_text(&*panic)
                    ))
                })?;
            if !copies.is_empty() {
                let mut uploads = lock(&self.uploads);
                uploads.counts.copies += 1;
                uploads.counts.submissions += submissions;
                uploads.counts.blocks += copies.len() as u64;
            }
            if !installs.is_empty() {
                let mut counts = lock(&self.builds.counts);
                counts.installed += installs.len() as u64;
                counts.submissions += installed;
            }
            for block in pending {
                let index = block.index();
                physical[index] = Some(block);
            }
            // The device's copies of the blocks installed are freed, and their bytes leave the budget's count.
            drop(installs);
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
        table: &DeviceTable<D::Table>,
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
        // Compiles on the device and their blocks not installed yet hold memory beside the tables (none on a device
        // that does not compile).
        let (tables, building) = (self.resident(), self.builds.bytes());
        let resident = tables + building;
        let room = self.budget.map_or(SCRATCH_WITHOUT_BUDGET, |budget| {
            budget.saturating_sub(resident)
        });
        let over = self
            .budget
            .filter(|&budget| resident + scratch > budget)
            .map(|budget| {
                format!(
                    "a call of {requests} requests needs {} of scratch on the device, and the memory budget of {} has \
                     {} beside the tables' {}{}: the CPU answered it",
                    mib(scratch),
                    mib(budget),
                    mib(budget.saturating_sub(resident)),
                    mib(tables),
                    compiles_held(building)
                )
            });
        (scratch, room, over)
    }

    /// Compiles block `index` of `table` from `cells` on the device, its working bytes and its block's counted against
    /// the budget: the served block, its state made from what the device read back, its copy on the device kept with
    /// the table until the step that serves it installs it. No lock of the table is held while the device works.
    fn compile(
        &self,
        table: &DeviceTable<D::Table>,
        setup: &NativePublicSetup,
        index: usize,
        cells: &Arc<Vec<u16>>,
    ) -> Result<Arc<ServedBlock>, String> {
        let start = Instant::now();
        if let Some(why) = table.failed() {
            return Err(why);
        }
        if let Some(why) = self.device.lost() {
            return Err(why);
        }
        if self.take_fault(Fault::Compile) {
            return Err(format!(
                "out of memory: the device refused a buffer while block {index} was compiled (a test's fault)"
            ));
        }
        let rows = setup.profile().rows();
        let need = self.device.build_footprint(rows)?;
        // Copies whose blocks are gone make room first.
        table.residents.prune();
        let mut reserved = self.reserve_build(need)?;
        let prep = self.builds.prep(rows)?;
        let build = BlockBuild {
            index,
            rows,
            cells,
            prep: &prep,
        };
        // A panic of the compile is the compile's failure, with what it said.
        let built = catch_unwind(AssertUnwindSafe(|| self.device.compile(&build))).unwrap_or_else(
            |panic| {
                Err(format!(
                    "the compile on the device panicked ({})",
                    panic_text(&*panic)
                ))
            },
        )?;
        // The working bytes are let go; the block's stay counted until its copy is installed or dropped.
        let block_bytes = reserved.split(need.block);
        drop(reserved);
        let (block, copy) = compile::served(setup, index, cells, built, start)?;
        table.residents.add(&block, copy, block_bytes);
        Ok(block)
    }

    /// Reserves a compile's bytes (`need`) within the budget, after the tables' resident bytes, the compiles' and the
    /// largest call of 32's scratch; ordered with the tables' allocations. Without a budget, always.
    fn reserve_build(&self, need: BuildFootprint) -> Result<Reserved, String> {
        let bytes = need.working + need.block;
        let _opening = lock(&self.opening);
        if let Some(budget) = self.budget {
            let (resident, scratch) = {
                let tables = lock(&self.tables);
                let resident: u64 = tables.values().map(|t| t.footprint.resident).sum();
                let scratch = tables
                    .values()
                    .map(|t| t.footprint.scratch)
                    .max()
                    .unwrap_or(0);
                (resident, scratch)
            };
            let building = self.builds.bytes();
            if resident + building + bytes + scratch > budget {
                return Err(format!(
                    "no room in the memory budget: a block's compile needs {} on the device ({} while it runs, {} for \
                     the block until it is installed), and the budget of {} has {} beside the tables' {}{} and a call \
                     of 32's {}",
                    mib(bytes),
                    mib(need.working),
                    mib(need.block),
                    mib(budget),
                    mib(budget.saturating_sub(resident + building + scratch)),
                    mib(resident),
                    compiles_held(building),
                    mib(scratch)
                ));
            }
        }
        Ok(self.builds.reserve(bytes))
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
    fn schedule_upload(self: &Arc<Self>, table: Arc<DeviceTable<D::Table>>) {
        if table.upload_scheduled.swap(true, Ordering::AcqRel) {
            return;
        }
        let inner = self.clone();
        let mine = table.clone();
        let spawned = crate::pools::spawn_at_process_priority(
            format!("ipir-sp-{}-upload", D::NAME),
            move || {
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
            },
        );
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
            AnswerFailure(format!("the {} backend does not hold this table", D::NAME))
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

impl<D: Device> AnswerBackend for DeviceBackend<D> {
    fn name(&self) -> &str {
        D::NAME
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
                // Blocks compiled on the device and not installed hold memory beside the tables.
                let resident: u64 = tables.values().map(|t| t.footprint.resident).sum::<u64>()
                    + inner.builds.bytes();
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
                // Blocks compiled on the device are installed from their copies there; a copy this step replaced
                // before it was installed is freed.
                device.residents.stepped(&blocks);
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
        self.inner
            .table(table)
            .map_or(0, |table| table.footprint.resident)
    }

    fn lost(&self) -> Option<String> {
        self.inner.device.lost()
    }

    fn device_errors(&self) -> Vec<String> {
        self.inner.device.unattributed()
    }

    /// A device that compiles compiles the blocks of the tables it holds, while its probe did not refuse its compiles,
    /// the table has not failed here, the device works and the tests do not send the compiles to the CPU.
    fn compiles(&self, table: u64) -> bool {
        let inner = &self.inner;
        inner.device.compiles()
            && inner.builds.refused().is_none()
            && !inner.builds.on_cpu.load(Ordering::Acquire)
            && inner.device.lost().is_none()
            && inner
                .table(table)
                .is_some_and(|device| device.failed().is_none())
    }

    fn compile(
        &self,
        table: u64,
        setup: &NativePublicSetup,
        index: usize,
        cells: &Arc<Vec<u16>>,
    ) -> Option<Result<Arc<ServedBlock>, AnswerFailure>> {
        let inner = &self.inner;
        if !inner.device.compiles()
            || inner.builds.refused().is_some()
            || inner.builds.on_cpu.load(Ordering::Acquire)
        {
            return None;
        }
        // A table no longer here is compiled by whatever answers it now.
        let device = inner.table(table)?;
        let compiled = inner.compile(&device, setup, index, cells);
        let mut counts = lock(&inner.builds.counts);
        match compiled {
            Ok(_) => counts.compiled += 1,
            Err(_) => counts.fell_back += 1,
        }
        Some(compiled.map_err(AnswerFailure))
    }
}
