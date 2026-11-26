//! The seam backends attach to: every change of a table passes through `changed`, in order; a backend that fails
//! leaves the call to the CPU, with a warning; a build and a compile stay in the rayon pool they are called in.

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::{
    AnswerBackend, AnswerFailure, CheckedRequest, CpuBackend, Table, TableChange, TableView,
};
use std::sync::{Arc, Mutex};

/// Answers as the CPU does, and records every change it is told of, with the size of the rayon pool it was told in.
#[derive(Default)]
struct Recording {
    seen: Mutex<Vec<(u64, String, usize)>>,
}

impl AnswerBackend for Recording {
    fn name(&self) -> &str {
        "recording"
    }

    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure> {
        CpuBackend.answer(table, requests)
    }

    fn changed(&self, table: u64, change: TableChange<'_>) {
        let what = match change {
            TableChange::Built { rows, capacity } => format!("built {rows} {capacity}"),
            TableChange::BlockCompiled { block } => format!("block {}", block.index()),
            TableChange::Served { blocks } => format!("served {blocks}"),
            TableChange::Released => "released".to_string(),
        };
        self.seen
            .lock()
            .unwrap()
            .push((table, what, rayon::current_num_threads()));
    }
}

impl Recording {
    fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.seen.lock().unwrap())
            .into_iter()
            .map(|(_, what, _)| what)
            .collect()
    }
}

#[test]
fn every_change_passes_through_the_backend_in_order() {
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 51);
    let recording = Arc::new(Recording::default());
    let (table, _) = Table::build(rows, 3, blocks(rows, &cells), recording.clone()).unwrap();
    let number = table.number();
    assert_eq!(table.backend(), "recording");
    assert_eq!(
        recording.take(),
        ["built 2048 3", "block 0", "block 1", "served 2"]
    );
    table.write(0, 2 * RING, &[1]).unwrap();
    assert!(
        recording.take().is_empty(),
        "a write changes nothing answers see"
    );
    table.compile_block(2).unwrap();
    assert_eq!(recording.take(), ["block 2", "served 3"]);
    table.compile_block(0).unwrap();
    assert_eq!(recording.take(), ["block 0"]);
    let answers = table.respond(&call(rows, 1)).unwrap();
    assert_eq!(answers.backend, "recording");
    assert!(answers.warnings.is_empty());
    drop(table);
    let seen = recording.seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 1);
    assert_eq!((seen[0].0, seen[0].1.as_str()), (number, "released"));
}

struct Failing {
    panics: bool,
}

impl AnswerBackend for Failing {
    fn name(&self) -> &str {
        "failing"
    }

    fn answer(
        &self,
        _table: &TableView<'_>,
        _requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure> {
        if self.panics {
            panic!("a device lost");
        }
        Err(AnswerFailure("the device is out of memory".to_string()))
    }
}

#[test]
fn a_failing_backend_leaves_the_call_to_the_cpu_with_a_warning() {
    let rows = 2048;
    let cells = cells(rows, RING, 61);
    let server = upstream(rows, &cells);
    let call = call(rows, 3);
    for panics in [false, true] {
        let (table, _) =
            Table::build(rows, 1, blocks(rows, &cells), Arc::new(Failing { panics })).unwrap();
        let answers = table.respond(&call).unwrap();
        assert_eq!(answers.bytes, upstream_answers(&server, &call));
        assert_eq!(answers.backend, "cpu");
        assert_eq!(answers.warnings.len(), 1);
        let warning = &answers.warnings[0];
        assert!(warning.starts_with("the failing backend failed to answer a call of 4 requests"));
        assert!(warning.ends_with("the CPU answered it"), "{warning}");
        assert!(
            warning.contains(if panics {
                "it panicked"
            } else {
                "out of memory"
            }),
            "{warning}"
        );
        // A refusal is a refusal whatever answers: the backend is never reached.
        assert_eq!(
            table.respond(&call[..10]).err().unwrap().kind(),
            ipir_sp_core::ErrorKind::Refused
        );
    }
}

#[test]
fn a_build_and_a_compile_stay_in_the_pool_they_are_called_in() {
    let rows = 2048;
    let cells = cells(rows, RING, 71);
    let recording = Arc::new(Recording::default());
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(3)
        .build()
        .unwrap();
    let (table, _) = pool
        .install(|| Table::build(rows, 2, blocks(rows, &cells), recording.clone()))
        .unwrap();
    pool.install(|| table.compile_block(1)).unwrap();
    let seen = recording.seen.lock().unwrap().clone();
    assert_eq!(
        seen.len(),
        5,
        "built, block 0, served 1, then block 1, served 2"
    );
    assert!(
        seen.iter().all(|(_, _, threads)| *threads == 3),
        "every change was made in the pool of 3: {seen:?}"
    );
    assert_equals_upstream(&table, rows, &[cells, vec![0; rows * RING]].concat(), 1);
}

#[test]
fn two_tables_answer_at_once() {
    let rows = 2048;
    let (a_cells, b_cells) = (cells(rows, RING, 81), cells(rows, 2 * RING, 82));
    let (a, _) = table(rows, 1, &a_cells);
    let (b, _) = table(rows, 2, &b_cells);
    let call = call(rows, 4);
    let (a_answers, b_answers) = std::thread::scope(|s| {
        let a = s.spawn(|| a.respond(&call).unwrap().bytes);
        let b = s.spawn(|| b.respond(&call).unwrap().bytes);
        (a.join().unwrap(), b.join().unwrap())
    });
    assert_eq!(
        a_answers,
        upstream_answers(&upstream(rows, &a_cells), &call)
    );
    assert_eq!(
        b_answers,
        upstream_answers(&upstream(rows, &b_cells), &call)
    );
}

/// Records each call of `changes`, as the list of the changes it was told of together.
#[derive(Default)]
struct Steps(Mutex<Vec<Vec<String>>>);

impl AnswerBackend for Steps {
    fn name(&self) -> &str {
        "steps"
    }

    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure> {
        CpuBackend.answer(table, requests)
    }

