//! Measurements of a column block's update on the GPU through `wgpu` (`wgpu` forced) against the CPU's compile, through
//! `Table`'s own API. Ignored by default: each runs for minutes and wants an idle machine (run them alone, one at a
//! time):
//!
//!   cargo test --release -p ipir-sp-core --test gpu_measure -- --ignored --nocapture --test-threads 1
//!
//! - `one_block`: one column block's update at 4,096 × 12,288 and 14,336 × 34,816: a record written into a block,
//!   the block compiled on the GPU (its parts: the buffers made, the cells queued, the submission to its completion and
//!   the device's own time of the four stages, the read-back, the host's state and the table's step), then installed
//!   into the table on the GPU; beside it the CPU's compile of the same block, then the GPU's updates back to back;
//!   without a memory budget and with one. 21 of each after 3 warm-ups. Timed (timestamp queries on).
//! - `chain_block`: six tables of a shape set (the NVIDIA benchmark's `1m` and `10m` sets of `bench/gpu-build-sets.ts`,
//!   or a smaller set named by `UMBRADB_IPIR_SP_MEASURE_SETS`, for a card that holds less) on `wgpu`, every table's
//!   blocks served, a caller making calls of 32 at 2 a second (`measure::chain_block_run`); blocks compiled on the GPU
//!   without a memory budget and with one, then on the CPU and copied to the GPU.
//! - `six_at_once`: the compiles of a chain block, one block of each of six tables of a set's row counts, asked for at
//!   once from six threads, against each compile alone; no calls.
//! - `one_compile_of_2048_rows`: the probe's time and three compiles of 2,048 rows (for a software adapter).
#![cfg(feature = "wgpu")]

mod common;
mod measure;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::device::{BlockBuild, BuildPrep, Device};
use ipir_sp_core::gpu::WgpuBackend;
use ipir_sp_core::probe::WGPU;
use ipir_sp_core::{Backends, Settings, Table};
use measure::*;
use std::sync::Arc;
use std::time::Instant;

/// A process's backends, timed, with `budget`: without one, `wgpu` keeps a compile's working buffers and each shape's
/// constant tables for the next compile; with one, it makes them for each compile.
fn backends(budget: Option<u64>) -> Backends {
    let backends = Backends::probe(test_settings(Settings {
        memory_budget: budget,
        timing: true,
        ..Settings::default()
    }))
    .unwrap();
    let gpu = backends.wgpu();
    assert!(gpu.is_some(), "{}", backends.report().summary());
    assert_eq!(gpu.unwrap().builds_refused(), None);
    backends
}

/// A budget that every table here fits: `wgpu` then makes a compile's buffers for each compile.
fn roomy() -> u64 {
    std::env::var("UMBRADB_IPIR_SP_MEASURE_BUDGET")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(40 << 30)
}

