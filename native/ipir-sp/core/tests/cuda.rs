//! The `cuda` backend on this host's NVIDIA card, through the hooks every device backend has: a call of 32 on the
//! smallest table first, then the first pass and the packing product against upstream's unrounded values, a table
//! allocated for its capacity, a changed block written and written back, calls at once, the copies' counts (and a step
//! compiled on the card installed in one submission), the time a call reports, the card and its memory in the report, a table larger than the card going to the next backend, the
//! default order and a forced `wgpu`, and every failure of the shared layer ending on the CPU (or the next listed
//! backend) with the CPU's bytes. Each test is skipped, with the reason, where `cuda` did not pass its probe (a build
//! without its feature, or a host without an NVIDIA card, its driver or a usable NVRTC), and fails there instead with
//! `UMBRADB_IPIR_SP_GPU_REQUIRED=1` on a build that has it.

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::device::{DeviceAnswerBackend, Fault, MATRIX_BYTES};
use ipir_sp_core::probe::{BackendState, Testing, CUDA, METAL, WGPU};
use ipir_sp_core::{AnswerBackend, Backends, CpuBackend, Settings, Table};
use reinspiring::native_kernel::PreparedU16Query;
use std::sync::Arc;

/// The tests' `cuda` backend, or `None` (printed) where it did not pass its probe.
fn cuda() -> Option<&'static Arc<dyn DeviceAnswerBackend>> {
    device_or_skip(CUDA)
}

/// The backends of a process of its own, probed with `settings` (and the environment's switches); its `cuda` must
/// pass.
fn process(settings: Settings) -> Backends {
    let backends = Backends::probe(test_settings(settings)).unwrap();
    assert!(
        backends.device(CUDA).is_some(),
        "{}",
        backends.report().summary()
    );
    backends
}

/// `backends`' `cuda` backend.
fn of(backends: &Backends) -> &Arc<dyn DeviceAnswerBackend> {
    backends.device(CUDA).unwrap()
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
    if cuda().is_none() {
        return;
    }
    let rows = 2048;
    let cells = cells(rows, RING, 701);
    let table = table_on(CUDA, rows, 1, &cells);
    for (count, n) in [(32, 700), (1, 710)] {
        let (call, picked) = call_of(rows, count, n);
        let answers = table.respond(&call).unwrap();
        assert_eq!(
            (answers.backend.as_str(), answers.count),
            (CUDA, count),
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
    let Some(cuda) = cuda() else { return };
    let (rows, cols) = (4096, 2 * RING);
    let cells = cells(rows, cols, 711);
    let table = table_on(CUDA, rows, cols / RING, &cells);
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
            cuda.first_pass(&view, &requests).unwrap() == first_pass,
            "the first pass, a call of {count}"
        );
        assert!(
            cuda.packing_product(&view, &requests).unwrap() == packing,
            "the packing product, a call of {count}"
        );
        assert!(
            cuda.answer(&view, &requests).unwrap() == CpuBackend.answer(&view, &requests).unwrap(),
            "the unrounded sums, a call of {count}"
        );
    }
}

#[test]
fn a_table_allocated_for_its_capacity_answers_its_served_blocks() {
    let Some(cuda) = cuda() else { return };
    let rows = 2048;
    let mut all = cells(rows, 3 * RING, 721);
    let table = table_on(CUDA, rows, 6, &all[..2 * rows * RING]);
    let resident = rows as u64 * 6 * RING as u64 * 2 + 6 * MATRIX_BYTES;
    assert_eq!(table.info().device_bytes, resident);
    assert_eq!(cuda.device_bytes(table.number()), resident);
    let check = |served: usize, all: &[u16]| {
        let (call, picked) = call_of(rows, 32, served as u64);
        let answers = table.respond(&call).unwrap();
        assert_eq!((answers.backend.as_str(), table.served()), (CUDA, served));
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
    if cuda().is_none() {
        return;
    }
    for rows in [2048, 4096] {
        let first = cells(rows, 3 * RING, 731);
        let table = table_on(CUDA, rows, 3, &first);
        let (call, picked) = call_of(rows, 32, 730);
        let before = table.respond(&call).unwrap();
        assert_eq!(before.backend, CUDA);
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
        assert_eq!((after.backend.as_str(), after.warnings.len()), (CUDA, 0));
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
        assert_eq!(back.backend, CUDA);
        assert!(back.bytes == before.bytes, "{rows} rows: written back");
    }
}

#[test]
fn sixteen_calls_at_once_and_two_tables_at_once_give_the_cpus_bytes() {
    if cuda().is_none() {
        return;
    }
    let rows = 4096;
    let (a_cells, b_cells) = (cells(rows, 2 * RING, 741), cells(rows, RING, 742));
    let a = table_on(CUDA, rows, 2, &a_cells);
    let b = table_on(CUDA, rows, 1, &b_cells);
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
            assert_eq!(answers.backend, CUDA);
            assert!(answers.bytes == cpu_answers(table, &calls[i]), "call {i}");
        }
    });
}

