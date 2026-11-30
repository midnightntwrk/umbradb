//! The `metal` backend on this Mac's GPU, through the hooks every device backend has: a call of 32 on the smallest
//! table first, then the first pass and the packing product against upstream's unrounded values, a table allocated for
//! its capacity, a changed block written and written back, calls at once, the copies' counts, the time a call reports,
//! the kernels' limits, the default order and a forced `wgpu`, and every failure of the shared layer ending on the CPU
//! (or the next listed backend) with the CPU's bytes. Each test is skipped, with the reason, where `metal` did not pass
//! its probe (any host but a Mac, or a build without the feature), and fails there instead with
//! `UMBRADB_IPIR_SP_GPU_REQUIRED=1` on a build that has it.

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::device::{DeviceAnswerBackend, Fault, MATRIX_BYTES};
use ipir_sp_core::probe::{BackendState, Testing, METAL, WGPU};
use ipir_sp_core::{AnswerBackend, Backends, CpuBackend, Settings, Table};
use reinspiring::native_kernel::PreparedU16Query;
use std::sync::Arc;

/// The tests' `metal` backend, or `None` (printed) where it did not pass its probe.
fn metal() -> Option<&'static Arc<dyn DeviceAnswerBackend>> {
    device_or_skip(METAL)
}

/// The backends of a process of its own, probed with `settings` (and the environment's switches); its `metal` must
/// pass.
fn process(settings: Settings) -> Backends {
    let backends = Backends::probe(test_settings(settings)).unwrap();
    assert!(
        backends.device(METAL).is_some(),
        "{}",
        backends.report().summary()
    );
    backends
}

/// `backends`' `metal` backend.
fn of(backends: &Backends) -> &Arc<dyn DeviceAnswerBackend> {
    backends.device(METAL).unwrap()
}

fn on(backends: &Backends, name: &str, rows: usize, capacity: usize, cells: &[u16]) -> Table {
    let (table, _) = Table::build_placed(
        rows,
        capacity,
        blocks(rows, cells),
        &backends.placement(Some(name)).unwrap(),
    )
    .unwrap();
    table
}

#[test]
fn a_call_of_32_on_the_smallest_table_gives_the_cpus_bytes() {
    if metal().is_none() {
        return;
    }
    let rows = 2048;
    let cells = cells(rows, RING, 701);
    let table = table_on(METAL, rows, 1, &cells);
    for (count, n) in [(32, 700), (1, 710)] {
        let (call, picked) = call_of(rows, count, n);
        let answers = table.respond(&call).unwrap();
        assert_eq!(
            (answers.backend.as_str(), answers.count),
            (METAL, count),
            "{:?}",
            answers.warnings
        );
        assert!(answers.warnings.is_empty(), "{:?}", answers.warnings);
        assert!(
            answers.bytes == upstream_answers(&upstream(rows, &cells), &call),
            "a call of {count}: the answers differ from the CPU's"
        );
        assert_decodes_picked(
            rows,
            &cells,
            &table.published_masks(),
            &answers.bytes,
            &picked,
        );
    }
}

#[test]
fn the_first_pass_and_the_packing_product_equal_upstreams_unrounded_values() {
    let Some(metal) = metal() else { return };
    let (rows, cols) = (4096, 2 * RING);
    let cells = cells(rows, cols, 711);
    let table = table_on(METAL, rows, cols / RING, &cells);
    for count in [1, 3, 32] {
        let (call, _) = call_of(rows, count, 710);
        let requests = table.check_call(&call).unwrap();
        let view = table.view();
        let q = view.setup().profile().packing().q();
        let mut first_pass = Vec::new();
        let mut packing = Vec::new();
        for request in &requests {
            let query = PreparedU16Query::new(request.query(), q).unwrap();
            first_pass.extend(cells.chunks_exact(rows).map(|column| query.dot(column)));
            for block in view.blocks() {
                packing.extend(block.preprocessed().matrix_product(request.keys()).unwrap());
            }
        }
        assert!(
            metal.first_pass(&view, &requests).unwrap() == first_pass,
            "the first pass, a call of {count}"
        );
        assert!(
            metal.packing_product(&view, &requests).unwrap() == packing,
            "the packing product, a call of {count}"
        );
        assert!(
            metal.answer(&view, &requests).unwrap() == CpuBackend.answer(&view, &requests).unwrap(),
            "the unrounded sums, a call of {count}"
        );
    }
}

