//! Measurements of a whole table's build on this host's GPU (`metal` on a Mac, `cuda` on an NVIDIA card, or `wgpu`)
//! against the CPU's build followed by its copies, through `Table`'s API. Ignored by default: each runs for minutes and wants an
//! idle host and GPU (run them alone, one at a time):
//!
//!   cargo test --release -p ipir-sp-core --test device_build_measure -- --ignored --nocapture --test-threads 1 NAME
//!
//! The device is `UMBRADB_IPIR_SP_MEASURE` (`metal`, `cuda` or `wgpu`; by default the first device backend the probe
//! picked).
//! The tables are the NVIDIA benchmark's `1m` and `10m` shielded tables (4,096 × 12,288 and 14,336 × 34,816, every block
//! served; `UMBRADB_IPIR_SP_MEASURE_SETS=1m` for the first alone), built from nothing by a job of the build pool, as the
//! add-on builds one, and timed from the cells to the table answering on the device (every block installed there, or
//! copied from the host).
//!
//! - `at_once`: each table built with 1, 2, 4 and 6 compiles on the device at once (a backend of its own for each
//!   count), and what the device holds at the peak: the tables' bytes and the build's reservations, as the memory budget
//!   counts them, with on `metal` and `wgpu` the working buffers they keep without a budget, and on `cuda` the card's
//!   memory in use
//!   (every process's). Then the CPU's build on the build pool followed by its copies, and on all cores (the main pool).
//!   1 warm-up and 5 builds each (3 of the CPU's).
//! - `parts`: the same build with the compiles a start's build makes at once (four), and where its time goes: each
//!   compile on the
//!   device (on `metal` its parts: buffers, cells copied in, kernels, read-back; on `cuda` the same compiles made at once
//!   outside the table, with theirs), a block's state made on the host from what was read back, the installs after the
//!   last compile.
//! - `calls_during_builds`: a `1m` table already on the device answers calls of 32 at 2 a second (open loop) while the
//!   `10m` table is built again and again by the build pool, on the device (one compile at a time, the build pool's
//!   count, unless `UMBRADB_IPIR_SP_MEASURE_AT_ONCE` sets another), then on the CPU; what a call waits during a build
//!   against outside one.

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::device::{
    set_build_compiles_at_once, DeviceAnswerBackend, BUILD_COMPILES_AT_ONCE,
    BUILD_POOL_COMPILES_AT_ONCE,
};
use ipir_sp_core::pools::{self, Pool};
use ipir_sp_core::{AnswerBackend, Backends, Settings, Table};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

const SETS: [(&str, usize, usize); 2] = [("1m", 4096, 12_288), ("10m", 14_336, 34_816)];

fn sets() -> Vec<(&'static str, usize, usize)> {
    let only = std::env::var("UMBRADB_IPIR_SP_MEASURE_SETS").unwrap_or_default();
    SETS.iter()
        .filter(|(name, _, _)| only.is_empty() || only.split(',').any(|o| o == *name))
        .copied()
        .collect()
}

/// The device measured.
fn name() -> String {
    std::env::var("UMBRADB_IPIR_SP_MEASURE").unwrap_or_else(|_| {
        probed()
            .picked()
            .filter(|p| *p != ipir_sp_core::CPU)
            .expect("a device backend passed its probe")
            .to_string()
    })
}

/// A process's backends of their own (their own counts, the device's own kept buffers); `name` must pass its probe.
fn backends(name: &str) -> Backends {
    let backends = Backends::probe(test_settings(Settings::default())).unwrap();
    assert!(
        backends.device(name).is_some(),
        "{}",
        backends.report().summary()
    );
    backends
}

fn load() -> String {
    std::fs::read_to_string("/proc/loadavg")
        .map(|l| l.split_whitespace().take(3).collect::<Vec<_>>().join(" "))
        .or_else(|_| {
            std::process::Command::new("sysctl")
                .args(["-n", "vm.loadavg"])
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        })
        .unwrap_or_default()
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1e3
}

