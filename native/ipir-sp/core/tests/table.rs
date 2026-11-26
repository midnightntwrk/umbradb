//! A table allocated for a capacity, built, written, compiled block by block and grown, equals upstream's whole build of
//! the same cells at every step: masks, compiled blocks, answers.

mod common;

use common::*;
use ipir_sp_client::profile::{response_bytes, RING};
use ipir_sp_core::{ErrorKind, BLOCK_MASKS_BYTES, MASK_PART_BYTES};

/// Writes `record` along `row` from `col` into column-major `cells` of a table of `rows` rows.
fn put(cells: &mut [u16], rows: usize, row: usize, col: usize, record: &[u16]) {
    for (i, &value) in record.iter().enumerate() {
        cells[(col + i) * rows + row] = value;
    }
}

#[test]
fn a_capacity_table_equals_upstream_at_every_step() {
    let (rows, capacity) = (2048, 4);
    // The whole capacity's cells as the table holds them: two blocks of records, then zeros.
    let mut all = vec![0u16; rows * capacity * RING];
    all[..rows * 2 * RING].copy_from_slice(&cells(rows, 2 * RING, 1));
    let (table, masks) = table(rows, capacity, &all[..rows * 2 * RING]);
    assert_eq!(masks.len(), 2);
    assert!(masks.iter().all(|m| m.len() == BLOCK_MASKS_BYTES));
    let info = table.info();
    assert_eq!(
        (info.rows, info.capacity, info.served, info.growable),
        (rows, capacity, 2, true)
    );
    assert_eq!(info.cells_bytes, rows * capacity * RING * 2);
    assert!(info.pending.is_empty());
    assert_equals_upstream(&table, rows, &all[..rows * 2 * RING], 1);
    let first = table.published_masks();

    // A record written into block 1 reaches answers only when the block is compiled again.
    let record: Vec<u16> = (0..49).map(|i| 0xa000 + i).collect();
    assert_eq!(table.write(1234, RING + 100, &record).unwrap(), vec![1]);
    put(&mut all, rows, 1234, RING + 100, &record);
    assert_eq!(table.info().pending, vec![1]);
    assert_eq!(
        table.published_masks(),
        first,
        "not compiled yet: the old masks"
    );
    assert_equals_upstream(&table, rows, &cells(rows, 2 * RING, 1), 2);
    let compiled = table.compile_block(1).unwrap();
    assert_eq!((compiled.index, compiled.served), (1, 2));
    let previous = compiled.previous.expect("block 1 was served before");
    assert_eq!(previous.index(), 1);
    assert_eq!(
        previous.masks(),
        &masks[1][..],
        "the compiled block it replaced is handed back"
    );
    assert_eq!(table.block_masks(0).unwrap(), masks[0], "block 0 untouched");
    assert_ne!(compiled.masks, masks[1]);
    assert!(table.info().pending.is_empty());
    assert_equals_upstream(&table, rows, &all[..rows * 2 * RING], 3);

    // Records reach block 2: a write across blocks 1 and 2, and one inside block 2. Block 3 cannot be compiled before
    // block 2; block 2 compiled serves it.
    let across: Vec<u16> = (0..20).map(|i| 0x5000 + i).collect();
    assert_eq!(table.write(9, 2 * RING - 6, &across).unwrap(), vec![1, 2]);
    put(&mut all, rows, 9, 2 * RING - 6, &across);
    assert_eq!(table.write(5, 2 * RING + 7, &[7, 8, 9]).unwrap(), vec![2]);
    put(&mut all, rows, 5, 2 * RING + 7, &[7, 8, 9]);
    assert_eq!(table.info().pending, vec![1, 2]);
    let gap = table.compile_block(3).err().unwrap();
    assert_eq!(gap.kind(), ErrorKind::Invalid);
    assert!(gap.message().contains("before block 2"), "{gap}");
    let grown = table.compile_block(2).unwrap();
    assert_eq!((grown.served, table.served()), (3, 3));
    assert!(grown.previous.is_none());
    assert_eq!(table.info().pending, vec![1]);
    // Block 1 still answers with its cells as compiled last, without the part of the write across that fell in it.
    let original = cells(rows, 2 * RING, 1);
    let mut before = all.clone();
    for col in 2 * RING - 6..2 * RING {
        before[col * rows + 9] = original[col * rows + 9];
    }
    assert_equals_upstream(&table, rows, &before[..rows * 3 * RING], 4);
    table.compile_block(1).unwrap();
    assert!(table.info().pending.is_empty());
    assert_equals_upstream(&table, rows, &all[..rows * 3 * RING], 5);
    // The blocks that did not change kept their masks; the masks file grew by block 2's two parts.
    assert_eq!(table.block_masks(0).unwrap(), masks[0]);
    let file = table.published_masks();
    assert_eq!(file.len(), 36 + 3 * BLOCK_MASKS_BYTES);
    assert_eq!(
        &file[36..36 + MASK_PART_BYTES],
        &masks[0][..MASK_PART_BYTES]
    );
    assert_eq!(
        &file[36 + 3 * MASK_PART_BYTES..36 + 4 * MASK_PART_BYTES],
        &masks[0][MASK_PART_BYTES..]
    );
    // An answer covers the served blocks only.
    let answers = table.respond(&request(rows, 0, 6)).unwrap();
    assert_eq!(answers.bytes.len(), response_bytes(3 * RING));
}

