//! Times taking cells back from a first pass (patch 0004, `NativeServer::take_back`) against the first pass itself,
//! for one table of the production profile (8,192 × 20,480 by default, random cells): 0, 1,000, 100,000 and 1,000,000
//! changed cells, placed as appended records (49 cells in a row, rows filled one after another) and scattered (cells
//! drawn uniformly), each the median of `runs` runs after a warm-up; then, from 4,096 to 1,000,000 changes, the serial
//! path (calls of 4,095 changes) against one call, which reads the table in parallel from 2^17 changes on. One JSON
//! line a measurement on stdout; from
//! `native/ipir-sp/`:
//!
//! ```sh
//! cargo run --locked --release -p ipir-sp-checks --example take_back_time -- [rows] [cols] [runs]
//! ```
//!
//! The figures are for the machine and its load at the time; run it with nothing else busy.
use ipir_sp::native::{NativeCellChange, NativeServer};
use ipir_sp_checks::respond_digest::{request, table_cells};
use ipir_sp_checks::setup;
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use std::time::Instant;

const RECORD: usize = 49;
const COUNTS: [usize; 4] = [0, 1_000, 100_000, 1_000_000];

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

/// `count` changed cells: appended records (record k at row k mod rows, from column 49 · ⌊k / rows⌋ on; every cell was
/// zero before), or cells drawn uniformly with a random earlier value.
fn changes(placement: &str, count: usize, rows: usize, cols: usize) -> Vec<NativeCellChange> {
    let mut rng = ChaCha20Rng::seed_from_u64(0x7a6b_9000 + count as u64);
    match placement {
        "records" => (0..count)
            .map(|i| {
                let (record, cell) = (i / RECORD, i % RECORD);
                let col = (record / rows) * RECORD + cell;
                assert!(col < cols, "the records fit the table");
                NativeCellChange {
                    row: (record % rows) as u32,
                    col: col as u32,
                    before: 0,
                }
            })
            .collect(),
        _ => (0..count)
            .map(|_| NativeCellChange {
                row: (rng.next_u64() % rows as u64) as u32,
                col: (rng.next_u64() % cols as u64) as u32,
                before: rng.next_u32() as u16,
            })
            .collect(),
    }
}

fn main() {
    let args: Vec<usize> = std::env::args()
        .skip(1)
        .map(|a| a.parse().expect("rows, cols and runs are numbers"))
        .collect();
    let rows = args.first().copied().unwrap_or(8192);
    let cols = args.get(1).copied().unwrap_or(20_480);
    let runs = args.get(2).copied().unwrap_or(9);
    let build = if cfg!(feature = "fast-block-compile") {
        "fast-block-compile on"
    } else {
        "fast-block-compile off"
    };

    let start = Instant::now();
    let table =
        NativeServer::build_with_concurrency(setup(rows, cols), table_cells(rows, cols, 1), 4)
            .unwrap();
    eprintln!(
        "{rows} x {cols} built in {:.1} s ({build}, {} threads)",
        start.elapsed().as_secs_f64(),
        rayon::current_num_threads()
    );
    let asked = request(rows, cols, rows / 3, 81);
    let read = table.read_request(asked.bytes()).unwrap();
    let first = table.first_pass(&read).unwrap();

    let times: Vec<f64> = (0..runs)
        .map(|_| {
            let t = Instant::now();
            let pass = table.first_pass(&read).unwrap();
            let ms = t.elapsed().as_secs_f64() * 1e3;
            assert!(pass == first);
            ms
        })
        .collect();
    let (median, low, high) = summary(times);
    println!(
        "{{\"step\": \"first_pass\", \"rows\": {rows}, \"cols\": {cols}, \"runs\": {runs}, \"medianMs\": {median:.3}, \
         \"lowMs\": {low:.3}, \"highMs\": {high:.3}}}"
    );

    for placement in ["records", "scattered"] {
        for count in COUNTS {
            let changes = changes(placement, count, rows, cols);
            let mut pass = first.clone();
            table.take_back(&read, &mut pass, &changes).unwrap(); // warm-up
            let times: Vec<f64> = (0..runs)
                .map(|_| {
                    let mut pass = first.clone();
                    let t = Instant::now();
                    table.take_back(&read, &mut pass, &changes).unwrap();
                    t.elapsed().as_secs_f64() * 1e3
                })
                .collect();
            let (median, low, high) = summary(times);
            let per_change = if count == 0 {
                0.0
            } else {
                median * 1e6 / count as f64
            };
            println!(
                "{{\"step\": \"take_back\", \"placement\": \"{placement}\", \"changes\": {count}, \"rows\": {rows}, \
                 \"cols\": {cols}, \"runs\": {runs}, \"medianMs\": {median:.4}, \"lowMs\": {low:.4}, \
                 \"highMs\": {high:.4}, \"nsPerChange\": {per_change:.1}}}"
            );
        }
    }

    // The serial path against one call: the same changes taken back in calls of 4,095 changes, which `take_back` runs
    // on the calling thread, and in one call, which reads the table in parallel from 2^17 changes on. These figures set
    // that threshold.
    for placement in ["records", "scattered"] {
        for count in [4_096, 16_384, 65_536, 262_144, 1_000_000] {
            let changes = changes(placement, count, rows, cols);
            for (path, chunk) in [("serial", SERIAL_CHUNK), ("one call", count)] {
                let time = |pass: &mut Vec<u64>| {
                    let t = Instant::now();
                    for part in changes.chunks(chunk) {
                        table.take_back(&read, pass, part).unwrap();
                    }
                    t.elapsed().as_secs_f64() * 1e3
                };
                time(&mut first.clone()); // warm-up
                let (median, low, high) =
                    summary((0..runs).map(|_| time(&mut first.clone())).collect());
                println!(
                    "{{\"step\": \"take_back_path\", \"path\": \"{path}\", \"placement\": \"{placement}\", \
                     \"changes\": {count}, \"medianMs\": {median:.4}, \"lowMs\": {low:.4}, \"highMs\": {high:.4}, \
                     \"nsPerChange\": {:.1}}}",
                    median * 1e6 / count as f64
                );
            }
        }
    }
}

/// Changes a call in the serial comparison: fewer than `take_back`'s parallel path starts at.
const SERIAL_CHUNK: usize = 4_095;
