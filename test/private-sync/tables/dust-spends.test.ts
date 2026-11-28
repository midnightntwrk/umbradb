import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  decodeSpendChunk,
  decodeSpendChunks,
  encodeSpendChunk,
  findSpendPrefix,
  SPEND_CHUNK_ENTRIES,
  SPEND_MAX_FEE,
  spendChunkEnd,
  spendChunkEntry,
  spendChunkLayout,
  type SpendFileEntry,
  spendEntryOf,
  spendIndexEntry,
  spendIndexStarts,
  spendPrefixOf,
  spendPrefixOfElement,
} from "../../../src/private-sync/tables/index.js";
import { generatedSpends } from "./spend-entries.js";

/**
 * The Dust spend file's chunk (`src/private-sync/tables/dust-spends.ts`) against its vector,
 * `test/private-sync/vectors/dust-spends/chunks.json`, whose bytes are the proof of concept's encoder's: the encoder
 * gives those bytes for the same entries, the decoder gives the entries back, every part's size is the vector's, and
 * the decoder refuses each of the vector's refusals; then the cases the format stores apart and the prefix search; and
 * `ranges.json`, the file's bytes read from a chunk's start that a decoder takes or refuses (`UMBRADB_WRITE_VECTORS=1`
 * writes it again; otherwise the encoder must give it exactly).
 */

interface VectorEntry {
  readonly prefix: string;
  readonly declaredTime: number;
  readonly fee: string;
  readonly position: number;
}
interface VectorChunk {
  readonly name: string;
  readonly first: number;
  readonly firstHeight: number;
  readonly count: number;
  readonly entries: readonly VectorEntry[];
  readonly bytes: string;
  readonly sha256: string;
  readonly layout: Record<string, number>;
  readonly rows?: readonly { readonly height: number; readonly nullifier: string }[];
}
interface ChunksVector {
  readonly chunks: readonly VectorChunk[];
  readonly fullChunk: {
    readonly stream: string;
    readonly start: { readonly position: number };
    readonly first: number;
    readonly firstHeight: number;
    readonly count: number;
    readonly bytesLength: number;
    readonly sha256: string;
    readonly layout: Record<string, number>;
  };
  readonly refusals: readonly { readonly name: string; readonly bytes: string; readonly refusedByProofOfConcept: boolean }[];
}

const VECTOR = JSON.parse(readFileSync(new URL("../vectors/dust-spends/chunks.json", import.meta.url), "utf8")) as ChunksVector;
const RANGES = new URL("../vectors/dust-spends/ranges.json", import.meta.url);
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const entryOf = (e: VectorEntry): SpendFileEntry => ({ prefix: fromHex(e.prefix), declaredTime: e.declaredTime, fee: BigInt(e.fee), position: e.position });

/** One range of the ranges vector: bytes read from chunk `chunk`'s start, the chunks a decoder gives, or why it refuses them. */
type VectorRange = { readonly name: string; readonly chunk: number; readonly bytes: string } & (
  | { readonly decoded: readonly { readonly first: number; readonly count: number }[] }
  | { readonly refused: string }
);

