import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SpendsBuilder, spendsMessage } from "../../../src/features/mod-dust-spends/builder.js";
import { AppendOnlyFile, type PublicFile, RewrittenTailFile } from "../../../src/private-sync/tables/files/index.js";
import { decodeSpendChunk, decodeSpendChunks, SPEND_CHUNK_ENTRIES, spendChunkEntry, spendIndexEntry } from "../../../src/private-sync/tables/index.js";
import type { BuilderStart, BuilderStarted } from "../../../src/private-sync/tables/module/index.js";
import { type Damage, damaged, entryOfRow, filesAfter, GeneratedDust, type StoredDust, standInRead } from "./stored-spends.js";

/**
 * `mod-dust-spends`' builder alone, over a stand-in read of generated stored rows: its start on an empty folder, on
 * files behind the chain, on an index behind its file, on a damaged tail and on counts that are not the chain's; and
 * each block, with spends, without, filling a chunk exactly, closing one and opening the next, closing two, given
 * again; and its failures. The files are compared with the ones computed from the rows.
 */

const FIRST = 5;
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const folders: string[] = [];
afterEach(() => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});
const folder = (): string => {
  const f = mkdtempSync(join(tmpdir(), "umbradb-dust-spends-"));
  folders.push(f);
  return f;
};

function startOf(chain: StoredDust, dir: string, height: number, asked?: { rows: number; lowest: number }): BuilderStart {
  const read = standInRead(chain, asked);
  return { module: "mod-dust", height, first: chain.first, genesis: "00".repeat(32), read, reads: { read: (body) => body(read) }, folder: dir, windowHeights: 4 };
}

const bytesOf = async (file: PublicFile): Promise<Uint8Array> => file.read(0, file.size);

/** Checks both files against the ones the rows give after `height`. */
async function expectFiles(started: BuilderStarted, chain: StoredDust, height: number): Promise<void> {
  const want = filesAfter(chain, height);
  const spends = started.files.spends as RewrittenTailFile;
  expect(hex(await bytesOf(spends)), `spends at ${height}`).toBe(hex(want.spends));
  expect(spends.mark, `the mark at ${height}`).toBe(want.mark);
  expect(hex(await bytesOf(started.files["spends-chunks"]!)), `spends-chunks at ${height}`).toBe(hex(want.index));
}

/** The heights each file's record names on disk. */
const recordHeights = (dir: string): [number | null, number | null] => [
  JSON.parse(readFileSync(join(dir, "spends.json"), "utf8")).height,
  JSON.parse(readFileSync(join(dir, "spends-chunks.json"), "utf8")).height,
];

/** A chain whose chunks fill at chosen blocks (see each height's comment). */
function boundaries(stream: string, more: Map<number, number> = new Map()): GeneratedDust {
  const spendsAt = new Map<number, number>([
    [FIRST, 0], // nothing at the era's first block
    [6, 4000],
    [7, 96], // fills chunk 0 exactly: the mark moves, no index entry
    [8, 0], // nothing
    [9, 1], // opens chunk 1: its index entry
    [10, 8191], // fills chunk 1 and chunk 2: two chunks closed, none opened
    [11, 4097], // closes chunk 3 and opens chunk 4
    ...more,
  ]);
  return new GeneratedDust(stream, { first: FIRST, head: 16, spendsAt, strayBelow: true });
}

