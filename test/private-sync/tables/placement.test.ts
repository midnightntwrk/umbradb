import { describe, expect, it } from "vitest";

import {
  blocksHoldingRecords,
  bucketSlot,
  capacityOf,
  fullGroups,
  GROUP_RECORD_BYTES,
  groupCount,
  groupOf,
  IPIR_SP_1,
  isOpenGroup,
  keyAtCell,
  keyOf,
  maxColsFor,
  mostRecordsPerTable,
  nullifierPrefix,
  placeNullifier,
  placeRecord,
  recordGeometry,
  recordsInTable,
  requestsPerTable,
  shapeFor,
} from "../../../src/private-sync/tables/index.js";
import { seeded, TINY } from "./random.js";

const p = IPIR_SP_1;

describe("a record's place", () => {
  it("gives the first and last record of a commitments table's first block", () => {
    const layout = { rows: 2048, tables: 1 };
    expect(placeRecord(p, 98, layout, 0)).toEqual({
      key: 0, table: 0, index: 0, unit: 0, row: 0, slot: 0, firstBlock: 0, lastBlock: 0, firstColumn: 0, lastColumn: 48,
    });
    expect(placeRecord(p, 98, layout, 40)).toMatchObject({ row: 0, slot: 40, firstColumn: 1960, lastColumn: 2008 });
    expect(placeRecord(p, 98, layout, 41)).toMatchObject({ row: 1, slot: 0, firstColumn: 0 });
    expect(placeRecord(p, 98, layout, 83_967)).toMatchObject({ unit: 0, row: 2047, slot: 40 });
    expect(placeRecord(p, 98, layout, 83_968)).toMatchObject({ unit: 1, row: 0, slot: 0, firstBlock: 1, firstColumn: 2048 });
  });

  it("puts a group record across its two blocks, one a row", () => {
    expect(placeRecord(p, GROUP_RECORD_BYTES, { rows: 2048, tables: 1 }, 2049)).toEqual({
      key: 2049, table: 0, index: 2049, unit: 1, row: 1, slot: 0, firstBlock: 2, lastBlock: 3, firstColumn: 4096, lastColumn: 8191,
    });
  });

  it("spreads keys over N tables by key mod N", () => {
    const layout = { rows: 2048, tables: 3 };
    expect(placeRecord(p, 98, layout, 7)).toMatchObject({ table: 1, index: 2 });
    expect(placeRecord(p, 98, layout, 9)).toMatchObject({ table: 0, index: 3 });
  });

  it("finds the key back from a table, unit, row and slot, and from any of its cells", () => {
    const layout = { rows: 4096, tables: 2 };
    const place = placeRecord(p, 98, layout, 1_234_567);
    expect(keyOf(p, 98, layout, place)).toBe(1_234_567);
    expect(keyAtCell(p, 98, layout, place.table, place.row, place.firstColumn)).toBe(1_234_567);
    expect(keyAtCell(p, 98, layout, place.table, place.row, place.lastColumn)).toBe(1_234_567);
    // The 39 cells after a block row's 41st record are zeros.
    expect(keyAtCell(p, 98, layout, 0, 0, 2009)).toBeUndefined();
    expect(keyAtCell(p, 98, layout, 0, 0, 2047)).toBeUndefined();
    expect(keyAtCell(p, 98, layout, 0, 0, 2048)).toBe(keyOf(p, 98, layout, { table: 0, unit: 1, row: 0, slot: 0 }));
  });

  it("refuses a place outside the layout", () => {
    const layout = { rows: 2048, tables: 2 };
    expect(() => placeRecord(p, 98, layout, -1)).toThrow(RangeError);
    expect(() => placeRecord(p, 98, { rows: 1000, tables: 1 }, 0)).toThrow(/multiple of 2048/);
    expect(() => placeRecord(p, 98, { rows: 34_816, tables: 1 }, 0)).toThrow(RangeError);
    expect(() => placeRecord(p, 98, { rows: 2048, tables: 0 }, 0)).toThrow(RangeError);
    expect(() => keyOf(p, 98, layout, { table: 2, unit: 0, row: 0, slot: 0 })).toThrow(/no table 2/);
    expect(() => keyOf(p, 98, layout, { table: 0, unit: 0, row: 2048, slot: 0 })).toThrow(/no row 2048/);
    expect(() => keyOf(p, 98, layout, { table: 0, unit: 0, row: 0, slot: 41 })).toThrow(/no slot 41/);
    expect(() => keyOf(p, 98, layout, { table: 0, unit: -1, row: 0, slot: 0 })).toThrow(RangeError);
    expect(() => keyAtCell(p, 98, layout, 0, 0, -1)).toThrow(RangeError);
  });
});

