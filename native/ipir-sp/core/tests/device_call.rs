//! The layout the native device backends give a call (`device::call`), checked on the host against the CPU's values,
//! with no device: requests built by the wallet's client, laid out as the kernels read them, give back each request's
//! key words as the canonical decoding reads them, and the first pass and the packing product computed from the
//! laid-out words, as the kernels add them modulo 2^54, equal upstream's `dot` and `matrix_product`; the requests a
//! plan adds are zeros. At 2,048, 4,096 and 14,336 rows (the benchmark's shapes), for calls of 1, 3 and 32 requests.

mod common;

use common::*;
use ipir_native_client::wire::decode;
use ipir_sp_client::profile::{HEADER_BYTES, KEY_BYTES, Q_BITS, RING};
use ipir_sp_core::device::call::{lay_keys, lay_query, Plan};
use ipir_sp_core::device::{words, KEY_WORDS};
use reinspiring::native_kernel::PreparedU16Query;

const MASK: u64 = (1 << Q_BITS) - 1;

fn check(rows: usize, salt: u32) {
    let cells = cells(rows, RING, salt);
    let (table, _) = table(rows, 1, &cells);
    let view = table.view();
    let block = &view.blocks()[0];
    let matrix = words(block).unwrap();
    let q = view.setup().profile().packing().q();
    for count in [1, 3, 32] {
        let (call, _) = call_of(rows, count, u64::from(salt) + count as u64);
        let requests = table.check_call(&call).unwrap();
        // Planned for the benchmark's width at these rows: the layout does not depend on the columns.
        let plan = Plan::new(rows, 17 * RING, count);
        let (gt, pgt) = (plan.gt as usize, plan.pgt as usize);
        // Filled with ones first: every word is written, the added requests' with zeros.
        let mut query = vec![u64::MAX; plan.query_words(rows)];
        lay_query(&plan, rows, &requests, &mut query);
        let mut keys = vec![u64::MAX; plan.key_words()];
        lay_keys(&plan, &requests, &mut keys);
        let query_of = |i: usize, r: usize| query[((i / gt) * rows + r) * gt + i % gt];
        let key_of = |i: usize, j: usize| keys[((i / pgt) * KEY_WORDS + j) * pgt + i % pgt];
        for added in count..plan.requests {
            assert!(
                (0..rows).all(|r| query_of(added, r) == 0),
                "{rows} rows, added request {added}'s query"
            );
            assert!(
                (0..KEY_WORDS).all(|j| key_of(added, j) == 0),
                "{rows} rows, added request {added}'s key"
            );
        }
        for (i, request) in requests.iter().enumerate() {
            let key = decode(
                &request.bytes()[HEADER_BYTES..HEADER_BYTES + KEY_BYTES],
                KEY_WORDS,
                Q_BITS,
            )
            .unwrap();
            assert!(
                (0..KEY_WORDS).all(|j| key_of(i, j) == key[j]),
                "{rows} rows, a call of {count}: request {i}'s key words"
            );
            assert!((0..rows).all(|r| query_of(i, r) == request.query()[r]));
            // The first pass of sampled columns, from the laid-out query words.
            let dot = PreparedU16Query::new(request.query(), q).unwrap();
            for col in (0..RING).step_by(31).chain([RING - 1]) {
                let column = &cells[col * rows..(col + 1) * rows];
                let sum = (0..rows).fold(0u64, |s, r| {
                    s.wrapping_add(u64::from(column[r]).wrapping_mul(query_of(i, r)))
                });
                assert_eq!(
                    sum & MASK,
                    dot.dot(column),
                    "{rows} rows, a call of {count}: request {i}, column {col}"
                );
            }
            // The packing product of sampled matrix rows, from the laid-out key words.
            let product = block.preprocessed().matrix_product(request.keys()).unwrap();
            for row in (0..RING).step_by(61).chain([RING - 1]) {
                let sum = (0..KEY_WORDS).fold(0u64, |s, j| {
                    let h = matrix.words[row * KEY_WORDS + j] as i64 as u64;
                    s.wrapping_add(h.wrapping_mul(key_of(i, j)))
                });
                assert_eq!(
                    sum & MASK,
                    product[row],
                    "{rows} rows, a call of {count}: request {i}, matrix row {row}"
                );
            }
        }
    }
}

#[test]
fn a_call_laid_out_for_the_kernels_gives_the_cpus_first_pass_and_packing_product() {
    for (rows, salt) in [(2048, 601), (4096, 602), (14_336, 603)] {
        check(rows, salt);
    }
}
