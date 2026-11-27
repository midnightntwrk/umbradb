import { afterEach, describe, expect, it } from "vitest";

import { type RouteRefusal, spendChunks } from "../../../../src/private-sync/tables/index.js";
import { fileRoute, nameOfFile, SECOND_FILES, secondFilesOf } from "../../../../src/private-sync/tables/module/index.js";
import { bytesOf, follow } from "./harness.js";
import { DustModel, DustSubmodule, dustFolder, makeDustCore } from "./dust-model.js";

/**
 * A file served beside a name's own, with no manifest entry: `spends-chunks`, the Dust spend file's index, given by the
 * submodule of `spends` from the same start, served while `spends` is present, its snapshot taken at the same
 * publication as the spend file's.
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

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const toError = (r: RouteRefusal): Error => Object.assign(new Error(r.code), { refusal: r });

describe("a file that comes with a name", () => {
  it("is listed for spends alone, and names its name", () => {
    expect(SECOND_FILES["mod-dust"]).toEqual({ "spends-chunks": "spends" });
    expect(SECOND_FILES["mod-shielded"]).toEqual({});
    expect(secondFilesOf("mod-dust", "spends")).toEqual(["spends-chunks"]);
    expect(secondFilesOf("mod-dust", "first-coins")).toEqual([]);
    expect([nameOfFile("mod-dust", "spends-chunks"), nameOfFile("mod-dust", "paths")]).toEqual(["spends", "paths"]);
  });

  it("serves spends-chunks with spends from one publication; it grows by 8 bytes at the height that opens a chunk", async () => {
    const big = 15;
    const model = new DustModel("index", { spendsAt: new Map([[big, 4100]]) });
    const sub = new DustSubmodule(model, { id: "spends", names: { spends: ["file"] } });
    const { core } = makeDustCore({ model, submodules: [sub], folder: folder(), startWithin: 0 });
    const route = fileRoute(core, toError);
    const check = async (h: number): Promise<void> => {
      const state = core.published();
      const index = await bytesOf(state.file("spends-chunks"));
      expect(hex(index), `the index at ${h}`).toBe(hex(model.spendIndex(0, h)));
      expect(hex(await bytesOf(state.file("spends"))), `the spend file at ${h}`).toBe(hex(model.spendFile(0, h)));
      // A wallet checks the index's length against the manifest's entries.
      expect(index.byteLength).toBe(spendChunks(state.latest!.manifest).indexBytes);
      expect(state.latest!.manifest.names["spends-chunks"]).toBeUndefined();
      const served = await route.handle({ name: "spends-chunks" });
      expect(hex(await served.read(0, served.size))).toBe(hex(index));
    };
    core.head(5);
    await follow(core, 5, big - 1, check);
    const before = core.published();
    const beforeIndex = await bytesOf(before.file("spends-chunks"));
    await follow(core, big, big, check);
    // The state taken before the height still reads its own index and spend file, whole.
    expect(hex(await bytesOf(before.file("spends-chunks")))).toBe(hex(beforeIndex));
    expect(hex(await bytesOf(before.file("spends")))).toBe(hex(model.spendFile(0, big - 1)));
    expect((await bytesOf(core.published().file("spends-chunks"))).byteLength).toBe(beforeIndex.byteLength + 8);
    await follow(core, big + 1, big + 3, check);
    await core.close();
  });

  it("leaves out a submodule whose start gives no index, and serves no index while spends is absent", async () => {
    const model = new DustModel("no index");
    const sub = new DustSubmodule(model, { id: "spends", names: { spends: ["file"] }, noIndex: true });
    const { core, logs } = makeDustCore({ model, submodules: [sub], folder: folder(), startWithin: 0 });
    core.head(6);
    await follow(core, 6, 7);
    expect(core.report().submodules.spends).toEqual({ running: false, reason: "its start gave no file of spends-chunks" });
    expect(logs.some((line) => line.includes("spends is absent: its start gave no file of spends-chunks"))).toBe(true);
    expect(core.published().latest!.manifest.names.spends).toBeUndefined();
    const refused = await fileRoute(core, toError)
      .handle({ name: "spends-chunks" })
      .then(
        () => undefined,
        (error: { refusal?: RouteRefusal }) => error.refusal,
      );
    expect(refused).toMatchObject({ status: 404, code: "not-found" });
    await core.close();
  });

  it("is refused from a submodule that does not give its name's file", async () => {
    const model = new DustModel("not its file");
    const sub = new DustSubmodule(model, { id: "paths", names: { paths: ["file", "table"] } });
    // A start that gives the index of a name the submodule did not register.
    const start = sub.start.bind(sub);
    sub.start = async (s) => {
      const started = await start(s);
      return { ...started, files: { ...started.files, "spends-chunks": started.files.paths! } };
    };
    const { core } = makeDustCore({ model, submodules: [sub], folder: folder(), startWithin: 0 });
    core.head(4);
    await follow(core, 4, 4);
    expect(core.report().submodules.paths).toEqual({ running: false, reason: "its start gave the file of spends-chunks, which it did not register" });
    await core.close();
  });
});
