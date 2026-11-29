# IPIR+SP

This folder is a Cargo workspace for IPIR+SP, the private information retrieval scheme of the Zcash wallet services
(`valargroup/ipir-sp`). It is UmbraDB's first native code. Today it holds the five upstream crates, copied into
`vendor/ipir-sp/` with the local patches of `patches/` applied; `checks/`, the tests of those patches; and the
wallet's client, `client/`, with its WebAssembly, `wasm/`. `vendor/ORIGIN.md` gives the commit, the licences, what was
left out and how to check the copy, and `patches/README.md` what each patch changes and why.

| Path | What it is |
|---|---|
| `Cargo.toml` | The workspace: the five vendored crates and `checks` as members, upstream's `spiral-rs` pin and release profile |
| `Cargo.lock` | Upstream's lock at the copied commit, less the packages of the crate not copied (`vendor/ORIGIN.md`), plus `ipir-sp-checks` |
| `rust-toolchain.toml` | Rust 1.92.0, with clippy, rustfmt and the `wasm32-unknown-unknown` target |
| `vendor/ORIGIN.md`, `vendor/LICENSE-MIT`, `vendor/LICENSE-APACHE`, `vendor/LICENSE-YPIR-MIT` | Where the copy comes from, and its licence texts (the last for the code of YPIR in `ipir-native-client/src/bits.rs`) |
| `vendor/check-copy.sh` | Compares the copy with a fresh archive of the upstream commit plus the patches |
| `vendor/check-sources.sh` | Checks that every package of `Cargo.lock` is a crate of the workspace or comes from crates.io with a checksum, with no `[patch]`, `[replace]` or Cargo configuration in the way |
| `vendor/ipir-sp/` | `inspiring`, `reinspiring`, `ipir-native-client`, `ipir-sp`, `simplepir-kernel`, patched |
| `patches/` | The numbered patches, their list (`README.md`) and `apply.sh`, which builds `vendor/ipir-sp/` from upstream |
| `checks/` | `ipir-sp-checks`, UmbraDB's crate of the patches' checks, with the values they compare with (`checks/README.md`) |
| `client/` | `ipir-sp-client`, the wallet's half: the profile `ipir-sp-1`, a table's setup, a request for a row and the decoding of its answer; no server code. Its feature `seeded-requests` (off by default, on in its own tests and example) adds the entries that take a request's randomness from the caller. Its tests answer its requests with upstream's server and read back the vectors of `test/private-sync/vectors/ipir-sp-client/` (its example `write_vectors` writes them) |
| `wasm/` | `ipir-sp-wasm`, `client` behind a C ABI for `wasm32-unknown-unknown`, and its build: `ipir-sp-client.wasm` with `ipir-sp-client.wasm.sha256`, both committed (`docs/private-sync/ipir-sp/wasm-client.md`), and `rustc-wrapper.sh`, which gives its crates a `-C metadata` that is the same on every host. Its test `graph` holds that the client's crates are built with no feature and no server crate is linked |
| `build.sh` | `wasm` builds the WebAssembly reproducibly and writes the two files and the layer's `wasm-digest.ts`; `--check` builds it again from nothing and compares all three |

Nothing here is in the npm package (`package.json`'s `files` names no path under `native/`). The only TypeScript that
uses it is the client's layer, `src/private-sync/ipir-sp/client/`, which loads the committed WebAssembly; nothing else
in UmbraDB does yet.

## Building and testing

Requirements: `rustup` (it installs the pinned toolchain on first use), and `python3` (the unit tests of
`reinspiring` run its Python reference oracle). From this folder:

```sh
cargo build --locked --release
cargo test --locked --release -p inspiring -p reinspiring -p ipir-native-client -p ipir-sp -p simplepir-kernel
cargo test --locked --release -p inspiring -p reinspiring -p ipir-native-client -p ipir-sp -p simplepir-kernel \
  --all-features
cargo test --locked --release -p reinspiring --test native_flow native_paper_degree_roundtrip -- --ignored
cargo test --locked --release -p reinspiring -p ipir-native-client -p ipir-sp --features reinspiring/fast-block-compile
cargo test --locked --release -p ipir-sp --features native-reinspiring
cargo test --locked --release -p ipir-sp --features native-reinspiring,fast-block-compile
cargo test --locked --release -p ipir-sp-checks
cargo test --locked --release -p ipir-sp-checks --no-default-features
cargo test --locked --release -p ipir-sp-client -p ipir-sp-wasm
./build.sh --check
vendor/check-copy.sh https://github.com/valargroup/ipir-sp.git
vendor/check-sources.sh https://github.com/valargroup/ipir-sp.git
```

Use `--release`: the tests of the cryptographic code are slow in a debug build. `--locked` keeps `Cargo.lock` as
committed. The second command is upstream's own (with every feature): only with `ipir-sp`'s feature `native-reinspiring`
are the tests of the native server and client, and upstream's recorded wire vectors of the native client, compiled; the
first keeps the one test that exists only without `cuda`. The third is the degree-2,048 round trip upstream's workflow
runs by name. The CUDA tests need an NVIDIA GPU and stay `#[ignore]`d. Upstream's Python suites are kept and not run
(`vendor/ORIGIN.md`). The build output goes to `target/`, which git ignores. Patch 0002's feature `fast-block-compile`
(the faster block compile, `patches/README.md`) is off in the vendored crates, so the first command tests upstream's
code and the fourth the same crates with the feature (the second, with every feature, has it on too). `ipir-sp`'s native
server (its module `native`, where patches 0003 to 0005 change it, with their own tests) compiles only with its feature
`native-reinspiring`, so the fifth and sixth commands test it, without and with the faster block compile. The checks run
as commands of their own: they turn on `native-reinspiring`, which would otherwise change which of upstream's tests run,
and `fast-block-compile` by default; `--no-default-features` runs them on upstream's compile. Cargo turns a feature on
for every crate of one command, so the commands stay apart. The full-size tables are left out by default;
`checks/run-all.sh` runs everything. The client's crates also get a command of their own, so that no feature another
crate turns on reaches the client's build. After a change to the client, `./build.sh wasm` writes the WebAssembly and
its digests again, and the client's example `write_vectors` its vectors (`cargo run --locked --release -p ipir-sp-client
--example write_vectors`). The workflow `.github/workflows/ipir-sp.yml` runs the copy check, the sources check,
upstream's tests in both builds, the native server's tests in both builds, the default checks in both builds, the
client's tests, `build.sh --check` and the client's TypeScript tests on every change under this folder, and reports
published advisories against `Cargo.lock` (weekly too, without blocking).

## Changing the vendored crates

The copied files are never edited by hand: they change only through a numbered patch in `patches/`, which
`patches/apply.sh` applies to a fresh archive of upstream (`patches/README.md`). `vendor/check-copy.sh` fails on any
other change, and on a patch file that no longer matches the copy. The vendored crates keep upstream's formatting and
their own warnings.