#[test]
fn a_table_for_six_blocks_with_records_in_two_answers_two_then_three() {
    let rows = 4096;
    let all = cells(rows, 3 * RING, 7);
    let (table, masks) = table(rows, 6, &all[..rows * 2 * RING]);
    let answers = table.respond(&request(rows, 3, 1)).unwrap();
    assert_eq!(answers.bytes.len(), response_bytes(2 * RING));
    assert_equals_upstream(&table, rows, &all[..rows * 2 * RING], 1);
    // Records reach block 2 (the third): its cells written row by row, then compiled.
    for row in 0..rows {
        let record = &all[2 * RING * rows..]
            .iter()
            .skip(row)
            .step_by(rows)
            .copied()
            .collect::<Vec<_>>();
        table.write(row, 2 * RING, record).unwrap();
    }
    table.compile_block(2).unwrap();
    assert_eq!(table.served(), 3);
    assert_eq!(
        table.respond(&request(rows, 3, 1)).unwrap().bytes.len(),
        response_bytes(3 * RING)
    );
    assert_eq!(table.block_masks(0).unwrap(), masks[0]);
    assert_eq!(table.block_masks(1).unwrap(), masks[1]);
    assert_equals_upstream(&table, rows, &all, 2);
}

#[test]
fn a_whole_table_served_at_the_build_equals_upstream() {
    for (rows, cols) in [(2048, 2048), (8192, 2048), (2048, 3 * 2048)] {
        let cells = cells(rows, cols, 11);
        let (table, _) = table(rows, cols / RING, &cells);
        assert_equals_upstream(&table, rows, &cells, 7);
    }
}

#[test]
fn the_largest_row_count() {
    let rows = 32_768;
    let cells = cells(rows, RING, 3);
    let (table, _) = table(rows, 2, &cells);
    assert_equals_upstream(&table, rows, &cells, 1);
}

#[test]
fn a_view_keeps_the_state_it_was_taken_at() {
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 21);
    let (table, masks) = table(rows, 2, &cells);
    let view = table.view();
    table.write(0, 0, &[1, 2, 3]).unwrap();
    table.compile_block(0).unwrap();
    assert_ne!(table.block_masks(0).unwrap(), masks[0]);
    assert_eq!(
        view.blocks()[0].masks(),
        &masks[0][..],
        "the old block lives while a view holds it"
    );
    assert_eq!(view.blocks()[0].cells(), &cells[..rows * RING]);
    assert_eq!((view.rows(), view.cols()), (rows, 2 * RING));
}

#[test]
fn a_compiled_matrix_as_signed_words() {
    let rows = 2048;
    let cells = cells(rows, RING, 5);
    let (table, _) = table(rows, 1, &cells);
    let view = table.view();
    let block = &view.blocks()[0];
    let words = block.matrix_words().unwrap();
    let compiled = block.preprocessed().matrix().to_compiled();
    assert_eq!((words.rows, words.cols), (compiled.rows, compiled.cols));
    assert_eq!(words.width, block.preprocessed().matrix_magnitude_bits());
    assert!(words.width <= 32);
    let q = compiled.q as i64;
    for (&word, &value) in words.words.iter().zip(&compiled.data) {
        assert_eq!((word as i64).rem_euclid(q) as u64, value);
        assert!(
            (word as i64) >= -(1 << (words.width - 1)) && (word as i64) < (1 << (words.width - 1))
        );
    }
    let timing = block.timing();
    assert!(timing.total >= timing.hints + timing.packing);
    assert_eq!(block.width(), RING);
}

#[test]
fn the_setup_and_the_sizes() {
    let id = ipir_sp_core::setup_id(2048).unwrap();
    assert_eq!(
        id,
        ipir_sp_client::TableSetup::new(2048, 4096).unwrap().id()
    );
    assert_ne!(id, ipir_sp_core::setup_id(4096).unwrap());
    assert_eq!(
        ipir_sp_core::setup_id(1000).unwrap_err().kind(),
        ErrorKind::Invalid
    );
    let sizes = ipir_sp_core::sizes(2048, 2048).unwrap();
    assert_eq!(
        (
            sizes.request_bytes,
            sizes.response_bytes,
            sizes.masks_bytes,
            sizes.block_masks_bytes
        ),
        (40_228, 5_700, 14_884, 14_848)
    );
    assert!(ipir_sp_core::sizes(2048, 1000).is_err());
}
