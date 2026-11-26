import { describe, expect, it } from "vitest";
import { instantiateIpirClient, requestBytes } from "../../../../src/private-sync/ipir-sp/client/index.js";
import {
  fromHex,
  hex,
  requestVectors,
  scriptedRandom,
  sha256,
  type TableVector,
  tableVectors,
  vectorFile,
  wasmBytes,
} from "./vectors.js";

/**
 * Requests from the WebAssembly, through this layer, are byte for byte the Rust client's from the same randomness: the
 * vectors' requests were made by the Rust client (`native/ipir-sp/client/`) from the 32 bytes each lists, and here the
 * module's host gives it those 32 bytes as the request's draw.
 */

/** The vector table with `rows` rows and the fewest columns. */
function narrowest(rows: number): TableVector {
  const tables = tableVectors().filter((t) => t.rows === rows);
  const table = tables.sort((a, b) => a.cols - b.cols)[0];
  if (table === undefined) throw new Error(`no vector table of ${rows} rows`);
  return table;
}

describe("a request from the WebAssembly equals the Rust client's from the same randomness", () => {
  const vectors = requestVectors();

  it("covers rows 0, one past the middle and the last, at 2,048, 8,192 and 32,768 rows", () => {
    expect(vectors.map((v) => [v.rows, v.row])).toEqual([
      [2048, 0],
      [2048, 1025],
      [2048, 2047],
      [8192, 0],
      [8192, 4097],
      [8192, 8191],
      [32_768, 0],
      [32_768, 16_385],
      [32_768, 32_767],
    ]);
  });

  for (const rows of [2048, 8192, 32_768]) {
    it(`at ${rows} rows`, async () => {
      const random = scriptedRandom();
      const ipir = await instantiateIpirClient(wasmBytes(), { random: random.source });
      const table = narrowest(rows);
      const client = ipir.client({ rows, cols: table.cols, masks: vectorFile(table.masks) });
      for (const v of vectors.filter((x) => x.rows === rows)) {
        const before = random.draws.length;
        random.next(fromHex(v.randomness));
        const { bytes, state } = client.request(v.row);
        // The request's draw is its first, and 32 bytes.
        expect(random.draws[before]).toBe(32);
        expect(bytes.length).toBe(v.length);
        expect(bytes.length).toBe(requestBytes(rows));
        expect(hex(bytes.subarray(0, 64))).toBe(v.firstBytes);
        expect(hex(bytes.subarray(bytes.length - 32))).toBe(v.lastBytes);
        expect(hex(bytes.subarray(4, 36))).toBe(v.setupId);
        expect(sha256(bytes)).toBe(v.sha256);
        state.free();
      }
      client.free();
    });
  }

  it("is the same run to run, in another instance, and differs with other randomness", async () => {
    const v = requestVectors()[1]!;
    const table = narrowest(v.rows);
    const made: string[] = [];
    for (const randomness of [v.randomness, v.randomness, "11".repeat(32)]) {
      const random = scriptedRandom(`run ${made.length}`);
      const ipir = await instantiateIpirClient(wasmBytes(), { random: random.source });
      const client = ipir.client({ rows: v.rows, cols: table.cols, masks: vectorFile(table.masks) });
      random.next(fromHex(randomness));
      made.push(sha256(client.request(v.row).bytes));
    }
    expect(made[0]).toBe(v.sha256);
    expect(made[1]).toBe(v.sha256);
    expect(made[2]).not.toBe(v.sha256);
  });

  // The platform's source cannot be seeded: this checks what holds for any two draws (the length, the header, two
  // requests), not the bytes.
  it("with the platform's randomness, two requests for one row differ", async () => {
    const ipir = await instantiateIpirClient(wasmBytes());
    const table = narrowest(2048);
    const client = ipir.client({ rows: 2048, cols: 2048, masks: vectorFile(table.masks) });
    const a = client.request(7).bytes;
    const b = client.request(7).bytes;
    expect(a.length).toBe(requestBytes(2048));
    expect(hex(a.subarray(0, 36))).toBe(hex(b.subarray(0, 36)));
    expect(sha256(a)).not.toBe(sha256(b));
  });
});

describe("a request and the column count", () => {
  it("the request's bytes do not depend on the columns: 2,048 × 2,048 and 2,048 × 4,096 give one request", async () => {
    const narrow = tableVectors().find((t) => t.rows === 2048 && t.cols === 2048)!;
    const wide = tableVectors().find((t) => t.rows === 2048 && t.cols === 4096)!;
    expect(wide.setupId).toBe(narrow.setupId);
    for (const [i, read] of narrow.reads.entries()) {
      expect(wide.reads[i]!.requestSha256).toBe(read.requestSha256);
      // One instance for each width: a draw equal to the one before is refused (the module's freshness check).
      const bytes: Uint8Array[] = [];
      for (const table of [narrow, wide]) {
        const random = scriptedRandom(`${table.cols}`);
        const ipir = await instantiateIpirClient(wasmBytes(), { random: random.source });
        const client = ipir.client({ rows: 2048, cols: table.cols, masks: vectorFile(table.masks) });
        random.next(fromHex(read.randomness));
        bytes.push(client.request(read.row).bytes);
      }
      expect(hex(bytes[1]!)).toBe(hex(bytes[0]!));
      expect(sha256(bytes[0]!)).toBe(read.requestSha256);
    }
  });
});
