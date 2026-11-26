//! The `wgpu` backend on this machine's GPU: the first pass and the packing product against upstream's unrounded
//! values, a table cut into chunks, a table allocated for its capacity, a block set while calls run, calls at once,
//! the release, the negative controls, refusals, and every failure of the device ending on the CPU with the CPU's
//! bytes. Each test is skipped, with the reason, where `wgpu` did not pass its probe (a host without a GPU).

#![cfg(feature = "wgpu")]

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::gpu::{Fault, Layout, WgpuBackend, MATRIX_BYTES};
use ipir_sp_core::probe::{BackendState, Testing};
use ipir_sp_core::{AnswerBackend, Backends, CpuBackend, Run, Settings, Table};
use reinspiring::native_kernel::PreparedU16Query;
use std::sync::Arc;

/// The tests' `wgpu` backend, or `None` (printed) when it did not pass its probe here.
fn wgpu() -> Option<&'static Arc<WgpuBackend>> {
    let backend = probed().wgpu();
    if backend.is_none() {
        eprintln!(
            "skipped: the wgpu backend did not pass its probe here ({})",
            probed()
                .report()
                .backend("wgpu")
                .and_then(|b| b.reason.clone())
                .unwrap_or_default()
        );
    }
    backend
}

/// The backends of a process of its own, probed with `settings`; its `wgpu` must pass.
fn process(settings: Settings) -> Backends {
    let backends = Backends::probe(settings).unwrap();
    assert!(backends.wgpu().is_some(), "{}", backends.report().summary());
    backends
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
fn the_first_pass_and_the_packing_product_equal_upstreams_unrounded_values() {
    let Some(wgpu) = wgpu() else { return };
    let (rows, cols) = (4096, 2 * RING);
    let cells = cells(rows, cols, 301);
    let table = table_on("wgpu", rows, cols / RING, &cells);
    for count in [1, 32] {
        let (call, _) = call_of(rows, count, 300);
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
            wgpu.first_pass(&view, &requests).unwrap() == first_pass,
            "the first pass, a call of {count}"
        );
        assert!(
            wgpu.packing_product(&view, &requests).unwrap() == packing,
            "the packing product, a call of {count}"
        );
        assert!(
            wgpu.answer(&view, &requests).unwrap() == CpuBackend.answer(&view, &requests).unwrap(),
            "the unrounded sums, a call of {count}"
        );
    }
}

