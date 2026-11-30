//! Times an answer at an earlier state (patch 0005, `NativeServer::respond_earlier`: the first pass, 100,000 cells
//! taken back, the blocks that differ packed with their earlier packing states) against an answer at the current
//! state (`respond`), for one table of the production profile (8,192 × 20,480 by default, random cells), with 1 and 3
//! column blocks differing; and one block's packing state written to bytes (`packing_state_to_bytes`), to a file, read
//! back from the file cold (written and read with the operating system's cache off for it, `F_NOCACHE`) and warm, and
//! made a state again (`packing_state_from_bytes`, its SHA-256 check timed apart). Each figure is the median of `runs`
//! runs after a warm-up; the answers at the earlier state are checked once against the table built whole at that
//! state. One JSON line a measurement on stdout; the files go to `folder` (the system's temporary folder by default)
//! and are removed. From `native/ipir-sp/`:
//!
//! ```sh
//! cargo run --locked --release -p ipir-sp-checks --example chosen_state_time -- [rows] [cols] [runs] [folder]
//! ```
//!
//! The figures are for the machine and its load at the time; run it with nothing else busy.
use ipir_sp::native::{
    packing_state_from_bytes, packing_state_to_bytes, NativeCellChange, NativePreprocessed,
    NativeServer, NativeTiming,
};
use ipir_sp_checks::respond_digest::{request, table_cells};
use ipir_sp_checks::{setup, RING};
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::time::Instant;

const RECORD: usize = 49;
const TAKEN_BACK: usize = 100_000;

/// Median, lowest and highest of the times, in milliseconds.
fn summary(mut ms: Vec<f64>) -> (f64, f64, f64) {
    ms.sort_by(|a, b| a.total_cmp(b));
    let n = ms.len();
    let median = if n % 2 == 1 {
        ms[n / 2]
    } else {
        (ms[n / 2 - 1] + ms[n / 2]) / 2.0
    };
    (median, ms[0], ms[n - 1])
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1e3
}

fn stage_ms(timing: &NativeTiming) -> [f64; 4] {
    [
        timing.deserialize,
        timing.matrix_vector,
        timing.packing,
        timing.serialization,
    ]
    .map(|d| d.as_secs_f64() * 1e3)
}

/// Prints one answer measurement: the whole call and its four stages, medians of the runs.
fn report(step: &str, extra: &str, runs: Vec<(f64, [f64; 4])>) {
    let n = runs.len();
    let (median, low, high) = summary(runs.iter().map(|r| r.0).collect());
    let stage = |i: usize| summary(runs.iter().map(|r| r.1[i]).collect()).0;
    println!(
        "{{\"step\": \"{step}\"{extra}, \"runs\": {n}, \"medianMs\": {median:.3}, \"lowMs\": {low:.3}, \
         \"highMs\": {high:.3}, \"readMs\": {:.3}, \"firstPassMs\": {:.3}, \"packingMs\": {:.3}, \
         \"encodingMs\": {:.3}}}",
        stage(0),
        stage(1),
        stage(2),
        stage(3)
    );
}

/// The operating system's cache off for this file (macOS `F_NOCACHE`): what is written through it is not kept, and
/// what is read through it is read from the disk.
fn uncached(file: &std::fs::File) {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: fcntl on an open descriptor this process owns, with an integer argument.
        let rc = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_NOCACHE, 1) };
        assert_eq!(rc, 0, "F_NOCACHE");
    }
    #[cfg(not(target_os = "macos"))]
    let _ = file.as_raw_fd();
}

fn write_uncached(path: &Path, bytes: &[u8]) {
    let mut file = std::fs::File::create(path).unwrap();
    uncached(&file);
    file.write_all(bytes).unwrap();
    file.sync_all().unwrap();
}

