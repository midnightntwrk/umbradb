//! A request checked against a table before any backend answers it, as upstream's `NativeServer::respond` reads it.

use crate::Error;
use ipir_native_client::wire::{decode, packed_len, up};
use ipir_sp::native::NativePublicSetup;
use reinspiring::native::NativeKeys;
use sha2::{Digest, Sha256};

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
/// request; the first that fails refuses the whole call.
pub(crate) fn check_call(
    setup: &NativePublicSetup,
    call: &[u8],
) -> Result<Vec<CheckedRequest>, Error> {
    call_count(setup, call.len())?;
    let each = request_len(setup);
    call.chunks_exact(each)
        .enumerate()
        .map(|(i, bytes)| {
            check(setup, bytes).map_err(|e| {
                Error::refused(format!(
                    "request {i} of the call is refused, so the call is: {}",
                    e.message()
                ))
            })
        })
        .collect()
}