#[test]
fn a_table_allocated_for_its_capacity_answers_its_served_blocks() {
    let Some(metal) = metal() else { return };
    let rows = 2048;
    let mut all = cells(rows, 3 * RING, 721);
    let table = table_on(METAL, rows, 6, &all[..2 * rows * RING]);
    let resident = rows as u64 * 6 * RING as u64 * 2 + 6 * MATRIX_BYTES;
    assert_eq!(table.info().device_bytes, resident);
    assert_eq!(metal.device_bytes(table.number()), resident);
    let check = |served: usize, all: &[u16]| {
        let (call, picked) = call_of(rows, 32, served as u64);
        let answers = table.respond(&call).unwrap();
        assert_eq!((answers.backend.as_str(), table.served()), (METAL, served));
        assert!(
            answers.bytes == cpu_answers(&table, &call),
            "{served} blocks served"
        );
        assert_decodes_picked(
            rows,
            &all[..served * rows * RING],
            &table.published_masks(),
            &answers.bytes,
            &picked,
        );
        assert_eq!(table.info().device_bytes, resident);
    };
    check(2, &all);
    // Records reach block 2: compiled, it is served and answered.
    for row in 0..rows {
        let run: Vec<u16> = (0..RING)
            .map(|c| all[(2 * RING + c) * rows + row])
            .collect();
        table.write(row, 2 * RING, &run).unwrap();
    }
    assert_eq!(table.compile_block(2).unwrap().served, 3);
    check(3, &all);
    // Cells of block 1 change; compiled again, the device holds its new cells and matrix.
    let record: Vec<u16> = (0..49).map(|i| 0x7000 + i).collect();
    table.write(77, RING + 5, &record).unwrap();
    for (i, &value) in record.iter().enumerate() {
        all[(RING + 5 + i) * rows + 77] = value;
    }
    table.compile_block(1).unwrap();
    check(3, &all);
}

/// Prepares the blocks of `cells` (`rows × RING` each, end to end, from block 0) and serves them together.
fn serve_step(table: &Table, rows: usize, cells: &[u16]) -> ipir_sp_core::ServedSet {
    let ids: Vec<u64> = cells
        .chunks_exact(rows * RING)
        .enumerate()
        .map(|(block, cells)| table.prepare_block(block, Some(cells), &[]).unwrap().id)
        .collect();
    table.serve(&ids).unwrap()
}

#[test]
fn a_changed_block_written_and_then_written_back_gives_the_cpus_bytes_each_time() {
    if metal().is_none() {
        return;
    }
    for rows in [2048, 4096] {
        let first = cells(rows, 3 * RING, 731);
        let table = table_on(METAL, rows, 3, &first);
        let (call, picked) = call_of(rows, 32, 730);
        let before = table.respond(&call).unwrap();
        assert_eq!(before.backend, METAL);
        assert!(before.bytes == upstream_answers(&upstream(rows, &first), &call));
        // Block 1 gets new cells: the answers are those of a table built whole with them.
        let mut changed = first.clone();
        let block = rows * RING..2 * rows * RING;
        changed[block.clone()].copy_from_slice(&cells(rows, RING, 732));
        let prepared = table
            .prepare_block(1, Some(&changed[block.clone()]), &[])
            .unwrap();
        table.serve(&[prepared.id]).unwrap();
        let after = table.respond(&call).unwrap();
        assert_eq!((after.backend.as_str(), after.warnings.len()), (METAL, 0));
        assert!(after.bytes != before.bytes);
        assert!(after.bytes == upstream_answers(&upstream(rows, &changed), &call));
        assert_decodes_picked(
            rows,
            &changed,
            &table.published_masks(),
            &after.bytes,
            &picked,
        );
        // The first cells written back: the first answers again.
        let prepared = table.prepare_block(1, Some(&first[block]), &[]).unwrap();
        table.serve(&[prepared.id]).unwrap();
        let back = table.respond(&call).unwrap();
        assert_eq!(back.backend, METAL);
        assert!(back.bytes == before.bytes, "{rows} rows: written back");
    }
}

