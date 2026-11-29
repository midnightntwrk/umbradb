//! Host code for a column block's compile on a device (a GPU, through Metal, CUDA or `wgpu`), shared by every device
//! backend and behind no Cargo feature: the constant tables of a table shape ([`prep::BuildPrep`]), on the three
//! 30-bit primes of [`rns32`], and the CPU's outputs of each stage of a block's compile ([`prep::stage_outputs`]), which
//! a device's are checked against. Nothing here runs on a device, and a table is compiled and answered as before.
//!
//! What every device backend shares about a call: the sizes of a block's compiled matrix and of a request's key, the
//! most requests answered in one submission ([`MAX_BATCH`]), what a call computes ([`Mode`]), and a block's matrix as
//! a device takes it ([`words`]).

mod ops;
pub mod prep;
pub mod rns32;
#[cfg(feature = "wgpu")]
pub(crate) mod table;

pub use ops::{
    words, Device, Footprint, Mode, NotOpened, Opened, KEY_WORDS, MATRIX_BYTES, MATRIX_WORDS,
    MAX_BATCH,
};
pub use prep::{BuildPrep, StageOutputs};
