//! The output-digest check of a column block's compile: SHA-256 over every word the compile produces, so the build
//! with the faster block compile (patch 0002, feature `fast-block-compile`) and the build without it can each be
//! compared with one set of committed values (`expected/pack-digests.json`, written by the build without it).
//!
//! Taken from the NVIDIA benchmark's `ipir/bench/src/bin/pack_digest.rs` (its pull request 4, commit `d400e43b`), with
//! one change. The benchmark hashes the compiled matrix's storage label, which depends on the host's CPU as well as on
//! the words: `NativeMatrix::from_blocks` bit-packs words of at most 27 or 28 bits only where AVX-512 VBMI is present
//! (x86-64), and stores them as `i32` elsewhere. A committed digest would then hold on one kind of host only. This
//! digest hashes the matrix's signed width instead (the smallest width holding every centered word, a function of the
//! words alone), and [`storage_follows_width`] checks the storage the host chose against that width.
//!
//! Beside the benchmark's list (the production profile with random cells), a few cases the benchmark leaves out
//! ([`DIGEST_CASES`]): cells of all zeros and all `0xFFFF`, and a one-mask profile, where the packing state has a final
//! mask and a leftover and the server's answer and the wallet's decoding go through the two-prime reconstruction that
//! the faster compile changes. Their digest also covers a request built from fixed randomness (its packing keys are
//! made through `tau_coeffs`, which the faster compile changes too) and a whole build's answer to it.

use crate::{profile, setup, RING, ZERO};
use ipir_sp::native::{NativeProfile, NativePublicSetup, NativeRequest, NativeServer};
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use rayon::prelude::*;
use reinspiring::{
    lift_ntt::LiftContext, matrix::PackingMatrix, native::NativePreprocessed, prepared_native,
};
use sha2::{Digest, Sha256};

/// The row counts the digests are taken at (the benchmark's list). At 32,768 rows the hints take the three-prime path.
pub const DIGEST_ROWS: [usize; 4] = [2048, 8192, 16_384, 32_768];
/// The cell streams the digests are taken with (the benchmark's list).
pub const DIGEST_SEEDS: [u64; 3] = [1, 2, 3];
/// Where the committed digests are, from this crate's folder.
pub const PACK_DIGESTS: &str = "expected/pack-digests.json";

/// The benchmark's cells for one column block: `rows` × 2,048 cells, column-major, one `u32` of
/// `ChaCha20Rng::seed_from_u64(stream)` a cell, cut to 16 bits.
pub fn digest_cells(rows: usize, stream: u64) -> Vec<u16> {
    let mut rng = ChaCha20Rng::seed_from_u64(stream);
    (0..rows * RING).map(|_| rng.next_u32() as u16).collect()
}

/// One column block compiled through the public calls `NativeServer::build_with_concurrency` makes for it: the hints
/// (for each column, its `rows / d` polynomials dotted with the setup's query polynomials by `LiftContext::public_dot`),
/// then the packing state (`NativePreprocessed::build_two_mask` over the hints).
pub struct BlockCompile {
    /// One hint a column, d words each.
    pub hints: Vec<Vec<u64>>,
    /// The packing state: both public masks and the compiled matrix.
    pub pre: NativePreprocessed,
}

/// Compiles the block of `cells` (`rows` × 2,048, column-major) of a table of `rows` rows of the production profile,
/// setup without the column count, zero seed and snapshot.
pub fn compile_block_parts(rows: usize, cells: &[u16]) -> BlockCompile {
    let setup = setup(rows, RING);
    assert!(
        setup.profile().is_two_mask(),
        "the production profile has two masks"
    );
    compile_parts(&setup, cells)
}

