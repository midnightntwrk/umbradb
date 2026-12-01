import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { FIRST_COIN_CHANGES_NAME, FIRST_COINS_NAME, FirstCoinsBuilder } from "../../../src/features/mod-dust-first-coins/builder.js";
import { AppendOnlyFile, type PublicFile } from "../../../src/private-sync/tables/files/index.js";
import type { BuilderStart, RowRead } from "../../../src/private-sync/tables/module/index.js";
import { NO_READS } from "../../private-sync/tables/module/model.js";
import { FirstCoinChain } from "./chain.js";

/**
 * The builder's files over a stand-in of the stored rows (`./chain.ts`), without a database or a sync module: a start
 * on an empty folder, on files behind, on the two files at different heights, on a change log that is not the chain's;
 * a block with first coins, with updates, with both, with neither, given again; and the failures.
 */

const NO_READ: RowRead = Object.freeze({ height: null, query: async () => [] });
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

let folders: string[] = [];
const folder = (): string => {
  const path = mkdtempSync(join(tmpdir(), "umbradb-first-coins-"));
  folders.push(path);
  return path;
};
afterEach(() => {
  for (const path of folders) rmSync(path, { recursive: true, force: true });
  folders = [];
});

const startOf = (chain: FirstCoinChain, height: number, path: string): BuilderStart => ({
  module: "mod-dust",
  height,
  first: chain.era,
  genesis: "ab".repeat(32),
  read: NO_READ,
  reads: NO_READS,
  folder: path,
  windowHeights: 20,
});

/** A chain whose era begins at 3: blocks 3 to 40 drawn, with a block of each kind at 41 to 44. */
function chainOf(stream = "first coins builder"): FirstCoinChain {
  const chain = new FirstCoinChain(stream, 3);
  chain.grow(38);
  chain.add({ coins: 2 }, { coins: 0, spends: [1, 4] }, { coins: 3, spends: [2] }, { coins: 0 });
  return chain;
}

async function bytesOf(file: PublicFile): Promise<Uint8Array> {
  return file.snapshot().read(0, file.size);
}

async function expectFiles(builder: { files: Record<string, PublicFile> }, chain: FirstCoinChain, height: number): Promise<void> {
  expect(hex(await bytesOf(builder.files[FIRST_COINS_NAME]!)), `the map at ${height}`).toBe(hex(chain.mapAt(height)));
  expect(hex(await bytesOf(builder.files[FIRST_COIN_CHANGES_NAME]!)), `the change log at ${height}`).toBe(hex(chain.changesAt(height)));
}

