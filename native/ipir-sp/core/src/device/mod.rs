//! Host code for a column block's compile on a device (a GPU, through Metal, CUDA or `wgpu`), shared by every device
//! backend and behind no Cargo feature: the constant tables of a table shape ([`prep::BuildPrep`]), on the three
//! 30-bit primes of [`rns32`], and the CPU's outputs of each stage of a block's compile ([`prep::stage_outputs`]), which
//! a device's are checked against. Nothing here runs on a device, and a table is compiled and answered as before.

pub mod prep;
pub mod rns32;

pub use prep::{BuildPrep, StageOutputs};
