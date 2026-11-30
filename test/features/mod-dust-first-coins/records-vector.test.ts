import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  firstCoinChange,
  firstCoinChanges,
  firstCoinMapEntry,
  firstCoinRecord,
  firstCoinRecordParts,
  spentTimeBytes,
  withSpentTime,
} from "../../../src/private-sync/tables/index.js";
import { coinCommitment, coinNonce, elementOf, recordLeaf } from "./ledger.js";

/**
 * The vector `test/private-sync/vectors/first-coins/records.json` of `docs/private-sync/dust/first-coins.md`, made from
 * the real Dust events of `vectors/dust-events/events.json`: each first coin's map entry and 64-byte record (one with
 * an initial value), the commitment and generation leaf a wallet computes from the record with the owner's key equal
 * to the stored ones; each generation update's change-log entry, the 4 bytes it writes, and its leaf from the record's
 * Night part; and one record before and after its Night is spent (a spent time chosen for the vector).
 * `UMBRADB_WRITE_VECTORS=1` writes it again; otherwise it must be what the codec gives, byte for byte.
 */

const EVENTS = new URL("../../private-sync/vectors/dust-events/events.json", import.meta.url);
const FILE = new URL("../../private-sync/vectors/first-coins/records.json", import.meta.url);
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";

/** The spent time the vector gives the before-and-after record: 2026-11-01T00:00:00Z. */
const CHOSEN_SPENT = 1_793_491_200n;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const bytes = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));

interface EventValues {
  readonly [field: string]: string | null;
}

function made(): Record<string, unknown> {
  const events = (JSON.parse(readFileSync(EVENTS, "utf8")) as { events: { network: string; height: number; kind: string; values: EventValues }[] }).events;
  const firstCoins = events
    .filter((e) => e.kind === "dust-initial-utxo")
    .map((e) => {
      const v = e.values;
      const values = {
        initialNonce: bytes(v.initialNonce!),
        initialValue: BigInt(v.initialValue!),
        creationTime: BigInt(v.creationTime!),
        position: BigInt(v.commitmentIndex!),
        nightValue: BigInt(v.nightValue!),
        spentTime: v.dtime === null ? null : BigInt(v.dtime!),
      };
      const record = firstCoinRecord(values);
      return {
        network: e.network,
        height: e.height,
        index: Number(v.generationIndex),
        owner: v.owner,
        mapEntry: hex(firstCoinMapEntry(bytes(v.owner!))),
        record: hex(record),
        nonce: v.nonce,
        commitment: v.commitment,
        generationLeaf: v.generationLeaf,
      };
    });
  const updates = events
    .filter((e) => e.kind === "dust-generation-dtime-update")
    .map((e) => {
      const v = e.values;
      return {
        network: e.network,
        height: e.height,
        index: Number(v.generationIndex),
        owner: v.owner,
        initialNonce: v.initialNonce,
        nightValue: v.nightValue,
        spentTime: v.dtime,
        change: hex(firstCoinChange(Number(v.generationIndex), BigInt(v.dtime!))),
        spentBytes: hex(spentTimeBytes(BigInt(v.dtime!))),
        generationLeaf: v.generationLeaf,
      };
    });
  const coin = firstCoins.find((c) => c.record.slice(64, 88) !== "0".repeat(24))!;
  const before = bytes(coin.record);
  const after = withSpentTime(before, CHOSEN_SPENT);
  const owner = elementOf(bytes(coin.owner!));
  return {
    about:
      "First-coin records of docs/private-sync/dust/first-coins.md from the real Dust events of ../dust-events/events.json: per first coin its index (the generation index), its owner's Dust public key (32 bytes little-endian), its map entry (bytes 0 to 3 of the key), its 64-byte record, and the nonce, commitment and generation leaf the ledger stored, which a wallet computes from the record with the key (dustFirstNonce, dustCommitment, the generation record's hash). Per generation update its change-log entry (index u32, spent time u32 seconds since 2000-01-01), the 4 bytes it writes at byte 60 of the record, and the leaf of the Night record it gives. spentInPlace: the first coin with an initial value, before and after a spent time chosen for the vector (not the chain's), with its change entry and both leaves. Hex lowercase; times in the record count from 2000-01-01 (946,684,800 seconds after 1970). Written by test/features/mod-dust-first-coins/records-vector.test.ts.",
    firstCoins,
    updates,
    spentInPlace: {
      index: coin.index,
      owner: coin.owner,
      spentTime: CHOSEN_SPENT.toString(),
      before: hex(before),
      after: hex(after),
      change: hex(firstCoinChange(coin.index, CHOSEN_SPENT)),
      leafBefore: hex(recordLeaf(owner, firstCoinRecordParts(before))),
      leafAfter: hex(recordLeaf(owner, firstCoinRecordParts(after))),
    },
  };
}

describe("the first-coin records vector", () => {
  const vector = made();

  it("is what the codec gives from the real events", () => {
    const text = `${JSON.stringify(vector, null, 1)}\n`;
    if (WRITE) writeFileSync(FILE, text);
    expect(readFileSync(FILE, "utf8")).toBe(text);
  });

  it("gives a wallet, from each record and its owner's key, the stored nonce, commitment and leaf", () => {
    const coins = vector.firstCoins as { owner: string; record: string; nonce: string; commitment: string; generationLeaf: string; mapEntry: string }[];
    expect(coins.length).toBe(3);
    expect(coins.some((c) => firstCoinRecordParts(bytes(c.record)).initialValue > 0n)).toBe(true);
    for (const c of coins) {
      const owner = elementOf(bytes(c.owner));
      const record = firstCoinRecordParts(bytes(c.record));
      expect(c.mapEntry).toBe(c.owner.slice(0, 8));
      expect(coinNonce(owner, record.initialNonce)).toBe(elementOf(bytes(c.nonce)));
      expect(hex(coinCommitment(owner, record))).toBe(c.commitment);
      expect(hex(recordLeaf(owner, record))).toBe(c.generationLeaf);
      // Another key gives another commitment: what drops a false match of the map.
      expect(hex(coinCommitment(owner + 1n, record))).not.toBe(c.commitment);
    }
  });

  it("gives each update's change entry and the leaf the chain stored for the spent Night record", () => {
    const updates = vector.updates as { index: number; owner: string; initialNonce: string; nightValue: string; spentTime: string; change: string; spentBytes: string; generationLeaf: string }[];
    expect(updates.length).toBe(2);
    for (const u of updates) {
      expect(firstCoinChanges(bytes(u.change))).toEqual([{ index: u.index, spentTime: BigInt(u.spentTime) }]);
      expect(u.change.slice(8)).toBe(u.spentBytes);
      const leaf = recordLeaf(elementOf(bytes(u.owner)), { nightValue: BigInt(u.nightValue), initialNonce: bytes(u.initialNonce), spentTime: BigInt(u.spentTime) });
      expect(hex(leaf)).toBe(u.generationLeaf);
    }
  });

  it("changes only the spent time in place, and the leaf with it", () => {
    const s = vector.spentInPlace as { before: string; after: string; leafBefore: string; leafAfter: string; index: number; change: string };
    expect(s.after.slice(0, 120)).toBe(s.before.slice(0, 120));
    expect(s.before.slice(120)).toBe("ffffffff");
    expect(s.change.slice(8)).toBe(s.after.slice(120));
    expect(s.leafAfter).not.toBe(s.leafBefore);
    const coin = (vector.firstCoins as { index: number; generationLeaf: string }[]).find((c) => c.index === s.index)!;
    expect(s.leafBefore).toBe(coin.generationLeaf);
  });
});
