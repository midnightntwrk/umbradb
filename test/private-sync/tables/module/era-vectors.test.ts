import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";

import { parseManifest } from "../../../../src/private-sync/tables/index.js";
import { follow } from "./harness.js";
import { ALL_DUST_NAMES, DustModel, DustSubmodule, dustFolder, makeDustCore } from "./dust-model.js";
import { TEST_PROFILE } from "./model.js";

/**
 * The vector of `docs/private-sync/dust/era.md`: a test chain whose ledger changes from 8 to 9 at height 10, served by
 * `mod-dust`'s core from its first block, every Dust name given by one test submodule. Per height from 7 to 13,
 * `not-ready` or the manifest's canonical text. `UMBRADB_WRITE_VECTORS=1` writes it again; otherwise the core must give
 * it byte for byte.
 */

const FILE = new URL("../../vectors/dust-generations/era.json", import.meta.url);
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
const STREAM = "dust era vectors";
const FORK = 10;
const FIRST = 7;
const LAST = 13;

interface EraVector {
  readonly about: string;
  readonly stream: string;
  readonly profile: string;
  readonly eraFirstHeight: number;
  /** The time of the era's first block, seconds since 1970: the date map's T0. */
  readonly t0: number;
  readonly heights: readonly ({ readonly height: number; readonly notReady: true } | { readonly height: number; readonly manifest: string })[];
}

const folder = dustFolder();
afterAll(() => folder.done());

async function made(): Promise<EraVector> {
  const model = new DustModel(STREAM, { eras: [FORK] });
  const { core } = makeDustCore({ model, submodules: [new DustSubmodule(model, { id: "all", names: ALL_DUST_NAMES })], folder: folder.path, startWithin: 1000 });
  const heights: EraVector["heights"][number][] = [];
  core.head(LAST);
  await follow(core, 0, LAST, (h) => {
    if (h < FIRST) return;
    const latest = core.published().latest;
    heights.push(latest === undefined ? { height: h, notReady: true } : { height: h, manifest: new TextDecoder().decode(latest.bytes) });
  });
  await core.close();
  return {
    about: `mod-dust's core over a test chain whose ledger changes from 8 to 9 at height ${FORK} (profile small, the stand-in engine, every Dust name from one test submodule, the module following from the first block): per height from ${FIRST} to ${LAST}, not ready or the manifest's canonical text; the era's first height and the date map's T0. Written by test/private-sync/tables/module/era-vectors.test.ts.`,
    stream: STREAM,
    profile: TEST_PROFILE.name,
    eraFirstHeight: FORK,
    t0: (await model.chain().block(FORK, null as never)).time,
    heights,
  };
}

describe("the era vector", () => {
  it("is what the core gives: not ready before the fork, then manifests of the era from its first block", async () => {
    const vector = await made();
    const text = `${JSON.stringify(vector, null, 2)}\n`;
    if (WRITE) {
      mkdirSync(new URL(".", FILE), { recursive: true });
      writeFileSync(FILE, text);
    }
    expect(existsSync(FILE), `${FILE.pathname} is missing; UMBRADB_WRITE_VECTORS=1 writes it`).toBe(true);
    expect(readFileSync(FILE, "utf8")).toBe(text);
    for (const h of vector.heights) {
      if ("notReady" in h) {
        expect(h.height).toBeLessThan(FORK);
        continue;
      }
      const manifest = parseManifest("mod-dust", h.manifest, [TEST_PROFILE]);
      expect([manifest.height, manifest.eraFirstHeight]).toEqual([h.height, FORK]);
    }
    expect(vector.heights.map((h) => ("notReady" in h ? "not-ready" : h.height))).toEqual(["not-ready", "not-ready", "not-ready", 10, 11, 12, 13]);
  });
});
