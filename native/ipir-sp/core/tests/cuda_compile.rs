//! Column blocks compiled on this host's NVIDIA card by the `cuda` backend's block build:
//!
//! - a block built on the card gives the benchmark's digest of every output word (the hint masks, both public masks,
//!   the compiled matrix; `tests/data/benchmark-block-build.json`), for its blocks of 2,048 rows, and with
//!   `UMBRADB_IPIR_SP_LARGE=1` for every shape there (to 32,768 rows);
//! - calls made while a block of their table is compiled on the card are answered on it with the CPU's bytes, and the
//!   block, once served, equals the CPU's;
//! - a compile the card does not make (a fault of the shared layer, no room in the memory budget) is the CPU's, with a
//!   warning, and the table goes on with the CPU's bytes; what a compile holds is counted until its block is installed;
//! - a table's build compiles every served block on the card and installs it there, none copied from the host, and
//!   equals the CPU's; a block the card does not compile (a fault, no room in the memory budget) is the CPU's, with a
//!   warning, and the build goes on;
//! - the card's memory is back where it was once the tables are released.
//!
//! The run of changes compiled on the card beside a table on the CPU is in `device_compile.rs`. Each test is skipped,
//! with the reason, where `cuda` did not pass its probe, and fails there instead with `UMBRADB_IPIR_SP_GPU_REQUIRED=1`;
//! they run one at a time, so that the memory read is this test's.
#![cfg(feature = "cuda")]

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::cuda::{build_footprint, CudaBackend};
use ipir_sp_core::device::{BlockBuild, BuildPrep, Device, Fault};
use ipir_sp_core::probe::CUDA;
use ipir_sp_core::{Backends, Settings, Table, CPU};
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// One test at a time.
fn serial() -> MutexGuard<'static, ()> {
    static SERIAL: Mutex<()> = Mutex::new(());
    SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The tests' `cuda` backend as its own type, or `None` (printed) where it did not pass its probe.
fn cuda() -> Option<&'static Arc<CudaBackend>> {
    device_or_skip(CUDA)?;
    probed().cuda()
}

fn large() -> bool {
    std::env::var("UMBRADB_IPIR_SP_LARGE").is_ok_and(|v| v == "1")
}

/// The benchmark's cells of one column block: `rows` × 2,048, column-major, one `u32` of
/// `ChaCha20Rng::seed_from_u64(seed)` a cell, cut to 16 bits.
fn bench_cells(rows: usize, seed: u64) -> Vec<u16> {
    let mut rng = ChaCha20Rng::seed_from_u64(seed);
    (0..rows * RING).map(|_| rng.next_u32() as u16).collect()
}

/// Little-endian words into a hash, as the benchmark hashes its digests.
fn update(h: &mut Sha256, words: &[u64]) {
    for chunk in words.chunks(1 << 12) {
        h.update(
            chunk
                .iter()
                .flat_map(|x| x.to_le_bytes())
                .collect::<Vec<u8>>(),
        );
    }
}

fn median(mut ms: Vec<f64>) -> f64 {
    ms.sort_by(f64::total_cmp);
    ms.get(ms.len() / 2).copied().unwrap_or(f64::NAN)
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1e3
}

#[test]
fn a_block_built_on_the_card_has_the_benchmarks_digest() {
    let _one = serial();
    let Some(cuda) = cuda() else { return };
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/data/benchmark-block-build.json");
    let v: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    // The digest hashes the matrix's storage label the benchmark's CPU had (`i32`), then the canonical words.
    assert_eq!(v["storage"], "i32");
    let mut checked = 0;
    for e in v["blocks"].as_array().unwrap() {
        let (rows, seed) = (
            e["rows"].as_u64().unwrap() as usize,
            e["seed"].as_u64().unwrap(),
        );
        if rows != 2048 && !large() {
            continue;
        }
        let prep = BuildPrep::for_rows(rows).unwrap();
        let cells = bench_cells(rows, seed);
        let build = BlockBuild {
            index: 0,
            rows,
            cells: &cells,
            prep: &prep,
        };
        let traced = cuda.device().compile_traced(&build, true).unwrap();
        let built = &traced.built;
        let q = prep.q;
        assert!(built.mask.iter().chain(&built.other_mask).all(|&w| w < q));
        let mut hints = Sha256::new();
        update(&mut hints, traced.hint_masks.as_ref().unwrap());
        let hints = hints.finalize();
        let mut packing = Sha256::new();
        update(&mut packing, &built.mask);
        update(&mut packing, &built.other_mask);
        packing.update("i32");
        update(&mut packing, &[RING as u64, 2 * RING as u64, q]);
        let canonical: Vec<u64> = built
            .matrix
            .iter()
            .map(|&x| i128::from(x).rem_euclid(i128::from(q)) as u64)
            .collect();
        update(&mut packing, &canonical);
        let packing = packing.finalize();
        let mut all = Sha256::new();
        all.update(hints);
        all.update(packing);
        let what = format!("{rows} rows, seed {seed}");
        assert_eq!(hex(&hints), e["hints"].as_str().unwrap(), "{what}: hints");
        assert_eq!(
            hex(&packing),
            e["packing"].as_str().unwrap(),
            "{what}: the masks and the matrix"
        );
        assert_eq!(
            hex(&all.finalize()),
            e["digest"].as_str().unwrap(),
            "{what}"
        );
        eprintln!("{what}: the benchmark's digest; {:?}", traced.times);
        checked += 1;
    }
    assert!(checked >= 8, "{checked} blocks");
}

