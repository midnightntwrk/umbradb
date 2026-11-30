//! What a device backend supplies ([`Device`]), and what every device backend shares about a call: the sizes of a
//! block's compiled matrix and of a request's key, the most requests answered in one submission, what a call computes
//! ([`Mode`]), and a block's matrix as a device takes it ([`words`]).

use super::compile::{BlockBuild, BuildFootprint, Built};
use crate::probe::{DeviceLimits, Settings};
use crate::{CheckedRequest, MatrixWords, ServedBlock};
use ipir_sp_client::profile::{GADGET_DIGITS, RING};
use std::any::Any;
use std::sync::Arc;

/// Key words of a request, and columns of a block's compiled matrix (two limbs of [`RING`]).
pub const KEY_WORDS: usize = GADGET_DIGITS * RING;
/// Entries of a block's compiled matrix: [`RING`] rows × [`KEY_WORDS`] columns.
pub const MATRIX_WORDS: usize = RING * KEY_WORDS;
/// Bytes of a block's compiled matrix on the device (32 MiB).
pub const MATRIX_BYTES: u64 = (MATRIX_WORDS * 4) as u64;
/// Most requests answered in one submission: a longer call is answered in batches of this many, so no call needs
/// more scratch memory than a call of 32, which a table's placement reserved.
pub const MAX_BATCH: usize = 32;

/// What a call computes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// The answers, rounded and packed.
    Answer,
    /// The answers' coefficients before the rounding (first pass plus packing product, modulo 2^54).
    Sums,
    /// The first pass alone.
    FirstPass,
    /// The packing product alone.
    Packing,
}

impl Mode {
    /// Whether the call runs the first pass (every mode but [`Mode::Packing`]).
    pub fn scans(self) -> bool {
        self != Mode::Packing
    }

    /// Whether the call runs the packing product (every mode but [`Mode::FirstPass`]).
    pub fn packs(self) -> bool {
        self != Mode::FirstPass
    }
}

/// What a table takes on a device, known before it is allocated: its memory from the build to the release, and the
/// scratch of a call of 32 requests at its full capacity, which its placement reserves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Footprint {
    /// Bytes kept on the device from the build to the release.
    pub resident: u64,
    /// Bytes a call of 32 requests at the full capacity makes for its duration.
    pub scratch: u64,
}

/// A device opened by its backend's probe, with what the probe's report says of it.
pub struct Opened<D> {
    pub device: D,
    /// The device in a few words (`Apple M4 Max, integrated GPU, Metal`).
    pub adapter: String,
    /// Its limits, when the backend reports them.
    pub limits: Option<DeviceLimits>,
}

/// Why a backend's probe opened no device, with what it knew of the device by then.
pub struct NotOpened {
    pub why: String,
    pub adapter: Option<String>,
    pub limits: Option<DeviceLimits>,
}

