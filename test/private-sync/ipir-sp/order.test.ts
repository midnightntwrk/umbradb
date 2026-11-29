import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { IpirSpAddon } from "../../../src/private-sync/ipir-sp/index.js";
import { ADDON_FILE, addonOrSkip, rowOf, rowsRead, tableCells, wallet } from "./helpers.js";

/**
 * When the add-on takes a block's cells and when it puts a block in place, through its TypeScript layer: a compile and
 * a preparation take the cells written when they are called, a compiled block is put in place in the step that
 * settles its promise, and the generation pairs an answer with the masks that decode it. The add-on's test-only hold
 * keeps pool work in flight, between what it took at its call and its compile, while the test acts. Skipped, with the
 * reason, when the add-on is not built.
 */

/**
 * rayon's pool, where the block work runs, is made at the add-on's first piece of work in this process and sized to the
 * cores, so on one core it has one thread. Work held there then keeps another table's work from starting: a server's
 * second table waits until the first table's work ends, but a held piece never ends while the test waits for the
 * other. So where this process has one core and the caller sets no size, the file asks rayon for two threads, before
 * the add-on's first work; the test that needs them is skipped, by name, where the pool still has one.
 */
if (process.env.RAYON_NUM_THREADS === undefined && availableParallelism() < 2) process.env.RAYON_NUM_THREADS = "2";
const POOL_THREADS = Number(process.env.RAYON_NUM_THREADS) || availableParallelism();

const { addon, skip } = addonOrSkip();
const RING = 2048;
const ROWS = 2048;

/** The add-on's test-only entries. */
interface Hooks {
  testHold(options: { answers?: string; blockJobs?: string }): void;
  testHolds(): { answersWaiting: number; blockJobsWaiting: number; blockJobsDone: number };
}

const hooks = (): Hooks => createRequire(import.meta.url)(ADDON_FILE) as Hooks;

