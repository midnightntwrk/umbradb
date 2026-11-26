import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { instantiateIpirClient } from "../../../../src/private-sync/ipir-sp/client/index.js";
import { cell, rowCells, scriptedRandom, tableVectors, vectorFile, wasmBytes } from "./vectors.js";

/**
 * The WebAssembly decodes the answers of the server's add-on (the N-API add-on of `src/private-sync/ipir-sp/`, built
 * by `npm run build:native`), at the shapes of the vectors. Until the add-on's layer is on this branch the test is
 * skipped; the branch that holds both the add-on and this client runs it, once `answerByAddon` below calls the
 * add-on's functions (its signature is the add-on's to settle).
 */

const ADDON_LAYER = fileURLToPath(new URL("../../../../src/private-sync/ipir-sp/index.ts", import.meta.url));
const SKIP =
  "the server's add-on (src/private-sync/ipir-sp/, npm run build:native) is not on this branch; the branch that " +
  "merges it with the WebAssembly client runs this test";

/**
 * Builds a table of `rows × cols` cells (column-major: cell (row, col) at `col × rows + row`) in the add-on and answers
 * `requests` with it. Returns the table's published masks and one answer a request.
 */
async function answerByAddon(
  _rows: number,
  _cols: number,
  _cells: Uint16Array,
  _requests: readonly Uint8Array[],
): Promise<{ masks: Uint8Array; answers: Uint8Array[] }> {
  throw new Error(`call the add-on of ${ADDON_LAYER} here: build the table, publish its masks, answer the requests`);
}

const PRESENT = existsSync(ADDON_LAYER);
const TITLE = "the WebAssembly decodes the add-on's answers";

describe.skipIf(!PRESENT)(PRESENT ? TITLE : `${TITLE} (skipped: ${SKIP})`, () => {
  for (const table of tableVectors()) {
    it(`at ${table.rows} × ${table.cols}`, async () => {
      const cells = Uint16Array.from({ length: table.rows * table.cols }, (_, i) => cell(i));
      // The masks come from the add-on; they must be the vector's, which upstream's server published.
      const random = scriptedRandom();
      const ipir = await instantiateIpirClient(wasmBytes(), { random: random.source });
      const client = ipir.client({ rows: table.rows, cols: table.cols, masks: vectorFile(table.masks) });
      const requests = table.reads.map((read) => client.request(read.row));
      const { masks, answers } = await answerByAddon(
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