describe("keys whose place passes 2^53 − 1", () => {
  const MAX = BigInt(Number.MAX_SAFE_INTEGER);

  /** The place of `key` in exact integers, as the rules of the table layout write it. */
  function exact(bytes: number, rows: number, tables: number, key: number) {
    const g = recordGeometry(p, bytes);
    const k = BigInt(key);
    const n = BigInt(tables);
    const per = BigInt(rows * g.recordsPerRow);
    const index = k / n;
    const unit = index / per;
    const slot = (index % per) % BigInt(g.recordsPerRow);
    const firstBlock = unit * BigInt(g.blocksPerRecord);
    const firstColumn = firstBlock * BigInt(p.ring) + slot * BigInt(g.cellsPerRecord);
    return { lastBlock: firstBlock + BigInt(g.blocksPerRecord) - 1n, firstColumn, lastColumn: firstColumn + BigInt(g.cellsPerRecord) - 1n };
  }

  it("refuses a key whose columns would pass 2^53 − 1, naming the key", () => {
    const layout = { rows: 2048, tables: 1 };
    // Its last column would be 18,014,398,509,481,983, which no JavaScript number holds exactly.
    expect(() => placeRecord(p, GROUP_RECORD_BYTES, layout, 2 ** 53 - 1)).toThrow(RangeError);
    expect(() => placeRecord(p, GROUP_RECORD_BYTES, layout, 2 ** 53 - 1)).toThrow(/key 9007199254740991/);
    // A record one block wide is many to a row: the same key's columns stay far below the limit.
    expect(placeRecord(p, 98, { rows: 2048, tables: 3 }, 2 ** 53 - 1).lastColumn).toBeLessThan(2 ** 47);
  });

  /** Places `key` and checks it against the exact place: equal, or refused (naming the key) when its columns pass. */
  function placedOrRefused(bytes: number, rows: number, tables: number, key: number): "placed" | "refused" {
    const want = exact(bytes, rows, tables, key);
    const what = `${bytes} B, ${rows} rows, ${tables} tables, key ${key}`;
    if (want.lastColumn > MAX) {
      expect(() => placeRecord(p, bytes, { rows, tables }, key), what).toThrow(new RegExp(`^the record of key ${key} lies past`));
      return "refused";
    }
    const at = placeRecord(p, bytes, { rows, tables }, key);
    expect([BigInt(at.firstColumn), BigInt(at.lastColumn), BigInt(at.lastBlock)], what).toEqual([want.firstColumn, want.lastColumn, want.lastBlock]);
    return "placed";
  }

  it("around the key where a group record's columns pass 2^53 − 1, places it exactly or refuses it", () => {
    const rng = seeded(0x2053);
    const seen = { placed: 0, refused: 0 };
    // Only one table of 2,048 rows reaches the limit with a safe key: a unit of 2 blocks per 2,048 keys, so the first
    // unit whose columns pass 2^53 − 1 starts at key 2^52. Keys four units either side of it.
    const firstUnit = 2 ** 53 / (2 * p.ring);
    for (let i = 0; i < 4000; i++) seen[placedOrRefused(GROUP_RECORD_BYTES, 2048, 1, firstUnit * 2048 + rng.int(-4 * 2048, 4 * 2048 - 1))]++;
    expect(seen.placed).toBeGreaterThan(1000);
    expect(seen.refused).toBeGreaterThan(1000);
    // With more rows or tables the same keys stay below the limit, the safe keys' last one included.
    for (const [rows, tables] of [[4096, 1], [2048, 2], [6144, 3]] as const) {
      for (const key of [2 ** 52, Number.MAX_SAFE_INTEGER]) expect(placedOrRefused(GROUP_RECORD_BYTES, rows, tables, key)).toBe("placed");
    }
  });

  it("places every key up to 2^53 − 1 exactly for records one block wide", () => {
    const rng = seeded(0x2054);
    for (let i = 0; i < 3000; i++) {
      const bytes = [98, 36, 64][i % 3]!;
      expect(placedOrRefused(bytes, 2048 * rng.int(1, 16), rng.int(1, 5), Number.MAX_SAFE_INTEGER - rng.int(0, 2 ** 40))).toBe("placed");
    }
  });

  it("refuses a unit, row and slot whose key would pass 2^53 − 1, naming the unit", () => {
    const layout = { rows: 2048, tables: 3 };
    expect(() => keyOf(p, 98, layout, { table: 2, unit: 2 ** 40, row: 0, slot: 0 })).toThrow(/unit 1099511627776/);
    // The last unit whose keys are all safe still gives its key.
    const lastUnit = Math.floor(Number.MAX_SAFE_INTEGER / 3 / 83_968) - 1;
    expect(keyOf(p, 98, layout, { table: 2, unit: lastUnit, row: 2047, slot: 40 })).toBe(((lastUnit + 1) * 83_968 - 1) * 3 + 2);
    expect(() => keyAtCell(p, 98, { rows: 2048, tables: 1 }, 0, 0, 2 ** 53 - 2048)).toThrow(/unit 4398046511103/);
  });

  it("refuses a bucket's record whose columns would pass 2^53 − 1, naming its index", () => {
    expect(() => bucketSlot(p, 36, 2 ** 53 - 1)).toThrow(/record 9007199254740991/);
    expect(bucketSlot(p, 36, 2 ** 40)).toMatchObject({ unit: Math.floor(2 ** 40 / 113), slot: 2 ** 40 % 113 });
  });
});

