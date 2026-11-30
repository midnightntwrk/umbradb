import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  IPIR_SP_1,
  NULLIFIER_RECORD,
  nullifierEntry,
  nullifierMatches,
  nullifierRecord,
  placeRecord,
  readNullifierRecord,
  recordOfRow,
  settleNullifier,
} from "../../../src/private-sync/tables/index.js";

/**
 * A wallet's side of the nullifier file and table: two nullifiers can share their first 7 bytes, so a wallet collects
 * every entry its coin's nullifier matches (`nullifierMatches`), reads the records at all their positions, and keeps
 * the one whose 25 bytes complete its nullifier (`settleNullifier`); a read in which none does, and none is unreadable,
 * is clean, and only two clean reads at different heights show the coin unspent. The vectors `test/private-sync/vectors/nullifier-file/entries.json` hold nullifiers with their entries and
 * records, and a file whose entries share 7 bytes; `UMBRADB_WRITE_VECTORS=1` writes them again, otherwise the
 * functions must give them.
 */

const DIR = new URL("../vectors/nullifier-file/", import.meta.url);
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
const STREAM = "nullifier entries";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
/** 32 bytes drawn from `label`. */
const drawn = (label: string): Uint8Array => Uint8Array.from(createHash("sha256").update(`${STREAM}/${label}`).digest());
/** `nullifier`'s first 7 bytes with 25 bytes drawn from `label`: another nullifier with the same entry. */
const sharing = (nullifier: Uint8Array, label: string): Uint8Array => Uint8Array.from([...nullifier.subarray(0, 7), ...drawn(label).subarray(7)]);

interface Spent {
  readonly label: string;
  readonly nullifier: string;
  readonly height: number;
  readonly transactionIndex: number;
  readonly entry: string;
  readonly record: string;
}

interface Coin {
  readonly label: string;
  readonly nullifier: string;
  readonly matches: readonly number[];
  readonly spent: { readonly position: number; readonly height: number; readonly transactionIndex: number } | null;
}

interface Vectors {
  readonly about: string;
  readonly stream: string;
  /** Nullifiers in chain order, the file's entries: the nullifier, where it was spent, its entry and its record. */
  readonly spent: readonly Spent[];
  /** `file/nullifiers` of those nullifiers, hex. */
  readonly file: string;
  /** A wallet's coins: the positions their nullifiers match in the file, and where the records settle them spent. */
  readonly coins: readonly Coin[];
}

/** The chain of the vectors: its nullifiers in order, two pairs sharing 7 bytes with a coin's nullifier. */
function made(): Vectors {
  const wallet = drawn("wallet coin spent");
  const twice = drawn("wallet coin unspent, its 7 bytes in the file twice");
  const never = drawn("wallet coin unspent");
  const chain: { label: string; nullifier: Uint8Array; height: number; transactionIndex: number }[] = [
    { label: "a", nullifier: drawn("a"), height: 3, transactionIndex: 0 },
    { label: "another nullifier with the spent coin's 7 bytes", nullifier: sharing(wallet, "shares the spent coin's"), height: 3, transactionIndex: 1 },
    { label: "b", nullifier: drawn("b"), height: 5, transactionIndex: 0 },
    { label: "the wallet's spent coin", nullifier: wallet, height: 8, transactionIndex: 2 },
    { label: "c", nullifier: drawn("c"), height: 8, transactionIndex: 2 },
    { label: "one of two nullifiers with an unspent coin's 7 bytes", nullifier: sharing(twice, "first"), height: 9, transactionIndex: 0 },
    { label: "two of two nullifiers with an unspent coin's 7 bytes", nullifier: sharing(twice, "second"), height: 12, transactionIndex: 4_294_967_295 },
    { label: "d", nullifier: drawn("d"), height: 4_294_967_295, transactionIndex: 0 },
  ];
  const spent = chain.map((s) => ({
    label: s.label,
    nullifier: hex(s.nullifier),
    height: s.height,
    transactionIndex: s.transactionIndex,
    entry: hex(nullifierEntry(s.nullifier)),
    record: hex(nullifierRecord(s.nullifier, s.height, s.transactionIndex)),
  }));
  const file = Buffer.concat(chain.map((s) => nullifierEntry(s.nullifier)));
  const records = chain.map((s) => nullifierRecord(s.nullifier, s.height, s.transactionIndex));
  const coins = [
    { label: "spent, its 7 bytes shared with an earlier entry", nullifier: wallet },
    { label: "unspent, its 7 bytes in two entries of other nullifiers", nullifier: twice },
    { label: "unspent, no entry", nullifier: never },
  ].map((coin) => {
    const matches = nullifierMatches(file, coin.nullifier);
    const settled = settleNullifier(coin.nullifier, matches.map((position) => ({ position, record: records[position]! })));
    return { label: coin.label, nullifier: hex(coin.nullifier), matches, spent: settled ?? null };
  });
  return {
    about:
      "Shielded nullifiers with their entry of file/nullifiers (bytes 0 to 6) and their 33-byte record (bytes 7 to 31, height and transaction index, u32 little-endian); the file of those entries in chain order; and a wallet's coins: every position whose entry matches the coin's nullifier, and where the records at all of them settle it spent (null: no record completes it, a clean read; the coin is shown unspent only after two clean reads at different heights). Written by test/private-sync/tables/nullifier-matches.test.ts.",
    stream: STREAM,
    spent,
    file: hex(file),
    coins,
  };
}

