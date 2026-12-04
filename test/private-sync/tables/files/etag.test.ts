import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { encodeLeb128, FILE_ETAG_DOMAIN, type FileEtagContext, fileEtag } from "../../../../src/private-sync/tables/files/index.js";
import { manifestNames, type SyncModule } from "../../../../src/private-sync/tables/manifest.js";
import { SECOND_FILES } from "../../../../src/private-sync/tables/module/names.js";
import { seeded } from "./helpers.js";

/**
 * A public file's `etag` (`docs/private-sync/common/public-files.md`) and its vectors,
 * `test/private-sync/vectors/file-etag/etags.json`: for each module and file name, a genesis, an era, a file's bytes,
 * their content hash, the bytes the tag hashes and the tag; and rows that differ from another in one field only.
 * `UMBRADB_WRITE_VECTORS=1` writes the file again; otherwise it must be what this test writes, and every row is
 * checked against a writing of the hashed bytes made here, apart from `fileEtag`.
 */

const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
const VECTOR = new URL("../../vectors/file-etag/etags.json", import.meta.url);

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));

/** A length as the document gives it, unsigned LEB128: 7 bits a byte, low bits first, the high bit set on every byte but the last. */
const lengthBytes = (length: number): number[] => (length < 128 ? [length] : [128 + (length % 128), ...lengthBytes(Math.floor(length / 128))]);

/** The bytes the tag hashes, written field by field as the document gives them. */
function hashedBytes(context: FileEtagContext, contentHash: string): Uint8Array {
  const era = new Uint8Array(8);
  let rest = BigInt(context.era);
  for (let i = 0; i < 8; i++) {
    era[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));
  return Uint8Array.from([
    ...ascii(FILE_ETAG_DOMAIN),
    0,
    ...fromHex(context.genesis),
    ...era,
    ...lengthBytes(context.module.length),
    ...ascii(context.module),
    ...lengthBytes(context.name.length),
    ...ascii(context.name),
    ...fromHex(contentHash),
  ]);
}

interface Row {
  readonly label: string;
  /** The row this one is of, but for `differsIn`. */
  readonly differsFrom?: string;
  readonly differsIn?: "bytes" | "genesis" | "era" | "module" | "name";
  readonly module: string;
  readonly name: string;
  readonly genesis: string;
  readonly era: number;
  readonly bytes: string;
  readonly contentHash: string;
  readonly hashed: string;
  readonly etag: string;
}

/** A row of `context` and `bytes`, its hashes computed. */
function rowOf(label: string, context: FileEtagContext, bytes: Uint8Array, differs?: Pick<Row, "differsFrom" | "differsIn">): Row {
  const contentHash = sha256(bytes);
  const hashed = hashedBytes(context, contentHash);
  return {
    label,
    ...differs,
    module: context.module,
    name: context.name,
    genesis: context.genesis,
    era: context.era,
    bytes: hex(bytes),
    contentHash,
    hashed: hex(hashed),
    etag: sha256(hashed),
  };
}

/** The era each module's base rows are of: `mod-dust`'s Mainnet ledger 9 era begins at block 3,346,139. */
const ERA: Readonly<Record<SyncModule, number>> = { "mod-shielded": 0, "mod-dust": 3_346_139 };

/** A few entries of each file, or a few bytes of one whose entries vary in size. */
const LENGTH: Readonly<Record<string, number>> = {
  commitments: 2 * 36,
  nullifiers: 3 * 7,
  paths: 2 * 32,
  "date-map": 12,
  spends: 41,
  "spends-chunks": 2 * 8,
  "first-coins": 3 * 4,
  "first-coins-changes": 2 * 8,
  "generation-paths": 2 * 32,
};

