//! The constructor of patch 0007, `NativePreprocessed::from_two_mask_parts`, at the production profile with the setup
//! without the column count, 2,048 rows: the parts a compile on a GPU reads back to the host (both public masks, and
//! the compiled matrix as centred signed 32-bit words) of a column block compiled by `build_two_mask` make a state equal
//! to the compile's: the same masks, the same matrix words, storage and retained bytes, the same stored bytes
//! (`prepared_native::write`, the payload of patch 0005's stored state), and the same packing of a request's keys.
//! Parts of another length, or a mask word not below q, are refused. Runs in both builds of 0002.
use ipir_sp_checks::pack_digest::{compile_block_parts, digest_cells};
use ipir_sp_checks::*;
use rand_chacha::{rand_core::SeedableRng, ChaCha20Rng};
use reinspiring::{
    native::{NativeKeys, NativePreprocessed, NativeSecret},
    prepared_native,
};

/// A state's parts as a compile on a GPU reads them back: the first mask, the second mask, and the compiled matrix's
/// words centred modulo q, row-major.
fn parts(pre: &NativePreprocessed) -> (Vec<u64>, Vec<u64>, Vec<i32>) {
    let m = pre.matrix().to_compiled();
    let q = i128::from(m.q);
    let words = m
        .data
        .iter()
        .map(|&x| {
            let x = i128::from(x);
            i32::try_from(if x > q / 2 { x - q } else { x }).expect("a word of 32 bits")
        })
        .collect();
    (
        pre.mask().to_vec(),
        pre.other_mask().expect("two masks").to_vec(),
        words,
    )
}

fn stored(pre: &NativePreprocessed) -> Vec<u8> {
    let mut out = Vec::new();
    prepared_native::write(&mut out, std::slice::from_ref(pre)).unwrap();
    out
}

#[test]
fn a_state_made_from_a_compiles_parts_equals_the_compiles_state() {
    let rows = 2048;
    let setup = setup(rows, RING);
    let ps = setup.packing_setup();
    let params = ps.params();
    for stream in [1u64, 2] {
        let compiled = compile_block_parts(rows, &digest_cells(rows, stream)).pre;
        let (mask, other, words) = parts(&compiled);
        let made = NativePreprocessed::from_two_mask_parts(ps, mask, other, words).unwrap();
        assert_eq!(made.mask(), compiled.mask(), "stream {stream}: first mask");
        assert_eq!(
            made.other_mask(),
            compiled.other_mask(),
            "stream {stream}: second mask"
        );
        assert!(
            made.matrix().to_compiled().data == compiled.matrix().to_compiled().data,
            "stream {stream}: the compiled matrix's words"
        );
        assert_eq!(
            made.matrix_storage(),
            compiled.matrix_storage(),
            "stream {stream}: storage"
        );
        assert_eq!(made.coefficient_bytes(), compiled.coefficient_bytes());
        assert_eq!(
            made.matrix_magnitude_bits(),
            compiled.matrix_magnitude_bits()
        );
        assert!(
            stored(&made) == stored(&compiled),
            "stream {stream}: the stored bytes"
        );
        // A request's keys packed by both, through the whole packing and through its two steps.
        let mut rng = ChaCha20Rng::from_seed([stream as u8; 32]);
        let secret = NativeSecret::sample(params, &mut rng);
        let keys = NativeKeys::generate_one_key(ps, &secret, &mut rng).unwrap();
        let input: Vec<u64> = (0..RING as u64)
            .map(|i| i.wrapping_mul(0x9e37_79b9_7f4a_7c15) & (params.q() - 1))
            .collect();
        assert_eq!(
            made.pack_two_mask(&input, &keys).unwrap().rows(),
            compiled.pack_two_mask(&input, &keys).unwrap().rows(),
            "stream {stream}: the packing"
        );
        let split = made
            .prepare_pack(&made.prepare_keys(&keys).unwrap())
            .unwrap()
            .finish_two_mask(&input)
            .unwrap();
        assert_eq!(
            split.rows(),
            compiled.pack_two_mask(&input, &keys).unwrap().rows()
        );
    }
}

#[test]
fn parts_of_another_length_or_out_of_range_are_refused() {
    let rows = 2048;
    let setup = setup(rows, RING);
    let ps = setup.packing_setup();
    let q = ps.params().q();
    let compiled = compile_block_parts(rows, &digest_cells(rows, 3)).pre;
    let (mask, other, words) = parts(&compiled);
    let refused = |mask: Vec<u64>, other: Vec<u64>, words: Vec<i32>| {
        NativePreprocessed::from_two_mask_parts(ps, mask, other, words).is_err()
    };
    assert!(refused(mask[1..].to_vec(), other.clone(), words.clone()));
    assert!(refused(
        mask.clone(),
        [other.clone(), vec![0]].concat(),
        words.clone()
    ));
    assert!(refused(mask.clone(), other.clone(), words[1..].to_vec()));
    let mut high = mask.clone();
    high[7] = q;
    assert!(refused(high, other.clone(), words.clone()));
    let mut high = other.clone();
    high[2047] = u64::MAX;
    assert!(refused(mask.clone(), high, words.clone()));
    assert!(!refused(mask, other, words));
}
