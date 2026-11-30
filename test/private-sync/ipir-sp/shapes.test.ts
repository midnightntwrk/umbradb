import { describe, expect, it } from "vitest";
import { masksBytes, responseBytes } from "../../../src/private-sync/ipir-sp/client/index.js";
import { type IpirSpAddon, MAX_CELLS_AT_ONCE } from "../../../src/private-sync/ipir-sp/index.js";
import { addonOrSkip, backendsOf, rowOf, rowsRead, tableCells, wallet } from "./helpers.js";

/**
 * At every shape of the test list (rows × columns), requests built by the wallet's client for rows 0, 1, one past the
 * middle and the last are answered through the add-on in one call and decode to the true cells of their rows. The
 * large shapes (the spec's `fetch` tables and the profile's largest, 2^30 cells) run behind
 * `UMBRADB_IPIR_SP_LARGE=1`, under the heavy lock: the largest table is 2 GB of cells.
 */

const DEFAULT_SHAPES: readonly (readonly [number, number])[] = [
  [2048, 2048],
  [2048, 4096],
  [2048, 8192],
  [4096, 8192],
  [4096, 12_288],
  [32_768, 2048],
];

const LARGE_SHAPES: readonly (readonly [number, number])[] = [
  [8192, 20_480],
  [12_288, 26_624],
  [14_336, 34_816],
  [16_384, 18_432],
  [32_768, 32_768],
];

const LARGE = process.env.UMBRADB_IPIR_SP_LARGE === "1";
const RING = 2048;
const { addon, skip } = addonOrSkip();

describe.skipIf(addon === undefined)(`the add-on at the shapes of the test list${skip}`, () => {
  const ipir = addon as IpirSpAddon;
  for (const backend of backendsOf(addon)) {
    for (const [rows, cols] of [...DEFAULT_SHAPES, ...(LARGE ? LARGE_SHAPES : [])]) {
      it(`${rows} × ${cols} with the ${backend} backend`, { timeout: 600_000 }, async () => {
        const cells = tableCells(rows, cols, rows);
        // A table of more cells than one call copies is given block by block.
        const blocks = Array.from({ length: cols / RING }, (_, b) => cells.subarray(b * rows * RING, (b + 1) * rows * RING));
        const input = cells.length > MAX_CELLS_AT_ONCE ? { blocks } : { cells };
        const { table, blockMasks } = await ipir.build({ rows, capacity: cols / RING, ...input, backend });
        const masks = table.publishedMasks().bytes;
        expect(masks.length).toBe(masksBytes(cols));
        // The masks file is the served blocks' first masks, then their second masks.
        const half = 7424;
        blockMasks.forEach((block, i) => {
          expect(block.subarray(0, half)).toEqual(masks.subarray(36 + i * half, 36 + (i + 1) * half));
          const second = 36 + (cols / RING) * half;
          expect(block.subarray(half)).toEqual(masks.subarray(second + i * half, second + (i + 1) * half));
        });
        const w = await wallet({ rows, cols, masks });
        const read = rowsRead(rows);
        const call = w.call(read);
        const answers = await table.respond(call.bytes);
        expect(answers.length).toBe(read.length * responseBytes(cols));
        call.decode(answers).forEach((row, i) => expect(row).toEqual(rowOf(cells, rows, read[i]!)));
        w.free();
        table.release();
      });
    }
  }
});
