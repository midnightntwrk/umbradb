import { describe, expect, it } from "vitest";

import { spendPrefixOf, spendPrefixOfElement } from "../../../src/private-sync/tables/index.js";
import * as ledger from "../../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { dustWorld, fieldBytes, SpendFile, WORLD_FIRST, WORLD_HEAD, walkChain, worldCheck } from "./fixture-world.js";
import { filesAfter } from "./stored-spends.js";

/**
 * The Dust fixture world holds the rows its comment lists: the positions per block, the wallet's spends with the
 * nullifiers and commitments the ledger package gives its coins, the false matches' 4 bytes, and the counts; and a
 * wallet's walk over the file its rows give finds each chain's coins, dropping every false match.
 */

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const world = dustWorld();

describe("the Dust fixture world", () => {
  it("holds the positions its comment lists, block by block, and counts that give its spends", () => {
    const positions = Array.from({ length: WORLD_HEAD - WORLD_FIRST + 1 }, (_, i) => [WORLD_FIRST + i, world.rowsAt(WORLD_FIRST + i).map((r) => r.position)]);
    expect(Object.fromEntries(positions)).toEqual({ 5: [], 6: [4, 5], 7: [6, 7], 8: [8, 9], 9: [], 10: [10, 12], 11: [13, 14], 12: [16], 13: [], 14: [17] });
    expect(world.countsAt(WORLD_HEAD)).toEqual({ commitmentFirstFree: 18, generationFirstFree: 6 });
    expect(world.countsAt(WORLD_FIRST)).toEqual({ commitmentFirstFree: 4, generationFirstFree: 4 });
    // Below the era: an earlier era's counts, which a file of this era never takes.
    expect(world.countsAt(WORLD_FIRST - 1)).toEqual({ commitmentFirstFree: 504, generationFirstFree: 204 });
    for (let h = WORLD_FIRST; h <= WORLD_HEAD; h++) {
      const c = world.countsAt(h)!;
      expect(c.commitmentFirstFree - c.generationFirstFree, `spends after ${h}`).toBe(filesAfter(world, h).entries);
    }
  });

  it("stores the wallet's spends with its coins' nullifiers and the commitments of the coins they became", () => {
    for (const chain of world.chains) {
      let coin = chain.coin;
      expect(hex(world.commitmentAt(Number(coin.mtIndex))!)).toBe(hex(fieldBytes(ledger.dustCommitment(coin))));
      for (const spend of chain.spends) {
        const row = world.rowsAt(spend.height).find((r) => r.position === Number(spend.coin.mtIndex))!;
        expect(hex(row.nullifier)).toBe(hex(fieldBytes(ledger.dustNullifier(coin, world.secretKey))));
        expect(hex(row.commitment)).toBe(hex(fieldBytes(ledger.dustCommitment(spend.coin))));
        coin = spend.coin;
      }
    }
    expect(world.chains.map((c) => [c.name, Number(c.coin.mtIndex), c.spends.map((s) => Number(s.coin.mtIndex))])).toEqual([
      ["A", 0, [6, 10]],
      ["B", 2, [9, 13]],
      ["C", 3, []],
    ]);
  });

  it("has three false matches: before A's own spend, for C which no spend is the wallet's, and after A's chain ends", () => {
    const [a, , c] = world.chains;
    const a2 = a!.spends[1]!.coin;
    const prefix = (coin: ledger.QualifiedDustOutput): string => hex(spendPrefixOfElement(ledger.dustNullifier(coin, world.secretKey)));
    const all = Array.from({ length: WORLD_HEAD + 1 }, (_, h) => world.rowsAt(h)).flat();
    expect(world.falseMatches).toEqual([
      { entry: 0, of: "A" },
      { entry: 4, of: "C" },
      { entry: 9, of: "A2" },
    ]);
    const entryPrefix = (e: number): string => hex(spendPrefixOf(all[e]!.nullifier));
    expect([entryPrefix(0), entryPrefix(4), entryPrefix(9)]).toEqual([prefix(a!.coin), prefix(c!.coin), prefix(a2)]);
    // Two entries share A's first coin's 4 bytes: one its own (entry 2), one not.
    expect(all.map((r, e) => [e, hex(spendPrefixOf(r.nullifier))]).filter(([, p]) => p === prefix(a!.coin)).map(([e]) => e)).toEqual([0, 2]);
  });

  it("a wallet's walk over the file its rows give follows each chain, dropping every false match", () => {
    const file = new SpendFile(filesAfter(world, WORLD_HEAD).spends);
    const check = worldCheck(world);
    const walked = world.chains.map((chain) => walkChain(world, file, chain, check));
    expect(walked.map((w) => w.steps.map((s) => s.entry))).toEqual([[2, 6], [5, 8], []]);
    expect(walked.map((w) => w.dropped)).toEqual([[0, 9], [], [4]]);
    world.chains.forEach((chain, i) => {
      const last = walked[i]!.steps.at(-1)?.coin ?? chain.coin;
      const want = chain.spends.at(-1)?.coin ?? chain.coin;
      expect(hex(fieldBytes(ledger.dustCommitment(last)))).toBe(hex(fieldBytes(ledger.dustCommitment(want))));
    });
  });
});