/// The two ways `wgpu` holds a compile's working buffers, by the process's budget.
fn modes() -> [(&'static str, Option<u64>); 2] {
    [
        ("no budget: working buffers kept", None),
        (
            "a budget: working buffers made for each compile",
            Some(roomy()),
        ),
    ]
}

/// The benchmark's shape sets of a chain block, by name (`bench/gpu-build-sets.ts`, a few of its ladder): three
/// shielded tables of the set, then the three Dust tables every set has.
fn set(name: &str) -> Vec<(usize, usize)> {
    let shielded: [(usize, usize); 3] = match name {
        "1m" => [(4096, 12_288), (4096, 8192), (2048, 8192)],
        "2m" => [(6144, 16_384), (4096, 16_384), (4096, 8192)],
        "4m" => [(8192, 24_576), (8192, 16_384), (4096, 16_384)],
        "5m" => [(10_240, 24_576), (8192, 18_432), (4096, 20_480)],
        "6m" => [(12_288, 24_576), (8192, 22_528), (6144, 16_384)],
        "8m" => [(12_288, 32_768), (8192, 30_720), (8192, 16_384)],
        "10m" => [(14_336, 34_816), (16_384, 18_432), (8192, 20_480)],
        _ => panic!("no shape set {name}"),
    };
    let dust = [(6144, 28_672), (2048, 2048), (2048, 4096)];
    shielded.iter().chain(&dust).copied().collect()
}

/// The sets measured: `UMBRADB_IPIR_SP_MEASURE_SETS` (comma-separated names), or `1m,10m`.
fn sets() -> Vec<String> {
    std::env::var("UMBRADB_IPIR_SP_MEASURE_SETS")
        .unwrap_or_else(|_| "1m,10m".to_string())
        .split(',')
        .map(str::to_string)
        .collect()
}

/// `wgpu`'s timings since the last call, as the measurements read them.
fn timings(gpu: &WgpuBackend) -> (Vec<Parts>, Vec<f64>) {
    let (builds, installs) = gpu.take_timings();
    (
        builds
            .iter()
            .map(|t| Parts {
                buffers: t.buffers,
                upload: t.upload,
                kernels: t.kernels,
                device: t.device,
                read_back: t.read_back,
                total: t.total,
            })
            .collect(),
        installs.iter().map(|t| t.wall).collect(),
    )
}

#[test]
#[ignore = "a measurement: minutes, on an idle machine"]
fn one_block() {
    eprintln!("one block: load average {}", load());
    for (mode, budget) in modes() {
        let backends = backends(budget);
        let gpu = backends.wgpu().unwrap();
        let device = backends.device(WGPU).unwrap().as_ref();
        let take = || timings(gpu);
        let placement = backends.placement(Some(WGPU)).unwrap();
        eprintln!("{mode} ({}):", gpu.adapter());
        for (rows, cols) in [(4096, 12_288), (14_336, 34_816)] {
            let on_gpu = full_table(&placement, rows, cols, 1001);
            let on_cpu = full_table(&[cpu()], rows, cols, 1001);
            assert_eq!(on_gpu.backend(), WGPU);
            // Each GPU update followed by the CPU's compile of the same block.
            let s = updates(device, &take, &on_gpu, Some(&on_cpu), 0, 21);
            eprintln!(
                "  {rows} x {cols}: update on the GPU {} ms (compile_block {}; then installed); the CPU's compile {} \
                 ms",
                stats(&s.update),
                stats(&s.compile),
                stats(&s.cpu)
            );
            print_parts(&s);
            // The GPU's updates back to back, as the benchmark measures its own.
            let s = updates(device, &take, &on_gpu, None, 100, 21);
            eprintln!(
                "  {rows} x {cols}, back to back: update on the GPU {} ms",
                stats(&s.update)
            );
            print_parts(&s);
            eprintln!(
                "    kept between compiles: {:.0} MiB",
                gpu.kept_build_bytes() as f64 / (1 << 20) as f64
            );
            // The same answers on both, after the CPU caught up with the back-to-back updates.
            caught_up(&on_gpu, &on_cpu, WGPU, 100, 21);
        }
    }
    eprintln!("one block: load average at the end {}", load());
}

#[test]
#[ignore = "a measurement: minutes, on an idle machine"]
fn chain_block() {
    for name in sets() {
        let shapes = set(&name);
        let [kept, made] = modes();
        // The GPU's compiles in both modes, then the CPU's compiles copied to the GPU (no budget).
        for (mode, budget, on_gpu) in [
            (kept.0, kept.1, true),
            (made.0, made.1, true),
            ("compiled on the CPU", None, false),
        ] {
            let backends = backends(budget);
            let gpu = backends.wgpu().unwrap();
            let placement = backends.placement(Some(WGPU)).unwrap();
            let tables: Vec<Arc<Table>> = shapes
                .iter()
                .enumerate()
                .map(|(i, &(rows, cols))| {
                    Arc::new(full_table(&placement, rows, cols, 1100 + i as u32))
                })
                .collect();
            for t in &tables {
                assert_eq!(t.backend(), WGPU);
            }
            eprintln!(
                "set {name} {shapes:?}, {mode}: {:.0} MiB of tables on the GPU ({}); load average {}",
                gpu.total_device_bytes() as f64 / (1 << 20) as f64,
                gpu.adapter(),
                load()
            );
            chain_block_run(
                backends.device(WGPU).unwrap().as_ref(),
                WGPU,
                &tables,
                on_gpu,
            );
            eprintln!(
                "    kept between compiles at the end: {:.0} MiB",
                gpu.kept_build_bytes() as f64 / (1 << 20) as f64
            );
            answers_as_the_cpu(&tables, WGPU);
            eprintln!("  load average at the end {}", load());
        }
    }
}

#[test]
#[ignore = "a measurement: a minute, on an idle machine"]
fn six_at_once() {
    let backends = backends(None);
    let gpu = backends.wgpu().unwrap();
    let placement = backends.placement(Some(WGPU)).unwrap();
    eprintln!("six at once on {}; load average {}", gpu.adapter(), load());
    for name in sets() {
        let rows: Vec<usize> = set(&name).iter().map(|&(rows, _)| rows).collect();
        let tables: Vec<Arc<Table>> = rows
            .iter()
            .enumerate()
            .map(|(i, &rows)| {
                let cells = cells(rows, RING, 1200 + i as u32);
                let table = Table::build_placed(rows, 1, blocks(rows, &cells), &placement)
                    .unwrap()
                    .0;
                assert_eq!(table.backend(), WGPU);
                Arc::new(table)
            })
            .collect();
        let mut alone = vec![Vec::new(); tables.len()];
        let mut together = Vec::new();
        let mut device_together = Vec::new();
        let mut sets_seen = Vec::new();
        for round in 0..8u64 {
            // Each alone.
            for (i, t) in tables.iter().enumerate() {
                write_record(t, 0, 10 * round + i as u64);
                let start = Instant::now();
                let done = t.compile_block(0).unwrap();
                assert!(done.warnings.is_empty(), "{:?}", done.warnings);
                alone[i].push(ms(start.elapsed()));
            }
            gpu.take_timings();
            // All six at once.
            for (i, t) in tables.iter().enumerate() {
                write_record(t, 0, 1000 + 10 * round + i as u64);
            }
            let start = Instant::now();
            std::thread::scope(|s| {
                for t in &tables {
                    s.spawn(move || {
                        let done = t.compile_block(0).unwrap();
                        assert!(done.warnings.is_empty(), "{:?}", done.warnings);
                    });
                }
            });
            together.push(ms(start.elapsed()));
            // The sets the six ran in (the compiles of one set share its timing): their sizes and device times.
            let (builds, _) = gpu.take_timings();
            let mut sets: Vec<(usize, f64, Option<f64>)> = Vec::new();
            for b in &builds {
                if !sets.iter().any(|&(n, k, _)| n == b.set && k == b.kernels) {
                    sets.push((b.set, b.kernels, b.device));
                }
            }
            device_together.push(sets.iter().filter_map(|s| s.2).sum::<f64>());
            sets_seen.push(sets.iter().map(|s| s.0).collect::<Vec<_>>());
        }
        let alone: Vec<f64> = alone.iter().map(|xs| median(&xs[2..])).collect();
        eprintln!(
            "set {name} {rows:?}: each alone (median of 6 after 2), ms {:?}, their sum {:.1}; the six at once (median \
             of 6 after 2) {:.1} ms (each round: {:?}), the device's time of the sets they ran in {:.1} ms; the sets' \
             sizes, each round: {:?}",
            alone.iter().map(|x| (x * 10.0).round() / 10.0).collect::<Vec<_>>(),
            alone.iter().sum::<f64>(),
            median(&together[2..]),
            together.iter().map(|x| x.round()).collect::<Vec<_>>(),
            median(&device_together[2..]),
            sets_seen,
        );
    }
}

#[test]
#[ignore = "a measurement: on a software adapter, seconds"]
fn one_compile_of_2048_rows() {
    let start = Instant::now();
    let backends = backends(None);
    let probe = ms(start.elapsed());
    let gpu = backends.wgpu().unwrap();
    let report = backends.report();
    let line = report.backend(WGPU).unwrap();
    eprintln!(
        "probed in {probe:.0} ms (wgpu's own probe {:?} ms) on {:?}; compiles refused: {:?}",
        line.probe_ms,
        line.adapter,
        gpu.compiles_refused(),
    );
    let (builds, _) = gpu.take_timings();
    eprintln!("the probe's compile: {builds:?}");
    let rows = 2048;
    let prep = BuildPrep::for_rows(rows).unwrap();
    for seed in 0..3 {
        let cells = cells(rows, RING, 1300 + seed);
        let build = BlockBuild {
            index: 0,
            rows,
            cells: &cells,
            prep: &prep,
        };
        let start = Instant::now();
        let built = gpu.device().compile(&build).unwrap();
        eprintln!(
            "a compile of {rows} rows: {:.1} ms, the device's {:?} ms; {:?}",
            ms(start.elapsed()),
            built.device_ms,
            gpu.take_timings().0
        );
    }
}