describe("mod-dust-spends' builder: a start", () => {
  it("on an empty folder at the era's first block: empty files, 0 entries, nothing on disk", async () => {
    const chain = boundaries("empty start");
    const dir = folder();
    const builder = new SpendsBuilder();
    const asked = { rows: 0, lowest: Number.POSITIVE_INFINITY };
    const started = await builder.start(startOf(chain, dir, FIRST, asked));
    expect(started.fields).toEqual({ spends: { entries: 0 } });
    expect([started.files.spends!.size, started.files["spends-chunks"]!.size, started.files.spends!.height]).toEqual([0, 0, FIRST]);
    expect(asked.lowest).toBe(FIRST);
    expect(await started.entriesBefore!("spends", FIRST, standInRead(chain))).toBe(0);
    expect(await started.entriesBefore!("spends", 7, standInRead(chain))).toBe(4000);
    await builder.close();
  });

  it("brings the files to a later height in pieces, one write a piece at its last block, and never reads below the era", async () => {
    const chain = boundaries("pieces");
    const dir = folder();
    const builder = new SpendsBuilder({ pieceBytes: 1, rangeHeights: 3 });
    const asked = { rows: 0, lowest: Number.POSITIVE_INFINITY };
    const started = await builder.start(startOf(chain, dir, 12, asked));
    await expectFiles(started, chain, 12);
    expect(started.fields).toEqual({ spends: { entries: filesAfter(chain, 12).entries } });
    expect(asked.lowest).toBe(FIRST);
    // The last piece ends at the last block with spends; a block after it adds nothing and writes nothing.
    const lastWithSpends = Math.max(...Array.from({ length: 12 - FIRST + 1 }, (_, i) => FIRST + i).filter((h) => chain.rowsAt(h).length > 0));
    expect(recordHeights(dir)[0]).toBe(lastWithSpends);
    await builder.close();
    // One piece for everything: the same bytes.
    const whole = new SpendsBuilder();
    const dir2 = folder();
    const again = await whole.start(startOf(chain, dir2, 12));
    await expectFiles(again, chain, 12);
    await whole.close();
  });

  it("goes on from files behind the chain, and from an index behind its file", async () => {
    const chain = boundaries("behind");
    const dir = folder();
    const one = new SpendsBuilder();
    await one.start(startOf(chain, dir, 9));
    await one.close();
    // The index as it was at 9 (one entry), kept aside; the files then go on to 11, which opens chunks.
    const keep = folder();
    for (const f of ["spends-chunks", "spends-chunks.json"]) copyFileSync(join(dir, f), join(keep, f));
    const two = new SpendsBuilder();
    const behind = await two.start(startOf(chain, dir, 11));
    await expectFiles(behind, chain, 11);
    await two.close();
    // A stop between the two files' writes: the spend file at 11, its index as at 9.
    for (const f of ["spends-chunks", "spends-chunks.json"]) copyFileSync(join(keep, f), join(dir, f));
    expect(recordHeights(dir)).toEqual([11, 9]);
    const three = new SpendsBuilder();
    const caught = await three.start(startOf(chain, dir, 14));
    await expectFiles(caught, chain, 14);
    await three.close();
  });

  it("fails on a tail that is not one chunk, a count that is not the chain's, and an index longer than the file's chunks", async () => {
    const chain = boundaries("failures");
    // A tail written whole, its record right, that does not decode.
    const tailDir = folder();
    const file = await RewrittenTailFile.open(tailDir, "spends");
    await file.rewriteTail(6, Uint8Array.of(1, 2, 3));
    await file.close();
    await expect(new SpendsBuilder().start(startOf(chain, tailDir, 8))).rejects.toThrow(/tail is not one chunk/);
    // Files written at 9; the chain then says one spend more at 9.
    const dir = folder();
    const builder = new SpendsBuilder();
    await builder.start(startOf(chain, dir, 9));
    await builder.close();
    await expect(new SpendsBuilder().start(startOf(damaged(chain, { wrongCount: 9 }), dir, 10))).rejects.toThrow(/file\/spends' tail holds entries 4096 to 4096, and the chain's 4098 spends/);
    // An index with a start more than the file's chunks, written at the spend file's height.
    const mark = filesAfter(chain, 9).mark;
    for (const f of ["spends-chunks", "spends-chunks.json"]) rmSync(join(dir, f));
    const index = await AppendOnlyFile.open(dir, "spends-chunks");
    await index.append(9, Buffer.concat([spendIndexEntry(0), spendIndexEntry(mark), spendIndexEntry(999_999)]));
    await index.close();
    await expect(new SpendsBuilder().start(startOf(chain, dir, 10))).rejects.toThrow(/holds 3 chunk starts/);
  });

  it("refuses a file whose bytes no longer hash to its record, and leaves it as it was", async () => {
    const chain = boundaries("damaged bytes");
    const dir = folder();
    const builder = new SpendsBuilder();
    await builder.start(startOf(chain, dir, 9));
    await builder.close();
    const path = join(dir, "spends");
    const bytes = readFileSync(path);
    bytes[100] = bytes[100]! ^ 1;
    writeFileSync(path, bytes);
    await expect(new SpendsBuilder().start(startOf(chain, dir, 10))).rejects.toThrow(/do not hash to its record's content hash/);
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });
});

describe("mod-dust-spends' builder: a block", () => {
  it("adds each block's spends at its chunk boundaries, writes nothing for a block without one, and gives the topic the block's entries alone", async () => {
    const chain = boundaries("blocks");
    const dir = folder();
    const builder = new SpendsBuilder();
    const started = await builder.start(startOf(chain, dir, FIRST));
    const spends = started.files.spends as RewrittenTailFile;
    const index = started.files["spends-chunks"]!;
    let before = 0;
    for (let h = FIRST + 1; h <= 16; h++) {
      const contentHashes = [spends.contentHash, index.contentHash];
      const disk = recordHeights(dir);
      const result = await builder.block({ height: h, read: standInRead(chain) });
      await expectFiles(started, chain, h);
      const rows = chain.rowsAt(h);
      const want = filesAfter(chain, h);
      expect(result.fields, `fields at ${h}`).toEqual({ spends: { entries: want.entries } });
      // The message: one chunk of the block's entries alone (several for more than 4,096), nothing without a spend.
      const message = result.message!.spends!;
      if (rows.length === 0) {
        expect(message.length, `message at ${h}`).toBe(0);
        expect([spends.contentHash, index.contentHash]).toEqual(contentHashes);
        expect(recordHeights(dir), `nothing written at ${h}`).toEqual(disk);
      } else {
        const chunks = decodeSpendChunks(message);
        expect(chunks.map((c) => [c.first, c.firstHeight])[0]).toEqual([before, h]);
        const entries = chunks.flatMap((c) => Array.from({ length: c.count }, (_, i) => spendChunkEntry(c, i)));
        expect(entries).toEqual(rows.map(entryOfRow));
      }
      expect(await started.entriesBefore!("spends", h, standInRead(chain))).toBe(before);
      before = want.entries;
    }
    // At 7 chunk 0 filled exactly: the index had 1 entry and kept it; at 9 it grew to 2; at 10 two closed (3 entries);
    // at 11 chunk 3 closed and chunk 4 opened.
    expect(filesAfter(chain, 7).index.length).toBe(8);
    expect(filesAfter(chain, 9).index.length).toBe(16);
    expect(filesAfter(chain, 10).index.length).toBe(24);
    expect(filesAfter(chain, 11).index.length).toBe(40);
    expect(filesAfter(chain, 10).mark).toBe(filesAfter(chain, 10).spends.length);
    await builder.close();
  });

  it("changes nothing for a block the files hold already, and gives the same values", async () => {
    const chain = boundaries("again");
    const dir = folder();
    const builder = new SpendsBuilder();
    const started = await builder.start(startOf(chain, dir, 10));
    const first = await builder.block({ height: 11, read: standInRead(chain) });
    const contentHash = started.files.spends!.contentHash;
    const again = await builder.block({ height: 11, read: standInRead(chain) });
    expect(hex(again.message!.spends!)).toBe(hex(first.message!.spends!));
    expect(again.fields).toEqual(first.fields);
    expect(started.files.spends!.contentHash).toBe(contentHash);
    await builder.close();
  });

  it.each<[string, Damage, RegExp]>([
    ["a position that does not rise", { samePosition: 12 }, /position \d+, not above the file's last/],
    ["a count that is not the chain's", { wrongCount: 12 }, /block 12 brings file\/spends to \d+ entries, and the chain's Dust trees give \d+/],
  ])("throws for %s, and writes nothing", async (_, damage, reason) => {
    const chain = boundaries("throws", new Map([[12, 3]]));
    const dir = folder();
    const builder = new SpendsBuilder();
    const started = await builder.start(startOf(chain, dir, 11));
    const contentHash = started.files.spends!.contentHash;
    await expect(builder.block({ height: 12, read: standInRead(damaged(chain, damage)) })).rejects.toThrow(reason);
    expect(started.files.spends!.contentHash).toBe(contentHash);
    await builder.close();
  });

  it("gives a block of more than 4,096 spends to the topic as chunks one after another", () => {
    const chain = boundaries("large message");
    const rows = chain.rowsAt(10);
    const message = spendsMessage(4097, 10, rows.map(entryOfRow));
    const chunks = decodeSpendChunks(message);
    expect(chunks.map((c) => [c.first, c.count])).toEqual([
      [4097, SPEND_CHUNK_ENTRIES],
      [4097 + SPEND_CHUNK_ENTRIES, rows.length - SPEND_CHUNK_ENTRIES],
    ]);
    expect(decodeSpendChunk(spendsMessage(3, 9, chain.rowsAt(9).map(entryOfRow))).first).toBe(3);
  });
});
