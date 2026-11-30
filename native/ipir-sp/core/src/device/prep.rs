//! The constant tables of a column block's compile on a device, for one table shape ([`BuildPrep`]), and the CPU's
//! outputs of one block's compile, stage by stage, that a device's are checked against ([`stage_outputs`]).
//!
//! A compile on a device gives the words of the CPU's compile of one column block: the hint masks, then the two public
//! masks and the compiled matrix of `NativePreprocessed::build_two_mask`. Its exact dot products run over three 30-bit
//! primes ([`super::rns32`]) instead of the crates' 42-bit ones: the exact integer is the same, so the words are the
//! same. The tables come from the crates' own data: the setup's query masks, the collapse exponents, and the packing
//! setup's gadget masks, read through vendored patch 0006 (`NativeSetup::gadget_masks`).
//!
//! The stages of the compile, and the tables each reads:
//!
//! 1. **Hints.** Each column's `rows / d` polynomials dotted with the query masks: the prepared masks `hintT` and
//!    their Shoup quotients `hintQ` (`[prime][polynomial][d]`), and the primes' transforms `tables`.
//! 2. **Aggregation.** The d hint masks through the crate's integer ring FFT (`aggregate_masks`), exact in i64 for its
//!    first `i64Stages` stages and in 128 bits for the last two, then reordered into slots: aggregation row r becomes
//!    slot `slotOfRow[r]` ([`slot_order`]).
//! 3. **Chains.** Two collapse chains of `steps` = d/2 - 1 steps each, one from slot d/2 - 1 down to slot 0, the other
//!    from slot d - 1 down to slot d/2. A step takes its slot's gadget digits, rotates them by the inverse exponent,
//!    dots them with the gadget masks (`gadgetT`, `gadgetQ`, `[prime][limb][d]`), rotates the product by the exponent
//!    and adds it to the next slot. Step s of the left chain uses entry k = s of `exps` and `invExps`, step s of the
//!    right chain entry k = d/2 - 1 + s. Slot 0 ends as the first public mask, slot d/2 as the second.
//! 4. **Compile.** The digits of step k, centred, at row `phatRows[k]` (the bit-reversed `(exps[k] - 1) / 2`) of a
//!    d × d array per gadget limb; the `missingRows` no step writes stay zero. The ring FFT of compilation turns the
//!    two arrays into the matrix: d rows of 2d words.
//!
//! Taken from the NVIDIA benchmark (`midnight-experiments/ipir-benchmark-nvidia`, commit `88fe02c`),
//! `ipir/bench/src/gpu_prep.rs`: [`BuildPrep`] is its `GpuPrep` and [`stage_outputs`] its `reference`, with the same
//! arithmetic. Changes: the tables are typed fields, from which [`BuildPrep::to_bytes`] writes the benchmark's file
//! byte for byte (its `GpuPrep::write`); a shape the kernels are not written for is an error, not a panic;
//! [`BuildPrep::for_rows`] takes the setup every table of this crate has; and the stage outputs leave out the compiled
//! matrix's storage label, which depends on the host's CPU, not on the words.

use super::rns32::{Crt3, Rns32, D};
use crate::Error;
use ipir_sp::native::NativePublicSetup;
use ipir_sp_client::{profile::RING, TableSetup};
use rayon::prelude::*;
use reinspiring::{
    compile::{collapse_kg_exponents, compile_fast, tau_coeffs},
    lift_ntt::LiftContext,
    native::{aggregate_masks_reference, decompose, NativeSetup},
    native_matrix::NativeMatrix,
};

/// The magic of the tables' file ([`BuildPrep::to_bytes`]).
pub const MAGIC: &[u8; 8] = b"IPIRGBP1";

/// The format named in the tables' header.
pub const FORMAT: &str = "ipir-gpu-build-prep/1";

/// The slot order of the collapse chains: odd exponents as left powers of 5, then their negatives. `order[s]` is the
/// aggregation row that becomes slot s.
pub fn slot_order(d: usize) -> Vec<usize> {
    let mut order = Vec::with_capacity(d);
    let mut g = 1usize;
    for _ in 0..d / 2 {
        order.push((g - 1) / 2);
        g = g * 5 % (2 * d);
    }
    g = 1;
    for _ in 0..d / 2 {
        let e = (2 * d - g) % (2 * d);
        order.push((e - 1) / 2);
        g = g * 5 % (2 * d);
    }
    order
}