#[test]
fn sixteen_calls_at_once_and_two_tables_at_once_give_the_cpus_bytes() {
    if metal().is_none() {
        return;
    }
    let rows = 4096;
    let (a_cells, b_cells) = (cells(rows, 2 * RING, 741), cells(rows, RING, 742));
    let a = table_on(METAL, rows, 2, &a_cells);
    let b = table_on(METAL, rows, 1, &b_cells);
    let calls: Vec<Vec<u8>> = (0..16)
        .map(|i| call_of(rows, 1 + i % 4 * 10, 740 + i as u64 * 50).0)
        .collect();
    std::thread::scope(|s| {
        let running: Vec<_> = calls
            .iter()
            .enumerate()
            .map(|(i, call)| {
                let table = if i % 2 == 0 { &a } else { &b };
                s.spawn(move || (i, table.respond(call).unwrap()))
            })
            .collect();
        for handle in running {
            let (i, answers) = handle.join().unwrap();
            let table = if i % 2 == 0 { &a } else { &b };
            assert_eq!(answers.backend, METAL);
            assert!(answers.bytes == cpu_answers(table, &calls[i]), "call {i}");
        }
    });
}

#[test]
fn a_build_reaches_the_device_a_block_at_a_time_and_a_step_in_one_submission() {
    if metal().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let metal = of(&backends);
    // The blocks compiled on the CPU, so that each reaches the GPU as a copy from the host. (Blocks the GPU compiled, a
    // build's too, are installed instead: `metal_build.rs`.)
    metal.compile_on_cpu(true);
    let rows = 2048;
    let first = cells(rows, 2 * RING, 751);
    let table = on(&backends, METAL, rows, 4, &first);
    let (call, picked) = call_of(rows, 32, 750);
    assert_eq!(table.respond(&call).unwrap().backend, METAL);
    let before = metal.upload_counts();
    assert_eq!(
        (before.copies, before.submissions, before.blocks),
        (1, 2, 2),
        "the build's two blocks, in one copy of one submission a block"
    );
    // While the copies are held, a step of three blocks (two replaced, one added) is served: it returns at once.
    metal.hold_uploads(true);
    let fresh = cells(rows, 3 * RING, 752);
    let served = serve_step(&table, rows, &fresh);
    assert_eq!((served.served, served.warnings.len()), (3, 0));
    assert_eq!(metal.upload_counts(), before);
    // The next call copies the step itself: one copy, one submission, the three blocks.
    let answers = table.respond(&call).unwrap();
    metal.hold_uploads(false);
    metal.compile_on_cpu(false);
    assert_eq!(
        (answers.backend.as_str(), answers.warnings.len()),
        (METAL, 0)
    );
    assert!(answers.bytes == upstream_answers(&upstream(rows, &fresh), &call));
    assert_decodes_picked(
        rows,
        &fresh,
        &table.published_masks(),
        &answers.bytes,
        &picked,
    );
    let after = metal.upload_counts();
    assert_eq!(
        (
            after.copies - before.copies,
            after.submissions - before.submissions,
            after.blocks - before.blocks
        ),
        (1, 1, 3)
    );
}

#[test]
fn a_release_returns_the_device_bytes() {
    if metal().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let metal = of(&backends);
    assert_eq!(metal.total_device_bytes(), 0);
    let rows = 2048;
    let table = on(&backends, METAL, rows, 3, &cells(rows, RING, 761));
    let resident = rows as u64 * 3 * RING as u64 * 2 + 3 * MATRIX_BYTES;
    assert_eq!(metal.total_device_bytes(), resident);
    let other = on(&backends, METAL, rows, 1, &cells(rows, RING, 762));
    assert!(metal.total_device_bytes() > resident);
    drop(other);
    assert_eq!(metal.total_device_bytes(), resident);
    drop(table);
    assert_eq!(metal.total_device_bytes(), 0);
}

/// Checks that `table` ended on the CPU with `reason` in its info, and answers with the CPU's bytes.
fn ends_on_the_cpu(table: &Table, rows: usize, cells: &[u16], reason: &str) {
    let info = table.info();
    assert_eq!((info.backend.as_str(), info.device_bytes), ("cpu", 0));
    let why = info.backend_reason.unwrap_or_default();
    assert!(why.contains(reason), "{why}");
    let (call, picked) = call_of(rows, 32, 780);
    let answers = table.respond(&call).unwrap();
    assert_eq!(answers.backend, "cpu");
    assert_eq!(
        answers.bytes,
        upstream_answers(&upstream(rows, cells), &call)
    );
    assert_decodes_picked(
        rows,
        cells,
        &table.published_masks(),
        &answers.bytes,
        &picked,
    );
}

