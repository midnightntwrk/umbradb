import { describe, expect, it } from "vitest";

import {
  bucketBitsRange,
  bucketCapacity,
  bucketShapeFor,
  capacityOf,
  colsFor,
  estimatedFullestBucket,
  IPIR_SP_1,
  type Profile,
  recordGeometry,
  recordsPerBlock,
  shapeFor,
  smallestShape,
  unitsOf,
} from "../../../src/private-sync/tables/index.js";

const p = IPIR_SP_1;
const estimate = (records: number) => (bits: number) => estimatedFullestBucket(records, bits);

describe("a record's geometry", () => {
  it("gives E, S and the records a row of a block holds", () => {
    expect(recordGeometry(p, 98)).toEqual({ recordBytes: 98, cellsPerRecord: 49, blocksPerRecord: 1, recordsPerRow: 41 });
    expect(recordGeometry(p, 36)).toEqual({ recordBytes: 36, cellsPerRecord: 18, blocksPerRecord: 1, recordsPerRow: 113 });
    expect(recordGeometry(p, 64)).toEqual({ recordBytes: 64, cellsPerRecord: 32, blocksPerRecord: 1, recordsPerRow: 64 });
    expect(recordGeometry(p, 8192)).toEqual({ recordBytes: 8192, cellsPerRecord: 4096, blocksPerRecord: 2, recordsPerRow: 1 });
    // A record of an odd byte count takes a whole last cell; one of a whole block is one a row.
    expect(recordGeometry(p, 97).cellsPerRecord).toBe(49);
    expect(recordGeometry(p, 4096)).toMatchObject({ cellsPerRecord: 2048, blocksPerRecord: 1, recordsPerRow: 1 });
    expect(recordGeometry(p, 4098)).toMatchObject({ cellsPerRecord: 2049, blocksPerRecord: 2, recordsPerRow: 1 });
  });

  it("gives P, the records of a block (of S blocks when a record spans several)", () => {
    expect(recordsPerBlock(recordGeometry(p, 98), 2048)).toBe(83_968);
    expect(recordsPerBlock(recordGeometry(p, 98), 20_480)).toBe(839_680);
    expect(recordsPerBlock(recordGeometry(p, 64), 2048)).toBe(131_072);
    expect(recordsPerBlock(recordGeometry(p, 8192), 16_384)).toBe(16_384);
  });

  it("fills a column block before the next: the columns of a record count", () => {
    const read = recordGeometry(p, 98);
    expect(colsFor(p, read, 2048, 0)).toBe(2048);
    expect(colsFor(p, read, 2048, 83_968)).toBe(2048);
    expect(colsFor(p, read, 2048, 83_969)).toBe(4096);
    const group = recordGeometry(p, 8192);
    expect(colsFor(p, group, 2048, 1)).toBe(4096);
    expect(colsFor(p, group, 2048, 2049)).toBe(8192);
    expect(unitsOf(p, group, 8192)).toBe(2);
    expect(capacityOf(p, group, { rows: 2048, cols: 8192 })).toBe(4096);
    expect(capacityOf(p, read, { rows: 2048, cols: 4096 })).toBe(2 * 83_968);
  });

  it("refuses a record size of no byte, or one larger than a table", () => {
    expect(() => recordGeometry(p, 0)).toThrow(RangeError);
    expect(() => recordGeometry(p, 1.5)).toThrow(RangeError);
    expect(() => recordGeometry(p, 2 ** 31 + 2)).toThrow(/larger than one table/);
    expect(() => colsFor(p, recordGeometry(p, 98), 2048, -1)).toThrow(RangeError);
  });
});

