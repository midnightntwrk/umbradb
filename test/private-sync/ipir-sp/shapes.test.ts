import { describe, expect, it } from "vitest";
import { masksBytes, responseBytes } from "../../../src/private-sync/ipir-sp/client/index.js";
import { type IpirSpAddon, MAX_CELLS_AT_ONCE } from "../../../src/private-sync/ipir-sp/index.js";
import { addonOrSkip, backendsOf, rowOf, rowsRead, tableCells, wallet } from "./helpers.js";

/**
 * At every shape of the test list (rows × columns), on every answer backend present: calls of 1 and of 32 requests
 * built by the wallet's client (rows 0, 1, one past the middle and the last, then rows of a fixed stream) are answered
 * byte for byte as the CPU backend answers them, and decode to the true cells of their rows. The large shapes (the
 * spec's `fetch` tables, the read table at 10 million outputs, and the largest row count up to 2^30 cells) run behind
 * `UMBRADB_IPIR_SP_LARGE=1`, under the heavy lock.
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
  [16_384, 30_720],
  [32_768, 4096],
  [32_768, 18_432],
  [32_768, 32_768],
];

const LARGE = process.env.UMBRADB_IPIR_SP_LARGE === "1";
const RING = 2048;
const { addon, skip } = addonOrSkip();
const BACKENDS = await backendsOf(addon);

/** The rows of a call of `count`: the first, the second, one past the middle, the last, then a fixed stream. */
function picked(rows: number, count: number): number[] {
  const read = rowsRead(rows);
  for (let i = 0; read.length < count; i++) read.push((i * 7919 + 17) % rows);
  return read.slice(0, count);
}

describe.skipIf(addon === undefined)(`the add-on at the shapes of the test list${skip}`, () => {
  const ipir = addon as IpirSpAddon;

  async function check(rows: number, cols: number, cells: Uint16Array): Promise<void> {
    // A table of more cells than one call copies is given block by block.
    const input = () =>
      cells.length > MAX_CELLS_AT_ONCE
        ? { blocks: Array.from({ length: cols / RING }, (_, b) => cells.subarray(b * rows * RING, (b + 1) * rows * RING)) }
        : { cells };
    const cpu = (await ipir.build({ rows, capacity: cols / RING, ...input(), backend: "cpu" })).table;
    const masks = cpu.publishedMasks().bytes;
    expect(masks.length).toBe(masksBytes(cols));
    const w = await wallet({ rows, cols, masks });
    const calls = [1, 32].map((count) => {
      const read = picked(rows, count);
      return { read, call: w.call(read) };
    });
    const expected = await Promise.all(calls.map(({ call }) => cpu.respond(call.bytes)));
    for (const backend of BACKENDS) {
      const { table, blockMasks } =
        backend === "cpu"
          ? { table: cpu, blockMasks: [] }
          : await ipir.build({ rows, capacity: cols / RING, ...input(), backend });
      expect(table.info().backend).toBe(backend);
      expect(table.publishedMasks().bytes).toEqual(masks);
      // The masks file is the served blocks' first masks, then their second masks.
      const half = 7424;
      blockMasks.forEach((block, i) => {
        expect(block.subarray(0, half)).toEqual(masks.subarray(36 + i * half, 36 + (i + 1) * half));
        const second = 36 + (cols / RING) * half;
        expect(block.subarray(half)).toEqual(masks.subarray(second + i * half, second + (i + 1) * half));
      });
      for (const [i, { read, call }] of calls.entries()) {
        const answered = await table.answer(call.bytes);
        expect(answered).toMatchObject({ backend, count: read.length, warnings: [] });
        expect(answered.answers.length).toBe(read.length * responseBytes(cols));
        expect(
          Buffer.compare(answered.answers, expected[i]!),
          `${backend} at ${rows} × ${cols}, a call of ${read.length}: the CPU's bytes`,
        ).toBe(0);
      }
      if (table !== cpu) table.release();
    }
    // Every backend's answers are the CPU's bytes (above); a request's state decodes once.
    for (const [i, { read, call }] of calls.entries()) {
      call.decode(expected[i]!).forEach((row, j) => expect(row).toEqual(rowOf(cells, rows, read[j]!)));
    }
    w.free();
    cpu.release();
  }

  for (const [rows, cols] of [...DEFAULT_SHAPES, ...(LARGE ? LARGE_SHAPES : [])]) {
    it(`${rows} × ${cols} on ${BACKENDS.join(" and ")}: calls of 1 and 32 equal the CPU's bytes`, { timeout: 900_000 }, () =>
      check(rows, cols, tableCells(rows, cols, rows)),
    );
  }

  for (const [rows, cols] of [
    [2048, 2048],
    [32_768, 2048],
  ] as const) {
    it(`${rows} × ${cols} with every cell 0xFFFF on ${BACKENDS.join(" and ")}`, { timeout: 600_000 }, () =>
      check(rows, cols, new Uint16Array(rows * cols).fill(0xffff)),
    );
  }
});
