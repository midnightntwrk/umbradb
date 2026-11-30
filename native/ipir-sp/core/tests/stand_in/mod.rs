//! A stand-in device for the tests of a column block's compile on a device. It keeps its "device memory" on the host.
//! It compiles a block with the CPU's calls (the hints of `device::prep::hint_masks`, then upstream's
//! `NativePreprocessed::build_two_mask`) and hands back the two masks, the matrix's words and a copy of the block, as a
//! device reads them back and leaves the block on the device; it installs that copy into a table's place; and it
//! answers calls from what it holds alone (each place's cells, and the state made from the masks and the matrix that
//! place holds), never from the table's blocks, so a block it was not given shows as an answer that differs from the
//! CPU's.
//!
//! Its switches for the tests: compiles held at their start ([`StandIn::hold`]), every compile failing
//! ([`StandIn::fail`]), the device lost (`Device::lose`), which a compile held meanwhile then meets, and the probe's
//! `kernel_fault`, with which every compile gives one word of the matrix off by one (the probe's check then refuses its
//! compiles).
#![allow(dead_code)]

use ipir_native_client::wire::{down, encode};
use ipir_sp::native::NativePublicSetup;
use ipir_sp_client::{profile::RING, TableSetup};
use ipir_sp_core::device::{
    probe_device, BlockBuild, BuildFootprint, Built, Device, DeviceBackend, Footprint, Mode,
    NotOpened, Opened, KEY_WORDS, MATRIX_BYTES,
};
use ipir_sp_core::probe::Settings;
use ipir_sp_core::{AnswerBackend, CheckedRequest, MatrixWords, ServedBlock};
use reinspiring::native::NativePreprocessed;
use reinspiring::native_kernel::PreparedU16Query;
use std::any::Any;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::Duration;

/// The stand-in's name, as a backend.
pub const NAME: &str = "stand-in";
/// What a call takes on the stand-in, whatever its size (nothing: it holds nothing for a call).
pub const SCRATCH: u64 = 1 << 20;
/// A compile's working bytes, as a builder's buffers on a device.
pub const WORKING: u64 = 64 << 20;

/// What a block's compile leaves on the stand-in until it is installed: the cells and the parts, the stand-in's own
/// copy of them.
pub struct BlockCopy {
    cells: Vec<u16>,
    mask: Vec<u64>,
    other_mask: Vec<u64>,
    matrix: Vec<i32>,
}

/// One place of a table on the stand-in: the cells it holds and the state made from the masks and matrix it holds.
struct Held {
    cells: Vec<u16>,
    pre: NativePreprocessed,
}

/// A table on the stand-in: a place a block of its capacity.
pub struct Part {
    rows: usize,
    setup: NativePublicSetup,
    places: RwLock<Vec<Option<Arc<Held>>>>,
}

#[derive(Default)]
struct Gate {
    held: bool,
    waiting: usize,
}

/// The stand-in device.
#[derive(Default)]
pub struct StandIn {
    lost: Mutex<Option<String>>,
    gate: Mutex<Gate>,
    gate_changed: Condvar,
    fail: AtomicBool,
    fail_installs: AtomicBool,
    /// The probe's `kernel_fault`: one word of every compiled matrix off by one.
    wrong: bool,
    compiled: AtomicU64,
    installed: AtomicU64,
    /// The thread of each compile: its name, whether it was a rayon worker, its priority as the system reported it.
    threads: Mutex<Vec<CompileThread>>,
}

/// The thread a compile ran on ([`StandIn::threads`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompileThread {
    pub name: Option<String>,
    pub rayon_worker: bool,
    pub priority: String,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn setup_of(rows: usize) -> Result<NativePublicSetup, String> {
    Ok(TableSetup::new(rows, RING)
        .map_err(|e| e.to_string())?
        .into_native())
}

/// A state made from the parts a place holds.
fn state(
    setup: &NativePublicSetup,
    mask: Vec<u64>,
    other_mask: Vec<u64>,
    matrix: Vec<i32>,
) -> Result<NativePreprocessed, String> {
    NativePreprocessed::from_two_mask_parts(setup.packing_setup(), mask, other_mask, matrix)
        .map_err(|e| e.to_string())
}

/// A block's compiled matrix as centred signed 32-bit words, row-major, as a device reads it back.
pub fn matrix_words(pre: &NativePreprocessed) -> Vec<i32> {
    let m = pre.matrix().to_compiled();
    let q = i128::from(m.q);
    m.data
        .iter()
        .map(|&x| {
            let x = i128::from(x);
            i32::try_from(if x > q / 2 { x - q } else { x }).expect("a word of 32 bits")
        })
        .collect()
}

