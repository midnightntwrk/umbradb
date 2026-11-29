//! Measurements of a column block's update on this Mac's GPU (`metal`) against the CPU's compile, through `Table`'s
//! own API. Ignored by default: each runs for minutes and wants an idle machine (run them alone, one at a time):
//!
//!   cargo test --release -p ipir-sp-core --test metal_measure -- --ignored --nocapture --test-threads 1
//!
//! - `one_block`: one column block's update at 4,096 × 12,288 and 14,336 × 34,816: a record written into a block,
//!   the block compiled on the GPU (its parts: the buffers made, the cells copied in, the kernels, the read-back, the
//!   host's state and the table's step), then installed into the table on the GPU; beside it the CPU's compile of the
//!   same block, then the GPU's updates back to back; without a memory budget and with one. 21 of each after 3
//!   warm-ups.
//! - `chain_block`: six tables of a shape set (the NVIDIA benchmark's `1m` and `10m` sets of `bench/gpu-build-sets.ts`)
//!   on `metal`, every table's blocks served; one caller makes calls of 32 at 2 a second, round robin over the tables,
//!   each due at a fixed time (open loop); after 20 s of calls alone, a chain block every 6 s changes one block of each
//!   table, the six compiled at once (each on a thread of its own, as the add-on's lanes run them) and installed. One
//!   call is due 5 ms into each chain block's work. The run is made three times: the blocks compiled on the GPU without
//!   a memory budget (a compile's working buffers kept for the next) and with one (made for each compile), then on the
//!   CPU (all cores) and copied to the GPU, the path a table on `metal` took before. 1 warm-up and 20 chain blocks
//!   each.
#![cfg(all(feature = "metal", target_os = "macos"))]

mod common;
mod measure;

use common::*;
use ipir_sp_core::metal::MetalBackend;
use ipir_sp_core::probe::METAL;
use ipir_sp_core::{Backends, Settings, Table};
use measure::*;
use std::sync::Arc;

/// A process's backends with `budget`: without one, `metal` keeps a compile's working buffers for the next compile of
/// the same shape; with one, it makes them for each compile.
fn backends(budget: Option<u64>) -> Backends {
    let backends = Backends::probe(test_settings(Settings {
        memory_budget: budget,
        ..Settings::default()
    }))
    .unwrap();
    assert!(
        backends.metal().is_some(),
        "{}",
        backends.report().summary()
    );
    backends
}

/// A budget that every table here fits: `metal` then makes a compile's buffers for each compile.
const ROOMY: u64 = 40 << 30;

/// The two ways `metal` holds a compile's working buffers, by the process's budget.
const MODES: [(&str, Option<u64>); 2] = [
    ("no budget: working buffers kept", None),
    (
        "a budget: working buffers made for each compile",
        Some(ROOMY),
    ),
];

/// `metal`'s timings since the last call, as the measurements read them.
fn timings(metal: &MetalBackend) -> (Vec<Parts>, Vec<f64>) {
    let (builds, installs) = metal.take_timings();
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
#[ignore = "a measurement: minutes, on an idle Mac"]
fn one_block() {
    eprintln!("one block: load average {}", load());
    for (mode, budget) in MODES {
        let backends = backends(budget);
        let metal = backends.metal().unwrap();
        let device = backends.device(METAL).unwrap().as_ref();
        let take = || timings(metal);
        let placement = backends.placement(Some(METAL)).unwrap();
        eprintln!("{mode}:");
        for (rows, cols) in [(4096, 12_288), (14_336, 34_816)] {
            let on_metal = full_table(&placement, rows, cols, 1001);
            let on_cpu = full_table(&[cpu()], rows, cols, 1001);
            assert_eq!(on_metal.backend(), METAL);
            // Each GPU update followed by the CPU's compile of the same block.
            let s = updates(device, &take, &on_metal, Some(&on_cpu), 0, 21);
            eprintln!(
                "  {rows} x {cols}: update on the GPU {} ms (compile_block {}; then installed); the CPU's compile {} \
                 ms",
                stats(&s.update),
                stats(&s.compile),
                stats(&s.cpu)
            );
            print_parts(&s);
            // The GPU's updates back to back, as the benchmark measures its own.
            let s = updates(device, &take, &on_metal, None, 100, 21);
            eprintln!(
                "  {rows} x {cols}, back to back: update on the GPU {} ms",
                stats(&s.update)
            );
            print_parts(&s);
            eprintln!(
                "    kept between compiles: {:.0} MiB",
                metal.kept_build_bytes() as f64 / (1 << 20) as f64
            );
            // The same answers on both, after the CPU caught up with the back-to-back updates.
            caught_up(&on_metal, &on_cpu, METAL, 100, 21);
        }
    }
    eprintln!("one block: load average at the end {}", load());
}

#[test]
#[ignore = "a measurement: minutes, on an idle Mac"]
fn chain_block() {
    let dust = [(6144, 28_672), (2048, 2048), (2048, 4096)];
    let sets: [(&str, [(usize, usize); 3]); 2] = [
        ("1m", [(4096, 12_288), (4096, 8192), (2048, 8192)]),
        ("10m", [(14_336, 34_816), (16_384, 18_432), (8192, 20_480)]),
    ];
    for (name, shielded) in sets {
        let shapes: Vec<(usize, usize)> = shielded.iter().chain(&dust).copied().collect();
        // The GPU's compiles in both modes, then the CPU's compiles copied to the GPU (no budget).
        for (mode, budget, on_gpu) in [
            (MODES[0].0, MODES[0].1, true),
            (MODES[1].0, MODES[1].1, true),
            ("compiled on the CPU", None, false),
        ] {
            let backends = backends(budget);
            let metal = backends.metal().unwrap();
            let placement = backends.placement(Some(METAL)).unwrap();
            let tables: Vec<Arc<Table>> = shapes
                .iter()
                .enumerate()
                .map(|(i, &(rows, cols))| {
                    Arc::new(full_table(&placement, rows, cols, 1100 + i as u32))
                })
                .collect();
            for t in &tables {
                assert_eq!(t.backend(), METAL);
            }
            eprintln!(
                "set {name} {shapes:?}, {mode}: {:.0} MiB of tables on the GPU; load average {}",
                metal.total_device_bytes() as f64 / (1 << 20) as f64,
                load()
            );
            chain_block_run(
                backends.device(METAL).unwrap().as_ref(),
                METAL,
                &tables,
                on_gpu,
            );
            eprintln!(
                "    kept between compiles at the end: {:.0} MiB",
                metal.kept_build_bytes() as f64 / (1 << 20) as f64
            );
            answers_as_the_cpu(&tables, METAL);
            eprintln!("  load average at the end {}", load());
        }
    }
}