function vector(): Record<string, unknown> {
  const random = seeded(0x5eed);
  const genesis = hex(random.bytes(32));
  const rows: Row[] = [];
  const bytesOf = new Map<string, Uint8Array>();
  for (const module of ["mod-shielded", "mod-dust"] as const) {
    const names = [...manifestNames(module).map((d) => d.name), ...Object.keys(SECOND_FILES[module])];
    for (const name of names) {
      const bytes = random.bytes(LENGTH[name]!);
      const label = `${module} ${name}`;
      bytesOf.set(label, bytes);
      rows.push(rowOf(label, { genesis, era: ERA[module], module, name }, bytes));
    }
  }
  const base = (label: string): Row => rows.find((r) => r.label === label)!;
  const contextOf = (row: Row): FileEtagContext => ({ genesis: row.genesis, era: row.era, module: row.module, name: row.name });
  const differing = (label: string, from: string, differsIn: Row["differsIn"], context: FileEtagContext, bytes = bytesOf.get(from)!): Row =>
    rowOf(label, context, bytes, { differsFrom: from, differsIn });
  const spends = base("mod-dust spends");
  const changed = Uint8Array.from(bytesOf.get(spends.label)!);
  changed[changed.length - 1]! ^= 0x01;
  const otherGenesis = fromHex(spends.genesis);
  otherGenesis[0]! ^= 0x80;
  const shieldedPaths = base("mod-shielded paths");
  const dustPaths = base("mod-dust paths");
  rows.push(
    differing("mod-dust spends, its last byte changed", spends.label, "bytes", contextOf(spends), changed),
    rowOf("mod-dust first-coins-changes, empty", { ...contextOf(base("mod-dust first-coins-changes")) }, new Uint8Array(0)),
    differing("mod-dust spends, another genesis", spends.label, "genesis", { ...contextOf(spends), genesis: hex(otherGenesis) }),
    differing("mod-dust spends, the next era", spends.label, "era", { ...contextOf(spends), era: spends.era + 1 }),
    differing("mod-dust spends, an era above 2^32", spends.label, "era", { ...contextOf(spends), era: spends.era + 2 ** 32 }),
    differing("mod-dust paths, the bytes of mod-shielded paths at era 0", shieldedPaths.label, "module", { ...contextOf(shieldedPaths), module: "mod-dust" }),
    differing("mod-dust generation-paths, the bytes of mod-dust paths", dustPaths.label, "name", { ...contextOf(dustPaths), name: "generation-paths" }),
  );
  return {
    about:
      "The etag of a public file (docs/private-sync/common/public-files.md): SHA-256 of the domain's 19 ASCII bytes, a zero byte, the genesis (32 bytes), the era (8 bytes, unsigned, little-endian), the module's length (unsigned LEB128, one byte for a length under 128) and ASCII, the name's length (the same) and ASCII, and the content hash, the SHA-256 of the file's bytes (32 bytes). Per row: the module, the name, the genesis, the era (the manifest's eraFirstHeight, 0 for mod-shielded, whose manifest has none), the file's bytes, their content hash, the bytes hashed and the etag. A row with differsFrom is that row but for the field differsIn; the row 'mod-dust first-coins-changes, empty' is a file of no bytes. The genesis and the bytes are drawn from a seeded generator (test/private-sync/tables/files/helpers.ts, seeded(0x5eed)); mod-dust's era is Mainnet's ledger 9 era. Written by test/private-sync/tables/files/etag.test.ts.",
    domain: FILE_ETAG_DOMAIN,
    rows,
  };
}

const committed = (): { readonly domain: string; readonly rows: readonly Row[] } => JSON.parse(readFileSync(VECTOR, "utf8"));

describe("the file etag's vectors", () => {
  it("etags.json is what this test writes", () => {
    const text = `${JSON.stringify(vector(), null, 1)}\n`;
    if (WRITE) writeFileSync(VECTOR, text);
    expect(text).toBe(readFileSync(VECTOR, "utf8"));
  });

  it("names every file of both modules, and its domain is 19 ASCII bytes", () => {
    const { domain, rows } = committed();
    expect([domain, Buffer.byteLength(domain, "ascii"), /^[\x20-\x7e]+$/.test(domain)]).toEqual([FILE_ETAG_DOMAIN, 19, true]);
    for (const module of ["mod-shielded", "mod-dust"] as const) {
      const names = [...manifestNames(module).map((d) => d.name), ...Object.keys(SECOND_FILES[module])];
      for (const name of names) expect(rows.some((r) => !r.differsFrom && r.module === module && r.name === name), `${module} ${name}`).toBe(true);
    }
  });

  it("each row: the content hash is its bytes', the bytes hashed are its fields', and fileEtag gives its etag", () => {
    for (const row of committed().rows) {
      const context = { genesis: row.genesis, era: row.era, module: row.module, name: row.name };
      expect(sha256(fromHex(row.bytes)), row.label).toBe(row.contentHash);
      expect(hex(hashedBytes(context, row.contentHash)), row.label).toBe(row.hashed);
      expect(sha256(fromHex(row.hashed)), row.label).toBe(row.etag);
      expect(fileEtag(context, row.contentHash), row.label).toBe(row.etag);
    }
  });

  it("a row that differs from another in one field has another etag, and only that field differs", () => {
    const { rows } = committed();
    const differing = rows.filter((r) => r.differsFrom !== undefined);
    expect(new Set(differing.map((r) => r.differsIn))).toEqual(new Set(["bytes", "genesis", "era", "module", "name"]));
    for (const row of differing) {
      const from = rows.find((r) => r.label === row.differsFrom)!;
      const fields = ["bytes", "genesis", "era", "module", "name"] as const;
      expect(fields.filter((f) => row[f] !== from[f]), row.label).toEqual([row.differsIn]);
      expect(row.etag, row.label).not.toBe(from.etag);
    }
    expect(new Set(rows.map((r) => r.etag)).size).toBe(rows.length);
  });
});