fn mib(bytes: u64) -> f64 {
    bytes as f64 / (1u64 << 20) as f64
}

fn quantile(xs: &[f64], p: f64) -> f64 {
    let mut s = xs.to_vec();
    s.sort_by(f64::total_cmp);
    let rank = p * (s.len() - 1) as f64;
    let (lo, hi) = (rank.floor() as usize, rank.ceil() as usize);
    s[lo] + (s[hi] - s[lo]) * (rank - lo as f64)
}

fn median(xs: &[f64]) -> f64 {
    quantile(xs, 0.5)
}

/// `{n, p50, p90, max}` of `xs`, in milliseconds.
fn stats(xs: &[f64]) -> String {
    if xs.is_empty() {
        return "n 0".to_string();
    }
    format!(
        "n {}, p50 {:.1}, p90 {:.1}, max {:.1}",
        xs.len(),
        quantile(xs, 0.5),
        quantile(xs, 0.9),
        quantile(xs, 1.0)
    )
}

/// What the device holds now: the tables' bytes and the reservations of compiles and their blocks (the budget's count),
/// the working buffers `metal` keeps between compiles, and the card's memory in use on `cuda` (every process's).
#[derive(Clone, Copy, Debug, Default)]
struct Held {
    counted: u64,
    kept: u64,
    card: u64,
}

fn held(backends: &Backends, name: &str) -> Held {
    let device = backends.device(name).unwrap();
    #[allow(unused_mut)]
    let mut now = Held {
        counted: device.total_device_bytes() + device.building_bytes(),
        ..Held::default()
    };
    #[cfg(all(feature = "metal", target_os = "macos"))]
    if let Some(metal) = backends
        .metal()
        .filter(|_| name == ipir_sp_core::probe::METAL)
    {
        now.kept = metal.kept_build_bytes();
    }
    #[cfg(feature = "wgpu")]
    if let Some(wgpu) = backends
        .wgpu()
        .filter(|_| name == ipir_sp_core::probe::WGPU)
    {
        now.kept = wgpu.kept_build_bytes();
    }
    #[cfg(feature = "cuda")]
    if let Some(cuda) = backends
        .cuda()
        .filter(|_| name == ipir_sp_core::probe::CUDA)
    {
        if let Ok((free, total)) = cuda.memory() {
            now.card = total - free;
        }
    }
    now
}

/// The most the device held, sampled every millisecond (5 on `cuda`, whose reading asks the driver) while `work` runs.
fn peak_while<R>(backends: &Backends, name: &str, work: impl FnOnce() -> R) -> (R, Held) {
    let stop = AtomicBool::new(false);
    let every = if name == "cuda" { 5 } else { 1 };
    std::thread::scope(|s| {
        let sampler = s.spawn(|| {
            let mut peak = Held::default();
            loop {
                let now = held(backends, name);
                peak.counted = peak.counted.max(now.counted + now.kept);
                peak.kept = peak.kept.max(now.kept);
                peak.card = peak.card.max(now.card);
                if stop.load(Ordering::Relaxed) {
                    return peak;
                }
                std::thread::sleep(Duration::from_millis(every));
            }
        });
        let result = work();
        stop.store(true, Ordering::Relaxed);
        (result, sampler.join().unwrap())
    })
}

/// One build from nothing: until built (the table returned) and until every block is on the device.
struct Timed {
    table: Table,
    built: f64,
    on_device: f64,
    /// From the start until every block was compiled on the device (put in place on the host), when all were.
    compiled: Option<f64>,
}