#[test]
fn calls_made_while_a_block_is_compiled_on_the_card_are_answered_on_it_with_the_cpus_bytes() {
    let _one = serial();
    let Some(cuda) = cuda() else { return };
    let rows = 4096;
    let first = cells(rows, 2 * RING, 901);
    let on_card = table_on(CUDA, rows, 2, &first);
    let (on_cpu, _) = table(rows, 2, &first);
    let (call, _) = call_of(rows, 32, 900);
    let before = cuda.compile_counts();
    let mut outside = Vec::new();
    for _ in 0..8 {
        let start = Instant::now();
        assert_eq!(on_card.respond(&call).unwrap().backend, CUDA);
        outside.push(ms(start.elapsed()));
    }
    let (mut during, mut compiles) = (Vec::new(), Vec::new());
    for round in 0..6u32 {
        let index = round as usize % 2;
        let fresh = cells(rows, RING, 910 + round);
        let expected = on_cpu.respond(&call).unwrap();
        let generation = on_card.generation();
        let compiling = AtomicBool::new(true);
        let ((start, end, prepared), calls) = std::thread::scope(|s| {
            let caller = s.spawn(|| {
                let mut calls = Vec::new();
                while compiling.load(Ordering::Acquire) {
                    let start = Instant::now();
                    let answers = on_card.respond(&call).unwrap();
                    calls.push((start, Instant::now(), answers));
                }
                calls
            });
            // Let the caller start before the compile does.
            std::thread::sleep(Duration::from_millis(5));
            let start = Instant::now();
            let prepared = on_card.prepare_block(index, Some(&fresh), &[]).unwrap();
            let end = Instant::now();
            compiling.store(false, Ordering::Release);
            ((start, end, prepared), caller.join().unwrap())
        });
        compiles.push(ms(end - start));
        for (s, e, answers) in &calls {
            assert_eq!(answers.backend, CUDA, "{:?}", answers.warnings);
            assert!(answers.warnings.is_empty(), "{:?}", answers.warnings);
            assert_eq!(answers.generation, generation);
            assert!(
                answers.bytes == expected.bytes,
                "round {round}: a call made during the compile"
            );
            if *s >= start && *e <= end {
                during.push(ms(*e - *s));
            }
        }
        let served = on_card.serve(&[prepared.id]).unwrap();
        assert!(served.warnings.is_empty(), "{:?}", served.warnings);
        let twin = on_cpu.prepare_block(index, Some(&fresh), &[]).unwrap();
        on_cpu.serve(&[twin.id]).unwrap();
        let (a, b) = (
            on_card.respond(&call).unwrap(),
            on_cpu.respond(&call).unwrap(),
        );
        assert_eq!((a.backend.as_str(), b.backend.as_str()), (CUDA, CPU));
        assert!(a.bytes == b.bytes, "round {round}: the block once served");
        assert!(on_card.published_masks() == on_cpu.published_masks());
    }
    let counts = cuda.compile_counts();
    assert_eq!(
        (
            counts.compiled - before.compiled,
            counts.fell_back - before.fell_back,
            counts.installed - before.installed
        ),
        (6, 0, 6),
        "{counts:?}"
    );
    assert!(
        !during.is_empty(),
        "no call was made and answered within a compile"
    );
    eprintln!(
        "a block of {rows} rows compiled on the card, median {:.1} ms; a call of 32 while it compiles: {} calls, median \
         {:.1} ms, max {:.1} ms; alone: median {:.1} ms",
        median(compiles),
        during.len(),
        median(during.clone()),
        during.iter().copied().fold(0.0, f64::max),
        median(outside)
    );
}

