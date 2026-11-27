//! The test vectors of an answer at an earlier height (`test/private-sync/vectors/answer-at-a-height/answers.json`,
//! `docs/private-sync/ipir-sp/answer-at-a-height.md`): a table of the production profile followed from height A (one
//! column block) to height B (cells changed in place and records appended in block 0, and a second block: the table
//! grew), one request, and the two answers the table at B gives: at A (the cells changed since taken back, block 0
//! packed with its state kept from A, written to bytes and read back) and at B. The answer at A is the bytes the table
//! built whole at A gives. The example `answer_at_a_height_vectors` writes the file; a test reads it back.
use crate::{hex, setup, RING};
use ipir_sp::native::{
    packing_state_from_bytes, packing_state_to_bytes, NativeRequest, NativeServer,
};
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use sha2::{Digest, Sha256};

/// Where the vectors are, from this crate's folder.
pub const ANSWER_AT_A_HEIGHT_VECTORS: &str =
    "../../../test/private-sync/vectors/answer-at-a-height/answers.json";

/// The table's rows.
pub const VECTOR_ROWS: usize = 2048;
/// The row the request selects.
pub const VECTOR_ROW: usize = 0;
/// The cells are drawn from `ChaCha20Rng::seed_from_u64(VECTOR_CELL_STREAM)` (see [`vector_cells`]).
pub const VECTOR_CELL_STREAM: u64 = 0x0905;
/// Cells of one output record (98 bytes).
pub const VECTOR_RECORD: usize = 49;

/// The 32 bytes the request's randomness is drawn from: `ChaCha20Rng::from_seed` of them gives
/// `NativeRequest::generate_with_rng` its secret, its keys' noise and its query's noise. Public test data: a wallet
/// draws fresh randomness for every request.
pub fn vector_request_randomness() -> [u8; 32] {
    std::array::from_fn(|i| (i as u8).wrapping_mul(29).wrapping_add(7))
}

/// The cells at A and at B, column-major. A: one column block, records (49 cells side by side in a row) in its first
/// 10 slots, in every row. B: in block 0, records appended in slot 10 (every other row) and the last two cells of the
/// record in slot 3 changed (every fifth row); block 1 added, with records in its first slot (rows 0 to 63). Each cell
/// written is drawn from the stream, nonzero and other than it was.
pub fn vector_cells() -> (Vec<u16>, Vec<u16>) {
    let rows = VECTOR_ROWS;
    let mut rng = ChaCha20Rng::seed_from_u64(VECTOR_CELL_STREAM);
    let mut write = |cells: &mut Vec<u16>, row: usize, col: usize, len: usize| {
        for c in col..col + len {
            let i = c * rows + row;
            let before = cells[i];
            while cells[i] == before || cells[i] == 0 {
                cells[i] = rng.next_u32() as u16;
            }
        }
    };
    let mut a = vec![0; rows * RING];
    for slot in 0..10 {
        for row in 0..rows {
            write(&mut a, row, slot * VECTOR_RECORD, VECTOR_RECORD);
        }
    }
    let mut b = a.clone();
    b.resize(rows * 2 * RING, 0);
    for row in (0..rows).step_by(2) {
        write(&mut b, row, 10 * VECTOR_RECORD, VECTOR_RECORD);
    }
    for row in (0..rows).step_by(5) {
        write(&mut b, row, 4 * VECTOR_RECORD - 2, 2);
    }
    for row in 0..64 {
        write(&mut b, row, RING, VECTOR_RECORD);
    }
    (a, b)
}

/// One state's part of the vectors.
pub struct AtHeight {
    /// Columns at that height: what the manifest publishes as `cols`.
    pub cols: usize,
    /// The published masks at that height (`NativePublished::to_bytes`).
    pub masks: Vec<u8>,
    /// The answer of the table at B to the request, for that height.
    pub answer: Vec<u8>,
    /// The cells of [`VECTOR_ROW`] at that height, which the answer decodes to.
    pub cells: Vec<u16>,
}

/// The vectors' values, each checked as it is made: the request, and the answers at A and B.
pub struct AnswerAtAHeight {
    pub request: Vec<u8>,
    pub at_a: AtHeight,
    pub at_b: AtHeight,
}

