import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  DUST_EPOCH_UNIX_SECONDS,
  dustKeyBytes,
  dustTime,
  FIRST_COIN_CHANGE_BYTES,
  FIRST_COIN_MAP_ENTRY_BYTES,
  FIRST_COIN_RECORD_BYTES,
  FIRST_COIN_SPENT_OFFSET,
  FirstCoinRangeError,
  type FirstCoinValues,
  firstCoinChange,
  firstCoinChanges,
  firstCoinChangesOf,
  firstCoinMapEntry,
  firstCoinMatches,
  firstCoinRecord,
  firstCoinRecordParts,
  MAX_DUST_TIME,
  spentTimeBytes,
  UNSPENT_TIME,
  unixTime,
  withSpentTime,
} from "../../../src/private-sync/tables/index.js";

/**
 * The first-coin formats of the table layer (`src/private-sync/tables/dust-first-coins.ts`): the record both ways, the
 * two epochs, the unspent mark, each bound, the map's entry and every match, the change log's entry and a wallet's
 * reading of a range. The real first coins of the ledger are `test/features/mod-dust-first-coins/records-vector.test.ts`.
 */

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const EPOCH = BigInt(DUST_EPOCH_UNIX_SECONDS);

const VALUES: FirstCoinValues = Object.freeze({
  initialNonce: Uint8Array.from({ length: 32 }, (_, i) => i + 1),
  initialValue: 2n ** 95n + 7n,
  creationTime: 1_793_621_037n,
  position: 0xfedc_ba98n,
  nightValue: 2n ** 64n - 1n,
  spentTime: null,
});

describe("a first coin's record", () => {
  it("lays its fields out as the document's table, little-endian, with the unspent mark", () => {
    const record = firstCoinRecord(VALUES);
    expect(record.length).toBe(FIRST_COIN_RECORD_BYTES);
    expect(hex(record.subarray(0, 32))).toBe(hex(VALUES.initialNonce));
    expect(hex(record.subarray(32, 44))).toBe("070000000000000000000080");
    const created = Buffer.from(record).readUInt32LE(44);
    expect(created).toBe(Number(VALUES.creationTime - EPOCH));
    expect(Buffer.from(record).readUInt32LE(48)).toBe(0xfedc_ba98);
    expect(Buffer.from(record).readBigUInt64LE(52)).toBe(2n ** 64n - 1n);
    expect(Buffer.from(record).readUInt32LE(FIRST_COIN_SPENT_OFFSET)).toBe(UNSPENT_TIME);
  });

  it("reads back the values it was made from, spent or unspent", () => {
    expect(firstCoinRecordParts(firstCoinRecord(VALUES))).toEqual(VALUES);
    const spent = { ...VALUES, spentTime: 1_794_235_008n };
    expect(firstCoinRecordParts(firstCoinRecord(spent))).toEqual(spent);
  });

  it("changes only bytes 60 to 63 when its Night is spent", () => {
    const before = firstCoinRecord(VALUES);
    const after = withSpentTime(before, 1_794_235_008n);
    expect(hex(after.subarray(0, FIRST_COIN_SPENT_OFFSET))).toBe(hex(before.subarray(0, FIRST_COIN_SPENT_OFFSET)));
    expect(hex(after.subarray(FIRST_COIN_SPENT_OFFSET))).toBe(hex(spentTimeBytes(1_794_235_008n)));
    expect(hex(after)).toBe(hex(firstCoinRecord({ ...VALUES, spentTime: 1_794_235_008n })));
    expect(hex(withSpentTime(after, null))).toBe(hex(before));
  });

  it("refuses each value its field cannot hold, naming the field", () => {
    const refused = (change: Partial<FirstCoinValues>, field: RegExp): void => {
      expect(() => firstCoinRecord({ ...VALUES, ...change })).toThrow(field);
      expect(() => firstCoinRecord({ ...VALUES, ...change })).toThrow(FirstCoinRangeError);
    };
    refused({ initialValue: 2n ** 96n }, /initial value/);
    refused({ initialValue: -1n }, /initial value/);
    refused({ nightValue: 2n ** 64n }, /Night value/);
    refused({ position: 2n ** 32n }, /commitment position/);
    refused({ creationTime: EPOCH - 1n }, /creation time/);
    refused({ creationTime: EPOCH + BigInt(MAX_DUST_TIME) + 1n }, /creation time/);
    refused({ spentTime: EPOCH + BigInt(UNSPENT_TIME) }, /spent time/);
    refused({ spentTime: EPOCH - 1n }, /spent time/);
    expect(() => firstCoinRecord({ ...VALUES, initialNonce: new Uint8Array(31) })).toThrow(/initial nonce/);
    // The largest values pass.
    const largest = { ...VALUES, initialValue: 2n ** 96n - 1n, position: 2n ** 32n - 1n, creationTime: EPOCH + BigInt(MAX_DUST_TIME), spentTime: EPOCH + BigInt(MAX_DUST_TIME) };
    expect(firstCoinRecordParts(firstCoinRecord(largest))).toEqual(largest);
    const smallest = { ...VALUES, initialValue: 0n, nightValue: 0n, position: 0n, creationTime: EPOCH, spentTime: EPOCH };
    expect(firstCoinRecordParts(firstCoinRecord(smallest))).toEqual(smallest);
  });

  it("is read only at 64 bytes", () => {
    expect(() => firstCoinRecordParts(new Uint8Array(63))).toThrow(/64 bytes/);
  });
});