/// What a device backend supplies: its device opened, a table's memory on it, blocks copied into a table, a call run.
/// The shared bookkeeping makes an answer backend of it: which block the device holds at each index, a step's copy
/// that waits for the calls made against the blocks it replaces, the CPU's answer when the device does not hold a
/// call's blocks or the call's scratch does not fit the memory budget, the budget, the copy thread, the faults tests
/// inject, and the probe's checks against the CPU.
///
/// The shared layer calls [`Device::copy`] and [`Device::run`] on one table under that table's lock: a copy holds it
/// alone (no run of that table is under way), a run shares it (several runs of one table may be under way at once,
/// on several threads). Calls of different tables are not ordered by the shared layer.
pub trait Device: Send + Sync + Sized + 'static {
    /// The backend's name in the setting and the report (`wgpu`).
    const NAME: &'static str;

    /// The device's part of one table: its memory, freed when the part is dropped.
    type Table: Send + Sync + 'static;

    /// Opens the device and compiles its kernels; with `settings.testing.kernel_fault`, kernels whose answers differ
    /// from the CPU's (the probe's negative control).
    fn open(settings: &Settings) -> Result<Opened<Self>, NotOpened>;

    /// What a table of `rows` rows for `capacity` column blocks would take on the device, without allocating it. Fails
    /// when the device cannot hold such a table (its limits): the table then goes to the next backend.
    fn footprint(&self, rows: usize, capacity: usize) -> Result<Footprint, String>;

    /// Allocates the part of table `number` (`rows` rows, `capacity` column blocks) for its whole capacity, zero-filled.
    fn allocate(&self, number: u64, rows: usize, capacity: usize) -> Result<Self::Table, String>;

    /// Bytes a call of `count` requests (1 to [`MAX_BATCH`]) on the first `served` blocks of `table` makes on the
    /// device for its duration.
    fn scratch(&self, table: &Self::Table, served: usize, count: usize, mode: Mode) -> u64;

    /// Writes `blocks` (each block's cells, column-major, and its matrix as [`words`] gives it) into their places in
    /// `table`, and returns the submissions that took. With `wait`, returns once the device has written them; without,
    /// it may return before, and every later [`Device::run`] of the table still sees them. On a failure the shared
    /// layer takes none of the blocks as written.
    fn copy(
        &self,
        table: &Self::Table,
        blocks: &[(Arc<ServedBlock>, MatrixWords)],
        wait: bool,
    ) -> Result<u64, String>;

    /// Runs a call of `requests` (1 to [`MAX_BATCH`]) against the first `served` blocks of `table`, which the device
    /// holds, and reads its result back: with [`Mode::Answer`] the answers' bodies end to end (each request's
    /// coefficients rounded and packed as the CPU's), otherwise one 64-bit little-endian value a request and column,
    /// request-major. With `timing`, also the device's time for the call in milliseconds, when it can tell.
    fn run(
        &self,
        table: &Self::Table,
        served: usize,
        requests: &[CheckedRequest],
        mode: Mode,
        timing: bool,
    ) -> Result<(Vec<u8>, Option<f64>), String>;

    /// Why the device can no longer be used, once it was lost; `None` while it works.
    fn lost(&self) -> Option<String>;

    /// The largest buffer a table allocates on this device at once, before the memory budget: the probe allocates one
    /// of this size (or of the budget, when smaller) and frees it.
    fn largest_buffer(&self) -> u64;

    /// Allocates one buffer of `bytes` and frees it: whether the device takes a buffer that large now.
    fn try_allocate(&self, bytes: u64) -> Result<(), String>;

    /// Errors the device reported while working for table `number` outside the results of its calls, taken: a call
    /// that finds some fails with them. None by default.
    fn reported(&self, _number: u64) -> Vec<String> {
        Vec::new()
    }

    /// The latest errors the device reported outside any table's work (they fail no table), for the operator's report.
    /// None by default.
    fn unattributed(&self) -> Vec<String> {
        Vec::new()
    }

    /// What to check on the host when the probe failed with `why`, when the backend knows. None by default.
    fn hint(&self, _why: &str) -> Option<String> {
        None
    }

    /// For tests only: loses the device for the rest of the process, as a driver reset or a removed card does, so
    /// that [`Device::lost`] says why from then on. False, and nothing done, when the backend cannot (the default).
    #[doc(hidden)]
    fn lose(&self) -> bool {
        false
    }

    /// Whether the device compiles column blocks: the shared layer then asks it to compile each block of a table placed
    /// here, those of its build (a few at once, each on a thread of the build's) and each compiled alone or prepared
    /// aside ([`Device::compile`]), and installs the result on the device ([`Device::install`]). False by default: the
    /// CPU compiles every block, and each is copied from the host.
    fn compiles(&self) -> bool {
        false
    }

    /// What one block's compile of a table of `rows` rows takes on the device: its working bytes while it runs, and
    /// the bytes of the block's copy it leaves there until the block is installed or dropped. The memory budget counts
    /// both; a compile with no room is the CPU's. An error: the device cannot compile such a block (the CPU does, the
    /// error said in the warning). Asked only of a device that [`Device::compiles`].
    fn build_footprint(&self, rows: usize) -> Result<BuildFootprint, String> {
        Err(format!(
            "the {} backend compiles no block of {rows} rows",
            Self::NAME
        ))
    }

    /// Compiles one column block (its cells and the constant tables of its table's shape, [`BlockBuild`]) as the CPU's
    /// compile does, word for word, and reads its two public masks and its compiled matrix back to the host
    /// ([`Built`]); the block's cells and matrix stay on the device for [`Device::install`]. It touches no table's
    /// buffers, and runs without any table's lock, beside the table's calls and copies: a submission of its own (a
    /// queue or stream apart from the answers' is the backend's choice). Called on a thread that may wait for the
    /// device, never a rayon worker. On `Err` the CPU compiles the block, the error said in the warning; a lost device
    /// says so through [`Device::lost`] too. Asked only of a device that [`Device::compiles`].
    fn compile(&self, _build: &BlockBuild<'_>) -> Result<Built, String> {
        Err(format!("the {} backend compiles no block", Self::NAME))
    }

    /// Puts `blocks` in their places in `table` on the device, each from its compile's copy there (its index, and the
    /// [`Built::resident`] this device's [`Device::compile`] made): no copy from the host. As [`Device::copy`]: called
    /// under the table's lock held alone; returns the submissions it made; with `wait`, returns once they are in
    /// place, without, every later [`Device::run`] of the table sees them; on `Err` none counts as installed and the
    /// table fails to the CPU. The shared layer drops each copy once this returns: a backend that returns before the
    /// device has read one keeps what it reads alive until then. Asked only of a device that [`Device::compiles`].
    fn install(
        &self,
        _table: &Self::Table,
        _blocks: &[(usize, &(dyn Any + Send + Sync))],
        _wait: bool,
    ) -> Result<u64, String> {
        Err(format!("the {} backend installs no block", Self::NAME))
    }
}

/// A block's compiled matrix as the device takes it: signed 32-bit words, [`RING`] × [`KEY_WORDS`].
pub fn words(block: &ServedBlock) -> Result<MatrixWords, String> {
    let words = block.matrix_words().map_err(|e| e.message().to_string())?;
    if (words.rows, words.cols) != (RING, KEY_WORDS) {
        return Err(format!(
            "block {}'s compiled matrix is {} × {}, not {RING} × {KEY_WORDS}",
            block.index(),
            words.rows,
            words.cols
        ));
    }
    Ok(words)
}
