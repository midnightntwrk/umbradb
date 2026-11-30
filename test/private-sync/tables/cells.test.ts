import { describe, expect, it } from "vitest";

import {
  bytesOfCells,
  GROUP_RECORD_BYTES,
  IPIR_SP_1,
  joinedRuns,
  leafRuns,
  NULLIFIER_RECORD,
  nullifierRecord,
  placeRecord,
  readNullifierRecord,
  recordCells,
  recordOfRow,
  recordRuns,
  rewriteRuns,
} from "../../../src/private-sync/tables/index.js";
import { seeded, TINY } from "./random.js";

const p = IPIR_SP_1;
const bytesOf = (length: number, from = 1): Uint8Array => Uint8Array.from({ length }, (_, i) => (from + i * 7) & 0xff);

describe("a record's cells", () => {
  it("are its bytes little-endian, two a cell", () => {
    expect([...recordCells(Uint8Array.of(0x01, 0x02, 0x03, 0x04))]).toEqual([0x0201, 0x0403]);
  });

  it("give an odd-length record's last cell a zero high byte", () => {
    expect([...recordCells(Uint8Array.of(0x01, 0x02, 0xff))]).toEqual([0x0201, 0x00ff]);
  });

  it("pad with zero cells to the count asked, and refuse fewer cells than the bytes need", () => {
    expect([...recordCells(Uint8Array.of(0x01), 3)]).toEqual([1, 0, 0]);
    expect(() => recordCells(bytesOf(5), 2)).toThrow(RangeError);
  });

  it("are read back as the bytes, also of an odd length", () => {
    const random = seeded(18);
    for (const length of [1, 2, 3, 36, 64, 97, 98]) {
      const bytes = Uint8Array.from({ length }, () => random.int(0, 255));
      expect(bytesOfCells(recordCells(bytes), length)).toEqual(bytes);
    }
    expect(() => bytesOfCells([1], 3)).toThrow(RangeError);
  });

  it("are read back from an answer's row at the record's place", () => {
    const layout = { rows: 2048, tables: 2 };
    const key = 2 * 83_968 + 41 * 3 + 7;
    const record = bytesOf(98, 5);
    const place = placeRecord(p, 98, layout, key);
    const row = new Uint16Array(4 * p.ring);
    row.set(recordCells(record), place.firstColumn);
    expect(recordOfRow(p, 98, layout, key, row)).toEqual(record);
    expect(() => recordOfRow(p, 98, layout, key, new Uint16Array(10))).toThrow(RangeError);
  });
});

