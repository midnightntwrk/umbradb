import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { RandomSource } from "../../../../src/private-sync/ipir-sp/client/index.js";

/**
 * The client's test vectors (`test/private-sync/vectors/ipir-sp-client/`), written by the Rust client and upstream's
 * server (`native/ipir-sp/client/examples/write_vectors.rs`), and what the tests need around them: the tables' cells,
 * the committed WebAssembly's bytes, and a random source whose next request draw a test chooses.
 */

export const VECTORS = fileURLToPath(new URL("../../vectors/ipir-sp-client/", import.meta.url));
export const WASM_PATH = fileURLToPath(new URL("../../../../native/ipir-sp/wasm/ipir-sp-client.wasm", import.meta.url));

export interface RequestVector {
  readonly rows: number;
  readonly row: number;
  readonly randomness: string;
  readonly setupId: string;
  readonly length: number;
  readonly sha256: string;
  readonly firstBytes: string;
  readonly lastBytes: string;
}

export interface ReadVector {
  readonly row: number;
  readonly randomness: string;
  readonly requestSha256: string;
  readonly answer: string;
  readonly answerBytes: number;
  readonly answerSha256: string;
  readonly cellsSha256: string;
  readonly firstCells: readonly number[];
  readonly lastCells: readonly number[];
}

export interface TableVector {
  readonly rows: number;
  readonly cols: number;
  readonly setupId: string;
  readonly masks: string;
  readonly masksBytes: number;
  readonly masksSha256: string;
  readonly reads: readonly ReadVector[];
}

export function requestVectors(): readonly RequestVector[] {
  const file = JSON.parse(readFileSync(`${VECTORS}requests.json`, "utf8")) as { requests: RequestVector[] };
  return file.requests;
}

export function tableVectors(): readonly TableVector[] {
  const file = JSON.parse(readFileSync(`${VECTORS}round-trips.json`, "utf8")) as { tables: TableVector[] };
  return file.tables;
}

/** A vector file's bytes. */
export function vectorFile(name: string): Uint8Array {
  return new Uint8Array(readFileSync(`${VECTORS}${name}`));
}

/** The committed WebAssembly's bytes. */
export function wasmBytes(): Uint8Array {
  return new Uint8Array(readFileSync(WASM_PATH));
}

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
export const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The cell at `index` (`col × rows + row`) of every vector table: the low 16 bits of `lowbias32(index)`. */
export function cell(index: number): number {
  let x = index >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d);
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b);
  x ^= x >>> 16;
  return x & 0xffff;
}

/** The true cells of one row of a vector table. */
export function rowCells(rows: number, cols: number, row: number): Uint16Array {
  return Uint16Array.from({ length: cols }, (_, col) => cell(col * rows + row));
}

/** A row's cells as bytes, `u16` little-endian. */
export function cellBytes(cells: Uint16Array): Uint8Array {
  const bytes = new Uint8Array(2 * cells.length);
  const view = new DataView(bytes.buffer);
  cells.forEach((value, i) => view.setUint16(2 * i, value, true));
  return bytes;
}

/** A random source whose next 32-byte draw a test sets; every other draw is a stream that never repeats. */
export interface ScriptedRandom {
  readonly source: RandomSource;
  /** The bytes the next draw gets: the next request's randomness, set just before the request. */
  next(bytes: Uint8Array): void;
  /** The length of every draw so far. */
  readonly draws: number[];
}

export function scriptedRandom(label = "ipir-sp-client test"): ScriptedRandom {
  let queued: Uint8Array | undefined;
  let counter = 0;
  const draws: number[] = [];
  const source: RandomSource = (target) => {
    draws.push(target.length);
    if (queued !== undefined) {
      if (target.length !== queued.length) {
        throw new Error(`the scripted draw is ${queued.length} bytes, the module asked for ${target.length}`);
      }
      target.set(queued);
      queued = undefined;
      return;
    }
    for (let at = 0; at < target.length; at += 32) {
      const block = createHash("sha256").update(`${label} ${counter++}`).digest();
      target.set(block.subarray(0, Math.min(32, target.length - at)), at);
    }
  };
  return {
    source,
    next(bytes) {
      queued = bytes;
    },
    draws,
  };
}
