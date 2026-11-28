import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  COMMITMENT_ENTRY_BYTES,
  commitmentEntry,
  commitmentEntryParts,
  describeName,
  OUTPUT_CIPHERTEXT_BYTES,
} from "../../../src/private-sync/tables/index.js";

/**
 * The entry of `file/commitments` (`src/private-sync/tables/shielded.ts`) against its vectors
 * (`test/private-sync/vectors/commitments-file/`): real Preprod outputs of the output ciphertext vector with their
 * entries, and the file of the recorded tape `preprod-0-10000` with its SHA-256.
 */

interface VectorOutput {
  readonly treeIndex: number;
  readonly evidence: "ciphertext" | "public" | "none";
  readonly ciphertext: string | null;
  readonly entry?: string;
  readonly parts?: { readonly point: string; readonly tag: string } | null;
}

const vector = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../vectors/commitments-file/${name}`, import.meta.url), "utf8")) as T;
const ENTRIES = vector<{ readonly entryBytes: number; readonly outputs: readonly VectorOutput[] }>("entries.json");
const TAPE = vector<{ readonly outputs: readonly VectorOutput[]; readonly file: string; readonly size: number; readonly sha256: string; readonly zswapFirstFree: number }>(
  "preprod-0-10000.json",
);

const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const entryOf = (o: VectorOutput): Uint8Array => commitmentEntry(o.ciphertext === null ? null : fromHex(o.ciphertext));

describe("an entry of file/commitments", () => {
  it("is 36 bytes, the manifest's fileBytes of commitments", () => {
    expect([COMMITMENT_ENTRY_BYTES, ENTRIES.entryBytes, describeName("mod-shielded", "commitments").fileBytes]).toEqual([36, 36, 36]);
  });

  it("is the first 36 bytes of the ciphertext, or 36 zero bytes for an output without one (the vector)", () => {
    expect(ENTRIES.outputs.filter((o) => o.ciphertext === null).map((o) => o.evidence)).toEqual(["none"]);
    for (const o of ENTRIES.outputs) {
      expect(hex(entryOf(o)), `position ${o.treeIndex}`).toBe(o.entry);
      const parts = commitmentEntryParts(entryOf(o));
      expect(parts === undefined ? null : { point: hex(parts.point), tag: hex(parts.tag) }, `position ${o.treeIndex}`).toEqual(o.parts);
    }
  });

  it("takes nothing past byte 36 of the ciphertext: element 0's other bytes and elements 1 to 5 do not change it", () => {
    const ciphertext = fromHex(ENTRIES.outputs[0]!.ciphertext!);
    const changed = ciphertext.slice();
    for (let i = COMMITMENT_ENTRY_BYTES; i < OUTPUT_CIPHERTEXT_BYTES; i++) changed[i] = changed[i]! ^ 0xff;
    expect(hex(commitmentEntry(changed))).toBe(hex(commitmentEntry(ciphertext)));
    changed[35] = changed[35]! ^ 1;
    expect(hex(commitmentEntry(changed))).not.toBe(hex(commitmentEntry(ciphertext)));
  });

  it("gives copies: changing the entry or its parts changes neither the ciphertext nor the entry", () => {
    const ciphertext = fromHex(ENTRIES.outputs[0]!.ciphertext!);
    const entry = commitmentEntry(ciphertext);
    entry[0] = entry[0]! ^ 1;
    expect(ciphertext[0]).not.toBe(entry[0]);
    const parts = commitmentEntryParts(commitmentEntry(ciphertext))!;
    parts.point[0] = parts.point[0]! ^ 1;
    expect(hex(commitmentEntry(ciphertext).subarray(0, 32))).toBe(hex(ciphertext.subarray(0, 32)));
  });

  it("refuses a ciphertext or an entry of another length", () => {
    expect(() => commitmentEntry(new Uint8Array(223))).toThrow(/224 bytes, got 223/);
    expect(() => commitmentEntry(new Uint8Array(225))).toThrow(RangeError);
    expect(() => commitmentEntry("ab" as unknown as Uint8Array)).toThrow(/got string/);
    expect(() => commitmentEntryParts(new Uint8Array(35))).toThrow(/36 bytes, got 35/);
    expect(() => commitmentEntryParts(new Uint8Array(37))).toThrow(RangeError);
  });

  it("an entry of zeros has no parts; one non-zero byte anywhere gives them", () => {
    expect(commitmentEntryParts(new Uint8Array(36))).toBeUndefined();
    for (const at of [0, 31, 32, 35]) {
      const entry = new Uint8Array(36);
      entry[at] = 1;
      expect(commitmentEntryParts(entry), `byte ${at}`).toBeDefined();
    }
  });
});

describe("file/commitments of the tape preprod-0-10000 (the vector)", () => {
  it("is its outputs' entries in tree order, 36 bytes each, with its SHA-256", () => {
    expect(TAPE.outputs.map((o) => o.treeIndex)).toEqual(Array.from({ length: TAPE.zswapFirstFree }, (_, i) => i));
    const file = Buffer.concat(TAPE.outputs.map(entryOf));
    expect([file.length, TAPE.size]).toEqual([36 * TAPE.zswapFirstFree, 36 * TAPE.zswapFirstFree]);
    expect(hex(file)).toBe(TAPE.file);
    expect(createHash("sha256").update(file).digest("hex")).toBe(TAPE.sha256);
  });
});

describe("the file a Web wallet copies", () => {
  it("imports no other file and no package: shielded.ts stands alone", () => {
    const source = readFileSync(new URL("../../../src/private-sync/tables/shielded.ts", import.meta.url), "utf8");
    expect([...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g)].map((m) => m[1])).toEqual([]);
  });
});
