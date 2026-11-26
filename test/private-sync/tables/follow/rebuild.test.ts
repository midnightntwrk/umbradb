import { describe, expect, it, vi } from "vitest";

import { groupsOfLeaves, type ModuleFollower, type Nullifier, recordsPerTable } from "../../../../src/private-sync/tables/follow/index.js";
import { bucketCapacity, placeNullifier, type Profile, recordGeometry, recordsInTable } from "../../../../src/private-sync/tables/index.js";
import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { deferred, expectFollowedEqualsWhole, follow, requestsFor, startFollower } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/**
 * A capacity step and a split in the background: when the room left falls under the margin the next layout is built
 * on the build pool from the source while the chain goes on; the chain blocks published meanwhile are written to it,
 * and it is served at one height for every table of the name. A block that does not fit waits for that build, or for
 * one sized for it on the main pool. A full nullifier bucket is a full table.
 */

const p = SMALL;
/** `SMALL` with a table of at most 2^18 cells: a name of 98-byte records splits past 5,120 records a table. */
const SPLIT: Profile = Object.freeze({ ...SMALL, name: "small-split", maxCells: 2 ** 18 });

const commitments = (initial: number, appended: readonly [number, number]): NameSpec => ({ name: "commitments", layout: "records", recordBytes: 98, initial, appended });

