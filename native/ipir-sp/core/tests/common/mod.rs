//! What the tests share: cells, requests built by the wallet's client crate, and upstream's server over the same
//! setup, which every table here is compared with.
#![allow(dead_code)]

use ipir_sp::native::NativeServer;
use ipir_sp_client::{profile::RING, Client, TableSetup};
use ipir_sp_core::{AnswerBackend, CpuBackend, Table};
use sha2::{Digest, Sha256};
use std::sync::Arc;

/// The cell at `index` (`col × rows + row`) of a test table, from `salt`: the low 16 bits of `lowbias32` (the hash of
/// the client's vectors) of the index mixed with the salt. Salt 0 gives the client's vector tables' cells.
pub fn cell(index: usize, salt: u32) -> u16 {
    let mut x = (index as u32) ^ salt.wrapping_mul(0x9e37_79b9);
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb_352d);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846c_a68b);
    x ^= x >> 16;
    x as u16
}

/// A `rows × cols` table's cells, column-major.
pub fn cells(rows: usize, cols: usize, salt: u32) -> Vec<u16> {
    (0..rows * cols).map(|i| cell(i, salt)).collect()
}

/// Column-major cells cut into column blocks.
pub fn blocks(rows: usize, cells: &[u16]) -> Vec<Vec<u16>> {
    cells
        .chunks_exact(rows * RING)
        .map(<[u16]>::to_vec)
        .collect()
}

/// One row of column-major cells.
pub fn row_of(rows: usize, cells: &[u16], row: usize) -> Vec<u16> {
    cells.iter().skip(row).step_by(rows).copied().collect()
}

pub fn cpu() -> Arc<dyn AnswerBackend> {
    Arc::new(CpuBackend)
}

/// A table of `rows` rows for `capacity` blocks, serving `cells` (whole blocks).
pub fn table(rows: usize, capacity: usize, cells: &[u16]) -> (Table, Vec<Vec<u8>>) {
    Table::build(rows, capacity, blocks(rows, cells), cpu()).unwrap()
}

/// Upstream's server over the same cells and the setup every table has (without the column count, zero seeds).
pub fn upstream(rows: usize, cells: &[u16]) -> NativeServer {
    let cols = cells.len() / rows;
    NativeServer::build(
        TableSetup::new(rows, cols).unwrap().into_native(),
        cells.to_vec(),
    )
    .unwrap()
}

/// The 32 bytes a test request draws: SHA-256 of `ipir-sp-core/test/`, `rows`, `row` and `n` (u64 little-endian).
pub fn randomness(rows: usize, row: usize, n: u64) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"ipir-sp-core/test/");
    h.update((rows as u64).to_le_bytes());
    h.update((row as u64).to_le_bytes());
    h.update(n.to_le_bytes());
    h.finalize().into()
}

/// A request for `row` built by the wallet's client crate (its bytes do not depend on the column count).
pub fn request(rows: usize, row: usize, n: u64) -> Vec<u8> {
    TableSetup::new(rows, RING)
        .unwrap()
        .request_from_randomness(row, randomness(rows, row, n))
        .unwrap()
}

/// The rows a test reads: the first, the second, one past the middle, the last.
pub fn rows_read(rows: usize) -> [usize; 4] {
    [0, 1, rows / 2 + 1, rows - 1]
}

/// Requests for `rows_read`, laid end to end as one call.
pub fn call(rows: usize, n: u64) -> Vec<u8> {
    rows_read(rows)
        .iter()
        .flat_map(|&row| request(rows, row, n))
        .collect()
}

/// Upstream's answers to the requests of `call`, one by one, laid end to end.
pub fn upstream_answers(server: &NativeServer, call: &[u8]) -> Vec<u8> {
    let rows = server.setup().profile().rows();
    let each = ipir_sp_client::profile::request_bytes(rows);
    call.chunks_exact(each)
        .flat_map(|request| server.respond(request).unwrap().0)
        .collect()
}

