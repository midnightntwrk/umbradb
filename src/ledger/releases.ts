/**
 * The ledger releases this build carries. For each ledger version: the release its packages were built from
 * (`versionName`), and the name, version and SHA-256 of its one package. These match what
 * `vendor/ledger/<version>/upstream.json`, the package's own `package.json` and its manifest `SHA256SUMS` record
 * (`test/ledger/adapter-checks.ts` and `test/ledger/package-identity.test.ts` keep them equal). They are constants, not
 * read from those files, because the adapters and the core version (`../config/build.ts`) also run where no file can be
 * read (the browser build).
 *
 * A package's `sha256` is the SHA-256 of its manifest, which lists every file of the package with its own SHA-256;
 * `./identity.ts` checks the files against it at startup (`package-hash-mismatch`). When
 * `npm run vendor:ledger -- --record` rewrites a manifest, its constant here changes with it, and so does the core
 * version, which the configuration history records for every `core` revision.
 */

/** A WASM package of a ledger release, identified by its manifest's SHA-256 (`0x`-prefixed lowercase hex). */
export interface LedgerReleasePackage {
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
}

/** A ledger release: its name and its one package. */
export interface LedgerRelease {
  readonly versionName: string;
  readonly packages: readonly [LedgerReleasePackage];
}

/** The release of each ledger version this build carries, in release order (the core version lists them so). */
export const LEDGER_RELEASES = Object.freeze({
  v8: Object.freeze({
    versionName: "ledger-8.1.2",
    packages: Object.freeze([
      Object.freeze({
        name: "@umbradb/vendored-ledger-v8",
        version: "8.1.2",
        sha256: "0xc92c68165e4d75e390c6d39f7dd9648ccbb9bfcbc11ddf1450ea0f68a8b5bc24",
      }),
    ] as const),
  }),
  // Ledger v9 as runtime 2.0 built it (`midnight-node` 2.0.0-rc.4: `crate-ledger-9.1.0.0-rc.3`), a package of its own.
  "v9-rc3": Object.freeze({
    versionName: "ledger-9.1.0.0-rc.3",
    packages: Object.freeze([
      Object.freeze({
        name: "@umbradb/vendored-ledger-v9-rc3",
        version: "1.0.0-rc.3",
        sha256: "0xe5cb3d307c4bc33d14c0ed8ff574656b3a5c33d984a8d266cb372a743645d745",
      }),
    ] as const),
  }),
  // Ledger v9 as runtime 2.1.0 built it (`midnight-node` 2.1.0-rc.4: `crate-ledger-9.1.0.0-rc.5`), a package of its own.
  "v9-rc5": Object.freeze({
    versionName: "ledger-9.1.0.0-rc.5",
    packages: Object.freeze([
      Object.freeze({
        name: "@umbradb/vendored-ledger-v9-rc5",
        version: "1.0.0-rc.5",
        sha256: "0xcbdc2f141336b8d79fc719f044f0096e4626dff7fb2aa31b2eebe9e68ff99ad2",
      }),
    ] as const),
  }),
  // Ledger v9 as runtime 2.1.100 builds it (`midnight-node` 2.1.101: `midnight-ledger-v9` 1.0.1, `ledger-9.1.0.1`).
  v9: Object.freeze({
    versionName: "ledger-9.1.0.1",
    packages: Object.freeze([
      Object.freeze({
        name: "@umbradb/vendored-ledger-v9",
        version: "1.0.1",
        sha256: "0xf32ee25392605bf23ccf65475c52b0a711bb570cc5d1cb08adc17ee464e60530",
      }),
    ] as const),
  }),
}) satisfies Readonly<Record<"v8" | "v9-rc3" | "v9-rc5" | "v9", LedgerRelease>>;
