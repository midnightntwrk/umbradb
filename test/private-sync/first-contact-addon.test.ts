import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { addonOrSkip } from "./ipir-sp/helpers.js";
import { tempFolder } from "./tables/module/harness.js";
import { PROCESS_BACKENDS } from "../runner/process-backends.js";
import { firstContact } from "./first-contact.js";
import { type BothModules, startBothModules } from "./first-contact-listener.js";

/**
 * The first contact of `docs/private-sync/reaching-a-server.md` against a test listener of both sync modules over the
 * server's IPIR+SP add-on: the masks it publishes, and its tables' refusals. Skipped without the add-on unless
 * `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") ?? PROCESS_BACKENDS[0]!;

describe.skipIf(addon === undefined)(`first contact with both sync modules over the add-on${skip}`, () => {
  const folder = tempFolder();
  let both: BothModules;
  beforeAll(async () => {
    await backend.start();
    both = await startBothModules(await backend.database(), () => addon!, folder.path);
  }, 240_000);
  afterAll(async () => {
    await both?.close();
    await backend.stop();
    folder.done();
  });

  it("every request of the page's sequence gets the answer the page states", async () => {
    const steps = await firstContact(both.origin, { genesis: both.genesis });
    expect(steps.length).toBe(15);
  });
});