/// Decodes the answers to the requests of `call(rows, n)` with the wallet's client for a table of `cols` columns
/// whose masks are `masks`, and checks each against the row of `cells`.
pub fn assert_decodes(rows: usize, cells: &[u16], masks: &[u8], answers: &[u8], n: u64) {
    let cols = cells.len() / rows;
    let client = Client::new(TableSetup::new(rows, cols).unwrap(), masks).unwrap();
    let each = ipir_sp_client::profile::response_bytes(cols);
    assert_eq!(answers.len(), rows_read(rows).len() * each);
    for (answer, &row) in answers.chunks_exact(each).zip(&rows_read(rows)) {
        let state = client
            .request_from_randomness(row, randomness(rows, row, n))
            .unwrap();
        assert_eq!(
            client.decode(&state, answer).unwrap(),
            row_of(rows, cells, row),
            "row {row} of a {rows} × {cols} table"
        );
    }
}

/// Checks that `table` serves exactly `cells` as upstream's server does: the masks file, every block's masks, every
/// block's compiled matrix and cells, and the answers to one call, which decode to the true rows.
pub fn assert_equals_upstream(table: &Table, rows: usize, cells: &[u16], n: u64) {
    let server = upstream(rows, cells);
    let cols = cells.len() / rows;
    assert_eq!(table.served() * RING, cols, "served columns");
    let masks = server.published().to_bytes();
    assert_eq!(table.published_masks(), masks, "the published masks");
    let view = table.view();
    for (block, (ours, theirs)) in view.blocks().iter().zip(server.preprocessed()).enumerate() {
        assert_eq!(ours.index(), block);
        assert_eq!(
            ours.cells(),
            &cells[block * rows * RING..(block + 1) * rows * RING]
        );
        assert_eq!(
            ours.preprocessed().mask(),
            theirs.mask(),
            "block {block}'s mask"
        );
        assert_eq!(ours.preprocessed().other_mask(), theirs.other_mask());
        assert_eq!(
            ours.preprocessed().matrix().to_compiled().data,
            theirs.matrix().to_compiled().data,
            "block {block}'s compiled matrix"
        );
        assert_eq!(table.block_masks(block).unwrap(), ours.masks());
    }
    let call = call(rows, n);
    let answers = table.respond(&call).unwrap();
    assert_eq!(answers.count, rows_read(rows).len());
    assert_eq!(answers.backend, table.backend());
    assert!(answers.warnings.is_empty());
    assert_eq!(
        answers.bytes,
        upstream_answers(&server, &call),
        "the answers"
    );
    assert_decodes(rows, cells, &masks, &answers.bytes, n);
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

/// Cells as `u16` little-endian bytes.
pub fn cell_bytes(cells: &[u16]) -> Vec<u8> {
    cells.iter().flat_map(|c| c.to_le_bytes()).collect()
}

/// Bytes of one of a block's two masks in a masks file.
pub const MASK_PART: usize = ipir_sp_core::MASK_PART_BYTES;

/// The vectors' table: 2,048 rows allocated for 3 column blocks, 2 served at the build.
pub const VECTOR_ROWS: usize = 2048;
pub const VECTOR_CAPACITY: usize = 3;
pub const VECTOR_SERVED: usize = 2;
/// The rows the vectors' call reads.
pub const VECTOR_READS: [usize; 4] = [0, 1, 1234, 2047];
/// Where the record written after the build goes: row 1,234 from the first column of block 2.
pub const VECTOR_RECORD_AT: (usize, usize) = (1234, 2 * RING);

/// The record written after the build: 49 cells (98 bytes).
pub fn vector_record() -> Vec<u16> {
    (0..49u16).map(|i| 0x1000 + 0x0101 * i).collect()
}

/// The 32 bytes a vector request draws: SHA-256 of ASCII `ipir-sp/vector/`, then `rows` and `row` as u64
/// little-endian.
pub fn vector_randomness(rows: usize, row: usize) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"ipir-sp/vector/");
    h.update((rows as u64).to_le_bytes());
    h.update((row as u64).to_le_bytes());
    h.finalize().into()
}

/// The folder of the server's vectors.
pub fn vectors_dir() -> std::path::PathBuf {
    std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../test/private-sync/vectors/ipir-sp")
}

fn json_file(value: &serde_json::Value) -> Vec<u8> {
    let mut text = serde_json::to_string_pretty(value).unwrap();
    text.push('\n');
    text.into_bytes()
}