#[test]
fn a_refused_buffer_ends_on_the_cpu_with_the_cpus_bytes() {
    if metal().is_none() {
        return;
    }
    let rows = 2048;
    let cells = cells(rows, RING, 781);
    let (call, _) = call_of(rows, 32, 781);
    // At "open a table": placed on the CPU at its build (the placement named `metal` and what follows it, `wgpu`
    // apart: the setting below lists `metal` and the CPU).
    let only = Settings {
        order: Some(vec![METAL.to_string(), "cpu".to_string()]),
        ..Settings::default()
    };
    let backends = process(only.clone());
    of(&backends).inject(Fault::Open);
    let table = on(&backends, METAL, rows, 1, &cells);
    ends_on_the_cpu(
        &table,
        rows,
        &cells,
        "the metal backend did not take the table (out of memory",
    );
    // At "set block" and during a call: the call that meets the failure is answered by the CPU, with a warning, and
    // the table stays on the CPU; its device memory is freed.
    for (fault, reason) in [
        (Fault::SetBlock, "while block 0 was set"),
        (Fault::Call, "during a call"),
    ] {
        let backends = process(only.clone());
        let metal = of(&backends);
        metal.inject(fault);
        let table = on(&backends, METAL, rows, 1, &cells);
        assert_eq!(table.backend(), METAL);
        let answers = table.respond(&call).unwrap();
        assert_eq!(answers.backend, "cpu");
        assert_eq!(
            answers.bytes,
            upstream_answers(&upstream(rows, &cells), &call)
        );
        assert_eq!(answers.warnings.len(), 1, "{:?}", answers.warnings);
        assert!(answers.warnings[0]
            .starts_with("the metal backend failed to answer a call of 32 requests"));
        assert!(
            answers.warnings[0].contains(reason),
            "{}",
            answers.warnings[0]
        );
        assert_eq!(metal.total_device_bytes(), 0);
        ends_on_the_cpu(&table, rows, &cells, reason);
    }
}

#[test]
fn a_memory_budget_places_a_table_that_does_not_fit_on_the_next_backend() {
    if metal().is_none() {
        return;
    }
    let rows = 2048;
    let cells = cells(rows, RING, 791);
    let resident = rows as u64 * RING as u64 * 2 + MATRIX_BYTES;
    // Below the table's resident bytes: placed on the next listed backend, here the CPU.
    let backends = process(Settings {
        order: Some(vec![METAL.to_string(), "cpu".to_string()]),
        memory_budget: Some(resident - 1),
        ..Settings::default()
    });
    let table = on(&backends, METAL, rows, 1, &cells);
    ends_on_the_cpu(&table, rows, &cells, "memory budget");
    // A budget that holds it and a call of 32's scratch (14 MiB here): on the device, and a second table does not
    // fit beside it.
    let backends = process(Settings {
        order: Some(vec![METAL.to_string(), "cpu".to_string()]),
        memory_budget: Some(resident + (32 << 20)),
        ..Settings::default()
    });
    let table = on(&backends, METAL, rows, 1, &cells);
    assert_eq!(table.backend(), METAL);
    let (call, _) = call_of(rows, 32, 790);
    let answers = table.respond(&call).unwrap();
    assert_eq!(
        (answers.backend.as_str(), answers.warnings.len()),
        (METAL, 0)
    );
    assert!(answers.bytes == cpu_answers(&table, &call));
    let second = on(&backends, METAL, rows, 1, &cells);
    ends_on_the_cpu(&second, rows, &cells, "memory budget");
}

#[test]
fn a_table_past_the_kernels_limits_is_refused_by_the_backend() {
    if metal().is_none() {
        return;
    }
    // A backend of its own: the tests' shared one holds the tables of the tests running beside this one.
    let backends = process(Settings::default());
    let metal = of(&backends);
    // More than 32,768 rows, and more than 2^30 cells: refused before anything is allocated, so such a table goes to
    // the next backend of its placement. (The profile refuses both shapes too, so no table of the crate reaches here.)
    for (rows, capacity) in [(34_816, 1), (32_768, 17)] {
        let refused = metal
            .open(u64::MAX - rows as u64, rows, capacity)
            .unwrap_err();
        assert!(
            refused.0.starts_with(
                "the Metal kernels add at most 32768 rows and index at most 1073741824 cells"
            ),
            "{refused}"
        );
    }
    assert_eq!(metal.total_device_bytes(), 0);
}

