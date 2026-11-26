//! Blocks compiled aside and served together: a chain block that changes several column blocks of a table makes
//! them appear at one moment, and an answer works on the blocks served when it was asked.

mod common;

use common::*;
use ipir_sp_client::profile::{response_bytes, RING};
use ipir_sp_core::{AnswerBackend, CheckedRequest, ErrorKind, Run, Table, TableChange, TableView};
use std::sync::{Arc, Mutex};

/// Writes `record` along `row` from `col` into column-major `cells` of a table of `rows` rows.
fn put(cells: &mut [u16], rows: usize, row: usize, col: usize, record: &[u16]) {
    for (i, &value) in record.iter().enumerate() {
        cells[(col + i) * rows + row] = value;
    }
}

fn invalid<T>(result: Result<T, ipir_sp_core::Error>, says: &str) {
    let error = result.err().expect("refused");
    assert_eq!(error.kind(), ErrorKind::Invalid, "{error}");
    assert!(
        error.message().contains(says),
        "{error:?} does not say {says:?}"
    );
}

#[test]
fn blocks_prepared_aside_are_served_together() {
    let rows = 2048;
    let mut all = vec![0u16; rows * 4 * RING];
    all[..rows * 2 * RING].copy_from_slice(&cells(rows, 2 * RING, 111));
    let (table, masks) = table(rows, 4, &all[..rows * 2 * RING]);
    let before = all[..rows * 2 * RING].to_vec();

    // Block 1 gets a record by a run; block 2 (past the served ones) gets whole new cells.
    let record: Vec<u16> = (0..49).map(|i| 0xb000 + i).collect();
    let one = table
        .prepare_block(
            1,
            None,
            &[Run {
                row: 77,
                col: RING + 5,
                cells: &record,
            }],
        )
        .unwrap();
    put(&mut all, rows, 77, RING + 5, &record);
    let third = cells(rows, RING, 112);
    let two = table.prepare_block(2, Some(&third), &[]).unwrap();
    all[rows * 2 * RING..rows * 3 * RING].copy_from_slice(&third);
    assert_eq!((one.index, two.index), (1, 2));
    assert_ne!(one.id, two.id);
    assert_eq!(table.info().prepared, vec![(one.id, 1), (two.id, 2)]);
    assert!(
        table.info().pending.is_empty(),
        "preparing changes no cells of the table"
    );

    // Until they are served, answers and masks are the old ones.
    assert_eq!(table.served(), 2);
    assert_equals_upstream(&table, rows, &before, 1);
    let old = table.snapshot();

    let served = table.serve(&[two.id, one.id]).unwrap();
    assert_eq!((served.served, served.indexes.clone()), (3, vec![1, 2]));
    assert_eq!(served.previous.len(), 1);
    assert_eq!(served.previous[0].masks(), &masks[1][..]);
    assert!(table.info().prepared.is_empty());
    assert_eq!(table.block_masks(1).unwrap(), one.masks);
    assert_eq!(table.block_masks(2).unwrap(), two.masks);
    assert_eq!(table.block_masks(0).unwrap(), masks[0]);
    assert_equals_upstream(&table, rows, &all[..rows * 3 * RING], 2);

    // An answer asked before the serve answers with the blocks of that moment.
    let call = call(rows, 3);
    let late = table.respond_at(&old, &call).unwrap();
    assert_eq!(
        late.bytes,
        upstream_answers(&upstream(rows, &before), &call)
    );
    assert_eq!(
        table.respond(&call).unwrap().bytes.len(),
        4 * response_bytes(3 * RING)
    );

    // The served cells are the table's: a write and a compile build on them.
    table.write(9, RING, &[5, 6]).unwrap();
    put(&mut all, rows, 9, RING, &[5, 6]);
    table.compile_block(1).unwrap();
    assert_equals_upstream(&table, rows, &all[..rows * 3 * RING], 4);
}

