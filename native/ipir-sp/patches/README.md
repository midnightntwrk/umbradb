# Local patches to the vendored IPIR+SP crates

`../vendor/ipir-sp/` is upstream's commit (`../vendor/ORIGIN.md`) with the patches in this folder applied, in the
order of their numbers. The tree is committed with the patches applied, so the build reads plain files and needs no
network. Each patch is one unified diff against upstream's files, so the copy can be taken again from a newer upstream
(a fix, or a stable crate on crates.io) and the patches applied on top.

| File | What it is |
|---|---|
| `0001-setup-without-columns.patch` | The patches, numbered in the order they apply |
| `apply.sh` | Builds the tree: a fresh `git archive` of the pinned commit, less the paths left out, with the patches applied |
| `../vendor/check-copy.sh` | Builds the tree with `apply.sh` in a scratch folder and compares it with `../vendor/ipir-sp/`, file by file |

## The patches

| Patch | Crate, function | What it changes | Why | State |
|---|---|---|---|---|
| 0001 | `ipir-native-client`, `NativePublicSetup` | Adds `new_without_columns`: the setup identifier hashes the rows but not the column count, under its own domain tag (`/umbradb-without-columns-v1/`). `new` is unchanged. | The query polynomials and the packing setup are expanded from the identifier. Without the column count in it, a table can gain column blocks and the masks and packing matrices of the blocks it has stay the same. | Applied. Its test and upstream's tests of the crate pass, upstream's recorded setup identifiers among them; checks 1 to 4 below pass (`../checks/`); check 5 is open. |

Every place a patch changes carries a comment naming it (`UmbraDB patch 0001`), so a reader of a vendored file sees
what is not upstream's.

## Privacy of the setup without the column count (0001)

The patch must not weaken what the server learns.

- Upstream's privacy (`ipir-sp/SECURITY_ANALYSIS.md`, `reinspiring/SECURITY.upstream.md` in the copy) rests on a passive
  server, an honestly fixed public setup expanded by ChaCha20 from a public hash, and a fresh secret and fresh
  evaluation keys for every query. Each request is then an RLWE encryption of a one-hot row selector under that
  public setup. Excluded there, as here: a malicious setup, a secret reused across queries, and claims about a whole
  fleet of servers.
- The patch changes only which inputs the setup hash binds. Tables with one row count share their query polynomials
  and packing masks whatever their width, as the fixed zero seeds already make tables of one shape share them.
- The setup is still a public hash expanded by ChaCha20 that nobody chooses: the seeds are fixed, and the only choice
  left to the server, the row count, takes one of 16 values (multiples of 2,048 up to 32,768), too few to steer the
  expansion.
- A request depends on the profile and the rows, never on the columns (36 + 27,648 bytes plus 49 bits a row), so
  requests to a narrow and a wide table of the same rows come from the same distribution: nothing about the width, or
  which of those tables, is in them.
- Every request still carries a fresh secret and fresh keys, so many requests under one public setup are the case
  upstream already covers: a table serves every query of its life under one setup.
- Domain separation stays where it protects something: the query polynomials stay apart from the packing masks
  (upstream's test `verify_query_masks_distinct_from_key_masks`), and the patch's own tag keeps its identifiers apart
  from those of `new`.
- Correctness, not privacy, depends on the shape and on the cells, and what is shown is narrower than a bound for
  every table up to 32,768 rows (check 4). Upstream's certificate script bounds decoding failure below 2^-128 at the
  eleven recorded tables (random or all-`0xFFFF` cells, 2,048 to 32,768 rows, 1 to 16 column blocks; 172 to 295 bits).
  Of its terms, the query transport is bounded for any cells of those shapes by the worst-case screen (every cell at
  its largest value; 160 to 295 bits, `../checks/expected/setup-without-columns.json`). The other terms, the key-error
  and secret-residue weights, come from each table's masks and compiled packing, so they are bounded for the recorded
  tables only. Upstream says the same: every served snapshot needs its own certificate. A wide table's first block has
  the one-block table's noise, so columns added later do not change a block's bound.
- **The project's position.** Tables as served rely on the recorded margin: at the recorded tables, at least 32 bits
  past 2^-128 in the query term and 44 bits in the whole bound.

The checks, in `../checks/` (its `README.md` says how to run them):

1. Setup identifiers are equal across widths, differ across row counts, and differ from those of `new` (the patch's
   own test in `ipir-native-client`, and again at the production profile).
2. One request built against a 2,048 × 2,048 table is accepted unchanged by it and by a 2,048 × 4,096 table whose
   first 2,048 columns hold the same cells; both answers decode to the true cells, and the wide table's first block
   has the same masks and answer bytes as the narrow table.
3. A request's bytes are identical at 2,048, 4,096, 8,192 and 16,384 columns, at 2,048 and 8,192 rows.
4. Upstream's noise report and certificate script, at the eleven recorded tables from 2,048 × 2,048 to 32,768 ×
   32,768, certify decoding failure below 2^-128 for those tables, with the bounds recorded on 2026-11-24; the
   worst-case screen bounds the query term for any cells of those shapes. Neither is a certificate for a table with
   other cells.
5. An independent cryptographic review, and the question put to upstream's maintainers: open. Until both answer, the
   setup without the column count is UmbraDB's assumption, stated here.

## Taking the copy again from a newer upstream

1. Put the new commit in `apply.sh` and in `../vendor/ORIGIN.md`.
2. `rm -rf ../vendor/ipir-sp && ./apply.sh <clone or URL of ipir-sp> ../vendor/ipir-sp`.
3. A patch that no longer applies stops the script (exit 1) with `git apply`'s error. Make the same change by hand in
   a fresh archive of the new commit, write the patch again as a unified diff with `a/` and `b/` prefixes relative to
   `vendor/ipir-sp/` (for example `git diff --no-index`), keep its number, and run step 2 again. A patch upstream has
   taken is refused as already applied: remove it, and its row here.
4. Start `../Cargo.lock` again from upstream's root lock at the new commit, as `../vendor/ORIGIN.md` describes.
5. Run the crates' tests and the checks (`../README.md`), then `../vendor/check-copy.sh`.

`apply.sh` refuses a destination that already holds files: it never applies a patch to a tree twice.