describe("a capacity step in the background", () => {
  it("builds the next layout on the build pool, follows the chain meanwhile, and switches at one height", async () => {
    const chain = new TestChain("step", [commitments(3000, [90, 110])], 1).grow(40);
    const release = deferred();
    const engine = new StandInEngine({ profile: p, buildHook: ({ pool }) => (pool === "build" ? release.promise : undefined) });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 1500, margin: 700 } } });
    const name = follower.name("commitments");
    const first = follower.view("commitments");
    // 3,000 records plus 1,500: 4 blocks of 1,280 at 256 rows.
    expect(first).toMatchObject({ tables: 1, rows: 256, capacity: 4 });
    let h = 2;
    while (name.building === "no") {
      await follow(follower, chain, h++);
      await expectFollowedEqualsWhole(follower, chain, p);
    }
    const started = h - 1;
    expect(engine.builds.at(-1)).toMatchObject({ pool: "build" });
    for (const stop = h + 4; h < stop; h++) {
      await follow(follower, chain, h);
      expect(name.building).toBe("running");
      expect(follower.view("commitments").capacity).toBe(4);
      await expectFollowedEqualsWhole(follower, chain, p);
    }
    release.resolve();
    await follower.settled();
    expect(name.building).toBe("ready");
    expect(engine.tableCount()).toBe(2);
    expect(follower.memory().names.commitments!.building).toHaveLength(1);
    const switched = await follow(follower, chain, h);
    expect(switched.names[0]!.switched).toBe(true);
    const after = follower.view("commitments");
    expect(after.capacity * after.rows).toBeGreaterThan(4 * 256);
    expect(after.changed).toEqual([new Array(after.cols / p.ring).fill(h)]);
    expect(name.building).toBe("no");
    expect(engine.tableCount()).toBe(1);
    expect(h - started).toBeGreaterThan(4);
    await expectFollowedEqualsWhole(follower, chain, p);
    for (h++; h <= chain.height; h++) {
      await follow(follower, chain, h);
      await expectFollowedEqualsWhole(follower, chain, p);
    }
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  it("makes a height whose records do not fit wait for the build under way, then serves it correct", async () => {
    const chain = new TestChain("wait", [commitments(4000, [0, 0])], 1);
    const release = deferred();
    const engine = new StandInEngine({ profile: p, buildHook: ({ pool }) => (pool === "build" ? release.promise : undefined) });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 1500, margin: 700 } } });
    // 4,000 plus 1,500 at 256 rows: 5 blocks, 6,400 records; 2,000 more leave 400, under the margin.
    const bytes = (n: number): Uint8Array[] => Array.from({ length: n }, (_, i) => new Uint8Array(98).fill(i & 0xff));
    chain.push({ commitments: { appended: bytes(2000) } });
    await follow(follower, chain, 2);
    expect(follower.name("commitments").building).toBe("running");
    chain.push({ commitments: { appended: bytes(1000) } });
    let done = false;
    const preparing = follower.prepare(3, chain.changesAt(3)).finally(() => {
      done = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    // The build is held: the height waits for it.
    expect(done).toBe(false);
    // Waiting for the build is not a block's compile: the gate lets calls through meanwhile.
    expect(follower.gate.state().blocks).toBe(0);
    await follower.answer({ name: "commitments", table: 0, height: 2 }, requestsFor(p, follower.view("commitments").rows));
    expect(done).toBe(false);
    release.resolve();
    const published = follower.publish(await preparing);
    expect(published.names[0]).toMatchObject({ switched: true });
    expect(published.names[0]!.waitMs).toBeGreaterThan(0);
    expect(follower.view("commitments").count).toBe(7000);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  it("builds a layout sized for a block that does not fit when none is under way, on the main pool", async () => {
    const chain = new TestChain("forced", [commitments(1200, [0, 0])], 1);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 100, margin: 1 } } });
    expect(follower.view("commitments").capacity).toBe(2);
    chain.push({ commitments: { appended: Array.from({ length: 3000 }, (_, i) => new Uint8Array(98).fill(i & 0xff)) } });
    const published = await follow(follower, chain, 2);
    expect(published.names[0]).toMatchObject({ switched: true, build: { pool: "main", height: 1 } });
    expect(engine.builds.at(-1)).toMatchObject({ pool: "main" });
    expect(follower.view("commitments")).toMatchObject({ count: 4200, changed: [[2, 2, 2, 2]] });
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  /**
   * A follower of `commitments` whose background builds fail while `failing()` says so: 3,000 records, 30 a block, a
   * chunk of 2,000 and a margin of 2,000, so the next layout is first tried at height 6 and every block fits for 40
   * heights. Returns the heights whose publication tried a build.
   */
  async function failingBuilds(stream: string, failing: () => boolean, onBuildError?: (name: string, error: unknown) => void) {
    const chain = new TestChain(stream, [commitments(3000, [30, 30])], 1).grow(40);
    const engine = new StandInEngine({
      profile: p,
      buildHook: ({ pool }) => {
        if (pool === "build" && failing()) throw new Error("a background build made to fail");
      },
    });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 2000, margin: 2000 } }, ...(onBuildError === undefined ? {} : { onBuildError }) });
    const tried: number[] = [];
    const follow1 = async (h: number): Promise<void> => {
      const builds = engine.builds.filter((b) => b.pool === "build").length;
      await follow(follower, chain, h);
      await follower.settled();
      if (engine.builds.filter((b) => b.pool === "build").length > builds) tried.push(h);
    };
    return { chain, engine, follower, tried, follow1 };
  }

  it("tries a failed background build again after 2, 4, 8, 16 heights, reports each failure, and switches once one is built", async () => {
    const errors: string[] = [];
    let failing = true;
    const run = await failingBuilds("retry", () => failing, (name, e) => void errors.push(`${name}: ${(e as Error).message}`));
    const { follower, tried, follow1 } = run;
    let h = 2;
    for (; tried.length < 4; h++) await follow1(h);
    expect(tried).toEqual([6, 8, 12, 20]);
    expect(errors).toEqual(new Array(4).fill("commitments: a background build made to fail"));
    expect(follower.name("commitments").lastBuildError).toMatchObject({ height: 20, failures: 4, retryAt: 36 });
    expect(follower.name("commitments").building).toBe("no");
    failing = false;
    for (; h <= 36; h++) await follow1(h);
    expect(tried).toEqual([6, 8, 12, 20, 36]);
    expect(follower.name("commitments").building).toBe("ready");
    expect(follower.name("commitments").lastBuildError).toBeUndefined();
    expect((await follow(follower, run.chain, 37)).names[0]!.switched).toBe(true);
    const view = follower.view("commitments");
    expect(view.capacity * view.rows).toBeGreaterThan(4 * 256);
    await expectFollowedEqualsWhole(follower, run.chain, p);
    expect(errors).toHaveLength(4);
    follower.close();
  });

  it("writes the first failure of a run with console.warn when the module gives no handler", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { follower, tried, follow1 } = await failingBuilds("retry-unheard", () => true);
      for (let h = 2; tried.length < 3; h++) await follow1(h);
      expect(tried).toEqual([6, 8, 12]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toMatch(/commitments: a background build failed at height 6 \(tried again from 8; .*\): a background build made to fail/);
      follower.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps a failure a report when the module's handler throws: no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const { follower, tried, follow1 } = await failingBuilds("retry-throws", () => true, () => {
        throw new Error("the handler threw");
      });
      for (let h = 2; tried.length < 3; h++) await follow1(h);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(follower.name("commitments").lastBuildError).toMatchObject({ failures: 3 });
      follower.close();
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("releases a layout being built when the follower closes", async () => {
    const chain = new TestChain("close", [commitments(3000, [300, 300])], 1).grow(6);
    const release = deferred();
    const engine = new StandInEngine({ profile: p, buildHook: ({ pool }) => (pool === "build" ? release.promise : undefined) });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 2000, margin: 1000 } } });
    for (let h = 2; follower.name("commitments").building === "no"; h++) await follow(follower, chain, h);
    expect(follower.name("commitments").building).toBe("running");
    follower.close();
    release.resolve();
    await follower.settled();
    expect(engine.tableCount()).toBe(0);
  });
});

