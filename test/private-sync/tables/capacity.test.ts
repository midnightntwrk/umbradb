import { describe, expect, it } from "vitest";

import {
  type BucketAllocation,
  bucketTablesFor,
  capacityOf,
  estimatedFullestBucket,
  IPIR_SP_1,
  memoryBytes,
  mostRecordsPerTable,
  NAMED_TABLES,
  namedTable,
  nextNullifier,
  nextRecord,
  planBucketBuild,
  planBuild,
  recordGeometry,
  servedBucketCols,
  servedCols,
  shapeFor,
  tablesFor,
} from "../../../src/private-sync/tables/index.js";
import { seeded } from "./random.js";

const p = IPIR_SP_1;
const estimate = (records: number) => (tables: number, bits: number) => estimatedFullestBucket(Math.ceil(records / tables), bits);

describe("the named tables and their default chunks", () => {
  it("lists the six tables of the two sync modules with the spec's chunks", () => {
    expect(NAMED_TABLES.map((t) => [t.module, t.name, t.recordBytes, t.layout, t.defaultChunk])).toEqual([
      ["mod-shielded", "commitments", 98, "records", 28_000],
      ["mod-shielded", "nullifiers", 36, "buckets", 28_000],
      ["mod-shielded", "paths", 8192, "groups", 110],
      ["mod-dust", "paths", 8192, "groups", 38_000],
      ["mod-dust", "first-coins", 64, "records", 110_000],
      ["mod-dust", "generation-paths", 8192, "groups", 420],
    ]);
    expect(namedTable("mod-dust", "paths").defaultChunk).toBe(38_000);
    expect(() => namedTable("mod-dust", "commitments")).toThrow(/mod-dust has no table commitments/);
  });
});

describe("balanced tables", () => {
  it("keeps one table while a shape holds the records, and gives the commitments table its first split at 21,495,809", () => {
    expect(tablesFor(p, 98, 0)).toEqual({ tables: 1, rows: 2048, cols: 2048 });
    expect(tablesFor(p, 98, 21_495_808)).toEqual({ tables: 1, rows: 16_384, cols: 65_536 });
    expect(tablesFor(p, 98, 21_495_809)).toMatchObject({ tables: 2 });
  });

  it("gives the spec's splits at 50 and 100 million outputs", () => {
    expect(tablesFor(p, 98, 50_000_000)).toEqual({ tables: 3, rows: 20_480, cols: 40_960 });
    expect(tablesFor(p, 98, 100_000_000)).toEqual({ tables: 5, rows: 20_480, cols: 49_152 });
    // Group tables are at most 8 blocks wide, so they split by rows: 195,313 and 390,625 groups.
    expect(tablesFor(p, 8192, Math.ceil(50_000_000 / 256))).toEqual({ tables: 2, rows: 24_576, cols: 16_384 });
    expect(tablesFor(p, 8192, Math.ceil(100_000_000 / 256))).toEqual({ tables: 3, rows: 32_768, cols: 16_384 });
    expect(bucketTablesFor(p, 36, estimate(50_000_000))).toEqual({ tables: 2, bucketBits: 14, rows: 16_384, cols: 43_008 });
    expect(bucketTablesFor(p, 36, estimate(100_000_000))).toEqual({ tables: 3, bucketBits: 14, rows: 16_384, cols: 57_344 });
    expect(bucketTablesFor(p, 36, estimate(10_000_000))).toEqual({ tables: 1, bucketBits: 13, rows: 8192, cols: 34_816 });
  });

  it("gives a group table its first split past 131,072 groups (33,554,432 leaves), 4 groups a row of 32,768 rows", () => {
    expect(mostRecordsPerTable(p, 8192)).toBe(131_072);
    expect(tablesFor(p, 8192, 131_072)).toEqual({ tables: 1, rows: 32_768, cols: 16_384 });
    expect(tablesFor(p, 8192, 131_073)).toEqual({ tables: 2, rows: 18_432, cols: 16_384 });
    // 10 million leaves: one table, 8 blocks.
    expect(tablesFor(p, 8192, Math.ceil(10_000_000 / 256))).toEqual({ tables: 1, rows: 10_240, cols: 16_384 });
    // The most a table of records one block wide holds is unchanged: 2^30 cells.
    expect(mostRecordsPerTable(p, 98)).toBe(21_495_808);
    expect(mostRecordsPerTable(p, 64)).toBe(33_554_432);
    expect(mostRecordsPerTable(p, 36)).toBe(2 ** 19 * 113);
  });

  it("never lowers N: a name keeps at least the tables it has", () => {
    expect(tablesFor(p, 98, 1000, 3)).toEqual({ tables: 3, rows: 2048, cols: 2048 });
    expect(bucketTablesFor(p, 36, estimate(1000), 2)).toMatchObject({ tables: 2 });
    expect(() => tablesFor(p, 98, 10, 0)).toThrow(RangeError);
    expect(() => bucketTablesFor(p, 36, () => 2 ** 40, 1, 3)).toThrow(/no 3 tables or fewer/);
  });

  it("holds every record count it is given, in the fewest tables (seeded)", () => {
    const rng = seeded(2026);
    for (let i = 0; i < 300; i++) {
      const bytes = [98, 36, 64, 8192][i % 4]!;
      const records = rng.int(0, 120_000_000);
      const a = tablesFor(p, bytes, records);
      const g = recordGeometry(p, bytes);
      expect(a.tables * capacityOf(p, g, a)).toBeGreaterThanOrEqual(records);
      if (a.tables > 1) expect(shapeFor(p, bytes, Math.ceil(records / (a.tables - 1)))).toBeUndefined();
    }
  });
});