/** The ranges vector, `ranges.json`: the worked chunk's three entries in chunks of the file read from chunk k's start. */
function rangesVector(): { readonly about: string; readonly ranges: readonly VectorRange[] } {
  const entries = VECTOR.chunks.find((c) => c.name === "worked")!.entries.map(entryOf);
  const chunk = (first: number, from: number, to: number): string => hex(encodeSpendChunk(first, 103, entries.slice(from, to)));
  return {
    about:
      "Bytes of file/spends as a wallet reads them from chunk k's start (its entry in spends-chunks), with k: the chunks a decoder gives, or why it refuses the bytes. The entries are those of the worked chunk of chunks.json. A range read from chunk k begins at entry 4,096 k, and every chunk but its last holds 4,096 entries. Written by test/private-sync/tables/dust-spends.test.ts.",
    ranges: [
      { name: "chunk 0, the file's first", chunk: 0, bytes: chunk(0, 0, 3), decoded: [{ first: 0, count: 3 }] },
      { name: "chunk 1, still filling", chunk: 1, bytes: chunk(SPEND_CHUNK_ENTRIES, 0, 3), decoded: [{ first: SPEND_CHUNK_ENTRIES, count: 3 }] },
      { name: "a chunk whose first entry is not 4,096 k", chunk: 0, bytes: chunk(5, 0, 3), refused: "it begins at entry 5, not 0" },
      { name: "chunk 1's bytes read as chunk 0", chunk: 0, bytes: chunk(SPEND_CHUNK_ENTRIES, 0, 3), refused: "it begins at entry 4096, not 0" },
      { name: "chunk 0's bytes read as chunk 1", chunk: 1, bytes: chunk(0, 0, 3), refused: "it begins at entry 0, not 4096" },
      {
        name: "a chunk of fewer than 4,096 entries followed by another",
        chunk: 0,
        bytes: chunk(0, 0, 2) + chunk(2, 2, 3),
        refused: "its first chunk holds 2 entries, not 4096, and another follows it",
      },
    ],
  };
}
const textOf = (e: SpendFileEntry): VectorEntry => ({ prefix: hex(e.prefix), declaredTime: e.declaredTime, fee: e.fee.toString(), position: e.position });
const entriesOf = (chunk: ReturnType<typeof decodeSpendChunk>): VectorEntry[] => Array.from({ length: chunk.count }, (_, i) => textOf(spendChunkEntry(chunk, i)));

describe("the spend chunk's vector", () => {
  it.each(VECTOR.chunks.map((c) => [c.name, c] as const))("%s: encodes to the proof of concept's bytes and decodes back", (_, c) => {
    const bytes = encodeSpendChunk(c.first, c.firstHeight, c.entries.map(entryOf));
    expect(hex(bytes)).toBe(c.bytes);
    expect(sha256(bytes)).toBe(c.sha256);
    const chunk = decodeSpendChunk(fromHex(c.bytes));
    expect([chunk.first, chunk.firstHeight, chunk.count]).toEqual([c.first, c.firstHeight, c.count]);
    expect(entriesOf(chunk)).toEqual(c.entries);
    expect(spendChunkLayout(bytes)).toEqual(c.layout);
    expect(spendChunkEnd(bytes, 0)).toEqual({ first: c.first, count: c.count, firstHeight: c.firstHeight, end: bytes.length });
  });

  it("holds the Preprod spends' prefixes as the first 4 bytes of their stored nullifiers", () => {
    const preprod = VECTOR.chunks.find((c) => c.name === "preprod era start")!;
    expect(preprod.rows).toHaveLength(144);
    preprod.rows!.forEach((row, i) => expect(hex(spendPrefixOf(fromHex(row.nullifier)))).toBe(preprod.entries[i]!.prefix));
  });

  it("the full chunk: 4,096 generated entries give the vector's length and SHA-256", () => {
    const f = VECTOR.fullChunk;
    const entries = generatedSpends(f.stream, f.count, f.start).map((s) => spendEntryOf(s.nullifier, s.declaredTime, s.fee, s.position));
    const bytes = encodeSpendChunk(f.first, f.firstHeight, entries);
    expect([bytes.length, sha256(bytes)]).toEqual([f.bytesLength, f.sha256]);
    expect(spendChunkLayout(bytes)).toEqual(f.layout);
    expect(entriesOf(decodeSpendChunk(bytes))).toEqual(entries.map(textOf));
  });

  it.each(VECTOR.refusals.map((r) => [r.name, r] as const))("refuses %s", (_, r) => {
    expect(r.refusedByProofOfConcept).toBe(true);
    expect(() => decodeSpendChunk(fromHex(r.bytes))).toThrow(RangeError);
  });
});

