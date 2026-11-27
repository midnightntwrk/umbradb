import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { StandInEngine } from "./tables/follow/stand-in-engine.js";
import { IPIR_SP_1 } from "../../src/private-sync/tables/index.js";
import { tempFolder } from "./tables/module/harness.js";
import { PROCESS_BACKENDS } from "../runner/process-backends.js";
import { FIRST_CONTACT_PAGE, firstContact, firstContactPage } from "./first-contact.js";
import { type BothModules, startBothModules } from "./first-contact-listener.js";

/**
 * The first contact of `docs/private-sync/reaching-a-server.md`, run against a test listener of both sync modules on
 * the stand-in engine, and against a server when `UMBRADB_PRIVATE_SYNC_SERVER` holds its base URL (skipped otherwise),
 * with Preprod's genesis and Dust era as the page states them. Every status, code and length checked is read from the
 * page. The add-on's run is `first-contact-addon.test.ts`.
 */

/** Preprod, as `reaching-a-server.md` states it. */
const PREPROD = firstContactPage().preprod;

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

  it("negative controls: a page whose numbers differ from the server's answers stops at the step that states them", async () => {
    const page = readFileSync(new URL(`../../${FIRST_CONTACT_PAGE}`, import.meta.url), "utf8");
    const edited = (from: string, to: string): string => {
      expect(page).toContain(from);
      return page.replace(from, to);
    };
    const run = (text: string) => firstContact(both.origin, { genesis: both.genesis }, firstContactPage(text));
    await expect(run(edited("`200`, 14,848 bytes", "`200`, 14,849 bytes"))).rejects.toThrow(/step 6: the masks are 14848 bytes, not the page's 14849/);
    await expect(run(edited("7. The same with another genesis: `410`", "7. The same with another genesis: `409`"))).rejects.toThrow(/step 7: .* answered 410, not 409/);
    await expect(run(edited("9. The masks request of 6 without `genesis`: `400`", "9. The masks request of 6 without `genesis`: `404`"))).rejects.toThrow(/step 9: without genesis: 400, not 404/);
    await expect(run(edited("`410`, `chain-changed`; the", "`410`, `height-gone`; the"))).rejects.toThrow(/step 8: the code is chain-changed, not height-gone/);
    // The era is stated twice, and the two must agree.
    expect(() => firstContactPage(edited("**3,348,434**", "**3,348,435**"))).toThrow(/gives Preprod's Dust era as 3,348,435 and, at step 2, 3,348,434/);
  });
});

const server = process.env.UMBRADB_PRIVATE_SYNC_SERVER;

describe.skipIf(server === undefined)(`first contact with ${server ?? "a server (UMBRADB_PRIVATE_SYNC_SERVER not set)"}`, () => {
  it("every request of the page's sequence gets the answer the page states, on Preprod", async () => {
    const steps = await firstContact(server!, PREPROD);
    expect(steps.length).toBe(15);
  }, 120_000);
});