#[test]
fn a_serve_is_all_or_nothing() {
    let rows = 2048;
    let base = cells(rows, 2 * RING, 121);
    let (table, masks) = table(rows, 4, &base);
    let a = table
        .prepare_block(0, Some(&cells(rows, RING, 122)), &[])
        .unwrap();
    let gap = table
        .prepare_block(3, Some(&cells(rows, RING, 123)), &[])
        .unwrap();
    invalid(table.serve(&[]), "at least one prepared block");
    invalid(table.serve(&[a.id, 999]), "no prepared block 999");
    invalid(
        table.serve(&[a.id, gap.id]),
        "block 3 cannot be served before block 2",
    );
    let again = table.prepare_block(0, None, &[]).unwrap();
    invalid(
        table.serve(&[a.id, again.id]),
        "two prepared blocks of block 0",
    );
    // Nothing was served; all are still prepared.
    assert_eq!(table.served(), 2);
    assert_eq!(table.block_masks(0).unwrap(), masks[0]);
    assert_eq!(table.info().prepared.len(), 3);
    assert_eq!(
        again.masks, masks[0],
        "the same cells compile to the same block"
    );

    // A block written after it was prepared is refused; one whose block was served from another prepared block is
    // dropped by that serve, since it could no longer be served.
    let b = table.prepare_block(1, None, &[]).unwrap();
    table.write(0, RING, &[1]).unwrap();
    invalid(
        table.serve(&[b.id]),
        "block 1's cells changed since prepared block",
    );
    let served = table.serve(&[a.id]).unwrap();
    assert_eq!(served.dropped, vec![again.id]);
    invalid(table.serve(&[again.id]), "no prepared block");
    assert!(!table.discard(again.id));

    assert!(table.discard(gap.id));
    assert!(!table.discard(gap.id));
    invalid(table.serve(&[gap.id]), "no prepared block");
    assert!(table.discard(b.id));
    assert!(table.info().prepared.is_empty());
}

#[test]
fn a_prepared_blocks_number_names_it_in_the_process_and_another_table_refuses_it() {
    let rows = 2048;
    let (a, _) = table(rows, 2, &cells(rows, RING, 161));
    let (b, b_masks) = table(rows, 2, &cells(rows, RING, 162));
    let from_a = a.prepare_block(0, None, &[]).unwrap();
    let from_b = b
        .prepare_block(0, Some(&cells(rows, RING, 163)), &[])
        .unwrap();
    assert_ne!(from_a.id, from_b.id, "numbers are unique in the process");
    assert_eq!((from_a.table, from_b.table), (a.number(), b.number()));
    // Table B given table A's number: refused, nothing served, A's block kept; a discard leaves it alone.
    invalid(b.serve(&[from_a.id]), "this table has no prepared block");
    assert!(!b.discard(from_a.id));
    assert_eq!(b.block_masks(0).unwrap(), b_masks[0]);
    assert_eq!(a.info().prepared, vec![(from_a.id, 0)]);
    assert_eq!(b.info().prepared, vec![(from_b.id, 0)]);
    a.serve(&[from_a.id]).unwrap();
    b.serve(&[from_b.id]).unwrap();
    assert_eq!(b.block_masks(0).unwrap(), from_b.masks);
}

#[test]
fn a_serve_drops_the_other_prepared_blocks_of_its_blocks_and_keeps_the_rest() {
    let rows = 2048;
    let (table, _) = table(rows, 3, &cells(rows, 2 * RING, 171));
    let zero_a = table.prepare_block(0, None, &[]).unwrap();
    let zero_b = table
        .prepare_block(0, Some(&cells(rows, RING, 172)), &[])
        .unwrap();
    let one = table.prepare_block(1, None, &[]).unwrap();
    let served = table.serve(&[zero_b.id]).unwrap();
    assert_eq!(served.dropped, vec![zero_a.id]);
    assert_eq!(table.info().prepared, vec![(one.id, 1)]);
    // The block of the other index is still servable.
    table.serve(&[one.id]).unwrap();
}

