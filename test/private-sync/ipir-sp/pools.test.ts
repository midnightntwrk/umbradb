import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { type IpirSpAddon, IpirSpError, load } from "../../../src/private-sync/ipir-sp/index.js";
import { fromHex, rowCells, tableVectors, vectorFile } from "./client/vectors.js";
import { ADDON_FILE, addonOrSkip, rowOf, rowsRead, tableCells, wallet } from "./helpers.js";

/**
 * The add-on's two pools: full builds on the build pool (a quarter of the cores, no more than the main pool's threads,
 * its threads named and at a lower priority, read back from the system: nice 10 on Linux, the utility QoS class on
 * macOS), answers and a block's compile on the main pool (a block a GPU compiles: on a thread of its own); a build that
 * holds no libuv thread; a pool's builds one after another; the same bytes from either pool; a build's error and panic
 * reaching its promise; builds counted while they wait and run; the build pool's size; the warning of a build pool
 * whose priority could not be lowered. The add-on's test-only hold keeps builds at their start while a test acts, so
 * no test depends on how long a build takes. Skipped, with the reason, when the add-on is not built (`npm run
 * build:native`). No test here times anything.
 */

const { addon, skip } = addonOrSkip();
const RING = 2048;
const REPOSITORY = fileURLToPath(new URL("../../..", import.meta.url));
const CHILD = fileURLToPath(new URL("./pools.child.ts", import.meta.url));

/** The add-on's entries for tests, and the table functions the tests call by handle. */
interface Testing {
  build(
    rows: number,
    capacity: number,
    cells: Uint16Array,
    options?: { pool?: string; backend?: string },
  ): Promise<{ handle: number }>;
  write(handle: number, row: number, col: number, cells: Uint16Array): number[];
  respond(handle: number, call: Uint8Array): Promise<{ answers: Uint8Array; count: number }>;
  publishedMasks(handle: number): { bytes: Uint8Array };
  release(handle: number): boolean;
  testWitnessBuild(rows: number, capacity: number, cells: Uint16Array, options?: { pool?: string }): Promise<string[]>;
  testWitnessCompile(handle: number, block: number): Promise<string[]>;
  testPanickingBuild(options?: { pool?: string }): Promise<void>;
  testHold(options: { builds?: string }): void;
  testHolds(): { buildsWaiting: number };
}

const isBuildThread = (name: string): boolean => /^ipir-sp-build-\d+$/.test(name);
const isMainThread = (name: string): boolean => /^rayon-\d+$/.test(name);

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (e: unknown) => e,
  );
}