/// The reads of one step: each request's answer decoded with the wallet's client from the step's masks file, checked
/// against the true row, and described.
fn vector_reads(table: &Table, all: &[u16], answers: &[u8]) -> Vec<serde_json::Value> {
    let rows = VECTOR_ROWS;
    let cols = table.served() * RING;
    let client = Client::new(
        TableSetup::new(rows, cols).unwrap(),
        &table.published_masks(),
    )
    .unwrap();
    let each = ipir_sp_client::profile::response_bytes(cols);
    VECTOR_READS
        .iter()
        .zip(answers.chunks_exact(each))
        .map(|(&row, answer)| {
            let state = client
                .request_from_randomness(row, vector_randomness(rows, row))
                .unwrap();
            let want = row_of(rows, &all[..rows * cols], row);
            assert_eq!(client.decode(&state, answer).unwrap(), want, "row {row}");
            serde_json::json!({
                "row": row,
                "cellsSha256": sha256_hex(&cell_bytes(&want)),
                "firstCells": want[..4],
                "lastCells": want[cols - 4..],
            })
        })
        .collect()
}

/// Every file of the server's vectors, by name (`docs/private-sync/ipir-sp/request-and-answer.md`): `table.json`, and
/// the masks and answers it names. At each step the table is checked against upstream's server on the same cells (the
/// masks file, every block's masks and compiled matrix, and the answers to the vectors' own call, byte for byte), and
/// every answer to decode to its row's true cells, before anything is written.
pub fn vectors() -> Vec<(String, Vec<u8>)> {
    use serde_json::json;
    let (rows, capacity) = (VECTOR_ROWS, VECTOR_CAPACITY);
    let mut all = vec![0u16; rows * capacity * RING];
    all[..rows * VECTOR_SERVED * RING].copy_from_slice(&cells(rows, VECTOR_SERVED * RING, 0));
    let (table, masks) = table(rows, capacity, &all[..rows * VECTOR_SERVED * RING]);
    let setup = TableSetup::new(rows, RING).unwrap();
    let requests: Vec<Vec<u8>> = VECTOR_READS
        .iter()
        .map(|&row| {
            setup
                .request_from_randomness(row, vector_randomness(rows, row))
                .unwrap()
        })
        .collect();
    let call = requests.concat();
    let mut files = Vec::new();

    let built = table.respond(&call).unwrap().bytes;
    let served = &all[..rows * VECTOR_SERVED * RING];
    assert_equals_upstream(&table, rows, served, 1);
    assert_eq!(
        built,
        upstream_answers(&upstream(rows, served), &call),
        "the build's answers are upstream's"
    );
    let built_reads = vector_reads(&table, &all, &built);
    let built_masks = masks.concat();
    let built_file = table.published_masks();

    let (row, col) = VECTOR_RECORD_AT;
    let record = vector_record();
    assert_eq!(table.write(row, col, &record).unwrap(), vec![2]);
    for (i, &value) in record.iter().enumerate() {
        all[(col + i) * rows + row] = value;
    }
    let grown = table.compile_block(2).unwrap();
    assert_eq!(grown.served, 3);
    let grown_answers = table.respond(&call).unwrap().bytes;
    assert_equals_upstream(&table, rows, &all, 2);
    let theirs = upstream(rows, &all);
    assert_eq!(
        grown_answers,
        upstream_answers(&theirs, &call),
        "the grown table's answers are upstream's"
    );
    let file = theirs.published().to_bytes();
    let part = MASK_PART;
    let third = [
        &file[36 + 2 * part..36 + 3 * part],
        &file[36 + 5 * part..36 + 6 * part],
    ]
    .concat();
    assert_eq!(grown.masks, third, "the third block's masks are upstream's");
    let grown_reads = vector_reads(&table, &all, &grown_answers);
    let grown_file = table.published_masks();

    let step = |name: &str,
                served: usize,
                masks_name: &str,
                masks: &[u8],
                file: &[u8],
                answers_name: &str,
                answers: &[u8],
                reads| {
        json!({
            "step": name,
            "served": served,
            "blockMasks": masks_name,
            "blockMasksSha256": sha256_hex(masks),
            "masksFileBytes": file.len(),
            "masksFileSha256": sha256_hex(file),
            "answers": answers_name,
            "answerBytes": answers.len() / VECTOR_READS.len(),
            "answersSha256": sha256_hex(answers),
            "reads": reads,
        })
    };
    let mut grow = step(
        "grow",
        3,
        "block-masks-grow.bin",
        &grown.masks,
        &grown_file,
        "answers-grow.bin",
        &grown_answers,
        grown_reads,
    );
    grow["write"] = json!({ "row": row, "col": col, "cells": record });
    grow["compiled"] = json!(2);
    files.push((
        "table.json".to_string(),
        json_file(&json!({
            "description": "A table of the IPIR+SP profile ipir-sp-1 as the server's add-on holds it (docs/private-sync/ipir-sp/request-and-answer.md): 2,048 rows allocated for 3 column blocks, built with the cells of 2 (cell (row, col) is the low 16 bits of lowbias32(col * rows + row); the third block's cells are zeros), then a record written into the third block, which is compiled and served. One call of four requests, each built from fixed randomness (SHA-256 of ASCII ipir-sp/vector/, then rows and row as u64 little-endian), is answered at both steps: a request does not depend on the column count. blockMasks holds the masks of the blocks compiled at the step, each 14,848 bytes with no header (the build's two blocks, then the third block alone); a masks file is the magic RNP3, the setup identifier, every served block's first mask, then every one's second mask. answers holds the call's answers end to end. cellsSha256 is the SHA-256 of a read row's cells as u16 little-endian; firstCells and lastCells are its first and last four cells.",
            "profile": ipir_sp_client::profile::NAME,
            "rows": rows,
            "capacity": capacity,
            "setupId": hex(&setup.id()),
            "requests": VECTOR_READS.iter().zip(&requests).map(|(&row, bytes)| json!({
                "row": row,
                "randomness": hex(&vector_randomness(rows, row)),
                "requestBytes": bytes.len(),
                "requestSha256": sha256_hex(bytes),
            })).collect::<Vec<_>>(),
            "steps": [
                step("build", 2, "block-masks-build.bin", &built_masks, &built_file, "answers-build.bin", &built, built_reads),
                grow,
            ],
        })),
    ));
    files.push(("answers-build.bin".to_string(), built));
    files.push(("answers-grow.bin".to_string(), grown_answers));
    files.push(("block-masks-build.bin".to_string(), built_masks));
    files.push(("block-masks-grow.bin".to_string(), grown.masks));
    files.sort_by(|a, b| a.0.cmp(&b.0));
    files
}

