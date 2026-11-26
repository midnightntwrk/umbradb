import { describe, expect, it } from "vitest";

import { ModuleFollower } from "../../../../src/private-sync/tables/follow/index.js";
import { IPIR_SP_1, type Profile } from "../../../../src/private-sync/tables/index.js";
import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { expectFollowedEqualsWhole, follow, namesOf, requestsFor, startFollower } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/**
 * A name whose records no allowed layout holds: more tables than a call takes (8), or no shape for its fullest bucket.
 * Its next layout that cannot be planned is reported, and the name goes on while its tables hold its records; at the
 * chain block they stop holding, it stops following, reported once, and the other names go on. Nothing throws after a
 * height is served, and the search for a layout ends.
 */

/** `SMALL` with a table of at most 2^18 cells: a bucket holds at most 56 nullifiers, a table 5,120 records of 98 bytes. */
const SPLIT: Profile = Object.freeze({ ...SMALL, name: "small-split", maxCells: 2 ** 18 });
const ONE_PREFIX = 0x12345678;

const records = (n: number, v: number, size: number): Uint8Array[] => Array.from({ length: n }, (_, i) => new Uint8Array(size).fill((v * 7 + i) & 0xff));
const sameBucket = (n: number, v: number) => Array.from({ length: n }, (_, i) => ({ prefix: ONE_PREFIX, record: new Uint8Array(36).fill((v * 16 + i) & 0xff) }));
const firstCoins: NameSpec = { name: "first-coins", layout: "records", recordBytes: 64, initial: 100, appended: [0, 0] };

/** Reports of build errors, by name, in order. */
function reports(): { readonly list: { name: string; kind: unknown; message: string }[]; readonly onBuildError: (name: string, error: unknown) => void } {
  const list: { name: string; kind: unknown; message: string }[] = [];
  return { list, onBuildError: (name, error) => void list.push({ name, kind: (error as { kind?: unknown }).kind, message: (error as Error).message }) };
}

