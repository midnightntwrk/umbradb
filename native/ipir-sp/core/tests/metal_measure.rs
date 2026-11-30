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

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::metal::MetalBackend;
use ipir_sp_core::probe::METAL;
use ipir_sp_core::{AnswerBackend, Backends, Settings, Table};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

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

fn load() -> String {
    let out = std::process::Command::new("sysctl")
        .args(["-n", "vm.loadavg"])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    out
}

/// `{n, p50, p90, max}` of `xs`, in milliseconds.
fn stats(xs: &[f64]) -> String {
    if xs.is_empty() {
        return "n 0".to_string();
    }
    let mut s = xs.to_vec();
    s.sort_by(f64::total_cmp);
    let at = |p: f64| {
        let rank = p * (s.len() - 1) as f64;
        let (lo, hi) = (rank.floor() as usize, rank.ceil() as usize);
        s[lo] + (s[hi] - s[lo]) * (rank - lo as f64)
    };
    format!(
        "n {}, p50 {:.2}, p90 {:.2}, max {:.2}",
        s.len(),
        at(0.5),
        at(0.9),
        s[s.len() - 1]
    )
}

fn median(xs: &[f64]) -> f64 {
    let mut s = xs.to_vec();
    s.sort_by(f64::total_cmp);
    let n = s.len();
    if n % 2 == 1 {
        s[n / 2]
    } else {
        (s[n / 2 - 1] + s[n / 2]) / 2.0
    }
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1e3
}

/// A table of `rows` × `cols`, every block served, on `placement`.
fn full_table(placement: &[Arc<dyn AnswerBackend>], rows: usize, cols: usize, salt: u32) -> Table {
    let cells = cells(rows, cols, salt);
    let table = Table::build_placed(rows, cols / RING, blocks(rows, &cells), placement)
        .unwrap()
        .0;
    let (call, _) = call_of(rows, 1, u64::from(salt));
    table.respond(&call).unwrap();
    table
}

/// A record of 49 cells written into block `block` of `table`, at a row and column drawn from `n`.
fn write_record(table: &Table, block: usize, n: u64) {
    let rows = table.rows();
    let row = (n as usize * 7919 + 13) % rows;
    let col = block * RING + (n as usize * 104_729) % (RING - 49);
    let run: Vec<u16> = (0..49)
        .map(|i| cell(i + n as usize * 64, 977) | 1)
        .collect();
    table.write(row, col, &run).unwrap();
}

/// Waits until the backend has installed `count` blocks, polling.
fn until_installed(metal: &MetalBackend, count: u64) {
    let deadline = Instant::now() + Duration::from_secs(60);
    while metal.compile_counts().installed < count {
        assert!(Instant::now() < deadline, "the blocks were not installed");
        std::thread::sleep(Duration::from_micros(100));
    }
}

/// A series of one block's updates, in milliseconds.
#[derive(Default)]
struct Series {
    /// From the compile's call to the block installed in the table on the GPU.
    update: Vec<f64>,
    /// `compile_block` alone: until the block is put in place in the table (on the host).
    compile: Vec<f64>,
    /// The device's parts of each compile.
    parts: Vec<ipir_sp_core::metal::BuildTiming>,
    /// Each install.
    installs: Vec<f64>,
    /// The CPU's compile of the same block, when asked.
    cpu: Vec<f64>,
}

/// One block's update on the GPU, `n` times after 3 warm-ups, block after block of `on_metal`; with `on_cpu`, each
/// followed by the CPU's compile of the same block there.
fn updates(
    metal: &MetalBackend,
    on_metal: &Table,
    on_cpu: Option<&Table>,
    first: u64,
    n: usize,
) -> Series {
    let blocks = on_metal.served();
    let mut s = Series::default();
    metal.take_timings();
    for i in 0..3 + n as u64 {
        let k = first + i;
        let block = k as usize % blocks;
        write_record(on_metal, block, k);
        if let Some(t) = on_cpu {
            write_record(t, block, k);
        }
        let installed = metal.compile_counts().installed;
        let start = Instant::now();
        let done = on_metal.compile_block(block).unwrap();
        let compiled = start.elapsed();
        until_installed(metal, installed + 1);
        let whole = start.elapsed();
        assert!(done.warnings.is_empty(), "{:?}", done.warnings);
        let on_the_cpu = on_cpu.map(|t| {
            let start = Instant::now();
            t.compile_block(block).unwrap();
            start.elapsed()
        });
        let (builds, install) = metal.take_timings();
        if i < 3 {
            continue;
        }
        s.update.push(ms(whole));
        s.compile.push(ms(compiled));
        s.parts.extend(builds);
        s.installs.extend(install.iter().map(|t| t.wall));
        s.cpu.extend(on_the_cpu.map(ms));
    }
    s
}