/// Whether the environment variable `name` is set to something other than empty or `0`.
fn env_flag(name: &str) -> bool {
    std::env::var(name).is_ok_and(|value| !value.is_empty() && value != "0")
}

/// Whether the GPU's tests must find a GPU (`UMBRADB_IPIR_SP_GPU_REQUIRED=1`): each then fails, instead of being skipped,
/// where a device backend this build has did not pass its probe ([`required`]).
pub fn gpu_required() -> bool {
    env_flag("UMBRADB_IPIR_SP_GPU_REQUIRED")
}

/// Whether answer backend `name` must pass its probe here: a GPU is required ([`gpu_required`]) and this build has the
/// backend (the CPU always passes).
pub fn required(name: &str) -> bool {
    gpu_required() && name != ipir_sp_core::CPU && ipir_sp_core::backends().contains(&name)
}

/// `settings` with what the environment asks of the tests' probes: `UMBRADB_IPIR_SP_ALLOW_SOFTWARE_GPU=1` lets the probe
/// pick a software adapter (Mesa's lavapipe in the workflow), so the GPU's code runs where no GPU is.
pub fn test_settings(mut settings: ipir_sp_core::Settings) -> ipir_sp_core::Settings {
    if env_flag("UMBRADB_IPIR_SP_ALLOW_SOFTWARE_GPU") {
        settings.testing.allow_software = true;
    }
    settings
}

/// The answer backends of the tests' process, probed once with the default setting (`cuda,metal,wgpu,cpu`).
pub fn probed() -> &'static ipir_sp_core::Backends {
    static PROBED: std::sync::OnceLock<ipir_sp_core::Backends> = std::sync::OnceLock::new();
    PROBED.get_or_init(|| {
        ipir_sp_core::Backends::probe(test_settings(ipir_sp_core::Settings::default()))
            .expect("the default setting is valid")
    })
}

/// Device backend `name` of the tests' process, with the hooks every device backend has, or `None` where it did not
/// pass its probe: printed with the reason, or a failure where it is required ([`required`]).
pub fn device_or_skip(
    name: &str,
) -> Option<&'static Arc<dyn ipir_sp_core::device::DeviceAnswerBackend>> {
    let backend = probed().device(name);
    if backend.is_none() {
        let reason = probed()
            .report()
            .backend(name)
            .and_then(|b| b.reason.clone())
            .unwrap_or_default();
        assert!(
            !required(name),
            "UMBRADB_IPIR_SP_GPU_REQUIRED is set, and the {name} backend did not pass its probe: {reason}"
        );
        eprintln!("skipped: the {name} backend did not pass its probe here ({reason})");
    }
    backend
}

