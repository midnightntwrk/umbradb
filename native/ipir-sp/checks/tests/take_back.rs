//! Cells taken back from a first pass (patch 0004: `NativeServer::read_request`, `first_pass`, `take_back`,
//! `pack_response`), at the production profile with the setup without the column count and zero seeds: from a table
//! with records appended or changed in place since an earlier state, the first pass of a request with those cells taken
//! back is, word for word, the first pass of the table built whole at that state. `respond`, now made of the steps,
//! gives the answers it gave before (`expected/respond-digests.json`). Runs in both builds (with and without
//! `--no-default-features`), on the scan layout the host picks; the patch's own test in `ipir-sp/src/native.rs`
//! forces both layouts and both storages.
use ipir_sp::native::{NativeCellChange, NativeRequest, NativeServer};
use ipir_sp_checks::respond_digest::*;
use ipir_sp_checks::*;
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use serde_json::Value;
use std::collections::HashMap;
use std::ops::Range;

/// Cells of one output record (98 bytes); a column block's row holds 41 of them.
const RECORD: usize = 49;

/// A table's cells, column-major, as the tests change them.
#[derive(Clone)]
struct Cells {
    rows: usize,
    cols: usize,
    cells: Vec<u16>,
}

impl Cells {
    /// Every cell empty: zeros.
    fn empty(rows: usize, cols: usize) -> Self {
        Self {
            rows,
            cols,
            cells: vec![0; rows * cols],
        }
    }

    fn at(&self, row: usize, col: usize) -> u16 {
        self.cells[col * self.rows + row]
    }

    /// Writes `len` cells of `row` from column `col` on, each a nonzero value other than the one it had, and returns
    /// the changes that take them back: each cell with its value before the write.
    fn write(
        &mut self,
        row: usize,
        col: usize,
        len: usize,
        rng: &mut ChaCha20Rng,
    ) -> Vec<NativeCellChange> {
        (col..col + len)
            .map(|c| {
                let i = c * self.rows + row;
                let before = self.cells[i];
                while self.cells[i] == before || self.cells[i] == 0 {
                    self.cells[i] = rng.next_u32() as u16;
                }
                NativeCellChange {
                    row: row as u32,
                    col: c as u32,
                    before,
                }
            })
            .collect()
    }

    /// Records in the record slots `slots` of column block `block`, in every row.
    fn fill(&mut self, block: usize, slots: Range<usize>, rng: &mut ChaCha20Rng) {
        for slot in slots {
            for row in 0..self.rows {
                self.write(row, block * RING + slot * RECORD, RECORD, rng);
            }
        }
    }

    /// The table of these cells, built whole by upstream's build.
    fn table(&self) -> NativeServer {
        NativeServer::build_with_concurrency(setup(self.rows, self.cols), self.cells.clone(), 2)
            .unwrap()
    }

    /// The cells that differ from `earlier`, each with its value there, in column-major order.
    fn since(&self, earlier: &Cells) -> Vec<NativeCellChange> {
        (0..self.cols)
            .flat_map(|col| (0..self.rows).map(move |row| (row, col)))
            .filter(|&(row, col)| self.at(row, col) != earlier.at(row, col))
            .map(|(row, col)| NativeCellChange {
                row: row as u32,
                col: col as u32,
                before: earlier.at(row, col),
            })
            .collect()
    }
}

/// The first pass of `table` for `asked`.
fn first_pass(table: &NativeServer, asked: &NativeRequest) -> Vec<u64> {
    let read = table.read_request(asked.bytes()).unwrap();
    table.first_pass(&read).unwrap()
}

/// The first pass of `now` for `asked`, with `changes` taken back.
fn taken_back(now: &NativeServer, asked: &NativeRequest, changes: &[NativeCellChange]) -> Vec<u64> {
    let read = now.read_request(asked.bytes()).unwrap();
    let mut pass = now.first_pass(&read).unwrap();
    now.take_back(&read, &mut pass, changes).unwrap();
    pass
}