describe("the first-coins builder's start", () => {
  it("on an empty folder brings both files to the start's height from the era's first block, and counts the date map's column", async () => {
    const chain = chainOf();
    const builder = new FirstCoinsBuilder({ rows: chain, pieceBytes: 16, rangeHeights: 7 });
    const path = folder();
    const started = await builder.start(startOf(chain, 30, path));
    await expectFiles({ files: started.files as Record<string, PublicFile> }, chain, 30);
    expect(started.files[FIRST_COINS_NAME]!.height).toBe(30);
    expect(started.files[FIRST_COIN_CHANGES_NAME]!.height).toBe(30);
    expect(Object.keys(started.sources ?? {})).toEqual([FIRST_COINS_NAME]);
    expect(await started.entriesBefore!(FIRST_COINS_NAME, 3, NO_READ)).toBe(0);
    expect(await started.entriesBefore!(FIRST_COINS_NAME, 20, NO_READ)).toBe(chain.count(19));
    await expect(started.entriesBefore!(FIRST_COINS_NAME, 2, NO_READ)).rejects.toThrow(/before the era's first block/);
    await expect(started.entriesBefore!("spends", 20, NO_READ)).rejects.toThrow(/no date-map column spends/);
    await builder.close();
  });

  it("on files behind brings each from its own height; a crash between the two files' appends leaves them at different heights", async () => {
    const chain = chainOf();
    const path = folder();
    const first = new FirstCoinsBuilder({ rows: chain });
    await first.start(startOf(chain, 12, path));
    await first.close();
    // The map alone moved on to 25, as if a crash came between the two files' appends.
    const map = await AppendOnlyFile.open(path, FIRST_COINS_NAME);
    await map.append(25, chain.mapAt(25).subarray(map.size));
    await map.close();
    const second = new FirstCoinsBuilder({ rows: chain, pieceBytes: 8, rangeHeights: 5 });
    const started = await second.start(startOf(chain, 33, path));
    await expectFiles({ files: started.files as Record<string, PublicFile> }, chain, 33);
    for (let h = 34; h <= chain.head; h++) await second.block({ height: h, read: NO_READ });
    await expectFiles({ files: started.files as Record<string, PublicFile> }, chain, chain.head);
    await second.close();
    // A restart at the head reads again only the blocks after the last one that changed a file, in one range.
    const third = new FirstCoinsBuilder({ rows: chain });
    const before = chain.reads.firstCoins;
    const again = await third.start(startOf(chain, chain.head, path));
    expect(chain.reads.firstCoins - before).toBe(1);
    await expectFiles({ files: again.files as Record<string, PublicFile> }, chain, chain.head);
    await third.close();
  });

  it("refuses a change log whose last entries are not the updates of the block at its height, and a damaged map", async () => {
    const chain = chainOf();
    const path = folder();
    const first = new FirstCoinsBuilder({ rows: chain });
    await first.start(startOf(chain, 20, path));
    await first.close();
    const log = await AppendOnlyFile.open(path, FIRST_COIN_CHANGES_NAME);
    await log.append(21, Uint8Array.of(9, 0, 0, 0, 1, 2, 3, 4));
    await log.close();
    await expect(new FirstCoinsBuilder({ rows: chain }).start(startOf(chain, 25, path))).rejects.toThrow(/first-coins-changes/);
    const other = folder();
    const map = await AppendOnlyFile.open(other, FIRST_COINS_NAME);
    await map.append(10, Uint8Array.of(1, 2, 3));
    await map.close();
    await expect(new FirstCoinsBuilder({ rows: chain }).start(startOf(chain, 25, other))).rejects.toThrow(/not whole entries/);
  });

  it("refuses a map whose entries are not the tree's at its height, and a height above the start's", async () => {
    const chain = chainOf();
    const path = folder();
    const first = new FirstCoinsBuilder({ rows: chain });
    await first.start(startOf(chain, 20, path));
    await first.close();
    await expect(new FirstCoinsBuilder({ rows: chain }).start(startOf(chain, 15, path))).rejects.toThrow(/outside the era's blocks/);
    const height = [...Array(21).keys()].reverse().find((h) => chain.coins.some((c) => c.height === h))!;
    chain.forcedSizes.set(height, chain.sizes[height]! + 1);
    await expect(new FirstCoinsBuilder({ rows: chain }).start(startOf(chain, 25, path))).rejects.toThrow(/generation tree holds/);
  });
});

describe("a block of the first-coins builder", () => {
  async function startedAt(chain: FirstCoinChain, height: number) {
    const builder = new FirstCoinsBuilder({ rows: chain });
    const started = await builder.start(startOf(chain, height, folder()));
    return { builder, files: started.files as Record<string, PublicFile> };
  }

  it("appends one map entry and one record a first coin, one change entry and one rewrite of bytes 60 to 63 an update", async () => {
    const chain = chainOf();
    const { builder, files } = await startedAt(chain, 40);
    const coins = await builder.block({ height: 41, read: NO_READ });
    expect(hex(coins.message![FIRST_COINS_NAME]!)).toBe(hex(chain.mapAt(41).subarray(chain.count(40) * 4)));
    expect(coins.message![FIRST_COIN_CHANGES_NAME]!.length).toBe(0);
    expect(coins.changes![FIRST_COINS_NAME]!.appended!.map(hex)).toEqual([chain.count(40), chain.count(40) + 1].map((i) => hex(chain.recordAt(i, 41))));
    expect(coins.changes![FIRST_COINS_NAME]!.rewritten).toEqual([]);
    const spends = await builder.block({ height: 42, read: NO_READ });
    expect(spends.message![FIRST_COINS_NAME]!.length).toBe(0);
    expect(hex(spends.message![FIRST_COIN_CHANGES_NAME]!)).toBe(hex(chain.changesAt(42).subarray(chain.changesAt(41).length)));
    expect(spends.changes![FIRST_COINS_NAME]!.appended).toEqual([]);
    expect(spends.changes![FIRST_COINS_NAME]!.rewritten!.map((r) => [r.key, r.offset, hex(r.bytes)])).toEqual(
      [1, 4].map((i) => [i, 60, hex(chain.recordAt(i, 42).subarray(60))]),
    );
    const both = await builder.block({ height: 43, read: NO_READ });
    expect(both.changes![FIRST_COINS_NAME]!.appended!.length).toBe(3);
    expect(both.changes![FIRST_COINS_NAME]!.rewritten!.map((r) => r.key)).toEqual([2]);
    await expectFiles({ files }, chain, 43);
    await builder.close();
  });

  it("with neither gives no change to the table, empty messages, and leaves both files' bytes and content hashes as they were", async () => {
    const chain = chainOf();
    const { builder, files } = await startedAt(chain, 43);
    const contentHashes = [files[FIRST_COINS_NAME]!.contentHash, files[FIRST_COIN_CHANGES_NAME]!.contentHash];
    const sizes = [files[FIRST_COINS_NAME]!.size, files[FIRST_COIN_CHANGES_NAME]!.size];
    const none = await builder.block({ height: 44, read: NO_READ });
    expect(none.changes).toBeUndefined();
    expect([none.message![FIRST_COINS_NAME]!.length, none.message![FIRST_COIN_CHANGES_NAME]!.length]).toEqual([0, 0]);
    expect([files[FIRST_COINS_NAME]!.contentHash, files[FIRST_COIN_CHANGES_NAME]!.contentHash]).toEqual(contentHashes);
    expect([files[FIRST_COINS_NAME]!.size, files[FIRST_COIN_CHANGES_NAME]!.size]).toEqual(sizes);
    expect([files[FIRST_COINS_NAME]!.height, files[FIRST_COIN_CHANGES_NAME]!.height]).toEqual([44, 44]);
    await builder.close();
  });

  it("given again, writes nothing and gives the same changes and message", async () => {
    const chain = chainOf();
    const { builder, files } = await startedAt(chain, 42);
    const once = await builder.block({ height: 43, read: NO_READ });
    const contentHashes = [files[FIRST_COINS_NAME]!.contentHash, files[FIRST_COIN_CHANGES_NAME]!.contentHash];
    const twice = await builder.block({ height: 43, read: NO_READ });
    expect(twice).toEqual(once);
    expect([files[FIRST_COINS_NAME]!.contentHash, files[FIRST_COIN_CHANGES_NAME]!.contentHash]).toEqual(contentHashes);
    await builder.close();
  });

  it("throws for an index out of order, a count that is not the tree's, an update of an index the era does not have, and a value past its field", async () => {
    const outOfOrder = chainOf("out of order");
    outOfOrder.forcedIndexes.set(outOfOrder.count(40), outOfOrder.count(40) + 1);
    const a = await startedAt(outOfOrder, 40);
    await expect(a.builder.block({ height: 41, read: NO_READ })).rejects.toThrow(/has generation index .* where the map's next entry is/);
    await a.builder.close();

    const count = chainOf("count");
    count.forcedSizes.set(41, count.sizes[41]! + 1);
    const b = await startedAt(count, 40);
    await expect(b.builder.block({ height: 41, read: NO_READ })).rejects.toThrow(/generation tree holds/);
    await b.builder.close();

    const unknown = chainOf("unknown index");
    unknown.nightSpends.push({ height: 44, index: unknown.count(44) + 3, spentTime: unknown.timeOf(44) });
    const c = await startedAt(unknown, 43);
    await expect(c.builder.block({ height: 44, read: NO_READ })).rejects.toThrow(/era has .* first coins after that block/);
    await c.builder.close();

    const value = chainOf("value");
    value.forcedValues.set(value.count(40), { nightValue: 2n ** 64n });
    const d = await startedAt(value, 40);
    await expect(d.builder.block({ height: 41, read: NO_READ })).rejects.toThrow(/first coin \d+: the Night value/);
    await d.builder.close();
  });

  it("takes a block of 150,000 first coins at a start and at a block, in pieces", async () => {
    const chain = new FirstCoinChain("first coins many", 1);
    chain.add({ coins: 150_000 }, { coins: 0 }, { coins: 150_000, spends: [3, 149_999] });
    const builder = new FirstCoinsBuilder({ rows: chain, pieceBytes: 100_000 });
    const started = await builder.start(startOf(chain, 1, folder()));
    const files = started.files as Record<string, PublicFile>;
    await builder.block({ height: 2, read: NO_READ });
    const many = await builder.block({ height: 3, read: NO_READ });
    expect(many.changes![FIRST_COINS_NAME]!.appended!.length).toBe(150_000);
    expect(many.message![FIRST_COINS_NAME]!.length).toBe(600_000);
    await expectFiles({ files }, chain, 3);
    await builder.close();
  });

  it("refuses a block before its start, and a second start", async () => {
    const chain = chainOf();
    const builder = new FirstCoinsBuilder({ rows: chain });
    await expect(builder.block({ height: 5, read: NO_READ })).rejects.toThrow(/not started/);
    await builder.start(startOf(chain, 10, folder()));
    await expect(builder.start(startOf(chain, 10, folder()))).rejects.toThrow(/started already/);
    await builder.close();
    expect(() => new FirstCoinsBuilder({ pieceBytes: 0 })).toThrow(/1 or more/);
  });
});
