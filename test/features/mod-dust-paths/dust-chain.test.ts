import { describe, expect, it } from "vitest";

import { GroupedTree, GROUP_SIZE } from "../../../src/private-sync/merkle/index.js";
import { hex } from "../../private-sync/merkle/fake-hash.js";
import { ledgerHash, testChain } from "./dust-chain.js";

/** The tests' Dust chain: its layout as its comment gives it, and its stored roots the ledger's, reached by the Merkle library. */
describe("the Dust chain of the tests", () => {
  it("holds the layout its comment gives, and its roots are those the Merkle library reaches with the ledger's hash", () => {
    const chain = testChain();
    expect(chain.head).toBe(13);
    expect(chain.sizes.slice(3)).toEqual([100, 200, 200, 261, 272, 422, 523, 565, 770, 770, 775]);
    expect(["A", "B", "C", "D"].map((n) => chain.chains.get(n))).toEqual([[10, 261, 523], [50, 524, 774], [90], [771]]);
    expect(chain.falseMatches.map((m) => [m.position, m.of])).toEqual([[200, "A"], [422, "C"], [773, "A"]]);
    const tree = new GroupedTree(ledgerHash);
    for (let h = chain.first; h <= chain.head; h++) {
      for (let p = chain.firstOf(h); p < chain.sizes[h]!; p++) tree.append(chain.coins[p]!.commitment);
      expect(hex(tree.root()), `the root at ${h}`).toBe(hex(chain.roots[h]!));
    }
    expect(tree.fullGroups).toBe(Math.floor(775 / GROUP_SIZE));
    expect(chain.coins.some((c) => c.commitment[31] !== 0)).toBe(true);
  }, 120_000);
});