describe("the runs a change writes", () => {
  it("write a whole record at its place, inside its block", () => {
    const layout = { rows: 2048, tables: 1 };
    const [run, ...rest] = recordRuns(p, 98, layout, 83_968 + 42, bytesOf(98));
    expect(rest).toEqual([]);
    expect(run).toMatchObject({ table: 0, block: 1, row: 1, col: 2048 + 49 });
    expect(run!.cells).toEqual(recordCells(bytesOf(98)));
    expect(() => recordRuns(p, 98, layout, 0, bytesOf(97))).toThrow(RangeError);
  });

  it("cut a record wider than a block into one run a block", () => {
    // Under `tiny` a 98-byte record is 49 cells over 4 blocks of 16 columns; key 19 is row 3 of the second unit.
    const runs = recordRuns(TINY, 98, { rows: 16, tables: 1 }, 19, bytesOf(98));
    expect(runs.map((r) => [r.block, r.row, r.col, r.cells.length])).toEqual([
      [4, 3, 64, 16],
      [5, 3, 80, 16],
      [6, 3, 96, 16],
      [7, 3, 112, 1],
    ]);
  });

  it("rewrite whole cells of a record in place: a first coin's spent time", () => {
    const layout = { rows: 2048, tables: 1 };
    const place = placeRecord(p, 64, layout, 70_000);
    const [run] = rewriteRuns(p, 64, layout, 70_000, 60, Uint8Array.of(1, 2, 3, 4));
    expect(run).toMatchObject({ block: place.firstBlock, row: place.row, col: place.firstColumn + 30 });
    expect([...run!.cells]).toEqual([0x0201, 0x0403]);
    // An odd last byte is whole only at the record's end.
    expect(rewriteRuns(TINY, 5, { rows: 16, tables: 1 }, 0, 4, Uint8Array.of(9))[0]!.cells).toEqual(Uint16Array.of(9));
  });

  it("refuse a rewrite that is not whole cells, or not inside the record", () => {
    const layout = { rows: 2048, tables: 1 };
    expect(() => rewriteRuns(p, 64, layout, 0, 61, Uint8Array.of(1, 2))).toThrow(/whole cells/);
    expect(() => rewriteRuns(p, 64, layout, 0, 60, Uint8Array.of(1, 2, 3))).toThrow(/whole cells/);
    expect(() => rewriteRuns(p, 64, layout, 0, 62, Uint8Array.of(1, 2, 3, 4))).toThrow(/not inside/);
    expect(() => rewriteRuns(p, 64, layout, 0, 0, new Uint8Array(0))).toThrow(/not inside/);
  });

  it("write a leaf in the half of its group it falls in", () => {
    const layout = { rows: 2048, tables: 1 };
    const group = 2049;
    const place = placeRecord(p, GROUP_RECORD_BYTES, layout, group);
    const first = leafRuns(p, layout, group * 256 + 127, bytesOf(32));
    expect(first).toEqual([expect.objectContaining({ block: place.firstBlock, row: place.row, col: place.firstColumn + 127 * 16 })]);
    const second = leafRuns(p, layout, group * 256 + 128, bytesOf(32));
    expect(second).toEqual([expect.objectContaining({ block: place.firstBlock + 1, col: place.firstColumn + 2048 })]);
    expect(second[0]!.cells).toEqual(recordCells(bytesOf(32)));
  });

  it("rewrite part of a leaf in place", () => {
    const layout = { rows: 2048, tables: 3 };
    const position = 5 * 256 + 200;
    const place = placeRecord(p, GROUP_RECORD_BYTES, layout, 5);
    const [run] = leafRuns(p, layout, position, Uint8Array.of(7, 8), 30);
    expect(run).toMatchObject({ table: 2, block: place.firstBlock + 1, col: place.firstColumn + 200 * 16 + 15 });
    expect(() => leafRuns(p, layout, position, bytesOf(34))).toThrow(RangeError);
  });

  it("write a nullifier's record at its entry's position, as any record, read back from its 17 cells", () => {
    const nullifier = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
    const record = nullifierRecord(nullifier, 3_605_000, 2);
    const layout = { rows: 8192, tables: 1 };
    // 120 records of 17 cells a row of a block: entry 8,192 × 120 + 5 is the sixth record of block 1's first row.
    const position = 8192 * 120 + 5;
    const [run, ...rest] = recordRuns(p, NULLIFIER_RECORD.bytes, layout, position, record);
    expect(rest).toEqual([]);
    expect(run).toMatchObject({ table: 0, block: 1, row: 0, col: 2048 + 5 * 17 });
    expect(placeRecord(p, NULLIFIER_RECORD.bytes, layout, position)).toMatchObject({ table: 0, row: 0, firstColumn: run!.col });
    expect(run!.cells).toHaveLength(17);
    expect(bytesOfCells(run!.cells)).toHaveLength(NULLIFIER_RECORD.cellsBytes);
    expect(readNullifierRecord(bytesOfCells(run!.cells), nullifier)).toEqual({ height: 3_605_000, transactionIndex: 2 });
    expect(() => recordRuns(p, NULLIFIER_RECORD.bytes, layout, position, record.subarray(1))).toThrow(RangeError);
  });

  it("are joined where one continues another along a row of one block, order kept", () => {
    const a = { table: 0, block: 1, row: 3, col: 2048, cells: Uint16Array.of(1, 2) };
    const b = { table: 0, block: 1, row: 3, col: 2050, cells: Uint16Array.of(3) };
    const c = { table: 0, block: 1, row: 4, col: 2051, cells: Uint16Array.of(4) };
    const d = { table: 0, block: 1, row: 3, col: 2049, cells: Uint16Array.of(9) };
    const joined = joinedRuns([a, b, c, d]);
    expect(joined.map((r) => [r.row, r.col, [...r.cells]])).toEqual([
      [3, 2048, [1, 2, 3]],
      [4, 2051, [4]],
      [3, 2049, [9]],
    ]);
    expect(joinedRuns([])).toEqual([]);
  });
});