/// The backends of a process of its own, probed with `settings`; its `cuda` must pass.
fn process(settings: Settings) -> Backends {
    let backends = Backends::probe(test_settings(settings)).unwrap();
    assert!(
        backends.device(CUDA).is_some(),
        "{}",
        backends.report().summary()
    );
    backends
}

fn on(backends: &Backends, rows: usize, capacity: usize, cells: &[u16]) -> Table {
    let (table, _) = Table::build_placed(
        rows,
        capacity,
        blocks(rows, cells),
        &backends.placement(Some(CUDA)).unwrap(),
    )
    .unwrap();
    assert_eq!(table.backend(), CUDA, "{:?}", table.info().backend_reason);
    table
}

/// The table on the card answers as the one on the CPU, on the card, and publishes the same masks.
fn assert_same(on_card: &Table, on_cpu: &Table, rows: usize, n: u64) {
    let (call, _) = call_of(rows, 32, n);
    let answers = on_card.respond(&call).unwrap();
    assert_eq!(answers.backend, CUDA, "{:?}", answers.warnings);
    assert!(answers.bytes == on_cpu.respond(&call).unwrap().bytes);
    assert!(on_card.published_masks() == on_cpu.published_masks());
}

#[test]
fn a_compile_the_card_does_not_make_is_the_cpus_with_a_warning() {
    let _one = serial();
    if cuda().is_none() {
        return;
    }
    let rows = 2048;
    let first = cells(rows, 2 * RING, 921);
    let run: Vec<u16> = (0..40).map(|i| 0x4000 + i).collect();
    let only = Settings {
        order: Some(vec![CUDA.to_string(), CPU.to_string()]),
        ..Settings::default()
    };
    // A fault of the shared layer: the device refuses the compile's buffers.
    {
        let backends = process(only.clone());
        let own = backends.device(CUDA).unwrap();
        let on_card = on(&backends, rows, 2, &first);
        let (on_cpu, _) = table(rows, 2, &first);
        let base = own.compile_counts();
        own.inject(Fault::Compile);
        for t in [&on_card, &on_cpu] {
            t.write(5, 100, &run).unwrap();
        }
        let done = on_card.compile_block(0).unwrap();
        assert_eq!(done.warnings.len(), 1, "{:?}", done.warnings);
        assert!(
            done.warnings[0].starts_with(
                "block 0 was compiled on the CPU: the cuda backend did not compile it on its device (out of memory"
            ),
            "{}",
            done.warnings[0]
        );
        on_cpu.compile_block(0).unwrap();
        assert_same(&on_card, &on_cpu, rows, 920);
        let counts = own.compile_counts();
        assert_eq!(
            (
                counts.compiled - base.compiled,
                counts.fell_back - base.fell_back
            ),
            (0, 1),
            "{counts:?}"
        );
        assert_eq!(own.building_bytes(), 0, "a failed compile holds nothing");
    }
    // A memory budget that holds the table and a call of 32, and half a compile: the compile is the CPU's. With room
    // for a whole compile, it is the card's, its block's bytes counted until the block is installed.
    let backends = process(only.clone());
    let footprint = backends
        .cuda()
        .unwrap()
        .device()
        .footprint(rows, 2)
        .unwrap();
    let need = build_footprint(rows);
    let room = footprint.resident + footprint.scratch;
    for (budget, on_the_card) in [
        (room + (need.working + need.block) / 2, false),
        (room + need.working + need.block, true),
    ] {
        let backends = process(Settings {
            memory_budget: Some(budget),
            ..only.clone()
        });
        let own = backends.device(CUDA).unwrap();
        let on_card = on(&backends, rows, 2, &first);
        let (on_cpu, _) = table(rows, 2, &first);
        // The build's blocks on the card (a call brings them there): what their compiles held is let go.
        assert_same(&on_card, &on_cpu, rows, 921);
        assert_eq!(own.building_bytes(), 0);
        let base = own.compile_counts();
        own.hold_uploads(true);
        for t in [&on_card, &on_cpu] {
            t.write(7, 2 * RING - 40, &run).unwrap();
        }
        let done = on_card.compile_block(0).unwrap();
        on_cpu.compile_block(0).unwrap();
        if on_the_card {
            assert!(done.warnings.is_empty(), "{:?}", done.warnings);
            assert_eq!(own.building_bytes(), need.block, "the block, not installed");
        } else {
            assert_eq!(done.warnings.len(), 1, "{:?}", done.warnings);
            assert!(
                done.warnings[0].contains("no room in the memory budget"),
                "{}",
                done.warnings[0]
            );
            assert_eq!(own.building_bytes(), 0);
        }
        // The call brings the card up to date: installs the block, or copies the CPU's.
        assert_same(&on_card, &on_cpu, rows, 922);
        own.hold_uploads(false);
        assert_eq!(own.building_bytes(), 0);
        let counts = own.compile_counts();
        assert_eq!(
            (
                counts.compiled - base.compiled,
                counts.fell_back - base.fell_back,
                counts.installed - base.installed
            ),
            if on_the_card { (1, 0, 1) } else { (0, 1, 0) },
            "{counts:?}"
        );
    }
    drop(backends);
}

