import { describe, expect, it } from "vitest";

import { type BlockPlan, type NameState, planBlock, roomLeft, servedAfter } from "../../../../src/private-sync/tables/follow/index.js";
import {
  blocksOfLeaves,
  IPIR_SP_1,
  nullifierPrefix,
  nullifierRecord,
  placeNullifier,
  placeRecord,
  recordCells,
  recordsPerBlock,
  recordGeometry,
} from "../../../../src/private-sync/tables/index.js";
import { patched, shieldedMainnet } from "../manifests.js";
import { seeded } from "../random.js";

/**
 * The cells one chain block writes and the column blocks it changes, as the planner computes them, case by case on
 * the design's profile; and the tie to the manifest's rules: the blocks of new leaves are `blocksOfLeaves`'s.
 */

const p = IPIR_SP_1;
const random = seeded(4242);
const bytes = (length: number): Uint8Array => Uint8Array.from({ length }, () => random.int(0, 255));
const records = (n: number, size = 98): Uint8Array[] => Array.from({ length: n }, () => bytes(size));

const commitments = (count: number, over: Partial<NameState> = {}): NameState => ({
  layout: "records",
  recordBytes: 98,
  tables: 1,
  rows: 2048,
  capacity: 4,
  count,
  served: Math.max(1, Math.ceil(count / 83_968)),
  ...over,
});

const fits = (plan: ReturnType<typeof planBlock>): BlockPlan => {
  if (plan.kind !== "fits") throw new Error("the block does not fit");
  return plan;
};

/** The changed blocks of a plan as `table/block`. */
const changedOf = (plan: BlockPlan): string[] => plan.tables.flatMap((t) => t.blocks.map((b) => `${t.table}/${b.block}`));

describe("a chain block of a records name", () => {
  it("writes appended records in the open block only", () => {
    const appended = records(3);
    const plan = fits(planBlock(p, commitments(100), { appended }));
    expect(plan).toMatchObject({ count: 103, served: 1 });
    expect(changedOf(plan)).toEqual(["0/0"]);
    // Records 100 to 102 lie side by side in one row: one run.
    const runs = plan.tables[0]!.blocks[0]!.runs;
    expect(runs).toHaveLength(1);
    const place = placeRecord(p, 98, { rows: 2048, tables: 1 }, 100);
    expect(runs[0]).toMatchObject({ row: place.row, col: place.firstColumn });
    expect(runs[0]!.cells.subarray(49, 98)).toEqual(recordCells(appended[1]!));
  });

  it("changes two blocks and serves one more when its records fill the open block and start the next", () => {
    const plan = fits(planBlock(p, commitments(83_967), { appended: records(2) }));
    expect(plan).toMatchObject({ count: 83_969, served: 2 });
    expect(changedOf(plan)).toEqual(["0/0", "0/1"]);
  });

  it("gives a table that received nothing no work", () => {
    const plan = fits(planBlock(p, commitments(500), {}));
    expect(plan).toEqual({ kind: "fits", count: 500, served: 1, tables: [] });
  });

  it("writes the first record of a table that started empty", () => {
    const plan = fits(planBlock(p, commitments(0), { appended: records(1) }));
    expect(changedOf(plan)).toEqual(["0/0"]);
    expect(plan.tables[0]!.blocks[0]!.runs[0]).toMatchObject({ row: 0, col: 0 });
  });

  it("alternates records between two balanced tables, each with its own open block", () => {
    const plan = fits(planBlock(p, commitments(10, { tables: 2 }), { appended: records(4) }));
    expect(changedOf(plan)).toEqual(["0/0", "1/0"]);
    expect(plan.tables.map((t) => t.blocks[0]!.runs.reduce((n, r) => n + r.cells.length, 0))).toEqual([2 * 49, 2 * 49]);
  });

  it("serves the next block in every table when the fullest opens it, zeros in the others", () => {
    // Both tables hold 83,968 records (block 0 full): the next record, key 2 × 83,968, opens table 0's block 1.
    const plan = fits(planBlock(p, commitments(2 * 83_968, { tables: 2, served: 1 }), { appended: records(1) }));
    expect(plan.served).toBe(2);
    expect(changedOf(plan)).toEqual(["0/1", "1/1"]);
    expect(plan.tables[0]!.blocks[0]!.runs).toHaveLength(1);
    expect(plan.tables[1]!.blocks[0]!.runs).toEqual([]);
  });

  it("rewrites the last 4 bytes of an older first coin in its own block, beside an append", () => {
    const state: NameState = { layout: "records", recordBytes: 64, tables: 1, rows: 2048, capacity: 4, count: 131_072 + 10, served: 2 };
    const appended = records(1, 64);
    const spent = Uint8Array.of(1, 2, 3, 4);
    const plan = fits(planBlock(p, state, { appended, rewritten: [{ key: 7, offset: 60, bytes: spent }] }));
    expect(changedOf(plan)).toEqual(["0/0", "0/1"]);
    expect(plan.tables[0]!.blocks[0]!.runs[0]).toMatchObject({ row: 0, col: 7 * 32 + 30 });
  });

  it("writes both in one compile when the rewrite falls in the open block", () => {
    const state: NameState = { layout: "records", recordBytes: 64, tables: 1, rows: 2048, capacity: 4, count: 100, served: 1 };
    const plan = fits(planBlock(p, state, { appended: records(1, 64), rewritten: [{ key: 3, offset: 60, bytes: Uint8Array.of(9, 9, 9, 9) }] }));
    expect(changedOf(plan)).toEqual(["0/0"]);
    expect(plan.tables[0]!.blocks[0]!.runs).toHaveLength(2);
  });

  it("writes a record appended and rewritten in the same block with its rewritten bytes last", () => {
    const state: NameState = { layout: "records", recordBytes: 64, tables: 1, rows: 2048, capacity: 4, count: 63, served: 1 };
    const record = records(1, 64)[0]!;
    const plan = fits(planBlock(p, state, { appended: [record], rewritten: [{ key: 63, offset: 60, bytes: Uint8Array.of(5, 6, 7, 8) }] }));
    const runs = plan.tables[0]!.blocks[0]!.runs;
    // Record 63 is the row's last slot: its 32 cells end at column 2047; the rewrite's 2 cells are written after them.
    expect(runs.map((r) => [r.row, r.col, r.cells.length])).toEqual([
      [0, 63 * 32, 32],
      [0, 63 * 32 + 30, 2],
    ]);
    expect([...runs[1]!.cells]).toEqual([0x0605, 0x0807]);
  });

  it("refuses a rewrite of a record not held, and items of another layout", () => {
    expect(() => planBlock(p, commitments(5), { rewritten: [{ key: 5, offset: 0, bytes: bytes(2) }] })).toThrow(/past the 5/);
    expect(() => planBlock(p, commitments(5), { nullifiers: [{ prefix: 1, record: bytes(36) }] })).toThrow(/no nullifiers/);
  });

  it("says when the allocation does not hold the block's records", () => {
    const full = commitments(4 * 83_968 - 1);
    expect(roomLeft(p, full)).toBe(1);
    expect(fits(planBlock(p, full, { appended: records(1) })).served).toBe(4);
    expect(planBlock(p, full, { appended: records(2) })).toEqual({ kind: "full", count: 4 * 83_968 + 1 });
  });
});

