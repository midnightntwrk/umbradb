//! Answers at an earlier state with chosen packing states (patch 0005: `pack_blocks`, `NativeServer::pack_response_with`,
//! `respond_earlier`, `replace_block` handing back the state it replaces, `packing_state_to_bytes` and
//! `packing_state_from_bytes`), at the production profile with the setup without the column count and zero seeds. A
//! table is followed through states A, B and C block by block, as a table layer follows the chain, keeping the
//! packing state each compile replaces; from the table at C, the answer at A and at B, with the cells changed since
//! taken back and the kept states chosen for the blocks that changed, is byte-equal to the answer of the table built
//! whole at that state, and decodes to that state's cells. Runs in both builds (with and without
//! `--no-default-features`); the patch's own test in `ipir-sp/src/native.rs` also covers a one-mask profile.
use ipir_sp::native::{
    pack_blocks, packing_state_from_bytes, packing_state_to_bytes, NativeCellChange,
    NativePreprocessed, NativePublicSetup, NativeServer, NativeServerRequest, PACKING_STATE_MAGIC,
};
use ipir_sp_checks::respond_digest::*;
use ipir_sp_checks::*;
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::ops::Range;

/// Cells of one output record (98 bytes).
const RECORD: usize = 49;

/// A table's cells, column-major, as the tests change them.
#[derive(Clone)]
struct Cells {
    rows: usize,
    cells: Vec<u16>,
}

impl Cells {
    fn empty(rows: usize, blocks: usize) -> Self {
        Self {
            rows,
            cells: vec![0; rows * blocks * RING],
        }
    }

    fn blocks(&self) -> usize {
        self.cells.len() / (self.rows * RING)
    }

    /// The table gains column blocks of zeros (its capacity reached, at the end).
    fn widen(&mut self, blocks: usize) {
        self.cells.resize(self.rows * blocks * RING, 0);
    }

    fn at(&self, row: usize, col: usize) -> u16 {
        self.cells[col * self.rows + row]
    }

    /// Writes `len` cells of `row` from column `col` on, each nonzero and other than it was.
    fn write(&mut self, row: usize, col: usize, len: usize, rng: &mut ChaCha20Rng) {
        for c in col..col + len {
            let i = c * self.rows + row;
            let before = self.cells[i];
            while self.cells[i] == before || self.cells[i] == 0 {
                self.cells[i] = rng.next_u32() as u16;
            }
        }
    }

    /// Records in the record slots `slots` of column block `block`, in the rows `rows` steps through.
    fn fill(&mut self, block: usize, slots: Range<usize>, step: usize, rng: &mut ChaCha20Rng) {
        for slot in slots {
            for row in (0..self.rows).step_by(step) {
                self.write(row, block * RING + slot * RECORD, RECORD, rng);
            }
        }
    }

    fn block(&self, block: usize) -> Vec<u16> {
        self.cells[block * self.rows * RING..(block + 1) * self.rows * RING].to_vec()
    }

    /// The table of these cells, built whole by upstream's build.
    fn table(&self) -> NativeServer {
        NativeServer::build_with_concurrency(
            setup(self.rows, self.blocks() * RING),
            self.cells.clone(),
            2,
        )
        .unwrap()
    }

    /// The cells that differ from `earlier`'s (zeros past its width), each once with its value there: what a table
    /// layer keeps to answer at `earlier`.
    fn since(&self, earlier: &Cells) -> Vec<NativeCellChange> {
        (0..self.cells.len())
            .filter_map(|i| {
                let before = earlier.cells.get(i).copied().unwrap_or(0);
                (self.cells[i] != before).then_some(NativeCellChange {
                    row: (i % self.rows) as u32,
                    col: (i / self.rows) as u32,
                    before,
                })
            })
            .collect()
    }

    fn row(&self, row: usize) -> Vec<u64> {
        (0..self.blocks() * RING)
            .map(|col| u64::from(self.at(row, col)))
            .collect()
    }
}

