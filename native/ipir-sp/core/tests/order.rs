//! What a compile and a preparation take, and when their block is put in place: each takes the block's cells when it
//! is asked for, compiles them apart, and the table's generation rises with every change of what answers see. Each
//! test interleaves the steps a caller on another thread runs apart.

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::{ErrorKind, Run};

/// Writes `record` along `row` from `col` into column-major `cells` of a table of `rows` rows.
fn put(cells: &mut [u16], rows: usize, row: usize, col: usize, record: &[u16]) {
    for (i, &value) in record.iter().enumerate() {
        cells[(col + i) * rows + row] = value;
    }
}

const ROWS: usize = 2048;

fn record(first: u16) -> Vec<u16> {
    (0..49).map(|i| first + i).collect()
}

#[test]
fn a_compile_takes_the_cells_written_when_it_is_asked_for() {
    let mut all = cells(ROWS, 2 * RING, 201);
    let (table, _) = table(ROWS, 3, &all);
    let (a, b) = (record(0x1100), record(0x2200));
    table.write(10, RING + 7, &a).unwrap();
    put(&mut all, ROWS, 10, RING + 7, &a);
    let job = table.begin_compile(1).unwrap();
    assert_eq!(job.index(), 1);
    // Written after the compile was asked for: it does not reach it.
    table.write(11, RING + 7, &b).unwrap();
    let aside = table.compile_aside(job).unwrap();
    assert_eq!(
        table.generation(),
        1,
        "nothing is in place before put_compiled"
    );
    let compiled = table.put_compiled(aside).unwrap();
    assert!(!compiled.dropped);
    assert_eq!((compiled.served, compiled.generation), (2, 2));
    assert_eq!(
        table.info().pending,
        vec![1],
        "the later write waits for the next compile"
    );
    assert_equals_upstream(&table, ROWS, &all, 1);
    put(&mut all, ROWS, 11, RING + 7, &b);
    assert_eq!(table.compile_block(1).unwrap().generation, 3);
    assert_equals_upstream(&table, ROWS, &all, 2);
}

#[test]
fn of_two_compiles_of_one_block_the_later_cells_stay_whatever_order_they_end_in() {
    for later_first in [true, false] {
        let mut all = cells(ROWS, RING, 211);
        let (table, _) = table(ROWS, 1, &all);
        let (a, b) = (record(0x3300), record(0x4400));
        table.write(1, 0, &a).unwrap();
        let first = table.begin_compile(0).unwrap();
        table.write(2, 0, &b).unwrap();
        let second = table.begin_compile(0).unwrap();
        let (first, second) = (
            table.compile_aside(first).unwrap(),
            table.compile_aside(second).unwrap(),
        );
        put(&mut all, ROWS, 1, 0, &a);
        put(&mut all, ROWS, 2, 0, &b);
        if later_first {
            let kept = table.put_compiled(second).unwrap();
            let late = table.put_compiled(first).unwrap();
            assert!(!kept.dropped && late.dropped);
            assert_eq!(
                late.masks, kept.masks,
                "a dropped compile reports the block served"
            );
            assert_eq!((kept.generation, late.generation), (2, 2));
        } else {
            let one = table.put_compiled(first).unwrap();
            let two = table.put_compiled(second).unwrap();
            assert!(!one.dropped && !two.dropped);
            assert_eq!((one.generation, two.generation), (2, 3));
        }
        assert!(table.info().pending.is_empty());
        assert_equals_upstream(&table, ROWS, &all, 3);
    }
}