fn print_parts(s: &Series) {
    let part = |f: fn(&ipir_sp_core::metal::BuildTiming) -> f64| {
        median(&s.parts.iter().map(f).collect::<Vec<_>>())
    };
    let device_total = part(|t| t.total);
    eprintln!(
        "    medians, ms: buffers {:.2}, cells copied in {:.2}, kernels (commit to completion) {:.2}, device {:.2}, \
         read-back {:.2}, the device side in all {:.2}; host state and step {:.2}; install {:.2}",
        part(|t| t.buffers),
        part(|t| t.upload),
        part(|t| t.kernels),
        part(|t| t.device.unwrap_or(f64::NAN)),
        part(|t| t.read_back),
        device_total,
        median(&s.compile) - device_total,
        median(&s.installs)
    );
}

#[test]
#[ignore = "a measurement: minutes, on an idle Mac"]
fn one_block() {
    eprintln!("one block: load average {}", load());
    for (mode, budget) in MODES {
        let backends = backends(budget);
        let metal = backends.metal().unwrap();
        let placement = backends.placement(Some(METAL)).unwrap();
        eprintln!("{mode}:");
        for (rows, cols) in [(4096, 12_288), (14_336, 34_816)] {
            let on_metal = full_table(&placement, rows, cols, 1001);
            let on_cpu = full_table(&[cpu()], rows, cols, 1001);
            assert_eq!(on_metal.backend(), METAL);
            // Each GPU update followed by the CPU's compile of the same block.
            let s = updates(metal, &on_metal, Some(&on_cpu), 0, 21);
            eprintln!(
                "  {rows} x {cols}: update on the GPU {} ms (compile_block {}; then installed); the CPU's compile {} \
                 ms",
                stats(&s.update),
                stats(&s.compile),
                stats(&s.cpu)
            );
            print_parts(&s);
            // The GPU's updates back to back, as the benchmark measures its own.
            let s = updates(metal, &on_metal, None, 100, 21);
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
            for block in 0..on_cpu.served() {
                for i in 0..24u64 {
                    if (100 + i) as usize % on_cpu.served() == block {
                        write_record(&on_cpu, block, 100 + i);
                    }
                }
                on_cpu.compile_block(block).unwrap();
            }
            let (call, _) = call_of(rows, 32, 1000);
            let answered = on_metal.respond(&call).unwrap();
            assert_eq!(answered.backend, METAL);
            assert!(answered.bytes == on_cpu.respond(&call).unwrap().bytes);
            assert!(on_metal.published_masks() == on_cpu.published_masks());
        }
    }
    eprintln!("one block: load average at the end {}", load());
}

/// A call made by the caller: when it was due, when it started and ended (ms from the run's origin), and the table.
#[derive(Clone, Copy, Debug)]
struct Call {
    table: usize,
    due: f64,
    end: f64,
}

/// One chain block's work: start and end (ms from the origin), the compiles' end (every block put in place), and the
/// install's end.
#[derive(Clone, Copy, Debug)]
struct Work {
    start: f64,
    compiled: f64,
    end: f64,
}

/// Calls of 32 at `rate` a second, round robin over `tables`, due at fixed times from `first` (ms from `origin`), until
/// `stop`.
fn caller(
    tables: &[Arc<Table>],
    calls: &[Vec<u8>],
    rate: f64,
    first: f64,
    origin: Instant,
    stop: &AtomicBool,
    out: &Mutex<Vec<Call>>,
) {
    for k in 0.. {
        let due = first + k as f64 * 1e3 / rate;
        loop {
            let now = ms(origin.elapsed());
            if now >= due || stop.load(Ordering::Relaxed) {
                break;
            }
            std::thread::sleep(Duration::from_secs_f64(((due - now) / 1e3).min(0.02)));
        }
        if stop.load(Ordering::Relaxed) {
            return;
        }
        let i = k % tables.len();
        let answers = tables[i].respond(&calls[i]).unwrap();
        assert_eq!(answers.backend, METAL, "{:?}", answers.warnings);
        assert!(answers.warnings.is_empty(), "{:?}", answers.warnings);
        out.lock().unwrap().push(Call {
            table: i,
            due,
            end: ms(origin.elapsed()),
        });
    }
}