/// g^-1 modulo 2d (a power of two; g odd): g^(d - 1), since the unit group has order d.
pub fn invert_mod_2d(g: u64, d: usize) -> u64 {
    let m = 2 * d as u64;
    let (mut r, mut b, mut e) = (1u64, g % m, d as u64 - 1);
    while e > 0 {
        if e & 1 == 1 {
            r = r * b % m;
        }
        b = b * b % m;
        e >>= 1;
    }
    assert_eq!(r * (g % m) % m, 1, "{g} is not a unit modulo {m}");
    r
}

/// The bit reversal of `x` in log2(d) bits.
fn bitrev(x: usize, d: usize) -> usize {
    x.reverse_bits() >> (usize::BITS - d.trailing_zeros())
}

fn failed(error: impl std::fmt::Display) -> Error {
    Error::failed(format!("IPIR+SP: {error}"))
}

/// The constant tables of one table shape (its rows), for a column block's compile on a device. Every table of the
/// same rows shares them (the setup does not depend on the column count).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuildPrep {
    /// The ring degree, 2,048.
    pub d: usize,
    pub rows: usize,
    /// Polynomials a column: `rows / d`.
    pub polys: usize,
    /// The modulus, a power of two.
    pub q: u64,
    /// Bits of a gadget digit, and the low bits the decomposition drops; `dropped + 2 × bits = log2(q)`.
    pub gadget_bits: u32,
    pub dropped_bits: u32,
    /// Steps of each collapse chain: d/2 - 1.
    pub steps: usize,
    /// Aggregation stages exact in i64: all but the last two.
    pub i64_stages: u32,
    /// The three primes and their CRT constants.
    pub crt: Crt3,
    /// For each prime: its forward transform, the forward quotients, its inverse transform, the inverse quotients, d
    /// words each.
    pub tables: Vec<u32>,
    /// The query masks prepared over the primes, `[prime][polynomial][d]`, and their Shoup quotients.
    pub hint_t: Vec<u32>,
    pub hint_q: Vec<u32>,
    /// The gadget masks prepared over the primes, `[prime][limb][d]`, and their Shoup quotients.
    pub gadget_t: Vec<u32>,
    pub gadget_q: Vec<u32>,
    /// The collapse exponents, left chain then right chain, and their inverses modulo 2d.
    pub exps: Vec<u32>,
    pub inv_exps: Vec<u32>,
    /// The row of the compile's input that each step's digits go to: bit-reversed `(exps[k] - 1) / 2`.
    pub phat_rows: Vec<u32>,
    /// The slot each aggregation row becomes.
    pub slot_of_row: Vec<u32>,
    /// The rows of the compile's input that no step writes, bit-reversed.
    pub missing_rows: Vec<u32>,
}

impl BuildPrep {
    /// The tables for a table of `rows` rows: the setup without the column count, zero seed and snapshot, of one
    /// column block, as the compile of each block uses it.
    pub fn for_rows(rows: usize) -> Result<Self, Error> {
        let setup = TableSetup::new(rows, RING)
            .map_err(|e| Error::invalid(format!("no tables for {rows} rows: {e}")))?
            .into_native();
        Self::new(&setup)
    }

