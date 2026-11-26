//! Checks of UmbraDB's local patches to the vendored IPIR+SP crates (`../patches/README.md`).
//!
//! What the tests share: the production profile (`ipir-sp-1`, the one the manifest names), its public setups without
//! the column count, the sizes of its requests, answers and masks, the recorded values the tests compare with
//! (`expected/`), upstream's noise report and correctness certificate for one table, the digest of every word one
//! column block's compile produces ([`pack_digest`]), the digests of whole answers ([`respond_digest`]), and the test
//! vectors of an answer at an earlier height ([`answer_at_a_height`]).

pub mod answer_at_a_height;
pub mod pack_digest;
pub mod respond_digest;

use ipir_sp::native::{NativeProfile, NativePublicSetup, NativeServer};
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use reinspiring::{
    native::{NativeParams, SecretDistribution},
    noise::{gaussian_cdf_sha256, gaussian_counts, WeightNorms},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Command;

/// The ring dimension `d`: a column block is this many columns, and both sides of a table are multiples of it.
pub const RING: usize = 2048;
/// The most rows of one table, where upstream's correctness certificate for the default query ends.
pub const MAX_ROWS: usize = 32_768;
/// The most cells of one table (upstream's server stores a cell in two bytes and refuses more).
pub const MAX_CELLS: usize = 1 << 30;
/// `q = 2^54`.
pub const Q_BITS: u32 = 54;
/// Cells of 16 bits.
pub const P_BITS: u32 = 16;
/// Gadget base `2^19`, two digits.
pub const GADGET_BITS: u32 = 19;
pub const GADGET_DIGITS: usize = 2;
/// The two packing masks of a column are published at 29 bits each.
pub const PUBLISHED_MASK_BITS: usize = 29;
/// A request carries one 49-bit query coefficient a row (nearest rounding, upstream's default).
pub const QUERY_BITS: usize = 49;
/// An answer carries 22 bits a column.
pub const RESPONSE_BITS: usize = 22;
/// Every table's seed and snapshot: 32 zero bytes. They check nothing; they make the setup a pure function of the
/// profile and the rows.
pub const ZERO: [u8; 32] = [0; 32];

/// The row counts the profile allows: the multiples of [`RING`] up to [`MAX_ROWS`], 16 values.
pub fn row_counts() -> Vec<usize> {
    (1..=MAX_ROWS / RING).map(|k| k * RING).collect()
}

/// The production profile at one shape.
pub fn profile(rows: usize, cols: usize) -> NativeProfile {
    let pack = NativeParams::new(
        RING,
        Q_BITS,
        P_BITS,
        GADGET_BITS,
        GADGET_DIGITS,
        SecretDistribution::Gaussian,
    )
    .expect("the production parameters");
    let profile = NativeProfile::new(pack, rows, cols)
        .expect("a shape the profile allows")
        .with_two_mask_output()
        .unwrap()
        .with_published_mask_bits(PUBLISHED_MASK_BITS)
        .unwrap();
    assert_eq!(profile.query_bits(), QUERY_BITS);
    assert_eq!(profile.response_bits(), RESPONSE_BITS);
    assert!(!profile.is_dithered_query());
    profile
}

/// A table's public setup: without the column count, zero seed and snapshot.
pub fn setup(rows: usize, cols: usize) -> NativePublicSetup {
    NativePublicSetup::new_without_columns(profile(rows, cols), ZERO, ZERO)
}

/// Bytes of one request to a table of `rows` rows: a 36-byte header (magic and setup identifier), the one-key gadget
/// (2 × d coefficients at 54 bits, 27,648 bytes) and one query coefficient a row at 49 bits. No column count in it.
pub fn request_len(rows: usize) -> usize {
    36 + (2 * RING * Q_BITS as usize).div_ceil(8) + (rows * QUERY_BITS).div_ceil(8)
}

/// Bytes of one answer from a table of `cols` columns: the 36-byte header, the SHA-256 of its request, and 22 bits a
/// column.
pub fn answer_len(cols: usize) -> usize {
    36 + 32 + (cols * RESPONSE_BITS).div_ceil(8)
}

/// Bytes of a table's published masks: the 36-byte header, then two masks of 29 bits a column (all first masks, then
/// all second masks).
pub fn published_len(cols: usize) -> usize {
    36 + (2 * cols * PUBLISHED_MASK_BITS).div_ceil(8)
}

/// A file of this crate, by its path from the crate's folder.
pub fn crate_file(path: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(path)
}

/// The values recorded on 2026-11-24 that the checks compare with (`expected/setup-without-columns.json`).
pub fn expected() -> Value {
    let path = crate_file("expected/setup-without-columns.json");
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&text).expect("the expected values are JSON")
}

/// The cells of a noise report's table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cells {
    /// Upstream's `native_noise` stream: `ChaCha20Rng::seed_from_u64(0x2417)`, one `u32` a cell, masked to 16 bits.
    Random,
    /// Every cell `p - 1` (0xFFFF), the largest the profile stores.
    AllMax,
}