/// Builds `blocks` (a table of `rows` rows, every block served) on `placement` by a job of `pool`, and waits until every
/// block is on `device` (installed from its compile there, or copied from the host).
fn build(
    device: &Arc<dyn DeviceAnswerBackend>,
    placement: &[Arc<dyn AnswerBackend>],
    rows: usize,
    blocks: Vec<Vec<u16>>,
    pool: Pool,
) -> Timed {
    let n = blocks.len() as u64;
    let (compiles, uploads) = (device.compile_counts(), device.upload_counts());
    let placement = placement.to_vec();
    let (sent, received) = mpsc::channel();
    let start = Instant::now();
    pools::spawn_build(
        pool,
        move || Table::build_placed(rows, n as usize, blocks, &placement),
        move |result| sent.send((result, Instant::now())).unwrap(),
    )
    .unwrap();
    let mut compiled = None;
    let deadline = start + Duration::from_secs(600);
    let (table, built) = loop {
        if compiled.is_none() && device.compile_counts().compiled >= compiles.compiled + n {
            compiled = Some(ms(start.elapsed()));
        }
        match received.recv_timeout(Duration::from_micros(200)) {
            Ok((result, at)) => break (result.unwrap().unwrap().0, ms(at - start)),
            Err(mpsc::RecvTimeoutError::Timeout) => assert!(Instant::now() < deadline),
            Err(e) => panic!("{e}"),
        }
    };
    assert!(
        table.build_warnings().is_empty(),
        "{:?}",
        table.build_warnings()
    );
    loop {
        let (c, u) = (device.compile_counts(), device.upload_counts());
        if compiled.is_none() && c.compiled >= compiles.compiled + n {
            compiled = Some(ms(start.elapsed()));
        }
        if (c.installed - compiles.installed) + (u.blocks - uploads.blocks) >= n {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "the build's blocks did not reach the device"
        );
        std::thread::sleep(Duration::from_micros(100));
    }
    Timed {
        table,
        built,
        on_device: ms(start.elapsed()),
        compiled,
    }
}

/// The table built on the device equals the CPU's: the masks file, and a call of 32 answered on the device.
fn same_as(table: &Table, reference: &Table, name: &str, n: u64) {
    assert!(table.published_masks() == reference.published_masks());
    let (call, _) = call_of(table.rows(), 32, n);
    let answered = table.respond(&call).unwrap();
    assert_eq!(answered.backend, name, "{:?}", answered.warnings);
    assert!(answered.bytes == reference.respond(&call).unwrap().bytes);
}