fn chain_block_run(metal: &MetalBackend, tables: &[Arc<Table>], on_gpu: bool) {
    let calls: Vec<Vec<u8>> = tables
        .iter()
        .enumerate()
        .map(|(i, t)| call_of(t.rows(), 32, 2000 + i as u64).0)
        .collect();
    metal.compile_on_cpu(!on_gpu);
    let (rate, baseline, interval, blocks) = (2.0, 20_000.0, 6_000.0, 21usize);
    let origin = Instant::now();
    let stop = AtomicBool::new(false);
    let made = Mutex::new(Vec::new());
    let mut work = Vec::new();
    let uploads = metal.upload_counts();
    std::thread::scope(|s| {
        s.spawn(|| caller(tables, &calls, rate, 0.0, origin, &stop, &made));
        for b in 0..blocks {
            // 5 ms before the due time of a call to table b (modulo their count), at about `interval` from the last.
            let period = 1e3 / rate;
            let n = tables.len();
            let mut k = ((baseline + b as f64 * interval) / period).ceil() as usize;
            while k % n != b % n {
                k += 1;
            }
            let start_at = k as f64 * period - 5.0;
            let now = ms(origin.elapsed());
            if start_at > now {
                std::thread::sleep(Duration::from_secs_f64((start_at - now) / 1e3));
            }
            let installed = metal.compile_counts().installed;
            let copied = metal.upload_counts().copies;
            let start = ms(origin.elapsed());
            std::thread::scope(|inner| {
                for t in tables {
                    inner.spawn(move || {
                        let block = b % t.served();
                        write_record(t, block, 3000 + b as u64);
                        let done = t.compile_block(block).unwrap();
                        assert!(done.warnings.is_empty(), "{:?}", done.warnings);
                    });
                }
            });
            let compiled = ms(origin.elapsed());
            // Installed (the GPU's compiles) or copied (the CPU's) on the GPU, every table.
            let deadline = Instant::now() + Duration::from_secs(60);
            loop {
                let done = if on_gpu {
                    metal.compile_counts().installed >= installed + tables.len() as u64
                } else {
                    metal.upload_counts().copies >= copied + tables.len() as u64
                };
                if done {
                    break;
                }
                assert!(Instant::now() < deadline, "the step did not reach the GPU");
                std::thread::sleep(Duration::from_micros(100));
            }
            work.push(Work {
                start,
                compiled,
                end: ms(origin.elapsed()),
            });
        }
        std::thread::sleep(Duration::from_millis(2000));
        stop.store(true, Ordering::Relaxed);
    });
    metal.compile_on_cpu(false);
    let measured = &work[1..];
    let calls = made.into_inner().unwrap();
    let overlaps = |c: &Call| measured.iter().any(|w| c.due < w.end && c.end > w.start);
    let latency = |cs: Vec<&Call>| stats(&cs.iter().map(|c| c.end - c.due).collect::<Vec<_>>());
    let base: Vec<&Call> = calls.iter().filter(|c| c.due < baseline - 5.0).collect();
    let during: Vec<&Call> = calls
        .iter()
        .filter(|c| c.due >= baseline && overlaps(c))
        .collect();
    let outside: Vec<&Call> = calls
        .iter()
        .filter(|c| c.due >= baseline + interval - 5.0 && !overlaps(c))
        .collect();
    // The call due 5 ms into each chain block's work, and its wait: its latency less the median latency of its table's
    // calls outside block work.
    let usual: Vec<f64> = (0..tables.len())
        .map(|i| {
            median(
                &outside
                    .iter()
                    .filter(|c| c.table == i)
                    .map(|c| c.end - c.due)
                    .collect::<Vec<_>>(),
            )
        })
        .collect();
    let at_start: Vec<&Call> = calls
        .iter()
        .filter(|c| {
            measured
                .iter()
                .any(|w| c.due >= w.start && c.due <= w.start + 20.0)
        })
        .collect();
    let waits: Vec<f64> = at_start
        .iter()
        .map(|c| c.end - c.due - usual[c.table])
        .collect();
    eprintln!(
        "  {}: block work {}; the six compiled and put in place {}; then on the GPU {}",
        if on_gpu {
            "compiled on the GPU, installed"
        } else {
            "compiled on the CPU, copied to the GPU"
        },
        stats(&measured.iter().map(|w| w.end - w.start).collect::<Vec<_>>()),
        stats(
            &measured
                .iter()
                .map(|w| w.compiled - w.start)
                .collect::<Vec<_>>()
        ),
        stats(
            &measured
                .iter()
                .map(|w| w.end - w.compiled)
                .collect::<Vec<_>>()
        ),
    );
    eprintln!(
        "    calls of 32, latency from due to answered, ms: alone (baseline) {}; outside block work {}; overlapping \
         block work {}",
        latency(base),
        latency(outside),
        latency(during),
    );
    eprintln!(
        "    the call due 5 ms into each block's work (one table after another): latency {}; more than its table's \
         median outside block work {}; those medians by table {:?}",
        latency(at_start),
        stats(&waits),
        usual.iter().map(|x| (x * 10.0).round() / 10.0).collect::<Vec<_>>(),
    );
    let after = metal.upload_counts();
    eprintln!(
        "    copies from the host during the run: {} copies, {} blocks",
        after.copies - uploads.copies,
        after.blocks - uploads.blocks
    );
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
            chain_block_run(metal, &tables, on_gpu);
            eprintln!(
                "    kept between compiles at the end: {:.0} MiB",
                metal.kept_build_bytes() as f64 / (1 << 20) as f64
            );
            // Every table answers as the CPU over its blocks.
            for (i, t) in tables.iter().enumerate() {
                let (call, _) = call_of(t.rows(), 32, 4000 + i as u64);
                let answered = t.respond(&call).unwrap();
                assert_eq!(answered.backend, METAL);
                assert!(answered.bytes == cpu_answers(t, &call), "table {i}");
            }
            eprintln!("  load average at the end {}", load());
        }
    }
}
