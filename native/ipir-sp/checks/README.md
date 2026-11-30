# Checks of the local patches

`ipir-sp-checks` is UmbraDB's own crate, a member of the workspace beside the vendored crates: its tests show what
each patch of `../patches/` claims, against the values recorded when the patch was written. It lives here rather than
inside `../vendor/ipir-sp/`, so the vendored tree stays upstream plus the patches. It is not published.

| Path | What it is |
|---|---|
| `src/lib.rs` | The production profile (`ipir-sp-1`: d 2,048, q 2^54, 16-bit cells, two masks published at 29 bits, 49-bit queries, 22-bit answers), its setups without the column count (zero seed and snapshot), the sizes of requests, answers and masks, and upstream's noise report and certificate for one table |
| `src/pack_digest.rs` | The digest of every word one column block's compile produces |
| `src/respond_digest.rs` | The digests of whole answers of `NativeServer::respond` to fixed requests from fixed tables |
| `src/answer_at_a_height.rs` | The test vectors of an answer at an earlier height: a table followed from A to B, one request, its answers at A and B |
| `tests/` | The checks below |
| `expected/setup-without-columns.json` | The values recorded on 2026-11-24 that the tests compare with |
| `expected/pack-digests.json` | The digests of one block's compile, written by the build without the faster block compile |
| `expected/respond-digests.json` | The digests of whole answers, written by `respond` before patch 0004 cut it into steps |
| `examples/noise_report.rs` | Prints one table's noise report, for upstream's certificate script |
| `examples/setup_identifier_vectors.rs` | Writes the client's test vectors, `test/private-sync/vectors/setup-identifier/identifiers.json` |
| `examples/pack_digests.rs` | Writes `expected/pack-digests.json` |
| `examples/block_compile_time.rs`, `time-block-compile.sh` | Time one column block's compile, in both builds (below) |
| `examples/respond_digests.rs` | Writes `expected/respond-digests.json` |
| `examples/take_back_time.rs` | Times taking cells back from a first pass against the first pass (below) |
| `examples/answer_at_a_height_vectors.rs` | Writes the client's test vectors, `test/private-sync/vectors/answer-at-a-height/answers.json` |
| `examples/chosen_state_time.rs` | Times an answer at an earlier state against one at the current state, and a block's packing state stored and read back (below) |
| `run-all.sh` | Runs every check, the full-size ones included |
| `respond-stages.sh` | Prints upstream's `respond` beside the patched steps that replace it (the checks of 0004) |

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

## The checks of 0004, take records back

`tests/take_back.rs`, at the production profile with the setup without the column count, on the scan layout the host
picks. A record is 49 cells side by side in one row; a table's earlier state holds records in its first slots and zeros
after.

| Test | What it shows |
|---|---|
| `appended_records_are_taken_back_at_2048_rows`, `…_at_8192_rows` | A table of two column blocks; records appended in one block (every other row) and across the edge of the two blocks. From the table with them, the appended cells taken back (each with its earlier value, zero) give the earlier table's first pass word for word, for requests of three rows; before taking back, the first passes differ |
| `cells_changed_in_place_are_taken_back` | Cells overwritten (a record's last two cells in every seventh row, and 16 cells of one record) and taken back with their earlier values give the earlier first pass |
| `several_heights_are_taken_back_from_the_last` | States A to D: appends in each step, and in C cells changed in place, among them cells B appended. From D, the changes since C, since B and since A, each cell once with its value at that state as a table layer keeps them (equal to the cells that differ), give C's, B's and A's first passes |
| `an_answer_from_a_taken_back_first_pass_equals_the_earlier_answer_in_untouched_blocks` | Four column blocks, appends in blocks 1 and 2. The answer packed from the first pass taken back to A, with the current compiled state, has the bytes of the answer of the table built whole at A in blocks 0 and 3, and decodes there to A's cells; in blocks 1 and 2 it differs, since their compiled state at A is needed there (the next patch's) |
| `changes_outside_the_table_are_refused` | A row or column outside the table, among changes that are fine, on the serial and the parallel path, a first pass of another width and a request read for another row count are refused, and the first pass is as it was; an empty list and a cell at its value now change nothing; one wrong earlier value changes that column's word only |
| `respond_gives_the_answers_it_gave_before` | `respond`, now made of `read_request`, `first_pass` and `pack_response`, gives the answers `expected/respond-digests.json` holds (9 requests to tables of 2,048 × 2,048, 2,048 × 6,144 and 8,192 × 4,096), and the three steps give `respond`'s bytes |

