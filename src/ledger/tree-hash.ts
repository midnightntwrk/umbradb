/**
 * The ledger's Merkle tree hash (`./merkle-hash.ts`) from the newest vendored ledger package, `v9`, loaded on the
 * calling thread once and kept: what the path submodules of the private sync modules (`mod-shielded-paths`,
 * `mod-dust-paths`) build their trees with, so a process running both loads the package once. `loadLedgerPackage`
 * checks the package's files against their recorded SHA-256 before it imports them. A load that fails is tried again at
 * the next call.
 *
 * One package serves every tree and every era served: the Zswap tree goes on across the v8 to v9 fork and both packages
 * give the same hash; the Dust trees exist from the ledger 9 era only.
 *
 * Measured on an Apple M4 Max: the load about 40 ms and 70 MiB of resident memory; a node hash about 46 µs.
 */

import type { TreeHash } from "../private-sync/merkle/index.js";
import { loadLedgerPackage } from "./load.js";
import { type LedgerHashFunctions, ledgerTreeHash } from "./merkle-hash.js";
import { LEDGER_RELEASES } from "./releases.js";

/** The adapter's network id: only its empty state reads one, and the hash reads none. */
const HASH_NETWORK_ID = "undeployed";

let loaded: Promise<TreeHash> | undefined;

/** The ledger's tree hash from the `v9` package, loaded once a thread (see the module comment). */
export function loadLedgerTreeHash(): Promise<TreeHash> {
  if (loaded === undefined) {
    const load = (async () => {
      const adapter = await loadLedgerPackage("v9", { networkId: HASH_NETWORK_ID });
      const raw = adapter.rawPackages()[LEDGER_RELEASES.v9.packages[0].name];
      if (raw === undefined) throw new Error("the v9 ledger adapter holds no package of its release");
      return ledgerTreeHash(raw as LedgerHashFunctions);
    })();
    loaded = load;
    load.catch(() => {
      if (loaded === load) loaded = undefined;
    });
  }
  return loaded;
}
