//! What every device backend shares about a call: the sizes of a block's compiled matrix and of a request's key, the
//! most requests answered in one submission, what a call computes ([`Mode`]), and a block's matrix as a device takes
//! it ([`words`]).

use crate::{MatrixWords, ServedBlock};
use ipir_sp_client::profile::{GADGET_DIGITS, RING};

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