/** The shielded manifest with `commitments` and `paths` at a tree of `leaves`, one table each of the shapes given. */
function shieldedAt(leaves: number, paths: { rows: number; cols: number; tables: number }) {
  const cols = Math.max(1, Math.ceil(leaves / 83_968)) * 2048;
  return patched(shieldedMainnet(), {
    names: {
      commitments: { entries: leaves, tables: 1, rows: 2048, cols: Math.min(cols, 2048 * 64) },
      paths: paths,
      nullifiers: null,
      "nullifiers-next": null,
    },
  });
}

describe("a chain block of a group table", () => {
  const groups = (leaves: number, over: Partial<NameState> = {}): NameState => {
    const state: NameState = { layout: "groups", recordBytes: 8192, tables: 1, rows: 2048, capacity: 8, count: leaves, served: 2, ...over };
    return { ...state, served: servedAfter(p, { ...state, served: 0 }, leaves, 0) };
  };

  const cases: [string, number, number, Partial<NameState>?][] = [
    ["leaves inside one half", 10, 20],
    ["leaves across the two halves of a group", 120, 140],
    ["leaves across groups", 250, 600],
    ["leaves across a row's last group into the next unit", 2048 * 256 - 3, 2048 * 256 + 5],
    ["leaves of two balanced tables", 255, 1100, { tables: 2 }],
  ];
  for (const [what, first, end, over] of cases) {
    it(`changes the blocks blocksOfLeaves names: ${what}`, () => {
      const state = groups(first, over);
      const plan = fits(planBlock(p, state, { appended: Array.from({ length: end - first }, () => bytes(32)) }));
      const manifest = shieldedAt(end, { rows: 2048, cols: plan.served * 2048, tables: state.tables });
      const named = blocksOfLeaves(manifest, "paths", [first, end]).map((m) => `${m.table}/${m.block}`);
      const opened = plan.served > state.served;
      // A unit newly served is compiled whole (both halves, in every table); blocksOfLeaves names the halves written.
      if (!opened) expect(changedOf(plan)).toEqual(named);
      else for (const block of named) expect(changedOf(plan)).toContain(block);
    });
  }

  it("rewrites a leaf of an old group in place, alone and beside new leaves", () => {
    const state = groups(5 * 256);
    const alone = fits(planBlock(p, state, { rewritten: [{ key: 300, offset: 0, bytes: bytes(32) }] }));
    expect(changedOf(alone)).toEqual(["0/0"]);
    expect(alone.tables[0]!.blocks[0]!.runs[0]).toMatchObject({ row: 1, col: (300 - 256) * 16 });
    const beside = fits(planBlock(p, state, { appended: [bytes(32)], rewritten: [{ key: 256 + 200, offset: 16, bytes: bytes(16) }] }));
    expect(changedOf(beside)).toEqual(["0/0", "0/1"]);
    expect(beside.tables[0]!.blocks[1]!.runs[0]).toMatchObject({ row: 1, col: 2048 + (200 - 128) * 16 + 8 });
  });

  it("refuses a leaf that is not 32 bytes", () => {
    expect(() => planBlock(p, groups(10), { appended: [bytes(31)] })).toThrow(/32 bytes/);
  });
});