/// Compiles one column block of `cells` for a one-block `setup`, two masks or one.
fn compile_parts(setup: &NativePublicSetup, cells: &[u16]) -> BlockCompile {
    let p = setup.profile();
    let rows = p.rows();
    assert_eq!(cells.len(), rows * RING);
    let (d, q) = (p.packing().d(), p.packing().q());
    let lift = LiftContext::new(d, q).unwrap();
    let public = lift
        .prepare_public_dot(setup.query_masks(), (p.packing().p() - 1).min(q / 2))
        .unwrap();
    let hints: Vec<Vec<u64>> = (0..d)
        .into_par_iter()
        .map(|col| {
            let coeffs: Vec<Vec<u64>> = cells[col * rows..(col + 1) * rows]
                .chunks_exact(d)
                .map(|poly| poly.iter().map(|&x| u64::from(x)).collect())
                .collect();
            lift.public_dot(&public, &coeffs).unwrap()
        })
        .collect();
    let pre = if p.is_two_mask() {
        NativePreprocessed::build_two_mask(setup.packing_setup(), &hints).unwrap()
    } else {
        NativePreprocessed::build(setup.packing_setup(), &hints).unwrap()
    };
    BlockCompile { hints, pre }
}

/// A block's digest and what it was taken over.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PackDigest {
    /// SHA-256 over the two part digests below, in order.
    pub digest: [u8; 32],
    /// SHA-256 over the hints' words, column after column, each word little-endian.
    pub hints: [u8; 32],
    /// SHA-256 over the packing state: the first mask's words, the second mask's words, the compiled matrix's signed
    /// width, rows, columns and modulus, then its words row-major (each a little-endian `u64`).
    pub packing: [u8; 32],
    /// The compiled matrix's signed width, in bits.
    pub matrix_bits: u32,
}

fn update(h: &mut Sha256, words: &[u64]) {
    for chunk in words.chunks(1 << 12) {
        h.update(
            chunk
                .iter()
                .flat_map(|x| x.to_le_bytes())
                .collect::<Vec<u8>>(),
        );
    }
}

/// The digest of a block's hints, masks and compiled matrix (canonical words) of signed width `matrix_bits`.
pub fn digest_of(
    hints: &[Vec<u64>],
    mask: &[u64],
    other_mask: &[u64],
    matrix: &PackingMatrix,
    matrix_bits: u32,
) -> PackDigest {
    let mut h = Sha256::new();
    for hint in hints {
        update(&mut h, hint);
    }
    let hints: [u8; 32] = h.finalize().into();
    let mut packing = Sha256::new();
    update(&mut packing, mask);
    update(&mut packing, other_mask);
    update(
        &mut packing,
        &[
            u64::from(matrix_bits),
            matrix.rows as u64,
            matrix.cols as u64,
            matrix.q,
        ],
    );
    update(&mut packing, &matrix.data);
    let packing: [u8; 32] = packing.finalize().into();
    let mut all = Sha256::new();
    all.update(hints);
    all.update(packing);
    PackDigest {
        digest: all.finalize().into(),
        hints,
        packing,
        matrix_bits,
    }
}

impl BlockCompile {
    /// This block's digest.
    pub fn digest(&self) -> PackDigest {
        digest_of(
            &self.hints,
            self.pre.mask(),
            self.pre.other_mask().expect("two masks"),
            &self.pre.matrix().to_compiled(),
            self.pre.matrix_magnitude_bits(),
        )
    }
}

/// The digest of the block of `rows` rows with the cells of stream `stream`.
pub fn pack_digest(rows: usize, stream: u64) -> PackDigest {
    compile_block_parts(rows, &digest_cells(rows, stream)).digest()
}

/// The cells of one of [`DIGEST_CASES`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaseCells {
    /// The benchmark's cells of one stream ([`digest_cells`]).
    Stream(u64),
    /// Every cell 0.
    Zeros,
    /// Every cell `0xFFFF`, the largest the profile stores.
    Max,
}

impl CaseCells {
    /// How the committed file names them.
    pub fn name(self) -> String {
        match self {
            Self::Stream(stream) => format!("stream {stream}"),
            Self::Zeros => "all 0".to_string(),
            Self::Max => "all 0xFFFF".to_string(),
        }
    }

    /// One column block of `rows` rows of these cells, column-major.
    pub fn cells(self, rows: usize) -> Vec<u16> {
        match self {
            Self::Stream(stream) => digest_cells(rows, stream),
            Self::Zeros => vec![0; rows * RING],
            Self::Max => vec![u16::MAX; rows * RING],
        }
    }
}

