import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { IpirSpAddon } from "../../../src/private-sync/ipir-sp/index.js";
import { cellBytes, fromHex, sha256 } from "./client/vectors.js";
import { addonOrSkip, rowOf, tableCells, wallet } from "./helpers.js";

/**
 * The server's vectors (`test/private-sync/vectors/ipir-sp/`, written by `ipir-sp-core`'s example `write_vectors`)
 * through the add-on: the same table built, its record written and its third block compiled give the vectors' masks
 * and answers byte for byte, and the WebAssembly makes the vectors' requests from their randomness and decodes the
 * answers to the vectors' cells.
 */

const DIR = fileURLToPath(new URL("../vectors/ipir-sp/", import.meta.url));
const file = (name: string): Uint8Array => new Uint8Array(readFileSync(`${DIR}${name}`));

interface Read {
  readonly row: number;
  readonly cellsSha256: string;
  readonly firstCells: readonly number[];
  readonly lastCells: readonly number[];
}

interface Step {
  readonly step: string;
  readonly served: number;
  readonly blockMasks: string;
  readonly blockMasksSha256: string;
  readonly masksFileBytes: number;
  readonly masksFileSha256: string;
  readonly answers: string;
  readonly answerBytes: number;
  readonly answersSha256: string;
  readonly reads: readonly Read[];
  readonly write?: { readonly row: number; readonly col: number; readonly cells: readonly number[] };
  readonly compiled?: number;
}

interface Vectors {
  readonly profile: string;
  readonly rows: number;
  readonly capacity: number;
  readonly setupId: string;
  readonly requests: readonly { row: number; randomness: string; requestBytes: number; requestSha256: string }[];
  readonly steps: readonly [Step, Step];
}

const vectors = JSON.parse(readFileSync(`${DIR}table.json`, "utf8")) as Vectors;
const { addon, skip } = addonOrSkip();
const RING = 2048;

describe("the server's vectors", () => {
  it("name files that hold what the table says", () => {
    expect(vectors.profile).toBe("ipir-sp-1");
    for (const step of vectors.steps) {
      expect(sha256(file(step.blockMasks))).toBe(step.blockMasksSha256);
      expect(sha256(file(step.answers))).toBe(step.answersSha256);
      expect(file(step.answers).length).toBe(step.answerBytes * vectors.requests.length);
    }
    expect(file(vectors.steps[0].blockMasks).length).toBe(2 * 14_848);
    expect(file(vectors.steps[1].blockMasks).length).toBe(14_848);
  });

  describe.skipIf(addon === undefined)(`through the add-on${skip}`, () => {
    const ipir = addon as IpirSpAddon;

    it("a table built, written and grown gives the vectors' masks and answers, which decode to its cells", async () => {
      const { rows, capacity } = vectors;
      const [build, grow] = vectors.steps;
      const cells = new Uint16Array(rows * capacity * RING);
      cells.set(tableCells(rows, build.served * RING));
      const { table, blockMasks } = await ipir.build({
        rows,
        capacity,
        cells: cells.subarray(0, rows * build.served * RING),
      });
      expect(Buffer.from(table.info().setupId).toString("hex")).toBe(vectors.setupId);
      const masksFile = (served: number): Uint8Array => {
        const masks = table.publishedMasks().bytes;
        expect(masks.length).toBe(served === build.served ? build.masksFileBytes : grow.masksFileBytes);
        return masks;
      };

      const check = async (step: Step): Promise<void> => {
        const masks = masksFile(step.served);
        expect(sha256(masks)).toBe(step.masksFileSha256);
        const w = await wallet({ rows, cols: step.served * RING, masks });
        const requests = vectors.requests.map((request) => {
          w.random.next(fromHex(request.randomness));
          const call = w.call([request.row]);
          expect(call.bytes.length).toBe(request.requestBytes);
          expect(sha256(call.bytes)).toBe(request.requestSha256);
          return call;
        });
        const call = Buffer.concat(requests.map((r) => r.bytes));
        const answers = await table.respond(call);
        expect(answers).toEqual(file(step.answers));
        step.reads.forEach((read, i) => {
          const each = step.answerBytes;
          const decoded = requests[i]!.decode(answers.subarray(i * each, (i + 1) * each))[0]!;
          expect(decoded).toEqual(rowOf(cells.subarray(0, rows * step.served * RING), rows, read.row));
          expect(sha256(cellBytes(decoded))).toBe(read.cellsSha256);
          expect(Array.from(decoded.subarray(0, 4))).toEqual(read.firstCells);
          expect(Array.from(decoded.subarray(decoded.length - 4))).toEqual(read.lastCells);
        });
        w.free();
      };

      expect(Buffer.concat(blockMasks)).toEqual(Buffer.from(file(build.blockMasks)));
      await check(build);

      const write = grow.write!;
      expect(table.write(write.row, write.col, Uint16Array.from(write.cells))).toEqual([grow.compiled]);
      write.cells.forEach((value, i) => {
        cells[(write.col + i) * rows + write.row] = value;
      });
      const compiled = await table.compileBlock(grow.compiled!);
      expect(compiled.blocks).toBe(grow.served);
      expect(compiled.masks).toEqual(file(grow.blockMasks));
      await check(grow);
      table.release();
    });
  });
});
