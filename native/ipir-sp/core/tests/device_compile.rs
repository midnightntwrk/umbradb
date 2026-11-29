//! A column block compiled on a device, through the stand-in device (`stand_in/`), which compiles with the CPU's
//! calls, hands the parts back as a device reads them back, and answers from what it holds alone.
//!
//! - The state made from a CPU-compiled block's parts (vendored patch 0007) equals the block's: its stored bytes, its
//!   masks bytes, an answer packed with it.
//! - A table on the stand-in follows a run of changes (blocks compiled alone, blocks prepared and served together, a
//!   block past the served ones) beside a table on the CPU: after each, the two have the same masks file, blocks
//!   (cells, masks, matrix words, stored state), answers (the stand-in's answered on the device), answers at every
//!   earlier height and stored past states; each block was compiled on the device and installed there, none copied
//!   from the host.
//! - The compile runs on a thread of its own, never on a rayon worker, holds no lock of the table: a call made while a
//!   compile is held is answered.
//! - A compile that fails, meets a lost device, or has no room in the memory budget is the CPU's, with a warning; a
//!   failed install fails the table as a failed copy does, recorded before the copy ends.

mod common;
mod stand_in;

use common::*;
use ipir_native_client::wire::{down, encode};
use ipir_sp::native::{
    pack_blocks, packing_state_from_bytes, packing_state_to_bytes, NativePublicSetup,
    NativeServerRequest,
};
use ipir_sp_client::{profile::RING, TableSetup};
use ipir_sp_core::device::{words, DeviceAnswerBackend, Fault, MATRIX_BYTES};
use ipir_sp_core::{AnswerBackend, CellBefore, PastBlock, PastCall, Run, Table, CPU};
use reinspiring::native::NativePreprocessed;
use stand_in::{stand_in, NAME, SCRATCH, WORKING};
use std::collections::BTreeMap;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

const ROWS: usize = 2048;
const CAPACITY: usize = 4;

fn setup() -> NativePublicSetup {
    TableSetup::new(ROWS, RING).unwrap().into_native()
}

/// A block's state written as patch 0005 stores it, under one label.
fn stored(pre: &NativePreprocessed) -> Vec<u8> {
    packing_state_to_bytes(&setup(), pre, b"test/stored").unwrap()
}

/// A run's cells, from `salt` (odd, so never all zeros).
fn run_cells(len: usize, salt: u32) -> Vec<u16> {
    (0..len).map(|i| cell(i, salt) | 1).collect()
}

/// A table of `CAPACITY` blocks serving `served` blocks of cells from `salt`, on `placement`.
fn placed_table(placement: &[Arc<dyn AnswerBackend>], served: usize, salt: u32) -> Table {
    let cells = cells(ROWS, served * RING, salt);
    Table::build_placed(ROWS, CAPACITY, blocks(ROWS, &cells), placement)
        .unwrap()
        .0
}

/// A table on the CPU and one on `device` (which takes it), from the same cells; the device's built and on the
/// device (a call answered there).
fn pair(device: &Arc<dyn AnswerBackend>, served: usize, salt: u32) -> (Table, Table) {
    let on_cpu = placed_table(&[cpu()], served, salt);
    let on_device = placed_table(&[device.clone(), cpu()], served, salt);
    assert_eq!(
        on_device.backend(),
        NAME,
        "{:?}",
        on_device.info().backend_reason
    );
    let (call, _) = call_of(ROWS, 1, u64::from(salt));
    assert_eq!(on_device.respond(&call).unwrap().backend, NAME);
    (on_cpu, on_device)
}