describe("the vectors of the nullifier file's entries", () => {
  it("are what the functions give, byte for byte", () => {
    const vectors = made();
    const path = new URL("entries.json", DIR);
    const text = `${JSON.stringify(vectors, null, 2)}\n`;
    if (WRITE) {
      mkdirSync(DIR, { recursive: true });
      writeFileSync(path, text);
    }
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("hold entries and records cut from the nullifier by hand, and the matches a reader finds by hand", () => {
    const vectors = JSON.parse(readFileSync(new URL("entries.json", DIR), "utf8")) as Vectors;
    const u32 = (n: number): string => hex(Uint8Array.from([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, n >>> 24]));
    for (const s of vectors.spent) {
      expect(s.entry).toBe(s.nullifier.slice(0, 14));
      expect(s.record).toBe(s.nullifier.slice(14) + u32(s.height) + u32(s.transactionIndex));
    }
    expect(vectors.file).toBe(vectors.spent.map((s) => s.entry).join(""));
    for (const coin of vectors.coins) {
      const byHand = vectors.spent.flatMap((s, i) => (s.entry === coin.nullifier.slice(0, 14) ? [i] : []));
      expect(coin.matches, coin.label).toEqual(byHand);
      const own = vectors.spent.findIndex((s) => s.nullifier === coin.nullifier);
      expect(coin.spent, coin.label).toEqual(own < 0 ? null : { position: own, height: vectors.spent[own]!.height, transactionIndex: vectors.spent[own]!.transactionIndex });
    }
    // The three cases: a spent coin with another entry sharing its 7 bytes; an unspent coin with two; one with none.
    expect(vectors.coins.map((c) => [c.matches.length, c.spent === null])).toEqual([
      [2, false],
      [2, true],
      [0, true],
    ]);
  });
});

describe("nullifierMatches", () => {
  const n = drawn("n");
  const other = sharing(n, "other");
  const file = Buffer.concat([drawn("x"), other, drawn("y"), n].map(nullifierEntry));

  it("gives every entry equal to the nullifier's first 7 bytes, not only the first", () => {
    expect(nullifierMatches(file, n)).toEqual([1, 3]);
    expect(nullifierMatches(file, other)).toEqual([1, 3]);
    expect(nullifierMatches(file, drawn("absent"))).toEqual([]);
  });

  it("numbers the matches from the range's first entry", () => {
    expect(nullifierMatches(file.subarray(14), n, 2)).toEqual([3]);
    expect(nullifierMatches(file.subarray(7, 21), n, 1)).toEqual([1]);
    expect(nullifierMatches(new Uint8Array(0), n, 40)).toEqual([]);
  });

  it("refuses a range of part entries, a nullifier of another length and a first entry that is not a count", () => {
    expect(() => nullifierMatches(file.subarray(0, 13), n)).toThrow(/whole entries of 7 bytes, got 13/);
    expect(() => nullifierMatches(file, n.subarray(0, 7))).toThrow(/a nullifier is 32 bytes, got 7/);
    expect(() => nullifierMatches(file, n, -1)).toThrow(/an entry/);
    expect(() => nullifierMatches(file, n, 0.5)).toThrow(/an entry/);
  });
});

describe("settleNullifier", () => {
  const mine = drawn("mine");
  const other = sharing(mine, "other");
  const third = sharing(mine, "third");

  it("takes the one record whose 25 bytes complete the nullifier, whatever its place among the matches", () => {
    const records = [
      { position: 4, record: nullifierRecord(other, 10, 0) },
      { position: 9, record: nullifierRecord(mine, 12, 3) },
      { position: 11, record: nullifierRecord(third, 15, 1) },
    ];
    expect(settleNullifier(mine, records)).toEqual({ position: 9, height: 12, transactionIndex: 3 });
    expect(settleNullifier(mine, [...records].reverse())).toEqual({ position: 9, height: 12, transactionIndex: 3 });
  });

  it("places no spend when no record completes the nullifier, or nothing matched", () => {
    const records = [
      { position: 4, record: nullifierRecord(other, 10, 0) },
      { position: 11, record: nullifierRecord(third, 15, 1) },
    ];
    expect(records.map((r) => readNullifierRecord(r.record, mine))).toEqual([undefined, undefined]);
    expect(settleNullifier(mine, records)).toBeUndefined();
    expect(settleNullifier(mine, [])).toBeUndefined();
  });

  it("reads a wrong answer whose 34th byte is zero as another nullifier's record: one clean read cannot show a coin unspent", () => {
    // Masks of another height, or a server that lies: the cells are noise. About one wrong answer in 256 has a zero
    // 34th byte; it then completes nothing and gives nothing to unread, as other nullifiers' records do.
    const noise = Uint8Array.from({ length: NULLIFIER_RECORD.cellsBytes }, (_, i) => (i * 59 + 11) & 0xff);
    noise[NULLIFIER_RECORD.bytes] = 0;
    const unread: number[] = [];
    expect(settleNullifier(mine, [{ position: 5, record: noise }], (p) => unread.push(p))).toBeUndefined();
    expect(unread).toEqual([]);
    expect(settleNullifier(mine, [{ position: 5, record: nullifierRecord(other, 10, 0) }], (p) => unread.push(p))).toBeUndefined();
    expect(unread).toEqual([]);
  });

  it("takes a record as the 34 bytes of its cells, the last one zero", () => {
    const cells = new Uint8Array(NULLIFIER_RECORD.cellsBytes);
    cells.set(nullifierRecord(mine, 7, 1));
    expect(settleNullifier(mine, [{ position: 2, record: cells }])).toEqual({ position: 2, height: 7, transactionIndex: 1 });
  });

  it("counts cells that are no record as not completing the nullifier, gives their positions, and keeps the record that does", () => {
    const right = new Uint8Array(NULLIFIER_RECORD.cellsBytes);
    right.set(nullifierRecord(mine, 500, 2));
    // A wrong row's cells at another matching position: a stale or mixed answer, or masks of another height.
    const wrong = new Uint8Array(NULLIFIER_RECORD.cellsBytes).map((_, i) => (i * 37 + 5) & 0xff);
    const own = new Uint8Array(NULLIFIER_RECORD.cellsBytes);
    own.set(nullifierRecord(mine, 500, 2));
    own[33] = 1;
    const unread: number[] = [];
    const records = [
      { position: 3, record: right },
      { position: 9, record: wrong },
    ];
    expect(settleNullifier(mine, records, (position) => unread.push(position))).toEqual({ position: 3, height: 500, transactionIndex: 2 });
    expect(unread).toEqual([9]);
    expect(settleNullifier(mine, [...records].reverse())).toEqual({ position: 3, height: 500, transactionIndex: 2 });
    // None completes it, one could not be read: the read is not clean, and the coin stays as the file shows it.
    unread.length = 0;
    expect(settleNullifier(mine, [{ position: 4, record: nullifierRecord(other, 10, 0) }, { position: 9, record: own }], (p) => unread.push(p))).toBeUndefined();
    expect(unread).toEqual([9]);
    // A record of another length is the caller's error, not an answer's.
    expect(() => settleNullifier(mine, [{ position: 0, record: new Uint8Array(35) }], (p) => unread.push(p))).toThrow(/got 35/);
  });

  it("refuses two records that both complete the nullifier, and a position given twice", () => {
    expect(() =>
      settleNullifier(mine, [
        { position: 1, record: nullifierRecord(mine, 3, 0) },
        { position: 6, record: nullifierRecord(mine, 4, 0) },
      ]),
    ).toThrow(/positions 1 and 6 both complete the nullifier/);
    expect(() =>
      settleNullifier(mine, [
        { position: 1, record: nullifierRecord(other, 3, 0) },
        { position: 1, record: nullifierRecord(other, 3, 0) },
      ]),
    ).toThrow(/position 1 is given twice/);
    expect(() => settleNullifier(mine, [{ position: -2, record: nullifierRecord(other, 3, 0) }])).toThrow(/a position/);
    expect(() => settleNullifier(mine, [{ position: 0, record: new Uint8Array(32) }])).toThrow(/a nullifier record is 33 bytes/);
  });
});

describe("a nullifier record cut from its row", () => {
  const mine = drawn("cut mine");
  const layout = { rows: 2048, tables: 1 };
  const key = 38_052;
  const place = placeRecord(IPIR_SP_1, NULLIFIER_RECORD.bytes, layout, key);
  /** A row's cells with `bytes` at the record's place: cell j holds bytes 2j and 2j + 1, little-endian. */
  const rowWith = (bytes: Uint8Array): Uint16Array => {
    const row = new Uint16Array(place.lastColumn + 1);
    for (let j = 0; j < bytes.length / 2; j++) row[place.firstColumn + j] = bytes[2 * j]! | (bytes[2 * j + 1]! << 8);
    return row;
  };

  it("lies at one place whether cut as its 33 bytes or its 34", () => {
    expect(placeRecord(IPIR_SP_1, NULLIFIER_RECORD.cellsBytes, layout, key)).toEqual(place);
  });

  it("cut as its 17 cells, 34 bytes, as the pages say, gives cells that are no record to unread; cut at 33 it reads as another nullifier's", () => {
    // A wrong row (a stale or mixed answer, masks of another height): its 34th byte is not zero.
    const noise = Uint8Array.from({ length: NULLIFIER_RECORD.cellsBytes }, (_, i) => (i * 59 + 11) & 0xff);
    expect(noise[NULLIFIER_RECORD.bytes]).not.toBe(0);
    const row = rowWith(noise);
    const unread: number[] = [];
    const cut = recordOfRow(IPIR_SP_1, NULLIFIER_RECORD.cellsBytes, layout, key, row);
    expect(cut).toHaveLength(34);
    expect(settleNullifier(mine, [{ position: key, record: cut }], (p) => unread.push(p))).toBeUndefined();
    expect(unread).toEqual([key]);
    // Cut at the manifest's tableBytes, the byte that tells it is lost: the cells pass for another nullifier's record.
    unread.length = 0;
    const short = recordOfRow(IPIR_SP_1, NULLIFIER_RECORD.bytes, layout, key, row);
    expect(settleNullifier(mine, [{ position: key, record: short }], (p) => unread.push(p))).toBeUndefined();
    expect(unread).toEqual([]);
    // The record itself, cut either way, completes the nullifier.
    const own = new Uint8Array(NULLIFIER_RECORD.cellsBytes);
    own.set(nullifierRecord(mine, 3_607_312, 4));
    for (const bytes of [NULLIFIER_RECORD.cellsBytes, NULLIFIER_RECORD.bytes]) {
      expect(settleNullifier(mine, [{ position: key, record: recordOfRow(IPIR_SP_1, bytes, layout, key, rowWith(own)) }])).toEqual({
        position: key,
        height: 3_607_312,
        transactionIndex: 4,
      });
    }
  });

  it("is cut as 34 bytes by the page a wallet follows", () => {
    const page = readFileSync(new URL("../../../docs/private-sync/shielded/nullifier-record.md", import.meta.url), "utf8");
    expect(page).toContain("recordOfRow(profile, NULLIFIER_RECORD.cellsBytes, layout, i, cells)");
  });
});
