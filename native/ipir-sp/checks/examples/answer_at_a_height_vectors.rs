//! Writes the test vectors of an answer at an earlier height (`test/private-sync/vectors/answer-at-a-height/answers.json`).
//! From `native/ipir-sp/`:
//!
//! ```sh
//! cargo run --locked --release -p ipir-sp-checks --example answer_at_a_height_vectors -- \
//!   ../../test/private-sync/vectors/answer-at-a-height/answers.json
//! ```
//!
//! With no argument it prints them. The test `answer_at_a_height_vectors` fails until the committed file equals them.
fn main() {
    let text = ipir_sp_checks::answer_at_a_height::answer_at_a_height_vectors();
    match std::env::args().nth(1) {
        Some(path) => std::fs::write(&path, text).unwrap_or_else(|e| panic!("{path}: {e}")),
        None => print!("{text}"),
    }
}
