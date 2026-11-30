/**
 * The tree hash `mod-shielded-paths` builds the shielded tree with: the ledger's own (`transientHash` for a node,
 * `degradeToTransient` for a leaf, `src/ledger/merkle-hash.ts`), from the newest vendored ledger package, `v9`, loaded
 * on the main thread once per process when a start first needs it (`loadLedgerPackage` checks the package's files
 * against their recorded SHA-256 first). The Zswap tree goes on across the v8 to v9 fork and both packages give the
 * same hash, so `v9` serves a chain of either ledger. A load that fails is tried again at the next start.
 *
 * Measured on an Apple M4 Max: the load about 40 ms and 70 MiB of resident memory; a node hash about 46 µs.
 */

import { type LedgerHashFunctions, ledgerTreeHash } from "../../ledger/merkle-hash.js";
import { loadLedgerPackage } from "../../ledger/load.js";
import { LEDGER_RELEASES } from "../../ledger/releases.js";
import type { TreeHash } from "../../private-sync/merkle/index.js";

/** The adapter's network id: only its empty state reads one, and the hash reads none. */
const HASH_NETWORK_ID = "undeployed";

let loaded: Promise<TreeHash> | undefined;

/** The ledger's tree hash from the `v9` package, loaded once (see the module comment). */
export function shieldedTreeHash(): Promise<TreeHash> {
  if (loaded === undefined) {
    const load = (async () => {
      const adapter = await loadLedgerPackage("v9", { networkId: HASH_NETWORK_ID });
      const raw = adapter.rawPackages()[LEDGER_RELEASES.v9.packages[0].name];
      if (raw === undefined) throw new Error("mod-shielded-paths: the v9 adapter holds no package of its release");
      return ledgerTreeHash(raw as LedgerHashFunctions);
    })();
    loaded = load;
    load.catch(() => {
      if (loaded === load) loaded = undefined;
    });
  }
  return loaded;
}
