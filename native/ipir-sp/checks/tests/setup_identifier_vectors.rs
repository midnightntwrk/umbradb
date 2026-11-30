//! The setup identifier's test vectors (`test/private-sync/vectors/setup-identifier/identifiers.json`), read back.
//! The committed file is what the example `setup_identifier_vectors` writes; each hash input is the client document's
//! parts and hashes to upstream's identifier at every width; the packing setup's identifier and the coefficients follow
//! from it, drawn again with a ChaCha20 of this test's own.
use ipir_sp_checks::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

fn vectors_text() -> String {
    let path = crate_file(SETUP_IDENTIFIER_VECTORS);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn unhex(s: &str) -> Vec<u8> {
    assert!(s.len().is_multiple_of(2));
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

/// One ChaCha20 block (RFC 8439's block function, 20 rounds): the key, a 64-bit block counter in words 12 and 13, and
/// a zero nonce in words 14 and 15, as `rand_chacha` lays them out. Returns the 16 output words.
fn chacha20_block(key: &[u8; 32], counter: u64) -> [u32; 16] {
    fn quarter(x: &mut [u32; 16], a: usize, b: usize, c: usize, d: usize) {
        x[a] = x[a].wrapping_add(x[b]);
        x[d] = (x[d] ^ x[a]).rotate_left(16);
        x[c] = x[c].wrapping_add(x[d]);
        x[b] = (x[b] ^ x[c]).rotate_left(12);
        x[a] = x[a].wrapping_add(x[b]);
        x[d] = (x[d] ^ x[a]).rotate_left(8);
        x[c] = x[c].wrapping_add(x[d]);
        x[b] = (x[b] ^ x[c]).rotate_left(7);
    }
    let mut state = [0u32; 16];
    state[..4].copy_from_slice(&[0x6170_7865, 0x3320_646e, 0x7962_2d32, 0x6b20_6574]); // "expand 32-byte k"
    for (i, word) in key.chunks_exact(4).enumerate() {
        state[4 + i] = u32::from_le_bytes(word.try_into().unwrap());
    }
    state[12] = counter as u32;
    state[13] = (counter >> 32) as u32;
    let mut x = state;
    for _ in 0..10 {
        quarter(&mut x, 0, 4, 8, 12);
        quarter(&mut x, 1, 5, 9, 13);
        quarter(&mut x, 2, 6, 10, 14);
        quarter(&mut x, 3, 7, 11, 15);
        quarter(&mut x, 0, 5, 10, 15);
        quarter(&mut x, 1, 6, 11, 12);
        quarter(&mut x, 2, 7, 8, 13);
        quarter(&mut x, 3, 4, 9, 14);
    }
    for (out, input) in x.iter_mut().zip(state) {
        *out = out.wrapping_add(input);
    }
    x
}

/// Draw `n` (from 0) of a generator keyed by `key`: keystream bytes 8n to 8n + 8 as a little-endian `u64`, masked to
/// 54 bits.
fn draw(key: &[u8; 32], n: usize) -> u64 {
    let block = chacha20_block(key, (n / 8) as u64);
    let i = 2 * (n % 8);
    ((u64::from(block[i + 1]) << 32) | u64::from(block[i])) & ((1u64 << Q_BITS) - 1)
}

#[test]
fn chacha20_block_matches_the_rfc() {
    // RFC 8439, A.1, test vector #1: zero key, zero nonce, block counter 0.
    let want = unhex(concat!(
        "76b8e0ada0f13d90405d6ae55386bd28bdd219b8a08ded1aa836efcc8b770dc7",
        "da41597c5157488d7724e03fb8d84a376a43b8f41518a11cc387b669b2ee6586"
    ));
    let got: Vec<u8> = chacha20_block(&[0; 32], 0)
        .iter()
        .flat_map(|w| w.to_le_bytes())
        .collect();
    assert_eq!(got, want);
}

#[test]
fn the_committed_vectors_are_what_the_example_writes() {
    assert!(
        vectors_text() == setup_identifier_vectors(),
        "{} differs from what the example setup_identifier_vectors writes",
        SETUP_IDENTIFIER_VECTORS
    );
}

#[test]
fn the_documented_encoding_is_upstreams() {
    assert_eq!(packing_encoding(), profile(RING, RING).packing().encoding());
    assert_eq!(packing_encoding().len(), 90);
}

#[test]
fn each_vector_follows_from_the_documented_derivation() {
    let vectors: Value = serde_json::from_str(&vectors_text()).unwrap();
    assert_eq!(vectors["profile"], "ipir-sp-1");
    assert_eq!(vectors["seedAndSnapshot"], SEED_AND_SNAPSHOT);
    assert_eq!(vectors["domainTag"], "/umbradb-without-columns-v1/");
    let setups = vectors["setups"].as_array().unwrap();
    let listed: Vec<usize> = setups
        .iter()
        .map(|s| s["rows"].as_u64().unwrap() as usize)
        .collect();
    assert_eq!(listed, row_counts());

    let mut ids = HashSet::new();
    for entry in setups {
        let rows = entry["rows"].as_u64().unwrap() as usize;
        let input = unhex(entry["hashInput"].as_str().unwrap());
        assert_eq!(input.len(), 283);
        assert!(
            input[283 - 64..].iter().all(|&b| b == 0),
            "seed and snapshot at {rows} rows"
        );
        assert_eq!(input, setup_hash_input(rows), "hash input at {rows} rows");
        let id: [u8; 32] = Sha256::digest(&input).into();
        assert_eq!(entry["setupId"], hex(&id), "identifier at {rows} rows");
        // Upstream's code, with the patch, at the narrowest and the widest table of these rows.
        for cols in [RING, MAX_ROWS] {
            let upstream = setup(rows, cols);
            assert_eq!(
                upstream.id(),
                id,
                "upstream's identifier at {rows} × {cols}"
            );
            assert_eq!(hex(&upstream.packing_setup().id()), entry["packingSetupId"]);
        }

        let mut packing = Sha256::new();
        packing.update(packing_encoding());
        packing.update(b"/packing-masks/");
        packing.update(id);
        assert_eq!(
            entry["packingSetupId"],
            hex(&packing.finalize()),
            "packing setup at {rows} rows"
        );

        let polynomials = rows / RING;
        assert_eq!(entry["queryPolynomials"], polynomials);
        let first: Vec<String> = (0..4).map(|n| draw(&id, n).to_string()).collect();
        assert_eq!(
            entry["firstQueryCoefficients"],
            json!(first),
            "first coefficients at {rows} rows"
        );
        assert_eq!(
            entry["lastQueryCoefficient"],
            draw(&id, polynomials * RING - 1).to_string(),
            "last coefficient at {rows} rows"
        );
        assert!(ids.insert(id));
    }
}
