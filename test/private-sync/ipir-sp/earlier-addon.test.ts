import { createHash, getRandomValues } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { ADDON_FILE, addonOrSkip, tableCells } from "./helpers.js";

/**
 * Behind a switch: `UMBRADB_IPIR_SP_EARLIER_ADDON=<file>` names an earlier add-on of this scheme, built from upstream's
 * crates with no patch, whose `buildTableFromCells` builds a table on upstream's own setup, `NativePublicSetup::new`
 * with a seed and a snapshot. This add-on builds the same table on the same setup through its
 * entry for comparisons, and both answer one call of 32 requests: the masks and the answers must be byte-equal.
 * (Tables of this design use the setup without the column count, so their bytes differ from that add-on's by
 * construction; the Rust tests compare them with upstream's server on their own setup.)
 */

const EARLIER = process.env.UMBRADB_IPIR_SP_EARLIER_ADDON;
const { addon, skip } = addonOrSkip();
const REASON = EARLIER === undefined ? " (skipped: UMBRADB_IPIR_SP_EARLIER_ADDON names no earlier add-on)" : skip;

interface EarlierAddon {
  buildTableFromCells(
    cells: Uint16Array,
    rows: number,
    cols: number,
    seed: Uint8Array,
    snapshot: Uint8Array,
    options?: { checkRows?: number },
  ): Promise<{ handle: number; masks: Uint8Array }>;
  respond(handle: number, requests: Uint8Array, count: number): Promise<Uint8Array>;
  tableInfo(handle: number): { setupId: Uint8Array } | null;
  release(handle: number): boolean;
}

interface ThisAddon {
  buildOnUpstreamSetup(
    rows: number,
    cols: number,
    cells: Uint16Array,
    seed: Uint8Array,
    snapshot: Uint8Array,
  ): Promise<{ handle: number }>;
  publishedMasks(handle: number): { bytes: Uint8Array };
  respond(handle: number, call: Uint8Array): Promise<{ answers: Uint8Array }>;
  info(handle: number): { setupId: Uint8Array } | null;
  release(handle: number): boolean;
}

const digest = (text: string): Uint8Array => new Uint8Array(createHash("sha256").update(text).digest());

describe.skipIf(addon === undefined || EARLIER === undefined)(`this add-on and an earlier one, on one setup${REASON}`, () => {
  it("give the same masks and the same answers to a call of 32", async () => {
    const require = createRequire(import.meta.url);
    const earlier = require(EARLIER!) as EarlierAddon;
    const ours = require(ADDON_FILE) as ThisAddon;
    const [rows, cols] = [2048, 4096];
    const cells = tableCells(rows, cols, 13);
    const [seed, snapshot] = [digest("ipir-sp comparison seed"), digest("ipir-sp comparison snapshot")];
    const theirs = await earlier.buildTableFromCells(cells, rows, cols, seed, snapshot, { checkRows: 1 });
    const mine = await ours.buildOnUpstreamSetup(rows, cols, cells, seed, snapshot);
    const id = ours.info(mine.handle)!.setupId;
    expect(Buffer.from(earlier.tableInfo(theirs.handle)!.setupId).equals(Buffer.from(id))).toBe(true);
    expect(Buffer.compare(Buffer.from(ours.publishedMasks(mine.handle).bytes), Buffer.from(theirs.masks))).toBe(0);
    // 32 requests of the profile's magic and this setup, with random key and query words: every payload of these
    // lengths is canonical, so both servers answer them.
    const each = 36 + 27_648 + (49 * rows) / 8;
    const call = new Uint8Array(32 * each);
    for (let i = 0; i < 32; i++) {
      call.set(new TextEncoder().encode("RNQ3"), i * each);
      call.set(id, i * each + 4);
      for (let at = i * each + 36; at < (i + 1) * each; at += 65_536) {
        getRandomValues(call.subarray(at, Math.min(at + 65_536, (i + 1) * each)));
      }
    }
    const [theirAnswers, myAnswers] = await Promise.all([
      earlier.respond(theirs.handle, call, 32),
      ours.respond(mine.handle, call),
    ]);
    expect(myAnswers.answers.length).toBe(32 * (68 + (22 * cols) / 8));
    expect(Buffer.compare(Buffer.from(myAnswers.answers), Buffer.from(theirAnswers))).toBe(0);
    earlier.release(theirs.handle);
    ours.release(mine.handle);
  });
});