describe("the shape rule, column block first", () => {
  const shape = (records: number, bytes: number) => shapeFor(p, bytes, records);

  it("gives the smallest table, 2,048 × 2,048, for no record", () => {
    expect(shape(0, 98)).toEqual({ rows: 2048, cols: 2048 });
    expect(shape(0, 36)).toEqual({ rows: 2048, cols: 2048 });
    expect(smallestShape(p, 98)).toEqual({ rows: 2048, cols: 2048 });
    // A group record spans two blocks, so its smallest table is one record wide.
    expect(shape(0, 8192)).toEqual({ rows: 2048, cols: 4096 });
    expect(smallestShape(p, 8192)).toEqual({ rows: 2048, cols: 4096 });
  });

  it("gives the measured shapes at 100,000, 1 and 2 million outputs", () => {
    expect(shape(100_000, 98)).toEqual({ rows: 2048, cols: 4096 });
    expect(shape(1_000_000, 98)).toEqual({ rows: 4096, cols: 12_288 });
    expect(shape(2_000_000, 98)).toEqual({ rows: 6144, cols: 16_384 });
  });

  it("gives 16,384 × 30,720 for 10 million commitments records: 14,336 rows of 17 blocks hold 9,992,192", () => {
    expect(shape(10_000_000, 98)).toEqual({ rows: 16_384, cols: 30_720 });
    expect(capacityOf(p, recordGeometry(p, 98), { rows: 14_336, cols: 34_816 })).toBe(9_992_192);
  });

  it("gives the group tables of 256 commitments", () => {
    expect(shape(Math.ceil(1e5 / 256), 8192)).toEqual({ rows: 2048, cols: 4096 });
    expect(shape(Math.ceil(1e6 / 256), 8192)).toEqual({ rows: 2048, cols: 8192 });
    expect(shape(Math.ceil(2e6 / 256), 8192)).toEqual({ rows: 4096, cols: 8192 });
    expect(shape(Math.ceil(1e7 / 256), 8192)).toEqual({ rows: 8192, cols: 20_480 });
    expect(shape(Math.ceil(5e7 / 256), 8192)).toEqual({ rows: 16_384, cols: 49_152 });
  });

  it("gives the first-coin tables", () => {
    expect(shape(10_410, 64)).toEqual({ rows: 2048, cols: 2048 });
    expect(shape(1_000_000, 64)).toEqual({ rows: 4096, cols: 8192 });
    expect(shape(10_000_000, 64)).toEqual({ rows: 12_288, cols: 26_624 });
  });

  it("gives no shape past 2^30 cells, and the last record count one table holds", () => {
    // 41 records a row of each block: at most 2^30 / 2,048 = 2^19 rows of blocks, 2^19 × 41 records.
    expect(shape(21_495_808, 98)).toEqual({ rows: 16_384, cols: 65_536 });
    expect(shape(21_495_809, 98)).toBeUndefined();
    expect(shape(50_000_000, 98)).toBeUndefined();
    expect(shape(262_144, 8192)).toEqual({ rows: 16_384, cols: 65_536 });
    expect(shape(262_145, 8192)).toBeUndefined();
  });

  it("breaks a tie of bytes by fewer cells, then by fewer rows", () => {
    // A profile whose requests and answers cost nothing a row or a column: every shape that holds the records ties.
    // 2,048 × 8,192, 4,096 × 4,096 and 8,192 × 2,048 hold 4 blocks' worth in as many cells: the fewest rows wins.
    const flat: Profile = { ...p, queryBits: 0, answerBits: 0 };
    expect(shapeFor(flat, 98, 83_968 * 4)).toEqual({ rows: 2048, cols: 8192 });
    // Buckets: 2,048 rows of 230 records need 3 blocks (12.6 M cells), 4,096 rows of 50 one (8.4 M): fewer cells win.
    const loads = (bits: number): number => (bits === 11 ? 230 : 50);
    expect(bucketShapeFor(flat, 36, loads)).toEqual({ bucketBits: 12, rows: 4096, cols: 2048 });
    expect(bucketShapeFor(p, 36, loads)).toEqual({ bucketBits: 11, rows: 2048, cols: 6144 });
  });
});

describe("the bucket shape of the nullifier table", () => {
  it("cuts by 11 to 15 bits, at least 2,048 rows and at most 32,768", () => {
    expect(bucketBitsRange(p)).toEqual({ min: 11, max: 15 });
  });

  it("estimates the fullest bucket as half again the mean", () => {
    expect(estimatedFullestBucket(1_000_000, 12)).toBe(367);
    expect(estimatedFullestBucket(0, 11)).toBe(0);
    expect(() => estimatedFullestBucket(-1, 11)).toThrow(RangeError);
  });

  it("holds the fullest bucket in a row: 113 records of 36 bytes a row of a block", () => {
    const g = recordGeometry(p, 36);
    expect(bucketCapacity(p, g, 2048)).toBe(113);
    expect(bucketCapacity(p, g, 43_008)).toBe(2373);
  });

  it("gives the nullifier tables from the estimate", () => {
    expect(bucketShapeFor(p, 36, estimate(0))).toEqual({ bucketBits: 11, rows: 2048, cols: 2048 });
    expect(bucketShapeFor(p, 36, estimate(66_053))).toEqual({ bucketBits: 11, rows: 2048, cols: 2048 });
    expect(bucketShapeFor(p, 36, estimate(100_000))).toEqual({ bucketBits: 11, rows: 2048, cols: 2048 });
    expect(bucketShapeFor(p, 36, estimate(1_000_000))).toEqual({ bucketBits: 12, rows: 4096, cols: 8192 });
    expect(bucketShapeFor(p, 36, estimate(2_000_000))).toEqual({ bucketBits: 12, rows: 4096, cols: 14_336 });
    // 13 bits: buckets of 1,832 in 17 blocks, whose request plus answer is 5,120 bytes less than 14 bits' 916 in 9.
    expect(bucketShapeFor(p, 36, estimate(10_000_000))).toEqual({ bucketBits: 13, rows: 8192, cols: 34_816 });
    expect(bucketShapeFor(p, 36, estimate(25_000_000))).toEqual({ bucketBits: 14, rows: 16_384, cols: 43_008 });
    expect(bucketShapeFor(p, 36, estimate(50_000_000))).toBeUndefined();
  });

  it("gives the shapes measured with the earlier 40-byte record, 102 a row", () => {
    expect(bucketShapeFor(p, 40, estimate(100_000))).toEqual({ bucketBits: 11, rows: 2048, cols: 2048 });
    expect(bucketShapeFor(p, 40, estimate(1_000_000))).toEqual({ bucketBits: 12, rows: 4096, cols: 8192 });
    expect(bucketShapeFor(p, 40, estimate(2_000_000))).toEqual({ bucketBits: 12, rows: 4096, cols: 16_384 });
    expect(bucketShapeFor(p, 40, estimate(10_000_000))).toEqual({ bucketBits: 14, rows: 16_384, cols: 18_432 });
    // One of the three tables at 100 million.
    expect(bucketShapeFor(p, 40, estimate(Math.ceil(100_000_000 / 3)))).toEqual({ bucketBits: 14, rows: 16_384, cols: 61_440 });
  });

  it("takes the loads it is given, bucket by bucket count", () => {
    // Every bucket of every cut holds 230 records: 3 blocks at 2,048 rows is cheapest.
    expect(bucketShapeFor(p, 36, () => 230)).toEqual({ bucketBits: 11, rows: 2048, cols: 6144 });
    expect(() => bucketShapeFor(p, 36, () => -1)).toThrow(RangeError);
  });
});
