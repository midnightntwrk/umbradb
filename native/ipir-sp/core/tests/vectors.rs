//! The committed test vectors (`test/private-sync/vectors/ipir-sp/`) are what a table gives today, byte for byte, and
//! the folder holds nothing else. Rewrite them with the example `write_vectors`.
mod common;

#[test]
fn the_committed_vectors_are_the_ones_the_code_gives() {
    let dir = common::vectors_dir();
    let files = common::vectors();
    let mut committed: Vec<String> = std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("{}: {e}", dir.display()))
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    committed.sort();
    let names: Vec<String> = files.iter().map(|(name, _)| name.clone()).collect();
    assert_eq!(committed, names, "the files of {}", dir.display());
    for (name, bytes) in files {
        let on_disk = std::fs::read(dir.join(&name)).unwrap();
        assert!(on_disk == bytes, "{name} differs from what the code gives");
    }
}

#[test]
fn the_built_tables_masks_equal_the_clients_vector_of_the_same_cells() {
    // The build's two blocks hold the cells of the client's 2,048 × 4,096 vector table, whose masks upstream's server
    // published: the masks file of the build is that file.
    let client = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../test/private-sync/vectors/ipir-sp-client/masks-2048x4096.bin");
    let rows = common::VECTOR_ROWS;
    let (table, _) = common::table(
        rows,
        common::VECTOR_CAPACITY,
        &common::cells(
            rows,
            common::VECTOR_SERVED * ipir_sp_client::profile::RING,
            0,
        ),
    );
    assert_eq!(table.published_masks(), std::fs::read(client).unwrap());
}