describe("records per table, blocks holding records and requests", () => {
  it("gives every table ⌈(entries − k) / N⌉ records, an empty name none", () => {
    expect([0, 1, 2].map((k) => recordsInTable(50_000_000, 3, k))).toEqual([16_666_667, 16_666_667, 16_666_666]);
    expect([0, 1, 2].map((k) => recordsInTable(1, 3, k))).toEqual([1, 0, 0]);
    expect(recordsInTable(0, 1, 0)).toBe(0);
    expect(() => recordsInTable(10, 2, 2)).toThrow(/no table 2/);
    expect(() => recordsInTable(-1, 2, 0)).toThrow(RangeError);
  });

  it("gives the blocks holding records, at most the shape's", () => {
    expect(blocksHoldingRecords(p, 98, { rows: 2048, cols: 2048 }, 0)).toBe(0);
    expect(blocksHoldingRecords(p, 98, { rows: 2048, cols: 4096 }, 83_969)).toBe(2);
    expect(blocksHoldingRecords(p, 98, { rows: 2048, cols: 2048 }, 83_969)).toBe(1);
    expect(blocksHoldingRecords(p, GROUP_RECORD_BYTES, { rows: 2048, cols: 8192 }, 2049)).toBe(4);
  });

  it("sends ⌈32 / N⌉ requests to each table", () => {
    expect([1, 2, 3, 4, 5, 32, 33].map((n) => requestsPerTable(p, n))).toEqual([32, 16, 11, 8, 7, 1, 1]);
    expect(() => requestsPerTable(p, 0)).toThrow(RangeError);
  });
});

