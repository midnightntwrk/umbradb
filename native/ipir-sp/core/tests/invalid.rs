//! What a table refuses to do, each with an error that says why; and a table on upstream's own setup, which hashes
//! the column count, answers as upstream's server on that setup does and cannot grow.

mod common;

use common::*;
use ipir_sp::native::{NativePublicSetup, NativeRequest, NativeServer};
use ipir_sp_client::{native_profile, profile::RING};
use ipir_sp_core::{Error, ErrorKind, Table};
use rand_chacha::{rand_core::SeedableRng, ChaCha20Rng};

fn invalid<T>(result: Result<T, Error>, says: &str) {
    let error = result.err().expect("refused");
    assert_eq!(error.kind(), ErrorKind::Invalid, "{error}");
    assert!(
        error.message().contains(says),
        "{error:?} does not say {says:?}"
    );
}

#[test]
fn a_build_refuses_what_the_profile_or_the_capacity_does_not_allow() {
    let block = vec![0u16; 2048 * RING];
    invalid(
        Table::build(1000, 1, vec![vec![0; 1000 * RING]], cpu()),
        "multiple of 2048",
    );
    invalid(
        Table::build(2048, 0, vec![block.clone()], cpu()),
        "at least one column block",
    );
    invalid(
        Table::build(32_768, 17, vec![vec![0; 32_768 * RING]], cpu()),
        "2^30 cells",
    );
    invalid(
        Table::build(2048, 2, vec![], cpu()),
        "1 to 2 blocks of cells, got 0",
    );
    invalid(
        Table::build(2048, 1, vec![block.clone(), block.clone()], cpu()),
        "1 to 1 blocks of cells, got 2",
    );
    invalid(
        Table::build(2048, 2, vec![block.clone(), vec![0; 10]], cpu()),
        "block 1 has 10",
    );
}

#[test]
fn a_table_refuses_writes_and_compiles_outside_it() {
    let rows = 2048;
    let (table, _) = table(rows, 2, &cells(rows, RING, 91));
    invalid(table.write(0, 0, &[]), "at least one cell");
    invalid(table.write(rows, 0, &[1]), "row 2048 is outside");
    invalid(table.write(0, 2 * RING, &[1]), "do not fit");
    invalid(table.write(0, 2 * RING - 1, &[1, 2]), "do not fit");
    invalid(table.compile_block(2), "outside a table allocated for 2");
    invalid(table.block_masks(1), "block 1 is not served");
    assert!(table.write(0, 2 * RING - 1, &[1]).is_ok());
    invalid(table.block_masks(1), "serves blocks 0 to 0");
    assert_eq!(table.info().pending, vec![1]);
}

#[test]
fn a_table_on_upstreams_setup_answers_as_upstream_on_it_and_cannot_grow() {
    let (rows, cols) = (2048, 2 * RING);
    let cells = cells(rows, cols, 101);
    let (seed, snapshot) = ([1u8; 32], [2u8; 32]);
    let (table, masks) =
        Table::build_on_upstream_setup(rows, cols, seed, snapshot, blocks(rows, &cells), cpu())
            .unwrap();
    let setup = || NativePublicSetup::new(native_profile(rows, cols).unwrap(), seed, snapshot);
    let server = NativeServer::build(setup(), cells.clone()).unwrap();
    assert_eq!(table.setup_id(), server.setup().id());
    assert_ne!(table.setup_id(), ipir_sp_core::setup_id(rows).unwrap());
    let published = server.published().to_bytes();
    assert_eq!(table.published_masks(), published);
    assert_eq!(masks.concat().len(), published.len() - 36);
    let call: Vec<u8> = [0, 7, rows - 1]
        .iter()
        .flat_map(|&row| {
            NativeRequest::generate_with_rng(
                &setup(),
                row,
                &mut ChaCha20Rng::from_seed([row as u8; 32]),
            )
            .unwrap()
            .bytes()
            .to_vec()
        })
        .collect();
    assert_eq!(
        table.respond(&call).unwrap().bytes,
        upstream_answers(&server, &call)
    );
    assert!(!table.info().growable);
    invalid(table.compile_block(2), "outside a table allocated for 2");
    invalid(
        Table::build_on_upstream_setup(
            rows,
            cols,
            seed,
            snapshot,
            blocks(rows, &cells[..rows * RING]),
            cpu(),
        ),
        "serves all of its 2 blocks, got 1",
    );
    // Compiling a served block again is allowed: the same cells give the same block.
    let again = table.compile_block(1).unwrap();
    assert_eq!(again.masks, masks[1]);
}