/// One case beside the benchmark's list: a one-block table of `rows` rows, the production profile (`masks` 2) or the
/// same parameters with one mask (`masks` 1), setup without the column count, zero seed and snapshot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DigestCase {
    pub rows: usize,
    pub masks: u32,
    pub cells: CaseCells,
}

/// The cases beside the benchmark's list, in the committed file's order.
pub const DIGEST_CASES: [DigestCase; 5] = [
    DigestCase {
        rows: 2048,
        masks: 2,
        cells: CaseCells::Zeros,
    },
    DigestCase {
        rows: 2048,
        masks: 2,
        cells: CaseCells::Max,
    },
    DigestCase {
        rows: 2048,
        masks: 1,
        cells: CaseCells::Stream(1),
    },
    DigestCase {
        rows: 2048,
        masks: 1,
        cells: CaseCells::Zeros,
    },
    DigestCase {
        rows: 8192,
        masks: 1,
        cells: CaseCells::Max,
    },
];

/// The randomness a case's request is built from (`ChaCha20Rng::from_seed`); it asks for row `rows / 2 + 1`.
pub const CASE_REQUEST_SEED: [u8; 32] = [0x06; 32];

/// The profile of a case: the production one, or its parameters with one mask (and upstream's default mask width).
pub fn case_profile(case: &DigestCase, cols: usize) -> NativeProfile {
    match case.masks {
        2 => profile(case.rows, cols),
        1 => NativeProfile::new(profile(case.rows, cols).packing().clone(), case.rows, cols)
            .expect("a shape the profile allows"),
        masks => panic!("{masks} masks"),
    }
}

/// A case's digest and what it was taken over.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaseDigest {
    /// SHA-256 over the part digests below, in order.
    pub digest: [u8; 32],
    /// As [`PackDigest::hints`].
    pub hints: [u8; 32],
    /// SHA-256 over the packing state as upstream writes it for a separate packing service
    /// (`reinspiring::prepared_native::write`: its masks, a one-mask profile's leftover, the compiled matrix as signed
    /// words, whatever the host stores), then the table's published masks (`NativePublished::to_bytes`).
    pub packing: [u8; 32],
    /// SHA-256 of the request's bytes.
    pub request: [u8; 32],
    /// SHA-256 of the whole build's answer to it (`NativeServer::respond`).
    pub answer: [u8; 32],
    /// The compiled matrix's signed width, in bits.
    pub matrix_bits: u32,
}

/// Compiles a case's block, builds its table whole and answers one request built from fixed randomness for row
/// `rows / 2 + 1`; the answer, decoded with the published masks and through the prepared decoding, must give that
/// row's cells. Returns the digest and the compiled block (for its storage).
pub fn case_digest(case: &DigestCase) -> (CaseDigest, BlockCompile) {
    let make = || NativePublicSetup::new_without_columns(case_profile(case, RING), ZERO, ZERO);
    let setup = make();
    let cells = case.cells.cells(case.rows);
    let block = compile_parts(&setup, &cells);
    let table = NativeServer::build_with_concurrency(make(), cells.clone(), 2).unwrap();
    let published = table.published();
    let row = case.rows / 2 + 1;
    let mut rng = ChaCha20Rng::from_seed(CASE_REQUEST_SEED);
    let mut asked = NativeRequest::generate_with_rng(&setup, row, &mut rng).unwrap();
    let (answer, _) = table.respond(asked.bytes()).unwrap();
    let truth: Vec<u64> = (0..RING)
        .map(|col| u64::from(cells[col * case.rows + row]))
        .collect();
    assert_eq!(
        asked.decode(&published, &answer).unwrap(),
        truth,
        "{case:?}"
    );
    let prepared = published.prepare(&setup).unwrap();
    asked.prepare_decode(&prepared).unwrap();
    assert_eq!(
        asked.decode_prepared(&prepared, &answer).unwrap(),
        truth,
        "{case:?}"
    );

    let mut h = Sha256::new();
    for hint in &block.hints {
        update(&mut h, hint);
    }
    let hints: [u8; 32] = h.finalize().into();
    let mut stored = Vec::new();
    prepared_native::write(&mut stored, std::slice::from_ref(&block.pre)).unwrap();
    let mut h = Sha256::new();
    h.update(&stored);
    h.update(published.to_bytes());
    let packing: [u8; 32] = h.finalize().into();
    let request: [u8; 32] = Sha256::digest(asked.bytes()).into();
    let answer: [u8; 32] = Sha256::digest(&answer).into();
    let mut all = Sha256::new();
    for part in [hints, packing, request, answer] {
        all.update(part);
    }
    let digest = CaseDigest {
        digest: all.finalize().into(),
        hints,
        packing,
        request,
        answer,
        matrix_bits: block.pre.matrix_magnitude_bits(),
    };
    (digest, block)
}

