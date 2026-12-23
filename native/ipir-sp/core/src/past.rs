//! Answers at earlier heights. A serve hands back the compiled blocks it replaced ([`crate::ServedSet::previous`]); a
//! [`PastBlock`] keeps one of them for the answers at the heights it served: its masks, and its compiled state, in
//! memory or written to a file and read back. The first answer that needs an unloaded state starts one read of its
//! file, on one of the threads kept for it ([`READ_THREADS`]); the answers that need it meanwhile wait for that read,
//! and the state read stays in memory until the caller unloads it again. [`crate::Table::respond_past`] answers a call as the table was before
//! the cells written since: the first pass over the current cells of the blocks served then, those cells taken back,
//! each block that changed packed with its state of then and the others with the current one.
//!
//! The add-on knows nothing of heights, windows or files' names: the caller says which blocks were served, which
//! replaced block stands for each block that changed, which cells were written since and their values then, and where
//! a state is written, under which label.

use crate::table::ServedBlock;
use crate::Error;
use ipir_sp::native::{packing_state_from_bytes, packing_state_to_bytes, NativePublicSetup};
use reinspiring::native::NativePreprocessed;
use std::fs::File;
use std::io::Read;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, MutexGuard, OnceLock, Weak};

/// A column block a serve replaced, kept for answers at the heights it served. It starts whole: the block as it was
/// served, its cells and its compiled state. [`PastBlock::store`] writes its compiled state to a file and keeps only
/// that state in memory, the cells let go; [`PastBlock::unload`] lets the state go too, and the next answer reads the
/// file and keeps the state it read in memory, so the answers after it read no file until the block is unloaded again;
/// [`PastBlock::load`] reads it back.
pub struct PastBlock {
    table: u64,
    index: usize,
    rows: usize,
    setup: Arc<NativePublicSetup>,
    masks: Vec<u8>,
    cells_bytes: usize,
    /// Shared with the read of its file ([`Reading`]), which puts the state it read back.
    kept: Arc<Mutex<Kept>>,
}

#[derive(Default)]
struct Kept {
    /// The block as it was served, until its state is stored.
    whole: Option<Arc<ServedBlock>>,
    /// Its compiled state alone, as read back from the bytes stored or from its file.
    loaded: Option<Arc<NativePreprocessed>>,
    /// The file its state was stored to or loaded from, and the label it was written under.
    file: Option<(PathBuf, Vec<u8>)>,
    /// The read of that file under way, which the answers that need the state join.
    reading: Option<Arc<Reading>>,
    /// Times its file was read for answers.
    reads: usize,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Threads that read stored states for answers, started at the first read. None is a worker of rayon's pool, so a read
/// ends whatever the answers are doing. Each holds one file's bytes at a time beside the state it makes of them; further
/// reads wait their turn.
pub const READ_THREADS: usize = 4;

type Job = Box<dyn FnOnce() + Send + 'static>;

/// Queues `job` on the threads that read stored states. False when none of them could be started.
fn on_read_thread(job: Job) -> bool {
    static QUEUE: OnceLock<Option<mpsc::Sender<Job>>> = OnceLock::new();
    let queue = QUEUE.get_or_init(|| {
        let (sender, receiver) = mpsc::channel::<Job>();
        let receiver = Arc::new(Mutex::new(receiver));
        let started = (0..READ_THREADS)
            .filter(|i| {
                let receiver = receiver.clone();
                std::thread::Builder::new()
                    .name(format!("ipir-sp-past-read-{i}"))
                    .spawn(move || loop {
                        let next = lock(&receiver).recv();
                        match next {
                            // A read catches its own panics; this keeps the thread if an answer's step does not.
                            Ok(job) => drop(catch_unwind(AssertUnwindSafe(job))),
                            Err(_) => break,
                        }
                    })
                    .is_ok()
            })
            .count();
        (started > 0).then_some(sender)
    });
    queue
        .as_ref()
        .is_some_and(|sender| sender.send(job).is_ok())
}

/// One read of a stored state, shared by every answer that needs the state while it runs, on one of the
/// [`READ_THREADS`].
struct Reading {
    progress: Mutex<Progress>,
    ended: Condvar,
}

#[derive(Default)]
struct Progress {
    /// What the read gave, once it ended.
    outcome: Option<Result<Arc<NativePreprocessed>, Error>>,
    /// Run when it ends, on its thread.
    then: Vec<Box<dyn FnOnce() + Send>>,
}

impl Reading {
    /// Starts reading the state of `kept`'s block from `file`, which was opened at `path` and written under `label`. The
    /// state read becomes the block's, if the block is still kept, still stands for that file and holds no state. A file
    /// that cannot be read, or whose bytes are not a state of `label` and `setup`, is a failure (`Failed`).
    fn start(
        index: usize,
        mut file: File,
        path: PathBuf,
        label: Vec<u8>,
        setup: Arc<NativePublicSetup>,
        kept: Weak<Mutex<Kept>>,
    ) -> Result<Arc<Self>, Error> {
        let reading = Arc::new(Self {
            progress: Mutex::default(),
            ended: Condvar::new(),
        });
        let shared = reading.clone();
        let work = move || {
            let read = || {
                let mut bytes = Vec::new();
                file.read_to_end(&mut bytes).map_err(|e| {
                    Error::failed(format!(
                        "the stored state of block {index} cannot be read from {}: {e}",
                        path.display()
                    ))
                })?;
                packing_state_from_bytes(&setup, &bytes, &label).map_err(|e| {
                    Error::failed(format!(
                        "the stored state of block {index} in {} is refused: {e}",
                        path.display()
                    ))
                })
            };
            let outcome = catch_unwind(AssertUnwindSafe(read))
                .unwrap_or_else(|_| {
                    Err(Error::failed(format!(
                        "reading the stored state of block {index} panicked"
                    )))
                })
                .map(Arc::new);
            if let Some(kept) = kept.upgrade() {
                let mut kept = lock(&kept);
                // Not when the block was stored or loaded anew meanwhile: it stands for another file then.
                if kept
                    .reading
                    .as_ref()
                    .is_some_and(|now| Arc::ptr_eq(now, &shared))
                {
                    kept.reading = None;
                    if let (Ok(state), None, None) = (&outcome, &kept.whole, &kept.loaded) {
                        kept.loaded = Some(state.clone());
                    }
                }
            }
            shared.end(outcome);
        };
        if on_read_thread(Box::new(work)) {
            Ok(reading)
        } else {
            Err(Error::failed(format!(
                "no thread to read the stored state of block {index}"
            )))
        }
    }