describe("chunks and capacity", () => {
  it("gives the spec's six tables at a start today: records plus one chunk, its shape and memory", () => {
    const gb = (bytes: number): number => Number((bytes / 1e9).toFixed(2));
    const cases = [
      ["mod-shielded", "commitments", 38_053, 66_053, 2048, 2048, 0.04],
      ["mod-shielded", "paths", 149, 259, 2048, 4096, 0.08],
      ["mod-dust", "paths", 3647, 41_647, 12_288, 16_384, 0.67],
      ["mod-dust", "first-coins", 10_410, 120_410, 2048, 2048, 0.04],
      ["mod-dust", "generation-paths", 41, 461, 2048, 4096, 0.08],
    ] as const;
    for (const [module, name, entries, capacity, rows, cols, memory] of cases) {
      const t = namedTable(module, name);
      const build = planBuild(p, t.recordBytes, { entries, chunk: t.defaultChunk });
      expect(build).toEqual({ tables: 1, rows, cols, capacity });
      expect(gb(memoryBytes(p, build))).toBe(memory);
    }
    const named = namedTable("mod-shielded", "nullifiers");
    const nullifiers = planBucketBuild(p, named.recordBytes, { entries: 38_053, chunk: named.defaultChunk });
    expect(nullifiers).toEqual({ tables: 1, bucketBits: 11, rows: 2048, cols: 2048, capacity: 66_053 });
    expect(gb(memoryBytes(p, nullifiers))).toBe(0.04);
  });

  it("an empty table is the smallest shape, and its capacity is one chunk", () => {
    expect(planBuild(p, 98, { entries: 0, chunk: 1 })).toEqual({ tables: 1, rows: 2048, cols: 2048, capacity: 1 });
    expect(planBucketBuild(p, 36, { entries: 0, chunk: 1 })).toEqual({ tables: 1, bucketBits: 11, rows: 2048, cols: 2048, capacity: 1 });
    expect(servedCols(p, 98, { tables: 1, rows: 2048, cols: 2048 }, 0)).toBe(2048);
    expect(servedCols(p, 8192, { tables: 1, rows: 2048, cols: 8192 }, 0)).toBe(4096);
  });

  it("refuses a chunk of no record", () => {
    expect(() => planBuild(p, 98, { entries: 5, chunk: 0 })).toThrow(RangeError);
    expect(() => planBucketBuild(p, 36, { entries: 5, chunk: 0 })).toThrow(RangeError);
    expect(() => planBuild(p, 98, { entries: -1, chunk: 5 })).toThrow(RangeError);
  });

  it("takes a nullifier build's fullest bucket from the loads now when they pass the estimate", () => {
    // 66,053 records estimate 49 at 11 bits; a bucket of 100 now plus its share of the chunk (14) needs 2 blocks.
    const build = planBucketBuild(p, 36, { entries: 38_053, chunk: 28_000, fullest: (_t, bits) => (bits === 11 ? 100 : 40) });
    expect(build).toEqual({ tables: 1, bucketBits: 11, rows: 2048, cols: 4096, capacity: 66_053 });
    expect(() => planBucketBuild(p, 36, { entries: 1, chunk: 1, fullest: () => -1 })).toThrow(RangeError);
  });

  it("gives the columns a name serves: its fullest table's blocks, inside the allocation", () => {
    const allocation = { tables: 3, rows: 20_480, cols: 40_960 };
    expect(servedCols(p, 98, allocation, 50_000_000)).toBe(40_960);
    expect(servedCols(p, 98, allocation, 3 * 839_680)).toBe(2048);
    expect(servedCols(p, 98, allocation, 3 * 839_680 + 1)).toBe(4096);
    expect(() => servedCols(p, 98, allocation, 3 * 20 * 839_680 + 1)).toThrow(/do not fit/);
    expect(() => servedCols(p, 98, { tables: 1, rows: 2048, cols: 3000 }, 0)).toThrow(RangeError);
  });
});

