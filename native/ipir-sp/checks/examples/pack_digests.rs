//! Writes the digests of one column block's compile (`expected/pack-digests.json`, `src/pack_digest.rs`) at every row
//! count and cell stream of the list, and of the cases beside it. The committed file is written by the build without the faster block compile
//! (upstream's compile); from `native/ipir-sp/`:
//!
//! ```sh
//! cargo run --locked --release -p ipir-sp-checks --no-default-features --example pack_digests -- \
//!   checks/expected/pack-digests.json
//! ```
//!
//! With no argument it prints them. Run in either build, its output must be that file; the test `pack_digest` checks
//! it in the build it runs in.
use ipir_sp_checks::pack_digest::{
    case_digest, pack_digest, pack_digests_json, DIGEST_CASES, DIGEST_ROWS, DIGEST_SEEDS,
};

fn main() {
    let mut digests = Vec::new();
    for rows in DIGEST_ROWS {
        for stream in DIGEST_SEEDS {
            digests.push((rows, stream, pack_digest(rows, stream)));
        }
    }
    let cases: Vec<_> = DIGEST_CASES
        .iter()
        .map(|case| (*case, case_digest(case).0))
        .collect();
    let text = pack_digests_json(&digests, &cases);
    eprintln!(
        "build: fast-block-compile {}",
        if cfg!(feature = "fast-block-compile") {
            "on"
        } else {
            "off"
        }
    );
    match std::env::args().nth(1) {
        Some(path) => std::fs::write(&path, text).unwrap_or_else(|e| panic!("{path}: {e}")),
        None => print!("{text}"),
    }
}
