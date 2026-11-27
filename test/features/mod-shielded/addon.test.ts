import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { modShielded } from "../../../src/features/mod-shielded/mod-shielded.js";
import { instantiateIpirClient, type IpirRequest } from "../../../src/private-sync/ipir-sp/client/index.js";
import {
  assembleCall,
  IPIR_SP_1,
  masksToDownload,
  parseManifest,
  placeRecord,
  planCalls,
  recordOfRow,
  splitAnswers,
} from "../../../src/private-sync/tables/index.js";
import { addonOrSkip } from "../../private-sync/ipir-sp/helpers.js";
import { scriptedRandom, wasmBytes } from "../../private-sync/ipir-sp/client/vectors.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { ALL_NAMES, ChainModel, ModelSubmodule } from "../../private-sync/tables/module/model.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";
import { manifestReaches, startRun } from "./harness.js";

/**
 * `mod-shielded` over the server's IPIR+SP add-on, in the process, served by its listener: a wallet built with the
 * client's WebAssembly reads the latest manifest, downloads the masks of `commitments`, sends a padded call and
 * decodes its record. Skipped without the add-on unless `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") ?? PROCESS_BACKENDS[0]!;

describe.skipIf(addon === undefined)(`mod-shielded over the add-on${skip}`, () => {
  const folder = tempFolder();
  beforeAll(() => backend.start(), 120_000);
  afterAll(async () => {
    await backend.stop();
    folder.done();
  });

  it("answers a wallet's padded call, which decodes to its record, at the height served", async () => {
    const model = new ChainModel("module over the add-on");
    const db = await backend.database();
    const head = 20;
    const run = await startRun(db, {
      head,
      folder: folder.path,
      serve: true,
      module: modShielded(() => addon!) as never,
      settings: { chunks: { commitments: 2000, nullifiers: 2000, paths: 8 } },
      submodules: [new ModelSubmodule(model, { id: "test-shielded-all", names: ALL_NAMES })],
    });
    try {
      const origin = run.origin!;
      await manifestReaches(origin, head);
      const text = await (await fetch(`${origin}/mod-shielded/manifest`)).text();
      const manifest = parseManifest("mod-shielded", text);
      const entry = manifest.names.commitments!;
      // The masks of every block holding records, as a wallet downloads them, then the masks file: its header (the
      // profile's magic and the setup identifier, which a table of the same rows gives) and the blocks.
      const blocks: Uint8Array[] = [];
      for (const part of masksToDownload(manifest, ["commitments"])) {
        const response = await fetch(`${origin}/mod-shielded/${part.route}?genesis=${manifest.genesis}`);
        expect(response.status).toBe(200);
        blocks.push(new Uint8Array(await response.arrayBuffer()));
      }
      const probe = await addon!.build({ rows: entry.rows!, capacity: 1, cells: new Uint16Array(entry.rows! * IPIR_SP_1.ring) });
      const header = probe.table.publishedMasks().bytes.subarray(0, IPIR_SP_1.headerBytes);
      probe.table.release();
      const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom("mod-shielded over the add-on").source });
      const client = ipir.client({ rows: entry.rows!, cols: entry.cols!, masks: Buffer.concat([header, ...blocks]) });
      const key = entry.entries! - 1;
      const layout = { rows: entry.rows!, tables: entry.tables! };
      const place = placeRecord(IPIR_SP_1, 98, layout, key);
      const [plan] = planCalls(manifest, "commitments", [{ table: place.table, row: place.row }], "full");
      const call = await assembleCall<IpirRequest>(plan!, { request: (_setup, r) => client.request(r) });
      const response = await fetch(`${origin}/mod-shielded/${head}/query/commitments?genesis=${manifest.genesis}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: call.body as Uint8Array<ArrayBuffer>,
      });
      expect(response.status).toBe(200);
      const answers = splitAnswers(plan!, new Uint8Array(await response.arrayBuffer()));
      const real = answers.findIndex((a) => a.real);
      const cells = client.decode(call.requests[real]!.state, answers[real]!.answer);
      expect(Buffer.from(recordOfRow(IPIR_SP_1, 98, layout, key, cells)).equals(Buffer.from(model.commitmentRecord(key)))).toBe(true);
      client.free();
    } finally {
      await run.handle.stop();
    }
  }, 300_000);
});