/** Resolves once `ready()` holds, checking at every timer tick; rejects once `giveUp()` holds first. */
async function until(ready: () => boolean, giveUp: () => boolean, what: string): Promise<void> {
  while (!ready()) {
    if (giveUp()) throw new Error(`never saw ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe.skipIf(addon === undefined)(`the add-on's pools${skip}`, () => {
  const ipir = addon as IpirSpAddon;
  const testing = (): Testing => createRequire(import.meta.url)(ADDON_FILE) as Testing;
  afterEach(() => testing().testHold({ builds: "run" }));
  // A layer object's first build waits for the probe of the answer backends: probed first, so that every build here
  // reaches the add-on when it is asked for.
  beforeAll(async () => {
    await ipir.backends();
  });

  /** Holds builds at their start, and waits until the first of the build pool's queue is held there. */
  function holdBuilds(): { release(): void; untilHeld(): Promise<void> } {
    testing().testHold({ builds: "hold" });
    return {
      release: () => testing().testHold({ builds: "run" }),
      untilHeld: () =>
        until(
          () => testing().testHolds().buildsWaiting === 1,
          () => false,
          "a build held at its start",
        ),
    };
  }

  it("has a build pool of a quarter of the cores whose threads run at a lower priority than the main pool's", () => {
    const { main, build } = ipir.pools();
    const cores = availableParallelism();
    expect(main.threads).toBe(Number(process.env.RAYON_NUM_THREADS) || cores);
    expect(build.threads).toBe(Math.max(1, Math.min(Math.floor(cores / 4), main.threads)));
    expect(build.warning).toBeUndefined();
    expect(main.lowered).toBe(false);
    if (process.platform === "linux") {
      const nice = Number(/^nice (-?\d+)$/.exec(main.priority)?.[1]);
      expect(Number.isInteger(nice)).toBe(true);
      expect(build.priority).toBe(`nice ${Math.max(10, nice)}`);
      expect(build.lowered).toBe(true);
    } else if (process.platform === "darwin") {
      expect(build.priority).toBe("qos utility");
      expect(main.priority).toMatch(/^qos /);
      expect(main.priority).not.toBe("qos utility");
      expect(build.lowered).toBe(true);
    } else {
      expect(build.priority).toBe("unknown");
    }
  });

  it("runs a build's work on the build pool's threads only, or on the main pool's when asked", async () => {
    const rows = 2048;
    const cells = tableCells(rows, 2 * RING, 31);
    const onBuild = await testing().testWitnessBuild(rows, 2, cells);
    expect(onBuild.length).toBeGreaterThan(0);
    expect(onBuild.filter((name) => !isBuildThread(name))).toEqual([]);
    const onMain = await testing().testWitnessBuild(rows, 2, cells, { pool: "main" });
    expect(onMain.length).toBeGreaterThan(0);
    expect(onMain.filter((name) => !isMainThread(name))).toEqual([]);
  });

  it("answers and compiles a block on the main pool's threads (or a GPU) beside builds on the build pool", async () => {
    const rows = 2048;
    const cells = tableCells(rows, 2 * RING, 32);
    const raw = testing();
    // On the CPU: a table on a GPU that compiles blocks (`metal`) compiles them there, on a thread of its own.
    const { handle } = await raw.build(rows, 3, cells, { pool: "main", backend: "cpu" });
    expect(raw.write(handle, 5, 2 * RING, Uint16Array.of(7, 8, 9))).toEqual([2]);
    const w = await wallet({ rows, cols: 2 * RING, masks: raw.publishedMasks(handle).bytes });
    const call = w.call(rowsRead(rows));
    const others = tableCells(rows, 6 * RING, 33);
    const held = holdBuilds();
    const builds = [0, 1].map(() => ipir.build({ rows, capacity: 6, cells: others }));
    await held.untilHeld();
    const onTheGpuBefore = ipir.testing.uploads()?.compiled ?? 0;
    // The call takes the two served blocks when it is made, before the compile can serve the third.
    const [compiled, answered] = await Promise.all([raw.testWitnessCompile(handle, 2), raw.respond(handle, call.bytes)]);
    // The builds were held all along: the compile and the answer ran beside them.
    expect(ipir.pools().build).toMatchObject({ running: 1, waiting: 1 });
    if ((ipir.testing.uploads()?.compiled ?? 0) > onTheGpuBefore) {
      // A table on a GPU that compiles blocks: compiled there, on a thread of its own; no thread of a pool compiled it.
      expect(compiled).toEqual([]);
    } else {
      expect(compiled.length).toBeGreaterThan(0);
      expect(compiled.filter((name) => !isMainThread(name))).toEqual([]);
    }
    expect(answered.count).toBe(4);
    call.decode(answered.answers).forEach((row, i) => expect(row).toEqual(rowOf(cells, rows, rowsRead(rows)[i]!)));
    held.release();
    for (const { table } of await Promise.all(builds)) table.release();
    w.free();
    raw.release(handle);
  });

  it("holds no libuv thread: while five builds run, a call is answered, a file is read and a timer fires", async () => {
    const rows = 2048;
    const small = tableCells(rows, RING, 34);
    const { table } = await ipir.build({ rows, capacity: 1, cells: small, pool: "main" });
    const w = await wallet({ rows, cols: RING, masks: table.publishedMasks().bytes });
    const call = w.call(rowsRead(rows));
    const big = tableCells(rows, 4 * RING, 35);
    const settled: string[] = [];
    const held = holdBuilds();
    // Five builds, one more than libuv's four threads: were each to hold one, the file read below would wait for them.
    const builds = Array.from({ length: 5 }, () =>
      ipir.build({ rows, capacity: 4, cells: big }).then((built) => {
        settled.push("build");
        return built;
      }),
    );
    expect(ipir.pools().build.running + ipir.pools().build.waiting).toBe(5);
    await held.untilHeld();
    // One build held at its start on the build pool, the four others queued behind it.
    expect(ipir.pools().build).toMatchObject({ running: 1, waiting: 4 });
    const others = [
      table.respond(call.bytes).then((answers) => {
        settled.push("answer");
        return answers;
      }),
      readFile(fileURLToPath(import.meta.url)).then(() => settled.push("file")),
      new Promise((resolve) => setTimeout(resolve, 5)).then(() => settled.push("timer")),
    ];
    const [answers] = await Promise.all(others);
    expect([...settled].sort()).toEqual(["answer", "file", "timer"]);
    call.decode(answers as Uint8Array).forEach((row, i) => expect(row).toEqual(rowOf(small, rows, rowsRead(rows)[i]!)));
    held.release();
    const built = await Promise.all(builds);
    expect(settled.filter((s) => s === "build")).toHaveLength(5);
    const masks = built[0]!.table.publishedMasks().bytes;
    for (const { table: t, pool } of built) {
      expect(pool).toBe("build");
      expect(Buffer.compare(Buffer.from(t.publishedMasks().bytes), Buffer.from(masks))).toBe(0);
      t.release();
    }
    expect(ipir.pools().build).toMatchObject({ running: 0, waiting: 0 });
    w.free();
    table.release();
  });

  it("builds the same table on either pool, equal to the server's expected masks and answers", async () => {
    for (const vector of tableVectors()) {
      const cells = tableCells(vector.rows, vector.cols);
      for (const pool of ["build", "main"] as const) {
        const built = await ipir.build({ rows: vector.rows, capacity: vector.cols / RING, cells, pool });
        expect(built.pool).toBe(pool);
        expect(built.table.info().pool).toBe(pool);
        const masks = built.table.publishedMasks().bytes;
        expect(Buffer.compare(Buffer.from(masks), Buffer.from(vectorFile(vector.masks)))).toBe(0);
        const w = await wallet({ rows: vector.rows, cols: vector.cols, masks });
        for (const read of vector.reads) {
          w.random.next(fromHex(read.randomness));
          const call = w.call([read.row]);
          const answers = await built.table.respond(call.bytes);
          expect(Buffer.compare(Buffer.from(answers), Buffer.from(vectorFile(read.answer)))).toBe(0);
          expect(call.decode(answers)[0]).toEqual(rowCells(vector.rows, vector.cols, read.row));
        }
        w.free();
        built.table.release();
      }
    }
  });

  it("rejects a build's error and its panic, and the pool goes on", async () => {
    const rows = 2048;
    const cells = tableCells(rows, 2 * RING, 36);
    // Two blocks of cells for a capacity of one: refused before the build is queued.
    const error = await rejection(ipir.build({ rows, capacity: 1, cells }));
    expect(error).toBeInstanceOf(IpirSpError);
    expect(error).toMatchObject({
      kind: "invalid",
      message: "a table allocated for 1 column blocks is built with 1 to 1 blocks of cells, got 2",
    });
    for (const pool of ["build", "main"]) {
      const panicked = await rejection(testing().testPanickingBuild({ pool }));
      expect((panicked as Error).message).toBe("[failed] the IPIR+SP build panicked");
    }
    expect(() => testing().testPanickingBuild({ pool: "other" })).toThrow('[invalid] a build runs on the pool "build" or "main", not "other"');
    const { table } = await ipir.build({ rows, capacity: 2, cells });
    expect(table.info()).toMatchObject({ blocks: 2, pool: "build" });
    table.release();
    expect(ipir.pools()).toMatchObject({ main: { running: 0, waiting: 0 }, build: { running: 0, waiting: 0 } });
  });

  it("runs two builds one after the other, both correct, counting one running and one waiting, and none after", async () => {
    const rows = 2048;
    const cells = [tableCells(rows, 4 * RING, 37), tableCells(rows, 4 * RING, 38)];
    const held = holdBuilds();
    const order: number[] = [];
    const builds = cells.map((c, i) =>
      ipir.build({ rows, capacity: 4, cells: c }).then((built) => {
        order.push(i);
        return built;
      }),
    );
    expect(ipir.pools().build.running + ipir.pools().build.waiting).toBe(2);
    await held.untilHeld();
    expect(ipir.pools().build).toMatchObject({ running: 1, waiting: 1 });
    held.release();
    const built = await Promise.all(builds);
    expect(order).toEqual([0, 1]);
    expect(ipir.pools().build).toMatchObject({ running: 0, waiting: 0 });
    for (const [i, { table }] of built.entries()) {
      const w = await wallet({ rows, cols: 4 * RING, masks: table.publishedMasks().bytes });
      const call = w.call(rowsRead(rows));
      call.decode(await table.respond(call.bytes)).forEach((row, j) =>
        expect(row).toEqual(rowOf(cells[i]!, rows, rowsRead(rows)[j]!)),
      );
      w.free();
      table.release();
    }
  });

  it("keeps the build pool's size: the size in force again is taken, another or a bad one refused", () => {
    const threads = ipir.pools().build.threads;
    expect(() => load({ path: ADDON_FILE, buildThreads: threads })).not.toThrow();
    expect(() => load({ path: ADDON_FILE, buildThreads: threads + 1 })).toThrow(
      expect.objectContaining({
        kind: "invalid",
        message: `the build pool has ${threads} threads already: its size is set once, before the pool's first use`,
      }),
    );
    for (const [bad, shown] of [
      [0, "0"],
      [-1, "-1"],
      ["3", '"3"'],
    ] as const) {
      expect(() => load({ path: ADDON_FILE, buildThreads: bad as number })).toThrow(
        expect.objectContaining({ kind: "invalid", message: `buildThreads must be a whole number of 1 or more, got ${shown}` }),
      );
    }
  });

  it("says once, in a build's result and to onWarning, that the build pool's priority could not be lowered", () => {
    const out = execFileSync(process.execPath, ["--import", "tsx", CHILD, ADDON_FILE, "2", "refuse-lowering"], {
      cwd: REPOSITORY,
      encoding: "utf8",
      timeout: 120_000,
    });
    const seen = JSON.parse(out.trim().split("\n").at(-1)!) as {
      pools: { build: { lowered: boolean; warning?: string; priority: string } };
      warnings: string[][];
      onWarning: string[];
    };
    const warning = "the build pool's threads run at the priority they had: lowering it failed (refused, for a test)";
    expect(seen.warnings).toEqual([[warning], []]);
    expect(seen.onWarning).toEqual([warning]);
    expect(seen.pools.build).toMatchObject({ lowered: false, warning });
    if (process.platform === "darwin") expect(seen.pools.build.priority).not.toBe("qos utility");
  });

  it("takes the build pool's size set before its first use, in a process of its own", () => {
    const out = execFileSync(process.execPath, ["--import", "tsx", CHILD, ADDON_FILE, "3"], {
      cwd: REPOSITORY,
      encoding: "utf8",
      timeout: 120_000,
    });
    const seen = JSON.parse(out.trim().split("\n").at(-1)!) as {
      pools: { build: { threads: number; running: number } };
      pool: string;
      builtOn: string;
      refused?: { kind: string; message: string };
    };
    expect(seen.pools.build).toMatchObject({ threads: 3, running: 0 });
    expect([seen.pool, seen.builtOn]).toEqual(["build", "build"]);
    expect(seen.refused).toEqual({
      kind: "invalid",
      message: "the build pool has 3 threads already: its size is set once, before the pool's first use",
    });
  });
});
