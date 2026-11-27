import { describe, expect, it } from "vitest";

import { ModuleFollower } from "../../../../src/private-sync/tables/follow/index.js";
import type { Profile } from "../../../../src/private-sync/tables/index.js";
import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { expectFollowedEqualsWhole, follow, namesOf, requestsFor, startFollower } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/**
 * A name whose records no allowed layout holds: more tables than a call takes (8). Its next layout that cannot be
 * planned is reported, and the name goes on while its tables hold its records; at the chain block they stop holding, it
 * stops following, reported once, and the other names go on. Nothing throws after a height is served.
 */

/** `SMALL` with a table of at most 2^18 cells: a table holds 5,120 records of 98 bytes. */
const SPLIT: Profile = Object.freeze({ ...SMALL, name: "small-split", maxCells: 2 ** 18 });

const records = (n: number, v: number, size: number): Uint8Array[] => Array.from({ length: n }, (_, i) => new Uint8Array(size).fill((v * 7 + i) & 0xff));
const firstCoins: NameSpec = { name: "first-coins", layout: "records", recordBytes: 64, initial: 100, appended: [0, 0] };

/** Reports of build errors, by name, in order. */
function reports(): { readonly list: { name: string; kind: unknown; message: string }[]; readonly onBuildError: (name: string, error: unknown) => void } {
  const list: { name: string; kind: unknown; message: string }[] = [];
  return { list, onBuildError: (name, error) => void list.push({ name, kind: (error as { kind?: unknown }).kind, message: (error as Error).message }) };
}

describe("a name no allowed layout holds", () => {
  it("a name that would need nine tables stops following at the block that does not fit; the others go on", async () => {
    const commitments: NameSpec = { name: "commitments", layout: "records", recordBytes: 98, initial: 39_000, appended: [0, 0] };
    const chain = new TestChain("nine-tables", [commitments, firstCoins], 1);
    const engine = new StandInEngine({ profile: SPLIT });
    const told = reports();
    const sizing = { commitments: { chunk: 1500, margin: 700 } };
    const follower = await startFollower(chain, engine, SPLIT, { sizing, onBuildError: told.onBuildError });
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
    const view = follower.view("commitments");
    expect(view).toMatchObject({ height: 4, count: 41_000, tables: 0, cols: 0, stopped: { height: 4 } });
    expect(view.stopped!.reason).toMatch(/commitments stopped following at height 4: no layout of 8 tables or fewer holds 41000 records plus a chunk of 1500: the rule gives 9 tables/);
    expect(told.list.filter((r) => /stopped following/.test(r.message))).toEqual([{ name: "commitments", kind: "no-layout", message: view.stopped!.reason }]);
    expect(follower.view("first-coins")).toMatchObject({ height: 5, count: 108 });
    expect(follower.height).toBe(5);
    // Its calls are refused and it holds no table; the other name's table stays.
    await expect(follower.answer({ name: "commitments", table: 0, height: 5 }, requestsFor(SPLIT, 256))).rejects.toMatchObject({ kind: "not-following" });
    await expect(follower.masks({ name: "commitments", table: 0, block: 0, height: 5 })).rejects.toMatchObject({ kind: "not-following" });
    expect(follower.memory().names.commitments).toEqual({ tables: [], building: [], kept: [] });
    expect(engine.tableCount()).toBe(1);
    // A start at that height starts the other names and reports the stopped one.
    const again = reports();
    const restarted = await ModuleFollower.start({ engine, profile: SPLIT, names: namesOf(chain, sizing), onBuildError: again.onBuildError }, 5);
    expect(restarted.view("commitments")).toMatchObject({ height: 5, tables: 0, count: 41_010, stopped: { height: 5 } });
    expect(again.list).toEqual([{ name: "commitments", kind: "no-layout", message: restarted.view("commitments").stopped!.reason }]);
    await expectFollowedEqualsWhole(restarted, chain, SPLIT);
    restarted.close();
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });
});