/// The two tables serve the same blocks, byte for byte, and answer `call` with the same bytes, the device's answered
/// on it.
fn assert_same(on_cpu: &Table, on_device: &Table, call: &[u8]) {
    let (a, b) = (on_cpu.info(), on_device.info());
    assert_eq!(
        (a.served, a.generation, a.packing_bytes, &a.pending),
        (b.served, b.generation, b.packing_bytes, &b.pending),
        "the tables' state"
    );
    assert!(
        on_cpu.published_masks() == on_device.published_masks(),
        "the masks file"
    );
    let (va, vb) = (on_cpu.view(), on_device.view());
    for (x, y) in va.blocks().iter().zip(vb.blocks()) {
        let i = x.index();
        assert_eq!(i, y.index());
        assert!(x.cells() == y.cells(), "block {i}: cells");
        assert!(x.masks() == y.masks(), "block {i}: masks");
        assert!(
            words(x).unwrap() == words(y).unwrap(),
            "block {i}: the compiled matrix's words"
        );
        assert_eq!(
            x.preprocessed().matrix_storage(),
            y.preprocessed().matrix_storage()
        );
        assert!(
            stored(x.preprocessed()) == stored(y.preprocessed()),
            "block {i}: the stored state"
        );
    }
    let expected = on_cpu.respond(call).unwrap();
    let answered = on_device.respond(call).unwrap();
    assert_eq!(answered.backend, NAME, "{:?}", answered.warnings);
    assert!(answered.warnings.is_empty(), "{:?}", answered.warnings);
    assert!(answered.bytes == expected.bytes, "the answers");
    assert_eq!(answered.generation, expected.generation);
}

#[test]
fn a_state_made_from_a_cpu_compiled_blocks_parts_equals_it() {
    let setup = setup();
    let table = placed_table(&[cpu()], 2, 501);
    let view = table.view();
    let (call, _) = call_of(ROWS, 3, 500);
    let each = ipir_sp_client::profile::request_bytes(ROWS);
    let p = setup.profile();
    let (q, bits) = (p.packing().q(), p.published_mask_bits());
    for block in view.blocks() {
        let pre = block.preprocessed();
        let made = NativePreprocessed::from_two_mask_parts(
            setup.packing_setup(),
            pre.mask().to_vec(),
            pre.other_mask().unwrap().to_vec(),
            words(block).unwrap().words,
        )
        .unwrap();
        let i = block.index();
        assert!(stored(&made) == stored(pre), "block {i}: the stored state");
        let mut masks = encode(&down(made.mask(), q, bits), bits);
        masks.extend(encode(&down(made.other_mask().unwrap(), q, bits), bits));
        assert!(masks == block.masks(), "block {i}: the masks bytes");
        assert_eq!(made.matrix_storage(), pre.matrix_storage());
        assert_eq!(made.coefficient_bytes(), pre.coefficient_bytes());
        // Answers packed with each state, after the CPU's first pass over the block's cells.
        for raw in call.chunks_exact(each) {
            let read = NativeServerRequest::read(&setup, raw).unwrap();
            let query = read.prepared_query();
            let first: Vec<u64> = block
                .cells()
                .chunks_exact(ROWS)
                .map(|column| query.dot(column))
                .collect();
            let (theirs, _) = pack_blocks(&setup, &read, &first, &[pre]).unwrap();
            let (ours, _) = pack_blocks(&setup, &read, &first, &[&made]).unwrap();
            assert!(ours == theirs, "block {i}: an answer");
        }
    }
    // What the state from parts costs for one block (a 32 MiB matrix), beside the stored state's way back.
    let block = &view.blocks()[0];
    let pre = block.preprocessed();
    let (mask, other) = (pre.mask().to_vec(), pre.other_mask().unwrap().to_vec());
    let matrix = words(block).unwrap().words;
    let mut parts_ms = Vec::new();
    let mut read_ms = Vec::new();
    let bytes = stored(pre);
    for _ in 0..7 {
        let (mask, other, matrix) = (mask.clone(), other.clone(), matrix.clone());
        let start = Instant::now();
        let made =
            NativePreprocessed::from_two_mask_parts(setup.packing_setup(), mask, other, matrix)
                .unwrap();
        parts_ms.push(start.elapsed().as_secs_f64() * 1e3);
        drop(made);
        let start = Instant::now();
        let read = packing_state_from_bytes(&setup, &bytes, b"test/stored").unwrap();
        read_ms.push(start.elapsed().as_secs_f64() * 1e3);
        drop(read);
    }
    parts_ms.sort_by(f64::total_cmp);
    read_ms.sort_by(f64::total_cmp);
    eprintln!(
        "a block's state from its parts: {:.2} ms (median of 7); from its stored bytes: {:.2} ms",
        parts_ms[3], read_ms[3]
    );
}

