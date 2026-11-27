import { describe, expect, it } from "vitest";

import {
  capacityOf,
  IPIR_SP_1,
  memoryBytes,
  mostRecordsPerTable,
  NAMED_TABLES,
  namedTable,
  nextRecord,
  planBuild,
  recordGeometry,
  servedCols,
  shapeFor,
  tablesFor,
} from "../../../src/private-sync/tables/index.js";
import { seeded } from "./random.js";

const p = IPIR_SP_1;

describe("the named tables and their default chunks", () => {
  it("lists the six tables of the two sync modules with the spec's chunks", () => {
    expect(NAMED_TABLES.map((t) => [t.module, t.name, t.recordBytes, t.layout, t.defaultChunk])).toEqual([
      ["mod-shielded", "commitments", 98, "records", 28_000],
      ["mod-shielded", "nullifiers", 33, "records", 28_000],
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
    // The nullifier records, 120 a row of a block: one table at 10 and 50 million, two at 100 million.
    expect(tablesFor(p, 33, 10_000_000)).toEqual({ tables: 1, rows: 8192, cols: 22_528 });
    expect(tablesFor(p, 33, 50_000_000)).toEqual({ tables: 1, rows: 18_432, cols: 47_104 });
    expect(tablesFor(p, 33, 100_000_000)).toEqual({ tables: 2, rows: 18_432, cols: 47_104 });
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
    expect(mostRecordsPerTable(p, 33)).toBe(2 ** 19 * 120);
  });

  it("never lowers N: a name keeps at least the tables it has", () => {
    expect(tablesFor(p, 98, 1000, 3)).toEqual({ tables: 3, rows: 2048, cols: 2048 });
    expect(() => tablesFor(p, 98, 10, 0)).toThrow(RangeError);
  });

  it("holds every record count it is given, in the fewest tables (seeded)", () => {
    const rng = seeded(2026);
    for (let i = 0; i < 300; i++) {
      const bytes = [98, 33, 64, 8192][i % 4]!;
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
      ["mod-shielded", "nullifiers", 38_053, 66_053, 2048, 2048, 0.04],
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
  });

  it("an empty table is the smallest shape, and its capacity is one chunk", () => {
    expect(planBuild(p, 98, { entries: 0, chunk: 1 })).toEqual({ tables: 1, rows: 2048, cols: 2048, capacity: 1 });
    expect(servedCols(p, 98, { tables: 1, rows: 2048, cols: 2048 }, 0)).toBe(2048);
    expect(servedCols(p, 8192, { tables: 1, rows: 2048, cols: 8192 }, 0)).toBe(4096);
  });

  it("refuses a chunk of no record", () => {
    expect(() => planBuild(p, 98, { entries: 5, chunk: 0 })).toThrow(RangeError);
    expect(() => planBuild(p, 98, { entries: -1, chunk: 5 })).toThrow(RangeError);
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

describe("the next nullifier, the next record of a table of records by position", () => {
  const nullifier = (entries: number, allocation: { tables: number; rows: number; cols: number }) =>
    nextRecord(p, 33, { entries, chunk: 28_000, allocation });

  it("lands in the open block of its table: a block of 2,048 rows holds 245,760 records", () => {
    const start = planBuild(p, 33, { entries: 38_053, chunk: 28_000 });
    expect(start).toEqual({ tables: 1, rows: 2048, cols: 2048, capacity: 66_053 });
    expect(nullifier(38_053, start)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(nullifier(245_759, start)).toEqual({ kind: "fits", table: 0, unit: 0, cols: 2048 });
    expect(nullifier(245_760, start)).toEqual({ kind: "rebuild", build: { tables: 1, rows: 2048, cols: 4096, capacity: 273_760 } });
    expect(nullifier(245_760, { tables: 1, rows: 2048, cols: 4096 })).toEqual({ kind: "opens-block", table: 0, unit: 1, cols: 4096 });
  });

  it("splits the name past 62,914,560 records, the most of 2^30 cells, every record again at position mod (N + 1)", () => {
    const full = { tables: 1, rows: 16_384, cols: 65_536 };
    expect(nullifier(62_914_559, full)).toEqual({ kind: "fits", table: 0, unit: 31, cols: 65_536 });
    expect(nullifier(62_914_560, full)).toMatchObject({ kind: "split", build: { tables: 2, capacity: 62_942_560 } });
    // With two tables, consecutive nullifiers alternate between them.
    expect(nullifier(1001, { tables: 2, rows: 2048, cols: 2048 })).toEqual({ kind: "fits", table: 1, unit: 0, cols: 2048 });
  });
});