/// The changes that take a table back across `steps` (each step's writes, in order), as a table layer keeps them:
/// each cell once, with the value it had before the first write of those steps.
fn across(steps: &[&[NativeCellChange]]) -> Vec<NativeCellChange> {
    let mut first: HashMap<(u32, u32), u16> = HashMap::new();
    let mut order = Vec::new();
    for change in steps.iter().flat_map(|step| step.iter()) {
        first.entry((change.row, change.col)).or_insert_with(|| {
            order.push((change.row, change.col));
            change.before
        });
    }
    order
        .into_iter()
        .map(|(row, col)| NativeCellChange {
            row,
            col,
            before: first[&(row, col)],
        })
        .collect()
}

fn sorted(mut changes: Vec<NativeCellChange>) -> Vec<NativeCellChange> {
    changes.sort_by_key(|c| (c.col, c.row));
    changes
}

/// A table of two column blocks at state A (records in the first 20 slots of block 0, zeros after); records appended
/// in one block (slot 20 of block 0, every other row) and across the edge of blocks 0 and 1 give state B. From B, the
/// appended cells taken back give A's first pass, for requests of three rows.
fn appended_records_are_taken_back(rows: usize) {
    let cols = 2 * RING;
    let mut rng = ChaCha20Rng::seed_from_u64(0x7a6b_0000 + rows as u64);
    let mut a = Cells::empty(rows, cols);
    a.fill(0, 0..20, &mut rng);
    let mut b = a.clone();
    let mut changes = Vec::new();
    for row in (0..rows).step_by(2) {
        changes.extend(b.write(row, 20 * RECORD, RECORD, &mut rng));
    }
    for row in [1, rows / 2 + 1, rows - 1] {
        changes.extend(b.write(row, RING - 8, RECORD, &mut rng));
    }
    assert!(changes.iter().all(|c| c.before == 0), "appended into zeros");
    assert_eq!(sorted(changes.clone()), b.since(&a));
    let (then, now) = (a.table(), b.table());
    for (row, stream) in [(0, 21), (rows / 2 + 1, 22), (rows - 1, 23)] {
        let asked = request(rows, cols, row, stream);
        let want = first_pass(&then, &asked);
        assert_ne!(first_pass(&now, &asked), want);
        assert!(
            taken_back(&now, &asked, &changes) == want,
            "{rows} rows, request for row {row}"
        );
    }
}

#[test]
fn appended_records_are_taken_back_at_2048_rows() {
    appended_records_are_taken_back(2048);
}

#[test]
fn appended_records_are_taken_back_at_8192_rows() {
    appended_records_are_taken_back(8192);
}

/// Cells changed in place (a first coin's last 4 bytes, a group's leaf) taken back with their earlier values give the
/// earlier first pass.
#[test]
fn cells_changed_in_place_are_taken_back() {
    let (rows, cols) = (2048, 2 * RING);
    let mut rng = ChaCha20Rng::seed_from_u64(0x7a6b_1000);
    let mut a = Cells::empty(rows, cols);
    a.fill(0, 0..20, &mut rng);
    a.fill(1, 0..5, &mut rng);
    let mut b = a.clone();
    let mut changes = Vec::new();
    for row in (0..rows).step_by(7) {
        changes.extend(b.write(row, 3 * RECORD + RECORD - 2, 2, &mut rng));
    }
    changes.extend(b.write(100, RING + 2 * RECORD, 16, &mut rng));
    assert!(changes.iter().all(|c| c.before != 0), "changed in place");
    let (then, now) = (a.table(), b.table());
    for (row, stream) in [(0, 31), (100, 32), (rows - 1, 33)] {
        let asked = request(rows, cols, row, stream);
        assert!(taken_back(&now, &asked, &changes) == first_pass(&then, &asked));
    }
}