describe("a spend chunk", () => {
  const worked = VECTOR.chunks.find((c) => c.name === "worked")!;
  const one: SpendFileEntry = { prefix: Uint8Array.of(1, 2, 3, 4), declaredTime: 10, fee: 1n, position: 5 };

  it("depends on its entries, its first entry's number and its first height alone", () => {
    const entries = worked.entries.map(entryOf);
    expect(hex(encodeSpendChunk(0, 103, entries))).toBe(hex(encodeSpendChunk(0, 103, entries.map((e) => ({ ...e, prefix: e.prefix.slice() })))));
    expect(hex(encodeSpendChunk(1, 103, entries))).not.toBe(worked.bytes);
    expect(hex(encodeSpendChunk(0, 104, entries))).not.toBe(worked.bytes);
  });

  it("keeps a time earlier than the one before, a position jump, fee 0 and the largest fee", () => {
    const entries: SpendFileEntry[] = [
      { prefix: Uint8Array.of(1, 1, 1, 1), declaredTime: 1000, fee: 5n, position: 7 },
      { prefix: Uint8Array.of(2, 2, 2, 2), declaredTime: 400, fee: SPEND_MAX_FEE, position: 8 },
      { prefix: Uint8Array.of(3, 3, 3, 3), declaredTime: 12_000, fee: 0n, position: 1_000_000 },
    ];
    expect(entriesOf(decodeSpendChunk(encodeSpendChunk(0, 0, entries)))).toEqual(entries.map(textOf));
  });

  it("stores a fee that repeats once in the list and by its place, and a fee that occurs once in full", () => {
    const same = Array.from({ length: 200 }, (_, i): SpendFileEntry => ({ prefix: Uint8Array.of(i, 0, 0, 0), declaredTime: 1000 + i, fee: 641_409_709_129_482n, position: i }));
    const layout = spendChunkLayout(encodeSpendChunk(0, 0, same));
    expect([layout.listedFees, layout.feesByPlace, layout.fees, layout.times, layout.positions, layout.prefixes]).toEqual([1, 200, 202, 202, 202, 800]);
    const unique = Array.from({ length: 50 }, (_, i): SpendFileEntry => ({ prefix: Uint8Array.of(i, 0, 0, 0), declaredTime: 1000, fee: 300_000_000_000_000n + BigInt(i), position: i }));
    const full = spendChunkLayout(encodeSpendChunk(0, 0, unique));
    expect([full.listedFees, full.feesByPlace, full.fees]).toEqual([0, 0, 50 * 8 + 2]);
  });

  it("is the same bytes whatever follows it in the file", () => {
    const spends = generatedSpends("chunk stability", 2 * SPEND_CHUNK_ENTRIES + 10).map((s) => spendEntryOf(s.nullifier, s.declaredTime, s.fee, s.position));
    const a = encodeSpendChunk(SPEND_CHUNK_ENTRIES, 50, spends.slice(SPEND_CHUNK_ENTRIES, 2 * SPEND_CHUNK_ENTRIES));
    const b = encodeSpendChunk(SPEND_CHUNK_ENTRIES, 50, spends.slice(SPEND_CHUNK_ENTRIES, 2 * SPEND_CHUNK_ENTRIES));
    expect(hex(a)).toBe(hex(b));
    expect(hex(encodeSpendChunk(SPEND_CHUNK_ENTRIES, 50, spends.slice(SPEND_CHUNK_ENTRIES, 2 * SPEND_CHUNK_ENTRIES - 1)))).not.toBe(hex(a));
  });

  it("refuses entries it cannot hold", () => {
    expect(() => encodeSpendChunk(0, 0, [])).toThrow(/at least one entry/);
    expect(() => encodeSpendChunk(0, 0, [one, { ...one, position: 5 }])).toThrow(/does not rise/);
    expect(() => encodeSpendChunk(0, 0, [{ ...one, fee: SPEND_MAX_FEE + 1n }])).toThrow(/2\^128/);
    expect(() => encodeSpendChunk(0, 0, [{ ...one, fee: -1n }])).toThrow(/2\^128/);
    expect(() => encodeSpendChunk(0, 0, [{ ...one, declaredTime: -1 }])).toThrow(/declared time/);
    expect(() => encodeSpendChunk(0, 0, [{ ...one, declaredTime: 1.5 }])).toThrow(/declared time/);
    expect(() => encodeSpendChunk(0, 0, [{ ...one, prefix: Uint8Array.of(1, 2) }])).toThrow(/prefix/);
    expect(() => encodeSpendChunk(0, 0, Array.from({ length: SPEND_CHUNK_ENTRIES + 1 }, (_, i) => ({ ...one, position: i })))).toThrow(/at most 4096/);
  });

  it("refuses a decoding past its parts: a first entry with a difference, a fee beyond its list, an integer past 128 bits", () => {
    const bytes = fromHex(worked.bytes);
    const layout = spendChunkLayout(bytes);
    const columns = layout.magicAndHeader + layout.prefixes + layout.feeList;
    // The time column: its length (5), then the first entry's step, set to 2 (zigzag 1).
    const stepped = bytes.slice();
    stepped[columns + 1] = 2;
    expect(() => decodeSpendChunk(stepped)).toThrow(/first entry carries a difference/);
    // The fee column: its length, then the first entry's code 1 (the list's one fee), set to 2.
    const fees = bytes.slice();
    fees[columns + layout.times + 1] = 2;
    expect(() => decodeSpendChunk(fees)).toThrow(/names fee 2 of a list of 1/);
    const wide = encodeSpendChunk(0, 0, [{ ...one, fee: SPEND_MAX_FEE }]);
    // The fee in full is the fee column's last 19 bytes, before the position column's two (its length, and 0).
    const widened = wide.slice();
    widened[wide.length - 3] = 0x7f;
    expect(() => decodeSpendChunk(widened)).toThrow(RangeError);
  });

  it("decodes chunks one after another, as a range from a chunk's start holds them, and refuses a gap between them", () => {
    const spends = generatedSpends("two chunks", 6000).map((s) => spendEntryOf(s.nullifier, s.declaredTime, s.fee, s.position));
    const first = encodeSpendChunk(0, 10, spends.slice(0, SPEND_CHUNK_ENTRIES));
    const second = encodeSpendChunk(SPEND_CHUNK_ENTRIES, 11, spends.slice(SPEND_CHUNK_ENTRIES));
    const chunks = decodeSpendChunks(Uint8Array.from([...first, ...second]));
    expect(chunks.map((c) => [c.first, c.count, c.firstHeight])).toEqual([
      [0, 4096, 10],
      [4096, 1904, 11],
    ]);
    expect(spendChunkEnd(Uint8Array.from([...first, ...second]), first.length).end).toBe(first.length + second.length);
    const gap = encodeSpendChunk(SPEND_CHUNK_ENTRIES + 1, 11, spends.slice(SPEND_CHUNK_ENTRIES + 1));
    expect(() => decodeSpendChunks(Uint8Array.from([...first, ...gap]))).toThrow(/begins at entry 4097/);
    expect(() => spendChunkEnd(first.subarray(0, 100), 0)).toThrow(/ends before/);
  });

  it("refuses a range read from chunk k whose first entry is not 4,096 k, and a short chunk followed by another", () => {
    const spends = generatedSpends("ranges", 3).map((s) => spendEntryOf(s.nullifier, s.declaredTime, s.fee, s.position));
    const at = (first: number, entries: readonly SpendFileEntry[]): Uint8Array => encodeSpendChunk(first, 10, entries);
    expect(decodeSpendChunks(at(0, spends), 0).map((c) => [c.first, c.count])).toEqual([[0, 3]]);
    expect(decodeSpendChunks(at(SPEND_CHUNK_ENTRIES, spends), 1).map((c) => [c.first, c.count])).toEqual([[SPEND_CHUNK_ENTRIES, 3]]);
    expect(() => decodeSpendChunks(at(5, spends), 0)).toThrow(/read from chunk 0 begins at entry 5, not 0/);
    expect(() => decodeSpendChunks(at(SPEND_CHUNK_ENTRIES, spends), 0)).toThrow(/read from chunk 0 begins at entry 4096, not 0/);
    expect(() => decodeSpendChunks(at(0, spends), 1)).toThrow(/read from chunk 1 begins at entry 0, not 4096/);
    expect(() => decodeSpendChunks(at(0, spends), -1)).toThrow(RangeError);
    // A chunk of fewer than 4,096 entries followed by another: in a range of the file and in a message alike.
    const short = Uint8Array.from([...at(0, spends.slice(0, 2)), ...encodeSpendChunk(2, 11, spends.slice(2))]);
    expect(() => decodeSpendChunks(short, 0)).toThrow(/the spend chunk at entry 0 holds 2 entries, not 4096, and another follows it/);
    expect(() => decodeSpendChunks(short)).toThrow(/the spend chunk at entry 0 holds 2 entries, not 4096, and another follows it/);
    // A message's chunk may begin at any entry: no chunk is asked for.
    expect(decodeSpendChunks(at(5, spends)).map((c) => [c.first, c.count])).toEqual([[5, 3]]);
  });
});

