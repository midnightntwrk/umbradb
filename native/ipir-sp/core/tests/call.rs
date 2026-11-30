//! A call of several requests is answered as upstream answers each one, in order; a request the scheme refuses
//! refuses the whole call, before anything is answered.

mod common;

use common::*;
use ipir_sp::native::{NativePublicSetup, NativeRequest};
use ipir_sp_client::{native_profile, profile::RING};
use ipir_sp_core::ErrorKind;
use rand_chacha::{rand_core::SeedableRng, ChaCha20Rng};

#[test]
fn a_call_of_32_gives_upstreams_answers_one_by_one_in_order() {
    let (rows, cols) = (2048, 2 * RING);
    let cells = cells(rows, cols, 31);
    let (table, _) = table(rows, 2, &cells);
    let server = upstream(rows, &cells);
    let picked: Vec<usize> = (0..32).map(|i| (i * 677 + 3) % rows).collect();
    let call: Vec<u8> = picked
        .iter()
        .enumerate()
        .flat_map(|(i, &row)| request(rows, row, i as u64))
        .collect();
    let answers = table.respond(&call).unwrap();
    assert_eq!(answers.count, 32);
    assert_eq!(answers.bytes, upstream_answers(&server, &call));
    // Each answer is the one-request call's answer too.
    let each = ipir_sp_client::profile::response_bytes(cols);
    for (i, &row) in picked.iter().enumerate().step_by(7) {
        let one = table.respond(&request(rows, row, i as u64)).unwrap();
        assert_eq!(one.bytes, answers.bytes[i * each..(i + 1) * each]);
    }
}

fn refused(table: &ipir_sp_core::Table, call: &[u8]) -> String {
    let error = table.respond(call).err().expect("the call is refused");
    assert_eq!(error.kind(), ErrorKind::Refused, "{error}");
    assert!(table.check_call(call).is_err());
    error.message().to_string()
}

#[test]
fn a_request_the_scheme_refuses_refuses_the_call() {
    let rows = 2048;
    let cells = cells(rows, RING, 41);
    let (table, _) = table(rows, 1, &cells);
    let good = request(rows, 5, 0);
    let each = good.len();

    assert!(refused(&table, &[]).contains("at least one request"));
    assert!(refused(&table, &good[..each - 1]).contains("whole requests"));
    let mut two_and_a_bit = [good.clone(), good.clone()].concat();
    two_and_a_bit.push(0);
    assert!(refused(&table, &two_and_a_bit).contains("whole requests"));

    // A request of another table's rows has another length.
    let wide = request(4096, 5, 0);
    assert!(refused(&table, &wide).contains("whole requests of 40228 bytes, got 52772"));

    // The magic of another profile, inside a call of three: the whole call is refused.
    let mut magic = good.clone();
    magic[..4].copy_from_slice(b"RNQ1");
    let call = [good.clone(), magic, good.clone()].concat();
    let message = refused(&table, &call);
    assert!(message.contains("request 1 of the call"), "{message}");
    assert!(message.contains("magic"), "{message}");

    // A request for a setup that hashes the column count (upstream's `new`): same rows and length, another identifier.
    let other = NativePublicSetup::new(native_profile(rows, RING).unwrap(), [1; 32], [2; 32]);
    let foreign = NativeRequest::generate_with_rng(&other, 5, &mut ChaCha20Rng::from_seed([3; 32]))
        .unwrap()
        .bytes()
        .to_vec();
    assert_eq!(foreign.len(), each);
    let message = refused(&table, &[good.clone(), foreign].concat());
    assert!(message.contains("another table setup"), "{message}");

    // The same calls with the bad request taken out are answered.
    assert_eq!(
        table.respond(&[good.clone(), good].concat()).unwrap().count,
        2
    );
}

#[test]
fn a_call_holds_at_most_32_requests_and_its_length_and_count_are_checked_before_any_request() {
    let rows = 2048;
    let (table, _) = table(rows, 1, &cells(rows, RING, 42));
    let good = request(rows, 6, 0);
    let each = good.len();
    assert_eq!(ipir_sp_core::CALL_REQUESTS, 32);
    for count in [1, 2, 31, 32] {
        assert_eq!(table.call_requests(count * each).unwrap(), count);
    }
    for (len, says) in [
        (0, "at least one request"),
        (each + 1, "whole requests"),
        (33 * each, "at most 32 requests, got 33"),
        (1_000 * each, "at most 32 requests, got 1000"),
    ] {
        let error = table.call_requests(len).err().unwrap();
        assert_eq!(error.kind(), ErrorKind::Refused);
        assert!(error.message().contains(says), "{error}");
    }
    // 33 requests, each one the table would answer: the count refuses the call before any request is read.
    let call = good.repeat(33);
    assert!(refused(&table, &call).contains("at most 32 requests, got 33"));
    // 33 requests of zeros: refused for their count, not their magic.
    assert!(refused(&table, &vec![0; 33 * each]).contains("at most 32 requests"));
    assert_eq!(table.respond(&good.repeat(32)).unwrap().count, 32);
}