/// One height of the run: the cells written with their values before, and the blocks it replaced on each table.
struct Height {
    served: usize,
    written: Vec<CellBefore>,
    replaced: [Vec<(usize, PastBlock)>; 2],
}

/// The two tables followed through a run of changes, one height at a time, the same change made on both.
struct Followed {
    tables: [Table; 2],
    /// Every cell of the capacity, column-major, as written.
    cells: Vec<u16>,
    heights: Vec<Height>,
}

impl Followed {
    fn start(device: &Arc<dyn AnswerBackend>) -> Self {
        let (on_cpu, on_device) = pair(device, 2, 511);
        let mut cells = vec![0u16; ROWS * CAPACITY * RING];
        cells[..ROWS * 2 * RING].copy_from_slice(&common::cells(ROWS, 2 * RING, 511));
        Self {
            tables: [on_cpu, on_device],
            cells,
            heights: vec![Height {
                served: 2,
                written: Vec::new(),
                replaced: [Vec::new(), Vec::new()],
            }],
        }
    }

    /// Writes `run` along `row` from table column `col` on both tables, and notes what it replaced.
    fn write(&mut self, written: &mut Vec<CellBefore>, row: usize, col: usize, run: &[u16]) {
        for t in &self.tables {
            t.write(row, col, run).unwrap();
        }
        for (i, &value) in run.iter().enumerate() {
            let at = (col + i) * ROWS + row;
            written.push(CellBefore {
                row: row as u32,
                col: (col + i) as u32,
                before: self.cells[at],
            });
            self.cells[at] = value;
        }
    }

    /// A height: `writes` (row, table column, cells) written, then `compiled` compiled alone, then each of `prepared`
    /// (a block and its runs, or its new cells) prepared and all served together.
    #[allow(clippy::type_complexity)]
    fn height(
        &mut self,
        writes: &[(usize, usize, Vec<u16>)],
        compiled: &[usize],
        prepared: &[(usize, Vec<(usize, usize, Vec<u16>)>, Option<Vec<u16>>)],
    ) {
        let mut written = Vec::new();
        let mut replaced: [Vec<(usize, PastBlock)>; 2] = [Vec::new(), Vec::new()];
        for (row, col, run) in writes {
            self.write(&mut written, *row, *col, run);
        }
        for &index in compiled {
            for (side, t) in self.tables.iter().enumerate() {
                let done = t.compile_block(index).unwrap();
                assert!(done.warnings.is_empty(), "{:?}", done.warnings);
                assert!(!done.dropped);
                if let Some(previous) = done.previous {
                    replaced[side].push((index, t.keep_past(previous).unwrap()));
                }
            }
        }
        if !prepared.is_empty() {
            let mut ids: [Vec<u64>; 2] = [Vec::new(), Vec::new()];
            for (index, runs, new) in prepared {
                let given: Vec<Run<'_>> = runs
                    .iter()
                    .map(|(row, col, cells)| Run {
                        row: *row,
                        col: *col,
                        cells,
                    })
                    .collect();
                for (side, t) in self.tables.iter().enumerate() {
                    let p = t.prepare_block(*index, new.as_deref(), &given).unwrap();
                    ids[side].push(p.id);
                }
                // The cells the set serves, and what each run replaced.
                let start = index * RING * ROWS;
                // A block not served yet is answered at no earlier height: its cells before need no note.
                let answered = *index < self.tables[0].served();
                if let Some(new) = new.as_ref().filter(|_| answered) {
                    for (i, &value) in new.iter().enumerate() {
                        let col = index * RING + i / ROWS;
                        let row = i % ROWS;
                        if self.cells[start + i] != value {
                            written.push(CellBefore {
                                row: row as u32,
                                col: col as u32,
                                before: self.cells[start + i],
                            });
                        }
                    }
                }
                if let Some(new) = new {
                    self.cells[start..start + RING * ROWS].copy_from_slice(new);
                }
                for (row, col, cells) in runs {
                    for (i, &value) in cells.iter().enumerate() {
                        let at = (col + i) * ROWS + row;
                        written.push(CellBefore {
                            row: *row as u32,
                            col: (col + i) as u32,
                            before: self.cells[at],
                        });
                        self.cells[at] = value;
                    }
                }
            }
            for (side, t) in self.tables.iter().enumerate() {
                let set = t.serve(&ids[side]).unwrap();
                assert!(set.warnings.is_empty(), "{:?}", set.warnings);
                for block in set.previous {
                    replaced[side].push((block.index(), t.keep_past(block).unwrap()));
                }
            }
        }
        // A cell written twice in one height keeps its first value before.
        let mut once: BTreeMap<(u32, u32), u16> = BTreeMap::new();
        for c in written {
            once.entry((c.row, c.col)).or_insert(c.before);
        }
        self.heights.push(Height {
            served: self.tables[0].served(),
            written: once
                .into_iter()
                .map(|((row, col), before)| CellBefore { row, col, before })
                .collect(),
            replaced,
        });
    }

