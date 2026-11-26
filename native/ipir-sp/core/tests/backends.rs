//! The test every answer backend shares, written once and run for each backend present (each absent one is printed
//! with its probe's reason): at every shape of the test list, calls of 1 and of 32 requests built by the wallet's
//! client are answered byte for byte as the CPU answers them, and decode to the true cells. The large shapes run
//! behind `UMBRADB_IPIR_SP_LARGE=1` (under the heavy lock: the largest is 1.2 GB of cells).

mod common;

use common::*;
use ipir_sp_client::profile::RING;

const DEFAULT_SHAPES: [(usize, usize); 6] = [
    (2048, 2048),
    (2048, 4096),
    (2048, 8192),
    (4096, 8192),
    (4096, 12_288),
    (32_768, 2048),
];

/// The spec's `fetch` tables, the read table at 10 million outputs, and the largest row count with more than one
/// chunk of rows at a binding of 1 GiB.
const LARGE_SHAPES: [(usize, usize); 7] = [
    (8192, 20_480),
    (12_288, 26_624),
    (14_336, 34_816),
    (16_384, 18_432),
    (16_384, 30_720),
    (32_768, 4096),
    (32_768, 18_432),
];

fn shapes() -> Vec<(usize, usize)> {
    let large = std::env::var("UMBRADB_IPIR_SP_LARGE").is_ok_and(|v| v == "1");
    DEFAULT_SHAPES
        .iter()
        .chain(if large { &LARGE_SHAPES[..] } else { &[] })
        .copied()
        .collect()
}

/// At each shape, on `name`: calls of 1 and 32 equal the CPU's bytes and decode to the true rows.
fn check_shape(name: &str, rows: usize, cols: usize, cells: &[u16]) {
    let table = table_on(name, rows, cols / RING, cells);
    let masks = table.published_masks();
    for (count, n) in [(1, 100), (32, 200)] {
        let (call, picked) = call_of(rows, count, n);
        let answers = table.respond(&call).unwrap();
        assert_eq!(
            (answers.count, answers.backend.as_str()),
            (count, name),
            "{rows} × {cols}, a call of {count}: {:?}",
            answers.warnings
        );
        assert!(answers.warnings.is_empty(), "{:?}", answers.warnings);
        assert!(
            answers.bytes == cpu_answers(&table, &call),
            "{name} at {rows} × {cols}, a call of {count}: the answers differ from the CPU's"
        );
        assert_decodes_picked(rows, cells, &masks, &answers.bytes, &picked);
    }
    eprintln!("{name}: {rows} × {cols}: calls of 1 and 32 equal the CPU's and decode");
}

#[test]
fn every_backend_answers_as_the_cpu_at_every_shape() {
    for name in present() {
        for (rows, cols) in shapes() {
            check_shape(&name, rows, cols, &cells(rows, cols, (rows + cols) as u32));
        }
    }
}

#[test]
fn every_backend_answers_as_the_cpu_with_every_cell_at_its_largest() {
    for name in present() {
        for (rows, cols) in [(2048, 2048), (32_768, 2048)] {
            check_shape(&name, rows, cols, &vec![u16::MAX; rows * cols]);
        }
    }
}
