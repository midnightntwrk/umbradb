//! Writes the digests of `NativeServer::respond`'s answers (`expected/respond-digests.json`,
//! `src/respond_digest.rs`). The committed file was written by `respond` as it was before patch 0004 cut it into
//! steps; from `native/ipir-sp/`:
//!
//! ```sh
//! cargo run --locked --release -p ipir-sp-checks --no-default-features --example respond_digests -- \
//!   checks/expected/respond-digests.json
//! ```
//!
//! With no argument it prints them. The test `take_back` checks that `respond` still gives them.
use ipir_sp_checks::respond_digest::{respond_digests, respond_digests_json};

fn main() {
    let text = respond_digests_json(&respond_digests());
    match std::env::args().nth(1) {
        Some(path) => std::fs::write(&path, text).unwrap_or_else(|e| panic!("{path}: {e}")),
        None => print!("{text}"),
    }
}
