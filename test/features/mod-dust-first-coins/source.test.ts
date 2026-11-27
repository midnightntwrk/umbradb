import { describe, expect, it } from "vitest";

import { firstCoinRecords, firstCoinSource } from "../../../src/features/mod-dust-first-coins/source.js";
import type { ReadSource, RowRead } from "../../../src/private-sync/tables/module/index.js";
import { FirstCoinChain } from "./chain.js";

/**
 * The first-coin table's source (`src/features/mod-dust-first-coins/source.ts`) over a stand-in of the stored rows:
 * `count`, ranges before, across and after a Night spent, at heights on both sides of it, a coin created and spent in
 * one block, a missing index, the era's bound, and the reads it opens.
 */

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** Reads outside the steps, counted. */
function countedReads(): ReadSource & { count: number } {
  const read: RowRead = Object.freeze({ height: null, query: async () => [] });
  const reads = {
    count: 0,
    read: async <T>(body: (r: RowRead) => Promise<T>): Promise<T> => {
      reads.count++;
      return body(read);
    },
  };
  return reads;
}

async function all(source: ReturnType<typeof firstCoinSource>, height: number, first: number, end: number): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for await (const piece of source.read(height, first, end) as AsyncIterable<readonly Uint8Array[]>) out.push(...piece);
  return out;
}

/** The first index the chain has not spent. */
const unspent = (chain: FirstCoinChain): number => chain.coins.findIndex((c) => !chain.nightSpends.some((u) => u.index === c.index));

/** A chain whose era begins at 2: 30 blocks drawn, then a coin created and spent in one block, then an unspent one spent, then an empty block. */
function chainOf(): FirstCoinChain {
  const chain = new FirstCoinChain("first coins source", 2);
  chain.grow(30);
  chain.add({ coins: 2, spends: [chain.coins.length] });
  chain.add({ coins: 1, spends: [unspent(chain)] }, { coins: 0 });
  return chain;
}

describe("the first-coin table's source", () => {
  it("counts the era's first coins at a height: the generation tree's size", async () => {
    const chain = chainOf();
    const source = firstCoinSource(chain, countedReads(), chain.era);
    for (const h of [2, 10, 31, chain.head]) expect(await source.count(h)).toBe(chain.count(h));
    await expect(Promise.resolve().then(() => source.count(1))).rejects.toThrow(/below the era's first block/);
  });

  it("gives the records of a range as they were at the height asked, before and after a Night is spent", async () => {
    const chain = chainOf();
    const reads = countedReads();
    const source = firstCoinSource(chain, reads, chain.era, 4);
    const spentAt = chain.head - 1;
    const key = chain.nightSpends.find((u) => u.height === spentAt)!.index;
    for (const height of [spentAt - 1, spentAt, chain.head]) {
      const count = chain.count(height);
      for (const [first, end] of [
        [0, 5],
        [3, 9],
        [key, key + 1],
        [6, count],
        [0, count],
      ] as const) {
        const got = await all(source, height, first, end);
        expect(got.map(hex), `[${first}, ${end}) at ${height}`).toEqual(chain.recordsAt(height).slice(first, end).map(hex));
      }
    }
    // The record spent at that block is unspent before that block and spent from it on.
    expect(Buffer.from((await all(source, spentAt - 1, key, key + 1))[0]!).readUInt32LE(60)).toBe(0xffff_ffff);
    expect(Buffer.from((await all(source, spentAt, key, key + 1))[0]!).readUInt32LE(60)).toBe(Number(chain.timeOf(spentAt) - 946_684_800n));
    // One short read of its own a piece.
    expect(reads.count).toBe(chain.reads.records + chain.reads.treeSize);
    expect(chain.recordReads.every((r) => r.era === chain.era && r.end - r.first <= 4)).toBe(true);
  });

  it("gives a coin created and spent in one block as spent at that block", async () => {
    const chain = chainOf();
    const source = firstCoinSource(chain, countedReads(), chain.era);
    const created = chain.coins.find((c) => chain.nightSpends.some((u) => u.index === c.index && u.height === c.height))!;
    const [record] = await all(source, created.height, created.index, created.index + 1);
    expect(hex(record!)).toBe(hex(chain.recordAt(created.index, created.height)));
    expect(Buffer.from(record!).readUInt32LE(60)).toBe(Number(chain.timeOf(created.height) - 946_684_800n));
  });

  it("throws for a missing index, an index out of order, a value past its field, a range past the count, and a height below the era", async () => {
    const chain = chainOf();
    const source = firstCoinSource(chain, countedReads(), chain.era);
    chain.hidden.add(4);
    await expect(all(source, 20, 0, 8)).rejects.toThrow(/index 5 where 4 is next/);
    chain.hidden.clear();
    await expect(all(source, 20, 0, chain.count(20) + 1)).rejects.toThrow(/no first coin of index/);
    chain.forcedIndexes.set(3, 30);
    await expect(all(source, 20, 0, 8)).rejects.toThrow(/where 3 is next/);
    chain.forcedIndexes.clear();
    chain.forcedValues.set(2, { initialValue: 2n ** 96n });
    await expect(all(source, 20, 0, 8)).rejects.toThrow(/first coin 2: the initial value/);
    chain.forcedValues.clear();
    await expect(all(source, 1, 0, 1)).rejects.toThrow(/below the era's first block/);
    await expect(all(source, 20, 3, 2)).rejects.toThrow(/no records/);
    expect(await all(source, 20, 3, 3)).toEqual([]);
  });

  it("reads only rows of the era: a read bounded below by its first block", async () => {
    const chain = chainOf();
    const pieces: Uint8Array[][] = [];
    for await (const piece of firstCoinRecords(chain, async () => [], { era: chain.era, height: chain.head, first: 0, end: chain.count(chain.head), piece: 1000 })) pieces.push(piece);
    expect(pieces.length).toBe(1);
    expect(chain.recordReads.at(-1)).toEqual({ era: chain.era, height: chain.head, first: 0, end: chain.count(chain.head) });
  });
});