/// A packing state written to bytes under `label` and read back for a table of `rows` rows.
fn stored(rows: usize, state: &NativePreprocessed, label: &[u8]) -> NativePreprocessed {
    let one = setup(rows, RING);
    let bytes = packing_state_to_bytes(&one, state, label).unwrap();
    packing_state_from_bytes(&one, &bytes, label).unwrap()
}

/// States A, B and C of one table, followed block by block from A, and the packing states its compiles replaced.
struct Followed {
    a: Cells,
    b: Cells,
    c: Cells,
    /// The table at C, put together from A by compiling the changed blocks alone.
    table: NativeServer,
    /// Block 0's packing state at A, handed back when B compiled it again.
    kept_at_b: NativePreprocessed,
    /// Block 1's packing state at A and B, handed back when C compiled it again.
    kept_at_c: NativePreprocessed,
}

/// A: two column blocks, records in the first 20 slots of block 0 and the first 5 of block 1. B: in block 0, records
/// appended in slot 20 (every other row) and a record's last two cells changed in place (every seventh row). C: in
/// block 1, a record's last two cells changed in place (100 rows); records across the edge of blocks 1 and 2 (three
/// rows); records in block 3 (50 rows): the table grew by two blocks. Only the changed blocks are compiled again.
fn follow(rows: usize) -> Followed {
    let mut rng = ChaCha20Rng::seed_from_u64(0x0905_0000 + rows as u64);
    let one = setup(rows, RING);
    let mut a = Cells::empty(rows, 2);
    a.fill(0, 0..20, 1, &mut rng);
    a.fill(1, 0..5, 1, &mut rng);
    let mut table = a.table();

    let mut b = a.clone();
    for row in (0..rows).step_by(2) {
        b.write(row, 20 * RECORD, RECORD, &mut rng);
    }
    for row in (0..rows).step_by(7) {
        b.write(row, 3 * RECORD + RECORD - 2, 2, &mut rng);
    }
    assert!(
        b.since(&a).iter().all(|x| (x.col as usize) < RING),
        "B changes block 0 only"
    );
    let kept_at_b = table
        .replace_block(0, NativeServer::compile_block(&one, b.block(0)).unwrap())
        .unwrap();

    let mut c = b.clone();
    c.widen(4);
    for row in 0..100 {
        c.write(row, RING + 2 * RECORD + RECORD - 2, 2, &mut rng);
    }
    for row in [3, rows / 2 + 1, rows - 1] {
        c.write(row, 2 * RING - 8, RECORD, &mut rng);
    }
    for row in 0..50 {
        c.write(row, 3 * RING, RECORD, &mut rng);
    }
    assert!(
        c.since(&b).iter().all(|x| x.col as usize >= RING),
        "C leaves block 0 as it was"
    );
    let kept_at_c = table
        .replace_block(1, NativeServer::compile_block(&one, c.block(1)).unwrap())
        .unwrap();
    for block in [2, 3] {
        table
            .push_block(
                setup(rows, (block + 1) * RING),
                NativeServer::compile_block(&one, c.block(block)).unwrap(),
            )
            .unwrap();
    }
    Followed {
        a,
        b,
        c,
        table,
        kept_at_b,
        kept_at_c,
    }
}