#[test]
#[ignore = "a measurement: minutes, on an idle host"]
fn at_once() {
    let name = name();
    let build_threads = pools::status().unwrap()[1].threads;
    eprintln!(
        "at_once on {name}: load {}; the build pool's threads {build_threads}",
        load()
    );
    for (set, rows, cols) in sets() {
        let n = cols / RING;
        let cells = cells(rows, cols, 4300);
        let blocks = blocks(rows, &cells);
        drop(cells);
        let reference = Table::build(rows, n, blocks.clone(), cpu()).unwrap().0;
        for k in [1, 2, 4, 6] {
            set_build_compiles_at_once(k);
            let backends = backends(&name);
            let device = backends.device(&name).unwrap().clone();
            let placement = backends.placement(Some(&name)).unwrap();
            let before = held(&backends, &name);
            let (mut built, mut on_device, mut peaks, mut cards) = (vec![], vec![], vec![], vec![]);
            for run in 0..6 {
                let (timed, peak) = peak_while(&backends, &name, || {
                    build(&device, &placement, rows, blocks.clone(), Pool::Build)
                });
                if run == 1 {
                    same_as(&timed.table, &reference, &name, 4300);
                }
                if run > 0 {
                    built.push(timed.built);
                    on_device.push(timed.on_device);
                    peaks.push(mib(peak.counted));
                    cards.push(mib(peak.card));
                }
                let counts = device.compile_counts();
                assert_eq!(counts.fell_back, 0, "{counts:?}");
            }
            let after = held(&backends, &name);
            eprintln!(
                "  {set} {rows} x {cols} ({n} blocks), {k} at once: built {}; on the device {}; held at the peak \
                 (tables, compiles, kept) {:.0} MiB max; card in use at the peak {:.0} MiB max (before {:.0}); kept \
                 after {:.0} MiB; load {}",
                stats(&built),
                stats(&on_device),
                peaks.iter().copied().fold(0.0, f64::max),
                cards.iter().copied().fold(0.0, f64::max),
                mib(before.card),
                mib(after.kept),
                load()
            );
        }
        set_build_compiles_at_once(0);
        // The CPU's build followed by its copies: on the build pool (as a server builds), then on all cores.
        for pool in [Pool::Build, Pool::Main] {
            let backends = backends(&name);
            let device = backends.device(&name).unwrap().clone();
            device.compile_on_cpu(true);
            let placement = backends.placement(Some(&name)).unwrap();
            let (mut built, mut on_device, mut copies, mut peaks) =
                (vec![], vec![], vec![], vec![]);
            for run in 0..4 {
                let (timed, peak) = peak_while(&backends, &name, || {
                    build(&device, &placement, rows, blocks.clone(), pool)
                });
                if run == 1 {
                    same_as(&timed.table, &reference, &name, 4301);
                }
                if run > 0 {
                    built.push(timed.built);
                    on_device.push(timed.on_device);
                    copies.push(timed.on_device - timed.built);
                    peaks.push(mib(peak.counted));
                }
            }
            eprintln!(
                "  {set} {rows} x {cols}, compiled on the CPU ({} pool): built {}; on the device {}; the copies after \
                 the build {}; held at the peak {:.0} MiB max; load {}",
                pool.name(),
                stats(&built),
                stats(&on_device),
                stats(&copies),
                peaks.iter().copied().fold(0.0, f64::max),
                load()
            );
        }
    }
}

