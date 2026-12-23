import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  DEFAULT_LOADED_HEIGHTS,
  DEFAULT_WINDOW_HEIGHTS,
  type EnginePastBlock,
  type EngineTable,
  type ModuleFollower,
  type NameView,
  PAST_FILE_EXTENSION,
  PastFiles,
  type ReplacedBlock,
  type TableEngine,
  type WindowFolder,
  windowOf,
} from "../../../../src/private-sync/tables/follow/index.js";
import { HeightLeft, NoTable, type Profile } from "../../../../src/private-sync/tables/index.js";
import { windowFolder } from "../../../../src/private-sync/tables/window-folder.js";
import { seeded } from "../random.js";
import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { deferred, follow, requestsFor, startFollower, wholeTables } from "./harness.js";
import { StandInEngine, type StandInTable } from "./stand-in-engine.js";

/**
 * The window of past heights over the stand-in engine: at every height of a chain, every height of the window is
 * answered as tables built whole at that height answer, with that height's shape and masks, for records appended and
 * records rewritten in place, across a rebuild and a split; what leaves the window is released and its files removed;
 * memory and files stay bounded; an answer in flight finishes; a restart starts with a window of one height.
 */

const p = SMALL;
/** `SMALL` with a table of at most 2^18 cells: a name of 98-byte records splits past 5,120 records a table. */
const SPLIT: Profile = Object.freeze({ ...SMALL, name: "small-split", maxCells: 2 ** 18 });

const folders: string[] = [];
afterAll(() => {
  for (const f of folders) rmSync(f, { recursive: true, force: true });
});

/** A window folder of the test's own. */
function folder(): { path: string; files: () => string[] } {
  const at = mkdtempSync(path.join(tmpdir(), "follow-window-"));
  folders.push(at);
  return { path: at, files: () => readdirSync(at).filter((n) => n.endsWith(PAST_FILE_EXTENSION)) };
}

