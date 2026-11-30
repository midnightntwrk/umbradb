//! The `wgpu` backend on this machine's GPU: the first pass and the packing product against upstream's unrounded
//! values, a table cut into chunks, a table allocated for its capacity, a block set while calls run, calls at once,
//! the release, the negative controls, refusals, and every failure of the device ending on the CPU with the CPU's
//! bytes. Each test is skipped, with the reason, where `wgpu` did not pass its probe (a host without a GPU), and fails
//! there instead with `UMBRADB_IPIR_SP_GPU_REQUIRED=1` (the workflow's job on a software adapter sets it, with
//! `UMBRADB_IPIR_SP_ALLOW_SOFTWARE_GPU=1`).

#![cfg(feature = "wgpu")]

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::device::{Fault, MATRIX_BYTES};
use ipir_sp_core::gpu::{Layout, WgpuBackend};
use ipir_sp_core::probe::{BackendState, Testing};
use ipir_sp_core::{AnswerBackend, Backends, CpuBackend, Run, Settings, Table};
use reinspiring::native_kernel::PreparedU16Query;
use std::sync::Arc;

/// The tests' `wgpu` backend, or `None` (printed) when it did not pass its probe here; a failure instead where a GPU is
/// required (`UMBRADB_IPIR_SP_GPU_REQUIRED`).
fn wgpu() -> Option<&'static Arc<WgpuBackend>> {
    gpu_or_skip()
}