    /// The tables for `setup`, a setup of one column block. Fails on a profile the kernels are not written for: d
    /// other than 2,048, q not a power of two of 33 to 63 bits, one mask, other than two gadget limbs, digits that do
    /// not cover q, a compile whose values exceed i32, or an aggregation with other than two stages past i64.
    pub fn new(setup: &NativePublicSetup) -> Result<Self, Error> {
        let p = setup.profile();
        let packing = p.packing();
        let (d, q) = (packing.d(), packing.q());
        let rows = p.rows();
        let unfit = |why: &str| Err(Error::invalid(format!("no device compile tables: {why}")));
        if d != D {
            return unfit("the kernels are written for d = 2048");
        }
        if p.cols() != d {
            return unfit("the setup is not one column block's");
        }
        if !(q.is_power_of_two() && q.trailing_zeros() > 32 && q.trailing_zeros() < 64) {
            return unfit("q is not a power of two of 33 to 63 bits");
        }
        if !p.is_two_mask() {
            return unfit("the profile does not have two-mask output");
        }
        let ps = setup.packing_setup();
        let np = ps.params();
        if np.ell() != 2 {
            return unfit("the profile does not have two gadget limbs");
        }
        let (bits, dropped) = (np.gadget_bits(), np.dropped_bits());
        if !((1..32).contains(&bits) && (1..32).contains(&dropped)) {
            return unfit("gadget or dropped bits outside 1 to 31");
        }
        if dropped + 2 * bits != q.trailing_zeros() {
            return unfit("the digits do not cover q");
        }
        // The compile runs in i32: every value of its transform is at most d * 2^(bits-1) in magnitude.
        if (d as u64) << (bits - 1) >= 1 << 31 {
            return unfit("the compile's values exceed i32");
        }

        let rns = Rns32::new(q);
        let flat =
            |x: &[Vec<Vec<u32>>]| x.iter().flatten().flatten().copied().collect::<Vec<u32>>();
        let mut tables = Vec::with_capacity(3 * 4 * d);
        for pr in &rns.primes {
            for t in [&pr.fwd, &pr.fwdq, &pr.inv, &pr.invq] {
                tables.extend_from_slice(t);
            }
        }
        // Hints: the query masks, as a block's compile prepares them. Chains: the gadget masks, as
        // `build_internal_screened` prepares them. `prepare` checks the three primes' capacity for each.
        let hp = rns.prepare(setup.query_masks(), (packing.p() - 1).min(q / 2))?;
        let wp = rns.prepare(ps.gadget_masks(), (1u64 << (bits - 1)).min(q / 2))?;

        let exponents = collapse_kg_exponents(d);
        if exponents.len() != d - 2 {
            return unfit("the collapse has other than d - 2 steps");
        }
        let mut rows_seen = vec![false; d];
        let mut phat_rows = Vec::with_capacity(exponents.len());
        for &g in &exponents {
            let r = ((g - 1) / 2) as usize;
            if rows_seen[r] {
                return unfit("two collapse exponents share a row");
            }
            rows_seen[r] = true;
            phat_rows.push(bitrev(r, d) as u32);
        }
        let inv_exps: Vec<u32> = exponents
            .iter()
            .map(|&g| invert_mod_2d(g, d) as u32)
            .collect();
        let exps: Vec<u32> = exponents.iter().map(|&g| g as u32).collect();
        let mut slot_of_row = vec![0u32; d];
        for (s, r) in slot_order(d).into_iter().enumerate() {
            slot_of_row[r] = s as u32;
        }
        let missing_rows: Vec<u32> = (0..d)
            .filter(|&r| !rows_seen[r])
            .map(|r| bitrev(r, d) as u32)
            .collect();
        // Aggregation stages exact in i64: the crate's own public bound len * (q - 1) <= i64::MAX. The kernels have
        // one widening stage and the last stage in 128 bits after them.
        let mut i64_stages = 0u32;
        while (2u128 << i64_stages) * (q as u128 - 1) <= i64::MAX as u128
            && (2usize << i64_stages) <= d
        {
            i64_stages += 1;
        }
        if i64_stages + 2 != d.trailing_zeros() {
            return unfit("the kernels expect all but two aggregation stages in i64");
        }
        if rns.crt.product >> 96 != 0 {
            return unfit("the primes' product exceeds 96 bits");
        }
        Ok(Self {
            d,
            rows,
            polys: rows / d,
            q,
            gadget_bits: bits,
            dropped_bits: dropped,
            steps: d / 2 - 1,
            i64_stages,
            crt: rns.crt,
            tables,
            hint_t: flat(&hp.t),
            hint_q: flat(&hp.tq),
            gadget_t: flat(&wp.t),
            gadget_q: flat(&wp.tq),
            exps,
            inv_exps,
            phat_rows,
            slot_of_row,
            missing_rows,
        })
    }