/// From the table at C, the answers at A (block 0's state kept at B, block 1's kept at C: two generations mixed) and
/// at B (block 0's current state, block 1's kept at C) equal the whole builds' answers, with the kept states as they
/// are and written to bytes and read back, and decode to the state's cells. The answer at A has A's two blocks while
/// the table has four. At A the table's own state is refused for block 0, which changed since; packed with that state
/// all the same, block 0's part of the answer decodes to other cells (the negative control).
fn earlier_states_are_answered(rows: usize) {
    let f = follow(rows);
    let narrow = setup(rows, 2 * RING);
    assert_eq!(
        f.table.setup().id(),
        narrow.id(),
        "one identifier at every width"
    );
    assert!(
        f.table
            .respond(request(rows, 4 * RING, 3, 70).bytes())
            .unwrap()
            .0
            == f.c
                .table()
                .respond(request(rows, 4 * RING, 3, 70).bytes())
                .unwrap()
                .0,
        "the followed table answers at C as a whole build of C"
    );
    let read_back = [
        stored(rows, &f.kept_at_b, b"table t, block 0, state A"),
        stored(rows, &f.kept_at_c, b"table t, block 1, state B"),
    ];
    for (kept_b, kept_c, how) in [
        (&f.kept_at_b, &f.kept_at_c, "kept"),
        (&read_back[0], &read_back[1], "read back from bytes"),
    ] {
        let earlier: [(&str, &Cells, [Option<&NativePreprocessed>; 2]); 2] = [
            ("A", &f.a, [Some(kept_b), Some(kept_c)]),
            ("B", &f.b, [None, Some(kept_c)]),
        ];
        for (name, state, chosen) in earlier {
            let whole = state.table();
            let changes = f.c.since(state);
            assert!(!changes.is_empty());
            let prepared = whole.published().prepare(whole.setup()).unwrap();
            for (row, stream) in [(0, 71), (3, 72), (rows / 2 + 1, 73), (rows - 1, 74)] {
                // A request built for the state's shape: the same bytes as for the table's width now.
                let mut asked = request(rows, 2 * RING, row, stream);
                assert_eq!(asked.bytes(), request(rows, 4 * RING, row, stream).bytes());
                asked.prepare_decode(&prepared).unwrap();
                let (want, _) = whole.respond(asked.bytes()).unwrap();
                let (got, _) = f
                    .table
                    .respond_earlier(asked.bytes(), &changes, &chosen)
                    .unwrap();
                assert_eq!(
                    got.len(),
                    answer_len(2 * RING),
                    "two blocks' worth of bytes"
                );
                assert!(
                    got == want,
                    "{rows} rows, at {name}, states {how}, request for row {row}"
                );
                assert_eq!(
                    asked.decode_prepared(&prepared, &got).unwrap(),
                    state.row(row)
                );

                // The free-standing steps: the request read for the narrower setup, the first pass taken back, the
                // blocks packed with the chosen states.
                let read = NativeServerRequest::read(&narrow, asked.bytes()).unwrap();
                let mut pass = f.table.first_pass(&read).unwrap();
                f.table.take_back(&read, &mut pass, &changes).unwrap();
                let blocks: Vec<&NativePreprocessed> = chosen
                    .iter()
                    .enumerate()
                    .map(|(i, given)| given.unwrap_or_else(|| f.table.packing_state(i).unwrap()))
                    .collect();
                assert!(
                    pack_blocks(&narrow, &read, &pass[..2 * RING], &blocks)
                        .unwrap()
                        .0
                        == want
                );

                if name == "A" && how == "kept" {
                    // Block 0 changed since A: the table's own state is refused for it, by the whole answer and by
                    // the packing step.
                    let wrong = [None, Some(kept_c)];
                    let refused = f
                        .table
                        .respond_earlier(asked.bytes(), &changes, &wrong)
                        .expect_err("the table's own state refused for a changed block")
                        .to_string();
                    assert!(refused.contains("column block 0 changed"), "{refused}");
                    assert!(f
                        .table
                        .pack_response_with(&read, &pass, &changes, &wrong)
                        .is_err());
                    // Negative control: packed with that state all the same, it answers otherwise.
                    let current = [f.table.packing_state(0).unwrap(), kept_c];
                    let (other, _) =
                        pack_blocks(&narrow, &read, &pass[..2 * RING], &current).unwrap();
                    assert!(other != want);
                    assert!(
                        other[68..68 + RING * RESPONSE_BITS / 8]
                            != want[68..68 + RING * RESPONSE_BITS / 8]
                    );
                    assert!(
                        other[68 + RING * RESPONSE_BITS / 8..]
                            == want[68 + RING * RESPONSE_BITS / 8..]
                    );
                    let decoded = asked.decode_prepared(&prepared, &other).unwrap();
                    assert!(decoded[..RING] != state.row(row)[..RING]);
                }
            }
        }
    }
}

