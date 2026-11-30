//! Host code for a column block's compile on a device (a GPU, through Metal, CUDA or `wgpu`), shared by every device
//! backend and behind no Cargo feature: the constant tables of a table shape ([`prep::BuildPrep`]), on the three
//! 30-bit primes of [`rns32`], and the CPU's outputs of each stage of a block's compile ([`prep::stage_outputs`]), which
//! a device's are checked against. Nothing here runs on a device, and a table is compiled and answered as before.
//!
//! The answers on a device, shared by the device backends: a backend supplies its device's operations ([`Device`]:
//! open it, what a table takes on it, a table allocated for its capacity, blocks copied into their places, a call run
//! against the blocks the device holds, a lost device), and [`DeviceBackend`] makes an answer backend of them with
//! the bookkeeping every device needs: which block the device holds at each index, a step's copy that waits for the
//! calls made against the blocks it replaces, the CPU's answer when the device does not hold a call's blocks or the
//! call's scratch does not fit the memory budget, the budget's count, the copy thread, and the faults tests inject
//! ([`Fault`]); and one probe for every device backend ([`probe_device`]). With them, what every device backend shares about a call: the sizes of a block's compiled matrix and
//! of a request's key, the most requests answered in one submission ([`MAX_BATCH`]), what a call computes ([`Mode`]),
//! and a block's matrix as a device takes it ([`words`]).
//!
//! What the native backends (Metal, CUDA) share about a call apart from their device: its threads and segments, and
//! the requests' words in the layouts their kernels read ([`call`]).
//!
//! A column block compiled on a device: a device that compiles ([`Device::compiles`]) is given each block of a table
//! placed on it, the blocks of its build (a few at once) and each block compiled alone or prepared aside
//! ([`BlockBuild`]: the cells and its shape's constant tables),
//! returns what it read back and its copy of the block on the device ([`Built`]), and installs that copy when the
//! step that serves the block is copied ([`Device::install`]); the host state is made from what it read back, so the
//! block's bytes are the CPU's. What a compile holds counts against the memory budget ([`BuildFootprint`]).

mod backend;
pub mod call;
mod compile;
mod ops;
pub mod prep;
mod probe;
pub mod rns32;
mod table;

pub use backend::{DeviceAnswerBackend, DeviceBackend, Fault, UploadCounts};
pub(crate) use compile::build_compiles_at_once;
pub use compile::{
    set_build_compiles_at_once, BlockBuild, BuildFootprint, Built, CompileCounts,
    BUILD_COMPILES_AT_ONCE, BUILD_POOL_COMPILES_AT_ONCE,
};
pub use ops::{
    words, Device, Footprint, Mode, NotOpened, Opened, KEY_WORDS, MATRIX_BYTES, MATRIX_WORDS,
    MAX_BATCH,
};
pub use prep::{BuildPrep, StageOutputs};
pub use probe::{probe_device, ProbeOutcome, Probed};
