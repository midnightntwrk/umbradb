//! The output words of one column block's compile, by digest (`src/pack_digest.rs`): equal, in the build this runs in,
//! to the digests the build without the faster block compile wrote (`expected/pack-digests.json`), at 2,048, 8,192,
//! 16,384 and 32,768 rows and cell streams 1, 2 and 3; and for the cases beside them (cells of all zeros and all
//! `0xFFFF`, a one-mask profile), with a request and a whole build's answer. Run with and without
//! `--no-default-features`, the same file holds for both builds, so both give the same words. A changed word changes
//! the digest.
use ipir_sp_checks::crate_file;
use ipir_sp_checks::pack_digest::*;
use serde_json::Value;

fn build() -> &'static str {
    if cfg!(feature = "fast-block-compile") {
        "fast-block-compile on"
    } else {
        "fast-block-compile off (upstream's compile)"
    }
}

fn committed_text() -> String {
    let path = crate_file(PACK_DIGESTS);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn committed() -> Vec<Value> {
    let file: Value = serde_json::from_str(&committed_text()).expect("the digests are JSON");
    file["digests"]
        .as_array()
        .expect("a list of digests")
        .clone()
}

fn unhex32(s: &str) -> [u8; 32] {
    assert_eq!(s.len(), 64, "a SHA-256 in hex");
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
    }
    out
}

fn committed_cases() -> Vec<(DigestCase, CaseDigest)> {
    let file: Value = serde_json::from_str(&committed_text()).expect("the digests are JSON");
    file["cases"]
        .as_array()
        .expect("a list of cases")
        .iter()
        .map(|entry| {
            let cells = entry["cells"].as_str().unwrap();
            let case = DIGEST_CASES
                .iter()
                .find(|c| {
                    c.rows as u64 == entry["rows"].as_u64().unwrap()
                        && u64::from(c.masks) == entry["masks"].as_u64().unwrap()
                        && c.cells.name() == cells
                })
                .unwrap_or_else(|| panic!("no such case: {entry}"));
            (
                *case,
                CaseDigest {
                    digest: unhex32(entry["digest"].as_str().unwrap()),
                    hints: unhex32(entry["hints"].as_str().unwrap()),
                    packing: unhex32(entry["packing"].as_str().unwrap()),
                    request: unhex32(entry["request"].as_str().unwrap()),
                    answer: unhex32(entry["answer"].as_str().unwrap()),
                    matrix_bits: entry["matrixBits"].as_u64().unwrap() as u32,
                },
            )
        })
        .collect()
}

fn parse(entry: &Value) -> (usize, u64, PackDigest) {
    (
        entry["rows"].as_u64().unwrap() as usize,
        entry["cellStream"].as_u64().unwrap(),
        PackDigest {
            digest: unhex32(entry["digest"].as_str().unwrap()),
            hints: unhex32(entry["hints"].as_str().unwrap()),
            packing: unhex32(entry["packing"].as_str().unwrap()),
            matrix_bits: entry["matrixBits"].as_u64().unwrap() as u32,
        },
    )
}

/// Every stream of one row count: the digest equals the committed one, and the storage the host chose for the
/// compiled matrix is the one its width gives.
fn digests_equal_committed(rows: usize) {
    let committed: Vec<_> = committed().iter().map(parse).collect();
    for stream in DIGEST_SEEDS {
        let block = compile_block_parts(rows, &digest_cells(rows, stream));
        let got = block.digest();
        let want = committed
            .iter()
            .find(|(r, s, _)| *r == rows && *s == stream)
            .unwrap_or_else(|| panic!("no committed digest for {rows} rows, stream {stream}"));
        assert_eq!(
            got,
            want.2,
            "{rows} rows, stream {stream}, {}: got digest {}",
            build(),
            digest_hex(&got.digest)
        );
        let storage = block.pre.matrix_storage().label();
        assert!(
            storage_follows_width(storage, got.matrix_bits),
            "{rows} rows, stream {stream}: storage {storage} for {}-bit words",
            got.matrix_bits
        );
        eprintln!(
            "{rows} rows, stream {stream}, {}: {} (matrix {} bits, stored {storage})",
            build(),
            digest_hex(&got.digest),
            got.matrix_bits
        );
    }
}