    fn changes(&self, _table: u64, changes: &[TableChange<'_>]) {
        self.0.lock().unwrap().push(
            changes
                .iter()
                .map(|change| match change {
                    TableChange::Built { .. } => "built".to_string(),
                    TableChange::BlockCompiled { block } => format!("block {}", block.index()),
                    TableChange::Served { blocks } => format!("served {blocks}"),
                    TableChange::Released => "released".to_string(),
                })
                .collect(),
        );
    }
}

#[test]
fn a_backend_is_told_of_each_step_once_with_the_steps_changes() {
    let rows = 2048;
    let steps = Arc::new(Steps::default());
    let (table, _) = Table::build(
        rows,
        4,
        blocks(rows, &cells(rows, 2 * RING, 91)),
        steps.clone(),
    )
    .unwrap();
    table.write(0, 2 * RING, &[1]).unwrap();
    table.compile_block(2).unwrap();
    let a = table.prepare_block(0, None, &[]).unwrap();
    let b = table.prepare_block(1, None, &[]).unwrap();
    let c = table.prepare_block(3, None, &[]).unwrap();
    table.serve(&[c.id, a.id, b.id]).unwrap();
    drop(table);
    assert_eq!(
        *steps.0.lock().unwrap(),
        vec![
            vec!["built", "block 0", "block 1", "served 2"],
            vec!["block 2", "served 3"],
            vec!["block 0", "block 1", "block 3", "served 4"],
            vec!["released"],
        ]
    );
}

/// Answers as the CPU does; its `changed` panics at the second change of a step once armed.
#[derive(Default)]
struct PanicsWhenTold {
    armed: std::sync::atomic::AtomicBool,
    seen: std::sync::atomic::AtomicUsize,
}

impl AnswerBackend for PanicsWhenTold {
    fn name(&self) -> &str {
        "fragile"
    }

    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure> {
        CpuBackend.answer(table, requests)
    }

    fn changed(&self, _table: u64, change: TableChange<'_>) {
        use std::sync::atomic::Ordering;
        if matches!(change, TableChange::Built { .. }) && self.armed.load(Ordering::SeqCst) {
            panic!("a device lost while a table was built");
        }
        if self.armed.load(Ordering::SeqCst) && self.seen.fetch_add(1, Ordering::SeqCst) == 1 {
            panic!("a device lost while it was told of a block");
        }
    }
}

#[test]
fn a_backend_that_panics_when_told_leaves_the_set_served_whole_and_the_cpu_answering() {
    use std::sync::atomic::Ordering;
    let rows = 2048;
    let mut all = cells(rows, 2 * RING, 101);
    let fragile = Arc::new(PanicsWhenTold::default());
    let (table, _) = Table::build(rows, 2, blocks(rows, &all), fragile.clone()).unwrap();
    let first = cells(rows, RING, 102);
    let a = table.prepare_block(0, Some(&first), &[]).unwrap();
    let b = table.prepare_block(1, None, &[]).unwrap();
    fragile.armed.store(true, Ordering::SeqCst);
    // The backend panics at the second block of the set: the set is served whole all the same.
    let served = table.serve(&[a.id, b.id]).unwrap();
    assert_eq!((served.served, served.generation), (2, 2));
    assert_eq!(served.indexes, vec![0, 1]);
    assert_eq!(served.warnings.len(), 1);
    assert!(served.warnings[0]
        .contains("the fragile backend panicked when told of a change of the table"));
    assert!(table.info().prepared.is_empty());
    assert_eq!(table.block_masks(0).unwrap(), a.masks);
    assert_eq!(table.block_masks(1).unwrap(), b.masks);
    all[..rows * RING].copy_from_slice(&first);
    // From then on the CPU answers, with a warning, and the answers are the table's.
    let call = call(rows, 7);
    let answers = table.respond(&call).unwrap();
    assert_eq!(answers.backend, "cpu");
    assert!(answers.warnings[0].contains("the fragile backend failed when told of a change"));
    assert_eq!(
        answers.bytes,
        upstream_answers(&upstream(rows, &all), &call)
    );
    // A block put in place later is told of too; the backend is not asked to answer again.
    let compiled = table.compile_block(1).unwrap();
    assert!(compiled.warnings.len() <= 1);
    assert_eq!(table.respond(&call).unwrap().backend, "cpu");
    // A build whose backend panics when told of the new table fails, and nothing of it is left.
    let error = Table::build(rows, 1, blocks(rows, &all[..rows * RING]), fragile.clone())
        .err()
        .unwrap();
    assert_eq!(error.kind(), ipir_sp_core::ErrorKind::Failed);
    assert!(
        error
            .message()
            .contains("panicked when told of the new table"),
        "{error}"
    );
}

/// Answers as the CPU does until it fails: at its next answer (`Err`), or by panicking when told of a step once armed.
/// Records what it is told.
#[derive(Default)]
struct Breaks {
    in_answer: std::sync::atomic::AtomicBool,
    when_told: std::sync::atomic::AtomicBool,
    told: Mutex<Vec<String>>,
}

impl AnswerBackend for Breaks {
    fn name(&self) -> &str {
        "breakable"
    }

