//! Writes the setup identifier's test vectors (`test/private-sync/vectors/setup-identifier/identifiers.json`). From
//! `native/ipir-sp/`:
//!
//! ```sh
//! cargo run --locked --release -p ipir-sp-checks --example setup_identifier_vectors -- \
//!   ../../test/private-sync/vectors/setup-identifier/identifiers.json
//! ```
//!
//! With no argument it prints them. The test `setup_identifier_vectors` fails until the committed file equals them.
fn main() {
    let text = ipir_sp_checks::setup_identifier_vectors();
    match std::env::args().nth(1) {
        Some(path) => std::fs::write(&path, text).unwrap_or_else(|e| panic!("{path}: {e}")),
        None => print!("{text}"),
    }
}