#[test]
fn earlier_states_are_answered_at_2048_rows() {
    earlier_states_are_answered(2048);
}

#[test]
fn earlier_states_are_answered_at_8192_rows() {
    earlier_states_are_answered(8192);
}

/// A column block's stored packing state: its size and header, a round trip to the same masks and matrix words (and
/// the same bytes written again), readable for a table of any width under the label it was written with; refused for
/// another label, another row count, another setup, another profile, cut short, with bytes after it, a padding byte
/// set, or damaged.
#[test]
fn stored_packing_states_round_trip_and_are_refused_where_they_do_not_belong() {
    const LABEL: &[u8] = b"table t, block 0, height 1000";
    let rows = 2048;
    let one = setup(rows, RING);
    let mut rng = ChaCha20Rng::seed_from_u64(0x0905_1000);
    let mut cells = Cells::empty(rows, 1);
    cells.fill(0, 0..30, 1, &mut rng);
    let block = NativeServer::compile_block(&one, cells.block(0)).unwrap();
    let state = block.preprocessed();
    let bytes = packing_state_to_bytes(&one, state, LABEL).unwrap();
    // A 232-byte header, then upstream's payload: 56 bytes, both masks (2 × 2,048 words) and 2,048 × 4,096 matrix
    // words of 32 bits.
    let head = 232;
    assert_eq!(bytes.len(), head + 56 + 2 * RING * 8 + RING * 2 * RING * 4);
    assert_eq!(bytes.len(), 33_587_488);
    assert_eq!(&bytes[..8], PACKING_STATE_MAGIC);
    assert_eq!(bytes[8..40], one.id());
    assert_eq!(bytes[40..72], Sha256::digest(LABEL)[..]);
    assert_eq!(bytes[72..80], (rows as u64).to_le_bytes());
    let encoding = packing_encoding();
    assert_eq!(&bytes[96..96 + encoding.len()], &encoding[..]);
    assert!(bytes[96 + encoding.len()..head - 40]
        .iter()
        .all(|&x| x == 0));
    let mut digest = Sha256::new();
    digest.update(&bytes[..head - 32]);
    digest.update(&bytes[head..]);
    assert_eq!(bytes[head - 32..head], digest.finalize()[..]);
    assert_eq!(&bytes[head..head + 8], b"RNMAP002");

    let back = packing_state_from_bytes(&setup(rows, 5 * RING), &bytes, LABEL).unwrap();
    assert_eq!(back.mask(), state.mask());
    assert_eq!(back.other_mask(), state.other_mask());
    assert!(back.matrix().to_compiled().data == state.matrix().to_compiled().data);
    assert!(packing_state_to_bytes(&one, &back, LABEL).unwrap() == bytes);

    let refused_as = |setup: &NativePublicSetup, bytes: &[u8], label: &[u8], why: &str| {
        let e = packing_state_from_bytes(setup, bytes, label)
            .err()
            .expect("refused")
            .to_string();
        assert!(e.contains(why), "{why}: {e}");
    };
    let refused =
        |setup: &NativePublicSetup, bytes: &[u8], why: &str| refused_as(setup, bytes, LABEL, why);

    // Every table has zero seeds and every block of 2,048 rows the same setup identifier, so the header tells apart
    // none of these; the label does. Another block of the table, a block of another table with the same rows and
    // seeds, the same block compiled from other cells at another height: each is read under its own label and refused
    // where block 0 at height 1,000 is asked for.
    let mut other = cells.clone();
    for row in (0..rows).step_by(3) {
        other.write(row, 30 * RECORD, RECORD, &mut rng);
    }
    let mut block_1 = Cells::empty(rows, 1);
    block_1.fill(0, 0..10, 2, &mut rng);
    let mut table_u = Cells::empty(rows, 1);
    table_u.fill(0, 0..30, 1, &mut rng);
    for (label, block_cells) in [
        (&b"table t, block 1, height 1000"[..], &block_1),
        (&b"table u, block 0, height 1000"[..], &table_u),
        (&b"table t, block 0, height 1001"[..], &other),
    ] {
        let state = NativeServer::compile_block(&one, block_cells.block(0)).unwrap();
        let elsewhere = packing_state_to_bytes(&one, state.preprocessed(), label).unwrap();
        assert!(packing_state_from_bytes(&one, &elsewhere, label).is_ok());
        refused(&one, &elsewhere, "another label");
        refused_as(&one, &bytes, label, "another label");
    }
    assert!(packing_state_to_bytes(&one, state, b"").is_err());
    refused_as(&one, &bytes, b"", "label");

    refused(
        &setup(2 * rows, RING),
        &bytes,
        "another row count: 2048 rows, the table has 4096",
    );
    refused(
        &NativePublicSetup::new_without_columns(profile(rows, RING), [1; 32], ZERO),
        &bytes,
        "another setup identifier",
    );
    refused(
        &NativePublicSetup::new(profile(rows, RING), ZERO, ZERO),
        &bytes,
        "another setup identifier",
    );
    let one_mask = NativePublicSetup::new_without_columns(
        ipir_sp::native::NativeProfile::new(profile(rows, RING).packing().clone(), rows, RING)
            .unwrap(),
        ZERO,
        ZERO,
    );
    refused(&one_mask, &bytes, "another profile");
    for len in [0, 95, head - 1, head, 100_000, bytes.len() - 1] {
        refused(&one, &bytes[..len], "cut short");
    }
    let mut longer = bytes.clone();
    longer.extend_from_slice(&[0; 8]);
    refused(&one, &longer, "bytes after it");
    let mut padded = bytes.clone();
    padded[head - 41] = 1;
    refused(&one, &padded, "padding");
    let mut damaged = bytes.clone();
    damaged[bytes.len() - 4 * 1000] ^= 0x10;
    refused(&one, &damaged, "SHA-256");
    // A state is written only for the setup it was compiled for.
    assert!(packing_state_to_bytes(&setup(2 * rows, RING), state, LABEL).is_err());
    assert!(packing_state_to_bytes(&one_mask, state, LABEL).is_err());
}

