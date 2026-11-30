# Checks of the local patches

`ipir-sp-checks` is UmbraDB's own crate, a member of the workspace beside the vendored crates: its tests show what
each patch of `../patches/` claims, against the values recorded when the patch was written. It lives here rather than
inside `../vendor/ipir-sp/`, so the vendored tree stays upstream plus the patches. It is not published.

| Path | What it is |
|---|---|
| `src/lib.rs` | The production profile (`ipir-sp-1`: d 2,048, q 2^54, 16-bit cells, two masks published at 29 bits, 49-bit queries, 22-bit answers), its setups without the column count (zero seed and snapshot), the sizes of requests, answers and masks, and upstream's noise report and certificate for one table |
| `src/pack_digest.rs` | The digest of every word one column block's compile produces |
| `tests/` | The checks below |
| `expected/setup-without-columns.json` | The values recorded on 2026-11-24 that the tests compare with |
| `expected/pack-digests.json` | The digests of one block's compile, written by the build without the faster block compile |
| `examples/noise_report.rs` | Prints one table's noise report, for upstream's certificate script |
| `examples/setup_identifier_vectors.rs` | Writes the client's test vectors, `test/private-sync/vectors/setup-identifier/identifiers.json` |
| `examples/pack_digests.rs` | Writes `expected/pack-digests.json` |
| `examples/block_compile_time.rs`, `time-block-compile.sh` | Time one column block's compile, in both builds (below) |
| `run-all.sh` | Runs every check, the full-size ones included |

The crate turns on patch 0002's feature `fast-block-compile` by default (`[features]` in `Cargo.toml`), as the server's
build does; `--no-default-features` builds upstream's compile. Every check passes in both builds.

## The checks of 0001, the setup without the column count

| Check | Test | What it shows |
|---|---|---|
| 1 | `ipir-native-client`'s `setup_without_columns_ignores_the_column_count` (the patch's own), `tests/setup_identifier.rs` | One identifier, one set of query polynomials and one packing setup per row count, at every width from 2,048 to 32,768 columns, for each of the 16 row counts; different across row counts and from every identifier of upstream's `new` |
| 2 | `tests/one_request_two_widths.rs` | One request (40,228 bytes) built against a 2,048 × 2,048 table is accepted unchanged by it and by a 2,048 × 4,096 table whose first 2,048 columns hold the same cells. Both answers (5,700 and 11,332 bytes) decode to the true cells at rows 0, 1, 1,234 and 2,047, with phase error below 2^37. The wide table's first block has the narrow table's masks and answer bytes |
| 3 | `tests/request_bytes.rs` | A request's bytes are identical at 2,048, 4,096, 8,192 and 16,384 columns, at 2,048 and 8,192 rows |
| 4 | `tests/noise_certificate.rs` | Upstream's noise report and `reinspiring/tools/security/certify_native.py --screens`, unchanged, certify decoding failure below 2^-128 at the 11 recorded shapes, with the recorded setup identifiers, bounds and deterministic errors; a wide table's first block has the same noise as the one-block table |

`tests/setup_identifier_vectors.rs` reads the client's test vectors back: the committed file must be what the example
writes, each hash input must be the parts that `docs/private-sync/ipir-sp/setup-identifier.md` lists and hash to
upstream's identifier at every width, and the packing setup's identifier and the query coefficients must follow from
it, drawn again with a ChaCha20 of the test's own (checked against RFC 8439's vector). After a change that moves an
identifier, the example writes the file again (from `native/ipir-sp/`):

```sh
cargo run --locked --release -p ipir-sp-checks --example setup_identifier_vectors -- \
  ../../test/private-sync/vectors/setup-identifier/identifiers.json
```

Check 2 shows a limit of upstream's API, not of the scheme: a request keeps the column count it was built with, and
upstream's decode refuses a wider answer by its length. The test decodes the wide answer with a request built for the
wide setup from the same randomness, which is byte-identical. A wallet builds its requests for one height from that
height's manifest, so it never meets a wider answer.

Check 5 of the list in `../patches/README.md` (an independent review) is not a test.

## The checks of 0002, the faster block compile

