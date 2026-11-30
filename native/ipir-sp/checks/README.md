# Checks of the local patches

`ipir-sp-checks` is UmbraDB's own crate, a member of the workspace beside the vendored crates: its tests show what
each patch of `../patches/` claims, against the values recorded when the patch was written. It lives here rather than
inside `../vendor/ipir-sp/`, so the vendored tree stays upstream plus the patches. It is not published.

| Path | What it is |
|---|---|
| `src/lib.rs` | The production profile (`ipir-sp-1`: d 2,048, q 2^54, 16-bit cells, two masks published at 29 bits, 49-bit queries, 22-bit answers), its setups without the column count (zero seed and snapshot), the sizes of requests, answers and masks, and upstream's noise report and certificate for one table |
| `tests/` | The checks below |
| `expected/setup-without-columns.json` | The values recorded on 2026-11-24 that the tests compare with |
| `examples/noise_report.rs` | Prints one table's noise report, for upstream's certificate script |
| `examples/setup_identifier_vectors.rs` | Writes the client's test vectors, `test/private-sync/vectors/setup-identifier/identifiers.json` |
| `run-all.sh` | Runs every check, the full-size ones included |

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

## Running them

From `native/ipir-sp/`, in release (a debug build of the cryptographic code is slow), with `python3` for the
certificate script:

```sh
cargo test --locked --release -p ipir-native-client -p ipir-sp-checks
checks/run-all.sh [<folder for the reports and certificates>]
```

The default run leaves out the one table of 32,768 × 32,768 cells (2^30 cells, about 2 GiB and half a minute):
its two tests are `#[ignore]`d. `run-all.sh` runs them too, one test at a time. `IPIR_SP_CHECKS_OUT=<folder>` keeps
the reports and certificates the noise tests write.