describe("a nullifier's bucket", () => {
  it("reads the prefix as the first 4 bytes, big-endian", () => {
    expect(nullifierPrefix(Uint8Array.of(0x9c, 0x3a, 0x51, 0xe7, 0xff))).toBe(0x9c3a51e7);
    expect(nullifierPrefix(Uint8Array.of(0xff, 0xff, 0xff, 0xff))).toBe(0xffff_ffff);
    expect(() => nullifierPrefix(Uint8Array.of(1, 2, 3))).toThrow(RangeError);
  });

  it("puts a prefix in table prefix mod N, row its first bits", () => {
    expect(placeNullifier(p, { rows: 2048, tables: 1 }, 0xffff_ffff)).toEqual({ prefix: 0xffff_ffff, table: 0, bucketBits: 11, row: 2047 });
    expect(placeNullifier(p, { rows: 32768, tables: 5 }, 0x0001_0000)).toEqual({ prefix: 0x10000, table: 1, bucketBits: 15, row: 0 });
    expect(() => placeNullifier(p, { rows: 6144, tables: 1 }, 0)).toThrow(/power of two/);
    expect(() => placeNullifier(p, { rows: 2048, tables: 1 }, 2 ** 32)).toThrow(RangeError);
    expect(() => placeNullifier(p, { rows: 2048, tables: 1 }, -1)).toThrow(RangeError);
  });

  it("lays a bucket's records out a block's row at a time", () => {
    expect(bucketSlot(p, 36, 0)).toEqual({ index: 0, unit: 0, slot: 0, firstBlock: 0, lastBlock: 0, firstColumn: 0, lastColumn: 17 });
    expect(bucketSlot(p, 36, 112)).toMatchObject({ unit: 0, slot: 112, firstColumn: 2016, lastColumn: 2033 });
    expect(bucketSlot(p, 36, 113)).toMatchObject({ unit: 1, slot: 0, firstColumn: 2048 });
    // The last of a bucket of 21 blocks: 2,372 = 20 × 113 + 112.
    expect(bucketSlot(p, 36, 2372)).toMatchObject({ unit: 20, slot: 112, lastColumn: 20 * 2048 + 2033 });
    expect(() => bucketSlot(p, 36, -1)).toThrow(RangeError);
  });
});

describe("groups of 256 leaves", () => {
  it("gives a position's group, its offset and its leaf's bytes in the record", () => {
    expect(groupOf(30_000)).toEqual({ position: 30_000, group: 117, offset: 48, firstByte: 1536, lastByte: 1567 });
    expect(groupOf(255)).toMatchObject({ group: 0, offset: 255, lastByte: 8191 });
    expect(() => groupOf(-1)).toThrow(RangeError);
  });

  it("gives the groups of a tree and the one still filling", () => {
    expect(groupCount(0)).toBe(0);
    expect(fullGroups(0)).toBe(0);
    expect(groupCount(256)).toBe(1);
    expect(groupCount(257)).toBe(2);
    expect(fullGroups(257)).toBe(1);
    expect(isOpenGroup(1, 257)).toBe(true);
    expect(isOpenGroup(0, 257)).toBe(false);
    expect(isOpenGroup(1, 256)).toBe(false);
    expect(isOpenGroup(0, 0)).toBe(false);
    expect(() => isOpenGroup(-1, 0)).toThrow(RangeError);
    expect(() => groupCount(-1)).toThrow(RangeError);
    expect(() => fullGroups(1.5)).toThrow(RangeError);
  });
});

