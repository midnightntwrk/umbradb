//! The host side of a column block's compile on a device (`device::prep`, `device::rns32`), against what the NVIDIA
//! benchmark checks its GPU builds with (`tests/data/benchmark-block-build.json`, whose `origin` says where each value
//! comes from), and against this crate's own compile:
//!
//! - the constant tables of each table shape are the benchmark's file, byte for byte;
//! - a block compiled by a table here gives the benchmark's digest of every output word (hints, both masks, matrix);
//! - each stage's CPU output (hint masks, slots before and after the chains, the compile's input digits, the matrix)
//!   is the benchmark's, and ends in this crate's compiled block;
//! - computed from the tables alone, with the kernels' 30-bit arithmetic, each stage gives those outputs.
//!
//! By default, the tables of every shape and the blocks of 2,048 rows; `UMBRADB_IPIR_SP_LARGE=1` adds the blocks and
//! stages of 4,096 to 32,768 rows (about 1 GB at the largest, under the heavy lock).

use ipir_sp_client::{profile::RING, TableSetup};
use ipir_sp_core::device::prep::{self, BuildPrep, StageOutputs};
use ipir_sp_core::device::rns32::{Prepared32, Prime, Rns32};
use ipir_sp_core::{AnswerBackend, CpuBackend, Table};
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use rayon::prelude::*;
use reinspiring::{
    compile::{collapse_kg_exponents, compile_fast, tau_coeffs},
    native::{aggregate_masks_reference, decompose, NativePreprocessed},
    native_matrix::NativeMatrix,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::Arc;

/// The row count of the default run; the others run behind `UMBRADB_IPIR_SP_LARGE=1`.
const DEFAULT_ROWS: usize = 2048;

fn large() -> bool {
    std::env::var("UMBRADB_IPIR_SP_LARGE").is_ok_and(|v| v == "1")
}

fn runs(rows: usize) -> bool {
    rows == DEFAULT_ROWS || large()
}

fn vectors() -> Value {
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/data/benchmark-block-build.json");
    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
}

fn entries<'a>(v: &'a Value, key: &str) -> &'a Vec<Value> {
    v[key].as_array().unwrap()
}

fn num(e: &Value, key: &str) -> usize {
    e[key].as_u64().unwrap() as usize
}

fn text<'a>(e: &'a Value, key: &str) -> &'a str {
    e[key].as_str().unwrap()
}

