import { describe, expect, it } from "vitest";

import {
  answerBytes,
  blockMasksBytes,
  callSize,
  cellsBytes,
  checkShape,
  columnBlocks,
  exchangeBytes,
  IPIR_SP_1,
  isShape,
  masksBytes,
  memoryBytes,
  requestBytes,
} from "../../../src/private-sync/tables/index.js";

const p = IPIR_SP_1;
/** Rounds as the spec prints: `digits` decimals of `unit` (1e3 for KB, 1e6 for MB, 1e9 for GB). */
const printed = (bytes: number, unit: number, digits: number): number => Number((bytes / unit).toFixed(digits));

describe("the ipir-sp-1 profile", () => {
  it("holds the manifest's five values and the wire sizes its name fixes", () => {
    expect(p).toMatchObject({
      name: "ipir-sp-1",
      ring: 2048,
      cellBytes: 2,
      maxRows: 32768,
      maxCells: 2 ** 30,
      callRequests: 32,
      headerBytes: 36,
      keyBytes: 27_648,
      queryBits: 49,
      answerBits: 22,
      answerDigestBytes: 32,
      maskBits: 58,
      packingBytes: 33_600_000,
    });
    expect(Object.isFrozen(p)).toBe(true);
  });

  it("gives check 2's request and answers: 40,228 bytes at 2,048 rows, 5,700 and 11,332 at 2,048 and 4,096 columns", () => {
    expect(requestBytes(p, 2048)).toBe(40_228);
    expect(answerBytes(p, 2048)).toBe(5_700);
    expect(answerBytes(p, 4096)).toBe(11_332);
  });

  it("gives a request of 27.6 KB of key plus 49 bits a row, and an answer of 22 bits a column", () => {
    expect(printed(p.keyBytes, 1e3, 1)).toBe(27.6);
    expect(requestBytes(p, 2048)).toBe(p.headerBytes + p.keyBytes + (49 * 2048) / 8);
    expect(requestBytes(p, 4096) - requestBytes(p, 2048)).toBe((49 * 2048) / 8);
    expect(answerBytes(p, 4096) - answerBytes(p, 2048)).toBe((22 * 2048) / 8);
    // The longest request, at the row cap.
    expect(requestBytes(p, 32768)).toBe(228_388);
  });

  it("gives one column block's masks as 58 bits a column, 14,848 bytes, and a table's as its blocks'", () => {
    expect(blockMasksBytes(p)).toBe(14_848);
    expect(columnBlocks(p, 12_288)).toBe(6);
    expect(masksBytes(p, 12_288)).toBe(6 * 14_848);
  });

  it("gives the memory of a shape as its cells plus the packing of each column block", () => {
    const shape = { rows: 2048, cols: 2048 };
    expect(cellsBytes(p, shape)).toBe(8_388_608);
    expect(memoryBytes(p, shape)).toBe(8_388_608 + 33_600_000);
    expect(memoryBytes(p, shape, 3)).toBe(3 * (8_388_608 + 33_600_000));
  });

  it("gives a call's size: ⌈32 / N⌉ requests to each of N tables, up and down", () => {
    const shape = { rows: 2048, cols: 2048 };
    expect(exchangeBytes(p, shape)).toBe(40_228 + 5_700);
    expect(callSize(p, shape)).toEqual({ requests: 32, up: 32 * 40_228, down: 32 * 5_700 });
    expect(callSize(p, shape, 3)).toEqual({ requests: 33, up: 33 * 40_228, down: 33 * 5_700 });
    expect(callSize(p, shape, 2).requests).toBe(32);
    expect(callSize(p, shape, 40).requests).toBe(40);
  });

  it("accepts only shapes of non-zero multiples of the ring, at most 32,768 rows and 2^30 cells", () => {
    expect(isShape(p, { rows: 2048, cols: 2048 })).toBe(true);
    expect(isShape(p, { rows: 32768, cols: 32768 })).toBe(true);
    expect(isShape(p, { rows: 16384, cols: 65536 })).toBe(true);
    for (const bad of [
      { rows: 0, cols: 2048 },
      { rows: 2048, cols: 0 },
      { rows: 2047, cols: 2048 },
      { rows: 2048, cols: 3000 },
      { rows: 2048.5, cols: 2048 },
      { rows: 34816, cols: 2048 },
      { rows: 32768, cols: 34816 },
      { rows: Number.NaN, cols: 2048 },
    ]) {
      expect(isShape(p, bad)).toBe(false);
      expect(() => checkShape(p, bad)).toThrow(RangeError);
    }
    expect(() => checkShape(p, { rows: 34816, cols: 2048 })).toThrow(/at most 32768 rows/);
    expect(() => checkShape(p, { rows: 32768, cols: 34816 })).toThrow(/at most 1073741824 cells/);
    expect(() => checkShape(p, { rows: 2047, cols: 2048 })).toThrow(/multiples of 2048/);
  });

  it("refuses a byte count of a shape the profile refuses", () => {
    expect(() => requestBytes(p, 1000)).toThrow(RangeError);
    expect(() => answerBytes(p, 0)).toThrow(RangeError);
    expect(() => masksBytes(p, 2049)).toThrow(RangeError);
    expect(() => memoryBytes(p, { rows: 2048, cols: 2048 }, 0)).toThrow(RangeError);
    expect(() => callSize(p, { rows: 2048, cols: 2048 }, 1.5)).toThrow(RangeError);
  });
});
