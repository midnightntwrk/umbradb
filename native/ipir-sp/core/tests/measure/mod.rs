//! What the measurements of a column block's update on a device share (`metal_measure.rs`, `gpu_measure.rs`): tables
//! with every block served, a record written into a block, one block's updates with the parts of each compile, and a
//! chain block's six updates while a caller makes calls of 32 at a fixed rate, with what a call waits.
#![allow(dead_code)]

use crate::common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::device::DeviceAnswerBackend;
use ipir_sp_core::{AnswerBackend, Table};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The machine's load average.
pub fn load() -> String {
    let command = if cfg!(target_os = "macos") {
        std::process::Command::new("sysctl")
            .args(["-n", "vm.loadavg"])
            .output()
    } else {
        std::process::Command::new("cat")
            .arg("/proc/loadavg")
            .output()
    };
    command
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

/// `{n, p50, p90, max}` of `xs`, in milliseconds.
pub fn stats(xs: &[f64]) -> String {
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

pub fn median(xs: &[f64]) -> f64 {
    let mut s = xs.to_vec();
    s.sort_by(f64::total_cmp);
    let n = s.len();
    if n % 2 == 1 {
        s[n / 2]
    } else {
        (s[n / 2 - 1] + s[n / 2]) / 2.0
    }
}

pub fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1e3
}

/// A table of `rows` × `cols`, every block served, on `placement`.
pub fn full_table(
    placement: &[Arc<dyn AnswerBackend>],
    rows: usize,
    cols: usize,
    salt: u32,
) -> Table {
    let cells = cells(rows, cols, salt);
    let table = Table::build_placed(rows, cols / RING, blocks(rows, &cells), placement)
        .unwrap()
        .0;
    let (call, _) = call_of(rows, 1, u64::from(salt));
    table.respond(&call).unwrap();
    table
}

/// A record of 49 cells written into block `block` of `table`, at a row and column drawn from `n`.
pub fn write_record(table: &Table, block: usize, n: u64) {
    let rows = table.rows();
    let row = (n as usize * 7919 + 13) % rows;
    let col = block * RING + (n as usize * 104_729) % (RING - 49);
    let run: Vec<u16> = (0..49)
        .map(|i| cell(i + n as usize * 64, 977) | 1)
        .collect();
    table.write(row, col, &run).unwrap();
}

/// Waits until `device` has installed `count` blocks, polling.
pub fn until_installed(device: &dyn DeviceAnswerBackend, count: u64) {
    let deadline = Instant::now() + Duration::from_secs(60);
    while device.compile_counts().installed < count {
        assert!(Instant::now() < deadline, "the blocks were not installed");
        std::thread::sleep(Duration::from_micros(100));
    }
}

/// Where one compile's time went on the device, in milliseconds (each backend's timing of a compile).
#[derive(Clone, Copy, Debug, Default)]
pub struct Parts {
    /// The buffers made.
    pub buffers: f64,
    /// The cells copied in (or queued for the device).
    pub upload: f64,
    /// From the submission to its completion, on the host.
    pub kernels: f64,
    /// The device's own time, when it tells.
    pub device: Option<f64>,
    pub read_back: f64,
    /// The device's side of the compile in all.
    pub total: f64,
}

/// A backend's timings since the last call: each compile's parts, and each install's time in milliseconds.
pub type Timings<'a> = &'a dyn Fn() -> (Vec<Parts>, Vec<f64>);

/// A series of one block's updates, in milliseconds.
#[derive(Default)]
pub struct Series {
    /// From the compile's call to the block installed in the table on the device.
    pub update: Vec<f64>,
    /// `compile_block` alone: until the block is put in place in the table (on the host).
    pub compile: Vec<f64>,
    /// The device's parts of each compile.
    pub parts: Vec<Parts>,
    /// Each install.
    pub installs: Vec<f64>,
    /// The CPU's compile of the same block, when asked.
    pub cpu: Vec<f64>,
}

/// One block's update on the device, `n` times after 3 warm-ups, block after block of `on_device`; with `on_cpu`,
/// each followed by the CPU's compile of the same block there.
pub fn updates(
    device: &dyn DeviceAnswerBackend,
    timings: Timings<'_>,
    on_device: &Table,
    on_cpu: Option<&Table>,
    first: u64,
    n: usize,
) -> Series {
    let blocks = on_device.served();
    let mut s = Series::default();
    timings();
    for i in 0..3 + n as u64 {
        let k = first + i;
        let block = k as usize % blocks;
        write_record(on_device, block, k);
        if let Some(t) = on_cpu {
            write_record(t, block, k);
        }
        let installed = device.compile_counts().installed;
        let start = Instant::now();
        let done = on_device.compile_block(block).unwrap();
        let compiled = start.elapsed();
        until_installed(device, installed + 1);
        let whole = start.elapsed();
        assert!(done.warnings.is_empty(), "{:?}", done.warnings);
        let on_the_cpu = on_cpu.map(|t| {
            let start = Instant::now();
            t.compile_block(block).unwrap();
            start.elapsed()
        });
        let (builds, installs) = timings();
        if i < 3 {
            continue;
        }
        s.update.push(ms(whole));
        s.compile.push(ms(compiled));
        s.parts.extend(builds);
        s.installs.extend(installs);
        s.cpu.extend(on_the_cpu.map(ms));
    }
    s
}

pub fn print_parts(s: &Series) {
    let part = |f: fn(&Parts) -> f64| median(&s.parts.iter().map(f).collect::<Vec<_>>());
    let device_total = part(|t| t.total);
    eprintln!(
        "    medians, ms: buffers {:.2}, cells copied in {:.2}, kernels (submission to completion) {:.2}, device {:.2}, \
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

/// After the back-to-back updates of `on_device` (first record `first`, `n` after 3 warm-ups), the CPU's table catches
/// up with them, and the two answer a call of 32 the same, the device's on it (backend `name`).
pub fn caught_up(on_device: &Table, on_cpu: &Table, name: &str, first: u64, n: usize) {
    for block in 0..on_cpu.served() {
        for i in 0..(3 + n) as u64 {
            if (first + i) as usize % on_cpu.served() == block {
                write_record(on_cpu, block, first + i);
            }
        }
        on_cpu.compile_block(block).unwrap();
    }
    let (call, _) = call_of(on_device.rows(), 32, 1000);
    let answered = on_device.respond(&call).unwrap();
    assert_eq!(answered.backend, name);
    assert!(answered.bytes == on_cpu.respond(&call).unwrap().bytes);
    assert!(on_device.published_masks() == on_cpu.published_masks());
}

/// A call made by the caller: when it was due, when it ended (ms from the run's origin), and the table.
#[derive(Clone, Copy, Debug)]
pub struct Call {
    pub table: usize,
    pub due: f64,
    pub end: f64,
}

/// One chain block's work: start and end (ms from the origin), and the compiles' end (every block put in place).
#[derive(Clone, Copy, Debug)]
pub struct Work {
    pub start: f64,
    pub compiled: f64,
    pub end: f64,
}

/// Calls of 32 at `rate` a second, round robin over `tables`, due at fixed times from `first` (ms from `origin`), until
/// `stop`; each answered on backend `name`.
#[allow(clippy::too_many_arguments)]
pub fn caller(
    tables: &[Arc<Table>],
    calls: &[Vec<u8>],
    rate: f64,
    first: f64,
    origin: Instant,
    stop: &AtomicBool,
    out: &Mutex<Vec<Call>>,
    name: &str,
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
        assert_eq!(answers.backend, name, "{:?}", answers.warnings);
        assert!(answers.warnings.is_empty(), "{:?}", answers.warnings);
        out.lock().unwrap().push(Call {
            table: i,
            due,
            end: ms(origin.elapsed()),
        });
    }
}

/// A chain block's six updates on `tables` (on `device`, backend `name`) while a caller makes calls of 32 at 2 a
/// second, round robin over the tables, open loop: 20 s of calls alone, then a chain block every 6 s writes a record
/// into one block of each table and compiles the six at once, each on a thread of its own (as the add-on's lanes run
/// them), until all six are on the device; on the device (`on_gpu`) or on the CPU and copied. One call is due 5 ms
/// into each chain block's work. 1 warm-up and 20 measured; printed.
pub fn chain_block_run(
    device: &dyn DeviceAnswerBackend,
    name: &str,
    tables: &[Arc<Table>],
    on_gpu: bool,
) {
    let calls: Vec<Vec<u8>> = tables
        .iter()
        .enumerate()
        .map(|(i, t)| call_of(t.rows(), 32, 2000 + i as u64).0)
        .collect();
    device.compile_on_cpu(!on_gpu);
    let (rate, baseline, interval, blocks) = (2.0, 20_000.0, 6_000.0, 21usize);
    let origin = Instant::now();
    let stop = AtomicBool::new(false);
    let made = Mutex::new(Vec::new());
    let mut work = Vec::new();
    let uploads = device.upload_counts();
    std::thread::scope(|s| {
        s.spawn(|| caller(tables, &calls, rate, 0.0, origin, &stop, &made, name));
        // The caller stops however the chain blocks end, a panic included (the scope then waits for it and panics).
        let _stop = StopOnDrop(&stop);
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
            let installed = device.compile_counts().installed;
            let copied = device.upload_counts().copies;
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
            // Installed (the device's compiles) or copied (the CPU's) on the device, every table.
            let deadline = Instant::now() + Duration::from_secs(60);
            loop {
                let done = if on_gpu {
                    device.compile_counts().installed >= installed + tables.len() as u64
                } else {
                    device.upload_counts().copies >= copied + tables.len() as u64
                };
                if done {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "the step did not reach the device"
                );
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
    device.compile_on_cpu(false);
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
        "  {}: block work {}; the six compiled and put in place {}; then on the device {}",
        if on_gpu {
            "compiled on the device, installed"
        } else {
            "compiled on the CPU, copied to the device"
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
    let after = device.upload_counts();
    eprintln!(
        "    copies from the host during the run: {} copies, {} blocks",
        after.copies - uploads.copies,
        after.blocks - uploads.blocks
    );
}

/// Sets its flag when dropped.
struct StopOnDrop<'a>(&'a AtomicBool);

impl Drop for StopOnDrop<'_> {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// Every table answers a call of 32 as the CPU over its blocks, on backend `name`.
pub fn answers_as_the_cpu(tables: &[Arc<Table>], name: &str) {
    for (i, t) in tables.iter().enumerate() {
        let (call, _) = call_of(t.rows(), 32, 4000 + i as u64);
        let answered = t.respond(&call).unwrap();
        assert_eq!(answered.backend, name);
        assert!(answered.bytes == cpu_answers(t, &call), "table {i}");
    }
}
