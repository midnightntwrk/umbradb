import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DateMapWriter, decodeDateMap, fileEtag } from "../../../../src/private-sync/tables/files/index.js";
import { parseManifest, resolveHeight, RouteRefused } from "../../../../src/private-sync/tables/index.js";
import { readModuleRecord, type SyncModuleCore } from "../../../../src/private-sync/tables/module/index.js";
import { bytesOf, follow, sha256 } from "./harness.js";
import { ALL_DUST_NAMES, type DustName, DustModel, DustSubmodule, dustFolder, makeDustCore, TEST_DUST_PARAMETERS } from "./dust-model.js";
import { TEST_PROFILE } from "./model.js";

/**
 * A sync module's files begin at a first block the chain's facts give (`filesFrom`), for `mod-dust` the first block of
 * the ledger era: nothing is served at a height where none is, the builders and the date map begin at the era's first
 * block, the manifest names it, a height below it is `era-changed`, and a new era starts the module again in a folder
 * of its own.
 */

const folders: { done(): void }[] = [];
const folder = (): string => {
  const f = dustFolder();
  folders.push(f);
  return f.path;
};
afterEach(() => {
  for (const f of folders.splice(0)) f.done();
});

const FILES: readonly DustName[] = ["spends", "paths", "first-coins", "first-coins-changes", "generation-paths"];

/** The date map a writer gives fed the era's blocks from `era` to `height`: the model's times and counts. */
async function expectedDustDateMap(model: DustModel, era: number, height: number): Promise<Uint8Array> {
  const writer = new DateMapWriter();
  const chain = model.chain();
  const parts: Uint8Array[] = [];
  for (let h = era; h <= height; h++) {
    const before = model.state(era, h - 1);
    const step = writer.block((await chain.block(h, null as never)).time, [before.spends.length, before.coins.length]);
    parts.push(step.bytes);
    step.commit();
  }
  return Buffer.concat(parts);
}

/** Checks the files and the manifest the core serves at `height`, of the era beginning at `era`. */
async function expectEra(core: SyncModuleCore, model: DustModel, era: number, height: number): Promise<void> {
  const state = core.published();
  const m = state.latest!.manifest;
  expect([m.height, m.eraFirstHeight]).toEqual([height, era]);
  expect(m.parameters).toEqual(TEST_DUST_PARAMETERS);
  expect(parseManifest("mod-dust", new TextDecoder().decode(state.latest!.bytes), [TEST_PROFILE])).toEqual(m);
  for (const name of FILES) {
    const bytes = await bytesOf(state.file(name));
    expect(Buffer.from(bytes).toString("hex"), `${name} at ${height}`).toBe(Buffer.from(model.fileBytes(name, era, height)).toString("hex"));
    // Of the era: the manifest's eraFirstHeight is in the etag, so a file of another era never has the same.
    const etag = fileEtag({ genesis: m.genesis, era, module: "mod-dust", name }, sha256(bytes));
    expect([m.names[name]!.etag, state.file(name)!.etag]).toEqual([etag, etag]);
  }
  const after = model.state(era, height);
  expect(m.names.spends!.entries).toBe(after.spends.length);
  expect(m.names["first-coins"]!.entries).toBe(after.coins.length);
  expect(m.names.paths!.leaves).toBe(after.commitments.length);
  expect(Buffer.from(await bytesOf(state.file("date-map"))).toString("hex")).toBe(Buffer.from(await expectedDustDateMap(model, era, height)).toString("hex"));
}

/** The refusal `resolveHeight` gives at `height` in the state served now, or "served". */
function refusalAt(core: SyncModuleCore, height: number): string {
  try {
    resolveHeight(core.published().served, { height });
    return "served";
  } catch (error) {
    if (error instanceof RouteRefused) return error.refusal.code;
    throw error;
  }
}