#[test]
#[ignore = "a measurement: minutes, on an idle host"]
fn parts() {
    let name = name();
    // The count of a start's build, though these builds run on the build pool.
    set_build_compiles_at_once(BUILD_COMPILES_AT_ONCE);
    eprintln!(
        "parts on {name}: {} compiles at once; load {}",
        BUILD_COMPILES_AT_ONCE,
        load()
    );
    for (set, rows, cols) in sets() {
        let n = cols / RING;
        let cells = cells(rows, cols, 4400);
        let blocks = blocks(rows, &cells);
        drop(cells);
        let backends = backends(&name);
        let device = backends.device(&name).unwrap().clone();
        let placement = backends.placement(Some(&name)).unwrap();
        let (mut built, mut on_device, mut tail, mut each) = (vec![], vec![], vec![], vec![]);
        #[cfg(all(feature = "metal", target_os = "macos"))]
        let mut metal_parts: (Vec<ipir_sp_core::metal::BuildTiming>, Vec<f64>) = (vec![], vec![]);
        #[cfg(feature = "wgpu")]
        let mut wgpu_parts: (Vec<ipir_sp_core::gpu::BuildTiming>, Vec<f64>) = (vec![], vec![]);
        for run in 0..5 {
            #[cfg(all(feature = "metal", target_os = "macos"))]
            if let Some(metal) = backends.metal() {
                metal.take_timings();
            }
            #[cfg(feature = "wgpu")]
            if let Some(wgpu) = backends.wgpu() {
                wgpu.take_timings();
            }
            let timed = build(&device, &placement, rows, blocks.clone(), Pool::Build);
            if run == 0 {
                continue;
            }
            built.push(timed.built);
            on_device.push(timed.on_device);
            tail.push(timed.on_device - timed.compiled.unwrap_or(f64::NAN));
            each.extend(
                timed
                    .table
                    .view()
                    .blocks()
                    .iter()
                    .map(|b| ms(b.timing().total)),
            );
            #[cfg(all(feature = "metal", target_os = "macos"))]
            if let Some(metal) = backends.metal().filter(|_| name == "metal") {
                let (builds, installs) = metal.take_timings();
                metal_parts.0.extend(builds);
                metal_parts.1.extend(installs.iter().map(|i| i.wall));
            }
            #[cfg(feature = "wgpu")]
            if let Some(wgpu) = backends.wgpu().filter(|_| name == "wgpu") {
                let (builds, installs) = wgpu.take_timings();
                // The sets of the build, in the order they ran (a set's compiles each say its size).
                let mut sets = Vec::new();
                let mut left = 0;
                for b in &builds {
                    if left == 0 {
                        sets.push(b.set);
                        left = b.set;
                    }
                    left -= 1;
                }
                eprintln!(
                    "    run {run}: the sets of {} compiles: {sets:?}",
                    builds.len()
                );
                wgpu_parts.0.extend(builds);
                wgpu_parts.1.extend(installs.iter().map(|i| i.wall));
            }
        }
        eprintln!(
            "  {set} {rows} x {cols} ({n} blocks): built {}; on the device {}; from the last compile to every block \
             installed {}; a block's compile through the shared layer (the device's, its reservation, its state on the \
             host) {}",
            stats(&built),
            stats(&on_device),
            stats(&tail),
            stats(&each)
        );
        #[cfg(all(feature = "metal", target_os = "macos"))]
        if !metal_parts.0.is_empty() {
            let p = |f: fn(&ipir_sp_core::metal::BuildTiming) -> f64| {
                median(&metal_parts.0.iter().map(f).collect::<Vec<_>>())
            };
            eprintln!(
                "    metal, a compile's medians, ms: buffers {:.2}, cells copied in {:.2}, kernels (commit to \
                 completion) {:.2}, device {:.2}, read-back {:.2}, all {:.2}; installs {} (each {})",
                p(|t| t.buffers),
                p(|t| t.upload),
                p(|t| t.kernels),
                p(|t| t.device.unwrap_or(f64::NAN)),
                p(|t| t.read_back),
                p(|t| t.total),
                metal_parts.1.len(),
                stats(&metal_parts.1)
            );
        }
        #[cfg(feature = "wgpu")]
        if !wgpu_parts.0.is_empty() {
            let p = |f: fn(&ipir_sp_core::gpu::BuildTiming) -> f64| {
                median(&wgpu_parts.0.iter().map(f).collect::<Vec<_>>())
            };
            eprintln!(
                "    wgpu, a compile's medians, ms: buffers {:.2}, cells queued {:.2}, waited for its set {:.2}, the set's \
                 submission to completion {:.2}, device {:.2}, read-back {:.2}, all {:.2}; installs {} (each {})",
                p(|t| t.buffers),
                p(|t| t.upload),
                p(|t| t.waited),
                p(|t| t.kernels),
                p(|t| t.device.unwrap_or(f64::NAN)),
                p(|t| t.read_back),
                p(|t| t.total),
                wgpu_parts.1.len(),
                stats(&wgpu_parts.1)
            );
        }
        #[cfg(feature = "cuda")]
        if name == "cuda" {
            cuda_parts(&backends, rows, &blocks);
        }
        // A block's state on the host from the parts read back (patch 0007), alone.
        let reference = Table::build(rows, 1, vec![blocks[0].clone()], cpu())
            .unwrap()
            .0;
        let block = reference.view().blocks()[0].clone();
        let setup = ipir_sp_client::TableSetup::new(rows, RING)
            .unwrap()
            .into_native();
        let (mask, other) = (
            block.preprocessed().mask().to_vec(),
            block.preprocessed().other_mask().unwrap().to_vec(),
        );
        let matrix = ipir_sp_core::device::words(&block).unwrap().words;
        let state: Vec<f64> = (0..7)
            .map(|_| {
                let (mask, other, matrix) = (mask.clone(), other.clone(), matrix.clone());
                let start = Instant::now();
                let made = reinspiring::native::NativePreprocessed::from_two_mask_parts(
                    setup.packing_setup(),
                    mask,
                    other,
                    matrix,
                )
                .unwrap();
                let t = ms(start.elapsed());
                drop(made);
                t
            })
            .collect();
        eprintln!(
            "    a block's state on the host from its parts: {}",
            stats(&state)
        );
        // The CPU's build, and its copies.
        device.compile_on_cpu(true);
        let (mut built, mut copies, mut each) = (vec![], vec![], vec![]);
        for run in 0..3 {
            let timed = build(&device, &placement, rows, blocks.clone(), Pool::Build);
            if run == 0 {
                continue;
            }
            built.push(timed.built);
            copies.push(timed.on_device - timed.built);
            each.extend(
                timed
                    .table
                    .view()
                    .blocks()
                    .iter()
                    .map(|b| ms(b.timing().total)),
            );
        }
        device.compile_on_cpu(false);
        eprintln!(
            "    the CPU's build on the build pool: built {}; a block's compile {}; the copies after it {}; load {}",
            stats(&built),
            stats(&each),
            stats(&copies),
            load()
        );
    }
    set_build_compiles_at_once(0);
}