/** Waits, yielding to the event loop, until `done()` holds. */
async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`waited a minute for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** A record of 49 cells. */
const record = (first: number): Uint16Array => Uint16Array.from({ length: 49 }, (_, i) => first + i);

/** Writes `cells` along `row` from `col` into column-major `all`. */
function put(all: Uint16Array, row: number, col: number, cells: Uint16Array): void {
  cells.forEach((value, i) => {
    all[(col + i) * ROWS + row] = value;
  });
}

describe.skipIf(addon === undefined)(`when the add-on takes cells and puts a block in place${skip}`, () => {
  const ipir = addon as IpirSpAddon;
  /** The tables the running test built, released after it whether it passed or not: none is left to a later test. */
  const built: { readonly released: boolean; release(): void }[] = [];
  afterEach(() => {
    hooks().testHold({ answers: "run", blockJobs: "run" });
    for (const table of built.splice(0)) if (!table.released) table.release();
  });

  /** `ipir.build`, the table kept for the release after the test. */
  async function build(input: Parameters<IpirSpAddon["build"]>[0]): ReturnType<IpirSpAddon["build"]> {
    const result = await ipir.build(input);
    built.push(result.table);
    return result;
  }

  /** The masks of one block of `cells`, compiled by a table of its own. */
  async function masksOf(cells: Uint16Array): Promise<Uint8Array> {
    const { table, blockMasks } = await build({ rows: ROWS, capacity: 1, cells });
    table.release();
    return blockMasks[0]!;
  }

  it("a compiled block is put in place when its promise settles, and the generation pairs answers with masks", async () => {
    const all = tableCells(ROWS, 2 * RING, 301);
    const { table, blockMasks, generation } = await build({ rows: ROWS, capacity: 2, cells: all });
    expect(generation).toBe(1);
    const a = record(0x1100);
    table.write(5, RING + 10, a);
    const before = table.publishedMasks();
    expect(before.generation).toBe(1);
    const w = await wallet({ rows: ROWS, cols: 2 * RING, masks: before.bytes });
    const call = w.call(rowsRead(ROWS));

    const done = hooks().testHolds().blockJobsDone;
    const compiling = table.compileBlock(1);
    // Without yielding: the block compiles on the pool, and nothing of it is in place until its promise settles.
    const deadline = Date.now() + 60_000;
    while (hooks().testHolds().blockJobsDone === done && Date.now() < deadline);
    expect(hooks().testHolds().blockJobsDone).toBe(done + 1);
    expect(table.masks(1)).toEqual({ bytes: blockMasks[1], generation: 1 });
    expect(table.publishedMasks()).toEqual(before);
    expect(table.info().generation).toBe(1);
    const early = table.answer(call.bytes);

    const compiled = await compiling;
    expect(compiled).toMatchObject({ block: 1, blocks: 2, generation: 2, dropped: false });
    expect(table.masks(1)).toEqual({ bytes: compiled.masks, generation: 2 });
    const old = await early;
    expect(old.generation).toBe(1);
    call.decode(old.answers).forEach((row, i) => expect(row).toEqual(rowOf(all, ROWS, rowsRead(ROWS)[i]!)));
    put(all, 5, RING + 10, a);
    const now = table.publishedMasks();
    expect(now.generation).toBe(2);
    const w2 = await wallet({ rows: ROWS, cols: 2 * RING, masks: now.bytes });
    const call2 = w2.call(rowsRead(ROWS));
    const fresh = await table.answer(call2.bytes);
    expect(fresh.generation).toBe(2);
    call2.decode(fresh.answers).forEach((row, i) => expect(row).toEqual(rowOf(all, ROWS, rowsRead(ROWS)[i]!)));
    w.free();
    w2.free();
    table.release();
  });

  it("a compile and a preparation take the cells written when they are called, not those written after", async () => {
    const all = tableCells(ROWS, RING, 311);
    const { table, blockMasks } = await build({ rows: ROWS, capacity: 1, cells: all });
    hooks().testHold({ blockJobs: "hold" });
    // A preparation, then a write on the same tick: the prepared block is the cells at the call.
    const preparing = table.prepareBlock(0);
    table.write(0, 0, Uint16Array.of(all[0]! ^ 1));
    // A write, a compile, then another write on the same tick: the compile has the first write only.
    const a = record(0x2200);
    table.write(7, 100, a);
    const compiling = table.compileBlock(0);
    table.write(8, 100, record(0x3300));
    await until(() => hooks().testHolds().blockJobsWaiting > 0, "the preparation to reach the hold");
    hooks().testHold({ blockJobs: "run" });
    const prepared = await preparing;
    expect(prepared.masks).toEqual(blockMasks[0]);
    expect(() => table.serve([prepared])).toThrow(expect.objectContaining({ kind: "invalid" }));
    const compiled = await compiling;
    const withA = all.slice();
    withA[0] = all[0]! ^ 1;
    put(withA, 7, 100, a);
    expect(compiled.masks).toEqual(await masksOf(withA));
    expect(table.info().pending).toEqual([0]);
    table.release();
  });

  it("of two compiles of one block the later cells stay, and a compile across a serve is dropped", async () => {
    const all = tableCells(ROWS, 2 * RING, 321);
    const { table } = await build({ rows: ROWS, capacity: 2, cells: all });
    const [a, b] = [record(0x4400), record(0x5500)];
    hooks().testHold({ blockJobs: "hold" });
    table.write(1, RING, a);
    const first = table.compileBlock(1);
    table.write(2, RING, b);
    const second = table.compileBlock(1);
    await until(() => hooks().testHolds().blockJobsWaiting > 0, "a compile to reach the hold");
    hooks().testHold({ blockJobs: "run" });
    const [one, two] = await Promise.all([first, second]);
    put(all, 1, RING, a);
    put(all, 2, RING, b);
    const both = await masksOf(all.slice(RING * ROWS));
    expect(table.masks(1).bytes).toEqual(both);
    expect(two.masks).toEqual(both);
    expect(table.masks(1).generation).toBe(one.dropped ? 2 : 3);
    expect(table.info().pending).toEqual([]);

    // A compile asked for before a prepared block of its block is served, and ending after: the served cells stay.
    const r = record(0x6600);
    const prepared = await table.prepareBlock(1, { runs: [{ row: 9, col: RING + 1, cells: r }] });
    const generation = table.info().generation;
    hooks().testHold({ blockJobs: "hold" });
    const late = table.compileBlock(1);
    expect(table.serve([prepared])).toMatchObject({ blocks: 2, generation: generation + 1 });
    hooks().testHold({ blockJobs: "run" });
    expect(await late).toMatchObject({ dropped: true, generation: generation + 1, masks: prepared.masks });
    expect(table.masks(1)).toEqual({ bytes: prepared.masks, generation: generation + 1 });
    table.release();
  });

  const besideSkip = POOL_THREADS < 2 ? " (skipped: rayon's pool has one thread)" : "";
  it.skipIf(POOL_THREADS < 2)(`a table's compiles and preparations run one after another, another table's beside them${besideSkip}`, async () => {
    const [a, b] = await Promise.all([
      build({ rows: ROWS, capacity: 3, cells: tableCells(ROWS, RING, 341) }),
      build({ rows: ROWS, capacity: 3, cells: tableCells(ROWS, RING, 342) }),
    ]);
    hooks().testHold({ blockJobs: "hold" });
    const work = [a.table.compileBlock(0), a.table.prepareBlock(1), a.table.compileBlock(0), a.table.prepareBlock(0)];
    await until(() => hooks().testHolds().blockJobsWaiting > 0, "the table's first piece to reach the hold");
    // Were the table's other pieces in the pool, they would reach the hold too.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(hooks().testHolds().blockJobsWaiting).toBe(1);
    const other = b.table.compileBlock(0);
    await until(() => hooks().testHolds().blockJobsWaiting === 2, "the other table's compile to reach the hold beside it");
    hooks().testHold({ blockJobs: "run" });
    const [first, , third] = (await Promise.all(work)) as { generation: number }[];
    expect(await other).toMatchObject({ block: 0, dropped: false });
    expect([first!.generation, third!.generation].sort()).toEqual([2, 3]);
    a.table.release();
    b.table.release();
  });

  it("a panic in the add-on's work is reported as failed, and the work after it goes on", async () => {
    const cells = tableCells(ROWS, RING, 351);
    const { table } = await build({ rows: ROWS, capacity: 1, cells });
    const w = await wallet({ rows: ROWS, cols: RING, masks: table.publishedMasks().bytes });
    const call = w.call([5]);
    hooks().testHold({ answers: "panic", blockJobs: "panic" });
    await expect(table.respond(call.bytes)).rejects.toMatchObject({
      kind: "failed",
      message: "the IPIR+SP answer panicked",
    });
    await expect(table.compileBlock(0)).rejects.toMatchObject({
      kind: "failed",
      message: "the IPIR+SP compile panicked",
    });
    // A preparation that panicked gives its place under the cap back.
    await expect(table.prepareBlock(0)).rejects.toMatchObject({ kind: "failed" });
    hooks().testHold({ answers: "run", blockJobs: "run" });
    expect(call.decode(await table.respond(call.bytes))[0]).toEqual(rowOf(cells, ROWS, 5));
    expect(await table.compileBlock(0)).toMatchObject({ dropped: false, generation: 2 });
    expect((await table.prepareBlock(0)).block).toBe(0);
    expect(table.info()).toMatchObject({ generation: 2, pending: [] });
    w.free();
    table.release();
  });

  it("a release with a compile and a preparation in flight: both end with their table, which is then gone", async () => {
    const before = ipir.tableCount();
    const { table } = await build({ rows: ROWS, capacity: 2, cells: tableCells(ROWS, RING, 331) });
    hooks().testHold({ blockJobs: "hold" });
    table.write(0, 0, Uint16Array.of(7));
    const compiling = table.compileBlock(0);
    const preparing = table.prepareBlock(1);
    await until(() => hooks().testHolds().blockJobsWaiting > 0, "a block job to reach the hold");
    table.release();
    expect(ipir.tableCount()).toBe(before);
    hooks().testHold({ blockJobs: "run" });
    expect(await compiling).toMatchObject({ block: 0, dropped: false, generation: 2 });
    expect(await preparing).toMatchObject({ block: 1 });
    await expect(table.compileBlock(0)).rejects.toMatchObject({ kind: "released" });
    expect(ipir.tableCount()).toBe(before);
  });
});
