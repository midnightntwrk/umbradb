//! A column block compiled alone (patch 0003: `NativeServer::compile_block`, `from_blocks`, `replace_block`,
//! `push_block`), at the production profile with the setup without the column count and zero seeds: a table put
//! together from blocks compiled alone is byte-equal to the same table compiled whole by upstream's
//! `NativeServer::build_with_concurrency`, after a block is replaced and after the table grows by a block, and answers
//! a request with the same bytes. Runs in both builds (with and without `--no-default-features`).
use ipir_sp::native::{NativePublished, NativeRequest, NativeServer, NativeServerBlock};
use ipir_sp_checks::*;
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use rayon::prelude::*;
use reinspiring::{lift_ntt::LiftContext, native::NativePreprocessed};

/// Random cells of a `rows` × `cols` table, column-major, from a fixed stream.
fn table_cells(rows: usize, cols: usize, stream: u64) -> Vec<u16> {
    let mut rng = ChaCha20Rng::seed_from_u64(stream);
    (0..rows * cols).map(|_| rng.next_u32() as u16).collect()
}

/// The cells of column block `block`.
fn block_cells(cells: &[u16], rows: usize, block: usize) -> Vec<u16> {
    cells[block * RING * rows..(block + 1) * RING * rows].to_vec()
}

/// The hints of every column of a whole table, by the calls `build_with_concurrency` makes on it (the table's own
/// setup, columns indexed across the whole width), so the hints of a block compiled alone can be compared with them.
fn whole_table_hints(rows: usize, cols: usize, cells: &[u16]) -> Vec<Vec<u64>> {
    let setup = setup(rows, cols);
    let p = setup.profile();
    let (d, q) = (p.packing().d(), p.packing().q());
    let lift = LiftContext::new(d, q).unwrap();
    let public = lift
        .prepare_public_dot(setup.query_masks(), (p.packing().p() - 1).min(q / 2))
        .unwrap();
    (0..cols)
        .into_par_iter()
        .map(|col| {
            let coeffs: Vec<Vec<u64>> = cells[col * rows..(col + 1) * rows]
                .chunks_exact(d)
                .map(|poly| poly.iter().map(|&x| u64::from(x)).collect())
                .collect();
            lift.public_dot(&public, &coeffs).unwrap()
        })
        .collect()
}

/// One block's packing state as bytes to compare: both masks, the compiled matrix's words, its storage and width.
#[derive(PartialEq, Eq)]
struct BlockState {
    mask: Vec<u64>,
    other_mask: Vec<u64>,
    matrix: Vec<u64>,
    storage: &'static str,
    bits: u32,
    coefficient_bytes: usize,
}

fn state(pre: &NativePreprocessed) -> BlockState {
    BlockState {
        mask: pre.mask().to_vec(),
        other_mask: pre.other_mask().expect("two masks").to_vec(),
        matrix: pre.matrix().to_compiled().data,
        storage: pre.matrix_storage().label(),
        bits: pre.matrix_magnitude_bits(),
        coefficient_bytes: pre.coefficient_bytes(),
    }
}

/// Two tables hold the same bytes: setup identifier and width, stored cells, published masks, and every block's
/// packing state.
fn assert_tables_equal(got: &NativeServer, want: &NativeServer, what: &str) {
    assert_eq!(got.setup().id(), want.setup().id(), "{what}: setup");
    assert_eq!(
        got.setup().profile(),
        want.setup().profile(),
        "{what}: profile"
    );
    assert!(
        got.stored_cells().unwrap() == want.stored_cells().unwrap(),
        "{what}: stored cells differ"
    );
    assert!(
        got.published().to_bytes() == want.published().to_bytes(),
        "{what}: published masks differ"
    );
    assert_eq!(
        got.preprocessed().len(),
        want.preprocessed().len(),
        "{what}: blocks"
    );
    for (b, (x, y)) in got
        .preprocessed()
        .iter()
        .zip(want.preprocessed())
        .enumerate()
    {
        assert!(
            state(x) == state(y),
            "{what}: block {b}'s packing state differs"
        );
    }
}

