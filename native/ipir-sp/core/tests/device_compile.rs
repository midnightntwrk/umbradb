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
//! - The probe compiles its table's block on the device and compares it with the CPU's: a device whose compile differs
//!   answers, and the CPU compiles every block.
//! - The same run of changes on the `cuda` backend, on this host's NVIDIA card, where it passed its probe: every block
//!   compiled on the card and installed there, the tables the same at every height.

mod common;
mod followed;
mod stand_in;

use common::*;
use followed::{placed_table, run_cells, run_of_changes, setup, stored, ROWS};
use ipir_native_client::wire::{down, encode};
use ipir_sp::native::{pack_blocks, packing_state_from_bytes, NativeServerRequest};
use ipir_sp_client::profile::RING;
use ipir_sp_core::device::{probe_device, words, DeviceAnswerBackend, Fault, MATRIX_BYTES};
use ipir_sp_core::probe::{Settings, Testing, CUDA};
use ipir_sp_core::{AnswerBackend, Run, Table, CPU};
use reinspiring::native::NativePreprocessed;
use stand_in::{stand_in, NAME, SCRATCH, WORKING};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

const CAPACITY: usize = followed::CAPACITY;

/// A table on the CPU and one on the stand-in, from the same cells ([`followed::pair`]).
fn pair(device: &Arc<dyn AnswerBackend>, served: usize, salt: u32) -> (Table, Table) {
    followed::pair(device, NAME, served, salt)
}

/// The two tables are the same and answer `call` the same, the stand-in's on it ([`followed::assert_same`]).
fn assert_same(on_cpu: &Table, on_device: &Table, call: &[u8]) {
    followed::assert_same(on_cpu, on_device, call, NAME)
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

#[test]
fn a_table_whose_blocks_are_compiled_on_a_device_equals_one_compiled_on_the_cpu() {
    let (backend, device) = stand_in(None);
    let t = run_of_changes(&device, NAME);
    // Every block compiled since the build was compiled on the device and installed from its copy there: the host
    // copied only the build's two blocks.
    let counts = backend.compile_counts();
    assert_eq!(counts.compiled, 7, "{counts:?}");
    assert_eq!(counts.fell_back, 0);
    assert_eq!(counts.installed, 7);
    // The stand-in compiled the probe's block too.
    assert_eq!(backend.device().compiled(), 8);
    assert_eq!(backend.device().installed(), 7);
    assert_eq!(
        backend.upload_counts().blocks,
        2,
        "no block compiled on the device was copied from the host"
    );
    assert_eq!(backend.building_bytes(), 0, "every copy installed is freed");
    // Past blocks stored by both tables are the same bytes, and answer earlier heights the same.
    t.check_stored(514);
}

#[test]
fn a_table_whose_blocks_are_compiled_on_cuda_equals_one_compiled_on_the_cpu() {
    let Some(cuda) = device_or_skip(CUDA) else {
        return;
    };
    let device = probed().placement(Some(CUDA)).unwrap()[0].clone();
    assert_eq!(device.name(), CUDA);
    let (compiled, uploaded) = (cuda.compile_counts(), cuda.upload_counts());
    let t = run_of_changes(&device, CUDA);
    // Every block compiled since the build was compiled on the card and installed from its copy there: the host copied
    // only the build's two blocks.
    let counts = cuda.compile_counts();
    assert_eq!(
        (
            counts.compiled - compiled.compiled,
            counts.fell_back - compiled.fell_back,
            counts.installed - compiled.installed
        ),
        (7, 0, 7),
        "{counts:?}"
    );
    assert_eq!(
        cuda.upload_counts().blocks - uploaded.blocks,
        2,
        "no block compiled on the card was copied from the host"
    );
    assert_eq!(cuda.building_bytes(), 0, "every copy installed is freed");
    t.check_stored(514);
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

#[test]
fn a_device_whose_compile_differs_from_the_cpus_at_the_probe_compiles_no_block() {
    // The probe compiles its table's block on the device and compares it with the CPU's compile.
    let outcome = probe_device::<stand_in::StandIn>(&Settings::default());
    assert!(outcome.result.is_ok());
    assert_eq!(outcome.compiles_refused, None);
    // With every compile one word off, the probe refuses the device's compiles: the backend answers, the CPU compiles
    // every block, and nothing is said at each block (the probe said it once).
    let settings = Settings {
        testing: Testing {
            kernel_fault: true,
            ..Testing::default()
        },
        ..Settings::default()
    };
    let outcome = probe_device::<stand_in::StandIn>(&settings);
    assert_eq!(
        outcome.compiles_refused.as_deref(),
        Some("its compile of the probe's block differs from the CPU's (the compiled matrix)")
    );
    let (backend, device) = stand_in::probed(&settings);
    assert_eq!(
        backend.compiles_refused().as_deref(),
        Some("its compile of the probe's block differs from the CPU's (the compiled matrix)")
    );
    let (on_cpu, on_device) = pair(&device, 2, 581);
    assert!(!device.compiles(on_device.number()));
    for t in [&on_cpu, &on_device] {
        t.write(1, 2, &run_cells(10, 22)).unwrap();
    }
    let done = on_device.compile_block(0).unwrap();
    assert!(done.warnings.is_empty(), "{:?}", done.warnings);
    on_cpu.compile_block(0).unwrap();
    let (call, _) = call_of(ROWS, 3, 580);
    assert_same(&on_cpu, &on_device, &call);
    let counts = backend.compile_counts();
    assert_eq!((counts.compiled, counts.fell_back), (0, 0), "{counts:?}");
    assert_eq!(
        backend.upload_counts().blocks,
        3,
        "the block the CPU compiled is copied"
    );
}
