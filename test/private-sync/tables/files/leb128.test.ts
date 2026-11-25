import { describe, expect, it } from "vitest";
import { decodeLeb128, encodeLeb128, LEB128_MAX } from "../../../../src/private-sync/tables/files/index.js";
import { seeded } from "./helpers.js";

/** Unsigned LEB128, as the date map writes its counters. */

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const fromHex = (text: string) => Uint8Array.from(Buffer.from(text, "hex"));

describe("unsigned LEB128", () => {
  it("writes the known encodings, shortest form, up to 2^64 − 1", () => {
    const known: [number | bigint, string][] = [
      [0, "00"],
      [1, "01"],
      [127, "7f"],
      [128, "8001"],
      [300, "ac02"],
      [16_384, "808001"],
      [2 ** 53 - 1, "ffffffffffffff0f"],
      [2n ** 53n, "8080808080808010"],
      [LEB128_MAX, "ffffffffffffffffff01"],
    ];
    for (const [value, encoded] of known) {
      expect(hex(encodeLeb128(value))).toBe(encoded);
      expect(decodeLeb128(fromHex(encoded), 0)).toEqual({ value: BigInt(value), next: encoded.length / 2 });
    }
  });

  it("reads back every value it writes, one after another", () => {
    const random = seeded(2);
    const values = Array.from({ length: 500 }, () => BigInt(Math.floor(random.next() * 2 ** random.int(0, 53))));
    const bytes = Uint8Array.from(values.flatMap((value) => [...encodeLeb128(value)]));
    let at = 0;
    for (const value of values) {
      const read = decodeLeb128(bytes, at);
      expect(read.value).toBe(value);
      at = read.next;
    }
    expect(at).toBe(bytes.byteLength);
  });

  it("refuses to write a negative, fractional or too large value", () => {
    for (const value of [-1, 1.5, Number.NaN, 2 ** 53, -1n, LEB128_MAX + 1n]) expect(() => encodeLeb128(value)).toThrow(RangeError);
  });

  it("refuses to read a value cut short, longer than its shortest form, or past 2^64 − 1", () => {
    expect(() => decodeLeb128(fromHex(""), 0)).toThrow(/ends with the bytes/);
    expect(() => decodeLeb128(fromHex("80"), 0)).toThrow(/ends with the bytes/);
    expect(() => decodeLeb128(fromHex("00ff"), 1)).toThrow(/at byte 1 ends with the bytes/);
    expect(() => decodeLeb128(fromHex("8000"), 0)).toThrow(/longer than its shortest form/);
    expect(() => decodeLeb128(fromHex("ff8000"), 0)).toThrow(/longer than its shortest form/);
    expect(() => decodeLeb128(fromHex("ffffffffffffffffff02"), 0)).toThrow(/past 2\^64 − 1/);
    expect(() => decodeLeb128(fromHex("ffffffffffffffffff8001"), 0)).toThrow(/longer than 10 bytes/);
  });
});