/// The backends of a process of its own, probed with `settings` (and the environment's switches); its `wgpu` must
/// pass.
fn process(settings: Settings) -> Backends {
    let backends = Backends::probe(test_settings(settings)).unwrap();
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
    let backends = process(Settings::default());
    let wgpu = backends.wgpu().unwrap();
    let rows = 2048;
    let cells = cells(rows, 2 * RING, 331);
    let table = on(&backends, "wgpu", rows, 2, &cells);
    let (call, _) = call_of(rows, 8, 330);
    // The device holds the build's blocks (the first call copies them, if the copy thread has not), so the calls
    // made below are made against blocks the device holds.
    assert_eq!(table.respond(&call).unwrap().backend, "wgpu");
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
    // Sixteen calls made, then the block set while they wait (its copy held), then sixteen more: the set lands while
    // calls on both sides of it are in flight.
    wgpu.hold_uploads(true);
    let made_before: Vec<_> = (0..16).map(|_| table.ask(8)).collect();
    table.serve(&[prepared.id]).unwrap();
    let made_after: Vec<_> = (0..16).map(|_| table.ask(8)).collect();
    let after = cpu_answers(&table, &call);
    assert_ne!(before, after);
    // Four threads, as the threads for device calls take the calls: each its share, in the order they were made.
    let mut shares: Vec<Vec<(bool, ipir_sp_core::AskedCall)>> =
        (0..4).map(|_| Vec::new()).collect();
    for (i, asked) in made_before.into_iter().enumerate() {
        shares[i % 4].push((false, asked));
    }
    for (i, asked) in made_after.into_iter().enumerate() {
        shares[i % 4].push((true, asked));
    }
    let seen: Vec<(bool, String, Vec<u8>)> = std::thread::scope(|s| {
        let callers: Vec<_> = shares
            .into_iter()
            .map(|share| {
                let (table, call) = (&table, &call);
                s.spawn(move || {
                    share
                        .into_iter()
                        .map(|(made_after, asked)| {
                            let answers = table.respond_at(asked.snapshot(), call).unwrap();
                            (made_after, answers.backend, answers.bytes)
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        callers
            .into_iter()
            .flat_map(|c| c.join().unwrap())
            .collect()
    });
    wgpu.hold_uploads(false);
    for (made_after, backend, bytes) in &seen {
        assert_eq!(backend, "wgpu");
        assert!(
            *bytes
                == if *made_after {
                    after.clone()
                } else {
                    before.clone()
                },
            "a call made {} the set has the answer of {} it",
            if *made_after { "after" } else { "before" },
            if *made_after { "after" } else { "before" }
        );
    }
    assert_eq!(seen.len(), 32);
    let last = table.respond(&call).unwrap();
    assert_eq!((last.backend.as_str(), last.bytes == after), ("wgpu", true));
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
fn a_staging_buffer_the_device_refuses_fails_the_copy_with_the_devices_words_and_the_cpu_answers() {
    if wgpu().is_none() {
        return;
    }
    // A device that refuses buffers above 48 MiB, with tables cut into chunks of 32 MiB: a table of 16,384 rows gets its
    // chunks, and the device itself refuses the 64 MiB that stage a block's cells for the copy.
    let limit: u64 = 48 << 20;
    let backends = process(Settings {
        testing: Testing {
            chunk_bytes: Some(32 << 20),
            device_buffer_bytes: Some(limit),
            ..Testing::default()
        },
        ..Settings::default()
    });
    let rows = 16_384;
    let cells = cells(rows, RING, 421);
    let table = on(&backends, "wgpu", rows, 1, &cells);
    assert_eq!(table.backend(), "wgpu");
    let (call, picked) = call_of(rows, 4, 420);
    let answers = table.respond(&call).unwrap();
    assert_eq!(answers.backend, "cpu");
    assert!(answers.bytes == upstream_answers(&upstream(rows, &cells), &call));
    assert_decodes_picked(
        rows,
        &cells,
        &table.published_masks(),
        &answers.bytes,
        &picked,
    );
    let warning = answers.warnings.join("; ");
    assert!(
        warning.starts_with("the wgpu backend failed to answer a call of 4 requests"),
        "{warning}"
    );
    // The device's own refusal, with its limit, not a panic.
    assert!(warning.contains(&limit.to_string()), "{warning}");
    assert!(!warning.contains("panicked"), "{warning}");
    let why = table.info().backend_reason.unwrap_or_default();
    assert!(
        why.contains(&limit.to_string()) && !why.contains("panicked"),
        "{why}"
    );
    assert_eq!(backends.wgpu().unwrap().total_device_bytes(), 0);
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
    let backends = Backends::probe(test_settings(Settings {
        testing: Testing {
            kernel_fault: true,
            ..Testing::default()
        },
        ..Settings::default()
    }))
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
    // The good kernels pass on the same device (picked, or usable after a native backend: `metal` on a Mac, `cuda` on
    // an NVIDIA host).
    let good = probed().report().backend("wgpu").unwrap();
    assert!(
        matches!(good.state, BackendState::Picked | BackendState::Usable),
        "{:?}",
        good.state
    );
    eprintln!(
        "probe: {:.0} ms on {}",
        good.probe_ms.unwrap(),
        good.adapter.as_deref().unwrap()
    );
}

/// Prepares the blocks `0..count` of `table` from `cells` (`rows × RING` each, end to end) and serves them together.
fn serve_step(table: &Table, rows: usize, cells: &[u16]) -> ipir_sp_core::ServedSet {
    let ids: Vec<u64> = cells
        .chunks_exact(rows * RING)
        .enumerate()
        .map(|(block, cells)| table.prepare_block(block, Some(cells), &[]).unwrap().id)
        .collect();
    table.serve(&ids).unwrap()
}

#[test]
fn a_build_reaches_the_device_a_block_at_a_time_and_a_step_in_one_submission() {
    if wgpu().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let wgpu = backends.wgpu().unwrap();
    // The blocks compiled on the CPU, so that each reaches the GPU as a copy from the host. (Blocks the GPU compiled, a
    // build's too, are installed instead: `gpu_build.rs`.)
    wgpu.compile_on_cpu(true);
    let rows = 2048;
    let first = cells(rows, 2 * RING, 391);
    let table = on(&backends, "wgpu", rows, 4, &first);
    let (call, picked) = call_of(rows, 32, 390);
    assert_eq!(table.respond(&call).unwrap().backend, "wgpu");
    let before = wgpu.upload_counts();
    assert_eq!(
        (before.copies, before.submissions, before.blocks),
        (1, 2, 2),
        "the build's two blocks, in one copy of one submission a block"
    );
    // While the copies are held, a step of three blocks (two replaced, one added) is served: it returns at once.
    wgpu.hold_uploads(true);
    let fresh = cells(rows, 3 * RING, 392);
    let served = serve_step(&table, rows, &fresh);
    assert_eq!((served.served, served.warnings.len()), (3, 0));
    assert_eq!(
        wgpu.upload_counts(),
        before,
        "nothing was copied while the copies were held"
    );
    // The next call copies the step itself: one copy, one submission, the three blocks.
    let answers = table.respond(&call).unwrap();
    wgpu.hold_uploads(false);
    wgpu.compile_on_cpu(false);
    assert_eq!(
        (answers.backend.as_str(), answers.warnings.len()),
        ("wgpu", 0)
    );
    assert!(answers.bytes == upstream_answers(&upstream(rows, &fresh), &call));
    assert_decodes_picked(
        rows,
        &fresh,
        &table.published_masks(),
        &answers.bytes,
        &picked,
    );
    let after = wgpu.upload_counts();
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
fn a_device_answer_is_made_at_the_generation_of_the_blocks_it_was_asked_against() {
    if wgpu().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let wgpu = backends.wgpu().unwrap();
    let rows = 2048;
    let old_cells = cells(rows, 2 * RING, 401);
    let table = on(&backends, "wgpu", rows, 2, &old_cells);
    let (call, picked) = call_of(rows, 4, 400);
    assert_eq!(table.respond(&call).unwrap().backend, "wgpu");
    let old = table.snapshot();
    wgpu.hold_uploads(true);
    let new_cells = cells(rows, 2 * RING, 402);
    let served = serve_step(&table, rows, &new_cells);
    assert_eq!(served.generation, old.generation() + 1);
    // The device still holds the old blocks: it answers a call asked against them, at their generation.
    let at_old = table.respond_at(&old, &call).unwrap();
    assert_eq!(
        (at_old.backend.as_str(), at_old.generation),
        ("wgpu", old.generation())
    );
    assert!(at_old.bytes == upstream_answers(&upstream(rows, &old_cells), &call));
    assert_decodes_picked(
        rows,
        &old_cells,
        &old.published_masks(),
        &at_old.bytes,
        &picked,
    );
    // A call asked now copies the step first, and its answer is the new generation's.
    let new = table.snapshot();
    let at_new = table.respond_at(&new, &call).unwrap();
    wgpu.hold_uploads(false);
    assert_eq!(
        (at_new.backend.as_str(), at_new.generation),
        ("wgpu", served.generation)
    );
    assert!(at_new.bytes == upstream_answers(&upstream(rows, &new_cells), &call));
    assert_decodes_picked(
        rows,
        &new_cells,
        &new.published_masks(),
        &at_new.bytes,
        &picked,
    );
    // The old blocks again: the device holds them no more, so the CPU answers, still at their generation.
    let again = table.respond_at(&old, &call).unwrap();
    assert_eq!(
        (
            again.backend.as_str(),
            again.generation,
            again.warnings.len()
        ),
        ("cpu", old.generation(), 0)
    );
    assert!(again.bytes == at_old.bytes);
}

#[test]
fn calls_made_against_the_blocks_the_device_holds_are_answered_there_across_a_step() {
    if wgpu().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let wgpu = backends.wgpu().unwrap();
    let rows = 2048;
    let old_cells = cells(rows, 2 * RING, 461);
    let table = on(&backends, "wgpu", rows, 2, &old_cells);
    let (call, picked) = call_of(rows, 4, 460);
    assert_eq!(table.respond(&call).unwrap().backend, "wgpu");
    let generation = table.generation();
    // Six calls made against the blocks the device holds, not answered yet (as calls queued for the device threads).
    let queued: Vec<_> = (0..6).map(|_| table.ask(4)).collect();
    assert!(queued.iter().all(|asked| asked.on_device()));
    let copies = wgpu.upload_counts();
    // A step, compiled on the CPU: its copy waits for the six calls. (Blocks the GPU compiled are installed instead,
    // after the calls the same way: `gpu_build.rs`.)
    wgpu.compile_on_cpu(true);
    let new_cells = cells(rows, 2 * RING, 462);
    let served = serve_step(&table, rows, &new_cells);
    wgpu.compile_on_cpu(false);
    let later = table.ask(4);
    assert!(
        later.on_device(),
        "a call after the step is the device's too"
    );
    let old_expected = upstream_answers(&upstream(rows, &old_cells), &call);
    for asked in &queued {
        let answers = table.respond_at(asked.snapshot(), &call).unwrap();
        assert_eq!(
            (answers.backend.as_str(), answers.generation),
            ("wgpu", generation),
            "{:?}",
            answers.warnings
        );
        assert!(answers.bytes == old_expected);
    }
    assert_eq!(
        wgpu.upload_counts(),
        copies,
        "the step was not copied while calls made against the device's blocks waited"
    );
    drop(queued);
    let answers = table.respond_at(later.snapshot(), &call).unwrap();
    assert_eq!(
        (answers.backend.as_str(), answers.generation),
        ("wgpu", served.generation)
    );
    assert!(answers.bytes == upstream_answers(&upstream(rows, &new_cells), &call));
    assert_decodes_picked(
        rows,
        &new_cells,
        &table.published_masks(),
        &answers.bytes,
        &picked,
    );
    drop(later);
    assert_eq!(wgpu.upload_counts().copies, copies.copies + 1);
}

#[test]
fn a_table_whose_device_failed_is_placed_on_it_again_at_its_next_step() {
    if wgpu().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let wgpu = backends.wgpu().unwrap();
    let rows = 2048;
    let first = cells(rows, 2 * RING, 481);
    let table = on(&backends, "wgpu", rows, 2, &first);
    let resident = table.info().device_bytes;
    let (call, picked) = call_of(rows, 4, 480);
    wgpu.inject(Fault::Call);
    let failed = table.respond(&call).unwrap();
    assert_eq!(failed.backend, "cpu");
    assert!(
        failed
            .placement
            .as_deref()
            .is_some_and(|p| p.ends_with("placed on the wgpu backend again (try 1 of 3)")),
        "{:?}",
        failed.placement
    );
    assert_eq!(wgpu.total_device_bytes(), 0);
    // Its next step: the table's next call places it on the device again, which answers it.
    let fresh = cells(rows, 2 * RING, 482);
    serve_step(&table, rows, &fresh);
    let again = table.respond(&call).unwrap();
    assert_eq!(
        (again.backend.as_str(), again.placement.as_deref()),
        (
            "wgpu",
            Some("the wgpu backend answers this table again (try 1 of 3 since it failed)")
        )
    );
    assert!(again.warnings.is_empty(), "{:?}", again.warnings);
    assert!(again.bytes == upstream_answers(&upstream(rows, &fresh), &call));
    assert_decodes_picked(
        rows,
        &fresh,
        &table.published_masks(),
        &again.bytes,
        &picked,
    );
    let info = table.info();
    assert_eq!(
        (
            info.backend.as_str(),
            info.device_bytes,
            info.backend_reason
        ),
        ("wgpu", resident, None)
    );
}

#[test]
fn an_error_the_device_reports_outside_a_scope_fails_only_the_table_whose_work_raised_it() {
    if wgpu().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let wgpu = backends.wgpu().unwrap();
    let rows = 2048;
    let cells = cells(rows, RING, 491);
    let a = on(&backends, "wgpu", rows, 1, &cells);
    let b = on(&backends, "wgpu", rows, 1, &cells);
    let (call, _) = call_of(rows, 4, 490);
    let expected = upstream_answers(&upstream(rows, &cells), &call);
    // Raised while working for A, read first by B's call: it is A's.
    wgpu.provoke_uncaptured_error(Some(a.number()));
    let answers = b.respond(&call).unwrap();
    assert_eq!(
        (answers.backend.as_str(), answers.warnings.len()),
        ("wgpu", 0)
    );
    let answers = a.respond(&call).unwrap();
    assert_eq!(answers.backend, "cpu");
    assert!(answers.bytes == expected);
    assert!(
        answers.warnings[0].contains("the device reported"),
        "{:?}",
        answers.warnings
    );
    assert_eq!(b.info().backend, "wgpu");
    // Raised outside any table's work: it fails no table, and the backends' report says it.
    wgpu.provoke_uncaptured_error(None);
    let answers = b.respond(&call).unwrap();
    assert_eq!(
        (answers.backend.as_str(), answers.warnings.len()),
        ("wgpu", 0)
    );
    assert!(answers.bytes == expected);
    let log = backends.report_now().log.join("\n");
    assert!(
        log.contains("reported an error outside any table's work, which failed no table"),
        "{log}"
    );
}

#[test]
fn the_copy_thread_runs_at_the_process_priority_when_a_build_thread_starts_it() {
    use ipir_sp_core::pools::{self, Pool};
    if wgpu().is_none() {
        return;
    }
    // As the add-on does when it is loaded: the thread that starts threads, at the process's priority.
    pools::make_thread_starter();
    let backends = process(Settings::default());
    let wgpu = backends.wgpu().unwrap();
    let rows = 2048;
    let cells = cells(rows, RING, 501);
    let placement = backends.placement(Some("wgpu")).unwrap();
    let parts = blocks(rows, &cells);
    let (sent, received) = std::sync::mpsc::channel();
    // Built on a thread of the build pool, which tells the device of the table and so starts its copy thread.
    pools::spawn_build(
        Pool::Build,
        move || Table::build_placed(rows, 1, parts, &placement).map(|(table, _)| table),
        move |built| sent.send(built).unwrap(),
    )
    .unwrap();
    let table = received
        .recv_timeout(std::time::Duration::from_secs(300))
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(table.info().pool, Pool::Build);
    let (call, _) = call_of(rows, 1, 500);
    assert_eq!(table.respond(&call).unwrap().backend, "wgpu");
    let started = std::time::Instant::now();
    let copy = loop {
        if let Some(priority) = wgpu.upload_thread_priority() {
            break priority;
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(60));
        std::thread::sleep(std::time::Duration::from_millis(1));
    };
    let build = pools::status().unwrap()[1].priority.clone();
    eprintln!("the copy thread: {copy}; the build pool: {build}");
    if cfg!(target_os = "macos") {
        // The build pool's threads are of the utility class, the copy thread of the process's default class.
        assert_eq!(copy.to_string(), "qos default");
        assert_ne!(
            copy.to_string(),
            build,
            "the copy thread ran at the build pool's priority"
        );
    }
    if cfg!(target_os = "linux") {
        let process = pools::thread_priority();
        assert_eq!(copy, process, "the copy thread at the process's nice value");
        // The build pool is lowered to nice BUILD_NICE, and left at the process's value when that is higher already: in
        // a process that starts at BUILD_NICE or more (a scheduler that renices user processes does that), the copy
        // thread and the build pool then hold the same value.
        let ipir_sp_core::Priority::Nice(nice) = process else {
            panic!("the process's nice value: {process}");
        };
        assert_eq!(
            build,
            format!("nice {}", nice.max(pools::BUILD_NICE)),
            "the build pool's nice value"
        );
        if nice < pools::BUILD_NICE {
            assert_ne!(
                copy.to_string(),
                build,
                "the copy thread ran at the build pool's priority"
            );
        }
    }
}

#[test]
fn a_call_the_cpu_will_answer_is_not_queued_for_the_device() {
    if wgpu().is_none() {
        return;
    }
    let rows = 2048;
    let cells = cells(rows, RING, 471);
    // A table whose device failed: its next call is the CPU's, queued for the CPU's pool.
    let backends = process(Settings::default());
    let table = on(&backends, "wgpu", rows, 1, &cells);
    backends.wgpu().unwrap().inject(Fault::Call);
    let (call, _) = call_of(rows, 4, 472);
    assert_eq!(table.respond(&call).unwrap().backend, "cpu");
    assert!(!table.ask(4).on_device());
    // A call made against blocks the device will never hold (a step since, copied): the CPU's.
    let backends = process(Settings::default());
    let table = on(&backends, "wgpu", rows, 1, &cells);
    let old = table.snapshot();
    serve_step(&table, rows, &self::cells(rows, RING, 473));
    assert_eq!(table.respond(&call).unwrap().backend, "wgpu");
    let answers = table.respond_at(&old, &call).unwrap();
    assert_eq!(
        (answers.backend.as_str(), answers.generation),
        ("cpu", old.generation())
    );
}

#[test]
fn a_failure_while_a_step_is_copied_moves_the_table_to_the_cpu_and_every_answer_says_so() {
    if wgpu().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let wgpu = backends.wgpu().unwrap();
    let rows = 2048;
    let first = cells(rows, 2 * RING, 411);
    let table = on(&backends, "wgpu", rows, 2, &first);
    let (call, picked) = call_of(rows, 4, 410);
    assert_eq!(table.respond(&call).unwrap().backend, "wgpu");
    wgpu.inject(Fault::SetBlock);
    let fresh = cells(rows, 2 * RING, 412);
    let served = serve_step(&table, rows, &fresh);
    assert!(
        served.warnings.is_empty(),
        "the copy fails after the step returned: {:?}",
        served.warnings
    );
    let expected = upstream_answers(&upstream(rows, &fresh), &call);
    let answers = table.respond(&call).unwrap();
    assert_eq!(answers.backend, "cpu");
    assert!(answers.bytes == expected);
    assert_eq!(answers.warnings.len(), 1, "{:?}", answers.warnings);
    assert!(
        answers.warnings[0].starts_with("the wgpu backend failed to answer a call of 4 requests")
            && answers.warnings[0].contains("while block 0 was set"),
        "{}",
        answers.warnings[0]
    );
    let info = table.info();
    assert_eq!((info.backend.as_str(), info.device_bytes), ("cpu", 0));
    let why = info.backend_reason.unwrap_or_default();
    assert!(why.contains("while block 0 was set"), "{why}");
    assert_eq!(wgpu.total_device_bytes(), 0);
    // From then on every answer is the CPU's, and says why.
    for _ in 0..2 {
        let answers = table.respond(&call).unwrap();
        assert_eq!(
            (answers.backend.as_str(), answers.warnings.len()),
            ("cpu", 1)
        );
        assert!(
            answers.warnings[0].starts_with("the wgpu backend failed to answer a call (")
                && answers.warnings[0].ends_with("the CPU answered the call"),
            "{}",
            answers.warnings[0]
        );
        assert!(answers.bytes == expected);
        assert_decodes_picked(
            rows,
            &fresh,
            &table.published_masks(),
            &answers.bytes,
            &picked,
        );
    }
}

#[test]
fn a_call_made_as_a_failed_copy_ends_is_answered_by_the_cpu() {
    if wgpu().is_none() {
        return;
    }
    let backends = process(Settings::default());
    let wgpu = backends.wgpu().unwrap();
    let rows = 2048;
    let first = cells(rows, 2 * RING, 421);
    let table = on(&backends, "wgpu", rows, 2, &first);
    let (call, _) = call_of(rows, 4, 420);
    assert_eq!(table.respond(&call).unwrap().backend, "wgpu");
    // The copying thread meets the failure, ends its copy and waits before it goes on: a call made then finds the
    // step not on the device and no copy under way.
    wgpu.inject(Fault::SetBlock);
    wgpu.hold_ended_copies(true);
    let fresh = cells(rows, 2 * RING, 422);
    serve_step(&table, rows, &fresh);
    let started = std::time::Instant::now();
    while wgpu.ended_copies_waiting() == 0 && started.elapsed() < std::time::Duration::from_secs(60)
    {
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    let waiting = wgpu.ended_copies_waiting();
    let answers = table.respond(&call);
    wgpu.hold_ended_copies(false);
    assert_eq!(waiting, 1, "the copying thread ended its copy");
    let answers = answers.unwrap();
    assert_eq!(
        answers.backend, "cpu",
        "a call made after the step's copy failed was answered on the device"
    );
    assert_eq!(answers.warnings.len(), 1, "{:?}", answers.warnings);
    assert!(
        answers.warnings[0].contains("while block 0 was set"),
        "{}",
        answers.warnings[0]
    );
    assert!(answers.bytes == upstream_answers(&upstream(rows, &fresh), &call));
    assert_eq!(table.info().backend, "cpu");
}
