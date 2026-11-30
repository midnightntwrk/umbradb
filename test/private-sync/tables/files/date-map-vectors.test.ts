import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dateMapDay, dateMapPointer, DateMapWriter, decodeDateMap } from "../../../../src/private-sync/tables/files/index.js";
import { type ChainBlock, scanPointers, writeDateMap } from "./date-map-chain.js";

/**
 * The date map vectors, read as a client developer reads them: a worked case, a generated chain with days that have no
 * block, and Mainnet's chain for both modules, whose pointers are the database's own count.
 */

const VECTORS = new URL("../../vectors/date-map/", import.meta.url);

interface Vector {
  readonly description: string;
  readonly counters: readonly [string, string];
  readonly source?: { readonly query: string; readonly parameters: Record<string, string | number> };
  readonly t0: number;
  readonly blocks: readonly (readonly [number, number, number, number])[];
  readonly pointers: readonly (readonly [number, number])[];
  readonly lookups: readonly (readonly [number, number, number, number])[];
  readonly bytes: string;
}

const read = (name: string): Vector => JSON.parse(readFileSync(new URL(name, VECTORS), "utf8"));
const blocksOf = (vector: Vector): ChainBlock[] => vector.blocks.map(([height, time, first, second]) => ({ height, time, before: [first, second] }));

describe.each(["small.json", "generated.json", "mainnet-shielded.json", "mainnet-dust.json"])("the date map vector %s", (name) => {
  const vector = read(name);
  const bytes = Uint8Array.from(Buffer.from(vector.bytes, "hex"));

  it("its blocks, given to the writer, make its bytes; two writers make the same", () => {
    const blocks = blocksOf(vector);
    expect(Buffer.from(writeDateMap(blocks)).toString("hex")).toBe(vector.bytes);
    expect(writeDateMap(blocks)).toEqual(bytes);
    const half = Math.floor(blocks.length / 2);
    const first = writeDateMap(blocks.slice(0, half));
    expect(Uint8Array.from([...first, ...writeDateMap(blocks.slice(half), DateMapWriter.resume(first))])).toEqual(bytes);
  });

  it("its bytes decode to T0 and its pointers, which a direct scan of its blocks finds too", () => {
    const map = decodeDateMap(bytes);
    expect(map.t0).toBe(vector.t0);
    expect(map.t0).toBe(vector.blocks[0]?.[1]);
    expect(map.pointers).toEqual(vector.pointers);
    expect(scanPointers(blocksOf(vector))).toEqual(vector.pointers);
  });

  it("its lookups give each date's day and pointer", () => {
    const map = decodeDateMap(bytes);
    for (const [date, day, first, second] of vector.lookups) {
      expect([dateMapDay(map, date), ...dateMapPointer(map, date)]).toEqual([day, first, second]);
    }
  });
});

describe("the recorded chain", () => {
  it("is Mainnet's, read by the committed query, with the day counts of the design's example manifests", () => {
    const shielded = read("mainnet-shielded.json");
    const dust = read("mainnet-dust.json");
    readFileSync(new URL(shielded.source?.query as string, VECTORS), "utf8");
    expect(shielded.source?.parameters).toEqual({ first: 0, last: 3_610_536, k0: "zswap-output", k1: "zswap-input" });
    expect(dust.source?.parameters).toEqual({ first: 3_346_139, last: 3_610_536, k0: "dust-spend-processed", k1: "dust-initial-utxo" });
    expect([shielded.pointers.length, dust.pointers.length]).toEqual([254, 19]);
    // Pointer 252 of mod-shielded holds the 38,053 outputs of the design's example manifest.
    expect(shielded.pointers[252]).toEqual([38_053, 18_900]);
    // Mainnet's genesis is a day and a half before block 1: day 1's first block is block 1.
    expect(shielded.blocks.slice(0, 2).map(([height]) => height)).toEqual([0, 1]);
    expect((shielded.blocks[1]?.[1] as number) - shielded.t0).toBeGreaterThan(86_400);
  });
});