describe("a split in the background", () => {
  it("makes one table two, every record at key mod 2, switched at one height", async () => {
    const chain = new TestChain("split", [commitments(3000, [90, 110])], 1).grow(30);
    const engine = new StandInEngine({ profile: SPLIT });
    const follower = await startFollower(chain, engine, SPLIT, { sizing: { commitments: { chunk: 1500, margin: 700 } } });
    expect(follower.view("commitments").tables).toBe(1);
    let split = 0;
    for (let h = 2; h <= chain.height; h++) {
      const published = await follow(follower, chain, h);
      if (published.names[0]!.switched) split = h;
      await expectFollowedEqualsWhole(follower, chain, SPLIT);
      await follower.settled();
    }
    expect(split).toBeGreaterThan(2);
    expect(follower.view("commitments").tables).toBe(2);
    expect(engine.tableCount()).toBe(2);
    follower.close();
  });

  it("splits a group table past 256 groups under the small profile, both halves of every group moving together", async () => {
    const leaves: NameSpec = { name: "paths", layout: "groups", recordBytes: 8192, initial: 240 * 256, appended: [250, 350] };
    const chain = new TestChain("split-groups", [leaves], 1).grow(14);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { sizing: { paths: { chunk: 10, margin: 5 } } });
    expect(follower.view("paths")).toMatchObject({ tables: 1, capacity: 16 });
    for (let h = 2; h <= chain.height; h++) {
      await follow(follower, chain, h);
      await follower.settled();
    }
    expect(follower.view("paths").tables).toBe(2);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
  });
});

