//! A device lost while the process runs, in a process of its own (the device is the process's): the tables on it are
//! answered by the CPU from their next call, with the CPU's bytes and the reason, and a table built later is placed on
//! the CPU. Skipped, with the reason, where `wgpu` did not pass its probe; a failure there instead with
//! `UMBRADB_IPIR_SP_GPU_REQUIRED=1`.

#![cfg(feature = "wgpu")]

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::Table;

#[test]
fn a_lost_device_sends_its_tables_and_later_ones_to_the_cpu() {
    let Some(wgpu) = gpu_or_skip() else { return };
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 451);
    let table = table_on("wgpu", rows, 2, &cells);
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
        &probed().placement(None).unwrap(),
    )
    .unwrap();
    assert_eq!(later.backend(), "cpu");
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