#[test]
fn a_table_built_on_the_card_has_every_block_compiled_and_installed_there() {
    let _one = serial();
    if cuda().is_none() {
        return;
    }
    let only = Settings {
        order: Some(vec![CUDA.to_string(), CPU.to_string()]),
        ..Settings::default()
    };
    let backends = process(only.clone());
    let cuda = backends.cuda().unwrap();
    let own = backends.device(CUDA).unwrap();
    // Once before the memory is read: the streams of the compiles a build makes at once exist from then on.
    drop(on(&backends, 2048, 4, &cells(2048, 4 * RING, 960)));
    let (free, total) = cuda.memory_settled().unwrap();
    // Every served block of a build compiled on the card and installed there, none copied from the host; the table the
    // CPU's.
    let mut kept = Vec::new();
    for (rows, capacity, served, salt) in [(2048, 4, 4, 961), (4096, 3, 3, 962), (6144, 2, 1, 963)]
    {
        let (counts, uploads) = (own.compile_counts(), own.upload_counts());
        let first = cells(rows, served * RING, salt);
        let on_card = on(&backends, rows, capacity, &first);
        assert!(
            on_card.build_warnings().is_empty(),
            "{:?}",
            on_card.build_warnings()
        );
        let (on_cpu, _) = table(rows, capacity, &first);
        assert_same(&on_card, &on_cpu, rows, u64::from(salt));
        let now = own.compile_counts();
        let served = served as u64;
        assert_eq!(
            (
                now.compiled - counts.compiled,
                now.fell_back - counts.fell_back,
                now.installed - counts.installed
            ),
            (served, 0, served),
            "{now:?}"
        );
        assert_eq!(own.upload_counts(), uploads, "copied from the host");
        assert_eq!(own.building_bytes(), 0);
        kept.push(on_card);
    }
    // A fault of the shared layer at one block: that block is the CPU's, with the warning, the others the card's.
    own.inject(Fault::Compile);
    let (counts, uploads) = (own.compile_counts(), own.upload_counts());
    let first = cells(2048, 3 * RING, 964);
    let on_card = on(&backends, 2048, 4, &first);
    let warnings = on_card.build_warnings();
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(
        warnings[0].contains(
            " was compiled on the CPU: the cuda backend did not compile it on its device (out of memory"
        ),
        "{}",
        warnings[0]
    );
    assert_same(&on_card, &table(2048, 4, &first).0, 2048, 964);
    let now = own.compile_counts();
    assert_eq!(
        (
            now.compiled - counts.compiled,
            now.fell_back - counts.fell_back,
            now.installed - counts.installed
        ),
        (2, 1, 2),
        "{now:?}"
    );
    assert_eq!(own.upload_counts().blocks - uploads.blocks, 1);
    drop((kept, on_card));
    // Half a compile's room in the memory budget beside the table and a call: every block of the build is the CPU's.
    {
        let footprint = cuda.device().footprint(2048, 4).unwrap();
        let need = build_footprint(2048);
        let tight = process(Settings {
            memory_budget: Some(
                footprint.resident + footprint.scratch + (need.working + need.block) / 2,
            ),
            ..only.clone()
        });
        let own = tight.device(CUDA).unwrap();
        let first = cells(2048, 3 * RING, 971);
        let on_card = on(&tight, 2048, 4, &first);
        let warnings = on_card.build_warnings();
        assert_eq!(warnings.len(), 3, "{warnings:?}");
        assert!(
            warnings
                .iter()
                .all(|w| w.contains("no room in the memory budget: a block's compile needs")),
            "{warnings:?}"
        );
        assert_same(&on_card, &table(2048, 4, &first).0, 2048, 971);
        let counts = own.compile_counts();
        assert_eq!(
            (counts.compiled, counts.fell_back, counts.installed),
            (0, 3, 0),
            "{counts:?}"
        );
        assert_eq!(own.upload_counts().blocks, 3);
    }
    // Released, the tables leave nothing on the card.
    assert_eq!(own.total_device_bytes(), 0);
    assert_eq!(own.building_bytes(), 0);
    let started = Instant::now();
    let mut after = cuda.memory_settled().unwrap().0;
    // Other programs share the card: give them a moment if they took memory meanwhile.
    while after + (2 << 20) < free && started.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(200));
        after = cuda.memory_settled().unwrap().0;
    }
    let mib = |bytes: u64| bytes as f64 / f64::from(1 << 20);
    eprintln!(
        "the card's memory in use: {:.1} MiB before the builds, {:.1} MiB after the tables were released",
        mib(total - free),
        mib(total - after)
    );
    assert!(
        after + (2 << 20) >= free,
        "{:.1} MiB more in use than before the builds",
        mib(free - after)
    );
}