    /// The sections, named and in the order of the tables' file.
    pub fn sections(&self) -> [(&'static str, &[u32]); 10] {
        [
            ("tables", &self.tables),
            ("hintT", &self.hint_t),
            ("hintQ", &self.hint_q),
            ("gadgetT", &self.gadget_t),
            ("gadgetQ", &self.gadget_q),
            ("exps", &self.exps),
            ("invExps", &self.inv_exps),
            ("phatRows", &self.phat_rows),
            ("slotOfRow", &self.slot_of_row),
            ("missingRows", &self.missing_rows),
        ]
    }

    /// The section of that name.
    pub fn section(&self, name: &str) -> Option<&[u32]> {
        self.sections()
            .into_iter()
            .find(|(n, _)| *n == name)
            .map(|(_, words)| words)
    }

    /// The tables' header, JSON in the benchmark's form: the shape, the primes' CRT constants (a 64-bit value as two
    /// 32-bit words, low first; a 96-bit one as three), and each section's name and length in words.
    pub fn header_json(&self) -> String {
        let c = &self.crt;
        let half = c.product / 2;
        let w = |x: u128| format!("[{},{},{}]", x as u32, (x >> 32) as u32, (x >> 64) as u32);
        let sections: Vec<String> = self
            .sections()
            .iter()
            .map(|(n, v)| format!("{{\"name\":\"{n}\",\"words\":{}}}", v.len()))
            .collect();
        format!(
            concat!(
                "{{\"format\":\"{}\",\"d\":{},\"logd\":{},\"rows\":{},\"polys\":{},\"qBits\":{},",
                "\"gadgetBits\":{},\"droppedBits\":{},\"steps\":{},\"i64Stages\":{},\"missingRows\":{},",
                "\"primes\":[{},{},{}],\"inv01\":{},\"inv01q\":{},\"inv012\":{},\"inv012q\":{},\"p0ModP2\":{},",
                "\"p0ModP2q\":{},\"p01\":[{},{}],\"product\":{},\"half\":{},\"sections\":[{}]}}"
            ),
            FORMAT,
            self.d,
            self.d.trailing_zeros(),
            self.rows,
            self.polys,
            self.q.trailing_zeros(),
            self.gadget_bits,
            self.dropped_bits,
            self.steps,
            self.i64_stages,
            self.missing_rows.len(),
            c.p[0],
            c.p[1],
            c.p[2],
            c.inv01,
            c.inv01q,
            c.inv012,
            c.inv012q,
            c.p0_mod_p2,
            c.p0_mod_p2q,
            c.p01 as u32,
            (c.p01 >> 32) as u32,
            w(c.product),
            w(half),
            sections.join(","),
        )
    }

    /// The tables as one file, the benchmark's: [`MAGIC`], the header's length (u32, little-endian), the header
    /// ([`BuildPrep::header_json`]) padded with spaces to a multiple of 4 bytes, then the sections, little-endian u32.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut header = self.header_json();
        while !header.len().is_multiple_of(4) {
            header.push(' ');
        }
        let words: usize = self.sections().iter().map(|(_, v)| v.len()).sum();
        let mut out = Vec::with_capacity(MAGIC.len() + 4 + header.len() + 4 * words);
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&(header.len() as u32).to_le_bytes());
        out.extend_from_slice(header.as_bytes());
        for (_, v) in self.sections() {
            for x in v {
                out.extend_from_slice(&x.to_le_bytes());
            }
        }
        out
    }
}

/// The CPU's outputs of one block's compile, stage by stage: what a device's are checked against.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StageOutputs {
    /// The hint mask of each column, d words each.
    pub hint_masks: Vec<Vec<u64>>,
    /// The slots after aggregation and reorder, before the chains.
    pub slots_before: Vec<Vec<u64>>,
    /// The slots after the chains: slot 0 is the first mask, slot d/2 the second.
    pub slots_after: Vec<Vec<u64>>,
    /// The compile's input: the centred gadget digits of every chain step, `[limb][row][d]`, row = `phatRows[k]`.
    pub digits: Vec<i32>,
    /// The compiled matrix's canonical words, d rows of 2d, row-major. Empty when the chains were cut short.
    pub matrix: Vec<u64>,
}

