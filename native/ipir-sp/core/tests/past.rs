//! Answers at earlier heights: a table followed through several heights (records appended inside a block, across a
//! block's edge, into a new block, cells changed in place, then changed again) answers every earlier height with the
//! bytes a table built whole at that height gives, and with the bytes patch 0005's `respond_earlier` gives on
//! upstream's server over the current cells with the same changes and states; the replaced blocks' states are used
//! whole, stored and kept, and read from their files; a state read from its file stays loaded for the next answers;
//! and a table on each answer backend, the GPU's among them, answers its earlier heights on the CPU, as a whole build.
//!
//! `past_time` measures a call at an earlier height beside the same call at the latest one, the 10M table only with
//! `UMBRADB_IPIR_SP_LARGE=1`. Ignored by default: it wants an idle machine.
//!
//!   cargo test --release -p ipir-sp-core --test past -- --ignored --nocapture

mod common;

use common::*;
use ipir_sp::native::NativeCellChange;
use ipir_sp_client::profile::RING;
use ipir_sp_core::{CellBefore, ErrorKind, PastBlock, PastCall, Run, Table, CPU};
use std::collections::BTreeMap;
use std::path::PathBuf;

const ROWS: usize = 2048;
const CAPACITY: usize = 3;

/// A folder of this test process's own, emptied first.
fn folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ipir-sp-core-past-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A run's cells, from `salt`.
fn run_cells(len: usize, salt: u32) -> Vec<u16> {
    (0..len).map(|i| cell(i, salt) | 1).collect()
}

/// One height: the cells the table holds after it (every block of the capacity), the blocks it serves, the cells it
/// wrote with their values before, and the blocks it replaced.
struct Height {
    cells: Vec<u16>,
    served: usize,
    written: Vec<CellBefore>,
    replaced: Vec<(usize, PastBlock)>,
}

/// The table, followed one height at a time from writes given as (row, table column, cells).
struct Followed {
    table: Table,
    heights: Vec<Height>,
}

impl Followed {
    fn start() -> Self {
        Self::start_on(None)
    }

    /// As [`Followed::start`], the table placed on the backend named (which must take it), or built on the CPU.
    fn start_on(backend: Option<&str>) -> Self {
        // Block 0 holds cells in its first 1,000 columns; the rest of the table is zeros.
        let mut cells = vec![0u16; ROWS * CAPACITY * RING];
        for col in 0..1000 {
            for row in 0..ROWS {
                cells[col * ROWS + row] = cell(col * ROWS + row, 19);
            }
        }
        let table = match backend {
            Some(name) => table_on(name, ROWS, CAPACITY, &cells[..ROWS * RING]),
            None => {
                Table::build(ROWS, CAPACITY, blocks(ROWS, &cells[..ROWS * RING]), cpu())
                    .unwrap()
                    .0
            }
        };
        Self {
            table,
            heights: vec![Height {
                cells,
                served: 1,
                written: Vec::new(),
                replaced: Vec::new(),
            }],
        }
    }

    fn now(&self) -> &Height {
        self.heights.last().unwrap()
    }

    /// A height writing `writes`, each inside one block; the blocks past the served ones it reaches are served.
    fn height(&mut self, writes: &[(usize, usize, Vec<u16>)]) {
        let mut by_block: BTreeMap<usize, Vec<Run<'_>>> = BTreeMap::new();
        for (row, col, cells) in writes {
            let block = col / RING;
            assert_eq!(
                block,
                (col + cells.len() - 1) / RING,
                "a run inside one block"
            );
            by_block.entry(block).or_default().push(Run {
                row: *row,
                col: *col,
                cells,
            });
        }
        let mut cells = self.now().cells.clone();
        let mut written = Vec::new();
        let mut ids = Vec::new();
        for (&block, runs) in &by_block {
            let prepared = self.table.prepare_block(block, None, runs).unwrap();
            assert_eq!(prepared.replaced.len(), runs.len());
            for (run, before) in runs.iter().zip(&prepared.replaced) {
                assert_eq!(before.len(), run.cells.len());
                for (i, (&value, &was)) in run.cells.iter().zip(before).enumerate() {
                    let at = (run.col + i) * ROWS + run.row;
                    assert_eq!(
                        was,
                        self.now().cells[at],
                        "a replaced cell is the cell as served"
                    );
                    written.push(CellBefore {
                        row: run.row as u32,
                        col: (run.col + i) as u32,
                        before: was,
                    });
                    cells[at] = value;
                }
            }
            ids.push(prepared.id);
        }
        let served = self.table.serve(&ids).unwrap();
        let replaced = served
            .previous
            .into_iter()
            .map(|block| (block.index(), self.table.keep_past(block).unwrap()))
            .collect();
        self.heights.push(Height {
            cells,
            served: served.served,
            written,
            replaced,
        });
    }

