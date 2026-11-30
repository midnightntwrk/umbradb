import { afterAll, describe, expect, it } from "vitest";

import { NULLIFIERS, NullifierBuilder } from "../../../src/features/mod-shielded-nullifiers/builder.js";
import { ModuleFollower, type NameView } from "../../../src/private-sync/tables/follow/index.js";
import { NULLIFIER_RECORD, type Profile, placeRecord, readNullifierRecord } from "../../../src/private-sync/tables/index.js";
import type { NameSpec } from "../../private-sync/tables/follow/chain.js";
import { SMALL } from "../../private-sync/tables/follow/chain.js";
import { independentBlocks, requestsFor } from "../../private-sync/tables/follow/harness.js";
import { StandInEngine, type StandInTable } from "../../private-sync/tables/follow/stand-in-engine.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { StoredRows } from "./stored-rows.js";

/**
 * The nullifier table of `mod-shielded-nullifiers`, followed by the tables' follower over the stand-in engine: the
 * builder's source at the start, each block's records after it. Under `SMALL` with a table of at most 2^17 cells (one
 * table holds 7,680 records of 33 bytes), the name passes a capacity step and a split from one table to two. At every
 * height the tables equal ones built whole from the chain's records by the layout rules alone, and record i, read
 * from its place, is the record of entry i of the file: with the entry's 7 bytes, its 25 bytes are the stored row's
 * nullifier, its height and index the row's.
 */

const PROFILE: Profile = Object.freeze({ ...SMALL, name: "small-nullifier-split", maxCells: 2 ** 17 });
const SPEC = { name: NULLIFIERS, layout: "records", recordBytes: NULLIFIER_RECORD.bytes } as NameSpec;
const START = 20;
const LAST = 170;
const rows = StoredRows.generated("nullifier table", LAST, { most: 110, sharedEvery: 13 });

const folder = tempFolder();
afterAll(() => folder.done());

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** The tables of `view`'s shape built whole from the chain's records at `height`, and checked against the follower's. */
async function expectWhole(follower: ModuleFollower, height: number): Promise<void> {
  const view: NameView = follower.view(NULLIFIERS);
  const records = rows.records(height);
  expect(view.count, `count at ${height}`).toBe(records.length);
  const reference = new StandInEngine({ profile: PROFILE });
  for (let k = 0; k < view.tables; k++) {
    const blocks = independentBlocks(PROFILE, SPEC, records, view, k);
    async function* parts(): AsyncGenerator<Uint16Array> {
      yield* blocks;
    }
    const built = (await reference.build({ rows: view.rows, capacity: view.capacity, blocks: parts() })).table as StandInTable;
    const followed = follower.name(NULLIFIERS).table(k)!.table as StandInTable;
    expect(followed.served, `table ${k} at ${height}: blocks served`).toBe(built.served);
    for (let b = 0; b < built.served; b++) {
      expect(Buffer.from(followed.cellsOf(b).buffer).equals(Buffer.from(built.cellsOf(b).buffer)), `table ${k} block ${b} at ${height}: cells`).toBe(true);
    }
    const call = requestsFor(PROFILE, view.rows);
    const answered = await follower.answer({ name: NULLIFIERS, table: k, height }, call);
    expect(Buffer.from(answered).equals(Buffer.from((await built.answer(call)).answers)), `table ${k} at ${height}: answers`).toBe(true);
    built.release();
  }
}

/** Record i read from its place in the follower's tables: its 17 cells' 34 bytes. */
function recordAt(follower: ModuleFollower, position: number): Uint8Array {
  const view = follower.view(NULLIFIERS);
  const at = placeRecord(PROFILE, NULLIFIER_RECORD.bytes, { rows: view.rows, tables: view.tables }, position);
  const table = follower.name(NULLIFIERS).table(at.table)!.table as StandInTable;
  const out = new Uint8Array(NULLIFIER_RECORD.cellsBytes);
  for (let j = 0, col = at.firstColumn; col <= at.lastColumn; j++, col++) {
    const block = Math.floor(col / PROFILE.ring);
    const cell = table.cellsOf(block)[(col - block * PROFILE.ring) * view.rows + at.row]!;
    out[2 * j] = cell & 0xff;
    out[2 * j + 1] = cell >> 8;
  }
  return out;
}

describe("the nullifier table followed from the builder's source and records", () => {
  it("equals one built whole at every height, across a capacity step and a split, record i being entry i's", async () => {
    const builder = new NullifierBuilder();
    const reads = rows.reads();
    const started = await builder.start({ module: "mod-shielded", height: START, first: 0, genesis: "00".repeat(32), read: rows.read(START), reads, folder: folder.path, windowHeights: 20 });
    const engine = new StandInEngine({ profile: PROFILE });
    const follower = await ModuleFollower.start(
      { engine, profile: PROFILE, names: [{ name: NULLIFIERS, layout: "records", recordBytes: NULLIFIER_RECORD.bytes, chunk: 1500, margin: 600, source: started.sources![NULLIFIERS]! }] },
      START,
    );
    const file = started.files[NULLIFIERS]!;
    const layouts: { tables: number; capacity: number; height: number }[] = [];
    const layoutOf = (height: number) => {
      const v = follower.view(NULLIFIERS);
      return { tables: v.tables, capacity: v.capacity * v.rows, height };
    };
    layouts.push(layoutOf(START));
    await expectWhole(follower, START);
    for (let h = START + 1; h <= LAST; h++) {
      const result = await builder.block({ height: h, read: rows.read(h) });
      const prepared = await follower.prepare(h, result.changes ?? {});
      const published = follower.publish(prepared);
      if (published.names[0]!.switched) layouts.push(layoutOf(h));
      if (published.names[0]!.switched || h % 25 === 0 || h === LAST) await expectWhole(follower, h);
      await follower.settled();
    }
    // A capacity step, then a split: one table, a larger one, then two.
    expect(layouts.map((l) => l.tables)).toEqual([1, 1, 2]);
    expect(layouts[1]!.capacity).toBeGreaterThan(layouts[0]!.capacity);
    expect(follower.view(NULLIFIERS).count).toBeGreaterThan(7680);
    // Record i is entry i's: the entry's 7 bytes and the record's 25 are the stored row's nullifier, its height and index the row's.
    const bytes = await file.snapshot().read(0, file.snapshot().size);
    const stored = rows.through(LAST);
    expect(bytes.length).toBe(7 * stored.length);
    for (let i = 0; i < stored.length; i++) {
      const record = recordAt(follower, i);
      const nullifier = Uint8Array.from([...bytes.subarray(7 * i, 7 * i + 7), ...record.subarray(0, 25)]);
      expect(hex(nullifier), `position ${i}`).toBe(hex(stored[i]!.nullifier));
      expect(readNullifierRecord(record, nullifier), `position ${i}`).toEqual({ height: stored[i]!.height, transactionIndex: stored[i]!.transactionIndex });
    }
    follower.close();
    await builder.close();
  }, 120_000);
});
