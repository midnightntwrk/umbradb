//! A request checked against a table before any backend answers it, as upstream's `NativeServer::respond` reads it.

use crate::Error;
use ipir_native_client::wire::{decode, packed_len, up};
use ipir_sp::native::NativePublicSetup;
use reinspiring::native::NativeKeys;
use sha2::{Digest, Sha256};
use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};

/// One request of a call, checked: its length is the table's, its magic the profile's and its setup identifier the
/// table's, and its key and query payloads decode canonically. What a backend needs to answer it.
pub struct CheckedRequest {
    digest: [u8; 32],
    keys: NativeKeys,
    query: Vec<u64>,
    bytes: Vec<u8>,
}

impl CheckedRequest {
    /// The SHA-256 of the request's bytes, which its answer carries.
    pub fn digest(&self) -> &[u8; 32] {
        &self.digest
    }

    /// The packing key the request carries.
    pub fn keys(&self) -> &NativeKeys {
        &self.keys
    }

    /// The query: one word a row, lifted to the ring (modulo q).
    pub fn query(&self) -> &[u64] {
        &self.query
    }

    /// The request's bytes as they arrived (a device backend unpacks the key and the query from them itself).
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }
}

/// The length of one request for `setup`: header, the key, one query coefficient a row (two-mask profiles only).
pub(crate) fn request_len(setup: &NativePublicSetup) -> usize {
    let p = setup.profile();
    let q_bits = p.packing().q().trailing_zeros() as usize;
    36 + packed_len(p.packing().ell() * p.packing().d(), q_bits)
        + packed_len(p.rows(), p.query_bits())
}

/// Checks one request as upstream's `NativeServer::respond` does before it answers, for a two-mask profile.
pub(crate) fn check(setup: &NativePublicSetup, bytes: &[u8]) -> Result<CheckedRequest, Error> {
    let p = setup.profile();
    let q = p.packing().q();
    let q_bits = q.trailing_zeros() as usize;
    let half = p.packing().ell() * p.packing().d();
    let keys_len = packed_len(half, q_bits);
    let want = request_len(setup);
    if bytes.len() != want {
        return Err(Error::refused(format!(
            "a request to a table of {} rows is {want} bytes, got {}",
            p.rows(),
            bytes.len()
        )));
    }
    if &bytes[..4] != p.request_magic() {
        return Err(Error::refused(format!(
            "this is not a request of this profile: its magic is {:?}, not {:?}",
            String::from_utf8_lossy(&bytes[..4]),
            String::from_utf8_lossy(p.request_magic())
        )));
    }
    if bytes[4..36] != setup.id() {
        return Err(Error::refused(
            "this request was made for another table setup (its setup identifier is not this table's)",
        ));
    }
    let words = decode(&bytes[36..36 + keys_len], half, q_bits)
        .map_err(|e| Error::refused(format!("this request's key is not canonical ({e})")))?;
    let keys = NativeKeys::from_kg_words(setup.packing_setup(), &words)
        .map_err(|e| Error::refused(format!("this request's key is malformed ({e})")))?;
    let query = decode(&bytes[36 + keys_len..], p.rows(), p.query_bits())
        .map_err(|e| Error::refused(format!("this request's query is not canonical ({e})")))?;
    Ok(CheckedRequest {
        digest: Sha256::digest(bytes).into(),
        keys,
        query: up(&query, q, p.query_bits()),
        bytes: bytes.to_vec(),
    })
}

/// The count of requests in a call of `len` bytes to a table of `setup`: whole requests, at least one and at most
/// [`crate::CALL_REQUESTS`]. Reads no byte of the call.
pub(crate) fn call_count(setup: &NativePublicSetup, len: usize) -> Result<usize, Error> {
    let each = request_len(setup);
    if len == 0 {
        return Err(Error::refused(
            "a call holds at least one request, got 0 bytes",
        ));
    }
    if !len.is_multiple_of(each) {
        return Err(Error::refused(format!(
            "a call to a table of {} rows is whole requests of {each} bytes, got {len} bytes",
            setup.profile().rows()
        )));
    }
    let count = len / each;
    if count > crate::CALL_REQUESTS {
        return Err(Error::refused(format!(
            "a call holds at most {} requests, got {count}",
            crate::CALL_REQUESTS
        )));
    }
    Ok(count)
}

/// Checks every request of a call (requests laid end to end): its length and count first ([`call_count`]), then each
/// request; the first that fails, by index, refuses the whole call. A call of one request is checked on the calling
/// thread; the requests of a longer one by the calling thread and rayon's pool at once ([`Checks`]). Either way the
/// checked requests come in the call's order, and a call is refused as checking its requests one after another
/// refuses it.
pub(crate) fn check_call(
    setup: &Arc<NativePublicSetup>,
    call: &[u8],
) -> Result<Vec<CheckedRequest>, Error> {
    let count = call_count(setup, call.len())?;
    if count == 1 {
        return Ok(vec![check(setup, call).map_err(|e| refused_call(0, &e))?]);
    }
    Checks::run(setup, call, count)
}

