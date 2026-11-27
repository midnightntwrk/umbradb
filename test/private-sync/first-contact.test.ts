import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { StandInEngine } from "./tables/follow/stand-in-engine.js";
import { IPIR_SP_1 } from "../../src/private-sync/tables/index.js";
import { tempFolder } from "./tables/module/harness.js";
import { PROCESS_BACKENDS } from "../runner/process-backends.js";
import { firstContact } from "./first-contact.js";
import { type BothModules, startBothModules } from "./first-contact-listener.js";

/**
 * The first contact of `docs/private-sync/reaching-a-server.md`, run against a test listener of both sync modules on
 * the stand-in engine, and against a server when `UMBRADB_PRIVATE_SYNC_SERVER` holds its base URL (skipped otherwise),
 * with Preprod's genesis and Dust era as the page states them. The add-on's run is `first-contact-addon.test.ts`.
 */

/** Preprod, as `reaching-a-server.md` states it. */
const PREPROD = Object.freeze({ genesis: "df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b", eraFirstHeight: 3_348_434 });

const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") ?? PROCESS_BACKENDS[0]!;

describe("first contact with a test listener of both sync modules", () => {
  const folder = tempFolder();
  let both: BothModules;
  beforeAll(async () => {
    await backend.start();
    const engine = new StandInEngine({ profile: IPIR_SP_1 });
    both = await startBothModules(await backend.database(), () => engine, folder.path);
  }, 240_000);
  afterAll(async () => {
    await both?.close();
    await backend.stop();
    folder.done();
  });

  it("every request of the page's sequence gets the answer the page states", async () => {
    const steps = await firstContact(both.origin, { genesis: both.genesis });
    expect(steps.map((s) => s.step)).toEqual(["1", "2", "3", ...["4", "5", "6", "7", "8", "9"], ...["4", "5", "6", "7", "8", "9"].map((n) => `10 (${n})`)]);
  });

  it("negative control: a client expecting another chain stops at the first step", async () => {
    const other = `${both.genesis.slice(0, 63)}${both.genesis[63] === "0" ? "1" : "0"}`;
    await expect(firstContact(both.origin, { genesis: other })).rejects.toThrow(/first contact, step 1: genesis/);
  });
});

const server = process.env.UMBRADB_PRIVATE_SYNC_SERVER;

describe.skipIf(server === undefined)(`first contact with ${server ?? "a server (UMBRADB_PRIVATE_SYNC_SERVER not set)"}`, () => {
  it("every request of the page's sequence gets the answer the page states, on Preprod", async () => {
    const steps = await firstContact(server!, PREPROD);
    expect(steps.length).toBe(15);
  }, 120_000);
});