/// One request for `row`, built against `table`'s setup with a fixed secret stream; the answers of both tables are
/// byte-equal and decode to the true cells of that row.
fn assert_answers_equal(got: &NativeServer, want: &NativeServer, cells: &[u16], row: usize) {
    let rows = want.setup().profile().rows();
    let cols = want.setup().profile().cols();
    let masks = want.published().to_bytes();
    let published = NativePublished::from_bytes(want.setup(), &masks).unwrap();
    let prepared = published.prepare(want.setup()).unwrap();
    let mut request =
        NativeRequest::generate_with_rng(want.setup(), row, &mut ChaCha20Rng::from_seed([7; 32]))
            .unwrap();
    request.prepare_decode(&prepared).unwrap();
    let (got_answer, _) = got.respond(request.bytes()).unwrap();
    let (want_answer, _) = want.respond(request.bytes()).unwrap();
    assert_eq!(got_answer.len(), answer_len(cols));
    assert!(got_answer == want_answer, "row {row}: answers differ");
    let truth: Vec<u64> = (0..cols)
        .map(|col| u64::from(cells[col * rows + row]))
        .collect();
    assert_eq!(
        request.decode_prepared(&prepared, &got_answer).unwrap(),
        truth
    );
}

/// Every block of a `blocks`-block table compiled alone (with the one-block setup), then put together, equals the
/// table compiled whole, hints included, and answers as it does.
fn blocks_alone_equal_whole(rows: usize, blocks: usize) {
    let cols = blocks * RING;
    let cells = table_cells(rows, cols, 0x0c0b_0000 + (rows * 10 + blocks) as u64);
    let whole = NativeServer::build_with_concurrency(setup(rows, cols), cells.clone(), 1).unwrap();
    let one = setup(rows, RING);
    assert_eq!(one.id(), whole.setup().id());

    let hints = whole_table_hints(rows, cols, &cells);
    let mut compiled: Vec<NativeServerBlock> = Vec::new();
    for b in 0..blocks {
        let alone = block_cells(&cells, rows, b);
        let block_hints = NativeServer::block_hints(&one, &alone).unwrap();
        assert!(
            block_hints[..] == hints[b * RING..(b + 1) * RING],
            "{rows} rows, block {b}: hints differ from the whole table's"
        );
        let block = NativeServer::compile_block(&one, alone).unwrap();
        assert_eq!(block.setup_id(), one.id());
        assert_eq!(block.rows(), rows);
        assert!(
            state(block.preprocessed()) == state(&whole.preprocessed()[b]),
            "{rows} rows, block {b}: packing state differs from the whole table's"
        );
        compiled.push(block);
    }
    let assembled = NativeServer::from_blocks(setup(rows, cols), compiled).unwrap();
    assert_tables_equal(&assembled, &whole, &format!("{rows} × {cols}"));
    assert_answers_equal(&assembled, &whole, &cells, rows / 3 + 1);
}

#[test]
fn two_blocks_at_2048_rows() {
    blocks_alone_equal_whole(2048, 2);
}

#[test]
fn three_blocks_at_2048_rows() {
    blocks_alone_equal_whole(2048, 3);
}

#[test]
fn five_blocks_at_2048_rows() {
    blocks_alone_equal_whole(2048, 5);
}

#[test]
fn two_blocks_at_8192_rows() {
    blocks_alone_equal_whole(8192, 2);
}

#[test]
fn three_blocks_at_8192_rows() {
    blocks_alone_equal_whole(8192, 3);
}

#[test]
fn five_blocks_at_8192_rows() {
    blocks_alone_equal_whole(8192, 5);
}

/// Cells changed in one block, and only that block compiled again and replaced: the table equals a whole build of the
/// changed cells, and the other blocks' cells and packing state are the bytes they were.
#[test]
fn replacing_one_block_equals_a_whole_rebuild() {
    let (rows, blocks, changed_block) = (2048, 3, 1);
    let cols = blocks * RING;
    let mut cells = table_cells(rows, cols, 0x0c0b_1000);
    let one = setup(rows, RING);
    let compiled: Vec<_> = (0..blocks)
        .map(|b| NativeServer::compile_block(&one, block_cells(&cells, rows, b)).unwrap())
        .collect();
    let mut table = NativeServer::from_blocks(setup(rows, cols), compiled).unwrap();
    let before: Vec<BlockState> = table.preprocessed().iter().map(state).collect();
    let cells_before = table.stored_cells().unwrap().to_vec();

    // A record of 49 cells written at one row of the block, and a few cells changed elsewhere in it.
    let start = changed_block * RING * rows;
    let row = 1234;
    for k in 0..49 {
        let col = 300 + k;
        cells[start + col * rows + row] ^= 0x5a5a;
    }
    for col in [0, 777, RING - 1] {
        cells[start + col * rows] = cells[start + col * rows].wrapping_add(1);
    }
    let block =
        NativeServer::compile_block(&one, block_cells(&cells, rows, changed_block)).unwrap();
    table.replace_block(changed_block, block).unwrap();

    let rebuilt =
        NativeServer::build_with_concurrency(setup(rows, cols), cells.clone(), 1).unwrap();
    assert_tables_equal(&table, &rebuilt, "after the replace");
    assert_answers_equal(&table, &rebuilt, &cells, row);

    let after: Vec<BlockState> = table.preprocessed().iter().map(state).collect();
    let stored = table.stored_cells().unwrap();
    for b in 0..blocks {
        let region = b * RING * rows..(b + 1) * RING * rows;
        if b == changed_block {
            assert!(after[b] != before[b], "the replaced block's state changed");
            assert!(
                stored[region.clone()] != cells_before[region],
                "its cells changed"
            );
        } else {
            assert!(
                after[b] == before[b],
                "block {b}'s packing state is unchanged"
            );
            assert!(
                stored[region.clone()] == cells_before[region],
                "block {b}'s cells are unchanged"
            );
        }
    }
}