/// The refusal of a call whose request `index` is refused for `error`.
fn refused_call(index: usize, error: &Error) -> Error {
    Error::refused(format!(
        "request {index} of the call is refused, so the call is: {}",
        error.message()
    ))
}

/// What one request's check gave: the checked request, its refusal, or its check's panic.
type Outcome = std::thread::Result<Result<CheckedRequest, Error>>;

/// The check of a call of two or more requests, shared by the calling thread and the helpers it queues on rayon's pool
/// (the pool of the calling thread, or rayon's global pool from a thread of no pool). Each takes the next request not
/// taken and checks it. The calling thread goes on until none is left, then waits only for the requests a helper is
/// checking, one request's check each: it never waits for a helper to start. On a pool busy with other work (a block's
/// compile), the calling thread checks the requests no helper took, one after another, and a helper that starts later
/// finds none left. A request's check calls no pool, so a helper never waits for the pool either: the check cannot
/// deadlock, and it holds a thread of the pool for at most the requests it takes.
///
/// The helpers hold the check weakly: one that starts after the call was checked finds it gone, and the copy of the call
/// is freed when the call is checked, not when the last helper starts.
struct Checks {
    setup: Arc<NativePublicSetup>,
    /// The call's bytes, copied once for the helpers, which may outlive the caller's borrow.
    call: Vec<u8>,
    each: usize,
    count: usize,
    /// The next request to take.
    next: AtomicUsize,
    /// The lowest index whose check failed so far (`count` while none has): a request after it is not checked, since
    /// the call is refused for that request or an earlier one.
    failed: AtomicUsize,
    /// Each request's outcome, by index; `None` for a request after a failure, not checked.
    outcomes: Vec<Mutex<Option<Outcome>>>,
    /// The requests taken and finished (checked, or passed over after a failure).
    finished: Mutex<usize>,
    /// Signalled when every request is finished.
    all_finished: Condvar,
}

impl Checks {
    fn run(
        setup: &Arc<NativePublicSetup>,
        call: &[u8],
        count: usize,
    ) -> Result<Vec<CheckedRequest>, Error> {
        let checks = Arc::new(Checks {
            setup: setup.clone(),
            call: call.to_vec(),
            each: call.len() / count,
            count,
            next: AtomicUsize::new(0),
            failed: AtomicUsize::new(count),
            outcomes: (0..count).map(|_| Mutex::new(None)).collect(),
            finished: Mutex::new(0),
            all_finished: Condvar::new(),
        });
        // A helper for each other thread of the pool, at most one for each request but the caller's first.
        let others =
            rayon::current_num_threads() - usize::from(rayon::current_thread_index().is_some());
        for _ in 0..others.min(count - 1) {
            let checks = Arc::downgrade(&checks);
            rayon::spawn(move || {
                if let Some(checks) = checks.upgrade() {
                    checks.take();
                }
            });
        }
        checks.take();
        checks.wait();
        checks.collect()
    }

    /// Takes the next request and checks it, until none is left.
    fn take(&self) {
        loop {
            let index = self.next.fetch_add(1, Ordering::Relaxed);
            if index >= self.count {
                return;
            }
            if index < self.failed.load(Ordering::Relaxed) {
                let bytes = &self.call[index * self.each..(index + 1) * self.each];
                let outcome = catch_unwind(AssertUnwindSafe(|| check(&self.setup, bytes)));
                if !matches!(outcome, Ok(Ok(_))) {
                    self.failed.fetch_min(index, Ordering::Relaxed);
                }
                *lock(&self.outcomes[index]) = Some(outcome);
            }
            let mut finished = lock(&self.finished);
            *finished += 1;
            if *finished == self.count {
                self.all_finished.notify_all();
            }
        }
    }

    /// Waits until every request is finished. Every one was taken by then, so this waits only for those a helper is
    /// checking.
    fn wait(&self) {
        let mut finished = lock(&self.finished);
        while *finished < self.count {
            finished = self
                .all_finished
                .wait(finished)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }

    /// The checked requests in the call's order, or what checking them one after another gives: the refusal of the
    /// first request whose check failed, by index, or that check's panic.
    fn collect(&self) -> Result<Vec<CheckedRequest>, Error> {
        let mut checked = Vec::with_capacity(self.count);
        for (index, outcome) in self.outcomes.iter().enumerate() {
            match lock(outcome).take() {
                Some(Ok(Ok(request))) => checked.push(request),
                Some(Ok(Err(error))) => return Err(refused_call(index, &error)),
                Some(Err(panic)) => resume_unwind(panic),
                None => unreachable!("a request is passed over only after an earlier one failed"),
            }
        }
        Ok(checked)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