describe("the catch-up of a layout built in the background", () => {
  /**
   * Whether chain block `height` fits the tables `follower` serves for `name`, by the layout rules alone: the records
   * of table 0 against a table's records, or every bucket's load against a bucket's records.
   */
  function fits(follower: ModuleFollower, chain: TestChain, spec: NameSpec, profile: Profile, height: number): boolean {
    const view = follower.view(spec.name);
    const changes = chain.changesAt(height)[spec.name] ?? {};
    if (spec.layout === "buckets") {
      const most = bucketCapacity(profile, recordGeometry(profile, spec.recordBytes), view.capacity * profile.ring);
      const loads = new Map<string, number>();
      for (const n of [...(chain.items(spec.name, height - 1) as Nullifier[]), ...(changes.nullifiers ?? [])]) {
        const at = placeNullifier(profile, { rows: view.rows, tables: view.tables }, n.prefix);
        const key = `${at.table}/${at.row}`;
        loads.set(key, (loads.get(key) ?? 0) + 1);
      }
      return Math.max(...loads.values()) <= most;
    }
    const after = view.count + (changes.appended ?? []).length;
    const records = spec.layout === "groups" ? groupsOfLeaves(after) : after;
    return recordsInTable(records, view.tables, 0) <= recordsPerTable(profile, { recordBytes: spec.recordBytes, rows: view.rows, capacity: view.capacity });
  }

  /**
   * Follows `name` until a next layout starts building from height `holdFrom` on (one before it is built at once),
   * holds that build while up to `heldHeights` heights that fit the old tables are published on them (at least two),
   * lets it go, and switches to it: a capacity step (`same tables`) or a split (`more tables`). Every height equals
   * tables built from the layout rules alone. Returns the changes the switch caught up with.
   */
  async function throughHeldBuild(
    stream: string,
    profile: Profile,
    spec: NameSpec,
    sizing: { chunk: number; margin: number },
    heldHeights: number,
    expected: "same tables" | "more tables",
    holdFrom = 2,
  ): Promise<{ appended: number; rewritten: number; nullifiers: number }> {
    const chain = new TestChain(stream, [spec], 1).grow(80);
    const hold = deferred();
    let holding = false;
    const engine = new StandInEngine({ profile, buildHook: ({ pool }) => (pool === "build" && holding ? hold.promise : undefined) });
    const follower = await startFollower(chain, engine, profile, { sizing: { [spec.name]: sizing } });
    const name = follower.name(spec.name);
    let h = 2;
    for (; h < holdFrom; h++) {
      await follow(follower, chain, h);
      await follower.settled();
    }
    const before = follower.view(spec.name);
    holding = true;
    while (name.building === "no") {
      await follow(follower, chain, h++);
      await expectFollowedEqualsWhole(follower, chain, profile);
      expect(h, "a build starts within the chain").toBeLessThan(chain.height - heldHeights);
    }
    const caught = { appended: 0, rewritten: 0, nullifiers: 0 };
    let held = 0;
    for (; held < heldHeights && fits(follower, chain, spec, profile, h); held++, h++) {
      const published = await follow(follower, chain, h);
      expect(published.names[0]!.switched).toBe(false);
      expect(name.building).toBe("running");
      const changes = chain.changesAt(h)[spec.name]!;
      caught.appended += (changes.appended ?? []).length;
      caught.rewritten += (changes.rewritten ?? []).length;
      caught.nullifiers += (changes.nullifiers ?? []).length;
      await expectFollowedEqualsWhole(follower, chain, profile);
    }
    expect(held, "heights published while the build was held").toBeGreaterThanOrEqual(2);
    holding = false;
    hold.resolve();
    await follower.settled();
    expect(name.building).toBe("ready");
    const switched = await follow(follower, chain, h);
    expect(switched.names[0]!.switched).toBe(true);
    const after = follower.view(spec.name);
    if (expected === "same tables") expect(after.tables).toBe(before.tables);
    else expect(after.tables).toBeGreaterThan(before.tables);
    expect(after.tables * after.rows * after.capacity).toBeGreaterThan(before.tables * before.rows * before.capacity);
    await expectFollowedEqualsWhole(follower, chain, profile);
    for (const stop = h + 3; ++h <= stop; ) {
      await follow(follower, chain, h);
      await expectFollowedEqualsWhole(follower, chain, profile);
    }
    follower.close();
    expect(engine.tableCount()).toBe(0);
    return caught;
  }

  const firstCoins: NameSpec = {
    name: "first-coins",
    layout: "records",
    recordBytes: 64,
    initial: 3000,
    appended: [40, 80],
    rewrites: { count: [1, 4], offset: 60, length: 4 },
  };
  const generationLeaves: NameSpec = {
    name: "generation-paths",
    layout: "groups",
    recordBytes: 8192,
    initial: 245 * 256,
    appended: [100, 300],
    rewrites: { count: [1, 4], offset: 0, length: 32 },
  };

  it("writes the records appended and rewritten in place meanwhile to a larger layout of first coins", async () => {
    const caught = await throughHeldBuild("catch-up/first-coins/step", p, firstCoins, { chunk: 1000, margin: 600 }, 5, "same tables");
    expect(caught.appended).toBeGreaterThan(0);
    expect(caught.rewritten).toBeGreaterThanOrEqual(5);
  });

  it("writes the records appended and rewritten in place meanwhile to first coins split in two", async () => {
    const caught = await throughHeldBuild("catch-up/first-coins/split", SPLIT, { ...firstCoins, initial: 7000, appended: [40, 120] }, { chunk: 900, margin: 500 }, 5, "more tables");
    expect(caught.rewritten).toBeGreaterThanOrEqual(5);
  });

  it("writes the leaves appended and rewritten in place meanwhile to generation leaves split in two", async () => {
    const caught = await throughHeldBuild("catch-up/generation-paths/split", p, generationLeaves, { chunk: 10, margin: 5 }, 4, "more tables");
    expect(caught.appended).toBeGreaterThan(0);
    expect(caught.rewritten).toBeGreaterThanOrEqual(4);
  });

  /** Nullifiers of which one in twenty falls in the first 2^24 prefixes: one bucket fills first. */
  const hotNullifiers: NameSpec = {
    name: "nullifiers",
    layout: "buckets",
    recordBytes: 36,
    initial: 300,
    appended: [10, 20],
    prefix: (d) => (d < 0.05 ? Math.floor((d / 0.05) * 2 ** 24) : Math.floor(((d - 0.05) / 0.95) * 2 ** 32)),
  };

  it("places the nullifiers that came meanwhile in a wider table in their chain order", async () => {
    const caught = await throughHeldBuild("catch-up/nullifiers/wider", p, hotNullifiers, { chunk: 4000, margin: 20 }, 4, "same tables");
    expect(caught.nullifiers).toBeGreaterThan(0);
  });

  it("places the nullifiers that came meanwhile in a nullifier table split in two", async () => {
    const caught = await throughHeldBuild("catch-up/nullifiers/split", SPLIT, { ...hotNullifiers, initial: 600 }, { chunk: 3000, margin: 16 }, 4, "more tables", 10);
    expect(caught.nullifiers).toBeGreaterThan(0);
  });
});

