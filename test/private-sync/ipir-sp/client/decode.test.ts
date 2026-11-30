import { describe, expect, it } from "vitest";
import {
  instantiateIpirClient,
  IpirClientError,
  responseBytes,
} from "../../../../src/private-sync/ipir-sp/client/index.js";
import {
  cell,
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
        // Decoding frees the state: it does not decode again.
        expect(state.freed).toBe(true);
        expect(() => client.decode(state, answer)).toThrow(new IpirClientError("this request state was freed"));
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
    // The wide table's first 2,048 columns are the narrow table's (a new request: the refused decode freed the first).
    const again = await openWith(2048, narrow.masks);
    expect(cells.subarray(0, 2048)).toEqual(again.client.decode(again.request.state, vectorFile(read.answer)));
  });
});

/**
 * What decoding does not check. It refuses an answer that names another setup or another request, but nothing
 * authenticates an answer's body or the masks' contents: a forged body under a right header, and masks of the same
 * setup with other contents, decode with no error to other cells. The cells are unauthenticated until the caller checks
 * them (`docs/private-sync/ipir-sp/wasm-client.md`, "What decoding checks").
 */
describe("decoding binds an answer to a setup and a request, not to the table's contents", () => {
  const table = tableVectors().find((t) => t.rows === 2048 && t.cols === 2048)!;
  const read = table.reads[0]!;
  const want = rowCells(2048, 2048, read.row);
  /** The answer's body starts after the magic, the setup identifier and the request's SHA-256. */
  const BODY = 36 + 32;

  /** Decodes `answer` for the vector's request through a new instance, with `masks` as the table's masks. */
  async function decodeWith(masks: Uint8Array, answer: Uint8Array): Promise<Uint16Array> {
    const random = scriptedRandom(`forged ${sha256(masks)} ${sha256(answer)}`);
    const ipir = await instantiateIpirClient(wasmBytes(), { random: random.source });
    const client = ipir.client({ rows: 2048, cols: 2048, masks });
    random.next(fromHex(read.randomness));
    const { state } = client.request(read.row);
    return client.decode(state, answer);
  }

  it("a forged body under the right header decodes with no error to other cells", async () => {
    const masks = vectorFile(table.masks);
    const answer = vectorFile(read.answer);
    expect(await decodeWith(masks, answer)).toEqual(want);
    // The top bit of the body's first 22-bit coefficient moves one cell by 2^15 and no other.
    const flipped = Uint8Array.from(answer);
    flipped[BODY + 2] = flipped[BODY + 2]! ^ (1 << 5);
    const cells = await decodeWith(masks, flipped);
    const moved = want.reduce<number[]>((at, cell, i) => (cells[i] === cell ? at : [...at, i]), []);
    expect(moved).toHaveLength(1);
    expect(cells[moved[0]!]).toBe(want[moved[0]!]! ^ 0x8000);
    // A body of zeros, of ones, of a seeded stream: each decodes, to cells that are not the row's.
    const bodies = [0x00, 0xff, -1].map((fill) => {
      const forged = Uint8Array.from(answer);
      for (let i = BODY; i < forged.length; i++) forged[i] = fill >= 0 ? fill : cell(i ^ 0x5eed) & 0xff;
      return forged;
    });
    for (const forged of bodies) {
      const decoded = await decodeWith(masks, forged);
      expect(decoded).toHaveLength(2048);
      expect(decoded).not.toEqual(want);
    }
  });

  it("masks of the same setup with other contents are accepted, and decode a real answer to other cells", async () => {
    const masks = vectorFile(table.masks);
    const answer = vectorFile(read.answer);
    // The top bit of the first 29-bit mask coefficient (byte 39, bit 4) changes the decoded row; a low bit (byte 40,
    // bit 0) stays within the decoding's error margin.
    for (const [byte, bit, decodesTrue] of [
      [39, 4, false],
      [40, 0, true],
    ] as const) {
      const changed = Uint8Array.from(masks);
      changed[byte] = changed[byte]! ^ (1 << bit);
      const cells = await decodeWith(changed, answer);
      expect(cells.every((c, i) => c === want[i]), `byte ${byte}, bit ${bit}`).toBe(decodesTrue);
    }
    // Masks of another table of this setup: the same header, other coefficients (from a seeded stream).
    const other = Uint8Array.from(masks);
    for (let i = 36; i < other.length; i++) other[i] = cell(i ^ 0xa5a5) & 0xff;
    expect(await decodeWith(other, answer)).not.toEqual(want);
  });
});
