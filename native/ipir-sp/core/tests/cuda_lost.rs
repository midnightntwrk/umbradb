//! The CUDA device lost while the process runs, in a process of its own (the device is the process's): a table on it
//! is answered by the CPU from its next call, with the CPU's bytes and the reason, and is not placed on it again at a
//! step; a table built later goes to the next listed backend that passed (`wgpu` where it did, else the CPU); the
//! report says the device was lost and picks that backend; and a probe made after the loss fails `cuda` and picks the
//! next listed backend, which answers with the CPU's bytes. The device is lost through the tests' switch, as an error
//! that leaves the context unusable loses it (a real one would need a faulty kernel, and on a card other work uses).
//! Skipped, with the reason, where `cuda` did not pass its probe; a failure there instead with
//! `UMBRADB_IPIR_SP_GPU_REQUIRED=1` on a build that has it.

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::probe::{BackendState, CUDA, WGPU};
use ipir_sp_core::{Backends, Settings, Table};

#[test]
fn a_lost_cuda_device_sends_its_tables_to_the_cpu_and_later_ones_to_the_next_backend() {
    let Some(cuda) = device_or_skip(CUDA) else {
        return;
    };
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 821);
    let table = table_on(CUDA, rows, 2, &cells);
    let (call, picked) = call_of(rows, 4, 820);
    assert_eq!(table.respond(&call).unwrap().backend, CUDA);
    assert!(cuda.lose());
    let expected = upstream_answers(&upstream(rows, &cells), &call);
    let answers = table.respond(&call).unwrap();
    assert_eq!(answers.backend, "cpu");
    assert!(answers.bytes == expected);
    assert_decodes_picked(
        rows,
        &cells,
        &table.published_masks(),
        &answers.bytes,
        &picked,
    );
    let warning = answers.warnings.join("; ");
    assert!(
        warning.starts_with("the cuda backend failed to answer a call of 4 requests")
            && warning.contains("the device was lost"),
        "{warning}"
    );
    assert!(
        answers
            .placement
            .as_deref()
            .is_some_and(|p| p.contains("until the process restarts: its device was lost")),
        "{:?}",
        answers.placement
    );
    // A step does not place it on the lost device again.
    let prepared = table.prepare_block(0, None, &[]).unwrap();
    table.serve(&[prepared.id]).unwrap();
    assert!(!table.ask(4).on_device());
    let again = table.respond(&call).unwrap();
    assert_eq!((again.backend.as_str(), again.placement), ("cpu", None));
    assert_eq!(
        (table.info().backend.as_str(), table.info().device_bytes),
        ("cpu", 0)
    );
    // The next listed backend that passed: `wgpu`, where it did, else the CPU.
    let next = if probed().device(WGPU).is_some() {
        WGPU
    } else {
        "cpu"
    };
    let (later, _) = Table::build_placed(
        rows,
        1,
        blocks(rows, &cells[..rows * RING]),
        &probed().placement(None).unwrap(),
    )
    .unwrap();
    assert_eq!(later.backend(), next);
    let (one, _) = call_of(rows, 1, 822);
    assert!(
        later.respond(&one).unwrap().bytes
            == upstream_answers(&upstream(rows, &cells[..rows * RING]), &one)
    );
    let report = probed().report_now();
    let lost = report.backend(CUDA).unwrap();
    assert_eq!(lost.state, BackendState::Lost);
    assert!(lost
        .reason
        .as_deref()
        .is_some_and(|why| why.contains("the device was lost")));
    assert_eq!(report.picked.as_deref(), Some(next));
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("a restart of the process brings the device back")),
        "{:?}",
        report.warnings
    );
    // A probe after the loss: `cuda` fails it, and the next listed backend is the process's.
    let after = Backends::probe(test_settings(Settings::default())).unwrap();
    let failed = after.report().backend(CUDA).unwrap();
    assert_eq!(failed.state, BackendState::Failed);
    assert!(
        failed
            .reason
            .as_deref()
            .is_some_and(|why| why.contains("the device was lost")),
        "{:?}",
        failed.reason
    );
    assert!(after
        .report()
        .warnings
        .iter()
        .any(|w| w.starts_with("the cuda answer backend failed its probe")));
    assert_eq!(after.picked(), Some(next));
    let (table, _) = Table::build_placed(
        rows,
        2,
        blocks(rows, &cells),
        &after.placement(None).unwrap(),
    )
    .unwrap();
    let answers = table.respond(&call).unwrap();
    assert_eq!(answers.backend, next);
    assert!(answers.bytes == expected);
}
