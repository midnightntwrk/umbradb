import { beforeAll, describe, expect, it } from "vitest";

import { firstCoinRecordParts } from "../../../src/private-sync/tables/index.js";
import { hex } from "../../private-sync/merkle/fake-hash.js";
import { recordLeaf } from "../mod-dust-first-coins/ledger.js";
import { type GenerationChain, generationChain } from "./generation-chain.js";

/**
 * The tests' generation chain against the ledger: at every height that spends a Night (and at the head), the root the
 * chain stores is the root of the ledger's own `DustLocalState` given every generation record as at that height, its
 * spent time set; and every leaf, before and after its Night is spent, is the one a wallet hashes from the first-coin
 * record the first-coins submodule serves (its Night value, spent time and initial nonce) with the owner's key.
 */

let chain: GenerationChain;
beforeAll(() => {
  chain = generationChain("generation chain check");
}, 120_000);

describe("the tests' generation chain", () => {
  it("stores the ledger's generation root after each leaf rewritten in place", () => {
    const heights = [...new Set([...chain.coins.nightSpends.map((u) => u.height), chain.head])];
    expect(heights).toEqual([6, 7, 9, 10, 11, 12, 13]);
    for (const h of heights) expect(hex(chain.ledgerRoot(h)), `the ledger's root at ${h}`).toBe(hex(chain.roots[h]!));
  }, 120_000);

  it("has as each leaf the one a wallet hashes from its first-coin record and key, unspent and spent", () => {
    for (const h of [8, chain.head]) {
      for (let i = 0; i < chain.coins.count(h); i++) {
        const parts = firstCoinRecordParts(chain.coins.recordAt(i, h));
        expect(hex(recordLeaf(chain.owner(i), parts)), `leaf ${i} at ${h}`).toBe(hex(chain.leafAt(i, h)));
      }
    }
    // The Nights spent by the head: 5, 200, 300, 650, 701 and 10.
    expect(chain.coins.nightSpends.map((u) => u.index)).toEqual([5, 200, 300, 650, 701, 10, 10]);
    expect(firstCoinRecordParts(chain.coins.recordAt(5, chain.head)).spentTime).toBe(chain.coins.timeOf(6));
  });
});
