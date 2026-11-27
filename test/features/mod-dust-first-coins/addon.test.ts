import { describe, expect, it } from "vitest";

import { instantiateIpirClient, type IpirRequest } from "../../../src/private-sync/ipir-sp/client/index.js";
import { IPIR_SP_1 } from "../../../src/private-sync/tables/index.js";
import { addonOrSkip } from "../../private-sync/ipir-sp/helpers.js";
import { scriptedRandom, wasmBytes } from "../../private-sync/ipir-sp/client/vectors.js";
import { follow, tempFolder } from "../../private-sync/tables/module/harness.js";
import { firstCoinsCore } from "./core.js";
import { FirstCoinWorld } from "./fixture-world.js";
import { FirstCoinWallet, serve } from "./wallet.js";

/**
 * The first-coins submodule over the server's IPIR+SP add-on (`ipir-sp-1`, 2,048 rows), in `mod-dust`'s core, served
 * through UmbraDB's module API listener: the fixture world with 140,000 coins of other owners in its first block, so
 * the table is two column blocks wide (131,072 records a block) and the wallet's later first coins lie in the second.
 * At every height of the window, a wallet built with the client's WebAssembly reads that height's manifest, the map,
 * the masks of both blocks (the client's masks file: the header, every block's first mask, then every block's second
 * mask), and its candidates' records in a full call and in a short call; each decoded record is the chain's at that
 * height (a Night's spent time before and after its record was rewritten, in either block), its own settle and the
 * false match does not. Skipped without the add-on unless `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const FILLER = 140_000;

describe.skipIf(addon === undefined)(`the first-coins submodule over the add-on${skip}`, () => {
  it("answers a wallet's full and short calls for its first coins at every height of the window, across rewrites in both column blocks", async () => {
    const world = new FirstCoinWorld({ filler: FILLER });
    const { chain } = world;
    const folder = tempFolder();
    const { core } = firstCoinsCore({ chain, folder: folder.path, engine: addon!, profile: IPIR_SP_1, chunk: 2000 });
    const http = await serve(core, IPIR_SP_1);
    try {
      core.head(chain.head);
      await follow(core, 0, chain.head);
      const latest = core.published().latest!.manifest;
      expect(latest.oldestHeight).toBe(chain.era);
      expect(latest.names["first-coins"]!.cols).toBe(2 * IPIR_SP_1.ring);
      // A's first coin lies in block 0, its third (spent at 14) in block 1; both rewritten within the window.
      expect(world.indexes.a[0]!).toBeLessThan(131_072);
      expect(world.indexes.a[2]!).toBeGreaterThanOrEqual(131_072);
      const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom("first coins over the add-on").source });
      const wallet = new FirstCoinWallet(http.base, IPIR_SP_1, [world.a.key]);
      const spent: Record<number, number[]> = { [world.indexes.a[0]!]: [], [world.indexes.a[2]!]: [] };
      let decoded = 0;
      // The map is read with the latest manifest (its etag is the file's now; an earlier one is refused 412, and an
      // earlier state is a prefix of this one); the records at each height of the window.
      await wallet.refreshMap(await wallet.manifest(latest.height));
      for (let h = latest.oldestHeight; h <= latest.height; h++) {
        const manifest = await wallet.manifest(h);
        const entry = manifest.names["first-coins"]!;
        expect(entry.cols, `two blocks wide at ${h}`).toBe(2 * IPIR_SP_1.ring);
        const candidates = wallet.candidates().filter((c) => c.index < entry.entries!);
        expect(candidates.map((c) => c.index)).toEqual([...world.own(world.a, h), ...world.indexes.falseMatch.filter((i) => i < chain.count(h))].sort((x, y) => x - y));
        const blocks = await wallet.downloadMasks(manifest);
        expect(blocks.length).toBe(2);
        // The client's masks file: the header (a table of the same rows gives it), every block's first mask, then every
        // block's second mask.
        const probe = await addon!.build({ rows: entry.rows!, capacity: 1, cells: new Uint16Array(entry.rows! * IPIR_SP_1.ring) });
        const header = probe.table.publishedMasks().bytes.subarray(0, IPIR_SP_1.headerBytes);
        probe.table.release();
        const halves = (first: boolean) => blocks.map((b) => (first ? b.subarray(0, b.length / 2) : b.subarray(b.length / 2)));
        const client = ipir.client({ rows: entry.rows!, cols: entry.cols!, masks: Buffer.concat([header, ...halves(true), ...halves(false)]) });
        try {
          for (const call of ["full", "short"] as const) {
            const records = await wallet.readRecords<IpirRequest>(
              manifest,
              candidates.map((c) => c.index),
              call,
              { request: (_setup, row) => client.request(row) },
              (read) => client.decode(read.request.state, read.answer),
            );
            for (const c of candidates) {
              expect(hex(records.get(c.index)!), `record ${c.index} at ${h}, ${call}`).toBe(hex(chain.recordAt(c.index, h)));
              decoded++;
            }
            const settled = wallet.settle(candidates, records, (p) => world.commitmentAt(p));
            expect(settled.filter((s) => s.own).map((s) => s.index)).toEqual(world.own(world.a, h));
            for (const index of Object.keys(spent).map(Number)) {
              if (call === "full" && records.has(index)) spent[index]!.push(Buffer.from(records.get(index)!).readUInt32LE(60));
            }
          }
        } finally {
          client.free();
        }
      }
      // Each rewritten record: unspent before its height, its spent time from it on, as the window kept them.
      for (const [index, times] of Object.entries(spent)) {
        expect(times[0], `record ${index} first`).toBe(0xffff_ffff);
        expect(times.at(-1), `record ${index} last`).not.toBe(0xffff_ffff);
      }
      expect(decoded).toBeGreaterThan(50);
    } finally {
      await http.server.close();
      await core.close();
      folder.done();
    }
  }, 600_000);
});