fn norms(n: WeightNorms) -> Value {
    json!({"l1": n.l1.to_string(), "l2_squared": n.l2_squared.to_string(), "max": n.max.to_string()})
}

/// Upstream's noise report (`ipir-sp/examples/native_noise.rs`, format `native-noise-two-mask-rounded-v1`) for one
/// table of the production profile, `native_noise <rows> <cols> 54 29 --two-mask`, with the setup made by
/// `new_without_columns` and zero seeds instead of upstream's `new` and its fixed test seeds. The cells are the
/// report's own: it is evidence about the noise of this table, never a certificate for another database.
pub fn noise_report(rows: usize, cols: usize, cells: Cells) -> Value {
    let p = NativeParams::new(
        RING,
        Q_BITS,
        P_BITS,
        GADGET_BITS,
        GADGET_DIGITS,
        SecretDistribution::Gaussian,
    )
    .unwrap();
    let dropped_bits = p.dropped_bits();
    let profile = NativeProfile::new(p, rows, cols)
        .unwrap()
        .with_kh_bits(Q_BITS as usize)
        .unwrap()
        .with_two_mask_output()
        .unwrap()
        .with_published_mask_bits(PUBLISHED_MASK_BITS)
        .unwrap();
    assert_eq!(profile.query_bits(), QUERY_BITS);
    assert_eq!(profile.response_bits(), RESPONSE_BITS);
    let setup = NativePublicSetup::new_without_columns(profile, ZERO, ZERO);
    let mut rng = ChaCha20Rng::seed_from_u64(0x2417);
    let entry_mask = ((1u32 << P_BITS) - 1) as u16;
    let db: Vec<u16> = (0..rows * cols)
        .map(|_| match cells {
            Cells::Random => (rng.next_u32() as u16) & entry_mask,
            Cells::AllMax => entry_mask,
        })
        .collect();
    let mut hash = Sha256::new();
    for x in &db {
        hash.update(x.to_le_bytes());
    }
    let db_hash = format!("{:x}", hash.finalize());
    let (server, blocks) = NativeServer::build_analyzed(setup, db).unwrap();
    let blocks: Vec<_> = blocks
        .into_iter()
        .map(|b| {
            json!({
                "weights": norms(b.packing.weights.independent(b.query)),
                "query_l1": b.query.l1.to_string(),
                "query_l2_squared": b.query.l2_squared.to_string(),
                "kh_l1": b.packing.kh_l1.to_string(),
                "public_mask_screens": b.packing.public_mask_screens.iter()
                    .map(|(bits, w)| json!({"bits": bits, "weights": norms(w.independent(b.query))}))
                    .collect::<Vec<_>>(),
                "one_limb": b.packing.one_limb.into_iter()
                    .map(|v| json!({"bits": v.bits, "weights": norms(v.weights.independent(b.query))}))
                    .collect::<Vec<_>>()
            })
        })
        .collect();
    json!({
        "format": "native-noise-two-mask-rounded-v1",
        "d": RING, "q_bits": Q_BITS, "p_bits": P_BITS, "ell": GADGET_DIGITS, "gadget_bits": GADGET_BITS,
        "dropped_bits": dropped_bits,
        "published_mask_bits": PUBLISHED_MASK_BITS,
        "published_bytes": server.published().to_bytes().len(),
        "rows": rows, "cols": cols,
        "query_bits": QUERY_BITS, "query_rounding": "nearest", "response_bits": RESPONSE_BITS, "kh_bits": Q_BITS,
        "setup_id": hex(&server.setup().id()),
        "database_sha256": db_hash,
        "sampler_sha256": hex(&gaussian_cdf_sha256()),
        "sampler_counts": gaussian_counts().into_iter().map(|(x, n)| json!([x, n.to_string()])).collect::<Vec<_>>(),
        "blocks": blocks
    })
}

/// Upstream's correctness certificate for a noise report: `reinspiring/tools/security/certify_native.py --screens`,
/// unchanged, run with `python3 -I`. The report and the certificate are written to `dir` as `<name>.report.json` and
/// `<name>.cert.json`. Panics unless the script exits 0, which it does only when the actual profile's decoding failure
/// is certified below 2^-128.
pub fn certify(report: &Value, dir: &Path, name: &str) -> Value {
    std::fs::create_dir_all(dir).unwrap();
    let report_path = dir.join(format!("{name}.report.json"));
    std::fs::write(&report_path, serde_json::to_string(report).unwrap()).unwrap();
    let script = crate_file("../vendor/ipir-sp/reinspiring/tools/security/certify_native.py");
    let out = Command::new("python3")
        .arg("-I")
        .arg(&script)
        .arg(&report_path)
        .arg("--screens")
        .output()
        .expect("python3 runs upstream's certificate script");
    std::fs::write(dir.join(format!("{name}.cert.json")), &out.stdout).unwrap();
    assert!(
        out.status.success(),
        "certificate for {name}: exit {:?}\n{}",
        out.status.code(),
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).expect("the certificate is JSON")
}