describe("the nullifier table", () => {
  /** Nullifiers of which about a third fall in the first 2^24 prefixes: one bucket of 256 fills first. */
  const hot: NameSpec = {
    name: "nullifiers",
    layout: "buckets",
    recordBytes: 36,
    initial: 300,
    appended: [10, 20],
    prefix: (d) => (d < 0.35 ? Math.floor((d / 0.35) * 2 ** 24) : Math.floor(((d - 0.35) / 0.65) * 2 ** 32)),
  };

  it("rebuilds the table wider when its fullest bucket nears full", async () => {
    const chain = new TestChain("bucket", [hot], 1).grow(40);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { sizing: { nullifiers: { chunk: 200, margin: 8 } } });
    const first = follower.view("nullifiers");
    let wider = false;
    for (let h = 2; h <= chain.height && !wider; h++) {
      const published = await follow(follower, chain, h);
      if (published.names[0]!.switched) {
        wider = true;
        const now = follower.view("nullifiers");
        expect(now.tables).toBe(1);
        expect(now.capacity * now.rows).toBeGreaterThan(first.capacity * first.rows);
      }
      await expectFollowedEqualsWhole(follower, chain, p);
      await follower.settled();
    }
    expect(wider).toBe(true);
    follower.close();
  });

  it("splits the name at the cell limit", async () => {
    const chain = new TestChain("bucket-split", [{ ...hot, initial: 200 }], 1).grow(40);
    const engine = new StandInEngine({ profile: SPLIT });
    const follower = await startFollower(chain, engine, SPLIT, { sizing: { nullifiers: { chunk: 100, margin: 8 } } });
    for (let h = 2; h <= chain.height; h++) {
      await follow(follower, chain, h);
      await expectFollowedEqualsWhole(follower, chain, SPLIT);
      await follower.settled();
    }
    expect(follower.view("nullifiers").tables).toBeGreaterThan(1);
    follower.close();
  });
});