describe("the two epochs", () => {
  it("are 946,684,800 seconds apart, each way, with the unspent mark as null", () => {
    expect(dustTime(EPOCH)).toBe(0);
    expect(dustTime(1_794_235_008n)).toBe(1_794_235_008 - DUST_EPOCH_UNIX_SECONDS);
    expect(unixTime(0)).toBe(EPOCH);
    expect(unixTime(UNSPENT_TIME)).toBeNull();
    expect(unixTime(MAX_DUST_TIME)).toBe(EPOCH + BigInt(MAX_DUST_TIME));
    expect(() => dustTime(EPOCH - 1n)).toThrow(FirstCoinRangeError);
    expect(() => unixTime(-1)).toThrow(RangeError);
  });
});

describe("the first-coins map", () => {
  const key = (low: number[], fill: number): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => (i < low.length ? low[i]! : fill));

  it("takes bytes 0 to 3 of the owner's key, little-endian", () => {
    expect(hex(firstCoinMapEntry(key([1, 2, 3, 4], 9)))).toBe("01020304");
    expect(hex(dustKeyBytes(0x0403_0201n))).toBe(`01020304${"00".repeat(28)}`);
    expect(hex(firstCoinMapEntry(dustKeyBytes(2n ** 255n + 0xaabbccddn)))).toBe("ddccbbaa");
    expect(FIRST_COIN_MAP_ENTRY_BYTES).toBe(4);
    expect(() => firstCoinMapEntry(new Uint8Array(4))).toThrow(/32 bytes/);
  });

  it("gives every matching entry, never only the first: two sharing the wallet's 4 bytes, and none", () => {
    const mine = key([0xa1, 0xb2, 0xc3, 0xd4], 1);
    const other = key([0xa1, 0xb2, 0xc3, 0xd4], 2);
    const third = key([5, 6, 7, 8], 3);
    const map = Buffer.concat([third, mine, other, third, mine].map(firstCoinMapEntry));
    expect(firstCoinMatches(map, [mine])).toEqual([
      { index: 1, key: 0 },
      { index: 2, key: 0 },
      { index: 4, key: 0 },
    ]);
    expect(firstCoinMatches(map, [mine, third], 100).map((m) => [m.index, m.key])).toEqual([
      [100, 1],
      [101, 0],
      [102, 0],
      [103, 1],
      [104, 0],
    ]);
    expect(firstCoinMatches(map, [key([9, 9, 9, 9], 0)])).toEqual([]);
    expect(() => firstCoinMatches(map.subarray(1), [mine])).toThrow(/whole entries/);
  });
});

describe("the change log", () => {
  it("is 8 bytes an entry: the index and the new spent time, little-endian, since 2000", () => {
    const entry = firstCoinChange(0x0102_0304, EPOCH + 0x0a0b_0c0dn);
    expect(entry.length).toBe(FIRST_COIN_CHANGE_BYTES);
    expect(hex(entry)).toBe("040302010d0c0b0a");
    expect(firstCoinChanges(entry)).toEqual([{ index: 0x0102_0304, spentTime: EPOCH + 0x0a0b_0c0dn }]);
    expect(() => firstCoinChange(2 ** 32, EPOCH)).toThrow(FirstCoinRangeError);
    expect(() => firstCoinChange(1, EPOCH + BigInt(UNSPENT_TIME))).toThrow(FirstCoinRangeError);
    expect(() => firstCoinChanges(new Uint8Array(7))).toThrow(/whole entries/);
    expect(() => firstCoinChanges(Uint8Array.of(1, 0, 0, 0, 0xff, 0xff, 0xff, 0xff))).toThrow(/unspent mark/);
  });

  it("gives a wallet the entries of its own indexes in a range, in chain order, the last one its current time", () => {
    const log = Buffer.concat([
      firstCoinChange(3, EPOCH + 10n),
      firstCoinChange(7, EPOCH + 11n),
      firstCoinChange(9, EPOCH + 12n),
      firstCoinChange(3, EPOCH + 13n),
    ]);
    expect(firstCoinChangesOf(log, [3, 9])).toEqual([
      { index: 3, spentTime: EPOCH + 10n },
      { index: 9, spentTime: EPOCH + 12n },
      { index: 3, spentTime: EPOCH + 13n },
    ]);
    // The range since a count held: entries 2 on.
    expect(firstCoinChangesOf(log.subarray(2 * FIRST_COIN_CHANGE_BYTES), [3, 7])).toEqual([{ index: 3, spentTime: EPOCH + 13n }]);
    expect(firstCoinChangesOf(new Uint8Array(0), [3])).toEqual([]);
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

describe("the first coins' code, for a Web wallet", () => {
  it("is one file that imports no other, no package and nothing of Node.js, as first-coins.md says", () => {
    expect(reach("dust-first-coins.ts")).toEqual({ files: ["dust-first-coins.ts"], packages: [], nodeUses: [] });
  });

  it("is told apart from a file that imports others and a package (negative control)", () => {
    const manifest = reach("manifest.ts");
    expect([manifest.files.length > 1, manifest.packages]).toEqual([true, ["zod"]]);
  });
});
