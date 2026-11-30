import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  CIPHERTEXT_ELEMENT_BYTES,
  describeName,
  namedTable,
  OUTPUT_CIPHERTEXT_BYTES,
  READ_RECORD_BYTES,
  READ_RECORD_COMMITMENT_BYTES,
  READ_RECORD_ELEMENT_BYTES,
  READ_RECORD_ELEMENTS,
  readRecord,
  readRecordParts,
  rebuildElements,
  SCALAR_FIELD_PRIME,
} from "../../../src/private-sync/tables/index.js";

/**
 * The read record of `mod-shielded-outputs` (`src/private-sync/tables/shielded.ts`): the 98 bytes of real Preprod
 * outputs as the proof of concept's own rule gives them (`test/private-sync/vectors/read-record/records.json`), the
 * parts a wallet takes, and the elements it rebuilds from its pads.
 */

interface VectorOutput {
  readonly source: string;
  readonly position: number;
  readonly commitment: string;
  readonly evidence: "ciphertext" | "public" | "none";
  readonly ciphertext: string | null;
  readonly record: string;
}

const RECORDS = JSON.parse(readFileSync(new URL("../vectors/read-record/records.json", import.meta.url), "utf8")) as {
  readonly recordBytes: number;
  readonly outputs: readonly VectorOutput[];
  readonly fixtureChain?: readonly VectorOutput[];
};

const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const le = (bytes: Uint8Array): bigint => BigInt(`0x${Buffer.from(bytes).reverse().toString("hex") || "0"}`);
const leBytes = (value: bigint, length = 32): Uint8Array => Uint8Array.from(Buffer.from(value.toString(16).padStart(2 * length, "0"), "hex").reverse());

/** Field elements below the prime and messages of the given bytes, drawn from a named stream. */
function drawn(label: string, i: number, bytes: number): bigint {
  const digest = Buffer.concat([0, 1].map((n) => createHash("sha256").update(`${label}/${i}/${n}`).digest()));
  return le(digest.subarray(0, bytes)) % (bytes >= 32 ? SCALAR_FIELD_PRIME : 1n << BigInt(8 * bytes));
}

/** A ciphertext whose element i is pad i + message i in the field, with its pads and messages. */
function ciphertextOf(label: string): { ciphertext: Uint8Array; pads: Uint8Array; elements: bigint[]; messages: bigint[] } {
  const pads = Array.from({ length: 6 }, (_, i) => drawn(`${label}/pad`, i, 32));
  // The coin's messages: 0 (element 0), the nonce's last byte, its other 31, the token type's last byte, its other 31,
  // the value (16 bytes).
  const messages = [0n, drawn(`${label}/m`, 1, 1), drawn(`${label}/m`, 2, 31), drawn(`${label}/m`, 3, 1), drawn(`${label}/m`, 4, 31), drawn(`${label}/m`, 5, 16)];
  const elements = pads.map((pad, i) => (pad + messages[i]!) % SCALAR_FIELD_PRIME);
  const ciphertext = new Uint8Array(OUTPUT_CIPHERTEXT_BYTES);
  ciphertext.set(createHash("sha256").update(`${label}/point`).digest());
  elements.forEach((e, i) => ciphertext.set(leBytes(e), 32 + 32 * i));
  const padBytes = new Uint8Array(6 * 32);
  pads.forEach((pad, i) => padBytes.set(leBytes(pad), 32 * i));
  return { ciphertext, pads: padBytes, elements, messages };
}