describe("the ranges vector", () => {
  it("is what the encoder gives, and the decoder takes or refuses each range as it says", () => {
    const vector = rangesVector();
    const text = `${JSON.stringify(vector, null, 1)}\n`;
    if (WRITE) writeFileSync(RANGES, text);
    expect(existsSync(RANGES), `${RANGES.pathname} is missing; UMBRADB_WRITE_VECTORS=1 writes it`).toBe(true);
    expect(text).toBe(readFileSync(RANGES, "utf8"));
    for (const r of vector.ranges) {
      const bytes = fromHex(r.bytes);
      if ("refused" in r) expect(() => decodeSpendChunks(bytes, r.chunk), r.name).toThrow(RangeError);
      else expect(decodeSpendChunks(bytes, r.chunk).map((c) => ({ first: c.first, count: c.count })), r.name).toEqual(r.decoded);
    }
  });
});

describe("a spend's prefix and the search", () => {
  it("is the first 4 bytes of the nullifier's little-endian encoding, from its bytes or its field element", () => {
    const element = 257155665760788300841043065854322383933872265012001313587136265781717650284n;
    const bytes = new Uint8Array(32);
    for (let i = 0, rest = element; i < 32; i++, rest >>= 8n) bytes[i] = Number(rest & 0xffn);
    expect(hex(spendPrefixOf(bytes))).toBe(hex(bytes.subarray(0, 4)));
    expect(hex(spendPrefixOfElement(element))).toBe(hex(bytes.subarray(0, 4)));
    expect(() => spendPrefixOf(bytes.subarray(1))).toThrow(/32 bytes/);
    expect(spendEntryOf(bytes, 5n, 7n, 9n)).toEqual({ prefix: bytes.subarray(0, 4), declaredTime: 5, fee: 7n, position: 9 });
  });

  it("finds every entry with the prefix from a given entry on, not only the first", () => {
    const spends = generatedSpends("search", 300).map((s) => spendEntryOf(s.nullifier, s.declaredTime, s.fee, s.position));
    const wanted = Uint8Array.of(0xde, 0xad, 0xbe, 0xef);
    for (const i of [40, 41, 250]) spends[i] = { ...spends[i]!, prefix: wanted };
    const chunk = decodeSpendChunk(encodeSpendChunk(0, 0, spends));
    expect(findSpendPrefix(chunk, wanted)).toEqual([40, 41, 250]);
    expect(findSpendPrefix(chunk, wanted, 41)).toEqual([41, 250]);
    expect(findSpendPrefix(chunk, wanted, 251)).toEqual([]);
    expect(findSpendPrefix(chunk, Uint8Array.of(0, 0, 0, 0))).toEqual([]);
    expect(() => findSpendPrefix(chunk, wanted.subarray(1))).toThrow(/4 bytes/);
  });
});

