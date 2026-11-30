//! Check 3: a request's bytes do not depend on the column count. From the same randomness, the request for the last
//! row is byte-identical at 2,048, 4,096, 8,192 and 16,384 columns, at 2,048 and at 8,192 rows, and its length is
//! 36 + 27,648 + ⌈49 × rows / 8⌉.
use ipir_sp::native::NativeRequest;
use ipir_sp_checks::*;
use rand_chacha::{rand_core::SeedableRng, ChaCha20Rng};

#[test]
fn request_bytes_do_not_depend_on_the_columns() {
    let expected = expected();
    let recorded = &expected["request_bytes"];
    let row_counts: Vec<usize> = serde_json::from_value(recorded["rows"].clone()).unwrap();
    let widths: Vec<usize> = serde_json::from_value(recorded["cols"].clone()).unwrap();
    assert_eq!(row_counts, [2048, 8192]);
    assert_eq!(widths, [2048, 4096, 8192, 16384]);
    for rows in row_counts {
        let mut first: Option<([u8; 32], Vec<u8>)> = None;
        for &cols in &widths {
            let setup = setup(rows, cols);
            let request = NativeRequest::generate_with_rng(
                &setup,
                rows - 1,
                &mut ChaCha20Rng::seed_from_u64(7),
            )
            .unwrap();
            let bytes = request.bytes().to_vec();
            assert_eq!(bytes.len(), request_len(rows), "length at {rows} × {cols}");
            assert_eq!(
                bytes.len() as u64,
                recorded["bytes"][rows.to_string()].as_u64().unwrap(),
                "recorded length at {rows} rows"
            );
            match &first {
                None => first = Some((setup.id(), bytes)),
                Some((id, want)) => {
                    assert_eq!(setup.id(), *id, "identifier at {rows} × {cols}");
                    assert!(
                        bytes == *want,
                        "request bytes at {rows} × {cols} differ from {rows} × {}",
                        widths[0]
                    );
                }
            }
        }
    }
}