/// The `wgpu` backend of the tests' process as its own type, or `None` where it did not pass its probe
/// ([`device_or_skip`]).
#[cfg(feature = "wgpu")]
pub fn gpu_or_skip() -> Option<&'static Arc<ipir_sp_core::gpu::WgpuBackend>> {
    device_or_skip(ipir_sp_core::probe::WGPU)?;
    probed().wgpu()
}

/// The backends to test, in the order a server tries them: every one that passed its probe. Each one absent is
/// printed with its probe's reason; one that is [`required`] and absent fails.
pub fn present() -> Vec<String> {
    use ipir_sp_core::probe::BackendState;
    let mut names = Vec::new();
    for backend in &probed().report().backends {
        if required(&backend.name) {
            assert!(
                matches!(backend.state, BackendState::Picked | BackendState::Usable),
                "UMBRADB_IPIR_SP_GPU_REQUIRED is set, and the {} backend did not pass its probe: {:?}",
                backend.name,
                backend.reason
            );
        }
    }
    for backend in &probed().report().backends {
        match backend.state {
            BackendState::Picked | BackendState::Usable => names.push(backend.name.clone()),
            state => eprintln!(
                "the {} backend is not tested here: {} ({})",
                backend.name,
                state.name(),
                backend.reason.as_deref().unwrap_or("no reason given")
            ),
        }
    }
    names
}

/// A table of `rows` rows for `capacity` blocks on backend `name` (which must take it), serving `cells`.
pub fn table_on(name: &str, rows: usize, capacity: usize, cells: &[u16]) -> Table {
    let placement = probed().placement(Some(name)).unwrap();
    let (table, _) = Table::build_placed(rows, capacity, blocks(rows, cells), &placement).unwrap();
    assert_eq!(
        table.backend(),
        name,
        "the table went elsewhere: {:?}",
        table.info().backend_reason
    );
    table
}

/// The CPU's answers to `call` against the blocks `table` serves now: the bytes every backend must give.
pub fn cpu_answers(table: &Table, call: &[u8]) -> Vec<u8> {
    let view = table.view();
    let requests = table.check_call(call).unwrap();
    let bodies = CpuBackend.answer_encoded(&view, &requests).unwrap().bodies;
    let each = bodies.len() / requests.len();
    let mut out = Vec::new();
    for (request, body) in requests.iter().zip(bodies.chunks_exact(each)) {
        out.extend(ipir_sp_core::ANSWER_MAGIC);
        out.extend(table.setup_id());
        out.extend(request.digest());
        out.extend(body);
    }
    out
}

/// A call of `count` requests to a `rows`-row table: the first, the second, one past the middle and the last row,
/// then rows of a fixed stream; each request built by the wallet's client from `randomness(rows, row, n + i)`. Gives
/// the call and each request's (row, n).
pub fn call_of(rows: usize, count: usize, n: u64) -> (Vec<u8>, Vec<(usize, u64)>) {
    let picked: Vec<(usize, u64)> = rows_read(rows)
        .into_iter()
        .chain((0..).map(|i: usize| (i * 7919 + 17) % rows))
        .take(count)
        .enumerate()
        .map(|(i, row)| (row, n + i as u64))
        .collect();
    let call = picked
        .iter()
        .flat_map(|&(row, n)| request(rows, row, n))
        .collect();
    (call, picked)
}

/// Decodes each answer of a call made by `call_of` and checks it against its row of `cells`.
pub fn assert_decodes_picked(
    rows: usize,
    cells: &[u16],
    masks: &[u8],
    answers: &[u8],
    picked: &[(usize, u64)],
) {
    let cols = cells.len() / rows;
    let client = Client::new(TableSetup::new(rows, cols).unwrap(), masks).unwrap();
    let each = ipir_sp_client::profile::response_bytes(cols);
    assert_eq!(answers.len(), picked.len() * each);
    for (answer, &(row, n)) in answers.chunks_exact(each).zip(picked) {
        let state = client
            .request_from_randomness(row, randomness(rows, row, n))
            .unwrap();
        assert_eq!(
            client.decode(&state, answer).unwrap(),
            row_of(rows, cells, row),
            "row {row} of a {rows} × {cols} table"
        );
    }
}