#[test]
fn the_cards_memory_is_back_where_it_was_once_the_tables_are_released() {
    let _one = serial();
    let Some(cuda) = cuda() else { return };
    let (rows, small) = (4096, 2048);
    // Two tables, each compiling a block on the card at once with the other.
    let run = |held: bool| {
        let a = table_on(CUDA, rows, 3, &cells(rows, 2 * RING, 931));
        let b = table_on(CUDA, small, 2, &cells(small, RING, 932));
        // The builds' blocks, compiled on the card, are installed there by a call each.
        for (t, rows) in [(&a, rows), (&b, small)] {
            let (call, _) = call_of(rows, 32, 935);
            assert_eq!(t.respond(&call).unwrap().backend, CUDA);
        }
        let (fresh, record) = (cells(rows, RING, 933), cells(small, RING, 934));
        if held {
            cuda.hold_uploads(true);
        }
        std::thread::scope(|s| {
            s.spawn(|| {
                let prepared = a.prepare_block(2, Some(&fresh), &[]).unwrap();
                a.serve(&[prepared.id]).unwrap();
            });
            s.spawn(|| {
                let prepared = b.prepare_block(1, Some(&record), &[]).unwrap();
                b.serve(&[prepared.id]).unwrap();
            });
        });
        let used = cuda.memory_settled().unwrap();
        if !held {
            // The calls install the blocks, if the copying thread has not yet.
            for (t, rows) in [(&a, rows), (&b, small)] {
                let (call, _) = call_of(rows, 32, 930);
                assert_eq!(t.respond(&call).unwrap().backend, CUDA);
            }
        }
        (a, b, used)
    };
    // Once before the memory is read: the streams two compiles at once take exist from then on.
    drop(run(false));
    let (free, total) = cuda.memory_settled().unwrap();
    let before = cuda.compile_counts();
    // Installed, then released.
    let (a, b, (during, _)) = run(false);
    drop((a, b));
    // Compiled and not installed (the copies held), then released: their copies on the card go with the tables.
    let (a, b, _) = run(true);
    assert!(cuda.building_bytes() > 0);
    drop((a, b));
    cuda.hold_uploads(false);
    let started = Instant::now();
    while cuda.building_bytes() != 0 && started.elapsed() < Duration::from_secs(60) {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(cuda.building_bytes(), 0);
    assert_eq!(cuda.total_device_bytes(), 0);
    // Each run: the builds' three blocks and two blocks compiled on the card; the held run's two not installed.
    let counts = cuda.compile_counts();
    assert_eq!(counts.compiled - before.compiled, 10, "{counts:?}");
    assert_eq!(counts.installed - before.installed, 8, "{counts:?}");
    let mut after = cuda.memory_settled().unwrap().0;
    // Other programs share the card: give them a moment if they took memory meanwhile.
    while after + (2 << 20) < free && started.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(200));
        after = cuda.memory_settled().unwrap().0;
    }
    let mib = |bytes: u64| bytes as f64 / f64::from(1 << 20);
    eprintln!(
        "the card's memory in use: {:.1} MiB before, {:.1} MiB with the tables and two compiles, {:.1} MiB after (of \
         {:.0} MiB)",
        mib(total - free),
        mib(total - during),
        mib(total - after),
        mib(total)
    );
    assert!(
        after + (2 << 20) >= free,
        "{:.1} MiB more in use than before the tables",
        mib(free - after)
    );
}