/// On `cuda`: the build's compiles made `BUILD_COMPILES_AT_ONCE` at a time outside the table, with their parts.
#[cfg(feature = "cuda")]
fn cuda_parts(backends: &Backends, rows: usize, blocks: &[Vec<u16>]) {
    use ipir_sp_core::device::{BlockBuild, BuildPrep};
    let cuda = backends.cuda().unwrap();
    let prep = BuildPrep::for_rows(rows).unwrap();
    let times = Mutex::new(Vec::new());
    for _ in 0..3 {
        let next = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|s| {
            for _ in 0..BUILD_COMPILES_AT_ONCE.min(blocks.len()) {
                s.spawn(|| loop {
                    let i = next.fetch_add(1, Ordering::SeqCst);
                    let Some(cells) = blocks.get(i) else { break };
                    let build = BlockBuild {
                        index: i,
                        rows,
                        cells,
                        prep: &prep,
                    };
                    let traced = cuda.device().compile_traced(&build, false).unwrap();
                    times.lock().unwrap().push(traced.times);
                });
            }
        });
    }
    let times = times.into_inner().unwrap();
    let p = |f: fn(&ipir_sp_core::cuda::CompileTimes) -> f64| {
        median(&times.iter().map(f).collect::<Vec<_>>())
    };
    eprintln!(
        "    cuda, the same compiles {} at once outside the table, medians of {}, ms: allocate {:.2}, upload {:.2}, \
         kernels {:.2} (the card's clock {:.2}), read-back {:.2}, all {:.2}",
        BUILD_COMPILES_AT_ONCE,
        times.len(),
        p(|t| ms(t.allocate)),
        p(|t| ms(t.upload)),
        p(|t| ms(t.kernels)),
        p(|t| t.device_ms),
        p(|t| ms(t.read_back)),
        p(|t| ms(t.total))
    );
}

/// A call made: when it was due and when it was answered (ms from the run's origin).
#[derive(Clone, Copy, Debug)]
struct Call {
    due: f64,
    end: f64,
}