#[test]
fn a_build_reaches_the_device_a_block_at_a_time_and_a_step_in_one_submission() {
    if cuda().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let cuda = of(&backends);
    // The blocks compiled on the CPU, so that each reaches the card as a copy from the host.
    cuda.compile_on_cpu(true);
    let rows = 2048;
    let first = cells(rows, 2 * RING, 751);
    let table = on(&backends, CUDA, rows, 4, &first);
    let (call, picked) = call_of(rows, 32, 750);
    assert_eq!(table.respond(&call).unwrap().backend, CUDA);
    let before = cuda.upload_counts();
    assert_eq!(
        (before.copies, before.submissions, before.blocks),
        (1, 2, 2),
        "the build's two blocks, in one copy of one submission a block"
    );
    // While the copies are held, a step of three blocks (two replaced, one added) is served: it returns at once.
    cuda.hold_uploads(true);
    let fresh = cells(rows, 3 * RING, 752);
    let served = serve_step(&table, rows, &fresh);
    assert_eq!((served.served, served.warnings.len()), (3, 0));
    assert_eq!(cuda.upload_counts(), before);
    // The next call copies the step itself: one copy, one submission, the three blocks.
    let answers = table.respond(&call).unwrap();
    cuda.hold_uploads(false);
    assert_eq!(
        (answers.backend.as_str(), answers.warnings.len()),
        (CUDA, 0)
    );
    assert!(answers.bytes == upstream_answers(&upstream(rows, &fresh), &call));
    assert_decodes_picked(
        rows,
        &fresh,
        &table.published_masks(),
        &answers.bytes,
        &picked,
    );
    let after = cuda.upload_counts();
    assert_eq!(
        (
            after.copies - before.copies,
            after.submissions - before.submissions,
            after.blocks - before.blocks
        ),
        (1, 1, 3)
    );
    // The same step with its blocks compiled on the card: the call installs the three from their copies there, in one
    // submission, and copies nothing from the host.
    cuda.compile_on_cpu(false);
    cuda.hold_uploads(true);
    let compiled = cuda.compile_counts();
    let again = cells(rows, 3 * RING, 753);
    let served = serve_step(&table, rows, &again);
    assert_eq!((served.served, served.warnings.len()), (3, 0));
    assert_eq!(cuda.compile_counts().compiled - compiled.compiled, 3);
    let answers = table.respond(&call).unwrap();
    cuda.hold_uploads(false);
    assert_eq!(
        (answers.backend.as_str(), answers.warnings.len()),
        (CUDA, 0)
    );
    assert!(answers.bytes == upstream_answers(&upstream(rows, &again), &call));
    let counts = cuda.compile_counts();
    assert_eq!(
        (
            counts.installed - compiled.installed,
            counts.submissions - compiled.submissions
        ),
        (3, 1)
    );
    assert_eq!(cuda.upload_counts(), after);
    assert_eq!(cuda.building_bytes(), 0);
}

#[test]
fn a_release_returns_the_device_bytes() {
    if cuda().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let cuda = of(&backends);
    assert_eq!(cuda.total_device_bytes(), 0);
    let rows = 2048;
    let table = on(&backends, CUDA, rows, 3, &cells(rows, RING, 761));
    let resident = rows as u64 * 3 * RING as u64 * 2 + 3 * MATRIX_BYTES;
    assert_eq!(cuda.total_device_bytes(), resident);
    let other = on(&backends, CUDA, rows, 1, &cells(rows, RING, 762));
    assert!(cuda.total_device_bytes() > resident);
    drop(other);
    assert_eq!(cuda.total_device_bytes(), resident);
    drop(table);
    assert_eq!(cuda.total_device_bytes(), 0);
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
    if cuda().is_none() {
        return;
    }
    let rows = 2048;
    let cells = cells(rows, RING, 781);
    let (call, _) = call_of(rows, 32, 781);
    // At "open a table": placed on the CPU at its build (the placement named `cuda` and what follows it, `wgpu`
    // apart: the setting below lists `cuda` and the CPU).
    let only = Settings {
        order: Some(vec![CUDA.to_string(), "cpu".to_string()]),
        ..Settings::default()
    };
    let backends = process(only.clone());
    of(&backends).inject(Fault::Open);
    let table = on(&backends, CUDA, rows, 1, &cells);
    ends_on_the_cpu(
        &table,
        rows,
        &cells,
        "the cuda backend did not take the table (out of memory",
    );
    // At "set block" and during a call: the call that meets the failure is answered by the CPU, with a warning, and
    // the table stays on the CPU; its device memory is freed.
    for (fault, reason) in [
        (Fault::SetBlock, "while block 0 was set"),
        (Fault::Call, "during a call"),
    ] {
        let backends = process(only.clone());
        let cuda = of(&backends);
        cuda.inject(fault);
        let table = on(&backends, CUDA, rows, 1, &cells);
        assert_eq!(table.backend(), CUDA);
        let answers = table.respond(&call).unwrap();
        assert_eq!(answers.backend, "cpu");
        assert_eq!(
            answers.bytes,
            upstream_answers(&upstream(rows, &cells), &call)
        );
        assert_eq!(answers.warnings.len(), 1, "{:?}", answers.warnings);
        assert!(answers.warnings[0]
            .starts_with("the cuda backend failed to answer a call of 32 requests"));
        assert!(
            answers.warnings[0].contains(reason),
            "{}",
            answers.warnings[0]
        );
        assert_eq!(cuda.total_device_bytes(), 0);
        ends_on_the_cpu(&table, rows, &cells, reason);
    }
}

