//! A call of several requests is answered as upstream answers each one, in order; a request the scheme refuses
//! refuses the whole call, before anything is answered. A call's requests are checked at once, and the call is checked
//! as its requests are one after another: the same checked requests in the same order, the same refusal.

mod common;

use common::*;
use ipir_sp::native::{NativePublicSetup, NativeRequest};
use ipir_sp_client::{native_profile, profile::RING};
use ipir_sp_core::{CheckedRequest, ErrorKind, Table};
use rand_chacha::{rand_core::SeedableRng, ChaCha20Rng};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::Duration;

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

#[test]
fn a_call_with_two_refused_requests_is_refused_for_the_first_by_index() {
    let rows = 2048;
    let (table, _) = table(rows, 1, &cells(rows, RING, 43));
    let (good, _) = call_of(rows, 32, 60);
    let each = good.len() / 32;
    let magic: fn(&mut [u8]) = |request| request[..4].copy_from_slice(b"RNQ1");
    let setup: fn(&mut [u8]) = |request| request[4] ^= 1;
    let says_magic = "this is not a request of this profile: its magic is \"RNQ1\", not \"RNQ3\"";
    let says_setup =
        "this request was made for another table setup (its setup identifier is not this table's)";
    for (third, seventh, says) in [(setup, magic, says_setup), (magic, setup, says_magic)] {
        let mut call = good.clone();
        third(&mut call[3 * each..4 * each]);
        seventh(&mut call[7 * each..8 * each]);
        let want = format!("request 3 of the call is refused, so the call is: {says}");
        // Whichever of the two checks ends first, the call is refused for request 3.
        for _ in 0..20 {
            assert_eq!(refused(&table, &call), want);
            assert_eq!(table.check_call(&call).err().unwrap().message(), want);
        }
    }
    // Request 31 alone refused: the call is refused for it.
    let mut call = good.clone();
    magic(&mut call[31 * each..]);
    assert_eq!(
        refused(&table, &call),
        format!("request 31 of the call is refused, so the call is: {says_magic}")
    );
}

#[test]
fn a_call_of_32_is_checked_as_each_of_its_requests_alone_in_order() {
    let rows = 2048;
    let (table, _) = table(rows, 1, &cells(rows, RING, 44));
    let (call, _) = call_of(rows, 32, 70);
    let each = call.len() / 32;
    let checked = table.check_call(&call).unwrap();
    assert_eq!(checked.len(), 32);
    for (i, (request, bytes)) in checked.iter().zip(call.chunks_exact(each)).enumerate() {
        // A call of one request is checked on the calling thread alone.
        let alone = table.check_call(bytes).unwrap().remove(0);
        assert_eq!(request.bytes(), bytes, "request {i}");
        assert_eq!(hex(request.digest()), sha256_hex(bytes), "request {i}");
        assert_eq!(request.digest(), alone.digest(), "request {i}");
        assert_eq!(request.query(), alone.query(), "request {i}");
        assert_eq!(request.keys().words(), alone.keys().words(), "request {i}");
    }
}

/// Threads of a pool held until it is dropped.
struct Held(Arc<(Mutex<bool>, Condvar)>);

impl Drop for Held {
    fn drop(&mut self) {
        *self.0 .0.lock().unwrap() = true;
        self.0 .1.notify_all();
    }
}

/// Holds `threads` threads of the pool `spawn` queues on, each in a job that waits until the returned value is dropped;
/// returns once every one of them runs.
fn hold(threads: usize, spawn: impl Fn(Box<dyn FnOnce() + Send>)) -> Held {
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let (started, all_started) = mpsc::channel();
    for _ in 0..threads {
        let (gate, started) = (gate.clone(), started.clone());
        spawn(Box::new(move || {
            started.send(()).unwrap();
            let (open, opened) = &*gate;
            let mut open = open.lock().unwrap();
            while !*open {
                open = opened.wait(open).unwrap();
            }
        }));
    }
    for _ in 0..threads {
        all_started.recv().unwrap();
    }
    Held(gate)
}

/// `work`'s result, run on a thread of its own; a failure when it takes longer than a minute.
fn within_a_minute<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    let (sent, result) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = sent.send(work());
    });
    result
        .recv_timeout(Duration::from_secs(60))
        .expect("the check of a call waited for the pool's threads")
}

fn digests(checked: Result<Vec<CheckedRequest>, ipir_sp_core::Error>) -> Vec<[u8; 32]> {
    checked.unwrap().iter().map(|r| *r.digest()).collect()
}

#[test]
fn a_calls_check_does_not_wait_for_the_pools_threads() {
    let rows = 2048;
    let (table, _) = table(rows, 1, &cells(rows, RING, 45));
    let table: Arc<Table> = Arc::new(table);
    let (call, _) = call_of(rows, 32, 80);
    let want = digests(table.check_call(&call));

    // Every thread of rayon's global pool held: a thread of no pool (as the add-on's threads for device calls are)
    // checks the call by itself.
    {
        let _held = hold(rayon::current_num_threads(), rayon::spawn);
        let (table, call) = (table.clone(), call.clone());
        assert_eq!(
            within_a_minute(move || digests(table.check_call(&call))),
            want
        );
    }

    // A thread of a pool whose other thread is held (as an answer on the CPU runs on the main pool) checks it by itself.
    let pool = Arc::new(
        rayon::ThreadPoolBuilder::new()
            .num_threads(2)
            .build()
            .unwrap(),
    );
    let _held = hold(1, |job| pool.spawn(job));
    let (table, call, on) = (table.clone(), call.clone(), pool.clone());
    assert_eq!(
        within_a_minute(move || on.install(|| digests(table.check_call(&call)))),
        want
    );
}