`tests/pack_digest.rs` compiles one column block of the production profile (setup without the column count, zero seed
and snapshot) through the public calls upstream's whole build makes, at 2,048, 8,192, 16,384 and 32,768 rows with the
cells of streams 1, 2 and 3 (`ChaCha20Rng::seed_from_u64`), and hashes every word: the hints, both public masks, and
the compiled matrix with its signed width (`src/pack_digest.rs`). Five cases beside them cover what that list leaves
out (`DIGEST_CASES`): cells of all zeros and all `0xFFFF` at two masks, and a one-mask profile with random cells, all
zeros and all `0xFFFF` (its final mask and leftover, and the server's answer and the wallet's decoding through the
two-prime reconstruction, which the faster compile changes); each also hashes the packing state as upstream writes it
for a packing service, the published masks, a request built from fixed randomness (its keys made through
`tau_coeffs`) and the whole build's answer, which must decode to the row's cells. The digests must equal
`expected/pack-digests.json`, which the build without the feature wrote, so a run of each build shows that it gives
upstream's words. It is the NVIDIA
benchmark's `pack_digest` (`ipir/bench/src/bin/pack_digest.rs` at `d400e43b`) but for one part: the benchmark hashes the
matrix's storage label, which depends on the host's CPU (bit-packed only with AVX-512 VBMI), and this digest hashes the
matrix's width, a function of its words, and checks the storage the host chose against it. A word changed by one, in the
matrix or in the hints, gives another digest (the test's negative controls). To write the file again (from
`native/ipir-sp/`):

```sh
cargo run --locked --release -p ipir-sp-checks --no-default-features --example pack_digests -- \
  checks/expected/pack-digests.json
```

The benchmark's own unit tests of each new routine are carried inside the patch (`../patches/README.md`).

## The checks of 0003, compile one block

`tests/compile_one_block.rs`, at the production profile with the setup without the column count:

| Test | What it shows |
|---|---|
| `two_blocks_at_2048_rows` … `five_blocks_at_8192_rows` | Tables of 2, 3 and 5 column blocks at 2,048 and 8,192 rows: each block compiled alone (with the one-block setup) has the whole table's hints for its columns and the whole build's packing state; put together, the blocks give a table byte-equal to `build_with_concurrency`'s (identifier, stored cells, published masks, every block's masks, compiled matrix and storage), which answers a request with the same bytes, decoding to the true cells |
| `replacing_one_block_equals_a_whole_rebuild` | Cells changed in one block (a 49-cell record and three other cells), that block compiled again and replaced: the table equals a whole build of the changed cells; the other blocks' cells and packing state are the bytes they were |
| `growing_by_one_block_equals_a_whole_build` | A table of two blocks and a third compiled alone equals a whole build of three; the first two blocks' cells, packing state and published masks did not move |
| `blocks_of_another_setup_are_refused` | Another row count, a block count that does not match the width, upstream's `new` setup (its identifier hashes the width), a setup two blocks wider, an index out of range and a block of the wrong length are refused |

The patch carries its own test as well (`compile_one_block_tests` in `ipir-sp/src/native.rs`, a small one-mask profile;
it runs with `ipir-sp`'s feature `native-reinspiring`), which also puts blocks into a table, replaces one and adds
one in both scan layouts, forced on any host; these checks use the layout the host picks.

## Timing one block's compile

`examples/block_compile_time.rs` times `NativeServer::compile_block` for one block at the production profile (hints,
packing, the whole call; a warm-up compile first). `time-block-compile.sh <folder> [runs] [rows,...]` builds it in both
builds, runs the two alternately (6 runs each by default) and writes `machine.txt`, `runs.jsonl` and `summary.json`
(medians and ranges, and the ratio of the medians) into the folder. Run it on an otherwise idle machine: the figures are
for that machine and its load, which `machine.txt` records.

## Running them

From `native/ipir-sp/`, in release (a debug build of the cryptographic code is slow), with `python3` for the
certificate script:

```sh
cargo test --locked --release -p ipir-native-client -p ipir-sp-checks
cargo test --locked --release -p ipir-sp-checks --no-default-features
checks/run-all.sh [<folder for the reports and certificates>]
```

The default run leaves out the one table of 32,768 × 32,768 cells (2^30 cells, about 2 GiB and half a minute):
its two tests are `#[ignore]`d. `run-all.sh` runs them too, one test at a time. `IPIR_SP_CHECKS_OUT=<folder>` keeps
the reports and certificates the noise tests write.
