import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { GROUP_SIZE, groupRootOf, NODE_BYTES } from "../../../../../src/private-sync/merkle/index.js";
import { InPlaceFile } from "../../../../../src/private-sync/tables/files/index.js";
import type { SourcePiece } from "../../../../../src/private-sync/tables/follow/index.js";
import {
  type BuilderStarted,
  InPlacePathsBuilder,
  type InPlacePathsBuilderOptions,
  type InPlaceTreeRows,
} from "../../../../../src/private-sync/tables/module/index.js";
import { fakeHash, hex, naiveRoot, valueAt, ZERO } from "../../../merkle/fake-hash.js";
import { tempFolder } from "../harness.js";
import { StandInLeafRows } from "./in-place-rows.js";
import { countedReads, NO_READ } from "./stand-in-rows.js";

/**
 * The module library's builder of a tree whose leaves are rewritten in place (the Dust generation tree), here for a
 * name `generation-paths`, over stand-in rows and the Merkle library's stand-in hash: its start (an empty folder, a
 * file at the height, a file behind with appends and rewrites after it), the checks that tie its file to the chain, its
 * blocks and the edits each gives the file, and its table's source.
 */

const NAME = "generation-paths";
const folders: { done(): void }[] = [];
afterEach(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

/** The file at `height`: the roots of the full groups, each of its leaves as at that height. */
function expectedFile(rows: StandInLeafRows, height: number): Uint8Array {
  const full = Math.floor(rows.sizes[height]! / GROUP_SIZE);
  const out = new Uint8Array(full * NODE_BYTES);
  for (let g = 0; g < full; g++) out.set(groupRootOf(rows.hash, rows.record(g, height), GROUP_SIZE), g * NODE_BYTES);
  return out;
}

/** `root` and `openRoot` at `height`, by the plain rules. */
function expectedFields(rows: StandInLeafRows, height: number): { root: string; openRoot: string } {
  const size = rows.sizes[height]!;
  const open = Math.floor(size / GROUP_SIZE);
  const filled = size - open * GROUP_SIZE;
  return {
    root: hex(naiveRoot(rows.hash, rows.valuesAt(height))),
    openRoot: hex(filled === 0 ? ZERO : groupRootOf(rows.hash, rows.record(open, height), filled)),
  };
}

async function startAt(rows: InPlaceTreeRows & { hash: StandInLeafRows["hash"]; first: number }, at: string, height: number, options: Partial<InPlacePathsBuilderOptions> = {}) {
  const builder = new InPlacePathsBuilder({ id: "test-generation-paths", name: NAME, hash: () => rows.hash, rows, ...options });
  const started = await builder.start({ module: "mod-dust", height, first: rows.first, genesis: "00".repeat(32), read: NO_READ, reads: countedReads(), folder: at, windowHeights: 20 });
  return { builder, started };
}

async function fileBytes(started: BuilderStarted): Promise<Uint8Array> {
  const file = started.files[NAME]!;
  return file.read(0, file.size);
}

/** The file's record on disk: the height of the last block that changed it, and the slot holding its bytes. */
const recordOnDisk = (at: string): { height: number | null; slot: number } => JSON.parse(readFileSync(join(at, `${NAME}.json`), "utf8"));

/**
 * The tests' chain: an era from height 3 (heights 0 to 2 another era's); groups 0 and 1 fill by height 8, and blocks
 * rewrite leaves of full groups, of the open group, of a leaf appended in the same block, and one leaf twice.
 */
function chain(seed: number): StandInLeafRows {
  const rows = new StandInLeafRows(fakeHash(), seed).earlierEra(3);
  rows.block(100); // 3: 100
  rows.block(100); // 4: 200
  rows.block(100, 5); // 5: 300, closes group 0; a leaf of it rewritten
  rows.block(100, 5, 150); // 6: 400; group 0's leaves rewritten (5 again)
  rows.block(100, 260); // 7: 500; the open group's
  rows.block(100, 10, 300); // 8: 600, closes group 1; leaves of groups 0 and 1
  rows.block(0, 520); // 9: the open group's only
  rows.block(20, 610); // 10: 620; a leaf appended and rewritten in one block
  rows.block(0, 3, 3); // 11: one leaf of group 0 twice
  rows.block(0); // 12: nothing
  return rows;
}

describe("the in-place path builder: a start", () => {
  it("from an empty folder gives every block from the era's first, in ranges of heights, and reaches the stored root; nothing below the era read", async () => {
    const rows = chain(1);
    const at = folder();
    const { builder, started } = await startAt(rows, at, rows.head, { startRangeHeights: 2 });
    expect(hex(await fileBytes(started))).toBe(hex(expectedFile(rows, rows.head)));
    expect(started.fields![NAME]).toEqual(expectedFields(rows, rows.head));
    expect(started.files[NAME]!.stateAt(rows.head)).toBeDefined();
    expect(builder.startReport).toMatchObject({ height: rows.head, size: 620, fileHeight: undefined, blocks: 10, loaded: 0 });
    expect(rows.lowestRead).toBe(rows.first);
    await builder.close();
    // On disk, the last range that changed the file: heights 11 and 12 (a leaf of group 0 rewritten at 11).
    expect(recordOnDisk(at).height).toBe(12);
  });

  it("from a file at the height gives no block; from a file behind, gives the blocks after the file's height, loading a full group's leaves when one is first rewritten", async () => {
    const rows = chain(2);
    const at = folder();
    const first = await startAt(rows, at, 7);
    expect(first.builder.startReport).toMatchObject({ fileHeight: undefined, blocks: 5 });
    await first.builder.close();
    const again = await startAt(rows, at, 7);
    expect(again.builder.startReport).toMatchObject({ fileHeight: 7, blocks: 0, loaded: 0 });
    expect(again.started.fields![NAME]).toEqual(expectedFields(rows, 7));
    await again.builder.close();
    const later = await startAt(rows, at, rows.head);
    // Group 0, full at 7 and restored without its leaves, is loaded at 8 (leaf 10 rewritten); group 1 fills by appends.
    expect(later.builder.startReport).toMatchObject({ fileHeight: 7, blocks: 5, loaded: 1 });
    const whole = await startAt(rows, folder(), rows.head);
    expect(hex(await fileBytes(later.started))).toBe(hex(await fileBytes(whole.started)));
    expect(later.started.fields![NAME]).toEqual(whole.started.fields![NAME]);
    expect(later.started.fields![NAME]).toEqual(expectedFields(rows, rows.head));
    await later.builder.close();
    await whole.builder.close();
  });

  it("refuses a stored root that differs at the start's height, naming both roots", async () => {
    const rows = chain(3);
    rows.forcedRoots.set(rows.head, valueAt(77));
    await expect(startAt(rows, folder(), rows.head)).rejects.toThrow(new RegExp(`the tree brought to height ${rows.head} has the root ${expectedFields(rows, rows.head).root}, and the stored root is ${hex(valueAt(77))}`));
  });

  it("refuses a file of other roots at its height, whole and hashing to its own content hash; and a file one byte of which changed on disk", async () => {
    const rows = chain(4);
    const at = folder();
    const file = await InPlaceFile.open(at, NAME);
    await file.write(8, [{ offset: 0, bytes: Uint8Array.from([...valueAt(1), ...valueAt(2)]) }]);
    await file.close();
    await expect(startAt(rows, at, rows.head)).rejects.toThrow(/the tree restored at height 8 has the root [0-9a-f]{64}, and the stored root is/);
    const other = folder();
    const built = await startAt(rows, other, rows.head);
    await built.builder.close();
    const { slot } = recordOnDisk(other);
    const path = join(other, `${NAME}.${slot}`);
    const bytes = readFileSync(path);
    bytes[40] = bytes[40]! ^ 1;
    writeFileSync(path, bytes);
    await expect(startAt(rows, other, rows.head)).rejects.toThrow(/do not hash to its record's content hash/);
  });

  it("refuses a file holding more roots than the full groups at its height, and one written past the start's height", async () => {
    const rows = chain(5);
    const at = folder();
    const file = await InPlaceFile.open(at, NAME);
    await file.write(5, [{ offset: 0, bytes: new Uint8Array(2 * NODE_BYTES) }]);
    await file.close();
    await expect(startAt(rows, at, rows.head)).rejects.toThrow(/its file holds 2 group roots at height 5, and the tree there has 1 full groups/);
    const later = folder();
    const built = await startAt(rows, later, rows.head);
    await built.builder.close();
    await expect(startAt(rows, later, 9)).rejects.toThrow(/its file was written at height 12, past the start's height 9/);
  });
});

describe("the in-place path builder: a block", () => {
  it("appends, then rewrites in chain order; writes one edit a group closed or a full group's root changed, none otherwise; the same height again changes nothing", async () => {
    const rows = chain(6);
    const at = folder();
    const { builder, started } = await startAt(rows, at, 4);
    const file = started.files[NAME]!;
    const edits: Record<number, number> = {};
    for (let h = 5; h <= rows.head; h++) {
      const result = await builder.block({ height: h, read: NO_READ });
      const { appended, rewritten } = rows.blocks[h]!;
      const changes = result.changes![NAME]!;
      expect(changes.appended!.map(hex), `appended at ${h}`).toEqual(Array.from({ length: appended }, (_, i) => hex(rows.drawn(rows.firstOf(h) + i, 0))));
      expect(changes.rewritten!.map((r) => r.key), `rewritten at ${h}`).toEqual(rewritten);
      expect(changes.rewritten!.every((r) => r.offset === 0 && r.bytes.length === NODE_BYTES)).toBe(true);
      expect(result.fields![NAME], `fields at ${h}`).toEqual(expectedFields(rows, h));
      expect(hex(await file.read(0, file.size)), `the file at ${h}`).toBe(hex(expectedFile(rows, h)));
      edits[h] = builder.blockReport!.edits;
      expect(await builder.block({ height: h, read: NO_READ })).toBe(result);
    }
    // 5: group 0 closed (its rewrite the same edit); 6: group 0's root; 7: the open group's only; 8: group 1 closed and
    // group 0's root; 9: the open group's; 10: appended and rewritten in the open group; 11: group 0's; 12: nothing.
    expect(edits).toEqual({ 5: 1, 6: 1, 7: 0, 8: 2, 9: 0, 10: 0, 11: 1, 12: 0 });
    // The leaf appended and rewritten at 10 ends with its rewritten value; the leaf rewritten twice at 11 with its last.
    expect(hex(rows.valueAt(610, 10))).toBe(hex(rows.drawn(610, 1)));
    expect(hex(rows.valueAt(3, 11))).toBe(hex(rows.drawn(3, 2)));
    expect(builder.blockReport).toMatchObject({ height: 12, loaded: 0 });
    await builder.close();
    // On disk the file is at 11, the last block that changed it.
    expect(recordOnDisk(at).height).toBe(11);
  });

  it("after a restart, a rewrite in a full group not held loads that group's leaves as at the block before, checked against its root", async () => {
    const rows = chain(7);
    const at = folder();
    const built = await startAt(rows, at, 8);
    await built.builder.close();
    const { builder } = await startAt(rows, at, 8);
    expect(builder.tree!.hasRecord(0)).toBe(false);
    for (const h of [9, 10]) await builder.block({ height: h, read: NO_READ });
    expect(builder.blockReport).toMatchObject({ loaded: 0 });
    const result = await builder.block({ height: 11, read: NO_READ });
    expect(builder.blockReport!.loaded).toBe(1);
    expect(builder.blockReport!.hashes).toBeGreaterThanOrEqual(GROUP_SIZE - 1);
    expect(result.fields![NAME]).toEqual(expectedFields(rows, 11));
    expect(builder.tree!.hasRecord(0)).toBe(true);
    expect(builder.tree!.hasRecord(1)).toBe(false);
    await builder.close();
  });

  it("throws at a group's stored leaves that do not hash to its root, a stored root that differs, a rewrite past the size and an append out of order", async () => {
    const rows = chain(8);
    const at = folder();
    await (await startAt(rows, at, 8)).builder.close();
    rows.forcedValues.set("7/0", valueAt(99));
    const restarted = await startAt(rows, at, 8);
    await restarted.builder.block({ height: 9, read: NO_READ });
    await restarted.builder.block({ height: 10, read: NO_READ });
    await expect(restarted.builder.block({ height: 11, read: NO_READ })).rejects.toThrow(/group 0's stored leaves as at height 10 do not hash to its root/);
    await restarted.builder.close();
    rows.forcedValues.clear();

    rows.forcedRoots.set(9, valueAt(5));
    const forced = await startAt(rows, folder(), 8);
    await expect(forced.builder.block({ height: 9, read: NO_READ })).rejects.toThrow(/after block 9 the tree has the root [0-9a-f]{64}, and the stored root is/);
    await forced.builder.close();
    rows.forcedRoots.clear();

    const past: InPlaceTreeRows = {
      tree: (r, h) => rows.tree(r, h),
      appended: (r, f, t) => rows.appended(r, f, t),
      values: (r, range) => rows.values(r, range),
      rewritten: async (r, f, t) => [...(await rows.rewritten(r, f, t)), ...(f === 9 ? [{ height: 9, position: 700, value: valueAt(3) }] : [])],
    };
    const tooFar = await startAt({ ...past, hash: rows.hash, first: rows.first }, folder(), 8);
    await expect(tooFar.builder.block({ height: 9, read: NO_READ })).rejects.toThrow(/block 9 rewrites position 700, past the tree's size 600/);
    await tooFar.builder.close();

    const gap: InPlaceTreeRows = { ...past, rewritten: (r, f, t) => rows.rewritten(r, f, t), appended: async (r, f, t) => (await rows.appended(r, f, t)).map((l) => ({ ...l, position: l.position + 1 })) };
    const outOfOrder = await startAt({ ...gap, hash: rows.hash, first: rows.first }, folder(), 8).catch((e: Error) => e);
    expect((outOfOrder as Error).message).toMatch(/block 3 appends a leaf at position 1, where the tree's next position is 0/);
  });
});

describe("the in-place path builder: the table's source", () => {
  async function collect(pieces: Iterable<SourcePiece> | AsyncIterable<SourcePiece>): Promise<Uint8Array[]> {
    const out: Uint8Array[] = [];
    for await (const piece of pieces) out.push(...piece);
    return out;
  }

  it("counts the stored size at a height, and reads each leaf as at the height asked, in pieces, from the era's first block", async () => {
    const rows = chain(9);
    const reads = countedReads();
    const builder = new InPlacePathsBuilder({ id: "test-generation-paths", name: NAME, hash: () => rows.hash, rows, sourcePiece: 100 });
    const started = await builder.start({ module: "mod-dust", height: rows.head, first: rows.first, genesis: "00".repeat(32), read: NO_READ, reads, folder: folder(), windowHeights: 20 });
    const source = started.sources![NAME]!;
    expect(await source.count(7)).toBe(500);
    expect(await source.count(rows.head)).toBe(620);
    // Leaf 5 before its rewrite (4), at it (5), after its second (6); leaf 610 appended and rewritten at 10.
    for (const [h, first, end] of [
      [4, 0, 200],
      [5, 0, 300],
      [6, 0, 400],
      [8, 250, 600],
      [10, 590, 620],
      [11, 0, 620],
    ] as const) {
      const before = reads.count;
      const got = await collect(source.read(h, first, end));
      expect(got.map(hex), `[${first}, ${end}) at ${h}`).toEqual(Array.from({ length: end - first }, (_, i) => hex(rows.valueAt(first + i, h))));
      expect(reads.count - before, `reads of [${first}, ${end})`).toBe(Math.ceil((end - first) / 100));
    }
    expect(rows.lowestRead).toBe(rows.first);
    rows.hidden.add(333);
    await expect(collect(source.read(rows.head, 300, 400))).rejects.toThrow(/the stored rows give no leaf at position 333 as at height 12/);
    await builder.close();
  });
});
