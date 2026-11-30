import { describe, expect, it } from "vitest";
import {
  colsProblem,
  instantiateIpirClient,
  masksBytes,
  MAX_COLS,
  PROFILE_NAME,
  requestBytes,
  responseBytes,
  ROW_COUNTS,
  rowsProblem,
  shapeProblem,
} from "../../../../src/private-sync/ipir-sp/client/index.js";
import { requestVectors, tableVectors, wasmBytes } from "./vectors.js";

/** The profile's lengths: this layer's, the module's own, and the vectors' agree. */

describe("the profile's byte lengths", () => {
  it("are the documented ones", () => {
    expect(PROFILE_NAME).toBe("ipir-sp-1");
    expect(ROW_COUNTS).toHaveLength(16);
    expect(ROW_COUNTS[0]).toBe(2048);
    expect(ROW_COUNTS[15]).toBe(32_768);
    expect(requestBytes(2048)).toBe(40_228);
    expect(requestBytes(32_768)).toBe(228_388);
    expect(responseBytes(2048)).toBe(5_700);
    expect(responseBytes(4096)).toBe(11_332);
    expect(masksBytes(2048)).toBe(14_884);
    expect(MAX_COLS).toBe(524_288);
  });

  it("equal the module's own at every row count and at several widths", async () => {
    const ipir = await instantiateIpirClient(wasmBytes());
    for (const rows of ROW_COUNTS) {
      for (const cols of [2048, 4096, 30_720, MAX_COLS]) {
        expect(ipir.sizes(rows, cols)).toEqual({
          requestBytes: requestBytes(rows),
          responseBytes: responseBytes(cols),
          masksBytes: masksBytes(cols),
        });
      }
    }
  });

  it("are 0 in the module for a count the profile refuses", async () => {
    const ipir = await instantiateIpirClient(wasmBytes());
    for (const [rows, cols] of [
      [0, 0],
      [1000, 3000],
      [34_816, MAX_COLS + 2048],
      [2 ** 32 - 2048, 2 ** 32 - 2048],
    ] as const) {
      expect(ipir.sizes(rows, cols)).toEqual({ requestBytes: 0, responseBytes: 0, masksBytes: 0 });
    }
  });

  it("are the vectors' lengths", () => {
    for (const v of requestVectors()) expect(v.length).toBe(requestBytes(v.rows));
    for (const t of tableVectors()) {
      expect(t.masksBytes).toBe(masksBytes(t.cols));
      for (const read of t.reads) expect(read.answerBytes).toBe(responseBytes(t.cols));
    }
  });
});

describe("the shapes the profile allows", () => {
  it("rows and columns are multiples of 2,048 within the profile's limits", () => {
    expect(rowsProblem(2048)).toBeUndefined();
    expect(rowsProblem(32_768)).toBeUndefined();
    for (const rows of [0, 1000, 2049, 34_816, 1.5, Number.NaN]) {
      expect(rowsProblem(rows)).toBe(`a table's rows must be a multiple of 2048 from 2048 to 32768, got ${rows}`);
    }
    expect(colsProblem(MAX_COLS)).toBeUndefined();
    expect(colsProblem(MAX_COLS + 2048)).toBe(
      `a table's columns must be a multiple of 2048 from 2048 to 524288, got ${MAX_COLS + 2048}`,
    );
    expect(shapeProblem(32_768, 32_768)).toBeUndefined();
    expect(shapeProblem(32_768, 34_816)).toBe("a table holds at most 2^30 cells, 32768 × 34816 is more");
    expect(shapeProblem(1000, 2048)).toBe(rowsProblem(1000));
    expect(shapeProblem(2048, 1000)).toBe(colsProblem(1000));
  });
});