describe("placement properties, over generated inputs", () => {
  it("maps every cell of a small table to at most one key, and every key to its cells and back", () => {
    // Every record size from 1 to 70 bytes (E from 1 to 35 cells of a 16-column ring: S from 1 to 3), 16 and 48 rows,
    // 1 and 3 tables, two units: each key's E cells are its own, and every other cell is zeros.
    const problems: string[] = [];
    let checked = 0;
    for (let bytes = 1; bytes <= 70; bytes++) {
      const g = recordGeometry(TINY, bytes);
      for (const rows of [16, 48]) {
        for (const tables of [1, 3]) {
          const layout = { rows, tables };
          const cols = 2 * g.blocksPerRecord * TINY.ring;
          const owner = new Int32Array(tables * rows * cols).fill(-1);
          const keys = tables * capacityOf(TINY, g, { rows, cols });
          for (let key = 0; key < keys; key++) {
            const at = placeRecord(TINY, bytes, layout, key);
            const span = at.lastColumn - at.firstColumn + 1;
            if (keyOf(TINY, bytes, layout, at) !== key || span !== g.cellsPerRecord || at.lastColumn >= cols ||
              Math.floor(at.firstColumn / TINY.ring) !== at.firstBlock || Math.floor(at.lastColumn / TINY.ring) > at.lastBlock) {
              problems.push(`${bytes} B, ${rows} rows, ${tables} tables: key ${key} at ${JSON.stringify(at)}`);
            }
            for (let c = at.firstColumn; c <= at.lastColumn; c++) {
              const cell = (at.table * rows + at.row) * cols + c;
              if (owner[cell] !== -1) problems.push(`${bytes} B: keys ${owner[cell]} and ${key} share a cell`);
              owner[cell] = key;
            }
          }
          for (let table = 0; table < tables; table++) {
            for (let row = 0; row < rows; row++) {
              for (let c = 0; c < cols; c++) {
                const own = owner[(table * rows + row) * cols + c]!;
                checked++;
                if (keyAtCell(TINY, bytes, layout, table, row, c) !== (own === -1 ? undefined : own)) {
                  problems.push(`${bytes} B, ${rows} rows, ${tables} tables: cell ${table}/${row}/${c}`);
                }
              }
            }
          }
        }
      }
    }
    expect(problems.slice(0, 10)).toEqual([]);
    expect(checked).toBe(933_888);
  });

  it("keeps a record inside its shape, one block's edge crossed only by a record spanning S blocks", () => {
    const rng = seeded(0x7ab1e);
    for (let i = 0; i < 2000; i++) {
      const bytes = [98, 36, 64, GROUP_RECORD_BYTES, rng.int(1, 9000)][i % 5]!;
      const g = recordGeometry(p, bytes);
      // Up to 90 % of what one table can hold.
      const records = rng.int(0, Math.floor(0.9 * mostRecordsPerTable(p, bytes)));
      const shape = shapeFor(p, bytes, records)!;
      const key = records === 0 ? 0 : rng.int(0, records - 1);
      const at = placeRecord(p, bytes, { rows: shape.rows, tables: 1 }, key);
      expect(at.row).toBeLessThan(shape.rows);
      expect(at.lastColumn).toBeLessThan(shape.cols);
      expect(shape.cols).toBeLessThanOrEqual(maxColsFor(p, g));
      if (g.blocksPerRecord === 1) expect(Math.floor(at.lastColumn / p.ring)).toBe(at.unit);
      else expect(at.firstColumn % p.ring).toBe(0);
    }
  });

  it("gives the N tables of a name the same number of records, to one", () => {
    const rng = seeded(42);
    for (let i = 0; i < 2000; i++) {
      const entries = rng.int(0, 100_000_000);
      const tables = rng.int(1, 40);
      const counts = Array.from({ length: tables }, (_, k) => recordsInTable(entries, tables, k));
      expect(counts.reduce((a, b) => a + b, 0)).toBe(entries);
      expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
      expect(counts[0]).toBe(Math.max(...counts));
    }
  });

  it("places every record again at key mod (N + 1) at a split", () => {
    const rng = seeded(7);
    for (let i = 0; i < 2000; i++) {
      const tables = rng.int(1, 8);
      const key = rng.int(0, 2 ** 32 - 1);
      const before = placeRecord(p, 98, { rows: 20_480, tables }, key);
      const after = placeRecord(p, 98, { rows: 20_480, tables: tables + 1 }, key);
      expect(before.table).toBe(key % tables);
      expect(after.table).toBe(key % (tables + 1));
      expect(after.index).toBe(Math.floor(key / (tables + 1)));
    }
  });
});