#[test]
fn a_compile_across_a_serve_is_dropped_and_the_served_cells_stay() {
    let mut all = cells(ROWS, 2 * RING, 221);
    let (table, masks) = table(ROWS, 2, &all);
    let r = record(0x5500);
    let prepared = table
        .prepare_block(
            1,
            None,
            &[Run {
                row: 40,
                col: RING + 3,
                cells: &r,
            }],
        )
        .unwrap();
    let job = table.begin_compile(1).unwrap();
    let served = table.serve(&[prepared.id]).unwrap();
    assert_eq!(served.generation, 2);
    let late = table
        .put_compiled(table.compile_aside(job).unwrap())
        .unwrap();
    assert!(late.dropped);
    assert_eq!(late.generation, 2);
    assert_eq!(late.masks, prepared.masks);
    assert_ne!(late.masks, masks[1]);
    put(&mut all, ROWS, 40, RING + 3, &r);
    assert_equals_upstream(&table, ROWS, &all, 4);
}

#[test]
fn a_preparation_takes_the_cells_written_and_given_when_it_is_asked_for() {
    let all = cells(ROWS, 2 * RING, 231);
    let (table, masks) = table(ROWS, 3, &all);
    // Over the block's cells as written at the call: a write after it does not reach it, and makes it stale.
    let r = record(0x6600);
    let job = table
        .begin_prepare(
            0,
            None,
            &[Run {
                row: 3,
                col: 9,
                cells: &r,
            }],
        )
        .unwrap();
    table.write(4, 9, &record(0x7700)).unwrap();
    let prepared = table.finish_prepare(job).unwrap();
    let mut expected = all[..ROWS * RING].to_vec();
    put(&mut expected, ROWS, 3, 9, &r);
    let (fresh, fresh_masks) = table_of(&expected);
    assert_eq!(prepared.masks, fresh_masks[0]);
    let refused = table.serve(&[prepared.id]).err().unwrap();
    assert_eq!(refused.kind(), ErrorKind::Invalid);
    assert!(refused.message().contains("changed since prepared block"));
    drop(fresh);

    // From cells given: the slice is copied at the call, so a later change of it does not reach the block.
    let third = cells(ROWS, RING, 232);
    let mut given = third.clone();
    let job = table.begin_prepare(2, Some(&given), &[]).unwrap();
    given.fill(0);
    let prepared = table.finish_prepare(job).unwrap();
    assert_eq!(prepared.masks, table_of(&third).1[0]);
    assert_eq!(
        table.block_masks(1).unwrap(),
        masks[1],
        "preparing serves nothing"
    );
}

/// A table of one block of `cells`, and its masks.
fn table_of(cells: &[u16]) -> (ipir_sp_core::Table, Vec<Vec<u8>>) {
    table(ROWS, 1, cells)
}

#[test]
fn the_generation_rises_with_every_change_answers_see() {
    let mut all = cells(ROWS, 2 * RING, 241);
    let (table, _) = table(ROWS, 3, &all);
    let at_build = table.snapshot();
    assert_eq!((table.generation(), at_build.generation()), (1, 1));
    assert_eq!(table.info().generation, 1);

    // A write, a preparation and a discard change nothing answers see.
    table.write(0, 0, &[1]).unwrap();
    let p = table.prepare_block(1, None, &[]).unwrap();
    assert!(table.discard(p.id));
    assert_eq!(table.generation(), 1);

    // A block put in place raises it; so does a set served, once whatever its size.
    put(&mut all, ROWS, 0, 0, &[1]);
    assert_eq!(table.compile_block(0).unwrap().generation, 2);
    let at_two = table.snapshot();
    let third = cells(ROWS, RING, 242);
    let p1 = table.prepare_block(1, None, &[]).unwrap();
    let p2 = table.prepare_block(2, Some(&third), &[]).unwrap();
    let served = table.serve(&[p1.id, p2.id]).unwrap();
    assert_eq!((served.served, served.generation), (3, 3));
    assert_eq!(table.info().generation, 3);

    // An answer and a snapshot's masks carry the generation they were read at, and pair with each other.
    let call = call(ROWS, 5);
    let old = table.respond_at(&at_two, &call).unwrap();
    assert_eq!(old.generation, 2);
    assert_eq!(
        old.bytes,
        upstream_answers(&upstream(ROWS, &all), &call),
        "generation 2 answers as its two blocks"
    );
    assert_decodes(ROWS, &all, &at_two.published_masks(), &old.bytes, 5);
    assert_eq!(
        at_two.block_masks(0).unwrap(),
        table.block_masks(0).unwrap()
    );
    assert!(
        at_two.block_masks(2).is_err(),
        "block 2 was not served at generation 2"
    );
    let now = table.respond(&call).unwrap();
    assert_eq!(now.generation, 3);
    all.extend_from_slice(&third);
    assert_decodes(
        ROWS,
        &all,
        &table.snapshot().published_masks(),
        &now.bytes,
        5,
    );
    assert_eq!(at_build.published_masks().len(), 36 + 2 * 14_848);
}