The patch carries its own test (`take_back_tests` in `ipir-sp/src/native.rs`, d = 16, at 32, 2,048 and 8,192 rows): it
lays a built table's cells out again, in both scan layouts (the 16-column tiles of the AVX-512 VNNI scan and plain
columns) and both storages (one byte and two bytes a cell), whichever the host would pick, reads every cell back, and
takes appended and changed cells back in each; and the refusals, with a value outside an 8-bit table's range.

`expected/respond-digests.json` was written by `respond` as it was before patch 0004 (that file's version of
`ipir-sp/src/native.rs`, put back for one build), from `native/ipir-sp/`:

```sh
cargo run --locked --release -p ipir-sp-checks --no-default-features --example respond_digests -- \
  checks/expected/respond-digests.json
```

A file written again by the patched code would pass the same test, so the claim that the steps are upstream's
`respond` is also shown by reading them. `checks/respond-stages.sh` (from `native/ipir-sp/`) takes upstream's
`ipir-sp/src/native.rs` back from the committed one by reversing patches 0005, 0004 and 0003, the only ones that change
it, and prints `diff -u -w` of upstream's `respond` against the patched `NativeServerRequest::read`,
`NativeServer::first_pass` and `pack_blocks` put end to end. The only differences are these: the timing fields (each
step's caller times it), `setup` for `self.setup`, the request's fields (`request.keys`, and `request.digest`, the
SHA-256 taken when the request is read, for `Sha256::digest(bytes)`), `blocks` and `blocks[0]` for `self.pre` and
`self.pre[0]`, the checks `first_pass` and `pack_blocks` add (a request read for another setup, no block, a first pass
of another width), and each step's own signature and return.

## The checks of 0005, answer with a chosen matrix

`tests/chosen_states.rs`, at the production profile with the setup without the column count. A table is followed
through states A, B and C as a table layer follows the chain: at A two column blocks with records (49 cells side by
side in a row); at B, in block 0, records appended and the last two cells of records changed in place; at C, in block 1,
record ends changed in place, records across the edge of blocks 1 and 2, and records in block 3: the table grew by two
blocks. Only the changed blocks are compiled again (0003), and `replace_block` hands back the state each compile
replaces.

| Test | What it shows |
|---|---|
| `earlier_states_are_answered_at_2048_rows`, `…_at_8192_rows` | From the table at C, `respond_earlier` at A (block 0's state kept at B and block 1's kept at C: two generations in one answer) and at B (block 0's current state, block 1's kept at C), with the cells changed since taken back, gives the bytes of the table built whole at that state, for requests of four rows (built for that state's shape: the same bytes as for C's), with the states as kept and as read back from bytes; the answer at A is two blocks' worth while the table has four, and decodes to A's cells. The free-standing steps give it too: `NativeServerRequest::read` for the narrower setup, the first pass taken back, `pack_blocks`. At A, `respond_earlier` and `pack_response_with` refuse the table's own state for block 0, which changed since, naming the block. Negative control: block 0 packed at A with its current state all the same (`pack_blocks`) changes block 0's part of the answer, and only it, and decodes to other cells there |
| `stored_packing_states_round_trip_and_are_refused_where_they_do_not_belong` | A block's stored state is 33,587,488 bytes (a 232-byte header and upstream's payload), its header holds the magic, the setup identifier, the label's SHA-256, the rows, the packing parameters' encoding with zeros after it, and the SHA-256 of the header and the payload; read back for a table of five blocks under its label it has the same masks and matrix words, and written again the same bytes. A state of another block of the table, of a block of another table with the same rows and seeds, and of the same block compiled from other cells at another height, each written under its own label, is read under that label and refused under block 0's (the header alone does not tell them apart); an empty label is refused. Refused too: another row count (the message names both), other seeds, upstream's `new` setup, a one-mask profile, cut short at six lengths, eight bytes after it, a padding byte set, one damaged matrix byte; a state is not written for another setup |
| `the_composed_steps_give_the_committed_answers` | `respond_earlier` with no change and no state chosen, `pack_response_with` with no change and the table's own states given, and `pack_blocks` give the answers of `expected/respond-digests.json` (2,048 × 6,144, three requests) |

