//! Check 4: upstream's noise report and correctness certificate, for tables whose setup is made without the column
//! count (zero seeds), at every shape recorded on 2026-11-24. Each shape's certificate must show decoding failure
//! below 2^-128, and its numbers must equal the recorded ones: the setup identifier, the certified bound and the
//! worst-case query screen (as −log2), and the largest deterministic error.
//!
//! The table of 32,768 × 32,768 cells (2^30, about 2 GiB of cells and half a minute in release) is behind
//! `--ignored`; `run-all.sh` runs it with the others. Set `IPIR_SP_CHECKS_OUT` to keep the reports and certificates
//! in a folder of your choice (by default they go to Cargo's scratch folder for tests).
use ipir_sp_checks::*;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

fn out_dir() -> PathBuf {
    match std::env::var_os("IPIR_SP_CHECKS_OUT") {
        Some(dir) => PathBuf::from(dir),
        None => PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("noise"),
    }
}

/// A recorded shape's report and certificate, compared with the recorded values. Computed once per test binary, so
/// the shape tests and the block comparisons share them.
fn shape(name: &str) -> Arc<(Value, Value)> {
    type Cache = Mutex<HashMap<String, Arc<OnceLock<Arc<(Value, Value)>>>>>;
    static CACHE: OnceLock<Cache> = OnceLock::new();
    let cell = CACHE
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .entry(name.to_string())
        .or_default()
        .clone();
    cell.get_or_init(|| Arc::new(run(name))).clone()
}

fn run(name: &str) -> (Value, Value) {
    let expected = expected();
    let want = &expected["noise_certificate"]["reports"][name];
    assert!(want.is_object(), "{name} is not a recorded shape");
    let rows = want["rows"].as_u64().unwrap() as usize;
    let cols = want["cols"].as_u64().unwrap() as usize;
    let cells = match want["cells"].as_str().unwrap() {
        "random" => Cells::Random,
        "all 0xFFFF" => Cells::AllMax,
        other => panic!("{name}: unknown cells {other}"),
    };
    let report = noise_report(rows, cols, cells);
    assert_eq!(
        report["setup_id"], want["setup_id"],
        "{name}: setup identifier"
    );
    assert_eq!(
        report["blocks"].as_array().unwrap().len() as u64,
        want["blocks"].as_u64().unwrap()
    );
    assert_eq!(report["blocks"].as_array().unwrap().len(), cols / RING);

    let certificate = certify(&report, &out_dir(), name);
    let actual = &certificate["actual_profile"];
    let bits = actual["certified_failure_bits"].as_u64().unwrap();
    let worst_query = certificate["screens"]["worst_case_query"]["certified_failure_bits"]
        .as_u64()
        .unwrap();
    println!("{name}: certified failure below 2^-{bits}, worst-case query screen 2^-{worst_query}");
    assert!(
        bits >= 128 && actual["meets_128"] == true,
        "{name}: not certified below 2^-128"
    );
    assert_eq!(
        certificate["setup_id"], want["setup_id"],
        "{name}: certificate's setup identifier"
    );
    assert_eq!(
        bits,
        want["certified_failure_bits"].as_u64().unwrap(),
        "{name}: certified bound"
    );
    assert_eq!(
        actual["meets_128"], want["meets_128"],
        "{name}: meets 2^-128"
    );
    assert_eq!(
        worst_query,
        want["worst_case_query_screen_bits"].as_u64().unwrap(),
        "{name}: worst-case query"
    );
    assert_eq!(
        actual["max_deterministic_error"], want["max_deterministic_error"],
        "{name}: deterministic error"
    );
    (report, certificate)
}

/// The first column block's noise entry of a wide table equals that of the one-block table with the same rows: its
/// weights depend on the rows, the packing setup (rows only, with the patch) and the block's own cells.
fn same_first_block(narrow: &str, wide: &str) {
    let expected = expected();
    let recorded = &expected["noise_certificate"]["block0_identical_across_widths"];
    let (narrow, wide) = (shape(narrow), shape(wide));
    let (narrow, wide) = (&narrow.0, &wide.0);
    assert_eq!(narrow["rows"], wide["rows"]);
    let key = format!(
        "r{} c{} vs c{}",
        narrow["rows"], narrow["cols"], wide["cols"]
    );
    assert_eq!(recorded[&key], true, "{key} is not recorded as identical");
    assert_eq!(
        narrow["blocks"][0], wide["blocks"][0],
        "{key}: first block differs"
    );
}

macro_rules! recorded_shape {
    ($test:ident, $name:literal) => {
        #[test]
        fn $test() {
            shape($name);
        }
    };
    ($test:ident, $name:literal, ignore = $why:literal) => {
        #[test]
        #[ignore = $why]
        fn $test() {
            shape($name);
        }
    };
}

recorded_shape!(random_2048_by_2048, "random-r2048-c2048");
recorded_shape!(random_8192_by_2048, "random-r8192-c2048");
recorded_shape!(random_16384_by_2048, "random-r16384-c2048");
recorded_shape!(random_32768_by_2048, "random-r32768-c2048");
recorded_shape!(all_max_2048_by_2048, "worst-r2048-c2048");
recorded_shape!(all_max_8192_by_2048, "worst-r8192-c2048");
recorded_shape!(all_max_16384_by_2048, "worst-r16384-c2048");
recorded_shape!(all_max_32768_by_2048, "worst-r32768-c2048");
recorded_shape!(random_2048_by_4096, "random-r2048-c4096");
recorded_shape!(random_32768_by_4096, "random-r32768-c4096");
recorded_shape!(
    random_32768_by_32768,
    "random-r32768-c32768",
    ignore = "full size: 2^30 cells, about 2 GiB and half a minute in release (run-all.sh)"
);

#[test]
fn first_block_unchanged_by_a_second_block_at_2048_rows() {
    same_first_block("random-r2048-c2048", "random-r2048-c4096");
}

#[test]
fn first_block_unchanged_by_a_second_block_at_32768_rows() {
    same_first_block("random-r32768-c2048", "random-r32768-c4096");
}

#[test]
#[ignore = "full size: 2^30 cells, about 2 GiB and half a minute in release (run-all.sh)"]
fn first_block_unchanged_by_fifteen_more_blocks_at_32768_rows() {
    same_first_block("random-r32768-c2048", "random-r32768-c32768");
}

#[test]
fn every_recorded_shape_has_a_test() {
    let expected = expected();
    let mut names: Vec<&String> = expected["noise_certificate"]["reports"]
        .as_object()
        .unwrap()
        .keys()
        .collect();
    names.sort();
    let tested = [
        "random-r16384-c2048",
        "random-r2048-c2048",
        "random-r2048-c4096",
        "random-r32768-c2048",
        "random-r32768-c32768",
        "random-r32768-c4096",
        "random-r8192-c2048",
        "worst-r16384-c2048",
        "worst-r2048-c2048",
        "worst-r32768-c2048",
        "worst-r8192-c2048",
    ];
    assert_eq!(names, tested);
}