describe("the next record, one below, at and one above each boundary", () => {
  const read = (entries: number, allocation: { tables: number; rows: number; cols: number }, chunk = 28_000) =>
    nextRecord(p, 98, { entries, chunk, allocation });

  it("a block's last record fits; the next opens a block; the one after fits in it", () => {
    const allocation = { tables: 1, rows: 2048, cols: 4096 };
    expect(read(83_966, allocation)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(read(83_967, allocation)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(read(83_968, allocation)).toEqual({ kind: "opens-block", table: 0, unit: 1, cols: 4096 });
    expect(read(83_969, allocation)).toEqual({ kind: "fits", table: 0, unit: 1, cols: 4096 });
    // An empty table: its first record opens block 0, inside the smallest shape.
    expect(read(0, allocation)).toEqual({ kind: "opens-block", table: 0, unit: 0, cols: 2048 });
  });

  it("the allocation's last record fits; the next rebuilds with a new chunk; one more is refused", () => {
    const allocation = planBuild(p, 98, { entries: 38_053, chunk: 28_000 });
    expect(capacityOf(p, recordGeometry(p, 98), allocation)).toBe(83_968);
    expect(read(83_967, allocation)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(read(83_968, allocation)).toEqual({ kind: "rebuild", build: { tables: 1, rows: 2048, cols: 4096, capacity: 111_968 } });
    expect(() => read(83_969, allocation)).toThrow(/do not fit/);
  });

  it("at 2^30 cells the next record splits the name instead", () => {
    const allocation = { tables: 1, rows: 16_384, cols: 65_536 };
    expect(read(21_495_807, allocation)).toEqual({ kind: "fits", table: 0, unit: 31, cols: 65_536 });
    const split = read(21_495_808, allocation);
    expect(split).toMatchObject({ kind: "split", build: { tables: 2, capacity: 21_523_808 } });
    expect(() => read(21_495_809, allocation)).toThrow(RangeError);
  });

  it("with N tables the boundaries are every table's: the last table's last record, then a rebuild", () => {
    const allocation = { tables: 3, rows: 2048, cols: 2048 };
    expect(read(3 * 83_968 - 1, allocation)).toEqual({ kind: "fits", table: 2, unit: 0, cols: 2048 });
    expect(read(3 * 83_968, allocation)).toEqual({ kind: "rebuild", build: { tables: 3, rows: 2048, cols: 4096, capacity: 279_904 } });
    expect(read(83_968 * 3 - 3, allocation)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
  });

  it("group records open two blocks at a time and rebuild when the groups fill the allocation", () => {
    const paths = (entries: number) => nextRecord(p, 8192, { entries, chunk: 110, allocation: { tables: 1, rows: 2048, cols: 8192 } });
    expect(paths(2047)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 4096 });
    expect(paths(2048)).toEqual({ kind: "opens-block", table: 0, unit: 1, cols: 8192 });
    expect(paths(4095)).toEqual({ kind: "fits", table: 0, unit: 1, cols: 8192 });
    expect(paths(4096)).toEqual({ kind: "rebuild", build: { tables: 1, rows: 2048, cols: 12_288, capacity: 4206 } });
  });

  it("a group table at 8 blocks rebuilds with more rows, and splits past 32,768 rows", () => {
    const dust = (entries: number, allocation: { tables: number; rows: number; cols: number }) => nextRecord(p, 8192, { entries, chunk: 38_000, allocation });
    // The Dust `paths` allocation at a start holds 4 × 12,288 groups.
    const start = { tables: 1, rows: 12_288, cols: 16_384 };
    expect(dust(3647, start)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 4096 });
    expect(dust(49_151, start)).toEqual({ kind: "fits", table: 0, unit: 3, cols: 16_384 });
    expect(dust(49_152, start)).toEqual({ kind: "rebuild", build: { tables: 1, rows: 22_528, cols: 16_384, capacity: 87_152 } });
    const full = { tables: 1, rows: 32_768, cols: 16_384 };
    expect(dust(131_071, full)).toEqual({ kind: "fits", table: 0, unit: 3, cols: 16_384 });
    expect(dust(131_072, full)).toEqual({ kind: "split", build: { tables: 2, rows: 22_528, cols: 16_384, capacity: 169_072 } });
  });

  it("refuses a group allocation wider than 8 blocks; a table of records one block wide may be wider", () => {
    expect(() => servedCols(p, 8192, { tables: 1, rows: 6144, cols: 28_672 }, 3647)).toThrow(/at most 16384 columns/);
    expect(() => nextRecord(p, 8192, { entries: 3647, chunk: 38_000, allocation: { tables: 1, rows: 6144, cols: 28_672 } })).toThrow(/at most 16384 columns/);
    expect(servedCols(p, 98, { tables: 1, rows: 16_384, cols: 30_720 }, 10_000_000)).toBe(30_720);
  });

  it("refuses a chunk of no record", () => {
    expect(() => read(0, { tables: 1, rows: 2048, cols: 2048 }, 0)).toThrow(RangeError);
  });
});

describe("the next nullifier", () => {
  const allocation: BucketAllocation = { tables: 1, bucketBits: 11, rows: 2048, cols: 2048 };
  const next = (bucketLoad: number, fullestLoad: number, over: Partial<Parameters<typeof nextNullifier>[2]> = {}) =>
    nextNullifier(p, 36, {
      entries: 140_000,
      chunk: 28_000,
      allocation,
      prefix: 0x9c3a51e7,
      bucketLoad,
      fullestLoad,
      fullest: (tables, bits) => Math.ceil((113 * 2 ** (11 - bits)) / tables),
      ...over,
    });

  it("fits in its bucket, or opens the next block of the fullest bucket", () => {
    expect(next(5, 60)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(next(0, 0)).toEqual({ kind: "opens-block", table: 0, unit: 0, cols: 2048 });
    expect(next(112, 112)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(next(60, 60, { prefix: 7, allocation: { ...allocation, tables: 2 } })).toEqual({ kind: "fits", table: 1, unit: 0, cols: 2048 });
  });

  it("a full bucket rebuilds the name with a new chunk, its buckets holding the fullest now plus its share", () => {
    expect(next(113, 113)).toEqual({ kind: "rebuild", build: { tables: 1, bucketBits: 11, rows: 2048, cols: 4096, capacity: 168_000 } });
  });

  it("a bucket opening a block in a wider allocation serves one block more", () => {
    const wide: BucketAllocation = { ...allocation, cols: 4096 };
    expect(next(113, 113, { allocation: wide })).toEqual({ kind: "opens-block", table: 0, unit: 1, cols: 4096 });
    expect(next(113, 150, { allocation: wide })).toEqual({ kind: "fits", table: 0, unit: 1, cols: 4096 });
  });

  it("a full bucket at 2^30 cells splits the name, every nullifier again at prefix mod (N + 1)", () => {
    const full: BucketAllocation = { tables: 1, bucketBits: 15, rows: 32_768, cols: 32_768 };
    const result = next(1808, 1808, {
      allocation: full,
      entries: 35_000_000,
      fullest: (tables, bits) => Math.ceil((1808 * 2 ** (15 - bits)) / tables),
    });
    // Two tables: 14 bits, buckets of 1,808 + 1 records in 17 blocks, is cheaper than 15 bits of 905 in 9.
    expect(result).toEqual({ kind: "split", build: { tables: 2, bucketBits: 14, rows: 16_384, cols: 34_816, capacity: 35_028_000 } });
  });

  it("refuses loads that do not fit the allocation", () => {
    expect(() => next(61, 60)).toThrow(/fuller than the fullest/);
    expect(() => next(5, 114)).toThrow(/does not fit/);
    expect(() => next(5, 60, { prefix: 2 ** 32 })).toThrow(RangeError);
    expect(() => next(5, 60, { allocation: { ...allocation, rows: 4096 } })).toThrow(/not 2\^11 buckets/);
    expect(() => next(5, 60, { chunk: 0 })).toThrow(RangeError);
    expect(() => servedBucketCols(p, 36, allocation, -1)).toThrow(RangeError);
  });
});