describe("a chain block of the nullifier table", () => {
  const nullifier = (prefix: number): { prefix: number; record: Uint8Array } => {
    const n = bytes(32);
    new DataView(n.buffer).setUint32(0, prefix, false);
    return { prefix: nullifierPrefix(n), record: nullifierRecord(n, 7, 0) };
  };
  const buckets = (loads: Map<number, number>, over: Partial<NameState> = {}): NameState => ({
    layout: "buckets",
    recordBytes: 36,
    tables: 1,
    rows: 2048,
    capacity: 3,
    count: [...loads.values()].reduce((a, b) => a + b, 0),
    served: 1,
    load: (table, bucket) => loads.get(table * 2048 + bucket) ?? 0,
    fullest: Math.max(0, ...loads.values()),
    ...over,
  });
  const bucketPrefix = (bucket: number, low = 0): number => bucket * 2 ** 21 + low;

  it("writes each nullifier at its bucket's load, several buckets in one block", () => {
    const plan = fits(planBlock(p, buckets(new Map([[5, 3]])), { nullifiers: [nullifier(bucketPrefix(5)), nullifier(bucketPrefix(9)), nullifier(bucketPrefix(5, 1))] }));
    expect(changedOf(plan)).toEqual(["0/0"]);
    expect(plan.tables[0]!.blocks[0]!.runs.map((r) => [r.row, r.col])).toEqual([
      [5, 3 * 18],
      [9, 0],
      [5, 4 * 18],
    ]);
    expect([...plan.loads!]).toEqual([
      [5, 5],
      [9, 1],
    ]);
    expect(plan.fullest).toBe(5);
  });

  it("changes an earlier block for a bucket below the fullest's fill level", () => {
    const plan = fits(planBlock(p, buckets(new Map([[1, 113 + 4], [2, 50]]), { served: 2 }), { nullifiers: [nullifier(bucketPrefix(2)), nullifier(bucketPrefix(1))] }));
    expect(changedOf(plan)).toEqual(["0/0", "0/1"]);
  });

  it("serves the next block when the fullest bucket reaches it", () => {
    const plan = fits(planBlock(p, buckets(new Map([[3, 113]])), { nullifiers: [nullifier(bucketPrefix(3))] }));
    expect(plan.served).toBe(2);
    expect(changedOf(plan)).toEqual(["0/1"]);
    expect(placeNullifier(p, { rows: 2048, tables: 1 }, bucketPrefix(3)).row).toBe(3);
  });

  it("says a full bucket is a full table, and counts the room in the fullest bucket", () => {
    const state = buckets(new Map([[3, 3 * 113 - 1]]), { served: 3 });
    expect(roomLeft(p, state)).toBe(1);
    expect(planBlock(p, state, { nullifiers: [nullifier(bucketPrefix(3)), nullifier(bucketPrefix(3))] })).toEqual({ kind: "full", count: 3 * 113 + 1 });
  });

  it("refuses records and asks for the loads", () => {
    expect(() => planBlock(p, buckets(new Map()), { appended: [bytes(36)] })).toThrow(/nullifiers, not records/);
    const { load: _load, ...without } = buckets(new Map());
    expect(() => planBlock(p, without, { nullifiers: [nullifier(1)] })).toThrow(/loads/);
  });
});

describe("the room left", () => {
  it("counts records, groups and the fullest bucket's free places", () => {
    const g = recordGeometry(p, 98);
    expect(roomLeft(p, { layout: "records", recordBytes: 98, tables: 2, rows: 2048, capacity: 2, count: 100, served: 1 })).toBe(2 * 2 * recordsPerBlock(g, 2048) - 100);
    expect(roomLeft(p, { layout: "groups", recordBytes: 8192, tables: 1, rows: 2048, capacity: 4, count: 257, served: 2 })).toBe(2 * 2048 - 2);
    expect(roomLeft(p, { layout: "buckets", recordBytes: 36, tables: 1, rows: 2048, capacity: 2, count: 9, served: 1 })).toBe(226);
  });
});