    /// The call answering height `g` now: the blocks served then, the replaced block valid then for each block that
    /// changed since, and every cell written since, once, with its value then (the earliest kept after `g`).
    fn past_call(&self, g: usize) -> PastCall {
        let blocks = self.heights[g].served;
        let mut states = Vec::new();
        let mut taken = Vec::new();
        let mut changes: BTreeMap<(u32, u32), u16> = BTreeMap::new();
        for h in g + 1..self.heights.len() {
            for (index, past) in &self.heights[h].replaced {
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

    /// The cells of height `g`'s served blocks.
    fn served_cells(&self, g: usize) -> &[u16] {
        &self.heights[g].cells[..self.heights[g].served * ROWS * RING]
    }
}

/// Requests of two rows, written at the heights below, laid end to end.
fn two_requests(n: u64) -> Vec<u8> {
    [3usize, 7]
        .iter()
        .flat_map(|&row| request(ROWS, row, n))
        .collect()
}

#[test]
fn every_earlier_height_is_answered_as_a_whole_build_and_as_upstream() {
    let mut t = Followed::start();
    // 1: a record appended inside block 0.
    t.height(&[(3, 1000, run_cells(49, 1))]);
    // 2: a record across block 0's edge, its second part opening block 1.
    t.height(&[(7, RING - 8, run_cells(8, 2)), (7, RING, run_cells(41, 3))]);
    // 3: cells changed in place, in the record of height 1 and in the cells of the start.
    t.height(&[(3, 1010, run_cells(4, 4)), (100, 50, run_cells(4, 5))]);
    // 4: the same cells changed again, and a record appended into block 1.
    t.height(&[(3, 1010, run_cells(4, 6)), (7, RING + 41, run_cells(49, 7))]);
    // 5: a record into a new block, block 2, and one more change of block 0.
    t.height(&[
        (9, 2 * RING + 10, run_cells(49, 8)),
        (100, 52, run_cells(2, 9)),
    ]);

    let dir = folder("answers");
    // Some replaced blocks stored and kept, some stored and unloaded (read from their files), the rest whole.
    for (h, height) in t.heights.iter().enumerate() {
        for (i, (index, past)) in height.replaced.iter().enumerate() {
            if (h + i) % 3 == 0 {
                continue;
            }
            let path = dir.join(format!("{h}-{index}.past"));
            past.store(&path, format!("test/{h}/{index}").as_bytes())
                .unwrap();
            assert!(past.info().loaded && past.info().stored && !past.info().whole);
            if (h + i) % 3 == 2 {
                assert!(past.unload().unwrap());
                assert!(!past.info().loaded && past.info().bytes == 0);
            }
        }
    }

    let latest = t.heights.len() - 1;
    let now = upstream(ROWS, t.served_cells(latest));
    let snapshot = t.table.snapshot();
    for g in 0..latest {
        let call = two_requests(g as u64);
        let (whole, masks) = Table::build(
            ROWS,
            t.heights[g].served,
            blocks(ROWS, t.served_cells(g)),
            cpu(),
        )
        .unwrap();
        let expected = whole.respond(&call).unwrap().bytes;
        let past = t.past_call(g);
        let changes: Vec<NativeCellChange> = past
            .changes
            .iter()
            .map(|c| NativeCellChange {
                row: c.row,
                col: c.col,
                before: c.before,
            })
            .collect();
        let answered = t.table.respond_past(&snapshot, &call, past).unwrap();
        assert_eq!(
            answered.bytes, expected,
            "height {g}: the answers of a whole build"
        );
        assert_eq!(answered.count, 2);
        assert_eq!(answered.generation, snapshot.generation());
        // Upstream's server over the current cells, the same changes, each changed block's state of then.
        let then = upstream(ROWS, t.served_cells(g));
        let changed: Vec<usize> = (g + 1..=latest)
            .flat_map(|h| t.heights[h].replaced.iter().map(|(index, _)| *index))
            .collect();
        let chosen: Vec<_> = (0..t.heights[g].served)
            .map(|b| changed.contains(&b).then(|| then.packing_state(b).unwrap()))
            .collect();
        let theirs: Vec<u8> = call
            .chunks_exact(ipir_sp_client::profile::request_bytes(ROWS))
            .flat_map(|r| now.respond_earlier(r, &changes, &chosen).unwrap().0)
            .collect();
        assert_eq!(answered.bytes, theirs, "height {g}: patch 0005's answer");
        // The answers decode to the rows as they were.
        let published: Vec<u8> = {
            let mut file = ipir_sp_core::MASKS_MAGIC.to_vec();
            file.extend(ipir_sp_core::setup_id(ROWS).unwrap());
            masks.iter().for_each(|m| file.extend(&m[..MASK_PART]));
            masks.iter().for_each(|m| file.extend(&m[MASK_PART..]));
            file
        };
        decode_two(t.served_cells(g), &published, &answered.bytes, g as u64);
    }
    std::fs::remove_dir_all(dir).unwrap();
}

/// Every request of a call goes through one pass over the table: calls of every grouping of the packed kernel (four
/// requests at a time, then two, then one) and the longest call give, at each earlier height, the bytes patch 0005's
/// `respond_earlier` gives one request after another.
#[test]
fn a_call_of_any_size_at_an_earlier_height_is_answered_as_its_requests_one_after_another() {
    let mut t = Followed::start();
    t.height(&[(3, 1000, run_cells(49, 1))]);
    // Block 1 is added, and block 0 changes in place in a row one of the requests asks for.
    t.height(&[(7, RING, run_cells(49, 2)), (980, 50, run_cells(4, 3))]);
    t.height(&[(980, 52, run_cells(4, 4)), (9, RING + 49, run_cells(49, 5))]);
    let latest = t.heights.len() - 1;
    let now = upstream(ROWS, t.served_cells(latest));
    let snapshot = t.table.snapshot();
    for g in 0..latest {
        let then = upstream(ROWS, t.served_cells(g));
        let served = t.heights[g].served;
        let states: Vec<_> = (0..served)
            .map(|block| Some(then.packing_state(block).unwrap()))
            .collect();
        for count in [1usize, 2, 5, 7, 32] {
            let call: Vec<u8> = (0..count)
                .flat_map(|i| request(ROWS, (i * 977 + 3) % ROWS, (100 * count + i) as u64))
                .collect();
            let past = t.past_call(g);
            let changes: Vec<NativeCellChange> = (past.changes.iter())
                .map(|c| NativeCellChange {
                    row: c.row,
                    col: c.col,
                    before: c.before,
                })
                .collect();
            let answered = t.table.respond_past(&snapshot, &call, past).unwrap();
            let theirs: Vec<u8> = call
                .chunks_exact(call.len() / count)
                .flat_map(|r| now.respond_earlier(r, &changes, &states).unwrap().0)
                .collect();
            assert_eq!(answered.count, count);
            assert!(
                answered.bytes == theirs,
                "height {g}, a call of {count}: patch 0005's answers"
            );
        }
    }
}

/// Checks the answers to `two_requests(n)` decode to rows 3 and 7 of `cells`.
fn decode_two(cells: &[u16], masks: &[u8], answers: &[u8], n: u64) {
    use ipir_sp_client::{Client, TableSetup};
    let cols = cells.len() / ROWS;
    let client = Client::new(TableSetup::new(ROWS, cols).unwrap(), masks).unwrap();
    let each = ipir_sp_client::profile::response_bytes(cols);
    for (answer, row) in answers.chunks_exact(each).zip([3usize, 7]) {
        let state = client
            .request_from_randomness(row, randomness(ROWS, row, n))
            .unwrap();
        assert_eq!(
            client.decode(&state, answer).unwrap(),
            row_of(ROWS, cells, row),
            "row {row}"
        );
    }
}

#[test]
fn a_changed_block_without_its_state_is_refused_and_a_cell_left_out_differs() {
    let mut t = Followed::start();
    t.height(&[(3, 1000, run_cells(49, 1))]);
    t.height(&[(3, 1010, run_cells(4, 2))]);
    let snapshot = t.table.snapshot();
    let call = two_requests(9);
    let (whole, _) = Table::build(ROWS, 1, blocks(ROWS, t.served_cells(0)), cpu()).unwrap();
    let expected = whole.respond(&call).unwrap().bytes;

    // Block 0 changed since height 0: its state now is refused for it.
    let mut past = t.past_call(0);
    past.states.clear();
    let error = t.table.respond_past(&snapshot, &call, past).err().unwrap();
    assert_eq!(error.kind(), ErrorKind::Invalid);
    assert!(
        error.message().contains("column block 0 changed since"),
        "{error}"
    );

    // One cell left out of the take-back gives other bytes.
    let mut past = t.past_call(0);
    past.changes.remove(7);
    assert_ne!(
        t.table.respond_past(&snapshot, &call, past).unwrap().bytes,
        expected
    );

    // A cell named twice, a state for a block not answered, a block count out of range: refused.
    let mut past = t.past_call(0);
    let again = past.changes[0];
    past.changes.push(again);
    let error = t.table.respond_past(&snapshot, &call, past).err().unwrap();
    assert!(error.message().contains("named twice"), "{error}");
    let mut past = t.past_call(0);
    past.blocks = 2;
    assert_eq!(
        t.table
            .respond_past(&snapshot, &call, past)
            .err()
            .unwrap()
            .kind(),
        ErrorKind::Invalid
    );
    // A call the scheme refuses is refused as the current answer refuses it.
    let mut bad = call.clone();
    bad[5] ^= 1;
    assert_eq!(
        t.table
            .respond_past(&snapshot, &bad, t.past_call(0))
            .err()
            .unwrap()
            .kind(),
        ErrorKind::Refused
    );
    assert_eq!(
        t.table
            .respond_past(&snapshot, &call, t.past_call(0))
            .unwrap()
            .bytes,
        expected
    );
}

#[test]
fn a_stored_state_is_refused_for_another_block_and_a_removed_file_fails_the_answer() {
    let mut t = Followed::start();
    t.height(&[(3, 1000, run_cells(49, 1))]);
    let dir = folder("files");
    let (_, past) = &t.heights[1].replaced[0];
    assert!(past.info().whole);
    let path = dir.join("block.past");
    let written = past.store(&path, b"commitments/0/0/0-0").unwrap();
    assert_eq!(written, std::fs::metadata(&path).unwrap().len() as usize);
    assert!(past.info().bytes > 0 && !past.info().whole);

    // Another label, another row count, a file cut short: refused.
    let wrong_label = past.load(&path, b"commitments/0/0/1-1").err().unwrap();
    assert_eq!(wrong_label.kind(), ErrorKind::Invalid);
    assert!(
        wrong_label.message().contains("another label"),
        "{wrong_label}"
    );
    let (other, _) = Table::build(4096, 1, vec![cells(4096, RING, 3)], cpu()).unwrap();
    let prepared = other
        .prepare_block(
            0,
            None,
            &[Run {
                row: 0,
                col: 0,
                cells: &[1],
            }],
        )
        .unwrap();
    let replaced = other.serve(&[prepared.id]).unwrap().previous.remove(0);
    let foreign = other.keep_past(replaced).unwrap();
    let wrong_rows = foreign.load(&path, b"commitments/0/0/0-0").err().unwrap();
    assert_eq!(wrong_rows.kind(), ErrorKind::Invalid, "{wrong_rows}");
    let short = dir.join("short.past");
    let bytes = std::fs::read(&path).unwrap();
    std::fs::write(&short, &bytes[..bytes.len() - 1]).unwrap();
    assert_eq!(
        past.load(&short, b"commitments/0/0/0-0")
            .err()
            .unwrap()
            .kind(),
        ErrorKind::Invalid
    );
    assert!(past.load(&path, b"commitments/0/0/0-0").is_ok());

    // A block never stored cannot be unloaded; a stored one unloads and answers from its file.
    assert_eq!(foreign.unload().err().unwrap().kind(), ErrorKind::Invalid);
    assert!(past.unload().unwrap());
    let snapshot = t.table.snapshot();
    let call = two_requests(4);
    let (whole, _) = Table::build(ROWS, 1, blocks(ROWS, t.served_cells(0)), cpu()).unwrap();
    let expected = whole.respond(&call).unwrap().bytes;
    // Taken (the file opened), then removed: the answer still reads it, and keeps the state it read.
    let taken = t.past_call(0);
    std::fs::remove_file(&path).unwrap();
    assert_eq!(
        t.table.respond_past(&snapshot, &call, taken).unwrap().bytes,
        expected
    );
    assert!(past.info().loaded);
    // Unloaded, and removed before it is taken: the call fails as the server's failure.
    assert!(past.unload().unwrap());
    let error = past.take().err().unwrap();
    assert_eq!(error.kind(), ErrorKind::Failed);
    // A file cut short since it was stored fails the answer, never other bytes.
    past.load(&short, b"x").err().unwrap();
    std::fs::write(&path, &bytes).unwrap();
    past.load(&path, b"commitments/0/0/0-0").unwrap();
    assert!(past.unload().unwrap());
    std::fs::write(&path, &bytes[..1000]).unwrap();
    let taken = t.past_call(0);
    let error = t.table.respond_past(&snapshot, &call, taken).err().unwrap();
    assert_eq!(error.kind(), ErrorKind::Failed, "{error}");
    // A state not read keeps nothing in memory, and the next answer reads the file again.
    assert!(!past.info().loaded && past.info().bytes == 0);
    std::fs::write(&path, &bytes).unwrap();
    let taken = t.past_call(0);
    assert_eq!(
        t.table.respond_past(&snapshot, &call, taken).unwrap().bytes,
        expected
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_state_read_from_its_file_stays_loaded_and_the_next_answers_read_no_file() {
    let mut t = Followed::start();
    t.height(&[(3, 1000, run_cells(49, 1))]);
    t.height(&[(3, 1010, run_cells(4, 2))]);
    let dir = folder("reads");
    let label = b"commitments/0/0/0-0";
    for (h, path) in [(1, dir.join("1.past")), (2, dir.join("2.past"))] {
        let (_, past) = &t.heights[h].replaced[0];
        past.store(&path, label).unwrap();
        assert!(past.unload().unwrap());
        let info = past.info();
        assert!(
            !info.loaded && info.bytes == 0 && info.reads == 0,
            "{info:?}"
        );
    }
    let snapshot = t.table.snapshot();
    let call = two_requests(6);
    let (whole, _) = Table::build(ROWS, 1, blocks(ROWS, t.served_cells(0)), cpu()).unwrap();
    let expected = whole.respond(&call).unwrap().bytes;
    let answer = |t: &Followed| {
        t.table
            .respond_past(&snapshot, &call, t.past_call(0))
            .unwrap()
            .bytes
    };
    let past = &t.heights[1].replaced[0].1;

    // The first answer reads the file once and keeps the state it read; the next ones read no file.
    assert_eq!(answer(&t), expected);
    let info = past.info();
    assert!(
        info.loaded && info.stored && !info.whole && info.bytes > 0,
        "{info:?}"
    );
    assert_eq!(info.reads, 1);
    for _ in 0..3 {
        assert_eq!(answer(&t), expected);
    }
    assert_eq!(
        past.info().reads,
        1,
        "the answers after the first read no file"
    );
    // The state of another block is not taken: the block of height 2 was never answered.
    assert_eq!(t.heights[2].replaced[0].1.info().reads, 0);

    // Unloaded again: the next answer reads the file again, once.
    assert!(past.unload().unwrap());
    assert_eq!(answer(&t), expected);
    assert_eq!(answer(&t), expected);
    assert_eq!(past.info().reads, 2);

    // Two answers asked one after the other, before either is made: one read, and one state stays.
    assert!(past.unload().unwrap());
    let (first, second) = (t.past_call(0), t.past_call(0));
    assert_eq!(
        t.table.respond_past(&snapshot, &call, first).unwrap().bytes,
        expected
    );
    assert_eq!(
        t.table
            .respond_past(&snapshot, &call, second)
            .unwrap()
            .bytes,
        expected
    );
    assert_eq!(past.info().reads, 3);
    assert!(past.info().loaded);

    // A block let go after an answer opened its file: the answer reads it and keeps nothing.
    assert!(past.unload().unwrap());
    let taken = t.past_call(0);
    let (_, let_go) = t.heights[1].replaced.remove(0);
    drop(let_go);
    assert_eq!(
        t.table.respond_past(&snapshot, &call, taken).unwrap().bytes,
        expected
    );
    std::fs::remove_dir_all(dir).unwrap();
}

/// A file whose bytes come when the test says so: a named pipe at `path`, given `bytes` once the sender returned is
/// used (or dropped, which gives none). Its reader waits until then.
#[cfg(unix)]
fn held_back(path: &std::path::Path, bytes: Vec<u8>) -> std::sync::mpsc::Sender<()> {
    let _ = std::fs::remove_file(path);
    assert!(std::process::Command::new("mkfifo")
        .arg(path)
        .status()
        .unwrap()
        .success());
    let (send, receive) = std::sync::mpsc::channel();
    let path = path.to_path_buf();
    std::thread::spawn(move || {
        // Opened once the reader opens it.
        let mut pipe = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        if receive.recv().is_ok() {
            std::io::Write::write_all(&mut pipe, &bytes).unwrap();
        }
    });
    send
}

#[cfg(unix)]
#[test]
fn answers_that_need_a_state_while_its_file_is_read_share_the_read_and_no_thread_waits_for_it() {
    use std::sync::mpsc::channel;
    const ANSWERS: usize = 48;
    let mut t = Followed::start();
    t.height(&[(3, 1000, run_cells(49, 1))]);
    let dir = folder("shared");
    let path = dir.join("block.past");
    let past = &t.heights[1].replaced[0].1;
    past.store(&path, b"l").unwrap();
    let bytes = std::fs::read(&path).unwrap();
    let call = two_requests(8);
    let (whole, _) = Table::build(ROWS, 1, blocks(ROWS, t.served_cells(0)), cpu()).unwrap();
    let expected = whole.respond(&call).unwrap().bytes;
    let table = &t.table;
    let snapshot = table.snapshot();

    // The read fails (no bytes come): every answer that waits fails, and nothing stays in memory.
    assert!(past.unload().unwrap());
    let give = held_back(&path, bytes.clone());
    let (send, ready) = channel();
    for _ in 0..3 {
        let send = send.clone();
        t.past_call(0)
            .when_read(move |past| send.send(past).unwrap());
    }
    assert!(
        ready.try_recv().is_err(),
        "no answer goes on before the read ends"
    );
    drop(give);
    for _ in 0..3 {
        let error = table
            .respond_past(&snapshot, &call, ready.recv().unwrap())
            .err()
            .unwrap();
        assert_eq!(error.kind(), ErrorKind::Failed, "{error}");
    }
    let info = past.info();
    assert!(
        !info.loaded && info.bytes == 0 && info.reads == 1,
        "{info:?}"
    );

    // The next ones read it again, once for all of them; asking them holds this thread for none of it.
    let give = held_back(&path, bytes.clone());
    for _ in 0..ANSWERS {
        let send = send.clone();
        t.past_call(0)
            .when_read(move |past| send.send(past).unwrap());
    }
    assert!(ready.try_recv().is_err());
    assert_eq!(past.info().reads, 2);
    give.send(()).unwrap();
    for _ in 0..ANSWERS {
        let ready = ready.recv().unwrap();
        let answers = table.respond_past(&snapshot, &call, ready);
        assert_eq!(answers.unwrap().bytes, expected);
    }
    let info = past.info();
    assert!(info.loaded && info.reads == 2, "{info:?}");

    // In memory: the call goes on at once.
    t.past_call(0)
        .when_read(move |past| send.send(past).unwrap());
    assert!(ready.try_recv().is_ok());

    // The block let go while its file is read, and the file removed: the answers that waited are made.
    assert!(past.unload().unwrap());
    let give = held_back(&path, bytes);
    let taken = [t.past_call(0), t.past_call(0)];
    std::fs::remove_file(&path).unwrap();
    drop(t.heights[1].replaced.remove(0));
    give.send(()).unwrap();
    for taken in taken {
        assert_eq!(
            t.table.respond_past(&snapshot, &call, taken).unwrap().bytes,
            expected
        );
    }
    std::fs::remove_dir_all(dir).unwrap();
}

/// On each answer backend that passed the probe of the tests' process (the GPU among them where it did, required with
/// `UMBRADB_IPIR_SP_GPU_REQUIRED=1`), a table followed through the heights answers every earlier height on the CPU with
/// the bytes of a table built whole at that height, some states read from their files, with no device time and no
/// change of placement; the table stays on its backend, which answers the latest height with the CPU's bytes.
#[test]
fn a_table_on_each_backend_answers_every_earlier_height_on_the_cpu() {
    for name in present() {
        let mut t = Followed::start_on(Some(&name));
        t.height(&[(3, 1000, run_cells(49, 1))]);
        t.height(&[(7, RING - 8, run_cells(8, 2)), (7, RING, run_cells(41, 3))]);
        t.height(&[(3, 1010, run_cells(4, 4)), (100, 50, run_cells(4, 5))]);
        t.height(&[
            (9, 2 * RING + 10, run_cells(49, 8)),
            (100, 52, run_cells(2, 9)),
        ]);
        let dir = folder(&format!("backend-{name}"));
        // Every other replaced block stored and unloaded: its state is read from its file.
        for (h, height) in t.heights.iter().enumerate() {
            for (i, (index, past)) in height.replaced.iter().enumerate() {
                if (h + i) % 2 == 0 {
                    let path = dir.join(format!("{h}-{index}.past"));
                    past.store(&path, format!("test/{h}/{index}").as_bytes())
                        .unwrap();
                    assert!(past.unload().unwrap());
                }
            }
        }
        let latest = t.heights.len() - 1;
        let snapshot = t.table.snapshot();
        for g in 0..latest {
            let call = two_requests(g as u64);
            let (whole, _) = Table::build(
                ROWS,
                t.heights[g].served,
                blocks(ROWS, t.served_cells(g)),
                cpu(),
            )
            .unwrap();
            let answered = t
                .table
                .respond_past(&snapshot, &call, t.past_call(g))
                .unwrap();
            assert_eq!(
                answered.bytes,
                whole.respond(&call).unwrap().bytes,
                "{name}, height {g}: the answers of a whole build"
            );
            assert_eq!(
                (
                    answered.backend.as_str(),
                    answered.device_ms,
                    answered.placement.as_deref()
                ),
                (CPU, None, None),
                "{name}, height {g}"
            );
            assert!(answered.warnings.is_empty(), "{:?}", answered.warnings);
        }
        // The table stays on its backend, which answers the latest height with the CPU's bytes.
        assert_eq!(t.table.backend(), name);
        assert_eq!(t.table.info().backend_reason, None);
        let call = two_requests(99);
        let now = t.table.respond(&call).unwrap();
        assert_eq!(
            (now.backend.as_str(), now.placement.as_deref()),
            (name.as_str(), None)
        );
        assert!(now.warnings.is_empty(), "{:?}", now.warnings);
        assert_eq!(now.bytes, cpu_answers(&t.table, &call));
        let (whole, _) = Table::build(
            ROWS,
            t.heights[latest].served,
            blocks(ROWS, t.served_cells(latest)),
            cpu(),
        )
        .unwrap();
        assert_eq!(now.bytes, whole.respond(&call).unwrap().bytes);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn overlapping_runs_both_give_the_cells_as_served() {
    let (table, _) = Table::build(ROWS, 1, vec![cells(ROWS, RING, 5)], cpu()).unwrap();
    let served = table.snapshot().blocks()[0].cells().to_vec();
    let first: Vec<u16> = vec![11, 12, 13, 14];
    let second: Vec<u16> = vec![21, 22];
    let prepared = table
        .prepare_block(
            0,
            None,
            &[
                Run {
                    row: 4,
                    col: 100,
                    cells: &first,
                },
                Run {
                    row: 4,
                    col: 102,
                    cells: &second,
                },
            ],
        )
        .unwrap();
    let at = |col: usize| served[col * ROWS + 4];
    assert_eq!(
        prepared.replaced,
        vec![
            vec![at(100), at(101), at(102), at(103)],
            vec![at(102), at(103)]
        ]
    );
}

/// Times calls at an earlier height, one block of the table changed since (a 49-cell record appended), beside the same
/// calls at the latest height, in turns.
#[test]
#[ignore = "a measurement: about a minute, on an idle machine"]
fn past_time() {
    println!("rayon threads {}", rayon::current_num_threads());
    let large = std::env::var_os("UMBRADB_IPIR_SP_LARGE").is_some();
    let shapes = [
        ("small", 2048, 2),
        ("wide", 10240, 2),
        ("1M", 4096, 6),
        ("10M", 14336, 17),
    ];
    for (name, rows, served) in shapes.into_iter().filter(|s| large || s.0 != "10M") {
        let (table, _) = Table::build(
            rows,
            served,
            blocks(rows, &cells(rows, served * RING, 73)),
            cpu(),
        )
        .unwrap();
        let block = served - 1;
        let run = run_cells(49, 1);
        let col = block * RING + 100;
        let prepared = table
            .prepare_block(
                block,
                None,
                &[Run {
                    row: 3,
                    col,
                    cells: &run,
                }],
            )
            .unwrap();
        let changes: Vec<CellBefore> = (prepared.replaced[0].iter().enumerate())
            .map(|(i, &before)| CellBefore {
                row: 3,
                col: (col + i) as u32,
                before,
            })
            .collect();
        let replaced = table.serve(&[prepared.id]).unwrap().previous.remove(0);
        let past = table.keep_past(replaced).unwrap();
        let snapshot = table.snapshot();
        for count in [1, 2, 4, 8, 32] {
            let call: Vec<u8> = (0..count)
                .flat_map(|i| request(rows, (i * 977 + 3) % rows, 9 + i as u64))
                .collect();
            let (mut earlier, mut latest) = (Vec::new(), Vec::new());
            for round in 0..8 {
                let given = PastCall {
                    blocks: served,
                    states: vec![past.take().unwrap()],
                    changes: changes.clone(),
                };
                let t = std::time::Instant::now();
                table.respond_past(&snapshot, &call, given).unwrap();
                let a = t.elapsed().as_secs_f64() * 1e3;
                let t = std::time::Instant::now();
                table.respond_at(&snapshot, &call).unwrap();
                let b = t.elapsed().as_secs_f64() * 1e3;
                if round > 0 {
                    earlier.push(a);
                    latest.push(b);
                }
            }
            earlier.sort_by(f64::total_cmp);
            latest.sort_by(f64::total_cmp);
            println!(
                "{name} ({rows} × {}), call of {count}: earlier height {:.2} ms, latest {:.2} ms",
                served * RING,
                earlier[earlier.len() / 2],
                latest[latest.len() / 2]
            );
        }
    }
}