    /// The call answering height `g` on table `side`: the blocks served then, the replaced block valid then for each
    /// block that changed since, every cell written since with its value then.
    fn past_call(&self, side: usize, g: usize) -> PastCall {
        let blocks = self.heights[g].served;
        let mut states = Vec::new();
        let mut taken = Vec::new();
        let mut changes: BTreeMap<(u32, u32), u16> = BTreeMap::new();
        for h in g + 1..self.heights.len() {
            for (index, past) in &self.heights[h].replaced[side] {
                if *index < blocks && !taken.contains(index) {
                    taken.push(*index);
                    states.push(past.take().unwrap());
                }
            }
            for c in &self.heights[h].written {
                changes.entry((c.row, c.col)).or_insert(c.before);
            }
        }
        PastCall {
            blocks,
            states,
            changes: changes
                .into_iter()
                .map(|((row, col), before)| CellBefore { row, col, before })
                .collect(),
        }
    }

    /// The tables are the same now, and answer every earlier height the same.
    fn check(&self, n: u64) {
        let (call, _) = call_of(ROWS, 4, n);
        assert_same(&self.tables[0], &self.tables[1], &call);
        let latest = self.heights.len() - 1;
        let snapshots = [self.tables[0].snapshot(), self.tables[1].snapshot()];
        for g in 0..latest {
            let answered: Vec<Vec<u8>> = (0..2)
                .map(|side| {
                    let past = self.past_call(side, g);
                    let answers = self.tables[side]
                        .respond_past(&snapshots[side], &call, past)
                        .unwrap();
                    assert_eq!(answers.backend, CPU);
                    answers.bytes
                })
                .collect();
            assert!(
                answered[0] == answered[1],
                "height {g} answered from height {latest}"
            );
        }
    }
}