/// States A, B, C, D: appends in each step, and in C cells changed in place, among them cells B appended. From D, the
/// cells changed since each earlier state, each once with its value there, give that state's first pass.
#[test]
fn several_heights_are_taken_back_from_the_last() {
    let (rows, cols) = (2048, 2 * RING);
    let mut rng = ChaCha20Rng::seed_from_u64(0x7a6b_2000);
    let mut a = Cells::empty(rows, cols);
    a.fill(0, 0..20, &mut rng);
    let mut b = a.clone();
    let mut to_b = Vec::new();
    for row in 0..rows / 2 {
        to_b.extend(b.write(row, 20 * RECORD, RECORD, &mut rng));
    }
    let mut c = b.clone();
    let mut to_c = Vec::new();
    for row in rows / 2..rows {
        to_c.extend(c.write(row, 20 * RECORD, RECORD, &mut rng));
    }
    for row in 0..10 {
        to_c.extend(c.write(row, 21 * RECORD - 2, 2, &mut rng)); // appended in B
        to_c.extend(c.write(100 + row, RECORD - 2, 2, &mut rng)); // there at A
    }
    let mut d = c.clone();
    let mut to_d = Vec::new();
    for row in 0..100 {
        to_d.extend(d.write(row, RING - 8, RECORD, &mut rng));
    }
    for row in 0..50 {
        to_d.extend(d.write(row, RING + 2 * RECORD, RECORD, &mut rng));
    }

    let now = d.table();
    let earlier = [
        ("C", &c, across(&[&to_d[..]])),
        ("B", &b, across(&[&to_c[..], &to_d[..]])),
        ("A", &a, across(&[&to_b[..], &to_c[..], &to_d[..]])),
    ];
    for (name, state, changes) in &earlier {
        assert_eq!(sorted(changes.clone()), d.since(state), "{name}");
        let then = state.table();
        for (row, stream) in [(5, 61), (rows / 2 + 5, 62), (rows - 1, 63)] {
            let asked = request(rows, cols, row, stream);
            assert!(
                taken_back(&now, &asked, changes) == first_pass(&then, &asked),
                "from D back to {name}, request for row {row}"
            );
        }
    }
}

/// An answer packed from the first pass taken back to A, with the current compiled state, equals the answer of the
/// table built whole at A in every column block the appends did not touch; in the touched blocks it differs, because
/// their compiled state at A is needed there (not this patch's).
#[test]
fn an_answer_from_a_taken_back_first_pass_equals_the_earlier_answer_in_untouched_blocks() {
    let (rows, blocks) = (2048, 4);
    let cols = blocks * RING;
    let mut rng = ChaCha20Rng::seed_from_u64(0x7a6b_3000);
    let mut a = Cells::empty(rows, cols);
    for block in 0..blocks {
        a.fill(block, 0..10, &mut rng);
    }
    let mut b = a.clone();
    let mut changes = Vec::new();
    for row in 0..rows / 2 {
        changes.extend(b.write(row, RING + 10 * RECORD, RECORD, &mut rng));
    }
    for row in [3, rows / 2 + 3, rows - 1] {
        changes.extend(b.write(row, 2 * RING - 8, RECORD, &mut rng));
    }
    let touched = [1, 2];
    let (then, now) = (a.table(), b.table());
    let prepared = then.published().prepare(then.setup()).unwrap();
    let block_bytes = RING * RESPONSE_BITS / 8;
    assert_eq!(answer_len(cols), 68 + blocks * block_bytes);
    let part = |answer: &[u8], block: usize| {
        answer[68 + block * block_bytes..68 + (block + 1) * block_bytes].to_vec()
    };
    for (row, stream) in [(3, 41), (rows - 1, 42)] {
        let mut asked = request(rows, cols, row, stream);
        asked.prepare_decode(&prepared).unwrap();
        let (want, _) = then.respond(asked.bytes()).unwrap();
        let read = now.read_request(asked.bytes()).unwrap();
        let mut pass = now.first_pass(&read).unwrap();
        now.take_back(&read, &mut pass, &changes).unwrap();
        let (got, _) = now.pack_response(&read, &pass).unwrap();
        assert_eq!(got.len(), want.len());
        assert_eq!(
            got[..68],
            want[..68],
            "magic, setup identifier, request digest"
        );
        for block in 0..blocks {
            if touched.contains(&block) {
                assert!(
                    part(&got, block) != part(&want, block),
                    "row {row}: block {block} was touched, so it needs its compiled state at A"
                );
            } else {
                assert!(
                    part(&got, block) == part(&want, block),
                    "row {row}: block {block} was not touched"
                );
            }
        }
        let truth: Vec<u64> = (0..cols).map(|col| u64::from(a.at(row, col))).collect();
        assert_eq!(asked.decode_prepared(&prepared, &want).unwrap(), truth);
        let decoded = asked.decode_prepared(&prepared, &got).unwrap();
        for block in (0..blocks).filter(|b| !touched.contains(b)) {
            let range = block * RING..(block + 1) * RING;
            assert_eq!(
                decoded[range.clone()],
                truth[range],
                "row {row}, block {block}"
            );
        }
    }
}