#[test]
fn digests_at_2048_rows() {
    digests_equal_committed(2048);
}

#[test]
fn digests_at_8192_rows() {
    digests_equal_committed(8192);
}

#[test]
fn digests_at_16384_rows() {
    digests_equal_committed(16_384);
}

/// The size where the hints take the three-prime path.
#[test]
fn digests_at_32768_rows() {
    digests_equal_committed(32_768);
}

/// Cells of all zeros and all `0xFFFF`, and a one-mask profile (its final mask, its leftover, the server's answer and
/// the wallet's decoding through the two-prime reconstruction): the hints, the packing state, the published masks, a
/// request and the whole build's answer equal the committed digests, and the answer decodes to the row's cells.
#[test]
fn the_cases_beside_them_equal_committed() {
    let committed = committed_cases();
    assert_eq!(committed.len(), DIGEST_CASES.len());
    for (case, want) in committed {
        let (got, block) = case_digest(&case);
        assert_eq!(
            got,
            want,
            "{case:?}, {}: got digest {}",
            build(),
            digest_hex(&got.digest)
        );
        let storage = block.pre.matrix_storage().label();
        assert!(
            storage_follows_width(storage, got.matrix_bits),
            "{case:?}: storage {storage} for {}-bit words",
            got.matrix_bits
        );
        eprintln!(
            "{case:?}, {}: {} (matrix {} bits, stored {storage})",
            build(),
            digest_hex(&got.digest),
            got.matrix_bits
        );
    }
}

/// The committed file lists every row count and stream once, in order, then every case once, in order, and is byte
/// for byte what the example writes for those values.
#[test]
fn committed_file_is_the_examples_output() {
    let parsed: Vec<_> = committed().iter().map(parse).collect();
    let order: Vec<(usize, u64)> = parsed.iter().map(|(r, s, _)| (*r, *s)).collect();
    let want: Vec<(usize, u64)> = DIGEST_ROWS
        .iter()
        .flat_map(|&r| DIGEST_SEEDS.iter().map(move |&s| (r, s)))
        .collect();
    assert_eq!(order, want);
    let cases = committed_cases();
    assert!(cases.iter().map(|(c, _)| *c).eq(DIGEST_CASES));
    assert_eq!(pack_digests_json(&parsed, &cases), committed_text());
    // Different cells give different digests.
    let mut digests: Vec<_> = parsed
        .iter()
        .map(|(_, _, d)| d.digest)
        .chain(cases.iter().map(|(_, d)| d.digest))
        .collect();
    digests.sort();
    digests.dedup();
    assert_eq!(digests.len(), parsed.len() + cases.len());
}

/// Negative controls: one word more by one in the compiled matrix, or in one coefficient of every hint, gives another
/// digest.
#[test]
fn a_changed_word_changes_the_digest() {
    let rows = 2048;
    let block = compile_block_parts(rows, &digest_cells(rows, 1));
    let reference = block.digest();
    let mask = block.pre.mask();
    let other = block.pre.other_mask().unwrap();
    let bits = block.pre.matrix_magnitude_bits();

    let mut matrix = block.pre.matrix().to_compiled();
    let i = matrix.data.len() / 3;
    matrix.data[i] = (matrix.data[i] + 1) % matrix.q;
    let changed = digest_of(&block.hints, mask, other, &matrix, bits);
    assert_ne!(changed.digest, reference.digest);
    assert_ne!(changed.packing, reference.packing);
    assert_eq!(changed.hints, reference.hints);

    let matrix = block.pre.matrix().to_compiled();
    let q = matrix.q;
    let mut hints = block.hints.clone();
    for hint in &mut hints {
        hint[7] = (hint[7] + 1) % q;
    }
    let changed = digest_of(&hints, mask, other, &matrix, bits);
    assert_ne!(changed.digest, reference.digest);
    assert_ne!(changed.hints, reference.hints);
    assert_eq!(changed.packing, reference.packing);

    // The unchanged parts give the reference again.
    assert_eq!(
        digest_of(&block.hints, mask, other, &matrix, bits),
        reference
    );
}