#[test]
fn with_timing_on_a_call_reports_the_devices_time() {
    if metal().is_none() {
        return;
    }
    let backends = process(Settings {
        timing: true,
        ..Settings::default()
    });
    let rows = 4096;
    let cells = cells(rows, 2 * RING, 801);
    let table = on(&backends, METAL, rows, 2, &cells);
    let (call, _) = call_of(rows, 32, 800);
    let answers = table.respond(&call).unwrap();
    assert_eq!(answers.backend, METAL);
    assert!(answers.bytes == cpu_answers(&table, &call));
    let ms = answers.device_ms.expect("the device's time");
    assert!(ms > 0.0 && ms < 10_000.0, "{ms}");
}

#[test]
fn the_probe_fails_on_answers_that_differ_and_the_next_backend_is_picked() {
    if metal().is_none() {
        return;
    }
    // Every device backend's kernels with one constant changed: each fails, and the CPU is picked.
    let backends = Backends::probe(test_settings(Settings {
        testing: Testing {
            kernel_fault: true,
            ..Testing::default()
        },
        ..Settings::default()
    }))
    .unwrap();
    let report = backends.report();
    let metal = report.backend(METAL).unwrap();
    assert_eq!(metal.state, BackendState::Failed);
    assert!(
        metal
            .reason
            .as_deref()
            .unwrap()
            .starts_with("answers differ from the CPU's"),
        "{:?}",
        metal.reason
    );
    assert!(metal.probe_ms.is_some() && metal.adapter.is_some());
    assert_eq!(report.picked.as_deref(), Some("cpu"));
    // The good kernels pass on the same device, before `wgpu`.
    let good = probed().report().backend(METAL).unwrap();
    assert_eq!(good.state, BackendState::Picked);
    eprintln!(
        "probe: {:.0} ms on {}, limits {:?}",
        good.probe_ms.unwrap(),
        good.adapter.as_deref().unwrap(),
        good.limits
    );
}

#[test]
fn a_mac_picks_metal_by_default_and_a_list_of_wgpu_forces_wgpu() {
    if metal().is_none() {
        return;
    }
    let report = probed().report();
    assert_eq!(report.picked.as_deref(), Some(METAL));
    assert_eq!(
        report.backend("cuda").unwrap().state,
        BackendState::NotBuilt
    );
    assert!(report.log[0].starts_with("IPIR+SP answers are made by the metal backend on "));
    assert!(report.log[0].ends_with("(setting cuda,metal,wgpu,cpu)"));
    if let Some(wgpu) = report
        .backend(WGPU)
        .filter(|_| ipir_sp_core::backends().contains(&WGPU))
    {
        assert_eq!(wgpu.state, BackendState::Usable, "{:?}", wgpu.reason);
    }
    let rows = 2048;
    let cells = cells(rows, RING, 811);
    let (call, _) = call_of(rows, 4, 810);
    let (table, _) = Table::build_placed(
        rows,
        1,
        blocks(rows, &cells),
        &probed().placement(None).unwrap(),
    )
    .unwrap();
    assert_eq!(table.respond(&call).unwrap().backend, METAL);
    // Forced: `metal` is not probed, and `wgpu` answers.
    let forced = Backends::probe(test_settings(Settings {
        order: Some(vec![WGPU.to_string()]),
        ..Settings::default()
    }))
    .unwrap();
    assert_eq!(
        forced.report().backend(METAL).unwrap().state,
        BackendState::NotListed
    );
    if forced.picked() == Some(WGPU) {
        let (table, _) = Table::build_placed(
            rows,
            1,
            blocks(rows, &cells),
            &forced.placement(None).unwrap(),
        )
        .unwrap();
        let answers = table.respond(&call).unwrap();
        assert_eq!(answers.backend, WGPU);
        assert!(answers.bytes == upstream_answers(&upstream(rows, &cells), &call));
    } else {
        assert!(!required(WGPU), "{}", forced.report().summary());
    }
}