describe("fileEtag", () => {
  const context: FileEtagContext = { genesis: "ab".repeat(32), era: 3_346_139, module: "mod-dust", name: "spends" };
  const contentHash = sha256(Uint8Array.of(1, 2, 3));

  it("gives another value for a changed byte, genesis, era, module or name", () => {
    const random = seeded(41);
    const etag = fileEtag(context, contentHash);
    for (let i = 0; i < 64; i++) {
      const bytes = Uint8Array.of(1, 2, 3);
      bytes[random.int(0, 2)]! ^= 1 << random.int(0, 7);
      const genesis = fromHex(context.genesis);
      genesis[random.int(0, 31)]! ^= 1 << random.int(0, 7);
      const others = [
        fileEtag(context, sha256(bytes)),
        fileEtag({ ...context, genesis: hex(genesis) }, contentHash),
        fileEtag({ ...context, era: context.era + random.int(1, 2 ** 20) }, contentHash),
        fileEtag({ ...context, era: context.era + 2 ** 32 }, contentHash),
        fileEtag({ ...context, module: "mod-shielded" }, contentHash),
        fileEtag({ ...context, name: "spends-chunks" }, contentHash),
      ];
      for (const other of others) expect(other).not.toBe(etag);
    }
  });

  it("is the SHA-256 of the bytes the document gives, the era's 8 bytes little-endian", () => {
    const hashed = hashedBytes(context, contentHash);
    expect(hashed.length).toBe(19 + 1 + 32 + 8 + 1 + 8 + 1 + 6 + 32);
    expect(hex(hashed.subarray(52, 60))).toBe("db0e330000000000");
    expect(fileEtag(context, contentHash)).toBe(sha256(hashed));
  });

  it("writes each length as one byte holding it, for a name of every length there is (1 to 64)", () => {
    for (let length = 1; length <= 64; length++) {
      const named = { ...context, module: "m".repeat(length), name: "n".repeat(length) };
      const hashed = hashedBytes(named, contentHash);
      const whole = 19 + 1 + 32 + 8 + 1 + length + 1 + length + 32;
      expect([hashed.length, hashed[60], hashed[61 + length]], `${length} characters`).toEqual([whole, length, length]);
      expect(fileEtag(named, contentHash), `${length} characters`).toBe(sha256(hashed));
    }
  });

  it("a length is unsigned LEB128, which bounds no name: 127 is 7f, 128 is 80 01", () => {
    const lengths = [1, 64, 127, 128, 255, 256, 300, 16_384];
    const known = ["01", "40", "7f", "8001", "ff01", "8002", "ac02", "808001"];
    expect(lengths.map((length) => hex(Uint8Array.from(lengthBytes(length))))).toEqual(known);
    expect(lengths.map((length) => hex(encodeLeb128(length)))).toEqual(known);
  });

  it.each<[string, Partial<FileEtagContext>, string?]>([
    ["a genesis that is not 64 lower-case hex digits", { genesis: "AB".repeat(32) }],
    ["a short genesis", { genesis: "ab".repeat(31) }],
    ["a negative era", { era: -1 }],
    ["an era that is not whole", { era: 1.5 }],
    ["an era past 2^53", { era: 2 ** 53 }],
    ["an empty module", { module: "" }],
    ["a name of upper-case letters", { name: "Spends" }],
    ["a name of 65 characters", { name: "a".repeat(65) }],
    ["a content hash in upper-case hex", {}, contentHash.toUpperCase()],
  ])("refuses %s", (_, change, hash = contentHash) => {
    expect(() => fileEtag({ ...context, ...change }, hash)).toThrow(RangeError);
  });
});