fn read_uncached(path: &Path) -> Vec<u8> {
    let mut file = std::fs::File::open(path).unwrap();
    uncached(&file);
    let mut out = Vec::with_capacity(file.metadata().unwrap().len() as usize);
    file.read_to_end(&mut out).unwrap();
    out
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let number = |i: usize, default: usize| {
        args.get(i)
            .map(|a| a.parse().expect("rows, cols and runs are numbers"))
            .unwrap_or(default)
    };
    let (rows, cols, runs) = (number(0, 8192), number(1, 20_480), number(2, 9));
    let folder = args
        .get(3)
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let blocks = cols / RING;
    let build = if cfg!(feature = "fast-block-compile") {
        "fast-block-compile on"
    } else {
        "fast-block-compile off"
    };

    let cells = table_cells(rows, cols, 5);
    let start = Instant::now();
    let table = NativeServer::build_with_concurrency(setup(rows, cols), cells.clone(), 4).unwrap();
    eprintln!(
        "{rows} x {cols} built in {:.1} s ({build}, {} threads)",
        start.elapsed().as_secs_f64(),
        rayon::current_num_threads()
    );
    let asked = request(rows, cols, rows / 3, 82);
    let bytes = asked.bytes();
    let shape = format!(", \"rows\": {rows}, \"cols\": {cols}");

    table.respond(bytes).unwrap(); // warm-up
    let current: Vec<_> = (0..runs)
        .map(|_| {
            let t = Instant::now();
            let (_, timing) = table.respond(bytes).unwrap();
            (ms(t), stage_ms(&timing))
        })
        .collect();
    report("respond", &shape, current);

    for differing in [1usize, 3] {
        let which: Vec<usize> = if differing == 1 {
            vec![blocks / 2]
        } else {
            vec![0, blocks / 2, blocks - 1]
        };
        // The earlier state: 100,000 cells of those blocks, as records (49 cells side by side in a row, rows filled
        // one after another, the blocks in turn), were empty then (zeros), so they are taken back with zero.
        let mut earlier = cells.clone();
        let changes: Vec<NativeCellChange> = (0..TAKEN_BACK)
            .map(|i| {
                let record = i / RECORD;
                let block = which[record % differing];
                let slot = record / differing;
                let (row, col) = (
                    slot % rows,
                    block * RING + (slot / rows) * RECORD + i % RECORD,
                );
                earlier[col * rows + row] = 0;
                NativeCellChange {
                    row: row as u32,
                    col: col as u32,
                    before: 0,
                }
            })
            .collect();
        // Those blocks' packing states at the earlier state, each compiled alone from its cells then.
        let one = setup(rows, RING);
        let compiled: Vec<_> = which
            .iter()
            .map(|&b| {
                let block = earlier[b * rows * RING..(b + 1) * rows * RING].to_vec();
                NativeServer::compile_block(&one, block).unwrap()
            })
            .collect();
        let mut chosen: Vec<Option<&NativePreprocessed>> = vec![None; blocks];
        for (&b, block) in which.iter().zip(&compiled) {
            chosen[b] = Some(block.preprocessed());
        }
        let (got, _) = table.respond_earlier(bytes, &changes, &chosen).unwrap();
        let then = NativeServer::build_with_concurrency(setup(rows, cols), earlier, 4).unwrap();
        assert!(
            got == then.respond(bytes).unwrap().0,
            "the answer at the earlier state is the table built whole at it"
        );
        drop(then);
        let earlier_runs: Vec<_> = (0..runs)
            .map(|_| {
                let t = Instant::now();
                let (_, timing) = table.respond_earlier(bytes, &changes, &chosen).unwrap();
                (ms(t), stage_ms(&timing))
            })
            .collect();
        report(
            "respond_earlier",
            &format!("{shape}, \"blocksDiffering\": {differing}, \"cellsTakenBack\": {TAKEN_BACK}"),
            earlier_runs,
        );
    }

    // One block's packing state to bytes, to a file, and back.
    let one = setup(rows, RING);
    let state = table.packing_state(0).unwrap();
    let label = b"timed table, block 0";
    let stored = packing_state_to_bytes(&one, state, label).unwrap();
    let to_bytes: Vec<f64> = (0..runs)
        .map(|_| {
            let t = Instant::now();
            let x = packing_state_to_bytes(&one, state, label).unwrap();
            let elapsed = ms(t);
            assert!(x == stored);
            elapsed
        })
        .collect();
    let (median, low, high) = summary(to_bytes);
    println!(
        "{{\"step\": \"packing_state_to_bytes\", \"rows\": {rows}, \"bytes\": {}, \"runs\": {runs}, \
         \"medianMs\": {median:.3}, \"lowMs\": {low:.3}, \"highMs\": {high:.3}}}",
        stored.len()
    );
    let mut rng = ChaCha20Rng::seed_from_u64(0x0905_7000);
    let paths: Vec<PathBuf> = (0..runs)
        .map(|_| folder.join(format!("packing-state-{:016x}.bin", rng.next_u64())))
        .collect();
    let writes: Vec<f64> = paths
        .iter()
        .map(|path| {
            let t = Instant::now();
            write_uncached(path, &stored);
            ms(t)
        })
        .collect();
    let (median, low, high) = summary(writes);
    println!(
        "{{\"step\": \"write_file\", \"cache\": \"off\", \"bytes\": {}, \"runs\": {runs}, \"medianMs\": {median:.3}, \
         \"lowMs\": {low:.3}, \"highMs\": {high:.3}}}",
        stored.len()
    );
    let parse = |bytes: &[u8]| {
        let t = Instant::now();
        let back = packing_state_from_bytes(&one, bytes, label).unwrap();
        let elapsed = ms(t);
        assert!(back.mask() == state.mask());
        elapsed
    };
    for cache in ["cold", "warm"] {
        let mut read = Vec::new();
        let mut made = Vec::new();
        for path in &paths {
            let t = Instant::now();
            let bytes = if cache == "cold" {
                read_uncached(path)
            } else {
                std::fs::read(path).unwrap()
            };
            read.push(ms(t));
            assert!(bytes == stored);
            made.push(parse(&bytes));
        }
        let (median, low, high) = summary(read);
        let (made_median, made_low, made_high) = summary(made);
        println!(
            "{{\"step\": \"read_file\", \"cache\": \"{cache}\", \"bytes\": {}, \"runs\": {runs}, \
             \"medianMs\": {median:.3}, \"lowMs\": {low:.3}, \"highMs\": {high:.3}, \"fromBytesMedianMs\": \
             {made_median:.3}, \"fromBytesLowMs\": {made_low:.3}, \"fromBytesHighMs\": {made_high:.3}}}",
            stored.len()
        );
        if cache == "cold" {
            // The files are now in the cache: read each once more before the warm reads.
            for path in &paths {
                std::fs::read(path).unwrap();
            }
        }
    }
    let digest: Vec<f64> = (0..runs)
        .map(|_| {
            let t = Instant::now();
            let mut d = Sha256::new();
            d.update(&stored[..200]);
            d.update(&stored[232..]);
            let d = d.finalize();
            let elapsed = ms(t);
            assert_eq!(d[..], stored[200..232]);
            elapsed
        })
        .collect();
    let (median, low, high) = summary(digest);
    println!(
        "{{\"step\": \"sha256_of_state\", \"bytes\": {}, \"runs\": {runs}, \"medianMs\": {median:.3}, \
         \"lowMs\": {low:.3}, \"highMs\": {high:.3}}}",
        stored.len() - 32
    );
    for path in &paths {
        std::fs::remove_file(path).unwrap();
    }
}