    fn answer(
        &self,
        table: &TableView<'_>,
        requests: &[CheckedRequest],
    ) -> Result<Vec<Vec<u64>>, AnswerFailure> {
        if self.in_answer.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(AnswerFailure("the device was lost".to_string()));
        }
        CpuBackend.answer(table, requests)
    }

    fn changes(&self, _table: u64, changes: &[TableChange<'_>]) {
        let released = matches!(changes, [TableChange::Released]);
        self.told
            .lock()
            .unwrap()
            .push(if released { "released" } else { "step" }.to_string());
        if !released && self.when_told.load(std::sync::atomic::Ordering::SeqCst) {
            panic!("a device lost while it was told of a step");
        }
    }
}

#[test]
fn a_failed_backend_leaves_the_table_on_the_cpu_for_good_and_every_answer_says_so() {
    use std::sync::atomic::Ordering;
    let rows = 2048;
    let all = cells(rows, 2 * RING, 111);
    let call = call(rows, 11);
    let expected = upstream_answers(&upstream(rows, &all), &call);
    for in_answer in [true, false] {
        let breaks = Arc::new(Breaks::default());
        let (table, _) = Table::build(rows, 2, blocks(rows, &all), breaks.clone()).unwrap();
        let answers = table.respond(&call).unwrap();
        assert_eq!(
            (answers.backend.as_str(), answers.warnings.len()),
            ("breakable", 0)
        );
        let first = if in_answer {
            breaks.in_answer.store(true, Ordering::SeqCst);
            let answers = table.respond(&call).unwrap();
            assert_eq!(answers.warnings.len(), 1, "{:?}", answers.warnings);
            assert!(answers.warnings[0]
                .contains("failed to answer a call of 4 requests (the device was lost)"));
            answers
        } else {
            breaks.when_told.store(true, Ordering::SeqCst);
            let compiled = table.compile_block(1).unwrap();
            assert_eq!(compiled.warnings.len(), 1, "{:?}", compiled.warnings);
            assert!(compiled.warnings[0].contains("panicked when told of a change of the table"));
            let answers = table.respond(&call).unwrap();
            assert_eq!(answers.warnings.len(), 1, "{:?}", answers.warnings);
            assert!(answers.warnings[0].contains("failed when told of a change of the table"));
            answers
        };
        assert_eq!(first.backend, "cpu");
        assert_eq!(first.bytes, expected);
        let info = table.info();
        assert_eq!(info.backend, "cpu");
        assert!(info
            .backend_reason
            .unwrap_or_default()
            .starts_with("the breakable backend"));
        // It is told once that the table is gone from it, and of nothing after.
        let told = breaks.told.lock().unwrap().clone();
        assert_eq!(told.last().map(String::as_str), Some("released"));
        assert_eq!(told.iter().filter(|t| *t == "released").count(), 1);
        table.compile_block(0).unwrap();
        assert_eq!(*breaks.told.lock().unwrap(), told);
        // Every later answer is the CPU's, with a warning.
        for _ in 0..2 {
            let answers = table.respond(&call).unwrap();
            assert_eq!(
                (answers.backend.as_str(), answers.warnings.len()),
                ("cpu", 1)
            );
            assert_eq!(answers.bytes, expected);
        }
        drop(table);
        assert_eq!(
            *breaks.told.lock().unwrap(),
            told,
            "not told again at the drop"
        );
    }
}
