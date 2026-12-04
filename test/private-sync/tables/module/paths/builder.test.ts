import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GROUP_SIZE, GroupedTree, groupRootOf, NODE_BYTES, type TreeHash } from "../../../../../src/private-sync/merkle/index.js";
import { AppendOnlyFile } from "../../../../../src/private-sync/tables/files/index.js";
import { type BuilderStarted, PathsBuilder, type PathsBuilderOptions } from "../../../../../src/private-sync/tables/module/index.js";
import { fakeHash, hex, naiveRoot, ZERO } from "../../../merkle/fake-hash.js";
import { tempFolder } from "../harness.js";
import { countedReads, NO_READ, StandInRows } from "./stand-in-rows.js";

/**
 * The module library's builder of a tree's paths, here for a name `paths`, over stand-in rows and the Merkle library's
 * stand-in hash: its start (an empty folder, a file at the height, a file behind, a stop in the middle), the checks
 * that tie its file to the chain, and its blocks.
 */

const folders: { done(): void }[] = [];
afterEach(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

const GENESIS = "00".repeat(32);

/** The file's bytes the chain gives at a tree of `size` positions: the roots of its full groups. */
function expectedFile(rows: StandInRows, size: number): Uint8Array {
  const full = Math.floor(size / GROUP_SIZE);
  const out = new Uint8Array(full * NODE_BYTES);
  for (let g = 0; g < full; g++) out.set(groupRootOf(rows.hash, rows.record(g, size), GROUP_SIZE), g * NODE_BYTES);
  return out;
}

/** `root` and `openRoot` of a tree of `size` positions, by the plain rules. */
function expectedFields(rows: StandInRows, size: number): { root: string; openRoot: string } {
  const values = Array.from({ length: size }, (_, p) => rows.commitment(p));
  const open = Math.floor(size / GROUP_SIZE);
  const filled = size - open * GROUP_SIZE;
  return { root: hex(naiveRoot(rows.hash, values)), openRoot: hex(filled === 0 ? ZERO : groupRootOf(rows.hash, rows.record(open, size), filled)) };
}

async function startAt(rows: StandInRows, at: string, height: number, options: Partial<PathsBuilderOptions> = {}): Promise<{ builder: PathsBuilder; started: BuilderStarted }> {
  const builder = new PathsBuilder({ id: "test-paths", name: "paths", hash: () => rows.hash, rows, ...options });
  const module = rows.first === 0 ? "mod-shielded" : "mod-dust";
  const started = await builder.start({ module, height, first: rows.first, genesis: GENESIS, read: NO_READ, reads: countedReads(), folder: at, windowHeights: 20 });
  return { builder, started };
}

async function fileBytes(started: BuilderStarted): Promise<Uint8Array> {
  const file = started.files.paths!;
  return file.read(0, file.size);
}

/** The file as its record on disk has it: its height and bytes. */
async function onDisk(at: string): Promise<{ height: number | undefined; bytes: Uint8Array }> {
  const file = await AppendOnlyFile.open(at, "paths");
  try {
    return { height: file.height, bytes: await file.read(0, file.size) };
  } finally {
    await file.close();
  }
}

/** The height of the block that holds `position`. */
const blockOf = (rows: StandInRows, position: number): number => rows.sizes.findIndex((size) => size > position);

describe("the builder of paths: a start", () => {
  it("from an empty folder hashes every full group from the rows, appends their roots in pieces that end at a block's end, and restores the tree to the stored root", async () => {
    const rows = new StandInRows(fakeHash(), 1);
    rows.add(0);
    const head = rows.growTo(1_100, 37);
    const at = folder();
    const { builder, started } = await startAt(rows, at, head, { startPieceGroups: 1 });
    const size = rows.sizes[head]!;
    expect(Buffer.from(await fileBytes(started)).equals(Buffer.from(expectedFile(rows, size)))).toBe(true);
    expect(started.fields!.paths).toEqual(expectedFields(rows, size));
    expect(started.files.paths!.stateAt(head)).toBeDefined();
    expect(builder.startReport).toMatchObject({ height: head, size, groupsHashed: 4, rootsInFile: 0 });
    await builder.close();
    // On disk, the last piece's height: the block that closed group 3, not the start's height.
    const disk = await onDisk(at);
    expect(disk.height).toBe(blockOf(rows, 4 * GROUP_SIZE - 1));
    expect(disk.height).toBeLessThan(head);
  });

  it("stopped in the middle of its hashing, starts again from the roots the file holds and ends with the same file", async () => {
    const rows = new StandInRows(fakeHash(), 2);
    rows.add(0);
    const head = rows.growTo(1_300, 40);
    const size = rows.sizes[head]!;
    // A hash that fails in the third group: a stop after two pieces of one group.
    let nodes = 0;
    const failing: TreeHash = {
      leaf: (v) => rows.hash.leaf(v),
      node: (l, r) => {
        if (++nodes > 2 * (GROUP_SIZE - 1) + 10) throw new Error("stopped on purpose");
        return rows.hash.node(l, r);
      },
    };
    const at = folder();
    await expect(startAt(rows, at, head, { startPieceGroups: 1, hash: () => failing })).rejects.toThrow(/stopped on purpose/);
    const stopped = await onDisk(at);
    expect(stopped.bytes.length).toBe(2 * NODE_BYTES);
    expect(stopped.height).toBe(blockOf(rows, 2 * GROUP_SIZE - 1));
    const { builder, started } = await startAt(rows, at, head, { startPieceGroups: 1 });
    expect(builder.startReport).toMatchObject({ groupsHashed: 3, rootsInFile: 2 });
    expect(Buffer.from(await fileBytes(started)).equals(Buffer.from(expectedFile(rows, size)))).toBe(true);
    expect(started.fields!.paths).toEqual(expectedFields(rows, size));
    await builder.close();
  });

  it("from a file at the height hashes no group; from a file behind, brings it to the height, equal to one run's", async () => {
    const rows = new StandInRows(fakeHash(), 3);
    rows.add(0);
    const middle = rows.growTo(600, 29);
    const head = rows.growTo(1_400, 31);
    const at = folder();
    const first = await startAt(rows, at, middle);
    expect(first.builder.startReport).toMatchObject({ groupsHashed: 2 });
    await first.builder.close();
    const again = await startAt(rows, at, middle);
    expect(again.builder.startReport).toMatchObject({ groupsHashed: 0, rootsInFile: 2 });
    expect(again.started.fields!.paths).toEqual(expectedFields(rows, rows.sizes[middle]!));
    await again.builder.close();
    const later = await startAt(rows, at, head);
    expect(later.builder.startReport).toMatchObject({ groupsHashed: 3, rootsInFile: 2 });
    const whole = await startAt(rows, folder(), head);
    expect(Buffer.from(await fileBytes(later.started)).equals(Buffer.from(await fileBytes(whole.started)))).toBe(true);
    expect(later.started.fields!.paths).toEqual(whole.started.fields!.paths);
    await later.builder.close();
    await whole.builder.close();
  });

  it("refuses a file whose roots do not lead to the stored root, naming both roots, and leaves it as it was", async () => {
    const rows = new StandInRows(fakeHash(), 4);
    rows.add(0);
    const head = rows.growTo(700, 50);
    const at = folder();
    const file = await AppendOnlyFile.open(at, "paths");
    // Group 0's root of another chain, written at the height that closed group 0 here.
    const other = new StandInRows(rows.hash, 99);
    other.add(0, 300);
    await file.append(blockOf(rows, GROUP_SIZE - 1), expectedFile(other, 256));
    await file.close();
    const stored = hex(rows.roots[head]!);
    await expect(startAt(rows, at, head)).rejects.toThrow(new RegExp(`has the root [0-9a-f]{64}, and the stored root is ${stored}`));
    // Its root kept, and group 1's root, hashed from the rows before the check, after it: refused again at every start.
    const disk = await onDisk(at);
    expect(hex(disk.bytes)).toBe(hex(expectedFile(other, 256)) + hex(expectedFile(rows, 512).subarray(NODE_BYTES)));
    await expect(startAt(rows, at, head)).rejects.toThrow(/and the stored root is/);
  });

  it("refuses a file with one byte changed, and a file holding more roots than the tree has full groups", async () => {
    const rows = new StandInRows(fakeHash(), 5);
    rows.add(0);
    const head = rows.growTo(800, 64);
    const at = folder();
    const { builder } = await startAt(rows, at, head);
    await builder.close();
    const data = join(at, "paths");
    const bytes = readFileSync(data);
    bytes[33] = bytes[33]! ^ 1;
    writeFileSync(data, bytes);
    await expect(startAt(rows, at, head)).rejects.toThrow(/do not hash to its record's content hash/);

    const ahead = folder();
    const file = await AppendOnlyFile.open(ahead, "paths");
    await file.append(1, new Uint8Array(4 * NODE_BYTES));
    await file.close();
    await expect(startAt(rows, ahead, head)).rejects.toThrow(/holds 4 group roots, and the tree at height \d+ has 3 full groups/);
    const past = folder();
    const late = await AppendOnlyFile.open(past, "paths");
    await late.append(head + 1, new Uint8Array(0));
    await late.append(head + 2, new Uint8Array(NODE_BYTES));
    await late.close();
    await expect(startAt(rows, past, head)).rejects.toThrow(/written at height \d+, past the start's height/);
  });
});

describe("the builder of paths: a block", () => {
  /** Blocks 0 to 2 fill 200 positions; then 0 outputs, 50, 10 (closing group 0), 600 (closing groups 1 and 2). */
  function chain(): StandInRows {
    const rows = new StandInRows(fakeHash(), 6);
    rows.add(0, 100, 100, 0, 50, 10, 600);
    return rows;
  }

  it("appends its outputs, checks the stored root, appends the roots of the groups it closed, and gives the leaves and both roots", async () => {
    const rows = chain();
    const { builder, started } = await startAt(rows, folder(), 2);
    const file = started.files.paths!;
    const seen: { height: number; appended: number; fileBytes: number }[] = [];
    for (let h = 3; h <= 6; h++) {
      const result = await builder.block({ height: h, read: NO_READ });
      const appended = result.changes!.paths!.appended!;
      expect(appended.map(hex)).toEqual(Array.from({ length: rows.counts[h]! }, (_, i) => hex(rows.commitment(rows.firstOf(h) + i))));
      expect(result.fields!.paths).toEqual(expectedFields(rows, rows.sizes[h]!));
      expect(result.message).toBeUndefined();
      expect(file.stateAt(h)).toMatchObject({ height: h, size: file.size });
      expect(Buffer.from(await file.read(0, file.size)).equals(Buffer.from(expectedFile(rows, rows.sizes[h]!)))).toBe(true);
      seen.push({ height: h, appended: appended.length, fileBytes: file.size });
      expect(builder.blockReport).toMatchObject({ height: h, outputs: rows.counts[h], closed: [0, 0, 1, 2][h - 3] });
    }
    // Without outputs: nothing appended, no hash; inside a group: 50 leaves; closing one group; closing two.
    expect(seen).toEqual([
      { height: 3, appended: 0, fileBytes: 0 },
      { height: 4, appended: 50, fileBytes: 0 },
      { height: 5, appended: 10, fileBytes: 32 },
      { height: 6, appended: 600, fileBytes: 96 },
    ]);
    expect(file.stateAt(3)!.contentHash).toBe(file.stateAt(2)!.contentHash);
    await builder.close();
  });

  it("given the same height again returns the same result and touches neither the tree nor the file", async () => {
    const rows = chain();
    const { builder, started } = await startAt(rows, folder(), 4);
    const file = started.files.paths!;
    const first = await builder.block({ height: 5, read: NO_READ });
    const size = file.size;
    const reads = rows.outputReads;
    const again = await builder.block({ height: 5, read: NO_READ });
    expect(again).toBe(first);
    expect(rows.outputReads).toBe(reads);
    expect(file.size).toBe(size);
    const next = await builder.block({ height: 6, read: NO_READ });
    expect(next.fields!.paths).toEqual(expectedFields(rows, rows.sizes[6]!));
    await builder.close();
  });

  it("throws on a position out of order, a root the tree does not reach, and a height out of order", async () => {
    const order = chain();
    order.forcedPositions.set(order.firstOf(4) + 3, order.firstOf(4) + 4);
    const a = await startAt(order, folder(), 3);
    await expect(a.builder.block({ height: 4, read: NO_READ })).rejects.toThrow(/output at position 204, where the tree's next position is 203/);
    await a.builder.close();

    const root = chain();
    root.forcedRoots.set(5, root.roots[4]!);
    const b = await startAt(root, folder(), 4);
    await expect(b.builder.block({ height: 5, read: NO_READ })).rejects.toThrow(new RegExp(`the stored root is ${hex(root.roots[4]!)}`));
    await b.builder.close();

    const skip = chain();
    const c = await startAt(skip, folder(), 2);
    await expect(c.builder.block({ height: 4, read: NO_READ })).rejects.toThrow(/block 4 given after height 2/);
    await c.builder.close();
    await expect(c.builder.block({ height: 3, read: NO_READ })).rejects.toThrow(/not started/);
  });
});

describe("the builder of paths: what its tree holds", () => {
  it("keeps no full group's record: after 40 groups appended by blocks, and after a start again and 10 more, only the open group's", async () => {
    // The tree a start restores is the one its blocks append to.
    const restores = vi.spyOn(GroupedTree, "restore");
    try {
      const held = (tree: GroupedTree): number[] => Array.from({ length: tree.groups }, (_, g) => g).filter((g) => tree.hasRecord(g));
      const rows = new StandInRows(fakeHash(), 7);
      const early = rows.add(0, 10);
      const middle = rows.growTo(40 * GROUP_SIZE + 10, 300);
      const head = rows.growTo(50 * GROUP_SIZE + 10, 300);
      const at = folder();
      const first = await startAt(rows, at, early);
      const tree = restores.mock.results.at(-1)!.value as GroupedTree;
      for (let h = early + 1; h <= middle; h++) await first.builder.block({ height: h, read: NO_READ });
      expect([tree.fullGroups, held(tree)]).toEqual([40, [40]]);
      expect(first.started.fields!.paths).toEqual(expectedFields(rows, rows.sizes[early]!));
      await first.builder.close();

      const again = await startAt(rows, at, middle);
      const restored = restores.mock.results.at(-1)!.value as GroupedTree;
      expect(restored).not.toBe(tree);
      let last;
      for (let h = middle + 1; h <= head; h++) last = await again.builder.block({ height: h, read: NO_READ });
      expect([restored.fullGroups, held(restored)]).toEqual([50, [50]]);
      expect(last!.fields!.paths).toEqual(expectedFields(rows, rows.sizes[head]!));
      expect(Buffer.from(await fileBytes(again.started)).equals(Buffer.from(expectedFile(rows, rows.sizes[head]!)))).toBe(true);
      await again.builder.close();
    } finally {
      restores.mockRestore();
    }
  });
});

describe("the builder of paths: a tree that starts empty at a ledger era's first block", () => {
  /** Heights 0 to 4 an earlier era's (sizes 500 to 504); the tree from empty at 5. */
  function eraChain(): StandInRows {
    const rows = new StandInRows(fakeHash(), 7).earlierEra(5);
    rows.add(3);
    rows.growTo(900, 41);
    return rows;
  }

  it("counts positions from the era's first block, reads no height below it, and gives the tree's size as leaves when asked", async () => {
    const rows = eraChain();
    const head = rows.head;
    const at = folder();
    const { builder, started } = await startAt(rows, at, head - 3, { leaves: true, startPieceGroups: 1 });
    const size = rows.sizes[head - 3]!;
    expect(builder.startReport).toMatchObject({ size, groupsHashed: 3 });
    expect(Buffer.from(await fileBytes(started)).equals(Buffer.from(expectedFile(rows, size)))).toBe(true);
    expect(started.fields!.paths).toEqual({ leaves: size, ...expectedFields(rows, size) });
    for (let h = head - 2; h <= head; h++) {
      const result = await builder.block({ height: h, read: NO_READ });
      expect(result.fields!.paths).toEqual({ leaves: rows.sizes[h], ...expectedFields(rows, rows.sizes[h]!) });
    }
    // The table's source too: a range over three groups, read as at a height below the latest.
    const source = started.sources!.paths!;
    expect(await source.count(head - 1)).toBe(rows.sizes[head - 1]);
    const got: Uint8Array[] = [];
    for await (const piece of source.read(head - 1, 200, 780)) got.push(...piece);
    expect(got.map(hex)).toEqual(Array.from({ length: 580 }, (_, i) => hex(rows.commitment(200 + i))));
    expect(rows.lowestRead).toBe(rows.first);
    await builder.close();
    // A restart at the head from that file: the same file and fields as one run.
    const again = await startAt(rows, at, head, { leaves: true });
    const whole = await startAt(rows, folder(), head, { leaves: true });
    expect(hex(await fileBytes(again.started))).toBe(hex(await fileBytes(whole.started)));
    expect(again.started.fields!.paths).toEqual(whole.started.fields!.paths);
    expect(rows.lowestRead).toBe(rows.first);
    await again.builder.close();
    await whole.builder.close();
  });

  it("gives no leaves unless asked, and refuses a first block past the start's height", async () => {
    const rows = eraChain();
    const { builder, started } = await startAt(rows, folder(), rows.head);
    expect(Object.keys(started.fields!.paths!).sort()).toEqual(["openRoot", "root"]);
    await builder.close();
    const late = new PathsBuilder({ id: "test-paths", name: "paths", hash: () => rows.hash, rows });
    await expect(
      late.start({ module: "mod-dust", height: 4, first: 5, genesis: GENESIS, read: NO_READ, reads: countedReads(), folder: folder(), windowHeights: 20 }),
    ).rejects.toThrow(/a start at height 4 is given the first block 5/);
  });
});