#[test]
fn a_memory_budget_places_a_table_that_does_not_fit_on_the_next_backend() {
    if cuda().is_none() {
        return;
    }
    let rows = 2048;
    let cells = cells(rows, RING, 791);
    let resident = rows as u64 * RING as u64 * 2 + MATRIX_BYTES;
    // Below the table's resident bytes: placed on the next listed backend, here the CPU.
    let backends = process(Settings {
        order: Some(vec![CUDA.to_string(), "cpu".to_string()]),
        memory_budget: Some(resident - 1),
        ..Settings::default()
    });
    let table = on(&backends, CUDA, rows, 1, &cells);
    ends_on_the_cpu(&table, rows, &cells, "memory budget");
    // A budget that holds it and a call of 32's scratch (14 MiB here): on the device, and a second table does not
    // fit beside it.
    let backends = process(Settings {
        order: Some(vec![CUDA.to_string(), "cpu".to_string()]),
        memory_budget: Some(resident + (32 << 20)),
        ..Settings::default()
    });
    let table = on(&backends, CUDA, rows, 1, &cells);
    assert_eq!(table.backend(), CUDA);
    let (call, _) = call_of(rows, 32, 790);
    let answers = table.respond(&call).unwrap();
    assert_eq!(
        (answers.backend.as_str(), answers.warnings.len()),
        (CUDA, 0)
    );
    assert!(answers.bytes == cpu_answers(&table, &call));
    let second = on(&backends, CUDA, rows, 1, &cells);
    ends_on_the_cpu(&second, rows, &cells, "memory budget");
}

/// The card's total memory, as the probe reports it (`limits.max_buffer_size`: CUDA limits a buffer by the card alone).
fn card_bytes() -> u64 {
    probed()
        .report()
        .backend(CUDA)
        .and_then(|b| b.limits)
        .expect("the cuda backend reports its limits")
        .max_buffer_size
}

#[test]
fn a_table_larger_than_the_card_goes_to_the_next_backend_without_touching_the_card() {
    if cuda().is_none() {
        return;
    }
    // The fewest column blocks of 2,048 rows whose cells and matrices alone pass the card's memory (40 MiB a block):
    // refused from the footprint, before anything is allocated, so the card other work uses is not filled.
    let (rows, total) = (2048, card_bytes());
    let per_block = (rows * RING * 2) as u64 + MATRIX_BYTES;
    let capacity = (total / per_block + 1) as usize;
    let backends = process(Settings {
        order: Some(vec![CUDA.to_string(), "cpu".to_string()]),
        ..Settings::default()
    });
    let cuda = of(&backends);
    let refused = cuda
        .open(u64::MAX - 1, rows, capacity)
        .expect_err("a table larger than the card");
    let want = format!("a table of {rows} rows for {capacity} column blocks needs ");
    assert!(
        refused.0.starts_with(&want)
            && refused
                .0
                .contains(&format!("more than the card's {} MiB", total >> 20)),
        "{refused}"
    );
    assert_eq!(cuda.total_device_bytes(), 0);
    // A table of that capacity serving one block: the CPU takes it, with the reason, and answers with the CPU's bytes.
    let cells = cells(rows, RING, 795);
    let table = on(&backends, CUDA, rows, capacity, &cells);
    ends_on_the_cpu(
        &table,
        rows,
        &cells,
        &format!("the cuda backend did not take the table ({want}"),
    );
    assert_eq!(cuda.total_device_bytes(), 0);
    // One block fewer than that still fits the card's total: the footprint takes it (the allocation would decide).
    let fits = capacity.saturating_sub(8).max(1);
    let footprint = (rows * fits * RING * 2) as u64 + fits as u64 * MATRIX_BYTES;
    assert!(footprint < total, "{footprint} of {total}");
    eprintln!(
        "the card has {} MiB: a table of {rows} rows for {capacity} blocks is refused ({})",
        total >> 20,
        refused.0
    );
}