/// The hint masks of one column block (`rows × d` cells of `setup`'s table, column-major), by the calls a block's
/// compile makes.
pub fn hint_masks(setup: &NativePublicSetup, cells: &[u16]) -> Result<Vec<Vec<u64>>, Error> {
    let p = setup.profile();
    let (d, q, rows) = (p.packing().d(), p.packing().q(), p.rows());
    if cells.len() != rows * d {
        return Err(Error::invalid(format!(
            "a column block of {rows} rows has {} cells; {} were given",
            rows * d,
            cells.len()
        )));
    }
    let lift = LiftContext::new(d, q).map_err(failed)?;
    let public = lift
        .prepare_public_dot(setup.query_masks(), (p.packing().p() - 1).min(q / 2))
        .map_err(failed)?;
    (0..d)
        .into_par_iter()
        .map(|col| {
            let coeffs: Vec<Vec<u64>> = cells[col * rows..(col + 1) * rows]
                .chunks_exact(d)
                .map(|poly| poly.iter().map(|&x| u64::from(x)).collect())
                .collect();
            lift.public_dot(&public, &coeffs)
        })
        .collect::<Result<Vec<_>, _>>()
        .map_err(failed)
}

/// A step-by-step replica of `NativePreprocessed::build_two_mask` on one column block, for checks. `chain_steps`: how
/// many steps of each chain to run (d/2 - 1 for all of them, and then the matrix), so a device's chains can be
/// checked after their first steps.
pub fn stage_outputs(
    setup: &NativePublicSetup,
    cells: &[u16],
    chain_steps: usize,
) -> Result<StageOutputs, Error> {
    let ps: &NativeSetup = setup.packing_setup();
    let p = ps.params();
    let (d, q) = (p.d(), p.q());
    let masks = hint_masks(setup, cells)?;
    let lift = LiftContext::new(d, q).map_err(failed)?;
    let mut agg = aggregate_masks_reference(&masks, q).map_err(failed)?;
    let mut slots: Vec<Vec<u64>> = slot_order(d)
        .into_iter()
        .map(|r| std::mem::take(&mut agg[r]))
        .collect();
    let slots_before = slots.clone();
    let exponents = collapse_kg_exponents(d);
    let public_w = lift
        .prepare_public_dot(
            ps.gadget_masks(),
            (1u64 << (p.gadget_bits() - 1)).min(q / 2),
        )
        .map_err(failed)?;
    let center = |x: u64| {
        if x > q / 2 {
            -((q - x) as i64) as i32
        } else {
            x as i32
        }
    };
    let mut digits_i32 = vec![0i32; 2 * d * d];
    let mut all_digits: Vec<Vec<Vec<u64>>> = vec![Vec::new(), Vec::new()];
    let (left, right) = slots.split_at_mut(d / 2);
    for (half, exps) in [
        (left, &exponents[..d / 2 - 1]),
        (right, &exponents[d / 2 - 1..]),
    ] {
        for (step, idx) in (1..half.len()).rev().enumerate() {
            if step >= chain_steps {
                break;
            }
            let ds = decompose(&half[idx], p).map_err(failed)?;
            let inverse = invert_mod_2d(exps[step], d);
            let unrotated: Vec<_> = ds.iter().map(|x| tau_coeffs(x, inverse, q)).collect();
            let dot = lift.public_dot(&public_w, &unrotated).map_err(failed)?;
            let update = tau_coeffs(&dot, exps[step], q);
            for (a, x) in half[idx - 1].iter_mut().zip(update) {
                *a = (*a + x) & (q - 1);
            }
            let row = bitrev(((exps[step] - 1) / 2) as usize, d);
            for (limb, x) in ds.iter().enumerate() {
                for (i, &v) in x.iter().enumerate() {
                    digits_i32[(limb * d + row) * d + i] = center(v);
                }
            }
            for (limb, x) in all_digits.iter_mut().zip(ds) {
                limb.push(x);
            }
        }
    }
    let matrix = if chain_steps >= d / 2 - 1 {
        let blocks = all_digits
            .par_iter()
            .map(|ts| compile_fast(ts, &exponents, q))
            .collect::<Result<Vec<_>, _>>()
            .map_err(failed)?;
        NativeMatrix::from_blocks(blocks)
            .map_err(failed)?
            .to_compiled()
            .data
    } else {
        Vec::new()
    };
    Ok(StageOutputs {
        hint_masks: masks,
        slots_before,
        slots_after: slots,
        digits: digits_i32,
        matrix,
    })
}
