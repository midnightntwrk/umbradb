import { describe, expect, it } from "vitest";
import {
  instantiateIpirClient,
  IpirClientError,
  responseBytes,
} from "../../../../src/private-sync/ipir-sp/client/index.js";
import {
  cellBytes,
  fromHex,
  rowCells,
  scriptedRandom,
  sha256,
  tableVectors,
  vectorFile,
  wasmBytes,
} from "./vectors.js";

/**
 * The WebAssembly decodes the answers of a server of this design: each vector answer was made by upstream's
 * `NativeServer` over the same setup (without the column count, zero seed and snapshot), for the Rust client's request
 * from the listed randomness, which the WebAssembly makes again byte for byte from the same randomness.
 */

describe("the WebAssembly decodes the server's answers to the true cells", () => {
  const tables = tableVectors();

  it("covers the shapes 2,048 × 2,048, 2,048 × 4,096 and 4,096 × 8,192, and 8,192 and 32,768 rows", () => {
    expect(tables.map((t) => [t.rows, t.cols])).toEqual([
      [2048, 2048],
      [2048, 4096],
      [4096, 8192],
      [8192, 2048],
      [32_768, 2048],
    ]);
  });

  for (const table of tables) {
    it(`at ${table.rows} × ${table.cols}`, async () => {
      const random = scriptedRandom();
      const ipir = await instantiateIpirClient(wasmBytes(), { random: random.source });
      const masks = vectorFile(table.masks);
      expect(sha256(masks)).toBe(table.masksSha256);
      const client = ipir.client({ rows: table.rows, cols: table.cols, masks });
      for (const read of table.reads) {
        random.next(fromHex(read.randomness));
        const { bytes, state } = client.request(read.row);
        expect(sha256(bytes)).toBe(read.requestSha256);
        const answer = vectorFile(read.answer);
        expect(answer.length).toBe(responseBytes(table.cols));
        expect(sha256(answer)).toBe(read.answerSha256);
        const cells = client.decode(state, answer);
        expect(cells).toEqual(rowCells(table.rows, table.cols, read.row));
        expect(sha256(cellBytes(cells))).toBe(read.cellsSha256);
        expect(Array.from(cells.subarray(0, 4))).toEqual(read.firstCells);
        expect(Array.from(cells.subarray(table.cols - 4))).toEqual(read.lastCells);
        // A state decodes again: decoding does not consume it.
        expect(client.decode(state, answer)).toEqual(cells);
        state.free();
        expect(state.freed).toBe(true);
      }
      client.free();
    });
  }
});

describe("decoding needs the request state made for the answering table's columns", () => {
  it("a state of the narrow table refuses the wide answer; the wide table's state of the same request decodes it", async () => {
    const narrow = tableVectors().find((t) => t.rows === 2048 && t.cols === 2048)!;
    const wide = tableVectors().find((t) => t.rows === 2048 && t.cols === 4096)!;
    const read = narrow.reads[1]!;
    const wideRead = wide.reads[1]!;
    expect(wideRead.row).toBe(read.row);

    const openWith = async (cols: number, masks: string) => {
      const random = scriptedRandom(`${cols}`);
      const ipir = await instantiateIpirClient(wasmBytes(), { random: random.source });
      const client = ipir.client({ rows: 2048, cols, masks: vectorFile(masks) });
      random.next(fromHex(read.randomness));
      return { client, request: client.request(read.row) };
    };
    const n = await openWith(2048, narrow.masks);
    const w = await openWith(4096, wide.masks);
    expect(sha256(n.request.bytes)).toBe(sha256(w.request.bytes));
    const wideAnswer = vectorFile(wideRead.answer);

    expect(() => n.client.decode(n.request.state, wideAnswer)).toThrow(
      new IpirClientError("an answer from this table is 5700 bytes, got 11332"),
    );
    // A state belongs to the table client (and instance) that made it.
    expect(() => w.client.decode(n.request.state, wideAnswer)).toThrow(
      new IpirClientError("this request state was not made by this table client"),
    );
    const cells = w.client.decode(w.request.state, wideAnswer);
    expect(cells).toEqual(rowCells(2048, 4096, read.row));
    // The wide table's first 2,048 columns are the narrow table's.
    expect(cells.subarray(0, 2048)).toEqual(n.client.decode(n.request.state, vectorFile(read.answer)));
  });
});
