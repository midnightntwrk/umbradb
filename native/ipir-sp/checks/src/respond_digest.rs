//! The answer-digest check of `NativeServer::respond`: SHA-256 of whole answers to fixed requests from fixed tables
//! of the production profile, committed in `expected/respond-digests.json`. The file was written by the code before
//! patch 0004 cut `respond` into steps (`read_request`, `first_pass`, `pack_response`), so the patched `respond`
//! giving these digests gives the bytes it gave before. Only `respond` and the build are called, which both versions
//! have.

use crate::{hex, setup};
use ipir_sp::native::{NativeRequest, NativeServer};
use rand_chacha::{
    rand_core::{RngCore, SeedableRng},
    ChaCha20Rng,
};
use sha2::{Digest, Sha256};

/// Where the committed digests are, from this crate's folder.
pub const RESPOND_DIGESTS: &str = "expected/respond-digests.json";

/// The tables: rows, columns and the stream of their cells.
pub const RESPOND_TABLES: [(usize, usize, u64); 3] =
    [(2048, 2048, 1), (2048, 6144, 2), (8192, 4096, 3)];

/// A table's cells, column-major: one `u32` of `ChaCha20Rng::seed_from_u64(stream)` a cell, cut to 16 bits.
pub fn table_cells(rows: usize, cols: usize, stream: u64) -> Vec<u16> {
    let mut rng = ChaCha20Rng::seed_from_u64(stream);
    (0..rows * cols).map(|_| rng.next_u32() as u16).collect()
}

/// The requests to a table of `rows` rows: the row each selects, and the stream of its randomness (a request's secret
/// and noise are drawn from `ChaCha20Rng::seed_from_u64(stream)`).
pub fn respond_requests(rows: usize) -> [(usize, u64); 3] {
    [(0, 11), (1234, 12), (rows - 1, 13)]
}

/// A request for `row` of a table of `rows` × `cols`, its randomness from `stream`.
pub fn request(rows: usize, cols: usize, row: usize, stream: u64) -> NativeRequest {
    let mut rng = ChaCha20Rng::seed_from_u64(stream);
    NativeRequest::generate_with_rng(&setup(rows, cols), row, &mut rng).unwrap()
}

/// One answer's digest and what it was taken over.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RespondDigest {
    pub rows: usize,
    pub cols: usize,
    pub cell_stream: u64,
    pub row: usize,
    pub request_stream: u64,
    /// SHA-256 of the whole answer `NativeServer::respond` gives.
    pub answer: [u8; 32],
}

/// Every table of [`RESPOND_TABLES`] built whole (`build_with_concurrency`), and its answers to the requests of
/// [`respond_requests`].
pub fn respond_digests() -> Vec<RespondDigest> {
    let mut out = Vec::new();
    for (rows, cols, cell_stream) in RESPOND_TABLES {
        let server = NativeServer::build_with_concurrency(
            setup(rows, cols),
            table_cells(rows, cols, cell_stream),
            1,
        )
        .unwrap();
        for (row, request_stream) in respond_requests(rows) {
            let asked = request(rows, cols, row, request_stream);
            let (answer, _) = server.respond(asked.bytes()).unwrap();
            out.push(RespondDigest {
                rows,
                cols,
                cell_stream,
                row,
                request_stream,
                answer: Sha256::digest(&answer).into(),
            });
        }
    }
    out
}

/// The file `expected/respond-digests.json` holds, for these digests.
pub fn respond_digests_json(digests: &[RespondDigest]) -> String {
    let entries: Vec<String> = digests
        .iter()
        .map(|d| {
            format!(
                "    {{ \"rows\": {}, \"cols\": {}, \"cellStream\": {}, \"row\": {}, \"requestStream\": {}, \
                 \"answerSha256\": \"{}\" }}",
                d.rows,
                d.cols,
                d.cell_stream,
                d.row,
                d.request_stream,
                hex(&d.answer)
            )
        })
        .collect();
    format!(
        "{{\n  \"description\": \"SHA-256 of whole answers of NativeServer::respond (src/respond_digest.rs): the \
         profile ipir-sp-1, setup without the column count, zero seed and snapshot, rows x cols cells from \
         ChaCha20Rng::seed_from_u64(cellStream), each request for row drawn from \
         ChaCha20Rng::seed_from_u64(requestStream). Written by respond as it was before it was cut into steps; it \
         must still give these.\",\n  \"writtenBy\": \"cargo run --locked --release -p ipir-sp-checks \
         --no-default-features --example respond_digests -- checks/expected/respond-digests.json\",\n  \
         \"answers\": [\n{}\n  ]\n}}\n",
        entries.join(",\n")
    )
}
