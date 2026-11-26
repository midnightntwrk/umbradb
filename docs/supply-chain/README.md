# UmbraDB software supply-chain directory

This directory is UmbraDB's **software supply-chain inventory**: a security-and-updates-focused
record of *every* third-party component the project depends on, plus an assessment of where
UmbraDB stands against the [SLSA](https://slsa.dev) supply-chain integrity framework.

UmbraDB itself is licensed **Apache-2.0** (`LICENSE`, `NOTICE`; Copyright 2026 Charles Hoskinson).

## Why this exists

UmbraDB is the Postgres persistence layer for a Midnight/Cardano dependency chain. Its trust
surface is not just its own five runtime npm packages — it is the full transitive npm graph used
to build and test it, the pinned Cardano/Midnight release binaries and Docker images the dev
environment runs, the Midnight ledger WASM packages it builds from source (`vendor/ledger/`), the IPIR+SP Rust crates
copied into `native/ipir-sp/vendor/`, and the
Lean/mathlib toolchain that checks the formal proofs. This directory
makes that surface explicit so it can be watched, audited, and updated deliberately.

## How the inventory is organized

- **[`inventory.md`](inventory.md)** — the SBOM-style inventory. One table per ecosystem
  (npm-runtime, npm-dev, nix-packages, pinned-binaries, docker-images, lean/mathlib, host-tools),
  with **Component · Version/Pin · Source · Hash/Digest · License · Purpose · Update-watch**.
  Every row records *how* it is pinned — semver range vs exact git rev vs sha256 vs image digest —
  because **pinning quality is the security signal**: an exact rev/sha256/digest is
  tamper-evident, a floating range or ref is not.
- **[`slsa.md`](slsa.md)** — the SLSA examination: the Build-track levels, UmbraDB's current
  posture per track, an estimate of the current SLSA Build level and a realistic target, and the
  concrete gaps mapped to the roadmap items that close them.

Every entry is grounded in a real manifest in this repo. The authoritative sources are:

| Ecosystem | Manifest(s) |
|---|---|
| npm runtime + dev | `package.json`, `package-lock.json` (lockfileVersion 3) |
| Nix dev environment | `nix/midnight-env/flake.nix`, `nix/midnight-env/flake.lock` |
| Lean proofs | `Formal/Lean/lean-toolchain`, `Formal/Lean/lake-manifest.json` |
| Vendored ledger WASM | `vendor/ledger/*/upstream.json`, `vendor/ledger/*/patches/`, `vendor/ledger/Dockerfile`, `vendor/ledger/*/SHA256SUMS` |
| Vendored IPIR+SP crates | `native/ipir-sp/vendor/ORIGIN.md`, `native/ipir-sp/Cargo.toml`, `native/ipir-sp/Cargo.lock`, `native/ipir-sp/rust-toolchain.toml` |
| CI trust gate | `.github/workflows/conformance.yml` (and the planned `supply-chain.yml`) |

## Update process — how and when to bump each ecosystem

The governing rule differs by ecosystem, because the *security value* of each pin differs.

- **npm runtime deps (`@electric-sql/pglite`, `postgres`, `typescript`, `ws`, `zod`)** —
  `@electric-sql/pglite` and `ws` are pinned exactly (their characterization tests in
  `test/dependencies/` run against those versions; bump the pin and the tests together);
  `postgres`, `typescript` and `zod` carry caret ranges in `package.json`, but the **resolved
  version + integrity hash in `package-lock.json` is the real pin**. Bump by editing the pin or
  range and committing the regenerated lockfile. Runtime scope is deliberately small (5
  packages, all zero-dependency) so `npm audit --omit=dev` stays quiet and fast. Watch: GitHub
  advisories / `npm audit` for each of them.
- **npm dev deps + transitive graph (307 packages total)** — `npm ci` reinstalls the exact locked
  tree; never `npm install` in CI. Bump dev tooling (vitest, tsx, typedoc, esbuild,
  Testcontainers, `@types/node`, effect, fast-check, the wallet-sdk canary) deliberately, run the
  conformance suite, and commit the new lockfile. A non-blocking full `npm audit` gives dev-graph
  visibility without gating merges on the large dev tree.
- **Nix pins (`flake.lock`)** — updated **deliberately, never via a blind `nix flake update`**.
  This is a stated design rule (`nix/midnight-env/flake.nix` header comment): the Midnight/Cardano
  component commits and the release-binary sha256s are the exact revisions the environment was
  built and verified against, so a re-lock that silently rolls them forward would break
  reproducibility. Bumping a pin means editing the rev/sha256/digest, re-verifying the stack, and
  committing — reviewed as its own change (see the flake-lock change-control gate below).
- **Pinned release binaries (cardano-node, cardano-db-sync, midnight-node)** — bump the version +
  `fetchurl` URL + `sha256` in `flake.nix` together; a mismatched sha256 hard-fails the build.
  Watch upstream releases: IntersectMBO/cardano-node, IntersectMBO/cardano-db-sync,
  midnightntwrk/midnight-node.
- **Docker images (indexer-standalone, proof-server)** — pinned by `@sha256:` digest. Digest
  pinning gives immutability, **not** freedom from CVEs, so the images are watched by a scheduled
  Trivy scan rather than by version bumps alone. Bump = replace the digest, re-verify.
- **PostgreSQL test image (`postgres:18-alpine`)** — pinned by `@sha256:` digest, once, in
  `test/postgres-image.ts`; the image-pin agreement step of the supply-chain
  gate and a conformance test keep every container on it. Bump = replace the digest there, in
  `supply-chain.yml` (`EXP_POSTGRES`) and in `test/dependencies/postgres-image.test.ts`, with a
  build at least 7 days old.
- **Vendored ledger builds (`vendor/ledger/`)** — each ledger version is built in Docker from an
  exact `midnight-ledger` commit plus the patches kept in the repository, with every tool pinned (`Dockerfile`), and
  every output file is pinned by SHA-256 (`SHA256SUMS`). Bump = change the commit in `upstream.json`, rebase the
  patches, `npm run vendor:ledger -- --record <version>`, and commit the result; `.github/workflows/vendored-ledger.yml`
  rebuilds every package on amd64 and arm64 and fails on any difference. Watch: midnight-ledger releases and the
  ledger versions midnight-node pins.
- **Vendored IPIR+SP crates (`native/ipir-sp/`)** — five crates of `valargroup/ipir-sp` copied from one commit with
  the numbered patches of `native/ipir-sp/patches/` applied, with upstream's `Cargo.lock` (crates.io checksums) less
  the packages of the crate not copied, and the toolchain pinned. Bump = take the copy again from the new commit with
  `native/ipir-sp/patches/apply.sh` as `native/ipir-sp/vendor/ORIGIN.md` describes, update the commit there and in
  `apply.sh`, carry the patches over, and commit with the new lock; Renovate is kept off this
  workspace (`renovate.json`), so its pins move only with upstream's. A change to the crates the
  wallet's WebAssembly links means `native/ipir-sp/build.sh wasm` and a commit of its three outputs.
  Watch: `valargroup/ipir-sp` commits and the crates' crates.io releases; published advisories
  against the lock are reported by `ipir-sp.yml`'s weekly scan (below), which a person reads.
- **Lean toolchain + mathlib (`lean-toolchain`, `lake-manifest.json`)** — bump the Lean version
  and re-run `lake update` to a mathlib tag matching that toolchain; the transitive Lake deps
  (batteries, aesop, Qq, …) move with mathlib and are recorded as exact git revs in the manifest.
  Driven by proof needs, not a security cadence, but every rev is exact and reviewable.

## Security process — the CI gates

Today the one merge gate is **`.github/workflows/conformance.yml`**: it already installs with
`npm ci` (enforcing the lockfile + integrity hashes) and pins every GitHub Action by commit SHA,
but it runs *tests only*. The **G18 supply-chain gate** (`.github/workflows/supply-chain.yml`)
— **landed in this change** — adds six
blocking/scheduled sub-gates:

1. **`npm ci` everywhere** (never `npm install`) — a tampered tarball fails the integrity check.
2. **Blocking `npm audit --audit-level=high --omit=dev`** on the tiny runtime scope, plus a
   non-blocking full audit for dev-graph visibility.
3. **Committed `.npmrc` with `ignore-scripts=true`**, asserted by CI — a future malicious
   transitive install script cannot execute. (This also suppresses *this* package's own lifecycle
   hooks, so any needed build/typecheck must be an explicit CI step — it already is.)
4. **`gitleaks`** full git-history secret scan, allowlisting exactly the one valueless Preview
   testnet wallet path + its `.example` template.
5. **`trivy image --severity HIGH,CRITICAL`** on **both** digest-pinned images of the dev stack, on a schedule, with
   the scan targets asserted equal to the `flake.nix` digests so a bump cannot silently diverge.
6. **`flake.lock` change-control** — fail any PR that changes `flake.lock` unless it carries an
   explicit `flake-lock-update` label, so an unreviewed `nix flake update` cannot land.

> Note: the config files (`.npmrc`, `.gitleaks.toml`, `SECURITY.md`, `supply-chain.yml`) are
> **committed as part of this change** (`v1.0.0-infosec-signoff`) and are **pending merge to `main`**.
> This directory documents the posture and the current state honestly; see `slsa.md` for the gap mapping.

The vendored ledger builds have their own gate, **`.github/workflows/vendored-ledger.yml`**: it rebuilds every
`vendor/ledger/` package from its pinned commit and patches on amd64 and arm64 runners and fails if any output file's
SHA-256 differs from the recorded `SHA256SUMS` (or the committed `pkg/` does).

The vendored IPIR+SP crates have theirs, **`.github/workflows/ipir-sp.yml`**: on every change under `native/ipir-sp/` it
compares the copy with a fresh archive of the pinned upstream commit (`native/ipir-sp/vendor/check-copy.sh`), checks
that every package of the workspace's `Cargo.lock` is one of its crates or comes from crates.io with a checksum, with no
`[patch]`, `[replace]` or Cargo configuration in the way (`native/ipir-sp/vendor/check-sources.sh`), and runs the
crates' tests with `cargo test --locked`: with their default features, with every feature as upstream's own workflow
runs them, and upstream's degree-2,048 round trip. Its `advisories` job scans the workspace's lock files with the Trivy
release `supply-chain.yml` pins for its image scan (version and SHA-256), on every run and weekly with no change; it
lists matches in the job's summary and as a warning, and blocks nothing. It also rebuilds the wallet's committed
WebAssembly, `native/ipir-sp/wasm/ipir-sp-client.wasm`, from nothing (`native/ipir-sp/build.sh --check`, the `wasm` job)
and fails unless the bytes equal the committed file, its `.sha256` and the digest compiled into the TypeScript layer
(`src/private-sync/ipir-sp/client/wasm-digest.ts`); what the rebuild depends on is in
`docs/private-sync/ipir-sp/wasm-client.md`, "Rebuilding it".

## SLSA posture in one paragraph

SLSA v1.0 defines a **Build track** (levels L1–L3) certifying that an artifact's build is
tamper-evident via signed **provenance**. UmbraDB is not yet published as a build artifact, so its
current Build level is effectively **L0–L1**: builds are scripted (`npm`, Nix) and inputs are
strongly pinned (307/307 npm packages with integrity hashes, exact Nix revs, sha256 binaries,
digest-pinned images), which is excellent *input* hygiene but produces no signed provenance yet.
The realistic **target is SLSA Build L2**, reached the moment a release workflow publishes with
GitHub Actions OIDC + npm `--provenance` (Sigstore-signed, transparency-logged provenance tied to
the build platform), with a credible path toward L3. See **[`slsa.md`](slsa.md)** for the full
per-track assessment, level estimate, and gap-to-roadmap mapping.

## Recommended follow-up

The markdown `inventory.md` is the deliverable here. A machine-readable SBOM is a good next step:
`npm sbom --sbom-format cyclonedx` for the npm graph, and/or [`syft`](https://github.com/anchore/syft)
over the built artifact and the two Docker images, emitted as CycloneDX and attached to releases.
