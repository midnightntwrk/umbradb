//! Check 2: one request answered by tables of two widths with the same rows.
//!
//! Rows 2,048; columns 2,048 (narrow) and 4,096 (wide); the narrow table's cells are the wide table's first 2,048
//! columns. One request is built against the narrow table's setup and sent, unchanged, to both. Both answers decode
//! to the true cells, and the wide table's first column block has the narrow table's masks and answer bytes.
use ipir_sp::native::{NativePublished, NativeRequest, NativeServer};
use ipir_sp_checks::*;
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};

const ROWS: usize = 2048;
const NARROW: usize = 2048;
const WIDE: usize = 4096;
const ROWS_READ: [usize; 4] = [0, 1, 1234, ROWS - 1];

fn log2(error: u64) -> f64 {
    (error.max(1) as f64).log2()
}

#[test]
fn one_request_decodes_against_two_widths() {
    let expected = expected();
    let recorded = &expected["one_request_two_widths"];
    assert_eq!(recorded["rows"], ROWS);
    assert_eq!(recorded["cols"], serde_json::json!([NARROW, WIDE]));
    assert_eq!(recorded["rows_checked"], serde_json::json!(ROWS_READ));
    let limit = recorded["phase_error_log2"]["limit"].as_u64().unwrap();
    assert_eq!(limit, 37);

    let narrow_setup = setup(ROWS, NARROW);
    let wide_setup = setup(ROWS, WIDE);
    assert_eq!(narrow_setup.id(), wide_setup.id());
    assert_eq!(narrow_setup.query_masks(), wide_setup.query_masks());

    // Random cells, column-major (cell (row, col) is cells[col * rows + row]), so the narrow table, the wide table's
    // first 2,048 columns, is a prefix.
    let mut rng = ChaCha20Rng::seed_from_u64(0x0001_c015);
    let wide_cells: Vec<u16> = (0..ROWS * WIDE).map(|_| rng.next_u32() as u16).collect();
    let narrow_cells = wide_cells[..ROWS * NARROW].to_vec();
    let row_cells = |cols: usize, row: usize| -> Vec<u64> {
        (0..cols)
            .map(|col| u64::from(wide_cells[col * ROWS + row]))
            .collect()
    };

    let narrow = NativeServer::build(narrow_setup, narrow_cells).unwrap();
    let wide = NativeServer::build(wide_setup, wide_cells.clone()).unwrap();
    let narrow_masks = narrow.published().to_bytes();
    let wide_masks = wide.published().to_bytes();
    assert_eq!(narrow_masks.len(), published_len(NARROW));
    assert_eq!(wide_masks.len(), published_len(WIDE));
    // The first block's two masks are the same in both tables. A block's 2,048 coefficients at 29 bits are 7,424
    // bytes, so each block's part of the encoding (all first masks, then all second masks) is byte-aligned.
    let block = RING * PUBLISHED_MASK_BITS / 8;
    assert_eq!(narrow_masks[..36 + block], wide_masks[..36 + block]);
    assert_eq!(
        narrow_masks[36 + block..36 + 2 * block],
        wide_masks[36 + 2 * block..36 + 3 * block]
    );

    let narrow_published = NativePublished::from_bytes(narrow.setup(), &narrow_masks).unwrap();
    let wide_published = NativePublished::from_bytes(wide.setup(), &wide_masks).unwrap();
    let narrow_prepared = narrow_published.prepare(narrow.setup()).unwrap();
    let wide_prepared = wide_published.prepare(wide.setup()).unwrap();

    let mut errors = Vec::new();
    for (i, row) in ROWS_READ.into_iter().enumerate() {
        let secret_seed = [i as u8 + 1; 32];
        // One request, built against the narrow table's setup.
        let mut request = NativeRequest::generate_with_rng(
            narrow.setup(),
            row,
            &mut ChaCha20Rng::from_seed(secret_seed),
        )
        .unwrap();
        request.prepare_decode(&narrow_prepared).unwrap();
        let bytes = request.bytes().to_vec();
        assert_eq!(bytes.len(), request_len(ROWS));
        assert_eq!(
            bytes.len() as u64,
            recorded["request_bytes"].as_u64().unwrap()
        );
        assert_eq!(&bytes[4..36], &narrow.setup().id());

        // Both tables accept the same bytes, unchanged.
        let (narrow_answer, _) = narrow.respond(&bytes).unwrap();
        let (wide_answer, _) = wide.respond(&bytes).unwrap();
        assert_eq!(narrow_answer.len(), answer_len(NARROW));
        assert_eq!(wide_answer.len(), answer_len(WIDE));
        assert_eq!(
            narrow_answer.len() as u64,
            recorded["answer_bytes"]["2048"].as_u64().unwrap()
        );
        assert_eq!(
            wide_answer.len() as u64,
            recorded["answer_bytes"]["4096"].as_u64().unwrap()
        );

        // The narrow answer decodes with the request itself.
        let want_narrow = row_cells(NARROW, row);
        assert_eq!(
            request
                .decode_prepared(&narrow_prepared, &narrow_answer)
                .unwrap(),
            want_narrow
        );
        let (got, narrow_error) = request
            .decode_with_error(&narrow_published, &narrow_answer, &want_narrow)
            .unwrap();
        assert_eq!(got, want_narrow);
        assert!(
            narrow_error < 1 << limit,
            "narrow phase error 2^{:.2}",
            log2(narrow_error)
        );

        // A request keeps the width it was built for, and upstream's decode refuses a wider answer by its length,
        // before any decryption.
        assert!(request
            .decode_prepared(&wide_prepared, &wide_answer)
            .is_err());
        assert!(request.decode(&wide_published, &wide_answer).is_err());

        // The same request bound to the wide setup: the same secret stream, setup identifier and query polynomials,
        // so the same bytes. It decodes the wide answer.
        let mut rebound = NativeRequest::generate_with_rng(
            wide.setup(),
            row,
            &mut ChaCha20Rng::from_seed(secret_seed),
        )
        .unwrap();
        assert_eq!(rebound.bytes(), &bytes[..]);
        rebound.prepare_decode(&wide_prepared).unwrap();
        let want_wide = row_cells(WIDE, row);
        let got_wide = rebound
            .decode_prepared(&wide_prepared, &wide_answer)
            .unwrap();
        assert_eq!(got_wide, want_wide);
        let (got, wide_error) = rebound
            .decode_with_error(&wide_published, &wide_answer, &want_wide)
            .unwrap();
        assert_eq!(got, want_wide);
        assert!(
            wide_error < 1 << limit,
            "wide phase error 2^{:.2}",
            log2(wide_error)
        );
        // The shared columns decode the same from both tables, and the wide answer's first block is the narrow answer.
        assert_eq!(got_wide[..NARROW], want_narrow[..]);
        let header = 36 + 32;
        let first_block = RING * RESPONSE_BITS / 8;
        assert_eq!(
            narrow_answer[header..header + first_block],
            wide_answer[header..header + first_block]
        );

        println!(
            "row {row}: request {} B to both; answers {} B / {} B; phase error narrow 2^{:.2}, wide 2^{:.2} (limit 2^{limit})",
            bytes.len(),
            narrow_answer.len(),
            wide_answer.len(),
            log2(narrow_error),
            log2(wide_error)
        );
        errors.push((log2(narrow_error), log2(wide_error)));
    }
    println!("phase errors (log2, narrow / wide): {errors:.2?}");
}