/// The benchmark's cells of one column block: `rows` × 2,048, column-major, one `u32` of
/// `ChaCha20Rng::seed_from_u64(seed)` a cell, cut to 16 bits.
fn cells(rows: usize, seed: u64) -> Vec<u16> {
    let mut rng = ChaCha20Rng::seed_from_u64(seed);
    (0..rows * RING).map(|_| rng.next_u32() as u16).collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Little-endian words into a hash, in order, as the benchmark hashes its files and digests.
fn update<T: Copy, const N: usize>(h: &mut Sha256, words: &[T], le: impl Fn(T) -> [u8; N]) {
    for chunk in words.chunks(1 << 12) {
        h.update(chunk.iter().flat_map(|&x| le(x)).collect::<Vec<u8>>());
    }
}

fn sha_words<T: Copy, const N: usize>(words: &[T], le: impl Fn(T) -> [u8; N]) -> String {
    let mut h = Sha256::new();
    update(&mut h, words, le);
    hex(&h.finalize())
}

fn sha_rows(rows: &[Vec<u64>]) -> String {
    sha_words(&rows.concat(), u64::to_le_bytes)
}

fn one_block_setup(rows: usize) -> ipir_sp::native::NativePublicSetup {
    TableSetup::new(rows, RING).unwrap().into_native()
}

/// One block of `cells` compiled by a table of this crate (`Table::build`, the CPU's compile), its packing state.
fn compiled_here(rows: usize, cells: &[u16]) -> Arc<ipir_sp_core::ServedBlock> {
    let cpu: Arc<dyn AnswerBackend> = Arc::new(CpuBackend);
    let (table, _) = Table::build(rows, 1, vec![cells.to_vec()], cpu).unwrap();
    table.snapshot().blocks()[0].clone()
}

/// The benchmark's `pack_digest` of a block: SHA-256 over the hints' digest and the packing state's digest (the first
/// mask, the second, the matrix's storage label, its rows, columns and modulus, then its canonical words).
fn pack_digest(hints: &[Vec<u64>], pre: &NativePreprocessed, storage: &str) -> [String; 3] {
    let mut h = Sha256::new();
    update(&mut h, &hints.concat(), u64::to_le_bytes);
    let hints = h.finalize();
    let matrix = pre.matrix().to_compiled();
    let mut packing = Sha256::new();
    update(&mut packing, pre.mask(), u64::to_le_bytes);
    update(&mut packing, pre.other_mask().unwrap(), u64::to_le_bytes);
    packing.update(storage);
    update(
        &mut packing,
        &[matrix.rows as u64, matrix.cols as u64, matrix.q],
        u64::to_le_bytes,
    );
    update(&mut packing, &matrix.data, u64::to_le_bytes);
    let packing = packing.finalize();
    let mut all = Sha256::new();
    all.update(hints);
    all.update(packing);
    [hex(&all.finalize()), hex(&hints), hex(&packing)]
}

#[test]
fn the_tables_of_every_shape_are_the_benchmarks_file() {
    let v = vectors();
    let tables = entries(&v, "tables");
    assert_eq!(tables.len(), 7);
    for e in tables {
        let rows = num(e, "rows");
        let prep = BuildPrep::for_rows(rows).unwrap();
        let bytes = prep.to_bytes();
        assert_eq!(bytes.len(), num(e, "bytes"), "{rows} rows");
        assert_eq!(
            hex(&Sha256::digest(&bytes)),
            text(e, "sha256"),
            "{rows} rows"
        );
        // The header is JSON whose sections are the file's, in order.
        let header: Value = serde_json::from_slice(
            &bytes[12..12 + u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize],
        )
        .unwrap();
        assert_eq!(header["format"], prep::FORMAT);
        assert_eq!(num(&header, "rows"), rows);
        assert_eq!(num(&header, "polys"), rows / RING);
        let names: Vec<&str> = header["sections"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| text(s, "name"))
            .collect();
        let ours: Vec<&str> = prep.sections().iter().map(|(n, _)| *n).collect();
        assert_eq!(names, ours);
        for (name, words) in prep.sections() {
            assert_eq!(prep.section(name), Some(words));
        }
        assert_eq!(prep.section("none"), None);
    }
}

#[test]
fn a_block_compiled_here_has_the_benchmarks_digest() {
    let v = vectors();
    // The digest hashes the matrix's storage label, which the benchmark's CPU chose (`i32` on its host); the words are
    // the same on every host, and they fit i32 (checked below), so the label recorded is hashed whatever this host
    // stores them as.
    let storage = text(&v, "storage");
    assert_eq!(storage, "i32");
    let mut checked = 0;
    for e in entries(&v, "blocks") {
        let (rows, seed) = (num(e, "rows"), num(e, "seed") as u64);
        if !runs(rows) {
            continue;
        }
        let cells = cells(rows, seed);
        let block = compiled_here(rows, &cells);
        let hints = prep::hint_masks(&one_block_setup(rows), &cells).unwrap();
        let [all, hints, packing] = pack_digest(&hints, block.preprocessed(), storage);
        assert_eq!(hints, text(e, "hints"), "{rows} rows, seed {seed}: hints");
        assert_eq!(
            packing,
            text(e, "packing"),
            "{rows} rows, seed {seed}: packing state"
        );
        assert_eq!(all, text(e, "digest"), "{rows} rows, seed {seed}");
        assert!(block.matrix_words().unwrap().width <= 32);
        checked += 1;
    }
    assert!(checked >= 8, "{checked} blocks");
}

/// The SHA-256 of each stage output, in the layout of the benchmark's files.
fn stage_digests(s: &StageOutputs) -> [(&'static str, Option<String>); 5] {
    [
        ("hintMasks", Some(sha_rows(&s.hint_masks))),
        ("slotsBefore", Some(sha_rows(&s.slots_before))),
        ("slotsAfter", Some(sha_rows(&s.slots_after))),
        ("digits", Some(sha_words(&s.digits, i32::to_le_bytes))),
        (
            "matrix",
            (!s.matrix.is_empty()).then(|| sha_words(&s.matrix, u64::to_le_bytes)),
        ),
    ]
}

#[test]
fn each_stage_is_the_benchmarks_and_ends_in_the_block_compiled_here() {
    let v = vectors();
    let mut checked = 0;
    for e in entries(&v, "stages") {
        let (rows, seed, steps) = (num(e, "rows"), num(e, "seed") as u64, num(e, "chainSteps"));
        if !runs(rows) {
            continue;
        }
        let cells = cells(rows, seed);
        assert_eq!(
            sha_words(&cells, u16::to_le_bytes),
            text(e, "cells"),
            "{rows} rows, seed {seed}: cells"
        );
        let s = prep::stage_outputs(&one_block_setup(rows), &cells, steps).unwrap();
        for (key, got) in stage_digests(&s) {
            let want = e.get(key).and_then(Value::as_str);
            assert_eq!(
                got.as_deref(),
                want,
                "{rows} rows, seed {seed}, {steps} chain steps: {key}"
            );
        }
        if steps == RING / 2 - 1 {
            let block = compiled_here(rows, &cells);
            let pre = block.preprocessed();
            assert_eq!(
                s.slots_after[0],
                pre.mask(),
                "{rows} rows, seed {seed}: the first mask"
            );
            assert_eq!(
                s.slots_after[RING / 2],
                pre.other_mask().unwrap(),
                "{rows} rows, seed {seed}: the second mask"
            );
            assert!(
                s.matrix == pre.matrix().to_compiled().data,
                "{rows} rows, seed {seed}: the matrix"
            );
        }
        checked += 1;
    }
    assert!(checked >= 3, "{checked} stage sets");
}

/// The three primes as the tables give them: each prime's transforms from `tables`, the CRT constants from the header.
fn rns_of(prep: &BuildPrep) -> Rns32 {
    let d = prep.d;
    let primes = prep
        .crt
        .p
        .iter()
        .enumerate()
        .map(|(j, &p)| {
            let t = |k: usize| prep.tables[(4 * j + k) * d..(4 * j + k + 1) * d].to_vec();
            // `d_inv` is only used to prepare operands; the tables' operands are prepared already.
            Prime {
                p,
                fwd: t(0),
                fwdq: t(1),
                inv: t(2),
                invq: t(3),
                d_inv: 0,
            }
        })
        .collect();
    Rns32 {
        primes,
        crt: prep.crt,
        q: prep.q,
    }
}

/// Prepared operands from a section and its quotients, `[prime][operand][d]`.
fn prepared_of(t: &[u32], tq: &[u32], operands: usize, d: usize) -> Prepared32 {
    let cut = |x: &[u32]| -> Vec<Vec<Vec<u32>>> {
        (0..3)
            .map(|j| {
                (0..operands)
                    .map(|k| x[(j * operands + k) * d..(j * operands + k + 1) * d].to_vec())
                    .collect()
            })
            .collect()
    };
    Prepared32 {
        t: cut(t),
        tq: cut(tq),
    }
}

/// Every stage computed from the tables alone, with the 30-bit arithmetic the kernels use, gives the CPU's output.
fn check_stages_from_the_tables(rows: usize, seed: u64) {
    let setup = one_block_setup(rows);
    let cells = cells(rows, seed);
    let want = prep::stage_outputs(&setup, &cells, RING / 2 - 1).unwrap();
    let prep = BuildPrep::for_rows(rows).unwrap();
    let (d, q) = (prep.d, prep.q);
    let rns = rns_of(&prep);
    let centred = |x: u64| {
        if x > q / 2 {
            x as i64 - q as i64
        } else {
            x as i64
        }
    };

    // Hints: each column's polynomials dotted with the prepared query masks.
    let hint = prepared_of(&prep.hint_t, &prep.hint_q, prep.polys, d);
    let hints: Vec<Vec<u64>> = (0..d)
        .into_par_iter()
        .map(|col| {
            let coeffs: Vec<Vec<u64>> = cells[col * rows..(col + 1) * rows]
                .chunks_exact(d)
                .map(|p| p.iter().map(|&x| u64::from(x)).collect())
                .collect();
            rns.dot(&hint, &coeffs)
        })
        .collect();
    assert!(
        hints == want.hint_masks,
        "{rows} rows: hints from the tables"
    );

    // Aggregation, then aggregation row r to slot `slotOfRow[r]`.
    let agg = aggregate_masks_reference(&hints, q).unwrap();
    let mut slots = vec![Vec::new(); d];
    for (r, row) in agg.into_iter().enumerate() {
        slots[prep.slot_of_row[r] as usize] = row;
    }
    assert!(
        slots == want.slots_before,
        "{rows} rows: slots before the chains"
    );

    // The chains: step s of the left chain takes entry s of the exponents, of the right chain entry d/2 - 1 + s; its
    // digits go to row `phatRows` of that entry.
    let gadget = prepared_of(&prep.gadget_t, &prep.gadget_q, 2, d);
    let params = setup.packing_setup().params();
    let (left, right) = slots.split_at_mut(d / 2);
    let chain = |half: &mut [Vec<u64>], first: usize| -> Vec<(usize, Vec<Vec<u64>>)> {
        let mut steps = Vec::new();
        for (s, idx) in (1..half.len()).rev().enumerate() {
            let k = first + s;
            let ds = decompose(&half[idx], params).unwrap();
            let unrotated: Vec<_> = ds
                .iter()
                .map(|x| tau_coeffs(x, u64::from(prep.inv_exps[k]), q))
                .collect();
            let update = tau_coeffs(&rns.dot(&gadget, &unrotated), u64::from(prep.exps[k]), q);
            for (a, x) in half[idx - 1].iter_mut().zip(update) {
                *a = (*a + x) & (q - 1);
            }
            steps.push((k, ds));
        }
        steps
    };
    let (left_steps, right_steps) = rayon::join(|| chain(left, 0), || chain(right, d / 2 - 1));
    assert!(
        slots == want.slots_after,
        "{rows} rows: slots after the chains"
    );
    let mut digits = vec![0i32; 2 * d * d];
    for (k, ds) in left_steps.into_iter().chain(right_steps) {
        let row = prep.phat_rows[k] as usize;
        for (limb, x) in ds.iter().enumerate() {
            for (i, &c) in x.iter().enumerate() {
                digits[(limb * d + row) * d + i] = centred(c) as i32;
            }
        }
    }
    assert!(digits == want.digits, "{rows} rows: the compile's input");

    // Every row is a step's or a missing one, once; the missing rows stay zero.
    let mut seen = vec![0u8; d];
    for &r in prep.phat_rows.iter().chain(&prep.missing_rows) {
        seen[r as usize] += 1;
    }
    assert!(seen.iter().all(|&n| n == 1));
    for &r in &prep.missing_rows {
        for limb in 0..2 {
            let at = (limb * d + r as usize) * d;
            assert!(digits[at..at + d].iter().all(|&x| x == 0));
        }
    }

    // The compile: each limb's digits read back from their rows, in the order of the exponents, give the matrix.
    let exponents: Vec<u64> = prep.exps.iter().map(|&g| u64::from(g)).collect();
    assert_eq!(exponents, collapse_kg_exponents(d));
    let blocks: Vec<_> = (0..2)
        .into_par_iter()
        .map(|limb| {
            let ts: Vec<Vec<u64>> = prep
                .phat_rows
                .iter()
                .map(|&r| {
                    let at = (limb * d + r as usize) * d;
                    digits[at..at + d]
                        .iter()
                        .map(|&x| (i64::from(x)).rem_euclid(q as i64) as u64)
                        .collect()
                })
                .collect();
            compile_fast(&ts, &exponents, q).unwrap()
        })
        .collect();
    let matrix = NativeMatrix::from_blocks(blocks)
        .unwrap()
        .to_compiled()
        .data;
    assert!(
        matrix == want.matrix,
        "{rows} rows: the matrix from the compile's input"
    );

    // The inverse exponents invert the exponents modulo 2d.
    for (&g, &h) in prep.exps.iter().zip(&prep.inv_exps) {
        assert_eq!(u64::from(g) * u64::from(h) % (2 * d as u64), 1);
    }
}

#[test]
fn each_stage_follows_from_the_tables() {
    check_stages_from_the_tables(DEFAULT_ROWS, 1);
    if large() {
        check_stages_from_the_tables(6144, 103);
        check_stages_from_the_tables(32_768, 3);
    }
}

#[test]
fn shapes_the_kernels_do_not_handle_are_refused() {
    // A row count the profile refuses.
    assert!(BuildPrep::for_rows(1000).is_err());
    // A setup of two column blocks: the tables are a block's.
    let wide = TableSetup::new(2048, 2 * RING).unwrap().into_native();
    let error = BuildPrep::new(&wide).unwrap_err();
    assert!(error.message().contains("one column block"), "{error}");
    // Cells of another length.
    assert!(prep::hint_masks(&one_block_setup(2048), &[0u16; 16]).is_err());
}
