import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";

import { parseManifest } from "../../../../src/private-sync/tables/index.js";
import { GENERATIONS_MESSAGE, lastHeights } from "../../../../src/private-sync/tables/module/index.js";
import { follow, makeCore, tempFolder } from "./harness.js";
import { ChainModel, ModelSubmodule, TEST_PROFILE } from "./model.js";

/**
 * The vectors of `docs/private-sync/common/generations.md` and `generations-topic.md`: a start and 30 heights of a
 * test chain, with the names each height publishes and its manifest's canonical text, and each generation's message.
 * `UMBRADB_WRITE_VECTORS=1` writes them again; otherwise the module must give them byte for byte.
 */

const DIR = new URL("../../vectors/generations/", import.meta.url);
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
const STREAM = "generations vectors";
const START = 10;
const LAST = 40;
const DROP_AT = 31;

interface Timeline {
  readonly about: string;
  readonly stream: string;
  readonly profile: string;
  readonly start: number;
  readonly heights: readonly { readonly height: number; readonly names: readonly string[]; readonly manifest: string }[];
}

interface Messages {
  readonly about: string;
  readonly stream: string;
  readonly messages: readonly unknown[];
}

const folder = tempFolder();
afterAll(() => folder.done());

/** The timeline and the messages the module gives over the test chain. */
async function made(): Promise<{ timeline: Timeline; messages: Messages }> {
  const model = new ChainModel(STREAM);
  const outputs = new ModelSubmodule(model, { id: "outputs", names: { commitments: ["file", "table"], paths: ["file", "table"] } });
  const nullifiers = new ModelSubmodule(model, { id: "nullifiers", names: { nullifiers: ["file", "table"] }, failAt: DROP_AT });
  const { core } = makeCore({ model, submodules: [outputs, nullifiers], folder: folder.path, window: lastHeights(20) });
  const heights: Timeline["heights"][number][] = [];
  const record = (): void => {
    const latest = core.published().latest!;
    heights.push({ height: latest.manifest.height, names: Object.keys(latest.manifest.names), manifest: new TextDecoder().decode(latest.bytes) });
  };
  core.head(LAST, START);
  await core.idle();
  record();
  await follow(core, START + 1, LAST, record);
  const messages = core.takeMessages();
  await core.close();
  return {
    timeline: {
      about: `A sync module's generations over a test chain (profile small, the stand-in engine, a window of 20 heights): a start at ${START}, then every height to ${LAST}; the nullifier submodule fails at ${DROP_AT} and its names leave the manifest. Per height, the names published and the manifest's canonical text. Written by test/private-sync/tables/module/vectors.test.ts.`,
      stream: STREAM,
      profile: TEST_PROFILE.name,
      start: START,
      heights,
    },
    messages: {
      about: "The generations topic's message of each height published after the start, as a module emits it, in order. Written by test/private-sync/tables/module/vectors.test.ts.",
      stream: STREAM,
      messages,
    },
  };
}

describe("the generations vectors", () => {
  it("are what the module gives, byte for byte", async () => {
    const { timeline, messages } = await made();
    const files = { "timeline.json": timeline, "messages.json": messages };
    if (WRITE) {
      mkdirSync(DIR, { recursive: true });
      for (const [name, value] of Object.entries(files)) writeFileSync(new URL(name, DIR), `${JSON.stringify(value, null, 2)}\n`);
    }
    for (const [name, value] of Object.entries(files)) {
      expect(existsSync(new URL(name, DIR)), name).toBe(true);
      expect(readFileSync(new URL(name, DIR), "utf8"), name).toBe(`${JSON.stringify(value, null, 2)}\n`);
    }
  });

  it("hold manifests a wallet accepts, one a height, and messages of the topic's schema", () => {
    const timeline = JSON.parse(readFileSync(new URL("timeline.json", DIR), "utf8")) as Timeline;
    expect(timeline.heights.map((h) => h.height)).toEqual(Array.from({ length: LAST - START + 1 }, (_, i) => START + i));
    for (const h of timeline.heights) {
      const m = parseManifest("mod-shielded", h.manifest, [TEST_PROFILE]);
      expect(Object.keys(m.names)).toEqual(h.names);
      expect(m.oldestHeight).toBe(Math.max(START, h.height - 19));
    }
    expect(timeline.heights.find((h) => h.height === DROP_AT)!.names).toEqual(["commitments", "paths"]);
    const messages = JSON.parse(readFileSync(new URL("messages.json", DIR), "utf8")) as Messages;
    expect(messages.messages).toHaveLength(LAST - START);
    for (const m of messages.messages) GENERATIONS_MESSAGE.parse(m);
  });
});
