//! Check 1 at the production profile: the setup without the column count gives one identifier, one set of query
//! polynomials and one packing setup per row count, whatever the width; different ones across row counts; and none
//! equal to an identifier of upstream's `new`, which binds the column count.
use ipir_sp::native::NativePublicSetup;
use ipir_sp_checks::*;
use std::collections::HashSet;

/// Widths from one column block to the widest the profile allows at every row count (2^30 cells at 32,768 rows).
const WIDTHS: [usize; 5] = [2048, 4096, 6144, 8192, 32768];

#[test]
fn one_setup_per_row_count_whatever_the_width() {
    let mut ids = HashSet::new();
    for rows in row_counts() {
        let first = setup(rows, WIDTHS[0]);
        for cols in &WIDTHS[1..] {
            assert!(rows * cols <= MAX_CELLS);
            let other = setup(rows, *cols);
            assert_eq!(other.id(), first.id(), "identifier at {rows} × {cols}");
            assert_eq!(
                other.query_masks(),
                first.query_masks(),
                "query polynomials at {rows} × {cols}"
            );
            assert_eq!(
                other.packing_setup().id(),
                first.packing_setup().id(),
                "packing setup at {rows} × {cols}"
            );
        }
        assert_eq!(first.query_masks().len(), rows / RING);
        assert!(
            ids.insert(first.id()),
            "two row counts share an identifier ({rows} rows)"
        );
    }
    assert_eq!(ids.len(), 16);
}

#[test]
fn upstream_new_binds_the_columns_and_its_identifiers_are_apart() {
    let without: HashSet<[u8; 32]> = row_counts()
        .into_iter()
        .map(|rows| setup(rows, RING).id())
        .collect();
    for rows in row_counts() {
        let mut bound = HashSet::new();
        for cols in WIDTHS {
            let id = NativePublicSetup::new(profile(rows, cols), ZERO, ZERO).id();
            assert!(
                bound.insert(id),
                "upstream's identifier ignores the width at {rows} × {cols}"
            );
            assert!(
                !without.contains(&id),
                "an identifier of `new` equals one without the columns"
            );
        }
    }
}