describe("a name no allowed layout holds", () => {
  it("nullifiers of one prefix: every publication stands, and the name stops following once its bucket is full", async () => {
    const chain = new TestChain("one-prefix", [{ name: "nullifiers", layout: "buckets", recordBytes: 36, initial: 0, appended: [0, 0] }, firstCoins], 1);
    const engine = new StandInEngine({ profile: SPLIT });
    const told = reports();
    const follower = await startFollower(chain, engine, SPLIT, { sizing: { nullifiers: { chunk: 10, margin: 4 } }, onBuildError: told.onBuildError });
    let stoppedAt = 0;
    for (let h = 2; h <= 40; h++) {
      chain.push({ nullifiers: { nullifiers: sameBucket(2, h) }, "first-coins": { appended: records(3, h, 64) } });
      const published = follower.publish(await follower.prepare(h, chain.changesAt(h)));
      expect(follower.height).toBe(h);
      const nullifiers = published.names.find((n) => n.name === "nullifiers");
      if (nullifiers?.stopped === true) stoppedAt = h;
      await expectFollowedEqualsWhole(follower, chain, SPLIT);
      await follower.settled();
    }
    // A bucket of this profile holds at most 56 nullifiers: the block that brings the 57th and 58th stops the name.
    expect(stoppedAt).toBe(30);
    const view = follower.view("nullifiers");
    expect(view).toMatchObject({ height: 30, tables: 0, cols: 0, count: 58, stopped: { height: 30 } });
    expect(view.stopped!.reason).toMatch(/nullifiers stopped following at height 30: no layout of 8 tables or fewer holds the fullest bucket of 58 nullifiers/);
    expect(view.stopped!.reason).toMatch(/bucket 0x48 \(a prefix's first 10 bits\) of table 0 holds 58/);
    const stops = told.list.filter((r) => /stopped following/.test(r.message));
    expect(stops).toEqual([{ name: "nullifiers", kind: "no-layout", message: view.stopped!.reason }]);
    // Before the stop, the next layout that could not be planned was reported, and the name went on.
    const planned = told.list.filter((r) => /next layout cannot be planned/.test(r.message));
    expect(planned.length).toBeGreaterThan(0);
    expect(planned.every((r) => r.name === "nullifiers" && r.kind === "no-layout")).toBe(true);
    await expect(follower.answer({ name: "nullifiers", table: 0, height: 40 }, requestsFor(SPLIT, 256))).rejects.toMatchObject({ kind: "not-following" });
    await expect(follower.masks({ name: "nullifiers", table: 0, block: 0, height: 40 })).rejects.toMatchObject({ kind: "not-following" });
    expect(follower.memory().names.nullifiers).toEqual({ tables: [], building: [] });
    expect(engine.tableCount()).toBe(1);
    // A start at that height starts the other names and reports the stopped one.
    const again = reports();
    const restarted = await ModuleFollower.start({ engine, profile: SPLIT, names: namesOf(chain, { nullifiers: { chunk: 10, margin: 4 } }), onBuildError: again.onBuildError }, 40);
    expect(restarted.view("nullifiers")).toMatchObject({ height: 40, tables: 0, count: 78, stopped: { height: 40 } });
    expect(again.list).toEqual([{ name: "nullifiers", kind: "no-layout", message: restarted.view("nullifiers").stopped!.reason }]);
    await expectFollowedEqualsWhole(restarted, chain, SPLIT);
    restarted.close();
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  it("a name that would need nine tables stops following at the block that does not fit; the others go on", async () => {
    const commitments: NameSpec = { name: "commitments", layout: "records", recordBytes: 98, initial: 39_000, appended: [0, 0] };
    const chain = new TestChain("nine-tables", [commitments, firstCoins], 1);
    const engine = new StandInEngine({ profile: SPLIT });
    const told = reports();
    const follower = await startFollower(chain, engine, SPLIT, { sizing: { commitments: { chunk: 1500, margin: 700 } }, onBuildError: told.onBuildError });
    // 39,000 records plus 1,500: 8 tables of 5,120.
    expect(follower.view("commitments")).toMatchObject({ tables: 8 });
    for (const [h, n] of [[2, 1000], [3, 500], [4, 500], [5, 10]] as const) {
      chain.push({ commitments: { appended: records(n, h, 98) }, "first-coins": { appended: records(2, h, 64) } });
      await follow(follower, chain, h);
      await follower.settled();
      await expectFollowedEqualsWhole(follower, chain, SPLIT);
    }
    // At 40,500 records the next layout (42,000) needs 9 tables: reported, and the name goes on; 41,000 do not fit 8.
    expect(told.list.filter((r) => /next layout cannot be planned at height 3/.test(r.message))).toHaveLength(1);
    expect(follower.view("commitments")).toMatchObject({ height: 4, count: 41_000, tables: 0, stopped: { height: 4 } });
    expect(follower.view("commitments").stopped!.reason).toMatch(/no layout of 8 tables or fewer holds 41000 records plus a chunk of 1500: the rule gives 9 tables/);
    expect(told.list.filter((r) => /stopped following/.test(r.message))).toHaveLength(1);
    expect(follower.view("first-coins")).toMatchObject({ height: 5, count: 108 });
    expect(follower.height).toBe(5);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  it("ends the search for a layout of 60,000 nullifiers of one prefix on the design's profile, the name started stopped", async () => {
    const aimed: NameSpec = { name: "nullifiers", layout: "buckets", recordBytes: 36, initial: 60_000, appended: [0, 0], prefix: () => ONE_PREFIX };
    const chain = new TestChain("aimed", [aimed], 1);
    const engine = new StandInEngine({ profile: IPIR_SP_1 });
    const told = reports();
    const follower = await startFollower(chain, engine, IPIR_SP_1, { sizing: { nullifiers: { chunk: 28_000 } }, onBuildError: told.onBuildError });
    const view = follower.view("nullifiers");
    expect(view).toMatchObject({ tables: 0, count: 60_000, stopped: { height: 1 } });
    expect(view.stopped!.reason).toMatch(/fullest bucket of 60000 nullifiers plus a chunk of 28000: at 8 tables, bucket 0x91a \(a prefix's first 15 bits\) of table 0 holds 60000/);
    expect(told.list).toHaveLength(1);
    expect(engine.builds).toHaveLength(0);
    follower.close();
  });
});
