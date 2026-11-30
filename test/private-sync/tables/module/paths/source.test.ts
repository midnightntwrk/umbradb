import { afterEach, describe, expect, it } from "vitest";

import type { RecordSource } from "../../../../../src/private-sync/tables/follow/index.js";
import { PathsBuilder } from "../../../../../src/private-sync/tables/module/index.js";
import { fakeHash, hex } from "../../../merkle/fake-hash.js";
import { tempFolder } from "../harness.js";
import { countedReads, NO_READ, StandInRows } from "./stand-in-rows.js";

/**
 * The source of a path builder's table, here for a name `paths`: the tree's size at a height, and the commitments of a
 * range of positions as at a height, read from the stored rows in pieces, each piece its own read.
 */

const folders: { done(): void }[] = [];
afterEach(() => {
  for (const f of folders.splice(0)) f.done();
});

async function sourceOf(rows: StandInRows, height: number, sourcePiece?: number): Promise<{ source: RecordSource; reads: ReturnType<typeof countedReads>; close(): Promise<void> }> {
  const f = tempFolder();
  folders.push(f);
  const builder = new PathsBuilder({ id: "test-paths", name: "paths", hash: () => rows.hash, rows, ...(sourcePiece === undefined ? {} : { sourcePiece }) });
  const reads = countedReads();
  const started = await builder.start({ module: "mod-shielded", height, first: 0, genesis: "00".repeat(32), read: NO_READ, reads, folder: f.path, windowHeights: 20 });
  return { source: started.sources!.paths!, reads, close: () => builder.close() };
}

async function readAll(source: RecordSource, height: number, first: number, end: number): Promise<{ items: string[]; pieces: number[] }> {
  const items: string[] = [];
  const pieces: number[] = [];
  for await (const piece of source.read(height, first, end)) {
    pieces.push(piece.length);
    items.push(...piece.map(hex));
  }
  return { items, pieces };
}

const expected = (rows: StandInRows, first: number, end: number): string[] => Array.from({ length: end - first }, (_, i) => hex(rows.commitment(first + i)));

describe("the source of the paths table", () => {
  const rows = new StandInRows(fakeHash(), 7);
  rows.add(0);
  const middle = rows.growTo(700, 23);
  const head = rows.growTo(1_500, 41);

  it("counts the tree's positions at a height, each count one read", async () => {
    const { source, reads, close } = await sourceOf(rows, head);
    for (const h of [0, 1, middle, head]) {
      const before = reads.count;
      expect(await source.count(h)).toBe(rows.sizes[h]);
      expect(reads.count).toBe(before + 1);
    }
    await close();
  });

  it("reads a range inside a group, over several groups in pieces of its own reads, and at a height below the latest", async () => {
    const { source, reads, close } = await sourceOf(rows, head, 256);
    let before = reads.count;
    expect(await readAll(source, head, 10, 20)).toEqual({ items: expected(rows, 10, 20), pieces: [10] });
    expect(reads.count).toBe(before + 1);
    before = reads.count;
    const over = await readAll(source, head, 100, 900);
    expect(over.items).toEqual(expected(rows, 100, 900));
    expect(over.pieces).toEqual([256, 256, 256, 32]);
    expect(reads.count).toBe(before + 4);
    const below = rows.sizes[middle]!;
    expect((await readAll(source, middle, 0, below)).items).toEqual(expected(rows, 0, below));
    // A height's tree holds no position past its size.
    await expect(readAll(source, middle, below - 5, below + 1)).rejects.toThrow(/does not hold position/);
    await close();
  });

  it("finds a range's blocks by a binary search over the heights: a few reads of the stored sizes a piece", async () => {
    const { source, close } = await sourceOf(rows, head);
    const before = rows.treeReads;
    const outputs = rows.outputReads;
    await readAll(source, head, 1_000, 1_200);
    // Two searches over the heights (log2 of the heights each, and a check of the height's size), one read of outputs.
    const steps = Math.ceil(Math.log2(head + 1));
    expect(rows.treeReads - before).toBeLessThanOrEqual(2 * (steps + 1));
    expect(rows.outputReads - outputs).toBe(1);
    await close();
  });

  it("refuses rows with a gap in their tree positions", async () => {
    const gap = new StandInRows(fakeHash(), 8);
    gap.add(0, 40, 40, 40);
    const { source, close } = await sourceOf(gap, 3);
    gap.forcedPositions.set(50, 51);
    await expect(readAll(source, 3, 30, 70)).rejects.toThrow(/give position 51 at height 2, where position 50 comes next/);
    await close();
  });
});