/// The answer's steps composed with no state chosen, and with the table's own states given as chosen ones, give the
/// answers `respond` gave before patch 0004 cut it into steps (`expected/respond-digests.json`).
#[test]
fn the_composed_steps_give_the_committed_answers() {
    let path = crate_file(RESPOND_DIGESTS);
    let file: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap())
        .expect("the digests are JSON");
    let (rows, cols, stream) = RESPOND_TABLES[1];
    let blocks = cols / RING;
    let table =
        NativeServer::build_with_concurrency(setup(rows, cols), table_cells(rows, cols, stream), 2)
            .unwrap();
    let own: Vec<&NativePreprocessed> = (0..blocks)
        .map(|i| table.packing_state(i).unwrap())
        .collect();
    let given: Vec<Option<&NativePreprocessed>> = own.iter().map(|&x| Some(x)).collect();
    let none = vec![None; blocks];
    let mut checked = 0;
    for (row, request_stream) in respond_requests(rows) {
        let want = file["answers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| {
                x["rows"] == rows
                    && x["cols"] == cols
                    && x["row"] == row
                    && x["requestStream"] == request_stream
            })
            .and_then(|x| x["answerSha256"].as_str())
            .unwrap()
            .to_string();
        let asked = request(rows, cols, row, request_stream);
        let read = table.read_request(asked.bytes()).unwrap();
        let pass = table.first_pass(&read).unwrap();
        for answer in [
            table.respond_earlier(asked.bytes(), &[], &none).unwrap().0,
            table
                .pack_response_with(&read, &pass, &[], &given)
                .unwrap()
                .0,
            pack_blocks(table.setup(), &read, &pass, &own).unwrap().0,
        ] {
            assert_eq!(hex(&Sha256::digest(&answer)), want, "row {row}");
        }
        checked += 1;
    }
    assert_eq!(checked, 3);
}