`respond_gives_the_answers_it_gave_before` (0004's) still passes: `respond`, now packing through `pack_blocks`, gives
the committed answers. The patch carries its own test as well (`chosen_state_tests` in `ipir-sp/src/native.rs`, d = 16,
a two-mask and a one-mask profile: the same follow, the refusal of the table's own state for a block that changed, the
stored form's labels and refusals, the steps against `respond`).

`tests/answer_at_a_height_vectors.rs` reads the client's test vectors back
(`test/private-sync/vectors/answer-at-a-height/answers.json`, `docs/private-sync/ipir-sp/answer-at-a-height.md`): the
committed file is what the example writes (which checks, as it makes them, that the answer at A from the table at B is
the table built whole at A's), and from the file alone the request rebuilt from its randomness is the request's bytes,
each answer is bound to it and to the setup, and each decodes with that height's masks to the cells the file gives,
the row's cells at that height. To write the file again (from `native/ipir-sp/`):

```sh
cargo run --locked --release -p ipir-sp-checks --example answer_at_a_height_vectors -- \
  ../../test/private-sync/vectors/answer-at-a-height/answers.json
```

## The check of 0006, accessors for a compile on a device

`tests/device_build_accessors.rs`, at the production profile with the setup without the column count, 2,048 rows:

| Test | What it shows |
|---|---|
| `a_compile_through_the_accessors_gives_the_words_of_build_two_mask` | One column block's two-mask compile done step by step through the two accessors, as a compile on a GPU does it: the hints aggregated by `aggregate_masks_reference`, reordered into slots, the two collapse chains dotted with `NativeSetup::gadget_masks()`, each gadget limb's digits compiled. For cell streams 1 and 2, the first mask, the second mask and the compiled matrix equal those of `NativePreprocessed::build_two_mask` on the same hints, word for word |
| `the_aggregation_reference_is_the_compiles_own` | The aggregation gives the same words twice and d rows of d words, and another when one hint word changes; a table four blocks wide has the same gadget masks as a one-block table (patch 0001) |

It runs in both builds of 0002, so through each of the two `aggregate_masks` the tree keeps. The host side of the
compile on a device (`../core/src/device/`) is checked against the NVIDIA benchmark's recorded values in
`../core/tests/device_prep.rs`.

## The check of 0007, a compiled state from its parts

`tests/state_from_parts.rs`, at the production profile with the setup without the column count, 2,048 rows:

| Test | What it shows |
|---|---|
| `a_state_made_from_a_compiles_parts_equals_the_compiles_state` | For cell streams 1 and 2, a block compiled by `NativePreprocessed::build_two_mask`, its two masks and its compiled matrix as centred 32-bit words given to `NativePreprocessed::from_two_mask_parts`: the state made has the compile's masks, matrix words, storage, retained bytes and signed width, writes the same bytes (`prepared_native::write`), and packs a request's keys to the same rows, whole and in its two steps |
| `parts_of_another_length_or_out_of_range_are_refused` | A mask one word short or long, a matrix one word short, a mask word equal to q or above: refused; the parts themselves: accepted |

It runs in both builds of 0002. How a table serves a block compiled on a device, from such a state, is checked in
`../core/tests/device_compile.rs`.

## Timing an answer at an earlier state

`examples/chosen_state_time.rs [rows] [cols] [runs] [folder]` builds one table of the production profile (8,192 ×
20,480 by default, random cells) and times `respond` against `respond_earlier` with 1 and 3 column blocks differing and
100,000 cells taken back (each with its stages: reading the request, the first pass with the taking back, the packing,
the encoding), after checking that answer against the table built whole at the earlier state; then one block's packing
state: `packing_state_to_bytes`, its file written, read cold (written and read with macOS's `F_NOCACHE`, so the disk is
read) and warm, `packing_state_from_bytes`, and the SHA-256 its stored digest is, of the header and the payload. Medians of the runs (9 by default)
after a warm-up; one JSON line a measurement. The files go to `folder` and are removed. `libc`, a dev-dependency, gives
the example `F_NOCACHE`.

## Timing taking cells back

`examples/take_back_time.rs [rows] [cols] [runs]` builds one table of the production profile (8,192 × 20,480 by
default, random cells), and times the first pass of one request and `take_back` of 0, 1,000, 100,000 and 1,000,000
changed cells, placed as appended records and scattered, each the median of the runs (9 by default) after a warm-up.
One JSON line a measurement.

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
cargo test --locked --release -p ipir-sp --features native-reinspiring
cargo test --locked --release -p ipir-sp --features native-reinspiring,fast-block-compile
checks/run-all.sh [<folder for the reports and certificates>]
```

The third and fourth commands run the tests patches 0003 to 0005 carry in `ipir-sp` (with upstream's tests of its
native server, which its feature `native-reinspiring` compiles), without and with the faster block compile.

The default run leaves out the one table of 32,768 × 32,768 cells (2^30 cells, about 2 GiB and half a minute):
its two tests are `#[ignore]`d. `run-all.sh` runs them too, one test at a time. `IPIR_SP_CHECKS_OUT=<folder>` keeps
the reports and certificates the noise tests write.