/// A change outside the table, a first pass of another width and a request read for another row count are refused,
/// and leave the first pass as it was; an empty list changes nothing; one wrong earlier value gives another first pass.
#[test]
fn changes_outside_the_table_are_refused() {
    let (rows, cols) = (2048, RING);
    let mut rng = ChaCha20Rng::seed_from_u64(0x7a6b_5000);
    let mut a = Cells::empty(rows, cols);
    a.fill(0, 0..5, &mut rng);
    let table = a.table();
    let asked = request(rows, cols, 7, 51);
    let read = table.read_request(asked.bytes()).unwrap();
    let first = table.first_pass(&read).unwrap();
    assert_eq!(first.len(), cols);
    assert_eq!((read.rows(), read.setup_id()), (rows, table.setup().id()));

    let fine = NativeCellChange {
        row: 7,
        col: 3,
        before: a.at(7, 3) ^ 1,
    };
    let outside = [
        NativeCellChange {
            row: rows as u32,
            col: 0,
            before: 0,
        },
        NativeCellChange {
            row: 0,
            col: cols as u32,
            before: 0,
        },
        NativeCellChange {
            row: u32::MAX,
            col: u32::MAX,
            before: 0,
        },
    ];
    for bad in outside {
        for count in [1, 200_000] {
            let mut changes = vec![fine; count];
            changes.push(bad);
            let mut pass = first.clone();
            assert!(table.take_back(&read, &mut pass, &changes).is_err());
            assert!(
                pass == first,
                "{count} changes and {bad:?}: nothing written"
            );
        }
    }
    let mut pass = first.clone();
    table.take_back(&read, &mut pass, &[]).unwrap();
    assert!(pass == first, "an empty list changes nothing");
    let same = NativeCellChange {
        before: a.at(7, 3),
        ..fine
    };
    table.take_back(&read, &mut pass, &[same]).unwrap();
    assert!(pass == first, "a cell at its value now changes nothing");
    // Negative control: one wrong earlier value gives another first pass, in that column only.
    table.take_back(&read, &mut pass, &[fine]).unwrap();
    let differ: Vec<usize> = (0..cols).filter(|&c| pass[c] != first[c]).collect();
    assert_eq!(differ, [3]);

    let mut short = first[..cols - 1].to_vec();
    assert!(table.take_back(&read, &mut short, &[fine]).is_err());
    assert!(table.pack_response(&read, &short).is_err());
    let mut other = Cells::empty(2 * rows, cols);
    other.fill(0, 0..1, &mut rng);
    let other = other.table();
    let other_read = other
        .read_request(request(2 * rows, cols, 7, 52).bytes())
        .unwrap();
    let mut pass = first.clone();
    assert!(table.take_back(&other_read, &mut pass, &[fine]).is_err());
    assert!(table.first_pass(&other_read).is_err());
    assert!(table.pack_response(&other_read, &first).is_err());
    assert!(pass == first);
    // Upstream's check of the setup identifier, now in `read_request`.
    assert!(table
        .read_request(request(2 * rows, cols, 7, 52).bytes())
        .is_err());
}

/// `respond`, made of the steps, gives the answers it gave before it was cut into them, and the steps give them too.
#[test]
fn respond_gives_the_answers_it_gave_before() {
    let path = crate_file(RESPOND_DIGESTS);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    let digests = respond_digests();
    assert_eq!(digests.len(), 9);
    assert_eq!(
        text,
        respond_digests_json(&digests),
        "respond's answers differ from the committed ones"
    );
    let file: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(file["answers"].as_array().unwrap().len(), digests.len());

    let (rows, cols, stream) = RESPOND_TABLES[0];
    let table =
        NativeServer::build_with_concurrency(setup(rows, cols), table_cells(rows, cols, stream), 1)
            .unwrap();
    let asked = request(rows, cols, 99, 71);
    let read = table.read_request(asked.bytes()).unwrap();
    let pass = table.first_pass(&read).unwrap();
    assert_eq!(
        table.pack_response(&read, &pass).unwrap().0,
        table.respond(asked.bytes()).unwrap().0
    );
}