describe("the index, spends-chunks", () => {
  it("is 8 bytes a chunk, its start little-endian, rising from 0", () => {
    expect(hex(spendIndexEntry(0))).toBe("0000000000000000");
    expect(hex(spendIndexEntry(46_901))).toBe("35b7000000000000");
    expect(spendIndexStarts(Uint8Array.from([...spendIndexEntry(0), ...spendIndexEntry(46_901), ...spendIndexEntry(93_000)]))).toEqual([0, 46_901, 93_000]);
    expect(spendIndexStarts(new Uint8Array(0))).toEqual([]);
    expect(() => spendIndexStarts(new Uint8Array(7))).toThrow(/whole entries/);
    expect(() => spendIndexStarts(spendIndexEntry(5))).toThrow(/does not follow/);
    expect(() => spendIndexStarts(Uint8Array.from([...spendIndexEntry(0), ...spendIndexEntry(0)]))).toThrow(/does not follow/);
  });

  it("reads the index from a returning wallet's chunk k with k: only chunk 0 starts at 0", () => {
    const starts = Array.from({ length: 45 }, (_, k) => k * 36_901 + (k > 0 ? 17 : 0));
    const index = Uint8Array.from(starts.flatMap((s) => [...spendIndexEntry(s)]));
    // The bytes a returning wallet reads from entry k of spends-chunks, with that k.
    expect(spendIndexStarts(index.subarray(41 * 8), 41)).toEqual(starts.slice(41));
    expect(spendIndexStarts(index.subarray(1 * 8), 1)).toEqual(starts.slice(1));
    expect(spendIndexStarts(index, 0)).toEqual(starts);
    expect(spendIndexStarts(new Uint8Array(0), 41)).toEqual([]);
    // Without k the bytes are the index from its first entry, which starts at 0.
    expect(() => spendIndexStarts(index.subarray(41 * 8))).toThrow(/chunk 0 the start 1512958/);
    // A part whose first start is 0 is not the index read from chunk k > 0; within the part the starts still rise.
    expect(() => spendIndexStarts(index.subarray(0, 3 * 8), 3)).toThrow(/chunk 3 the start 0/);
    expect(() => spendIndexStarts(Uint8Array.from([...spendIndexEntry(900), ...spendIndexEntry(900)]), 7)).toThrow(/chunk 8 the start 900, which does not follow 900/);
    for (const k of [-1, 1.5, Number.NaN]) expect(() => spendIndexStarts(index, k), String(k)).toThrow(RangeError);
  });
});