/// The backend's own hooks (the card's memory now) exist in a build with its feature only.
#[cfg(feature = "cuda")]
#[test]
fn the_report_names_the_card_with_its_memory_and_the_libraries_releases() {
    if cuda().is_none() {
        return;
    }
    let report = probed().report();
    let entry = report.backend(CUDA).unwrap();
    let adapter = entry.adapter.as_deref().unwrap();
    let total = card_bytes();
    for part in [
        ", compute ",
        " MiB (",
        " MiB free), CUDA ",
        " driver, NVRTC ",
    ] {
        assert!(adapter.contains(part), "{adapter}");
    }
    assert!(
        adapter.contains(&format!(", {} MiB (", total >> 20)),
        "{adapter}"
    );
    let limits = entry.limits.unwrap();
    assert!(
        total >= 1 << 30 && limits.max_storage_buffer_binding_size == total && limits.timestamps
    );
    let own = probed().cuda().expect("the cuda backend as its own type");
    let (free, now) = own.memory().unwrap();
    assert!(now == total && free <= total, "{free} of {now}");
    assert!(own
        .adapter()
        .starts_with(adapter.split(" MiB (").next().unwrap()));
    eprintln!(
        "cuda: {adapter}; probed in {:.0} ms; {} MiB free now",
        entry.probe_ms.unwrap(),
        free >> 20
    );
}

#[test]
fn with_timing_on_a_call_reports_the_devices_time() {
    if cuda().is_none() {
        return;
    }
    let backends = process(Settings {
        timing: true,
        ..Settings::default()
    });
    let rows = 4096;
    let cells = cells(rows, 2 * RING, 801);
    let table = on(&backends, CUDA, rows, 2, &cells);
    let (call, _) = call_of(rows, 32, 800);
    let answers = table.respond(&call).unwrap();
    assert_eq!(answers.backend, CUDA);
    assert!(answers.bytes == cpu_answers(&table, &call));
    let ms = answers.device_ms.expect("the device's time");
    assert!(ms > 0.0 && ms < 10_000.0, "{ms}");
}

#[test]
fn the_probe_fails_on_answers_that_differ_and_the_next_backend_is_picked() {
    if cuda().is_none() {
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
    let cuda = report.backend(CUDA).unwrap();
    assert_eq!(cuda.state, BackendState::Failed);
    assert!(
        cuda.reason
            .as_deref()
            .unwrap()
            .starts_with("answers differ from the CPU's"),
        "{:?}",
        cuda.reason
    );
    assert!(cuda.probe_ms.is_some() && cuda.adapter.is_some());
    assert_eq!(report.picked.as_deref(), Some("cpu"));
    // The good kernels pass on the same device, first of the default order.
    let good = probed().report().backend(CUDA).unwrap();
    assert_eq!(good.state, BackendState::Picked);
    eprintln!(
        "probe: {:.0} ms on {}, limits {:?}",
        good.probe_ms.unwrap(),
        good.adapter.as_deref().unwrap(),
        good.limits
    );
}

#[test]
fn an_nvidia_host_picks_cuda_by_default_and_a_list_of_wgpu_forces_wgpu() {
    if cuda().is_none() {
        return;
    }
    let report = probed().report();
    assert_eq!(report.picked.as_deref(), Some(CUDA));
    if !ipir_sp_core::backends().contains(&METAL) {
        assert_eq!(report.backend(METAL).unwrap().state, BackendState::NotBuilt);
    }
    assert!(report.log[0].starts_with("IPIR+SP answers are made by the cuda backend on "));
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
    assert_eq!(table.respond(&call).unwrap().backend, CUDA);
    // Forced: `cuda` is not probed, and `wgpu` answers. Within a budget of 256 MiB, so that the probe's largest buffer
    // fits beside what the tests running beside this one hold on the card (their builds compile there, several blocks
    // at once).
    let forced = Backends::probe(test_settings(Settings {
        order: Some(vec![WGPU.to_string()]),
        memory_budget: Some(256 << 20),
        ..Settings::default()
    }))
    .unwrap();
    assert_eq!(
        forced.report().backend(CUDA).unwrap().state,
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