#[test]
#[ignore = "a measurement: minutes, on an idle host"]
fn calls_during_builds() {
    let name = name();
    // The compiles a build makes at once (`UMBRADB_IPIR_SP_MEASURE_AT_ONCE`, by default the build pool's) and the builds
    // made on the device (`UMBRADB_IPIR_SP_MEASURE_BUILDS`, 24 by default).
    let number = |key: &str| {
        std::env::var(key)
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
    };
    set_build_compiles_at_once(number("UMBRADB_IPIR_SP_MEASURE_AT_ONCE").unwrap_or(0));
    let builds = number("UMBRADB_IPIR_SP_MEASURE_BUILDS").unwrap_or(24);
    let backends = backends(&name);
    let device = backends.device(&name).unwrap().clone();
    let placement = backends.placement(Some(&name)).unwrap();
    let (_, small_rows, small_cols) = SETS[0];
    let (_, rows, cols) = SETS[1];
    let answering = build(
        &device,
        &placement,
        small_rows,
        blocks(small_rows, &cells(small_rows, small_cols, 4500)),
        Pool::Build,
    )
    .table;
    let built = blocks(rows, &cells(rows, cols, 4501));
    let (call, _) = call_of(small_rows, 32, 4500);
    let expected = cpu_answers(&answering, &call);
    eprintln!(
        "calls_during_builds on {name}: {} compiles at once; load {}",
        number("UMBRADB_IPIR_SP_MEASURE_AT_ONCE").unwrap_or(BUILD_POOL_COMPILES_AT_ONCE),
        load()
    );
    let (rate, baseline, gap) = (2.0, 10_000.0, 3_000.0);
    let origin = Instant::now();
    let stop = AtomicBool::new(false);
    let made = Mutex::new(Vec::new());
    let mut windows: Vec<(bool, f64, f64)> = Vec::new();
    std::thread::scope(|s| {
        s.spawn(|| {
            for k in 0.. {
                let due = k as f64 * 1e3 / rate;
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
                let answers = answering.respond(&call).unwrap();
                assert_eq!(answers.backend, name, "{:?}", answers.warnings);
                assert!(answers.bytes == expected);
                made.lock().unwrap().push(Call {
                    due,
                    end: ms(origin.elapsed()),
                });
            }
        });
        std::thread::sleep(Duration::from_secs_f64(baseline / 1e3));
        for (on_device, count) in [(true, builds), (false, 3)] {
            device.compile_on_cpu(!on_device);
            for _ in 0..count {
                let start = ms(origin.elapsed());
                let timed = build(&device, &placement, rows, built.clone(), Pool::Build);
                windows.push((on_device, start, ms(origin.elapsed())));
                drop(timed);
                std::thread::sleep(Duration::from_secs_f64(gap / 1e3));
            }
        }
        device.compile_on_cpu(false);
        stop.store(true, Ordering::Relaxed);
    });
    set_build_compiles_at_once(0);
    let calls = made.into_inner().unwrap();
    let during = |on: bool| -> Vec<f64> {
        calls
            .iter()
            .filter(|c| {
                windows
                    .iter()
                    .any(|&(d, start, end)| d == on && c.due < end && c.end > start)
            })
            .map(|c| c.end - c.due)
            .collect()
    };
    let outside: Vec<f64> = calls
        .iter()
        .filter(|c| {
            c.due >= baseline
                && !windows
                    .iter()
                    .any(|&(_, start, end)| c.due < end + 200.0 && c.end > start)
        })
        .map(|c| c.end - c.due)
        .collect();
    let alone: Vec<f64> = calls
        .iter()
        .filter(|c| c.due < baseline - 100.0)
        .map(|c| c.end - c.due)
        .collect();
    let usual = median(&outside);
    let more = |xs: Vec<f64>| xs.iter().map(|x| x - usual).collect::<Vec<_>>();
    let window = |on: bool| {
        windows
            .iter()
            .filter(|w| w.0 == on)
            .map(|w| w.2 - w.1)
            .collect::<Vec<_>>()
    };
    eprintln!(
        "  the 10m table's build: on the device {}; on the CPU (build pool), with its copies {}",
        stats(&window(true)),
        stats(&window(false))
    );
    eprintln!(
        "  calls of 32 to the 1m table, latency from due to answered, ms: alone {}; outside builds {}; during a \
         build on the device {}; during a build on the CPU {}",
        stats(&alone),
        stats(&outside),
        stats(&during(true)),
        stats(&during(false))
    );
    eprintln!(
        "  more than the median outside builds: during a build on the device {}; on the CPU {}; load {}",
        stats(&more(during(true))),
        stats(&more(during(false))),
        load()
    );
}
