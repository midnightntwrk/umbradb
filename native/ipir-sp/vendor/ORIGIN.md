# Origin of `vendor/ipir-sp/`

The folders under `vendor/ipir-sp/` are copies of five crates of IPIR+SP, the private information retrieval scheme of
the Zcash wallet services.

| | |
|---|---|
| Repository | `https://github.com/valargroup/ipir-sp` |
| Commit | `791b5287a26e4fe021f6f1a8fe70b7ab23849787` (2026-11-04, "ci: use GitHub-hosted runners for Rust checks (#45)"), crate `ipir-sp` 0.1.0-rc.8 |
| Copied with | `git archive 791b528 inspiring reinspiring ipir-native-client ipir-sp simplepir-kernel \| tar -x`, then the paths below left out |

## Crates and the licence each declares

| Crate | Version | `license` in its `Cargo.toml` | Licence files it ships |
|---|---|---|---|
| `inspiring` | 0.1.0-rc.3 | `MIT OR Apache-2.0` | `LICENSE-MIT`, `LICENSE-APACHE` |
| `reinspiring` | 0.1.3-rc.1 | `MIT OR Apache-2.0` | none |
| `ipir-native-client` | 0.1.0-rc.1 | `MIT OR Apache-2.0` | `LICENSE-MIT`, `LICENSE-APACHE` |
| `ipir-sp` | 0.1.0-rc.8 | `MIT OR Apache-2.0` | none |
| `simplepir-kernel` | 0.1.0-rc.4 | `MIT OR Apache-2.0` | none |

The repository has no licence file at its root. Each crate is published on crates.io at the version copied here
(checked 2026-11-25), under the `license` its manifest declares, and the copy is used on those terms. That the
published packages hold the same sources as the commit was not checked.

`LICENSE-MIT` and `LICENSE-APACHE` next to this file are the files `inspiring` and `ipir-native-client` ship
(identical in both), for the three crates that ship none. The copyright line, "inspiring contributors", is the only one
upstream wrote. Upstream's `LICENSE-APACHE` is the Apache License 2.0 notice, written twice, not the licence's full
text; the full text of the same licence is this repository's `LICENSE`.

## What was copied and what was left out

Every file the commit tracks in the five crate folders, except:

- `inspiring/bench/`, `ipir-sp/bench/` (benchmark reports);
- `inspiring/fuzz/`, `reinspiring/fuzz/` (separate cargo-fuzz workspaces);
- `inspiring/Makefile`, `inspiring/.cargo/` (its `config.toml` holds a comment only), `inspiring/Cargo.lock` (unused
  inside a workspace).

Kept: sources, tests and their fixtures, benches and examples (the manifests name them), the Python reference oracles
and the security certificate checker under `tools/` (the unit tests of `reinspiring` run
`tools/python-oracle/native_reference.py` with `python3`), and each crate's README, SECURITY, SPEC and other notes. The
repository's other folders (`nullifier-pir`, `bench-results`, `plans`, `docs`, `scripts`, its CI) are not copied, so
some links in the copied documents point to files that are not here.

## Local changes

None to any copied file: `check-copy.sh` (below) finds the copy equal to a fresh archive of the commit, less the paths
left out above.

Differences in how the crates are built here, all outside the copied files:

- They are members of the workspace `../Cargo.toml`, which supplies the `spiral-rs` workspace dependency with
  upstream's pin (`valar-spiral-rs =0.5.3-rc.1`), upstream's release profile (opt-level 3, thin LTO, one codegen
  unit), and its `overflow-checks = false` for `valar-spiral-rs` in dev builds. Upstream's `release-with-debug`
  profile is not carried.
- `../Cargo.lock` is upstream's root `Cargo.lock` at this commit, less the 20 packages only `nullifier-pir` needed. No
  package was added and no version or checksum changed.
- Toolchain 1.92.0 (`../rust-toolchain.toml`) instead of upstream's 1.89.0; the crates build and pass their tests on
  it.

## Checking the copy

```sh
native/ipir-sp/vendor/check-copy.sh <clone of ipir-sp, or https://github.com/valargroup/ipir-sp.git>
```

It prints the paths left out and exits 0 when the copy equals the commit's archive less those paths (every path, its
contents, file type and executable bit), and 1 when anything else differs. No name is skipped: a Finder `.DS_Store` in
a working tree fails it too, so delete one before running it there. The workflow `.github/workflows/ipir-sp.yml` runs
it on every change under `native/ipir-sp/`.

## Taking a new copy

To move to a newer upstream commit: archive the five folders of the new commit as above, remove the paths left out,
update the commit in this file and in `check-copy.sh`, start `../Cargo.lock` again from upstream's root lock at that
commit (pruned the same way), and run the crates' tests.