    fn end(&self, outcome: Result<Arc<NativePreprocessed>, Error>) {
        let then = {
            let mut progress = lock(&self.progress);
            progress.outcome = Some(outcome);
            std::mem::take(&mut progress.then)
        };
        self.ended.notify_all();
        for run in then {
            run();
        }
    }

    /// Runs `then` when the read has ended: now, or on the read's thread.
    fn after(&self, then: Box<dyn FnOnce() + Send>) {
        let mut progress = lock(&self.progress);
        if progress.outcome.is_none() {
            progress.then.push(then);
            return;
        }
        drop(progress);
        then();
    }

    /// What the read gave, waited for.
    fn outcome(&self) -> Result<Arc<NativePreprocessed>, Error> {
        let mut progress = lock(&self.progress);
        loop {
            if let Some(outcome) = &progress.outcome {
                return outcome.clone();
            }
            progress = self
                .ended
                .wait(progress)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

/// What a [`PastBlock`] holds now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PastInfo {
    /// The number of the table it was served by.
    pub table: u64,
    /// The block's index in its table.
    pub index: usize,
    pub rows: usize,
    /// Its cells and compiled state are in memory (it was not stored yet).
    pub whole: bool,
    /// Its compiled state is in memory: whole, or stored and not unloaded, or loaded, or read from its file by an answer
    /// since it was unloaded.
    pub loaded: bool,
    /// It has a file: stored, or loaded from one.
    pub stored: bool,
    /// Bytes it holds in memory: the cells and the compiled state while whole, the compiled state once stored, none
    /// once unloaded.
    pub bytes: usize,
    /// Times its file was read for answers: once after each unload while it is answered, however many answers need it at
    /// once, as they share the read and the state read stays in memory.
    pub reads: usize,
}

/// A replaced block's compiled state as an answer takes it when it is asked for ([`PastBlock::take`]): in memory, or
/// being read from its file, which was opened then or before, so that the file's removal afterwards does not reach the
/// answer.
pub struct PastState {
    pub(crate) table: u64,
    pub(crate) index: usize,
    pub(crate) rows: usize,
    source: Source,
}

enum Source {
    Whole(Arc<ServedBlock>),
    Loaded(Arc<NativePreprocessed>),
    Reading(Arc<Reading>),
}

/// A state ready for the packing: in memory, read from its file if it had to be.
pub(crate) enum HeldState {
    Whole(Arc<ServedBlock>),
    Loaded(Arc<NativePreprocessed>),
}

impl HeldState {
    pub(crate) fn preprocessed(&self) -> &NativePreprocessed {
        match self {
            Self::Whole(block) => block.preprocessed(),
            Self::Loaded(state) => state,
        }
    }
}

impl PastState {
    /// The block it stands for.
    pub fn index(&self) -> usize {
        self.index
    }

    /// The state in memory, the read of its file waited for: a file that cannot be read, or whose bytes are not a state
    /// of this block's label and setup, is a failure (`Failed`), never another state.
    pub(crate) fn hold(self) -> Result<HeldState, Error> {
        match self.source {
            Source::Whole(block) => Ok(HeldState::Whole(block)),
            Source::Loaded(state) => Ok(HeldState::Loaded(state)),
            Source::Reading(reading) => reading.outcome().map(HeldState::Loaded),
        }
    }
}

impl PastBlock {
    pub(crate) fn new(table: u64, setup: Arc<NativePublicSetup>, block: Arc<ServedBlock>) -> Self {
        let rows = block.rows();
        let cells_bytes = block.cells().len() * 2;
        Self {
            table,
            index: block.index(),
            rows,
            setup,
            masks: block.masks().to_vec(),
            cells_bytes,
            kept: Arc::new(Mutex::new(Kept {
                whole: Some(block),
                ..Kept::default()
            })),
        }
    }

    fn kept(&self) -> MutexGuard<'_, Kept> {
        lock(&self.kept)
    }

    /// The block's index in its table.
    pub fn index(&self) -> usize {
        self.index
    }

    /// The number of the table that served it.
    pub fn table(&self) -> u64 {
        self.table
    }

    /// Its published masks, as they were served ([`crate::BLOCK_MASKS_BYTES`], no header).
    pub fn masks(&self) -> &[u8] {
        &self.masks
    }

    pub fn info(&self) -> PastInfo {
        let kept = self.kept();
        let bytes = match (&kept.whole, &kept.loaded) {
            (_, Some(state)) => state.coefficient_bytes(),
            (Some(block), None) => self.cells_bytes + block.preprocessed().coefficient_bytes(),
            (None, None) => 0,
        };
        PastInfo {
            table: self.table,
            index: self.index,
            rows: self.rows,
            whole: kept.whole.is_some(),
            loaded: kept.whole.is_some() || kept.loaded.is_some(),
            stored: kept.file.is_some(),
            bytes,
            reads: kept.reads,
        }
    }

    /// Writes the block's compiled state to `path` (created or replaced) in the stored form of patch 0005 under
    /// `label` (not empty: it names the table, the block and the heights the state belongs to), reads it back from the
    /// bytes written, and keeps that state in memory in place of the whole block, whose cells are let go. Returns the
    /// bytes written. The state must be in memory: a block unloaded is loaded first.
    pub fn store(&self, path: &Path, label: &[u8]) -> Result<usize, Error> {
        let held = {
            let kept = self.kept();
            let loaded = kept.loaded.clone().map(HeldState::Loaded);
            loaded.or_else(|| kept.whole.clone().map(HeldState::Whole))
        };
        let held = held.ok_or_else(|| {
            Error::invalid(format!(
                "block {}'s compiled state is not in memory: load it before storing it again",
                self.index
            ))
        })?;
        let bytes =
            packing_state_to_bytes(&self.setup, held.preprocessed(), label).map_err(|e| {
                Error::invalid(format!("block {}'s state is not stored: {e}", self.index))
            })?;
        drop(held);
        std::fs::write(path, &bytes).map_err(|e| {
            Error::failed(format!(
                "block {}'s state cannot be written to {}: {e}",
                self.index,
                path.display()
            ))
        })?;
        let state = packing_state_from_bytes(&self.setup, &bytes, label).map_err(|e| {
            Error::failed(format!(
                "block {}'s state, written to {}, is refused when read back: {e}",
                self.index,
                path.display()
            ))
        })?;
        let mut kept = self.kept();
        kept.whole = None;
        kept.loaded = Some(Arc::new(state));
        kept.file = Some((path.to_path_buf(), label.to_vec()));
        kept.reading = None;
        Ok(bytes.len())
    }

    /// Reads a state stored under `label` from `path` and keeps it in memory, as this block's: it is refused when it
    /// is not a state of this block's row count and setup, or was written under another label, or is cut short or
    /// damaged (`Invalid`), or cannot be read (`Failed`). Answers then pack with it; the file is the one an answer
    /// reads once the block is unloaded again. Returns the bytes read.
    pub fn load(&self, path: &Path, label: &[u8]) -> Result<usize, Error> {
        let bytes = std::fs::read(path).map_err(|e| {
            Error::failed(format!(
                "block {}'s state cannot be read from {}: {e}",
                self.index,
                path.display()
            ))
        })?;
        let state = packing_state_from_bytes(&self.setup, &bytes, label).map_err(|e| {
            Error::invalid(format!(
                "{} is not block {}'s state: {e}",
                path.display(),
                self.index
            ))
        })?;
        let mut kept = self.kept();
        kept.whole = None;
        kept.loaded = Some(Arc::new(state));
        kept.file = Some((path.to_path_buf(), label.to_vec()));
        kept.reading = None;
        Ok(bytes.len())
    }

    /// Lets the block's state go from memory; the next answer reads its file and keeps the state read. Refused for a
    /// block never stored, whose state would be lost. Returns whether anything was let go. An answer that took the
    /// state keeps it until it ends.
    pub fn unload(&self) -> Result<bool, Error> {
        let mut kept = self.kept();
        if kept.file.is_none() {
            return Err(Error::invalid(format!(
                "block {} was never stored: unloading it would lose its state",
                self.index
            )));
        }
        let held = kept.whole.is_some() || kept.loaded.is_some();
        kept.whole = None;
        kept.loaded = None;
        Ok(held)
    }

    /// The state an answer asked now packs with: in memory, or read from its file, by the read under way or by one that
    /// starts now, the file opened first. The state read stays in this block.
    pub fn take(&self) -> Result<PastState, Error> {
        let mut kept = self.kept();
        let source = if let Some(state) = &kept.loaded {
            Source::Loaded(state.clone())
        } else if let Some(block) = &kept.whole {
            Source::Whole(block.clone())
        } else if let Some(reading) = &kept.reading {
            Source::Reading(reading.clone())
        } else {
            let (path, label) = kept
                .file
                .clone()
                .expect("a past block is whole until stored, and keeps its file after");
            let file = File::open(&path).map_err(|e| {
                Error::failed(format!(
                    "block {}'s stored state cannot be opened at {}: {e}",
                    self.index,
                    path.display()
                ))
            })?;
            let block = Arc::downgrade(&self.kept);
            // The read's end waits for this lock, so it finds itself in `reading`.
            let reading = Reading::start(self.index, file, path, label, self.setup.clone(), block)?;
            kept.reads += 1;
            kept.reading = Some(reading.clone());
            Source::Reading(reading)
        };
        Ok(PastState {
            table: self.table,
            index: self.index,
            rows: self.rows,
            source,
        })
    }
}

/// A cell written since the height answered for, with its value then: zero for a cell of a record appended since, the
/// earlier value for one changed in place.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct CellBefore {
    pub row: u32,
    pub col: u32,
    pub before: u16,
}

/// What [`crate::Table::respond_past`] answers with, beside the call.
pub struct PastCall {
    /// The column blocks answered: those the table served at the height answered for, one at least and at most those
    /// it serves now.
    pub blocks: usize,
    /// For each answered block whose cells changed since, the state it was served with then ([`PastBlock::take`]).
    pub states: Vec<PastState>,
    /// Every cell written since, each once, with its value then. Cells of blocks not answered are not read.
    pub changes: Vec<CellBefore>,
}

impl PastCall {
    /// Gives the call to `then` once none of its states is being read from a file: now, on this thread, or on the thread
    /// that ends the last read. So no thread waits for a file, and [`crate::Table::respond_past`] starts with every state
    /// in memory, or with the failure of its read.
    pub fn when_read(self, then: impl FnOnce(Self) + Send + 'static) {
        let readings: Vec<Arc<Reading>> = self
            .states
            .iter()
            .filter_map(|state| match &state.source {
                Source::Reading(reading) => Some(reading.clone()),
                Source::Whole(_) | Source::Loaded(_) => None,
            })
            .collect();
        // One more than the reads, taken off below: `then` runs once, after every read is asked.
        let left = Arc::new(AtomicUsize::new(readings.len() + 1));
        let go = Arc::new(Mutex::new(Some(move || then(self))));
        let step = move || {
            if left.fetch_sub(1, Ordering::AcqRel) == 1 {
                let go = lock(&go).take();
                if let Some(go) = go {
                    go();
                }
            }
        };
        for reading in &readings {
            reading.after(Box::new(step.clone()));
        }
        step();
    }
}