/** The files `entry` reaches by its imports, followed to the end, with their packages and their uses of Node.js. */
function reach(entry: string): { files: string[]; packages: string[]; nodeUses: string[] } {
  const folder = fileURLToPath(new URL("../../../src/private-sync/tables/", import.meta.url));
  const specifier = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;
  const builtIn = new Set(builtinModules);
  const seen = new Set<string>();
  const packages = new Set<string>();
  const nodeUses: string[] = [];
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    const name = path.relative(folder, file);
    if (/\bBuffer\b/.test(text)) nodeUses.push(`${name} uses Buffer`);
    for (const match of text.matchAll(specifier)) {
      const imported = match[1]!;
      if (imported.startsWith(".")) visit(path.resolve(path.dirname(file), imported.replace(/\.js$/, ".ts")));
      else if (imported.startsWith("node:") || builtIn.has(imported.split("/")[0]!)) nodeUses.push(`${name} imports ${imported}`);
      else packages.add(imported);
    }
  };
  visit(path.join(folder, entry));
  return { files: [...seen].map((file) => path.relative(folder, file)).sort(), packages: [...packages].sort(), nodeUses };
}

describe("the spend file's code, for a Web wallet", () => {
  it("reaches the seven files and the one package spend-file.md names for a Web wallet, and nothing of Node.js", () => {
    expect(reach("dust-spends.ts")).toEqual({
      files: ["capacity.ts", "derive.ts", "dust-spends.ts", "manifest.ts", "placement.ts", "profile.ts", "shape.ts"],
      packages: ["zod"],
      nodeUses: [],
    });
  });

  it("is told apart from a file that uses Node.js (negative control)", () => {
    expect(reach("files/public-file.ts").nodeUses).toEqual(expect.arrayContaining(["files/public-file.ts uses Buffer"]));
  });
});