impl StandIn {
    /// While `hold` is true, a compile waits at its start (counted by [`StandIn::waiting`]).
    pub fn hold(&self, hold: bool) {
        lock(&self.gate).held = hold;
        self.gate_changed.notify_all();
    }

    /// Compiles waiting at their start.
    pub fn waiting(&self) -> usize {
        lock(&self.gate).waiting
    }

    /// Waits until `count` compiles wait at their start, or fails after ten seconds.
    pub fn wait_for_waiting(&self, count: usize) {
        let mut gate = lock(&self.gate);
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while gate.waiting < count {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            assert!(!left.is_zero(), "no compile came to the stand-in");
            gate = self
                .gate_changed
                .wait_timeout(gate, left)
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
    }

    /// While `fail` is true, every compile fails as a device's does.
    pub fn fail(&self, fail: bool) {
        self.fail.store(fail, Ordering::SeqCst);
    }

    /// While `fail` is true, every install fails as a device's does.
    pub fn fail_installs(&self, fail: bool) {
        self.fail_installs.store(fail, Ordering::SeqCst);
    }

    /// Blocks the stand-in compiled and handed back.
    pub fn compiled(&self) -> u64 {
        self.compiled.load(Ordering::SeqCst)
    }

    /// Blocks it installed from their compile's copy.
    pub fn installed(&self) -> u64 {
        self.installed.load(Ordering::SeqCst)
    }

    /// The threads its compiles ran on, taken.
    pub fn take_threads(&self) -> Vec<CompileThread> {
        std::mem::take(&mut *lock(&self.threads))
    }

    fn wait_at_start(&self) {
        let mut gate = lock(&self.gate);
        if !gate.held {
            return;
        }
        gate.waiting += 1;
        self.gate_changed.notify_all();
        while gate.held {
            gate = self
                .gate_changed
                .wait(gate)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        gate.waiting -= 1;
        self.gate_changed.notify_all();
    }
}

impl Device for StandIn {
    const NAME: &'static str = NAME;

    type Table = Part;

    fn open(settings: &Settings) -> Result<Opened<Self>, NotOpened> {
        Ok(Opened {
            device: StandIn {
                wrong: settings.testing.kernel_fault,
                ..StandIn::default()
            },
            adapter: "a stand-in device, the CPU's code".to_string(),
            limits: None,
        })
    }

    fn footprint(&self, rows: usize, capacity: usize) -> Result<Footprint, String> {
        Ok(Footprint {
            resident: (rows * capacity * RING * 2) as u64 + capacity as u64 * MATRIX_BYTES,
            scratch: SCRATCH,
        })
    }

    fn allocate(&self, _number: u64, rows: usize, capacity: usize) -> Result<Part, String> {
        Ok(Part {
            rows,
            setup: setup_of(rows)?,
            places: RwLock::new(vec![None; capacity]),
        })
    }

    fn scratch(&self, _table: &Part, _served: usize, _count: usize, _mode: Mode) -> u64 {
        SCRATCH
    }

    fn copy(
        &self,
        table: &Part,
        blocks: &[(Arc<ServedBlock>, MatrixWords)],
        _wait: bool,
    ) -> Result<u64, String> {
        if let Some(why) = self.lost() {
            return Err(why);
        }
        for (block, words) in blocks {
            let pre = block.preprocessed();
            let held = Held {
                cells: block.cells().to_vec(),
                pre: state(
                    &table.setup,
                    pre.mask().to_vec(),
                    pre.other_mask().ok_or("one mask")?.to_vec(),
                    words.words.clone(),
                )?,
            };
            table.places.write().unwrap()[block.index()] = Some(Arc::new(held));
        }
        Ok(1)
    }

    fn run(
        &self,
        table: &Part,
        served: usize,
        requests: &[CheckedRequest],
        mode: Mode,
        _timing: bool,
    ) -> Result<(Vec<u8>, Option<f64>), String> {
        if let Some(why) = self.lost() {
            return Err(why);
        }
        let held: Vec<Arc<Held>> = {
            let places = table.places.read().unwrap();
            places[..served]
                .iter()
                .map(|place| place.clone().ok_or("a place the stand-in does not hold"))
                .collect::<Result<_, _>>()?
        };
        let p = table.setup.profile();
        let (q, bits) = (p.packing().q(), p.response_bits());
        let failed = |e: reinspiring::ReinspiringError| e.to_string();
        let mut out = Vec::new();
        for request in requests {
            let query = PreparedU16Query::new(request.query(), q).map_err(failed)?;
            let keys = held[0].pre.prepare_keys(request.keys()).map_err(failed)?;
            let mut words = Vec::with_capacity(served * RING);
            for block in &held {
                let first: Vec<u64> = block
                    .cells
                    .chunks_exact(table.rows)
                    .map(|column| query.dot(column))
                    .collect();
                if mode == Mode::FirstPass {
                    words.extend(first);
                    continue;
                }
                let pass = if mode == Mode::Packing {
                    vec![0; RING]
                } else {
                    first
                };
                let body = block
                    .pre
                    .prepare_pack(&keys)
                    .map_err(failed)?
                    .finish_two_mask(&pass)
                    .map_err(failed)?;
                words.extend_from_slice(body.rows().2);
            }
            match mode {
                Mode::Answer => out.extend(encode(&down(&words, q, bits), bits)),
                _ => out.extend(words.iter().flat_map(|x| x.to_le_bytes())),
            }
        }
        Ok((out, None))
    }

    fn lost(&self) -> Option<String> {
        lock(&self.lost).clone()
    }

    fn largest_buffer(&self) -> u64 {
        MATRIX_BYTES
    }

    fn try_allocate(&self, _bytes: u64) -> Result<(), String> {
        Ok(())
    }

    fn lose(&self) -> bool {
        *lock(&self.lost) = Some("the stand-in device was lost (a test's switch)".to_string());
        true
    }

    fn compiles(&self) -> bool {
        true
    }

    fn build_footprint(&self, rows: usize) -> Result<BuildFootprint, String> {
        Ok(BuildFootprint {
            working: WORKING,
            block: (rows * RING * 2) as u64 + MATRIX_BYTES,
        })
    }

    fn compile(&self, build: &BlockBuild<'_>) -> Result<Built, String> {
        lock(&self.threads).push(CompileThread {
            name: std::thread::current().name().map(str::to_string),
            rayon_worker: rayon::current_thread_index().is_some(),
            priority: ipir_sp_core::pools::thread_priority().to_string(),
        });
        self.wait_at_start();
        if self.fail.load(Ordering::SeqCst) {
            return Err("the stand-in's compile failed (a test's switch)".to_string());
        }
        if let Some(why) = self.lost() {
            return Err(why);
        }
        assert_eq!(build.prep.rows, build.rows, "the shape's tables");
        let setup = setup_of(build.rows)?;
        let hints = ipir_sp_core::device::prep::hint_masks(&setup, build.cells)
            .map_err(|e| e.to_string())?;
        let pre = NativePreprocessed::build_two_mask(setup.packing_setup(), &hints)
            .map_err(|e| e.to_string())?;
        let mask = pre.mask().to_vec();
        let other_mask = pre.other_mask().ok_or("one mask")?.to_vec();
        let mut matrix = matrix_words(&pre);
        assert_eq!(matrix.len(), RING * KEY_WORDS);
        if self.wrong {
            matrix[12_345] += 1;
        }
        let copy = BlockCopy {
            cells: build.cells.to_vec(),
            mask: mask.clone(),
            other_mask: other_mask.clone(),
            matrix: matrix.clone(),
        };
        self.compiled.fetch_add(1, Ordering::SeqCst);
        Ok(Built {
            mask,
            other_mask,
            matrix,
            device_ms: None,
            resident: Box::new(copy),
        })
    }

    fn install(
        &self,
        table: &Part,
        blocks: &[(usize, &(dyn Any + Send + Sync))],
        _wait: bool,
    ) -> Result<u64, String> {
        if let Some(why) = self.lost() {
            return Err(why);
        }
        if self.fail_installs.load(Ordering::SeqCst) {
            return Err("the stand-in's install failed (a test's switch)".to_string());
        }
        for &(index, copy) in blocks {
            let copy = copy
                .downcast_ref::<BlockCopy>()
                .ok_or("a copy the stand-in did not make")?;
            let held = Held {
                cells: copy.cells.clone(),
                pre: state(
                    &table.setup,
                    copy.mask.clone(),
                    copy.other_mask.clone(),
                    copy.matrix.clone(),
                )?,
            };
            table.places.write().unwrap()[index] = Some(Arc::new(held));
            self.installed.fetch_add(1, Ordering::SeqCst);
        }
        Ok(1)
    }
}

/// The stand-in backend, probed (its answers and its compile of the probe's block compared with the CPU's) with
/// `budget`: the backend as its own type, and as tables are placed on it.
pub fn stand_in(budget: Option<u64>) -> (Arc<DeviceBackend<StandIn>>, Arc<dyn AnswerBackend>) {
    probed(&Settings {
        memory_budget: budget,
        ..Settings::default()
    })
}

/// The stand-in backend, probed with `settings`.
pub fn probed(settings: &Settings) -> (Arc<DeviceBackend<StandIn>>, Arc<dyn AnswerBackend>) {
    let probed = probe_device::<StandIn>(settings)
        .result
        .unwrap_or_else(|why| panic!("the stand-in did not pass its probe: {why}"));
    (
        probed.own::<StandIn>().expect("the stand-in").clone(),
        probed.answers(),
    )
}