/** `mod-shielded`'s names near a block's edge: `commitments` crosses into its next block in a few heights. */
const SHIELDED: readonly NameSpec[] = [
  { name: "commitments", layout: "records", recordBytes: 98, initial: 1250, appended: [1, 12] },
  { name: "nullifiers", layout: "records", recordBytes: 33, nullifiers: true, initial: 1100, appended: [0, 12] },
  { name: "paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "commitments" },
];

/** `mod-dust`'s names: first coins near a block's edge, first coins and generation leaves rewritten in place. */
const DUST: readonly NameSpec[] = [
  { name: "paths", layout: "groups", recordBytes: 8192, initial: 250, appended: [0, 12] },
  { name: "first-coins", layout: "records", recordBytes: 64, initial: 2030, appended: [0, 4], rewrites: { count: [0, 3], offset: 60, length: 4 } },
  { name: "generation-paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "first-coins", rewrites: { count: [0, 2], offset: 0, length: 32 } },
];

/** What tables built whole at a height give: the view, each served block's masks, the answers to the fixed requests. */
interface Reference {
  readonly view: NameView;
  readonly tables: readonly { readonly masks: readonly Uint8Array[]; readonly answers: Uint8Array }[];
}

/** The references of every name at the follower's height, from tables built whole at its views. */
async function referenceOf(follower: ModuleFollower, chain: TestChain, profile: Profile): Promise<Map<string, Reference>> {
  const engine = new StandInEngine({ profile });
  const out = new Map<string, Reference>();
  for (const name of follower.names) {
    const view = follower.view(name);
    const whole = await wholeTables(engine, profile, chain, name, view, follower.height);
    const tables = [];
    for (const t of whole) {
      const table = t as StandInTable;
      const masks = Array.from({ length: table.served }, (_, b) => table.masks(b).bytes);
      tables.push({ masks, answers: (await t.answer(requestsFor(profile, view.rows))).answers });
      t.release();
    }
    out.set(name, { view, tables });
  }
  return out;
}

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

/**
 * Every height of the window, as the follower serves it now, against its reference: the view, every table's answers
 * and every block's masks; the height before the window and the one after it are `HeightLeft`.
 */
async function expectWindow(follower: ModuleFollower, references: ReadonlyMap<number, ReadonlyMap<string, Reference>>, profile: Profile, first: number): Promise<void> {
  const { oldest, height: latest } = follower;
  for (let g = oldest; g <= latest; g++) {
    for (const [name, ref] of references.get(g)!) {
      const at = `${name} at ${g}, seen at ${latest}`;
      expect(follower.view(name, g), `${at}: view`).toEqual(ref.view);
      for (let k = 0; k < ref.view.tables; k++) {
        const answers = await follower.answer({ name, table: k, height: g }, requestsFor(profile, ref.view.rows));
        expect(same(answers, ref.tables[k]!.answers), `${at}, table ${k}: answers`).toBe(true);
        for (let b = 0; b < ref.tables[k]!.masks.length; b++) {
          expect(same(await follower.masks({ name, table: k, block: b, height: g }), ref.tables[k]!.masks[b]!), `${at}, table ${k} block ${b}: masks`).toBe(true);
        }
      }
    }
  }
  const name = follower.names[0]!;
  const rows = follower.view(name).rows;
  for (const g of [...(oldest > first ? [oldest - 1] : []), latest + 1]) {
    await expect(follower.answer({ name, table: 0, height: g }, requestsFor(profile, rows))).rejects.toBeInstanceOf(HeightLeft);
    await expect(follower.masks({ name, table: 0, block: 0, height: g })).rejects.toBeInstanceOf(HeightLeft);
    expect(() => follower.view(name, g)).toThrow(RangeError);
  }
}

describe("the window of past heights", () => {
  for (const [module, names, stream] of [
    ["mod-shielded", SHIELDED, "window/shielded"],
    ["mod-dust", DUST, "window/dust"],
  ] as const) {
    it(`answers every height of the window as tables built whole, at every height of 45: ${module}`, async () => {
      const chain = new TestChain(stream, names, 100).grow(45);
      if (module === "mod-dust") {
        // A first coin appended at one height and rewritten at the next; another rewritten at two heights in a row.
        const coin = new Uint8Array(64).fill(7);
        chain.push({ "first-coins": { appended: [coin] }, "generation-paths": { appended: [new Uint8Array(32).fill(8)] } });
        const key = chain.count("first-coins", chain.height) - 1;
        chain.push({ "first-coins": { rewritten: [{ key, offset: 60, bytes: Uint8Array.of(1, 2, 3, 4) }] } });
        chain.push({ "first-coins": { rewritten: [{ key: 5, offset: 60, bytes: Uint8Array.of(9, 9, 9, 9) }] } });
        chain.push({ "first-coins": { rewritten: [{ key: 5, offset: 60, bytes: Uint8Array.of(8, 8, 8, 8) }] } });
        chain.grow(2);
      }
      const engine = new StandInEngine({ profile: p });
      const dir = folder();
      const follower = await startFollower(chain, engine, p, { window: { folder: windowFolder(dir.path) } });
      const references = new Map<number, Map<string, Reference>>([[chain.start, await referenceOf(follower, chain, p)]]);
      await expectWindow(follower, references, p, chain.start);
      let left = 0;
      let gained = false;
      const grown = module === "mod-shielded" ? "commitments" : "first-coins";
      for (let h = chain.start + 1; h <= chain.height; h++) {
        const published = await follow(follower, chain, h);
        expect(published.oldest).toBe(windowOf(chain.start, h, DEFAULT_WINDOW_HEIGHTS).oldest);
        expect(published.left).toEqual(h - chain.start >= DEFAULT_WINDOW_HEIGHTS ? [h - DEFAULT_WINDOW_HEIGHTS] : []);
        left += published.left.length;
        references.set(h, await referenceOf(follower, chain, p));
        for (const g of published.left) references.delete(g);
        await expectWindow(follower, references, p, chain.start);
        if (follower.view(grown).cols > follower.view(grown, follower.oldest).cols) gained = true;
        await follower.settled();
        // What the window keeps is bounded: what at most 19 heights changed, each replaced block with a file.
        const report = follower.window();
        let replaced = 0;
        for (const n of Object.values(report.names)) {
          expect(n.heights).toBeLessThanOrEqual(DEFAULT_WINDOW_HEIGHTS - 1);
          for (const t of n.tables) replaced += t.replaced;
        }
        expect(engine.past.size).toBe(replaced);
        expect(report.files).toBe(replaced);
        expect(dir.files()).toHaveLength(replaced);
        expect(report.loadedBytes).toBeLessThanOrEqual(report.budget);
      }
      expect(left).toBe(45 + (module === "mod-dust" ? 6 : 0) - DEFAULT_WINDOW_HEIGHTS + 1);
      // The cases the chain was drawn for were answered: nothing changed since the height asked, blocks replaced with
      // cells taken back, and a table that gained a block since.
      expect(engine.pastAnswers.some((a) => a.states === 0 && a.cells === 0)).toBe(true);
      expect(engine.pastAnswers.some((a) => a.states > 0 && a.cells > 0)).toBe(true);
      expect(engine.pastAnswers.some((a) => a.states >= 2)).toBe(true);
      expect(gained).toBe(true);
      follower.close();
      expect(engine.past.size).toBe(0);
      expect(engine.tableCount()).toBe(0);
      expect(dir.files()).toEqual([]);
    }, 120_000);
  }

  it("keeps the old layout of a split for the heights it served, each with its own call size, then releases it", async () => {
    const chain = new TestChain("split", [{ name: "commitments", layout: "records", recordBytes: 98, initial: 3000, appended: [90, 110] }], 1).grow(30);
    const engine = new StandInEngine({ profile: SPLIT });
    const dir = folder();
    const follower = await startFollower(chain, engine, SPLIT, { sizing: { commitments: { chunk: 1500, margin: 700 } }, window: { folder: windowFolder(dir.path), heights: 6 } });
    const references = new Map<number, Map<string, Reference>>([[1, await referenceOf(follower, chain, SPLIT)]]);
    let split = 0;
    let old: StandInTable | undefined;
    for (let h = 2; h <= chain.height; h++) {
      const before = follower.name("commitments").table(0)!.table as StandInTable;
      const published = await follow(follower, chain, h);
      if (published.names[0]!.switched) {
        split = h;
        old = before;
      }
      references.set(h, await referenceOf(follower, chain, SPLIT));
      await expectWindow(follower, references, SPLIT, 1);
      const kept = follower.memory().names.commitments!.kept;
      if (split > 0 && h < split + 5) {
        // The old layout answers the heights before the switch: one table then, two now.
        expect(kept).toHaveLength(1);
        expect(engine.live.has(old!)).toBe(true);
        expect(follower.view("commitments", split - 1).tables).toBe(1);
        expect(follower.view("commitments", h).tables).toBe(2);
      } else if (split > 0) {
        // Its last height left: released.
        expect(kept).toEqual([]);
        expect(engine.live.has(old!)).toBe(false);
      }
      await follower.settled();
    }
    expect(split).toBeGreaterThan(2);
    expect(split + 5).toBeLessThan(chain.height);
    follower.close();
    expect(engine.tableCount()).toBe(0);
    expect(dir.files()).toEqual([]);
  }, 120_000);

  it("keeps the old layout of a capacity step built for a block that did not fit", async () => {
    const chain = new TestChain("forced", [{ name: "commitments", layout: "records", recordBytes: 98, initial: 1200, appended: [5, 5] }], 1);
    chain.grow(3);
    chain.push({ commitments: { appended: Array.from({ length: 3000 }, (_, i) => new Uint8Array(98).fill(i & 0xff)) } });
    chain.grow(3);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p, { sizing: { commitments: { chunk: 100, margin: 1 } }, window: { folder: windowFolder(folder().path), heights: 4 } });
    const references = new Map<number, Map<string, Reference>>([[1, await referenceOf(follower, chain, p)]]);
    for (let h = 2; h <= chain.height; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
      await expectWindow(follower, references, p, 1);
    }
    expect(follower.view("commitments", follower.oldest).capacity).toBeGreaterThan(2);
    follower.close();
    expect(engine.tableCount()).toBe(0);
  });

  it("answers the same bytes with the states read from files, removes a file when its last height leaves, and fails a call whose file is gone", async () => {
    const chain = new TestChain("window/files", DUST, 100).grow(14);
    const engine = new StandInEngine({ profile: p });
    const dir = folder();
    // Files left by an earlier process are removed at the start; other files are left alone.
    writeFileSync(path.join(dir.path, `stale${PAST_FILE_EXTENSION}`), "x");
    writeFileSync(path.join(dir.path, "notes.txt"), "kept");
    // A budget of one block: every state but the newest is read from its file.
    const follower = await startFollower(chain, engine, p, { window: { folder: windowFolder(dir.path), heights: 6, loadedBytes: p.packingBytes } });
    expect(dir.files()).toEqual([]);
    expect(existsSync(path.join(dir.path, "notes.txt"))).toBe(true);
    const references = new Map<number, Map<string, Reference>>([[100, await referenceOf(follower, chain, p)]]);
    const seen = new Set<string>();
    for (let h = 101; h <= chain.height; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
      await follower.settled();
      const report = follower.window();
      expect(report.loadedBytes).toBeLessThanOrEqual(p.packingBytes);
      expect([...engine.past].filter((b) => b.info().loaded).length).toBeLessThanOrEqual(1);
      await expectWindow(follower, references, p, 100);
      for (const f of dir.files()) seen.add(f);
      // Every file is of a replaced block still valid at a height of the window.
      for (const f of dir.files()) expect(Number(/(\d+)-(\d+)\.past$/.exec(f)![2])).toBeGreaterThanOrEqual(follower.oldest);
    }
    expect([...seen].some((f) => !dir.files().includes(f))).toBe(true);
    // A state's file removed, or cut short, under the follower: the call fails as the server's failure, never as
    // another answer and never as a height that left.
    const unloaded = [...engine.past].filter((b) => !b.info().loaded && b.file !== undefined);
    expect(unloaded.length).toBeGreaterThanOrEqual(2);
    for (const [i, block] of unloaded.slice(0, 2).entries()) {
      const file = block.file!;
      if (i === 0) rmSync(file);
      else writeFileSync(file, "cut");
      const [, name, , table, , , to] = /^(.+)\.(\d+)\.(\d+)\.(\d+)\.(\d+)-(\d+)\.past$/.exec(path.basename(file))!;
      const g = Number(to);
      const failure = await follower.answer({ name: name!, table: Number(table), height: g }, requestsFor(p, follower.view(name!).rows)).catch((e: unknown) => e);
      expect(failure).toMatchObject({ kind: "failed" });
      expect(failure).not.toBeInstanceOf(HeightLeft);
    }
    follower.close();
    expect(dir.files()).toEqual([]);
    expect(existsSync(path.join(dir.path, "notes.txt"))).toBe(true);
  }, 120_000);

  it("keeps a state an answer read from its file loaded within the budget: the next calls at its height read no file", async () => {
    const chain = new TestChain("window/reads", DUST, 100).grow(10);
    const engine = new StandInEngine({ profile: p });
    const budget = 6 * p.packingBytes;
    const follower = await startFollower(chain, engine, p, { window: { folder: windowFolder(folder().path), heights: 10, loadedBytes: budget } });
    for (let h = 101; h <= chain.height; h++) await follow(follower, chain, h);
    await follower.settled();
    const unloaded = [...engine.past].find((b) => !b.info().loaded && b.file !== undefined);
    expect(unloaded).toBeDefined();
    const [, name, , table, , , to] = /^(.+)\.(\d+)\.(\d+)\.(\d+)\.(\d+)-(\d+)\.past$/.exec(path.basename(unloaded!.file!))!;
    const at = { name: name!, table: Number(table), height: Number(to) };
    const call = requestsFor(p, follower.view(at.name, at.height).rows);
    const first = await follower.answer(at, call);
    expect(unloaded!.reads).toBe(1);
    expect(unloaded!.info().loaded).toBe(true);
    const reads = engine.pastReads;
    for (let i = 0; i < 3; i++) expect(same(await follower.answer(at, call), first)).toBe(true);
    expect(engine.pastReads).toBe(reads);
    expect(unloaded!.reads).toBe(1);
    // Counted in the budget again: the loaded states stay within it.
    expect(follower.window().loadedBytes).toBeLessThanOrEqual(budget);
    const loaded = [...engine.past].filter((b) => b.info().loaded).reduce((sum, b) => sum + b.info().bytes, 0);
    expect(loaded).toBe(follower.window().loadedBytes);
    follower.close();
  });

  it("keeps loaded only the states the latest heights need; one read for an older height stays until the next publication", async () => {
    const chain = new TestChain("window/latest", DUST, 100).grow(28);
    /** The last height a state's file names. */
    const to = (b: { readonly file: string | undefined }): number => Number(/-(\d+)\.past$/.exec(path.basename(b.file!))![1]);
    for (const loadedHeights of [undefined, 1, 6, DEFAULT_WINDOW_HEIGHTS]) {
      const engine = new StandInEngine({ profile: p });
      const follower = await startFollower(chain, engine, p, { window: { folder: windowFolder(folder().path), ...(loadedHeights === undefined ? {} : { loadedHeights }) } });
      const latest = loadedHeights ?? DEFAULT_LOADED_HEIGHTS;
      expect(follower.window().loadedHeights).toBe(latest);
      let readBack = 0;
      for (let h = 101; h <= chain.height; h++) {
        await follow(follower, chain, h);
        await follower.settled();
        // Loaded: the states a height of the latest ones needs, and no other, whatever was read since the last height.
        for (const b of engine.past) expect(b.info().loaded, `${b.file} at ${h}, ${latest} heights loaded`).toBe(to(b) > h - latest);
        const states = [...engine.past].filter((b) => b.info().loaded);
        expect(follower.window().loadedBytes).toBe(states.reduce((sum, b) => sum + b.info().bytes, 0));
        // A wallet at the oldest height: three calls to each table read each file once.
        const g = follower.oldest;
        const reads = engine.pastReads;
        const before = new Map([...engine.past].map((b) => [b, b.reads]));
        for (let i = 0; i < 3; i++) {
          for (const name of follower.names) await follower.answer({ name, table: 0, height: g }, requestsFor(p, follower.view(name, g).rows));
        }
        for (const [b, n] of before) expect(b.reads - n).toBeLessThanOrEqual(1);
        readBack += engine.pastReads - reads;
      }
      // Each height read files again, as each publication unloaded them; none with every height of the window loaded.
      if (latest === DEFAULT_WINDOW_HEIGHTS) expect(readBack).toBe(0);
      else expect(readBack).toBeGreaterThan(chain.height - 100 - latest);
      follower.close();
      expect(engine.past.size).toBe(0);
    }
  }, 60_000);

  it("answers a dropped name at the heights that published it, then releases it once the last of them leaves", async () => {
    const chain = new TestChain("window/dropped", SHIELDED, 10).grow(8);
    const engine = new StandInEngine({ profile: p });
    const dir = folder();
    const follower = await startFollower(chain, engine, p, { window: { folder: windowFolder(dir.path), heights: 3 } });
    const references = new Map<number, Map<string, Reference>>([[10, await referenceOf(follower, chain, p)]]);
    for (let h = 11; h <= 12; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
    }
    await follower.settled();
    expect(dir.files().some((f) => f.startsWith("nullifiers."))).toBe(true);
    const tables = engine.tableCount();
    // Dropped after 12 was published: 12 is the last height that published it.
    follower.drop("nullifiers");
    follower.drop("nullifiers");
    expect(follower.names).toEqual(["commitments", "paths"]);
    const without = (h: number) => {
      const { nullifiers: _, ...rest } = chain.changesAt(h);
      return rest;
    };
    const rows = follower.view("nullifiers", 12).rows;
    const asked = (g: number) => follower.answer({ name: "nullifiers", table: 0, height: g }, requestsFor(p, rows));
    for (let h = 13; h <= 14; h++) {
      await expect(follower.prepare(h, chain.changesAt(h))).rejects.toThrow(/nullifiers was dropped/);
      follower.publish(await follower.prepare(h, without(h)));
      await follower.settled();
      references.set(h, await referenceOf(follower, chain, p));
      // The heights of the window that published it answer it as they did; a later one is a name with no table.
      for (let g = follower.oldest; g <= 12; g++) expect(same(await asked(g), references.get(g)!.get("nullifiers")!.tables[0]!.answers), `nullifiers at ${g}, seen at ${h}`).toBe(true);
      await expect(asked(h)).rejects.toBeInstanceOf(NoTable);
      await expect(follower.masks({ name: "nullifiers", table: 0, block: 0, height: h })).rejects.toBeInstanceOf(NoTable);
      expect(follower.memory().names.nullifiers!.tables.length).toBeGreaterThan(0);
    }
    expect(follower.oldest).toBe(12);
    // 12 leaves: its tables, its history and its files are released.
    follower.publish(await follower.prepare(15, without(15)));
    await follower.settled();
    references.set(15, await referenceOf(follower, chain, p));
    expect(follower.memory().names.nullifiers).toBeUndefined();
    expect(follower.window().names.nullifiers).toBeUndefined();
    expect(engine.tableCount()).toBeLessThan(tables);
    expect(dir.files().filter((f) => f.startsWith("nullifiers."))).toEqual([]);
    expect([...engine.past].filter((b) => b.file !== undefined && path.basename(b.file).startsWith("nullifiers."))).toEqual([]);
    expect(() => follower.drop("nullifiers")).toThrow(RangeError);
    // The other names go on.
    await expectWindow(follower, new Map([...references].map(([g, r]) => [g, new Map([...r].filter(([n]) => n !== "nullifiers"))])), p, 10);
    follower.close();
  });

  it("refuses to drop a name while a height is prepared, and drops it at the next publication with a window of one height", async () => {
    const chain = new TestChain("window/dropped-one", SHIELDED, 10).grow(3);
    const engine = new StandInEngine({ profile: p });
    const follower = await startFollower(chain, engine, p);
    const prepared = await follower.prepare(11, chain.changesAt(11));
    expect(() => follower.drop("nullifiers")).toThrow(expect.objectContaining({ kind: "pending" }));
    follower.publish(prepared);
    follower.drop("nullifiers");
    expect(follower.memory().names.nullifiers).toBeDefined();
    const { nullifiers: _, ...rest } = chain.changesAt(12);
    follower.publish(await follower.prepare(12, rest));
    expect(follower.memory().names.nullifiers).toBeUndefined();
    expect(follower.names).toEqual(["commitments", "paths"]);
    follower.close();
  });

  it("removes the file of a store that ends after the follower closed: no past file outlives the close", async () => {
    const chain = new TestChain("window/late-store", SHIELDED, 10).grow(4);
    let hold: ReturnType<typeof deferred<void>> | undefined;
    const held: unknown[] = [];
    const engine = new StandInEngine({
      profile: p,
      storeHook: (block) => {
        held.push(block);
        return hold?.promise;
      },
    });
    const dir = folder();
    const follower = await startFollower(chain, engine, p, { window: { folder: windowFolder(dir.path), heights: 4 } });
    await follow(follower, chain, 11);
    await follower.settled();
    expect(dir.files().length).toBeGreaterThan(0);
    hold = deferred();
    const before = held.length;
    await follow(follower, chain, 12);
    expect(held.length).toBeGreaterThan(before);
    // Closed while the stores of 12 wait: the close removes the files written so far.
    follower.close();
    expect(dir.files()).toEqual([]);
    // The stores end and write their files after the close: each is removed.
    hold.resolve();
    await follower.settled();
    expect(dir.files()).toEqual([]);
  });

  it("finishes an answer whose height leaves while it runs, and refuses a call processed after it left", async () => {
    const chain = new TestChain("window/in-flight", SHIELDED, 10).grow(8);
    let hold: ReturnType<typeof deferred<void>> | undefined;
    const engine = new StandInEngine({ profile: p, answerHook: () => hold?.promise });
    const follower = await startFollower(chain, engine, p, { window: { folder: windowFolder(folder().path), heights: 3 } });
    const references = new Map<number, Map<string, Reference>>([[10, await referenceOf(follower, chain, p)]]);
    for (let h = 11; h <= 13; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
    }
    expect(follower.oldest).toBe(11);
    const rows = follower.view("commitments", 11).rows;
    hold = deferred();
    // Called at 11, the oldest; 11 leaves while the answer runs.
    const running = follower.answer({ name: "commitments", table: 0, height: 11 }, requestsFor(p, rows));
    const current = follower.answer({ name: "commitments", table: 0, height: 13 }, requestsFor(p, rows));
    await follow(follower, chain, 14);
    expect(follower.oldest).toBe(12);
    hold.resolve();
    hold = undefined;
    expect(same(await running, references.get(11)!.get("commitments")!.tables[0]!.answers)).toBe(true);
    expect(same(await current, references.get(13)!.get("commitments")!.tables[0]!.answers)).toBe(true);
    // Made now, for 11: gone.
    await expect(follower.answer({ name: "commitments", table: 0, height: 11 }, requestsFor(p, rows))).rejects.toBeInstanceOf(HeightLeft);
    follower.close();
  });

  it("answers calls at heights of the window made beside 30 heights, and refuses exactly those whose height had left", async () => {
    const chain = new TestChain("window/beside", DUST, 40).grow(30);
    const draw = seeded(0x19f0110);
    let compiles = deferred<void>();
    let compiling = deferred<void>();
    const heldAnswers: (() => void)[] = [];
    const engine = new StandInEngine({
      profile: p,
      compileHook: () => {
        compiling.resolve();
        return compiles.promise;
      },
      answerHook: () => (draw.next() < 0.5 ? undefined : new Promise<void>((resolve) => heldAnswers.push(resolve))),
    });
    compiles.resolve();
    const follower = await startFollower(chain, engine, p, { window: { folder: windowFolder(folder().path), heights: 5 } });
    const references = new Map<number, Map<string, Reference>>([[40, await referenceOf(follower, chain, p)]]);
    type Result = { height: number; name: string; answer?: Uint8Array; gone?: boolean; left: boolean };
    const results: Promise<Result>[] = [];
    const later: (() => void)[] = [];
    const answer = (name: string, height: number): Promise<Result> => {
      const left = height < follower.oldest || height > follower.height;
      const rows = references.get(Math.min(Math.max(height, 40), follower.height))!.get(name)!.view.rows;
      return follower.answer({ name, table: 0, height }, requestsFor(p, rows)).then(
        (bytes) => ({ height, name, answer: bytes, left }),
        (error: unknown) => {
          if (!(error instanceof HeightLeft)) throw error;
          return { height, name, gone: true, left };
        },
      );
    };
    const ask = (): void => {
      for (const name of follower.names) {
        for (let n = draw.int(0, 2); n > 0; n--) {
          // A height of the window, or the one just before it.
          const height = draw.int(Math.max(40, follower.oldest - 1), follower.height);
          if (draw.next() < 0.3) results.push(new Promise<Result>((resolve, reject) => later.push(() => void answer(name, height).then(resolve, reject))));
          else results.push(answer(name, height));
        }
      }
    };
    const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    for (let h = 41; h <= chain.height; h++) {
      ask();
      await tick();
      compiles = deferred<void>();
      compiling = deferred<void>();
      const preparing = follower.prepare(h, chain.changesAt(h));
      await compiling.promise;
      ask();
      compiles.resolve();
      follower.publish(await preparing);
      references.set(h, await referenceOf(follower, chain, p));
      for (const made of later.splice(0)) made();
      for (const release of heldAnswers.splice(0)) release();
      ask();
      await tick();
    }
    for (const made of later.splice(0)) made();
    for (let i = 0; i < 10 && heldAnswers.length > 0; i++) {
      for (const release of heldAnswers.splice(0)) release();
      await tick();
    }
    const settled = await Promise.all(results);
    expect(settled.filter((r) => r.answer !== undefined).length).toBeGreaterThan(100);
    expect(settled.filter((r) => r.gone === true).length).toBeGreaterThan(5);
    for (const r of settled) {
      expect(r.gone === true, `${r.name} at ${r.height}`).toBe(r.left);
      if (r.answer !== undefined) expect(same(r.answer, references.get(r.height)!.get(r.name)!.tables[0]!.answers), `${r.name} at ${r.height}`).toBe(true);
    }
    follower.close();
  });

  it("starts again with a window of one height, the earlier heights gone, the files of the earlier process removed", async () => {
    const chain = new TestChain("window/restart", SHIELDED, 10).grow(8);
    const dir = folder();
    const engine = new StandInEngine({ profile: p });
    const first = await startFollower(chain, engine, p, { window: { folder: windowFolder(dir.path) } });
    for (let h = 11; h <= 15; h++) await follow(first, chain, h);
    await first.settled();
    expect(first.oldest).toBe(10);
    expect(dir.files().length).toBeGreaterThan(0);
    // The process dies: nothing is closed. A new follower starts over the same chain and folder.
    const restarted = await startFollower(chain, engine, p, { window: { folder: windowFolder(dir.path) }, at: 15 });
    expect(dir.files()).toEqual([]);
    expect([restarted.oldest, restarted.height]).toEqual([15, 15]);
    const rows = restarted.view("commitments").rows;
    await expect(restarted.answer({ name: "commitments", table: 0, height: 14 }, requestsFor(p, rows))).rejects.toBeInstanceOf(HeightLeft);
    await follow(restarted, chain, 16);
    expect([restarted.oldest, restarted.height]).toEqual([15, 16]);
    first.close();
    restarted.close();
  });

  it("tells a wrong answer from the reference: a changed block packed with its state now, a cell left out of the take-back", async () => {
    const chain = new TestChain("window/negative", DUST, 100).grow(6);
    let spoil: "state" | "cell" | undefined;
    const inner = new StandInEngine({ profile: p });
    // An engine that drops a block's state, or a cell to take back, from what the follower gives it.
    const engine: TableEngine = {
      build: async (input) => {
        const built = await inner.build(input);
        const table = built.table;
        const spoiled: EngineTable = {
          rows: table.rows,
          capacity: table.capacity,
          prepareBlock: (block, edits) => table.prepareBlock(block, edits),
          serve: (prepared) => table.serve(prepared),
          discard: (prepared) => table.discard(prepared),
          answer: (call) => table.answer(call),
          answerPast: (call, past) =>
            table.answerPast(
              call,
              spoil === "state"
                ? { ...past, states: past.states.slice(1) }
                : spoil === "cell"
                  ? { ...past, rows: past.rows.subarray(1), cols: past.cols.subarray(1), before: past.before.subarray(1) }
                  : past,
            ),
          masks: (block) => table.masks(block),
          info: () => table.info(),
          release: () => table.release(),
        };
        return { ...built, table: spoiled };
      },
    };
    const follower = await startFollower(chain, engine, p, { window: { folder: windowFolder(folder().path), heights: 7 } });
    const references = new Map<number, Map<string, Reference>>([[100, await referenceOf(follower, chain, p)]]);
    for (let h = 101; h <= chain.height; h++) {
      await follow(follower, chain, h);
      references.set(h, await referenceOf(follower, chain, p));
    }
    await expectWindow(follower, references, p, 100);
    const ask = (g: number) => follower.answer({ name: "first-coins", table: 0, height: g }, requestsFor(p, follower.view("first-coins", g).rows));
    const g = 100;
    expect(same(await ask(g), references.get(g)!.get("first-coins")!.tables[0]!.answers)).toBe(true);
    spoil = "state";
    await expect(ask(g)).rejects.toMatchObject({ kind: "invalid" });
    spoil = "cell";
    expect(same(await ask(g), references.get(g)!.get("first-coins")!.tables[0]!.answers)).toBe(false);
    follower.close();
  });

  it("refuses a window of no height and a window without its folder", async () => {
    const chain = new TestChain("window/options", SHIELDED, 10);
    const engine = new StandInEngine({ profile: p });
    await expect(startFollower(chain, engine, p, { window: { folder: windowFolder(folder().path), heights: 0 } })).rejects.toThrow(/whole number of 1 or more heights/);
    await expect(startFollower(chain, engine, p, { window: {} as never })).rejects.toThrow(/needs its folder/);
    for (const loadedHeights of [0, 1.5]) {
      await expect(startFollower(chain, engine, p, { window: { folder: windowFolder(folder().path), loadedHeights } })).rejects.toThrow(/heights kept loaded are a whole number of 1 or more/);
    }
    expect(() => windowFolder("")).toThrow(RangeError);
    // A window of one height keeps nothing and writes no file.
    const dir = folder();
    const one = await startFollower(chain.grow(3), engine, p, { window: { folder: windowFolder(dir.path), heights: 1 } });
    for (let h = 11; h <= 13; h++) await follow(one, chain, h);
    expect(engine.past.size).toBe(0);
    expect(dir.files()).toEqual([]);
    expect(one.oldest).toBe(13);
    one.close();
  });
});

describe("the replaced blocks' files", () => {
  /** A folder that writes nothing: the states below are kept in memory. */
  const nowhere: WindowFolder = { path: (name) => name, clear: async () => {}, clearNow: () => {}, remove: async () => {} };

  /** A replaced block of `bytes`, last served at `to`, whose state an answer can read back from its file (`read`). */
  function replaced(block: number, bytes: number, to = 1, stored: Promise<void> = Promise.resolve()): { block: ReplacedBlock; read: () => void } {
    let loaded = true;
    const state: EnginePastBlock = {
      block,
      masks: new Uint8Array(),
      store: () => stored.then(() => ({ bytes })),
      unload: () => {
        const was = loaded;
        loaded = false;
        return was;
      },
      info: () => ({ loaded, stored: true, bytes: loaded ? bytes : 0 }),
      release: () => {},
    };
    const b: ReplacedBlock = { name: "n", layout: 0, table: 0, block, from: to, to, masks: new Uint8Array(), state, fileBytes: 0, counted: false, storing: false, left: false };
    return { block: b, read: () => (loaded = true) };
  }

  const fail = (error: unknown): never => {
    throw error;
  };

  it("keeps loaded what the latest heights need of a block replaced at each of 25 heights, and a file for each of the window's", async () => {
    for (const [loadedHeights, loaded] of [
      [1, 0],
      [3, 2],
      [5, 4],
      // Every height of the window: 19 states, which the budget cuts to 15.
      [20, 15],
      [100, 15],
    ] as const) {
      const files = new PastFiles(nowhere, loadedHeights, 1500, fail);
      const all: ReplacedBlock[] = [];
      for (let height = 1; height <= 25; height++) {
        // As a publication does: the heights that left, the block replaced, then the latest heights.
        for (const b of all) if (b.to < windowOf(0, height, 20).oldest) files.leave(b);
        const made = replaced(0, 100, height - 1).block;
        all.push(made);
        files.keep(made);
        files.published(height);
        await files.settled();
        const now = all.filter((b) => !b.left && b.state.info().loaded).map((b) => b.to);
        expect(now, `${loadedHeights} heights loaded, at ${height}`).toEqual(Array.from({ length: Math.min(height, loaded) }, (_, i) => height - Math.min(height, loaded) + i));
        expect(files.report()).toMatchObject({ loadedBytes: 100 * Math.min(height, loaded), files: Math.min(height, 19) });
      }
    }
  });

  it("unloads a state whose heights passed while it was stored, and never one not stored yet", async () => {
    const files = new PastFiles(nowhere, 2, 1500, fail);
    const slow = deferred<void>();
    const { block } = replaced(0, 100, 1, slow.promise);
    files.keep(block);
    for (const height of [2, 3, 4]) files.published(height);
    expect(block.state.info().loaded).toBe(true);
    slow.resolve();
    await files.settled();
    expect(block.state.info().loaded).toBe(false);
    expect(files.report()).toEqual({ loadedBytes: 0, files: 1, fileBytes: 100 });
  });

  it("unloads at the next publication a state read into memory that no answer counted", async () => {
    const files = new PastFiles(nowhere, 2, 1500, fail);
    const [old, other, latest] = [replaced(0, 100, 1), replaced(1, 100, 1), replaced(2, 100, 4)];
    for (const r of [old, other, latest]) files.keep(r.block);
    await files.settled();
    const loaded = () => [old, other, latest].filter((r) => r.block.state.info().loaded).map((r) => r.block.block);
    files.published(5);
    expect(loaded()).toEqual([2]);
    // A call failed before the read it started ended: nothing loaded when the call is told of, the state loaded after.
    files.used([old.block, other.block]);
    old.read();
    expect(files.report().loadedBytes).toBe(100);
    files.published(5);
    expect(loaded()).toEqual([2]);
    expect(files.report().loadedBytes).toBe(100);
    // A publication between the end of a read and the end of its answer: unloaded, and not counted after.
    other.read();
    files.published(5);
    files.used([other.block]);
    expect(loaded()).toEqual([2]);
    expect(files.report().loadedBytes).toBe(100);
    // Then the counted one goes as any other.
    files.published(6);
    expect(loaded()).toEqual([]);
    expect(files.report().loadedBytes).toBe(0);
  });

  it("unloads the least recently used state past the budget, and counts again a state an answer read from its file", async () => {
    const files = new PastFiles(nowhere, 20, 200, fail);
    const [a, b, c] = [replaced(0, 100), replaced(1, 100), replaced(2, 100)];
    for (const r of [a, b, c]) files.keep(r.block);
    await files.settled();
    const loaded = () => [a, b, c].filter((r) => r.block.state.info().loaded).map((r) => r.block.block);
    expect(loaded()).toEqual([1, 2]);
    // b answered with: c, stored after it, is now the least recently used.
    files.used([b.block]);
    // An answer reads a's file; the engine keeps it loaded, and it is counted again: c is unloaded.
    a.read();
    files.used([a.block]);
    expect(loaded()).toEqual([0, 1]);
    expect(files.report().loadedBytes).toBe(200);
    expect([a, b, c].map((r) => r.block.counted)).toEqual([true, true, false]);
    // A state not read stays unloaded and uncounted.
    files.used([c.block]);
    expect(loaded()).toEqual([0, 1]);
    expect(files.report().loadedBytes).toBe(200);
  });
});
