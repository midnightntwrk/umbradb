import { describe, expect, it } from "vitest";
import { instantiateIpirClient } from "../../../../src/private-sync/ipir-sp/client/index.js";
import type { IpirSpAddon } from "../../../../src/private-sync/ipir-sp/index.js";
import { addonOrSkip } from "../helpers.js";
import { cell, rowCells, scriptedRandom, tableVectors, vectorFile, wasmBytes } from "./vectors.js";

/**
 * The WebAssembly decodes the answers of the server's add-on (the N-API add-on of `src/private-sync/ipir-sp/`, built
 * by `npm run build:native`), at the shapes of the vectors. Skipped, with the reason, when the add-on is not built;
 * the `ipir-sp` workflow builds it and runs this.
 */

const { addon, skip } = addonOrSkip();

/**
 * Builds a table of `rows × cols` cells (column-major: cell (row, col) at `col × rows + row`) in the add-on and answers
 * `requests` with it, in one call. Returns the table's published masks and one answer a request.
 */
async function answerByAddon(
  ipir: IpirSpAddon,
  rows: number,
  cols: number,
  cells: Uint16Array,
  requests: readonly Uint8Array[],
): Promise<{ masks: Uint8Array; answers: Uint8Array[] }> {
  const { table } = await ipir.build({ rows, capacity: cols / 2048, cells });
  try {
    const call = new Uint8Array(requests.reduce((n, r) => n + r.length, 0));
    requests.reduce((at, r) => (call.set(r, at), at + r.length), 0);
    const all = await table.respond(call);
    const each = all.length / requests.length;
    return {
      masks: table.publishedMasks().bytes,
      answers: requests.map((_, i) => all.subarray(i * each, (i + 1) * each)),
    };
  } finally {
    table.release();
  }
}

describe.skipIf(addon === undefined)(`the WebAssembly decodes the add-on's answers${skip}`, () => {
  for (const table of tableVectors()) {
    it(`at ${table.rows} × ${table.cols}`, async () => {
      const cells = Uint16Array.from({ length: table.rows * table.cols }, (_, i) => cell(i));
      // The masks come from the add-on; they must be the vector's, which upstream's server published.
      const random = scriptedRandom();
      const ipir = await instantiateIpirClient(wasmBytes(), { random: random.source });
      const client = ipir.client({ rows: table.rows, cols: table.cols, masks: vectorFile(table.masks) });
      const requests = table.reads.map((read) => client.request(read.row));
      const { masks, answers } = await answerByAddon(
        addon as IpirSpAddon,
        table.rows,
        table.cols,
        cells,
        requests.map((r) => r.bytes),
      );
      expect(masks).toEqual(vectorFile(table.masks));
      table.reads.forEach((read, i) => {
        expect(client.decode(requests[i]!.state, answers[i]!)).toEqual(rowCells(table.rows, table.cols, read.row));
      });
    });
  }
});