#[test]
fn a_table_keeps_at_most_its_capacity_of_prepared_blocks_and_preparations() {
    let rows = 2048;
    let (table, _) = table(rows, 2, &cells(rows, RING, 181));
    let kept = table.prepare_block(0, None, &[]).unwrap();
    let begun = table.begin_prepare(1, None, &[]).unwrap();
    invalid(
        table.begin_prepare(0, None, &[]),
        "holds 2 prepared blocks and preparations, the most it keeps (its capacity, 2)",
    );
    // A preparation dropped unfinished gives its place back; one finished keeps it.
    drop(begun);
    let again = table.begin_prepare(1, None, &[]).unwrap();
    let second = table.finish_prepare(again).unwrap();
    invalid(
        table.prepare_block(1, None, &[]),
        "serve or discard one first",
    );
    assert!(table.discard(kept.id));
    let third = table.prepare_block(0, None, &[]).unwrap();
    table.serve(&[third.id, second.id]).unwrap();
    assert!(table.info().prepared.is_empty());
    table.prepare_block(0, None, &[]).unwrap();
    table.prepare_block(1, None, &[]).unwrap();
}

#[test]
fn a_prepared_block_must_be_inside_its_block() {
    let rows = 2048;
    let (table, _) = table(rows, 2, &cells(rows, RING, 131));
    invalid(
        table.prepare_block(2, None, &[]),
        "outside a table allocated for 2",
    );
    invalid(
        table.prepare_block(0, Some(&[0; 10]), &[]),
        "is 4194304 cells, got 10",
    );
    for run in [
        Run {
            row: 0,
            col: RING - 1,
            cells: &[1, 2],
        },
        Run {
            row: rows,
            col: RING,
            cells: &[1],
        },
        Run {
            row: 0,
            col: RING,
            cells: &[],
        },
    ] {
        invalid(
            table.prepare_block(1, None, &[run]),
            "is not inside block 1",
        );
    }
}

#[test]
fn a_served_blocks_cells_are_the_tables() {
    let rows = 2048;
    let base = cells(rows, RING, 141);
    let (table, _) = table(rows, 1, &base);
    // A prepared block is served; compiling the block again compiles the cells it served.
    let mut newer = base.clone();
    put(&mut newer, rows, 3, 0, &[9, 9, 9]);
    let prepared = table.prepare_block(0, Some(&newer), &[]).unwrap();
    table.serve(&[prepared.id]).unwrap();
    assert_equals_upstream(&table, rows, &newer, 1);
    let compiled = table.compile_block(0).unwrap();
    assert_eq!(compiled.masks, prepared.masks);
    assert_equals_upstream(&table, rows, &newer, 2);
}

/// Records the changes it is told of, answering as the CPU does.
#[derive(Default)]
struct Recording(Mutex<Vec<String>>);

impl AnswerBackend for Recording {
    fn name(&self) -> &str {
        "recording"
    }

    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, ipir_sp_core::AnswerFailure> {
        ipir_sp_core::CpuBackend.answer(table, requests)
    }

    fn changed(&self, _table: u64, change: TableChange<'_>) {
        self.0.lock().unwrap().push(match change {
            TableChange::Built { .. } => "built".to_string(),
            TableChange::BlockCompiled { block } => format!("block {}", block.index()),
            TableChange::Served { blocks } => format!("served {blocks}"),
            TableChange::Released => "released".to_string(),
        });
    }
}

#[test]
fn a_serve_passes_through_the_backend_once_under_the_lock() {
    let rows = 2048;
    let recording = Arc::new(Recording::default());
    let (table, _) = Table::build(
        rows,
        3,
        blocks(rows, &cells(rows, RING, 151)),
        recording.clone(),
    )
    .unwrap();
    let a = table.prepare_block(0, None, &[]).unwrap();
    let b = table
        .prepare_block(1, Some(&cells(rows, RING, 152)), &[])
        .unwrap();
    assert_eq!(
        recording.0.lock().unwrap().len(),
        3,
        "preparing tells nothing"
    );
    table.serve(&[a.id, b.id]).unwrap();
    assert_eq!(
        recording.0.lock().unwrap()[3..],
        ["block 0", "block 1", "served 2"]
    );
    let snapshot = table.snapshot();
    assert_eq!(snapshot.blocks().len(), 2);
    let (other, _) = Table::build(rows, 1, blocks(rows, &cells(rows, RING, 153)), cpu()).unwrap();
    invalid(
        other.respond_at(&snapshot, &call(rows, 1)),
        "another table's",
    );
}