/// Follows the table from A to B as a table layer does (block 0 compiled again, block 1 compiled and added), keeping
/// block 0's state at A as bytes, and answers the request at A and at B. Panics unless the answer at A equals the table
/// built whole at A and both decode to their cells.
pub fn answer_at_a_height() -> AnswerAtAHeight {
    let rows = VECTOR_ROWS;
    let (a, b) = vector_cells();
    let one = setup(rows, RING);
    let at_a = NativeServer::build_with_concurrency(setup(rows, RING), a.clone(), 1).unwrap();
    let mut table = NativeServer::build_with_concurrency(setup(rows, RING), a.clone(), 1).unwrap();
    let block0 = NativeServer::compile_block(&one, b[..rows * RING].to_vec()).unwrap();
    let label = b"the vectors' table, block 0, height A";
    let kept =
        packing_state_to_bytes(&one, &table.replace_block(0, block0).unwrap(), label).unwrap();
    let block1 = NativeServer::compile_block(&one, b[rows * RING..].to_vec()).unwrap();
    table.push_block(setup(rows, 2 * RING), block1).unwrap();
    let at_b = NativeServer::build_with_concurrency(setup(rows, 2 * RING), b.clone(), 1).unwrap();
    assert!(table.published().to_bytes() == at_b.published().to_bytes());

    let mut rng = ChaCha20Rng::from_seed(vector_request_randomness());
    let asked = NativeRequest::generate_with_rng(&setup(rows, RING), VECTOR_ROW, &mut rng).unwrap();
    let changes: Vec<_> = (0..rows * RING)
        .filter(|&i| a[i] != b[i])
        .map(|i| ipir_sp::native::NativeCellChange {
            row: (i % rows) as u32,
            col: (i / rows) as u32,
            before: a[i],
        })
        .collect();
    let state_at_a = packing_state_from_bytes(&one, &kept, label).unwrap();
    let (answer_a, _) = table
        .respond_earlier(asked.bytes(), &changes, &[Some(&state_at_a)])
        .unwrap();
    assert!(
        answer_a == at_a.respond(asked.bytes()).unwrap().0,
        "the answer at A is the table at A's"
    );
    let (answer_b, _) = table.respond(asked.bytes()).unwrap();
    assert!(answer_b == at_b.respond(asked.bytes()).unwrap().0);

    let row = |cells: &[u16]| -> Vec<u16> {
        (0..cells.len() / rows)
            .map(|col| cells[col * rows + VECTOR_ROW])
            .collect()
    };
    let decoded = |cols: usize, published: &ipir_sp::native::NativePublished, answer: &[u8]| {
        let mut rng = ChaCha20Rng::from_seed(vector_request_randomness());
        NativeRequest::generate_with_rng(&setup(rows, cols), VECTOR_ROW, &mut rng)
            .unwrap()
            .decode(published, answer)
            .unwrap()
    };
    let (cells_a, cells_b) = (row(&a), row(&b));
    let widen = |x: &[u16]| x.iter().map(|&c| u64::from(c)).collect::<Vec<_>>();
    assert_eq!(decoded(RING, &at_a.published(), &answer_a), widen(&cells_a));
    assert_eq!(
        decoded(2 * RING, &at_b.published(), &answer_b),
        widen(&cells_b)
    );
    AnswerAtAHeight {
        request: asked.bytes().to_vec(),
        at_a: AtHeight {
            cols: RING,
            masks: at_a.published().to_bytes(),
            answer: answer_a,
            cells: cells_a,
        },
        at_b: AtHeight {
            cols: 2 * RING,
            masks: at_b.published().to_bytes(),
            answer: answer_b,
            cells: cells_b,
        },
    }
}

/// The file `test/private-sync/vectors/answer-at-a-height/answers.json` holds.
pub fn answer_at_a_height_vectors() -> String {
    let v = answer_at_a_height();
    let description = "An answer at an earlier height of the window is the answer the table at that height gives \
        (docs/private-sync/ipir-sp/answer-at-a-height.md). A table of the profile ipir-sp-1 (setup without the column \
        count, seed and snapshot 32 zero bytes) of 2048 rows is followed from height A (one column block) to height B \
        (cells changed in place and records appended in block 0, and a second column block). request is one request \
        for row (built from requestRandomness: ChaCha20Rng::from_seed of those 32 bytes, NativeRequest::generate_with_rng); \
        it is the same bytes for both heights. atA and atB give the columns a wallet reads from that height's \
        manifest, the published masks at that height, the answer the server holds at B gives for that height, and \
        the cells of row it decodes to. The answer at A equals the answer of the table built whole at A. All bytes \
        in lowercase hexadecimal; requestSha256 is in each answer's header.";
    let part = |x: &AtHeight| {
        let cells: Vec<String> = x.cells.iter().map(|c| c.to_string()).collect();
        format!(
            "{{\n    \"cols\": {},\n    \"masks\": \"{}\",\n    \"answer\": \"{}\",\n    \"cells\": [{}]\n  }}",
            x.cols,
            hex(&x.masks),
            hex(&x.answer),
            cells.join(", ")
        )
    };
    format!(
        "{{\n  \"description\": \"{description}\",\n  \"profile\": \"ipir-sp-1\",\n  \"rows\": {VECTOR_ROWS},\n  \
         \"row\": {VECTOR_ROW},\n  \"requestRandomness\": \"{}\",\n  \"request\": \"{}\",\n  \
         \"requestSha256\": \"{}\",\n  \"atA\": {},\n  \"atB\": {}\n}}\n",
        hex(&vector_request_randomness()),
        hex(&v.request),
        hex(&Sha256::digest(&v.request)),
        part(&v.at_a),
        part(&v.at_b)
    )
}