#[test]
fn a_compile_or_a_preparation_of_another_table_is_refused() {
    let (a, _) = table(ROWS, 1, &cells(ROWS, RING, 251));
    let (b, _) = table(ROWS, 1, &cells(ROWS, RING, 252));
    let job = a.begin_compile(0).unwrap();
    assert_eq!(
        b.compile_aside(job).err().unwrap().kind(),
        ErrorKind::Invalid
    );
    let aside = a.compile_aside(a.begin_compile(0).unwrap()).unwrap();
    assert!(b
        .put_compiled(aside)
        .err()
        .unwrap()
        .message()
        .contains("another table's"));
    let job = a.begin_prepare(0, None, &[]).unwrap();
    assert!(b
        .finish_prepare(job)
        .err()
        .unwrap()
        .message()
        .contains("another table's"));
    assert_eq!(b.generation(), 1);
}

#[test]
fn a_tables_block_work_runs_one_piece_after_another_in_order_and_another_tables_beside_it() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::Duration;

    let (other, _) = table(ROWS, 1, &cells(ROWS, RING, 262));
    let (table, _) = table(ROWS, 1, &cells(ROWS, RING, 261));
    let running = Arc::new(AtomicUsize::new(0));
    let most = Arc::new(AtomicUsize::new(0));
    let order = Arc::new(Mutex::new(Vec::new()));
    let (done, finished) = mpsc::channel();
    for piece in 0..8 {
        let (running, most, order, done) =
            (running.clone(), most.clone(), order.clone(), done.clone());
        table.queue_block_work(move || {
            let now = running.fetch_add(1, Ordering::SeqCst) + 1;
            most.fetch_max(now, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(5));
            order.lock().unwrap().push(piece);
            running.fetch_sub(1, Ordering::SeqCst);
            if piece == 3 {
                panic!("a piece of block work made to panic, for a test");
            }
            done.send(piece).unwrap();
        });
    }
    assert!(
        table.block_work_queued() > 0,
        "the later pieces wait in the table's queue"
    );
    for _ in 0..7 {
        finished.recv_timeout(Duration::from_secs(60)).unwrap();
    }
    assert_eq!(most.load(Ordering::SeqCst), 1, "never two pieces at once");
    assert_eq!(*order.lock().unwrap(), (0..8).collect::<Vec<_>>());
    assert_eq!(table.block_work_queued(), 0);

    // Two tables' pieces run at once: each waits until it sees the other's.
    let (a_tx, a_rx) = mpsc::channel();
    let (b_tx, b_rx) = mpsc::channel();
    let (met, meetings) = mpsc::channel();
    let met_b = met.clone();
    table.queue_block_work(move || {
        a_tx.send(()).unwrap();
        met.send(b_rx.recv_timeout(Duration::from_secs(60)).is_ok())
            .unwrap();
    });
    other.queue_block_work(move || {
        b_tx.send(()).unwrap();
        met_b
            .send(a_rx.recv_timeout(Duration::from_secs(60)).is_ok())
            .unwrap();
    });
    for _ in 0..2 {
        assert!(meetings.recv_timeout(Duration::from_secs(120)).unwrap());
    }
}