describe("a sync module's files from a first block", () => {
  it("serves nothing before the era, then begins every file, the date map and the manifest at the era's first block", async () => {
    const model = new DustModel("era", { eras: [10] });
    const sub = new DustSubmodule(model, { id: "all", names: ALL_DUST_NAMES });
    const path = folder();
    const { core, logs } = makeDustCore({ model, submodules: [sub], folder: path, startWithin: 1000, windowHeights: 4 });
    core.head(30);
    await follow(core, 0, 9, (h) => {
      // Before ledger 9: not ready, no builder called, nothing written.
      expect(core.published().latest, `height ${h}`).toBeUndefined();
      expect(refusalAt(core, h)).toBe("not-ready");
      expect(core.report()).toMatchObject({ state: "waiting", waiting: "the chain is in ledger 8, before the Dust it serves" });
    });
    expect(sub.starts).toEqual([]);
    expect(existsSync(path) ? readdirSync(path) : []).toEqual([]);
    // Logged once, though every height was tried.
    expect(logs.filter((line) => line.includes("ledger 8"))).toHaveLength(1);

    await follow(core, 10, 10);
    expect(sub.starts).toEqual([{ height: 10, first: 10, folder: join(path, "all") }]);
    await expectEra(core, model, 10, 10);
    const map = decodeDateMap(await bytesOf(core.published().file("date-map")));
    expect([map.t0, map.pointers[0]]).toEqual([(await model.chain().block(10, null as never)).time, [0, 0]]);
    expect(core.report()).toMatchObject({ state: "serving", from: 10 });

    await follow(core, 11, 30);
    await expectEra(core, model, 10, 30);
    expect(core.published().latest!.manifest.oldestHeight).toBe(27);
    expect(await readModuleRecord(path)).toMatchObject({ module: "mod-dust", first: 10, height: 30 });
    // Below the era: era-changed, before height-gone; left the window: height-gone.
    expect([refusalAt(core, 9), refusalAt(core, 0), refusalAt(core, 26), refusalAt(core, 27)]).toEqual(["era-changed", "era-changed", "height-gone", "served"]);
    await core.close();
  });

  it("waits with the reason the chain's facts give, logged once, and tries again at a later height only", async () => {
    const model = new DustModel("refused", { eras: [3] });
    const sub = new DustSubmodule(model, { id: "all", names: ALL_DUST_NAMES });
    const why = "the stored blocks begin at 5, above the ledger era's first block, 3";
    let asked = 0;
    const chain = { ...model.chain(), filesFrom: async () => (asked++, { none: why }) };
    const { core, logs } = makeDustCore({ model, submodules: [sub], folder: folder(), startWithin: 0, chain });
    core.head(8);
    core.tell(8);
    await core.idle();
    core.tell(8);
    await core.idle();
    expect(asked).toBe(1);
    expect(core.report()).toMatchObject({ state: "waiting", waiting: why });
    expect(refusalAt(core, 8)).toBe("not-ready");
    core.head(9, 9);
    await core.idle();
    expect(asked).toBe(2);
    expect(sub.starts).toEqual([]);
    expect(logs.filter((line) => line.includes(why))).toHaveLength(1);
    await core.close();
  });

  it("starts again at a new era, in a folder of its own, with a window of one height; a restart continues it", async () => {
    const model = new DustModel("two eras", { eras: [10, 25] });
    const sub = new DustSubmodule(model, { id: "all", names: ALL_DUST_NAMES });
    const path = folder();
    const { core, logs } = makeDustCore({ model, submodules: [sub], folder: path, eraFolders: true, startWithin: 1000 });
    core.head(30);
    await follow(core, 0, 24);
    await expectEra(core, model, 10, 24);
    expect(core.filesFolder).toBe(join(path, "era-10"));

    await follow(core, 25, 25);
    await expectEra(core, model, 25, 25);
    expect(core.published().latest!.manifest.oldestHeight).toBe(25);
    expect(core.filesFolder).toBe(join(path, "era-25"));
    expect(sub.starts.map(({ height, first }) => [height, first])).toEqual([
      [10, 10],
      [25, 25],
    ]);
    expect(sub.closed).toBe(1);
    expect(logs.some((line) => line.includes("starts again: the files of height 25 begin at block 25, not 10"))).toBe(true);
    expect([refusalAt(core, 24), refusalAt(core, 10), refusalAt(core, 25)]).toEqual(["era-changed", "era-changed", "served"]);
    expect(readdirSync(path).sort()).toEqual(["era-10", "era-25"]);

    await follow(core, 26, 30);
    await expectEra(core, model, 25, 30);
    await core.close();

    // A restart in the era continues its folder: the files at their record's height, nothing emptied.
    const again = new DustSubmodule(model, { id: "all", names: ALL_DUST_NAMES });
    const restarted = makeDustCore({ model, submodules: [again], folder: path, eraFolders: true, startWithin: 0 });
    restarted.core.head(31);
    await follow(restarted.core, 31, 31);
    await expectEra(restarted.core, model, 25, 31);
    expect(again.starts).toEqual([{ height: 31, first: 25, folder: join(path, "era-25", "all") }]);
    expect(restarted.logs.some((line) => line.includes("emptied"))).toBe(false);
    await restarted.core.close();
  });

  it("a new era starts again a submodule dropped in the earlier one, as a restart would", async () => {
    const model = new DustModel("dropped in an era", { eras: [10, 25] });
    const trees = new DustSubmodule(model, { id: "trees", names: { spends: ["file"], paths: ["file", "table"], "generation-paths": ["file", "table"] } });
    const coins = new DustSubmodule(model, { id: "coins", names: { "first-coins": ["file", "table"], "first-coins-changes": ["file"] }, failAt: 15 });
    const { core } = makeDustCore({ model, submodules: [trees, coins], folder: folder(), eraFolders: true, startWithin: 1000 });
    core.head(30);
    await follow(core, 0, 24);
    expect(Object.keys(core.published().latest!.manifest.names).sort()).toEqual(["paths", "spends"]);
    expect(core.report().submodules.coins).toEqual({ running: false, reason: expect.stringContaining("dropped at block 15") });

    await follow(core, 25, 28);
    expect(coins.starts.map(({ height, first }) => [height, first])).toEqual([
      [10, 10],
      [25, 25],
    ]);
    expect(core.report().submodules.coins).toEqual({ running: true });
    await expectEra(core, model, 25, 28);
    await core.close();
  });

  it("a new era drops the earlier era's messages not yet emitted", async () => {
    const model = new DustModel("messages at an era", { eras: [10, 25] });
    const sub = new DustSubmodule(model, { id: "all", names: ALL_DUST_NAMES });
    const { core } = makeDustCore({ model, submodules: [sub], folder: folder(), eraFolders: true, startWithin: 1000 });
    core.head(30);
    await follow(core, 0, 20);
    // Emitted with block 21's frame, which commits at the next height told.
    expect(core.messagesFor(21).map((m) => m.height)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    // Heights 21 to 24 are published and their messages wait for the next emission; the era changes at 25 first.
    await follow(core, 21, 27);
    expect(core.published().latest!.manifest.eraFirstHeight).toBe(25);
    expect(core.messagesFor(28).map((m) => m.height)).toEqual([26, 27]);
    await core.close();
  });

  it("checks an era's folder as a module's folder: a start on one that holds what it does not own is refused", async () => {
    const model = new DustModel("era folder", { eras: [10] });
    const sub = new DustSubmodule(model, { id: "all", names: ALL_DUST_NAMES });
    const path = folder();
    const era = join(path, "era-10");
    mkdirSync(era, { recursive: true });
    writeFileSync(join(era, "notes.txt"), "the operator's");
    const { core } = makeDustCore({ model, submodules: [sub], folder: path, eraFolders: true, startWithin: 1000 });
    core.head(12);
    await follow(core, 0, 10);
    expect(core.report()).toMatchObject({
      state: "waiting",
      lastFailure: { height: 10, message: expect.stringContaining(`mod-dust does not start on the folder ${era}, which is not its own`) },
    });
    expect(core.report().lastFailure!.message).toContain("holds what mod-dust does not own: notes.txt");
    expect(sub.starts).toEqual([]);
    expect(readdirSync(era)).toEqual(["notes.txt"]);
    // Moved away: the next height starts it in the era's folder.
    rmSync(join(era, "notes.txt"));
    await follow(core, 11, 11);
    expect(core.report()).toMatchObject({ state: "serving", from: 10 });
    expect(sub.starts.map(({ height, first }) => [height, first])).toEqual([[11, 10]]);
    await expectEra(core, model, 10, 11);
    await core.close();
  });

  it("a start in the middle of an era serves the files of one that followed from the era's first block", async () => {
    const model = new DustModel("middle", { eras: [4] });
    const a = new DustSubmodule(model, { id: "all", names: ALL_DUST_NAMES });
    const first = makeDustCore({ model, submodules: [a], folder: folder(), startWithin: 1000 });
    first.core.head(40);
    await follow(first.core, 0, 40);
    const b = new DustSubmodule(model, { id: "all", names: ALL_DUST_NAMES });
    const second = makeDustCore({ model, submodules: [b], folder: folder(), startWithin: 0 });
    second.core.head(40);
    await follow(second.core, 40, 40);
    expect(b.starts.map(({ height, first: f }) => [height, f])).toEqual([[40, 4]]);
    for (const name of [...FILES, "date-map"]) {
      const one = await bytesOf(first.core.published().file(name));
      const two = await bytesOf(second.core.published().file(name));
      expect(sha256(two), name).toBe(sha256(one));
    }
    await expectEra(second.core, model, 4, 40);
    await first.core.close();
    await second.core.close();
  });
});
