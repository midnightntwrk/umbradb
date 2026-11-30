//! A device lost while the process runs, in a process of its own (the device is the process's), whose setting is
//! `wgpu,cpu`: the tables on it are answered by the CPU from their next call, with the CPU's bytes and the reason, and
//! are not placed on it again at a step; a table built later is placed on the CPU; the backends' report says the device
//! was lost and picks the CPU. Skipped, with the reason, where `wgpu` did not pass its probe; a failure there instead
//! with `UMBRADB_IPIR_SP_GPU_REQUIRED=1`.

#![cfg(feature = "wgpu")]

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::probe::BackendState;
use ipir_sp_core::{Backends, Settings, Table};

#[test]
fn a_lost_device_sends_its_tables_and_later_ones_to_the_cpu() {
    if gpu_or_skip().is_none() {
        return;
    }
    let backends = Backends::probe(test_settings(Settings {
        order: Some(vec!["wgpu".to_string(), "cpu".to_string()]),
        ..Settings::default()
    }))
    .unwrap();
    let wgpu = backends.wgpu().unwrap();
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 451);
    let (table, _) = Table::build_placed(
        rows,
        2,
        blocks(rows, &cells),
        &backends.placement(None).unwrap(),
    )
    .unwrap();
    assert_eq!(table.backend(), "wgpu");
    let (call, picked) = call_of(rows, 4, 450);
    assert_eq!(table.respond(&call).unwrap().backend, "wgpu");
    wgpu.destroy_device();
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
        warning.starts_with("the wgpu backend failed to answer a call of 4 requests")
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
    let info = table.info();
    assert_eq!((info.backend.as_str(), info.device_bytes), ("cpu", 0));
    assert!(
        info.backend_reason
            .as_deref()
            .is_some_and(|why| why.contains("the device was lost")),
        "{:?}",
        info.backend_reason
    );
    // A table built after the loss: the device does not take it.
    let (later, _) = Table::build_placed(
        rows,
        1,
        blocks(rows, &cells[..rows * RING]),
        &backends.placement(None).unwrap(),
    )
    .unwrap();
    assert_eq!(later.backend(), "cpu");
    // The report: the device lost, the CPU picked, and what brings the device back.
    let report = backends.report_now();
    let wgpu_report = report.backend("wgpu").unwrap();
    assert_eq!(wgpu_report.state, BackendState::Lost);
    assert!(wgpu_report
        .reason
        .as_deref()
        .is_some_and(|why| why.contains("the device was lost")));
    assert_eq!(report.picked.as_deref(), Some("cpu"));
    assert_eq!(report.backend("cpu").unwrap().state, BackendState::Picked);
    assert!(
        report
            .warnings
            .iter()
            .any(|w| w.contains("a restart of the process brings the device back")),
        "{:?}",
        report.warnings
    );
    assert!(
        later
            .info()
            .backend_reason
            .as_deref()
            .is_some_and(|why| why.contains("the device was lost")),
        "{:?}",
        later.info().backend_reason
    );
}
