/**
 * The date map: `file/date-map` of a sync module, so a wallet that knows its date downloads each file from that date
 * on instead of from the start.
 *
 * | Bytes | Hold |
 * |---|---|
 * | 0 to 7 | T0, u64 little-endian, seconds since 1970-01-01 UTC: the time of the block holding the files' first entry (genesis for `mod-shielded`, the era's first block for `mod-dust`) |
 * | Then, per day j = 0, 1, … | A pair of unsigned LEB128 integers, one per counter of the module: for day 0 the counters themselves, for each later day their growth since the day before |
 *
 * - **Pointer j** is the counters before the first block whose time is on or after T0 + 86,400 j: the first entry of
 *   that block in each file, the sum of pairs 0 to j. The day is the pair's index, so no pointer carries its date.
 * - **The counters** are the module's two files: `mod-shielded` the commitments (the output's tree position) and the
 *   nullifiers (the nullifiers before it), `mod-dust` the spends and the first coins. This code is the same for both.
 * - **The writer** is given each block in chain order, its time and the counters before it, and appends one pair when
 *   a block is the first on or after the next day's start; when a block comes after days with none, it appends a pair
 *   for each of those days too (zero growth), so the pair's index stays the day. The file is append-only.
 * - **A wallet** with date D reads the whole file and takes pointer j = ⌊(D − T0) / 86,400⌋, kept within 0 and the
 *   days − 1 (`entries` in the manifest).
 *
 * It follows from the chain alone, so every server writes the same bytes.
 */

import { checkWhole } from "./public-file.js";
import { decodeLeb128, encodeLeb128 } from "./leb128.js";

/** Seconds in a day of the date map. */
export const DAY_SECONDS = 86_400;

/** The bytes of T0, at the start of the file. */
export const DATE_MAP_T0_BYTES = 8;

/** A pointer, or a block's counters: one count per file of the module. */
export type DateMapCounters = readonly [number, number];

/** A date map, decoded. */
export interface DateMap {
  /** Seconds since 1970-01-01 UTC. */
  readonly t0: number;
  /** Pointer j of each day j: the counters before the first block of the day. */
  readonly pointers: readonly DateMapCounters[];
}

function checkCounters(counters: DateMapCounters): DateMapCounters {
  if (!Array.isArray(counters) || counters.length !== 2) throw new TypeError("a block's counters are two counts, one per file of the module");
  return [checkWhole(counters[0], "a counter"), checkWhole(counters[1], "a counter")];
}

const pairOf = (growth: DateMapCounters): Uint8Array[] => [encodeLeb128(growth[0]), encodeLeb128(growth[1])];

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.byteLength;
  }
  return bytes;
}

/** Writes a date map block by block: each block gives the bytes to append to the file. */
export class DateMapWriter {
  #t0: number | undefined;
  #days = 0;
  /** The last pointer written. */
  #pointer: DateMapCounters = [0, 0];
  /** The counters of the last block given, which a later block's never go below. */
  #seen: DateMapCounters = [0, 0];

  /** A writer that continues the date map `bytes` (none for a new one), as a server does after a start. */
  static resume(bytes: Uint8Array): DateMapWriter {
    const writer = new DateMapWriter();
    if (bytes.byteLength === 0) return writer;
    const map = decodeDateMap(bytes);
    const last = map.pointers.at(-1) as DateMapCounters;
    writer.#t0 = map.t0;
    writer.#days = map.pointers.length;
    writer.#pointer = last;
    writer.#seen = last;
    return writer;
  }

  /** T0; undefined before the first block. */
  get t0(): number | undefined {
    return this.#t0;
  }

  /** The days written: the manifest's `entries`. */
  get days(): number {
    return this.#days;
  }

  /**
   * The bytes to append for the next block in chain order: its time (seconds since 1970-01-01 UTC) and the counters
   * before it. The first block writes T0 and day 0; a later one a pair for each day whose start it is the first block
   * on or after; most blocks write nothing.
   */
  block(time: number, before: DateMapCounters): Uint8Array {
    checkWhole(time, "a block's time");
    const counters = checkCounters(before);
    if (counters[0] < this.#seen[0] || counters[1] < this.#seen[1]) {
      throw new RangeError(`a block's counters (${counters.join(", ")}) are below the last block's (${this.#seen.join(", ")})`);
    }
    this.#seen = counters;
    if (this.#t0 === undefined) {
      const t0 = new Uint8Array(DATE_MAP_T0_BYTES);
      new DataView(t0.buffer).setBigUint64(0, BigInt(time), true);
      this.#t0 = time;
      this.#days = 1;
      this.#pointer = counters;
      return concat([t0, ...pairOf(counters)]);
    }
    const parts: Uint8Array[] = [];
    while (time >= this.#t0 + DAY_SECONDS * this.#days) {
      parts.push(...pairOf([counters[0] - this.#pointer[0], counters[1] - this.#pointer[1]]));
      this.#pointer = counters;
      this.#days += 1;
    }
    return concat(parts);
  }
}

/** The date map `bytes`, decoded. Refuses a file shorter than T0 and one pair, a pair cut short, and a sum past 2^53. */
export function decodeDateMap(bytes: Uint8Array): DateMap {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("a date map is a Uint8Array");
  if (bytes.byteLength <= DATE_MAP_T0_BYTES) throw new RangeError(`a date map holds T0 and at least one day, not ${bytes.byteLength} bytes`);
  const t0 = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0, true);
  if (t0 > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("a date map's T0 is past 2^53 seconds");
  const pointers: DateMapCounters[] = [];
  let sums: [bigint, bigint] = [0n, 0n];
  for (let at = DATE_MAP_T0_BYTES; at < bytes.byteLength; ) {
    const first = decodeLeb128(bytes, at);
    const second = decodeLeb128(bytes, first.next);
    sums = [sums[0] + first.value, sums[1] + second.value];
    if (sums[0] > BigInt(Number.MAX_SAFE_INTEGER) || sums[1] > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`a date map's pointer ${pointers.length} is past 2^53`);
    pointers.push([Number(sums[0]), Number(sums[1])]);
    at = second.next;
  }
  return { t0: Number(t0), pointers };
}

/** The day of `date` (seconds since 1970-01-01 UTC) in `map`: ⌊(date − T0) / 86,400⌋, kept within 0 and the last day. */
export function dateMapDay(map: DateMap, date: number): number {
  if (typeof date !== "number" || !Number.isSafeInteger(date)) throw new RangeError(`a date is whole seconds, not ${date}`);
  const day = Math.floor((date - map.t0) / DAY_SECONDS);
  return Math.min(Math.max(day, 0), map.pointers.length - 1);
}

/** The pointer for `date`: where a wallet of that date starts each file. */
export const dateMapPointer = (map: DateMap, date: number): DateMapCounters => map.pointers[dateMapDay(map, date)] as DateMapCounters;