#[test]
fn a_table_cut_into_small_chunks_answers_the_same() {
    if wgpu().is_none() {
        return;
    }
    let backends = process(Settings {
        testing: Testing {
            chunk_bytes: Some(8 << 20),
            ..Testing::default()
        },
        ..Settings::default()
    });
    let (rows, cols) = (4096, 8192);
    let cells = cells(rows, cols, 311);
    let table = on(&backends, "wgpu", rows, cols / RING, &cells);
    assert_eq!(table.backend(), "wgpu");
    // Rows of 16 KiB in chunks of 8 MiB: 512 rows a chunk; one matrix a buffer.
    assert_eq!(
        backends.wgpu().unwrap().chunks(table.number()),
        Some((8, 4))
    );
    for count in [1, 32] {
        let (call, picked) = call_of(rows, count, 310);
        let answers = table.respond(&call).unwrap();
        assert_eq!(answers.backend, "wgpu");
        assert!(
            answers.bytes == cpu_answers(&table, &call),
            "a call of {count}"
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
fn a_table_allocated_for_its_capacity_answers_its_served_blocks() {
    let Some(wgpu) = wgpu() else { return };
    let rows = 2048;
    let mut all = cells(rows, 3 * RING, 321);
    let table = table_on("wgpu", rows, 6, &all[..2 * rows * RING]);
    let resident = rows as u64 * 6 * RING as u64 * 2 + 6 * MATRIX_BYTES;
    assert_eq!(table.info().device_bytes, resident);
    assert_eq!(wgpu.device_bytes(table.number()), resident);
    let check = |served: usize, all: &[u16]| {
        let (call, picked) = call_of(rows, 32, served as u64);
        let answers = table.respond(&call).unwrap();
        assert_eq!((answers.backend.as_str(), table.served()), ("wgpu", served));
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
        assert_eq!(
            table.info().device_bytes,
            resident,
            "one size from the build to the release"
        );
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

#[test]
fn a_block_set_while_calls_run_gives_the_answer_before_or_after_never_a_third() {
    if wgpu().is_none() {
        return;
    }
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 331);
    let table = table_on("wgpu", rows, 2, &cells);
    let (call, _) = call_of(rows, 8, 330);
    let before = cpu_answers(&table, &call);
    let record: Vec<u16> = (0..200).map(|i| 0x5000 + i).collect();
    let prepared = table
        .prepare_block(
            1,
            None,
            &[Run {
                row: 9,
                col: RING + 40,
                cells: &record,
            }],
        )
        .unwrap();
    let seen = std::thread::scope(|s| {
        let callers: Vec<_> = (0..4)
            .map(|_| {
                s.spawn(|| {
                    (0..8)
                        .map(|_| table.respond(&call).unwrap().bytes)
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        std::thread::sleep(std::time::Duration::from_millis(30));
        table.serve(&[prepared.id]).unwrap();
        callers
            .into_iter()
            .flat_map(|c| c.join().unwrap())
            .collect::<Vec<_>>()
    });
    let after = cpu_answers(&table, &call);
    assert_ne!(before, after);
    let (old, new) = (
        seen.iter().filter(|a| **a == before).count(),
        seen.iter().filter(|a| **a == after).count(),
    );
    assert_eq!(
        old + new,
        seen.len(),
        "every answer is the one before or the one after the block was set"
    );
    let last = table.respond(&call).unwrap();
    assert_eq!((last.backend.as_str(), last.bytes == after), ("wgpu", true));
    eprintln!("calls during the set: {old} before, {new} after");
}

#[test]
fn sixteen_calls_at_once_and_two_tables_at_once_give_the_cpus_bytes() {
    if wgpu().is_none() {
        return;
    }
    let rows = 4096;
    let (a_cells, b_cells) = (cells(rows, 2 * RING, 341), cells(rows, RING, 342));
    let a = table_on("wgpu", rows, 2, &a_cells);
    let b = table_on("wgpu", rows, 1, &b_cells);
    let calls: Vec<Vec<u8>> = (0..16)
        .map(|i| call_of(rows, 1 + i % 4 * 10, 340 + i as u64 * 50).0)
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
            assert_eq!(answers.backend, "wgpu");
            assert!(answers.bytes == cpu_answers(table, &calls[i]), "call {i}");
        }
    });
}

#[test]
fn a_release_returns_the_device_bytes() {
    if wgpu().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let wgpu = backends.wgpu().unwrap();
    assert_eq!(wgpu.total_device_bytes(), 0);
    let rows = 2048;
    let table = on(&backends, "wgpu", rows, 3, &cells(rows, RING, 351));
    let resident = Layout::new(rows, 3, 1 << 30, 1 << 30).unwrap().resident;
    assert_eq!(wgpu.total_device_bytes(), resident);
    let other = on(&backends, "wgpu", rows, 1, &cells(rows, RING, 352));
    assert!(wgpu.total_device_bytes() > resident);
    drop(other);
    assert_eq!(wgpu.total_device_bytes(), resident);
    drop(table);
    assert_eq!(wgpu.total_device_bytes(), 0);
}

#[test]
fn one_cell_changes_only_its_rows_decoding_and_one_word_only_its_requests_answer() {
    if wgpu().is_none() {
        return;
    }
    let rows = 2048;
    let mut cells = cells(rows, RING, 361);
    let table = table_on("wgpu", rows, 1, &cells);
    let (call, picked) = call_of(rows, 32, 360);
    let first = table.respond(&call).unwrap().bytes;
    assert!(first == cpu_answers(&table, &call));
    // One cell of row 1 changed and its block compiled again: request 1 decodes to the new cell, every other request
    // to its row as before.
    let (row, col) = (1, 1000);
    let value = cells[col * rows + row] ^ 0x8001;
    table.write(row, col, &[value]).unwrap();
    table.compile_block(0).unwrap();
    cells[col * rows + row] = value;
    let changed = table.respond(&call).unwrap().bytes;
    assert!(changed == cpu_answers(&table, &call));
    assert_decodes_picked(rows, &cells, &table.published_masks(), &changed, &picked);
    // One selection word of request 5 and one key word of request 7: only their answers change.
    let each = call.len() / 32;
    let answer = changed.len() / 32;
    let mut words = call.clone();
    words[5 * each + 27_684 + 100] ^= 0x04;
    words[7 * each + 36 + 2000] ^= 0x10;
    let edited = table.respond(&words).unwrap().bytes;
    assert!(edited == cpu_answers(&table, &words));
    let differ: Vec<usize> = (0..32)
        .filter(|&i| edited[i * answer..(i + 1) * answer] != changed[i * answer..(i + 1) * answer])
        .collect();
    assert_eq!(differ, [5, 7]);
}

#[test]
fn a_malformed_request_is_refused_alike_and_never_reaches_the_device() {
    if wgpu().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let rows = 2048;
    let cells = cells(rows, RING, 371);
    let cpu = on(&backends, "cpu", rows, 1, &cells);
    let gpu = on(&backends, "wgpu", rows, 1, &cells);
    assert_eq!(
        (cpu.backend().as_str(), gpu.backend().as_str()),
        ("cpu", "wgpu")
    );
    // The next call that reaches the device fails: none of the refused calls below may reach it.
    backends.wgpu().unwrap().inject(Fault::Call);
    let (call, _) = call_of(rows, 4, 370);
    let each = call.len() / 4;
    let mut magic = call.clone();
    magic[2 * each..2 * each + 4].copy_from_slice(b"RNQ1");
    let mut setup = call.clone();
    setup[2 * each + 4] ^= 1;
    for bad in [magic, setup, call[..call.len() - 1].to_vec(), Vec::new()] {
        let (a, b) = (
            cpu.respond(&bad).err().unwrap(),
            gpu.respond(&bad).err().unwrap(),
        );
        assert_eq!(a.kind(), ipir_sp_core::ErrorKind::Refused);
        assert_eq!((a.kind(), a.message()), (b.kind(), b.message()));
    }
    assert_eq!(gpu.backend(), "wgpu");
    let answers = gpu.respond(&call).unwrap();
    assert_eq!(
        answers.backend, "cpu",
        "the fault was still there for the first call that reached the device"
    );
    assert!(answers.bytes == cpu_answers(&cpu, &call));
}

/// Checks that `table` ended on the CPU with `reason` in its info, and answers with the CPU's bytes.
fn ends_on_the_cpu(table: &Table, rows: usize, cells: &[u16], reason: &str) {
    let info = table.info();
    assert_eq!(info.backend, "cpu");
    assert_eq!(info.device_bytes, 0);
    let why = info.backend_reason.unwrap_or_default();
    assert!(why.contains(reason), "{why}");
    let (call, picked) = call_of(rows, 32, 380);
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
    if wgpu().is_none() {
        return;
    }
    let rows = 2048;
    let cells = cells(rows, RING, 381);
    let (call, _) = call_of(rows, 32, 381);
    // At "open a table": the table is placed on the CPU at its build.
    let backends = process(Settings::default());
    let wgpu = backends.wgpu().unwrap();
    wgpu.inject(Fault::Open);
    let table = on(&backends, "wgpu", rows, 1, &cells);
    ends_on_the_cpu(
        &table,
        rows,
        &cells,
        "the wgpu backend did not take the table (out of memory",
    );
    // At "set block" and during a call: the call that meets the failure is answered by the CPU, correctly, with a
    // warning, and the table stays on the CPU; its device memory is freed.
    for (fault, reason) in [
        (Fault::SetBlock, "while block 0 was set"),
        (Fault::Call, "during a call"),
    ] {
        let backends = process(Settings::default());
        let wgpu = backends.wgpu().unwrap();
        wgpu.inject(fault);
        let table = on(&backends, "wgpu", rows, 1, &cells);
        assert_eq!(table.backend(), "wgpu");
        let answers = table.respond(&call).unwrap();
        assert_eq!(answers.backend, "cpu");
        assert_eq!(
            answers.bytes,
            upstream_answers(&upstream(rows, &cells), &call)
        );
        assert_eq!(answers.warnings.len(), 1, "{:?}", answers.warnings);
        assert!(answers.warnings[0]
            .starts_with("the wgpu backend failed to answer a call of 32 requests"));
        assert!(
            answers.warnings[0].contains(reason),
            "{}",
            answers.warnings[0]
        );
        assert_eq!(wgpu.total_device_bytes(), 0);
        ends_on_the_cpu(&table, rows, &cells, reason);
    }
}

#[test]
fn a_memory_budget_places_a_table_that_does_not_fit_on_the_cpu() {
    let Some(wgpu) = wgpu() else { return };
    let rows = 2048;
    let cells = cells(rows, RING, 391);
    let binding = wgpu
        .limits()
        .max_storage_buffer_binding_size
        .min(wgpu.limits().max_buffer_size)
        .min(1 << 30);
    let layout = Layout::new(rows, 1, binding, binding).unwrap();
    // Below the table's resident bytes; then holding them but not a call of 32's scratch; then both.
    for (budget, fits) in [
        (layout.resident - 1, false),
        (layout.resident + layout.scratch - 1, false),
        (layout.resident + layout.scratch, true),
    ] {
        let backends = process(Settings {
            memory_budget: Some(budget),
            ..Settings::default()
        });
        assert_eq!(backends.report().memory_budget, Some(budget));
        let table = on(&backends, "wgpu", rows, 1, &cells);
        if fits {
            assert_eq!(table.backend(), "wgpu");
            let (call, _) = call_of(rows, 32, 390);
            let answers = table.respond(&call).unwrap();
            assert_eq!(
                (answers.backend.as_str(), answers.warnings.len()),
                ("wgpu", 0)
            );
            assert!(answers.bytes == cpu_answers(&table, &call));
            // A second table does not fit beside it.
            let second = on(&backends, "wgpu", rows, 1, &cells);
            ends_on_the_cpu(&second, rows, &cells, "memory budget");
        } else {
            ends_on_the_cpu(&table, rows, &cells, "memory budget");
        }
    }
}

#[test]
fn the_probe_fails_on_answers_that_differ_and_the_cpu_is_picked() {
    if wgpu().is_none() {
        return;
    }
    let backends = Backends::probe(Settings {
        testing: Testing {
            kernel_fault: true,
            ..Testing::default()
        },
        ..Settings::default()
    })
    .unwrap();
    let report = backends.report();
    let wgpu = report.backend("wgpu").unwrap();
    assert_eq!(wgpu.state, BackendState::Failed);
    assert!(
        wgpu.reason
            .as_deref()
            .unwrap()
            .starts_with("answers differ from the CPU's"),
        "{:?}",
        wgpu.reason
    );
    assert!(wgpu.probe_ms.is_some() && wgpu.adapter.is_some());
    assert_eq!(report.picked.as_deref(), Some("cpu"));
    assert!(report.warnings.iter().any(|w| w.contains("answers differ")));
    // The good kernels pass on the same device.
    let good = probed().report().backend("wgpu").unwrap();
    assert_eq!(good.state, BackendState::Picked);
    eprintln!(
        "probe: {:.0} ms on {}",
        good.probe_ms.unwrap(),
        good.adapter.as_deref().unwrap()
    );
}