/// A table of k blocks and one block more compiled alone equals a whole build of k + 1 blocks; the first k blocks'
/// bytes did not change.
#[test]
fn growing_by_one_block_equals_a_whole_build() {
    let (rows, k) = (8192, 2);
    let cells = table_cells(rows, (k + 1) * RING, 0x0c0b_2000);
    let one = setup(rows, RING);
    let compiled: Vec<_> = (0..k)
        .map(|b| NativeServer::compile_block(&one, block_cells(&cells, rows, b)).unwrap())
        .collect();
    let mut table = NativeServer::from_blocks(setup(rows, k * RING), compiled).unwrap();
    let before: Vec<BlockState> = table.preprocessed().iter().map(state).collect();
    let cells_before = table.stored_cells().unwrap().to_vec();
    let masks_before = table.published().to_bytes();

    let new_block = NativeServer::compile_block(&one, block_cells(&cells, rows, k)).unwrap();
    table
        .push_block(setup(rows, (k + 1) * RING), new_block)
        .unwrap();
    assert_eq!(table.setup().profile().cols(), (k + 1) * RING);

    let whole = NativeServer::build_with_concurrency(setup(rows, (k + 1) * RING), cells.clone(), 1)
        .unwrap();
    assert_tables_equal(&table, &whole, "after the growth");
    assert_answers_equal(&table, &whole, &cells, rows - 1);

    for (b, old) in before.iter().enumerate() {
        assert!(
            state(&table.preprocessed()[b]) == *old,
            "block {b}'s packing state is unchanged"
        );
    }
    assert!(table.stored_cells().unwrap()[..cells_before.len()] == cells_before[..]);
    // The published masks: all first masks, then all second masks; each block's part is byte-aligned
    // (2,048 coefficients at 29 bits), so the old blocks' parts are where they were in each half.
    let part = RING * PUBLISHED_MASK_BITS / 8;
    let masks = table.published().to_bytes();
    assert_eq!(masks.len(), published_len((k + 1) * RING));
    assert_eq!(masks[..36 + k * part], masks_before[..36 + k * part]);
    assert_eq!(
        masks[36 + (k + 1) * part..36 + (2 * k + 1) * part],
        masks_before[36 + k * part..36 + 2 * k * part]
    );
}

/// Blocks of another setup, a count that does not match the width, and a wider setup that changes the identifier are
/// refused.
#[test]
fn blocks_of_another_setup_are_refused() {
    let rows = 2048;
    let cells = table_cells(rows, RING, 0x0c0b_3000);
    let one = setup(rows, RING);
    let block = || NativeServer::compile_block(&one, cells.clone()).unwrap();
    // Another row count: another identifier.
    assert!(NativeServer::from_blocks(setup(4096, RING), vec![block()]).is_err());
    // Two blocks for a one-block setup.
    assert!(NativeServer::from_blocks(setup(rows, RING), vec![block(), block()]).is_err());
    // Upstream's setup hashes the column count, so its identifier is another one at every width.
    let bound = ipir_sp::native::NativePublicSetup::new(profile(rows, 2 * RING), ZERO, ZERO);
    assert!(NativeServer::from_blocks(bound, vec![block(), block()]).is_err());
    let mut table = NativeServer::from_blocks(setup(rows, RING), vec![block()]).unwrap();
    // A wider setup of another row count, or two blocks wider.
    assert!(table.push_block(setup(4096, 2 * RING), block()).is_err());
    assert!(table.push_block(setup(rows, 3 * RING), block()).is_err());
    assert!(table.replace_block(1, block()).is_err());
    // A block of the wrong length.
    assert!(NativeServer::compile_block(&one, cells[1..].to_vec()).is_err());
    assert!(table.push_block(setup(rows, 2 * RING), block()).is_ok());
}