#[test]
fn a_table_whose_blocks_are_compiled_on_a_device_equals_one_compiled_on_the_cpu() {
    let (backend, device) = stand_in(None);
    let mut t = Followed::start(&device);
    assert_eq!(backend.upload_counts().blocks, 2, "the build copied");
    t.check(510);
    // 1: a block compiled alone after writes into it.
    t.height(
        &[
            (5, 100, run_cells(40, 1)),
            (ROWS - 1, 2047, run_cells(1, 2)),
        ],
        &[0],
        &[],
    );
    t.check(511);
    // 2: a record across block 1, prepared as runs, served with a new block past the served ones, prepared from cells.
    t.height(
        &[],
        &[],
        &[
            (1, vec![(7, RING + 10, run_cells(49, 3))], None),
            (2, Vec::new(), Some(cells(ROWS, RING, 512))),
        ],
    );
    t.check(512);
    // 3: writes into block 2 compiled alone, then blocks 0 and 1 changed again and served together, and block 3 opened
    //    by a block compiled alone.
    t.height(
        &[
            (9, 2 * RING + 3, run_cells(30, 4)),
            (100, 3 * RING, run_cells(8, 5)),
        ],
        &[2, 3],
        &[
            (0, vec![(3, 1000, run_cells(49, 6))], None),
            (
                1,
                vec![
                    (3, RING + 1000, run_cells(12, 7)),
                    (4, RING + 2000, run_cells(40, 8)),
                ],
                None,
            ),
        ],
    );
    t.check(513);
    // Every block compiled since the build was compiled on the device and installed from its copy there: the host
    // copied only the build's two blocks.
    let counts = backend.compile_counts();
    assert_eq!(counts.compiled, 7, "{counts:?}");
    assert_eq!(counts.fell_back, 0);
    assert_eq!(counts.installed, 7);
    assert_eq!(backend.device().compiled(), 7);
    assert_eq!(backend.device().installed(), 7);
    assert_eq!(
        backend.upload_counts().blocks,
        2,
        "no block compiled on the device was copied from the host"
    );
    assert_eq!(backend.building_bytes(), 0, "every copy installed is freed");
    // Past blocks stored by both tables are the same bytes.
    let dir = std::env::temp_dir().join(format!(
        "ipir-sp-core-device-compile-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    for (h, height) in t.heights.iter().enumerate() {
        for ((index, a), (_, b)) in height.replaced[0].iter().zip(&height.replaced[1]) {
            let label = format!("test/{h}/{index}");
            let (pa, pb) = (
                dir.join(format!("{h}-{index}.cpu")),
                dir.join(format!("{h}-{index}.dev")),
            );
            a.store(&pa, label.as_bytes()).unwrap();
            b.store(&pb, label.as_bytes()).unwrap();
            assert!(
                std::fs::read(&pa).unwrap() == std::fs::read(&pb).unwrap(),
                "height {h}, block {index}"
            );
        }
    }
    // Answers at earlier heights from the stored states as well.
    t.check(514);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn a_device_compile_runs_on_a_thread_of_its_own_and_never_on_a_rayon_worker() {
    let (backend, device) = stand_in(None);
    let (on_cpu, on_device) = pair(&device, 2, 521);
    let on_device = Arc::new(on_device);
    for t in [&on_cpu, &*on_device] {
        t.write(3, 10, &run_cells(20, 9)).unwrap();
    }
    // The table's block work, queued as the add-on queues it.
    let job = on_device.begin_compile(0).unwrap();
    let (sent, received) = mpsc::channel();
    let table = on_device.clone();
    on_device.queue_block_work(move || {
        let name = std::thread::current().name().map(str::to_string);
        let worker = rayon::current_thread_index().is_some();
        sent.send((name, worker, table.compile_aside(job))).unwrap();
    });
    let (name, worker, aside) = received.recv_timeout(Duration::from_secs(120)).unwrap();
    assert_eq!(name.as_deref(), Some("ipir-sp-stand-in-compile"));
    assert!(!worker, "a device compile on a rayon worker");
    let put = on_device.put_compiled(aside.unwrap()).unwrap();
    assert!(put.warnings.is_empty(), "{:?}", put.warnings);
    assert_eq!(backend.compile_counts().compiled, 1);
    on_cpu.compile_block(0).unwrap();
    let (call, _) = call_of(ROWS, 3, 520);
    assert_same(&on_cpu, &on_device, &call);
    // On a rayon worker the CPU compiles, and says nothing.
    for t in [&on_cpu, &*on_device] {
        t.write(4, RING + 10, &run_cells(20, 10)).unwrap();
    }
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(2)
        .build()
        .unwrap();
    let done = pool.install(|| on_device.compile_block(1)).unwrap();
    assert!(done.warnings.is_empty(), "{:?}", done.warnings);
    assert_eq!(
        backend.compile_counts().compiled,
        1,
        "compiled on the device from a rayon worker"
    );
    on_cpu.compile_block(1).unwrap();
    assert_same(&on_cpu, &on_device, &call);
    // With the switch that forces the CPU's compile, the block work runs in the pool, and the CPU compiles.
    backend.compile_on_cpu(true);
    for t in [&on_cpu, &*on_device] {
        t.write(5, 30, &run_cells(20, 11)).unwrap();
    }
    let job = on_device.begin_compile(0).unwrap();
    let (sent, received) = mpsc::channel();
    let table = on_device.clone();
    on_device.queue_block_work(move || {
        let worker = rayon::current_thread_index().is_some();
        sent.send((worker, table.compile_aside(job))).unwrap();
    });
    let (worker, aside) = received.recv_timeout(Duration::from_secs(120)).unwrap();
    assert!(worker, "the CPU's compile runs in the pool");
    let put = on_device.put_compiled(aside.unwrap()).unwrap();
    assert!(put.warnings.is_empty(), "{:?}", put.warnings);
    on_cpu.compile_block(0).unwrap();
    let counts = backend.compile_counts();
    assert_eq!((counts.compiled, counts.fell_back), (1, 0), "{counts:?}");
    assert_same(&on_cpu, &on_device, &call);
    backend.compile_on_cpu(false);
}

#[test]
fn a_call_made_while_a_block_is_compiled_on_the_device_is_answered() {
    let (backend, device) = stand_in(None);
    let (on_cpu, on_device) = pair(&device, 2, 531);
    let on_device = Arc::new(on_device);
    let (call, _) = call_of(ROWS, 4, 530);
    let before = on_cpu.respond(&call).unwrap().bytes;
    let generation = on_device.generation();
    backend.device().hold(true);
    for t in [&on_cpu, &*on_device] {
        t.write(8, RING + 5, &run_cells(30, 12)).unwrap();
    }
    let table = on_device.clone();
    let compiling = std::thread::spawn(move || table.compile_block(1));
    backend.device().wait_for_waiting(1);
    // The compile waits on the device, holding no lock of the table: a call made now is answered, on the device, with
    // the blocks served before the compile.
    let (sent, received) = mpsc::channel();
    let table = on_device.clone();
    let call_now = call.clone();
    std::thread::spawn(move || sent.send(table.respond(&call_now)).unwrap());
    let answered = received.recv_timeout(Duration::from_secs(60));
    backend.device().hold(false);
    let answered = answered
        .expect("a call made during a compile waited for it")
        .unwrap();
    assert_eq!(answered.backend, NAME);
    assert_eq!(answered.generation, generation);
    assert!(answered.bytes == before, "the answers before the compile");
    let done = compiling.join().unwrap().unwrap();
    assert!(done.warnings.is_empty(), "{:?}", done.warnings);
    assert_eq!(done.generation, generation + 1);
    on_cpu.compile_block(1).unwrap();
    assert_same(&on_cpu, &on_device, &call);
    assert_eq!(backend.compile_counts().compiled, 1);
}

#[test]
fn a_failed_compile_is_compiled_on_the_cpu_with_a_warning() {
    let (backend, device) = stand_in(None);
    let (on_cpu, on_device) = pair(&device, 2, 541);
    let (call, _) = call_of(ROWS, 3, 540);
    // A fault of the shared layer: the device refuses the compile's buffers.
    backend.inject(Fault::Compile);
    for t in [&on_cpu, &on_device] {
        t.write(1, 2, &run_cells(10, 13)).unwrap();
    }
    let done = on_device.compile_block(0).unwrap();
    assert_eq!(done.warnings.len(), 1, "{:?}", done.warnings);
    assert!(
        done.warnings[0].starts_with(
            "block 0 was compiled on the CPU: the stand-in backend did not compile it on its device (out of memory"
        ),
        "{}",
        done.warnings[0]
    );
    on_cpu.compile_block(0).unwrap();
    assert_same(&on_cpu, &on_device, &call);
    assert_eq!(
        backend.upload_counts().blocks,
        3,
        "the block compiled on the CPU is copied from the host"
    );
    // The device's own failure, met by a prepared block: said when the set is served.
    backend.device().fail(true);
    let runs = run_cells(25, 14);
    let run = [Run {
        row: 6,
        col: RING + 40,
        cells: &runs,
    }];
    let ids: Vec<u64> = [&on_cpu, &on_device]
        .iter()
        .map(|t| t.prepare_block(1, None, &run).unwrap().id)
        .collect();
    on_cpu.serve(&ids[..1]).unwrap();
    let set = on_device.serve(&ids[1..]).unwrap();
    backend.device().fail(false);
    assert_eq!(set.warnings.len(), 1, "{:?}", set.warnings);
    assert!(
        set.warnings[0].ends_with("(the stand-in's compile failed (a test's switch))"),
        "{}",
        set.warnings[0]
    );
    assert_same(&on_cpu, &on_device, &call);
    let counts = backend.compile_counts();
    assert_eq!(
        (counts.compiled, counts.fell_back, counts.installed),
        (0, 2, 0),
        "{counts:?}"
    );
    assert_eq!(
        backend.building_bytes(),
        0,
        "a failed compile holds nothing"
    );
}

#[test]
fn a_device_lost_during_a_compile_leaves_the_block_to_the_cpu() {
    let (backend, device) = stand_in(None);
    let (on_cpu, on_device) = pair(&device, 2, 551);
    let on_device = Arc::new(on_device);
    let (call, _) = call_of(ROWS, 3, 550);
    backend.device().hold(true);
    for t in [&on_cpu, &*on_device] {
        t.write(2, 50, &run_cells(16, 15)).unwrap();
    }
    let table = on_device.clone();
    let compiling = std::thread::spawn(move || table.compile_block(0));
    backend.device().wait_for_waiting(1);
    assert!(DeviceAnswerBackend::lose(&*backend));
    backend.device().hold(false);
    let done = compiling.join().unwrap().unwrap();
    assert_eq!(done.warnings.len(), 1, "{:?}", done.warnings);
    assert!(
        done.warnings[0].contains("the stand-in device was lost"),
        "{}",
        done.warnings[0]
    );
    on_cpu.compile_block(0).unwrap();
    // The next call finds the device lost: the CPU answers, with the CPU's bytes, from then on.
    let answered = on_device.respond(&call).unwrap();
    assert_eq!(answered.backend, CPU);
    assert!(!answered.warnings.is_empty());
    assert!(answered.bytes == on_cpu.respond(&call).unwrap().bytes);
    assert_eq!(on_device.info().backend, CPU);
    // A table on the CPU asks no device: the next compile is the CPU's, silently.
    for t in [&on_cpu, &*on_device] {
        t.write(2, RING + 50, &run_cells(16, 16)).unwrap();
    }
    assert!(on_device.compile_block(1).unwrap().warnings.is_empty());
    on_cpu.compile_block(1).unwrap();
    assert!(on_device.respond(&call).unwrap().bytes == on_cpu.respond(&call).unwrap().bytes);
    assert!(on_device.published_masks() == on_cpu.published_masks());
}

#[test]
fn a_compile_with_no_room_in_the_budget_is_the_cpus() {
    let resident = (ROWS * CAPACITY * RING * 2) as u64 + CAPACITY as u64 * MATRIX_BYTES;
    let block = (ROWS * RING * 2) as u64 + MATRIX_BYTES;
    let build = WORKING + block;
    let (call, _) = call_of(ROWS, 3, 560);
    // Half a compile's room: every compile is the CPU's.
    {
        let (backend, device) = stand_in(Some(resident + SCRATCH + build / 2));
        let (on_cpu, on_device) = pair(&device, 2, 561);
        for t in [&on_cpu, &on_device] {
            t.write(1, 2, &run_cells(10, 17)).unwrap();
        }
        let done = on_device.compile_block(0).unwrap();
        assert_eq!(done.warnings.len(), 1, "{:?}", done.warnings);
        assert!(
            done.warnings[0].contains("no room in the memory budget"),
            "{}",
            done.warnings[0]
        );
        on_cpu.compile_block(0).unwrap();
        assert_same(&on_cpu, &on_device, &call);
        assert_eq!(backend.compile_counts().fell_back, 1);
        assert_eq!(backend.building_bytes(), 0);
    }
    // Room for one compile: its block's bytes stay counted until the block is installed, so a second compile before
    // then has no room; once a call brings the device up to date, the room is back.
    {
        let (backend, device) = stand_in(Some(resident + SCRATCH + build));
        let (on_cpu, on_device) = pair(&device, 2, 562);
        backend.hold_uploads(true);
        for t in [&on_cpu, &on_device] {
            t.write(1, 2, &run_cells(10, 18)).unwrap();
            t.write(1, RING + 2, &run_cells(10, 19)).unwrap();
        }
        assert!(on_device.compile_block(0).unwrap().warnings.is_empty());
        assert_eq!(
            backend.building_bytes(),
            block,
            "the block's copy, not installed yet"
        );
        let second = on_device.compile_block(1).unwrap();
        assert_eq!(second.warnings.len(), 1, "{:?}", second.warnings);
        assert!(
            second.warnings[0].contains("no room in the memory budget"),
            "{}",
            second.warnings[0]
        );
        on_cpu.compile_block(0).unwrap();
        on_cpu.compile_block(1).unwrap();
        // The call installs block 0 from its copy and copies block 1 from the host.
        assert_same(&on_cpu, &on_device, &call);
        backend.hold_uploads(false);
        assert_eq!(backend.building_bytes(), 0);
        let counts = backend.compile_counts();
        assert_eq!(
            (counts.compiled, counts.fell_back, counts.installed),
            (1, 1, 1),
            "{counts:?}"
        );
        for t in [&on_cpu, &on_device] {
            t.write(1, 3, &run_cells(10, 20)).unwrap();
        }
        assert!(
            on_device.compile_block(0).unwrap().warnings.is_empty(),
            "the room is back"
        );
        on_cpu.compile_block(0).unwrap();
        assert_same(&on_cpu, &on_device, &call);
    }
}

#[test]
fn a_call_made_as_a_failed_install_ends_is_answered_by_the_cpu() {
    let (backend, device) = stand_in(None);
    let (on_cpu, on_device) = pair(&device, 2, 571);
    let (call, _) = call_of(ROWS, 4, 570);
    assert_eq!(on_device.respond(&call).unwrap().backend, NAME);
    // The block is compiled on the device; the copying thread's install of it fails, the copy ends, and the thread
    // waits before it goes on: a call made then finds the step not on the device and no copy under way.
    backend.device().fail_installs(true);
    backend.hold_ended_copies(true);
    for t in [&on_cpu, &on_device] {
        t.write(0, 0, &run_cells(64, 21)).unwrap();
    }
    assert!(on_device.compile_block(0).unwrap().warnings.is_empty());
    on_cpu.compile_block(0).unwrap();
    let started = Instant::now();
    while backend.ended_copies_waiting() == 0 && started.elapsed() < Duration::from_secs(60) {
        std::thread::sleep(Duration::from_millis(1));
    }
    let waiting = backend.ended_copies_waiting();
    let answers = on_device.respond(&call);
    backend.hold_ended_copies(false);
    backend.device().fail_installs(false);
    assert_eq!(waiting, 1, "the copying thread ended its copy");
    let answers = answers.unwrap();
    assert_eq!(
        answers.backend, CPU,
        "a call made after the step's install failed was answered on the device"
    );
    assert_eq!(answers.warnings.len(), 1, "{:?}", answers.warnings);
    assert!(
        answers.warnings[0].contains("the stand-in's install failed"),
        "{}",
        answers.warnings[0]
    );
    assert!(answers.bytes == on_cpu.respond(&call).unwrap().bytes);
    assert_eq!(on_device.info().backend, CPU);
    // The table is released from the device: the copy it held there is freed with it.
    let started = Instant::now();
    while backend.building_bytes() != 0 && started.elapsed() < Duration::from_secs(60) {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(backend.building_bytes(), 0);
}