describe("a read record", () => {
  it("is 98 bytes: the commitment's 16, then elements 1 to 5 kept to 1, 32, 1, 32 and 16 bytes; the table of commitments takes it", () => {
    expect([READ_RECORD_BYTES, READ_RECORD_COMMITMENT_BYTES, READ_RECORD_ELEMENT_BYTES, RECORDS.recordBytes]).toEqual([98, 16, 82, 98]);
    expect(READ_RECORD_ELEMENTS.map(([e, kept]) => [e, kept])).toEqual([
      [1, 1],
      [2, 32],
      [3, 1],
      [4, 32],
      [5, 16],
    ]);
    expect(describeName("mod-shielded", "commitments").tableBytes).toBe(READ_RECORD_BYTES);
    expect(namedTable("mod-shielded", "commitments")).toMatchObject({ layout: "records", recordBytes: READ_RECORD_BYTES });
  });

  it("of each Preprod output is the proof of concept's record of the same commitment and ciphertext", () => {
    expect(RECORDS.outputs.length).toBe(35);
    for (const o of [...RECORDS.outputs, ...(RECORDS.fixtureChain ?? [])]) {
      const record = readRecord(fromHex(o.commitment), o.ciphertext === null ? null : fromHex(o.ciphertext));
      expect(hex(record), `${o.source} position ${o.position}`).toBe(o.record);
    }
  });

  it("of an output with no ciphertext is the commitment's 16 bytes and 82 zero bytes; a wallet takes no elements from it", () => {
    const none = RECORDS.outputs.filter((o) => o.ciphertext === null);
    expect(none.length).toBe(1);
    const record = fromHex(none[0]!.record);
    expect(hex(record.subarray(0, 16))).toBe(none[0]!.commitment.slice(0, 32));
    expect(record.subarray(16).every((b) => b === 0)).toBe(true);
    expect(readRecordParts(record)).toEqual({ commitment: record.subarray(0, 16) });
  });

  it("gives a wallet the commitment's 16 bytes and the shortened elements, as copies", () => {
    for (const o of RECORDS.outputs.filter((v) => v.ciphertext !== null)) {
      const record = fromHex(o.record);
      const ciphertext = fromHex(o.ciphertext!);
      const parts = readRecordParts(record);
      expect(hex(parts.commitment)).toBe(o.commitment.slice(0, 32));
      expect(hex(parts.elements!)).toBe(
        hex(Buffer.concat([ciphertext.subarray(64, 65), ciphertext.subarray(96, 128), ciphertext.subarray(128, 129), ciphertext.subarray(160, 192), ciphertext.subarray(192, 208)])),
      );
      record.fill(0);
      expect(parts.commitment.some((b) => b !== 0)).toBe(true);
    }
  });

  it("refuses a commitment, a ciphertext or a record of another length", () => {
    const commitment = new Uint8Array(32).fill(1);
    expect(() => readRecord(new Uint8Array(31), null)).toThrow(/commitment is 32 bytes, got 31/);
    expect(() => readRecord(commitment, new Uint8Array(223))).toThrow(/ciphertext is 224 bytes, got 223/);
    expect(() => readRecord("x" as never, null)).toThrow(/got string/);
    expect(() => readRecordParts(new Uint8Array(97))).toThrow(/read record is 98 bytes, got 97/);
  });
});

describe("the elements a wallet rebuilds", () => {
  it("are elements 1 to 5 whole, from the record's shortened elements and the ciphertext's six pads", () => {
    for (let i = 0; i < 50; i++) {
      const { ciphertext, pads, elements, messages } = ciphertextOf(`rebuild ${i}`);
      const record = readRecord(new Uint8Array(32).fill(i), ciphertext);
      const rebuilt = rebuildElements(readRecordParts(record).elements!, pads);
      expect(hex(rebuilt), `ciphertext ${i}`).toBe(hex(ciphertext.subarray(64)));
      // Each message is the element less its pad.
      for (let e = 1; e <= 5; e++) {
        const got = le(rebuilt.subarray((e - 1) * CIPHERTEXT_ELEMENT_BYTES, e * CIPHERTEXT_ELEMENT_BYTES));
        expect((got - le(pads.subarray(32 * e, 32 * e + 32)) + SCALAR_FIELD_PRIME) % SCALAR_FIELD_PRIME).toBe(messages[e]);
        expect(got).toBe(elements[e]);
      }
    }
  });

  it("are not an element whose pad and message passed the prime: the case the record cannot carry, about once in 2^127", () => {
    // Pad 5 just below the prime: pad + value wraps, so the element's low 16 bytes are not those of pad + value.
    const { ciphertext, pads } = ciphertextOf("wrap");
    const value = (1n << 100n) + 12345n;
    const pad = SCALAR_FIELD_PRIME - 5n;
    pads.set(leBytes(pad), 32 * 5);
    ciphertext.set(leBytes((pad + value) % SCALAR_FIELD_PRIME), 32 + 32 * 5);
    const rebuilt = rebuildElements(readRecordParts(readRecord(new Uint8Array(32), ciphertext)).elements!, pads);
    expect(le(rebuilt.subarray(128, 160))).not.toBe((pad + value) % SCALAR_FIELD_PRIME);
    // Elements 1 to 4 are unaffected.
    expect(hex(rebuilt.subarray(0, 128))).toBe(hex(ciphertext.subarray(64, 192)));
  });

  it("are other elements, not an error, with pads that are not the ciphertext's", () => {
    const { ciphertext } = ciphertextOf("own");
    const { pads } = ciphertextOf("another's");
    const rebuilt = rebuildElements(readRecordParts(readRecord(new Uint8Array(32), ciphertext)).elements!, pads);
    expect(hex(rebuilt)).not.toBe(hex(ciphertext.subarray(64)));
  });

  it("refuses shortened elements or pads of another length", () => {
    expect(() => rebuildElements(new Uint8Array(81), new Uint8Array(192))).toThrow(/elements are 82 bytes, got 81/);
    expect(() => rebuildElements(new Uint8Array(82), new Uint8Array(160))).toThrow(/pads are 192 bytes, got 160/);
  });
});
