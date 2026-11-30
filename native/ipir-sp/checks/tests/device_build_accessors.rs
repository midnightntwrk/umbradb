//! The two read-only accessors of patch 0006, `NativeSetup::gadget_masks` and `native::aggregate_masks_reference`, at
//! the production profile with the setup without the column count and zero seeds: a column block's two-mask compile
//! done step by step through them, as a compile on a GPU does it (the hints aggregated, reordered into slots, the two
//! collapse chains dotted with the gadget masks, each gadget limb's digits compiled), gives the words of
//! `NativePreprocessed::build_two_mask` on the same hints: both public masks and the compiled matrix. Runs in both
//! builds (with and without `--no-default-features`), so through each `aggregate_masks` patch 0002 leaves in the tree.
use ipir_sp_checks::pack_digest::{compile_block_parts, digest_cells};
use ipir_sp_checks::*;
use rayon::prelude::*;
use reinspiring::{
    compile::{collapse_kg_exponents, compile_fast, tau_coeffs},
    lift_ntt::LiftContext,
    native::{aggregate_masks_reference, decompose},
    native_matrix::NativeMatrix,
};

/// g^-1 modulo 2d: g^(d - 1), since the odd residues modulo 2d form a group of order d.
fn invert(g: u64, d: usize) -> u64 {
    let m = 2 * d as u64;
    let (mut r, mut b, mut e) = (1u64, g % m, d as u64 - 1);
    while e > 0 {
        if e & 1 == 1 {
            r = r * b % m;
        }
        b = b * b % m;
        e >>= 1;
    }
    r
}

/// The first mask, the second mask and the compiled matrix's canonical words of a two-mask compile of `hints`, step by
/// step through the accessors.
fn compile_through_the_accessors(
    rows: usize,
    hints: &[Vec<u64>],
) -> (Vec<u64>, Vec<u64>, Vec<u64>) {
    let setup = setup(rows, RING);
    let ps = setup.packing_setup();
    let p = ps.params();
    let (d, q) = (p.d(), p.q());
    let lift = LiftContext::new(d, q).unwrap();
    // Aggregation, then the slot order: odd exponents as left powers of 5, then their negatives.
    let mut agg = aggregate_masks_reference(hints, q).unwrap();
    let mut order = Vec::with_capacity(d);
    let mut g = 1usize;
    for _ in 0..d / 2 {
        order.push((g - 1) / 2);
        g = g * 5 % (2 * d);
    }
    g = 1;
    for _ in 0..d / 2 {
        order.push(((2 * d - g) % (2 * d) - 1) / 2);
        g = g * 5 % (2 * d);
    }
    let mut slots: Vec<Vec<u64>> = order
        .into_iter()
        .map(|r| std::mem::take(&mut agg[r]))
        .collect();
    // The two collapse chains, dotted with the gadget masks.
    let w = ps.gadget_masks();
    assert_eq!(w.len(), GADGET_DIGITS);
    assert!(w
        .iter()
        .all(|row| row.len() == d && row.iter().all(|&x| x < q)));
    let public_w = lift
        .prepare_public_dot(w, (1u64 << (p.gadget_bits() - 1)).min(q / 2))
        .unwrap();
    let exponents = collapse_kg_exponents(d);
    let mut limbs: Vec<Vec<Vec<u64>>> = vec![Vec::new(); GADGET_DIGITS];
    let (left, right) = slots.split_at_mut(d / 2);
    for (half, exps) in [
        (left, &exponents[..d / 2 - 1]),
        (right, &exponents[d / 2 - 1..]),
    ] {
        for (step, idx) in (1..half.len()).rev().enumerate() {
            let ds = decompose(&half[idx], p).unwrap();
            let unrotated: Vec<_> = ds
                .iter()
                .map(|x| tau_coeffs(x, invert(exps[step], d), q))
                .collect();
            let update = tau_coeffs(
                &lift.public_dot(&public_w, &unrotated).unwrap(),
                exps[step],
                q,
            );
            for (a, x) in half[idx - 1].iter_mut().zip(update) {
                *a = (*a + x) & (q - 1);
            }
            for (limb, x) in limbs.iter_mut().zip(ds) {
                limb.push(x);
            }
        }
    }
    let blocks: Vec<_> = limbs
        .par_iter()
        .map(|ts| compile_fast(ts, &exponents, q).unwrap())
        .collect();
    let matrix = NativeMatrix::from_blocks(blocks)
        .unwrap()
        .to_compiled()
        .data;
    (slots[0].clone(), slots[d / 2].clone(), matrix)
}

#[test]
fn a_compile_through_the_accessors_gives_the_words_of_build_two_mask() {
    let rows = 2048;
    for stream in [1, 2] {
        let compiled = compile_block_parts(rows, &digest_cells(rows, stream));
        let (mask, other, matrix) = compile_through_the_accessors(rows, &compiled.hints);
        assert_eq!(
            mask,
            compiled.pre.mask(),
            "cell stream {stream}: the first mask"
        );
        assert_eq!(
            other,
            compiled.pre.other_mask().unwrap(),
            "cell stream {stream}: the second mask"
        );
        assert!(
            matrix == compiled.pre.matrix().to_compiled().data,
            "cell stream {stream}: the compiled matrix"
        );
    }
}

#[test]
fn the_aggregation_reference_is_the_compiles_own() {
    // Changing one hint word changes the aggregation (it is not a copy of its input), and the same hints give the
    // same words twice.
    let rows = 2048;
    let compiled = compile_block_parts(rows, &digest_cells(rows, 3));
    let q = 1u64 << Q_BITS;
    let once = aggregate_masks_reference(&compiled.hints, q).unwrap();
    assert_eq!(once, aggregate_masks_reference(&compiled.hints, q).unwrap());
    assert_eq!((once.len(), once[0].len()), (RING, RING));
    let mut changed = compiled.hints.clone();
    changed[7][11] = (changed[7][11] + 1) & (q - 1);
    assert_ne!(once, aggregate_masks_reference(&changed, q).unwrap());
    // A table of another width has the same gadget masks (patch 0001: the packing setup does not hash the width).
    assert_eq!(
        setup(rows, RING).packing_setup().gadget_masks(),
        setup(rows, 4 * RING).packing_setup().gadget_masks()
    );
}