/// Whether a compiled matrix's storage (`NativeMatrixStorage::label`) is the one `NativeMatrix::from_blocks` picks for
/// words of `bits` signed bits: bit-packed 27 or 28 bits where the host packs (the production profile meets the other
/// conditions: q a power of two, rows a multiple of 4, columns of 8), else `i32` up to 32 bits and `i64` above.
pub fn storage_follows_width(label: &str, bits: u32) -> bool {
    match label {
        "packed27" => bits <= 27,
        "packed28" => bits == 28,
        "i32" => bits <= 32,
        "i64" => bits > 32,
        _ => false,
    }
}

/// Lower-case hexadecimal of a digest.
pub fn digest_hex(d: &[u8; 32]) -> String {
    crate::hex(d)
}

/// The committed digests' file: one entry per row count and stream, in the order of [`DIGEST_ROWS`] and
/// [`DIGEST_SEEDS`], then one per case of [`DIGEST_CASES`], from the build this runs in. The example `pack_digests`
/// writes it from the build without the feature; the test `pack_digest` reads it back in either build.
pub fn pack_digests_json(
    digests: &[(usize, u64, PackDigest)],
    cases: &[(DigestCase, CaseDigest)],
) -> String {
    let entries: Vec<String> = digests
        .iter()
        .map(|(rows, stream, d)| {
            format!(
                "    {{ \"rows\": {rows}, \"cellStream\": {stream}, \"digest\": \"{}\", \"hints\": \"{}\", \
                 \"packing\": \"{}\", \"matrixBits\": {} }}",
                digest_hex(&d.digest),
                digest_hex(&d.hints),
                digest_hex(&d.packing),
                d.matrix_bits
            )
        })
        .collect();
    let cases: Vec<String> = cases
        .iter()
        .map(|(case, d)| {
            format!(
                "    {{ \"rows\": {}, \"masks\": {}, \"cells\": \"{}\", \"digest\": \"{}\", \"hints\": \"{}\", \
                 \"packing\": \"{}\", \"request\": \"{}\", \"answer\": \"{}\", \"matrixBits\": {} }}",
                case.rows,
                case.masks,
                case.cells.name(),
                digest_hex(&d.digest),
                digest_hex(&d.hints),
                digest_hex(&d.packing),
                digest_hex(&d.request),
                digest_hex(&d.answer),
                d.matrix_bits
            )
        })
        .collect();
    format!(
        "{{\n  \"description\": \"SHA-256 over every word one column block's compile produces (src/pack_digest.rs): \
         the profile ipir-sp-1, setup without the column count, zero seed and snapshot, rows x 2048 cells from \
         ChaCha20Rng::seed_from_u64(cellStream). Written by the build without the feature fast-block-compile \
         (upstream's compile); both builds must give these.\",\n  \"writtenBy\": \"cargo run --locked --release -p \
         ipir-sp-checks --no-default-features --example pack_digests -- checks/{PACK_DIGESTS}\",\n  \"digests\": \
         [\n{}\n  ],\n  \"casesDescription\": \"Beside them, one-block tables of the profile with two masks or one \
         (the same parameters), cells from a stream, all 0 or all 0xFFFF: SHA-256 over the hints, the packing state \
         as upstream writes it (prepared_native::write) with the published masks, a request for row rows/2+1 from \
         ChaCha20Rng::from_seed of 32 bytes 0x06, and the whole build's answer to it, which decodes to the row's \
         cells.\",\n  \"cases\": [\n{}\n  ]\n}}\n",
        entries.join(",\n"),
        cases.join(",\n")
    )
}
