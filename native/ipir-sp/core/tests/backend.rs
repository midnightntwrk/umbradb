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