/// Lower-case hexadecimal.
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The packing parameters' encoding (`NativeParams::encoding` in `reinspiring`) for the production profile: ASCII
/// `reinspiring-native-experimental-v1`, then d, q, p, the gadget bits, the digits, the dropped bits and the sampler
/// (0, Gaussian) as little-endian `u64`. Written from the client document, not taken from upstream's code.
pub fn packing_encoding() -> Vec<u8> {
    let mut v = b"reinspiring-native-experimental-v1".to_vec();
    let dropped = Q_BITS - GADGET_BITS * GADGET_DIGITS as u32;
    for x in [
        RING as u64,
        1u64 << Q_BITS,
        1u64 << P_BITS,
        u64::from(GADGET_BITS),
        GADGET_DIGITS as u64,
        u64::from(dropped),
        0,
    ] {
        v.extend_from_slice(&x.to_le_bytes());
    }
    v
}

/// The 283 bytes the setup identifier without the column count hashes for a table of `rows` rows, part by part as
/// `docs/private-sync/ipir-sp/setup-identifier.md` lists them. Written from that document, not taken from upstream's
/// code, so a test can compare the two.
pub fn setup_hash_input(rows: usize) -> Vec<u8> {
    let mut v = Vec::new();
    v.extend_from_slice(b"ipir-sp/native/v1/setup");
    v.extend_from_slice(b"/umbradb-without-columns-v1/");
    v.extend_from_slice(&packing_encoding());
    v.extend_from_slice(b"/two-mask-one-key-v1/");
    v.extend_from_slice(b"/rounded-public-masks-v1/");
    v.extend_from_slice(&(PUBLISHED_MASK_BITS as u64).to_le_bytes());
    for n in [rows, QUERY_BITS, RESPONSE_BITS] {
        v.extend_from_slice(&(n as u64).to_le_bytes());
    }
    v.extend_from_slice(&ZERO);
    v.extend_from_slice(&ZERO);
    v
}

/// The test vectors of the setup identifier, `test/private-sync/vectors/setup-identifier/identifiers.json`: one entry
/// per row count, the identifiers and coefficients from upstream's code (with the patch), the hash input from
/// [`setup_hash_input`]. The example `setup_identifier_vectors` writes it; a test reads it back.
pub fn setup_identifier_vectors() -> String {
    let description = "The public setup of an IPIR+SP table of the profile ipir-sp-1, without the column count, \
        seed and snapshot 32 zero bytes (docs/private-sync/ipir-sp/setup-identifier.md). For each row count: \
        hashInput, the bytes the identifier hashes; setupId, their SHA-256; packingSetupId, the SHA-256 of the \
        packing parameters' encoding, /packing-masks/ and setupId; queryPolynomials, rows / 2048; the first four \
        coefficients of the first query polynomial and the last coefficient of the last one, drawn from ChaCha20 \
        keyed by setupId, as decimal strings.";
    let entries: Vec<String> = row_counts()
        .into_iter()
        .map(|rows| {
            let setup = setup(rows, RING);
            let polys = setup.query_masks();
            let first: Vec<String> = polys[0][..4].iter().map(|c| format!("\"{c}\"")).collect();
            format!(
                "    {{\n      \"rows\": {rows},\n      \"hashInput\": \"{}\",\n      \"setupId\": \"{}\",\n      \
                 \"packingSetupId\": \"{}\",\n      \"queryPolynomials\": {},\n      \
                 \"firstQueryCoefficients\": [{}],\n      \"lastQueryCoefficient\": \"{}\"\n    }}",
                hex(&setup_hash_input(rows)),
                hex(&setup.id()),
                hex(&setup.packing_setup().id()),
                polys.len(),
                first.join(", "),
                polys[polys.len() - 1][RING - 1]
            )
        })
        .collect();
    format!(
        "{{\n  \"description\": \"{description}\",\n  \"profile\": \"ipir-sp-1\",\n  \
         \"seedAndSnapshot\": \"{SEED_AND_SNAPSHOT}\",\n  \"domainTag\": \"/umbradb-without-columns-v1/\",\n  \
         \"setups\": [\n{}\n  ]\n}}\n",
        entries.join(",\n")
    )
}

/// What the vectors say of the seed and the snapshot. They are not written out in hex: the repository's secret scan
/// refuses 64 hex digits under a seed-named key, and the bytes are in each `hashInput` already.
pub const SEED_AND_SNAPSHOT: &str = "32 zero bytes each, the last 64 bytes of hashInput";

/// Where the setup identifier's test vectors are, from this crate's folder.
pub const SETUP_IDENTIFIER_VECTORS: &str =
    "../../../test/private-sync/vectors/setup-identifier/identifiers.json";
