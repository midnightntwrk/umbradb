/**
 * A full build's cells, one unit of column blocks at a time: the parts `TableEngine.build({ blocks })` takes. The
 * JavaScript side holds one unit (one block of records, a group's blocks) of one table, never a whole table, and
 * yields to the event loop between the source's pieces so the routes keep answering while a build is filled.
 *
 * - `records`: unit u of table k holds indexes uP to (u + 1)P − 1, the keys index × N + k: the source's keys uPN to
 *   (u + 1)PN − 1, of which those of table k.
 * - `groups`: the same by group, a group's leaves being tree positions 256g to 256g + 255; a leaf's 16 cells start at
 *   cell 16 × (p mod 256) of its group's record.
 * - `buckets`: block b holds slots b × (records per row) onward of every bucket. The slot of every nullifier in the new
 *   layout is computed first from the prefixes, in chain order; block b is then filled from the chain range holding
 *   the nullifiers of its slots, read again from the source for each block.
 */

import { GROUP_LEAVES, LEAF_BYTES } from "../placement.js";
import type { Profile } from "../profile.js";
import { recordGeometry, recordsPerBlock } from "../shape.js";
import type { Nullifier, RecordSource, SourcePiece } from "./source.js";

/** Items a fill reads before it yields to the event loop, inside one piece of the source. */
export const ITEMS_BETWEEN_YIELDS = 65_536;

/** Lets the event loop run: queued I/O and timers go before the fill goes on. */
export const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Milliseconds now, for the timings. */
export const now = (): number => performance.now();

/** What a fill of one table reads and where it writes. */
export interface FillOf {
  readonly profile: Profile;
  readonly recordBytes: number;
  readonly rows: number;
  /** N: the name's tables. */
  readonly tables: number;
  /** k: the table filled. */
  readonly table: number;
  /** Column blocks served, a whole number of units: the parts given. */
  readonly blocks: number;
  /** Items (records, leaves or nullifiers) at `height`. */
  readonly count: number;
  readonly source: RecordSource;
  readonly height: number;
  /** Adds the milliseconds the fill held the JavaScript thread. */
  readonly onBusy?: (ms: number) => void;
}

/** Reads items [first, end) of the source at `height`, checking that it gives exactly that many. */
async function* itemsOf(fill: FillOf, first: number, end: number): AsyncGenerator<SourcePiece> {
  let got = 0;
  for await (const piece of fill.source.read(fill.height, first, end)) {
    got += piece.length;
    if (got > end - first) break;
    yield piece;
  }
  if (got !== end - first) {
    throw new RangeError(`the source gave ${got} items of [${first}, ${end}) at height ${fill.height}, not ${end - first}`);
  }
}

/**
 * Writes the cells of `bytes` (little-endian, two bytes a cell, `recordCells`) from column `col` (relative to the
 * unit) of row `row` into a unit's column-major cells.
 */
function write(cells: Uint16Array, rows: number, row: number, col: number, bytes: Uint8Array): void {
  const whole = bytes.length >> 1;
  let at = col * rows + row;
  for (let j = 0; j < whole; j++, at += rows) cells[at] = bytes[2 * j]! | (bytes[2 * j + 1]! << 8);
  if ((bytes.length & 1) === 1) cells[at] = bytes[bytes.length - 1]!;
}

/** The parts of table k of a `records` or `groups` name: one unit (S blocks) at a time, one array reused. */
export async function* keyedParts(fill: FillOf, layout: "records" | "groups"): AsyncGenerator<Uint16Array> {
  const { profile, rows, tables, table } = fill;
  const g = recordGeometry(profile, fill.recordBytes);
  const width = g.blocksPerRecord * profile.ring;
  const perUnit = recordsPerBlock(g, rows);
  const units = fill.blocks / g.blocksPerRecord;
  if (!Number.isInteger(units)) throw new RangeError(`${fill.blocks} blocks are not whole units of ${g.blocksPerRecord}`);
  const cells = new Uint16Array(rows * width);
  const perItem = layout === "groups" ? GROUP_LEAVES : 1;
  for (let u = 0; u < units; u++) {
    cells.fill(0);
    const first = Math.min(u * perUnit * tables * perItem, fill.count);
    const end = Math.min((u + 1) * perUnit * tables * perItem, fill.count);
    let key = first;
    let started = now();
    let since = 0;
    for await (const piece of itemsOf(fill, first, end)) {
      for (const item of piece as readonly Uint8Array[]) {
        const record = layout === "groups" ? Math.floor(key / GROUP_LEAVES) : key;
        if (record % tables === table) {
          const r = Math.floor(record / tables) - u * perUnit;
          const row = Math.floor(r / g.recordsPerRow);
          if (layout === "groups") {
            if (item.length !== LEAF_BYTES) throw new RangeError(`a leaf is ${LEAF_BYTES} bytes, got ${item.length}`);
            write(cells, rows, row, (key % GROUP_LEAVES) * (LEAF_BYTES / profile.cellBytes), item);
          } else {
            if (item.length !== fill.recordBytes) throw new RangeError(`a record is ${fill.recordBytes} bytes, got ${item.length}`);
            write(cells, rows, row, (r % g.recordsPerRow) * g.cellsPerRecord, item);
          }
        }
        key++;
        if (++since === ITEMS_BETWEEN_YIELDS) {
          fill.onBusy?.(now() - started);
          await yieldToLoop();
          started = now();
          since = 0;
        }
      }
      fill.onBusy?.(now() - started);
      await yieldToLoop();
      started = now();
      since = 0;
    }
    yield cells;
  }
}

/** Where every nullifier lies in a bucket layout, from the prefixes in chain order. */
export interface BucketSlots {
  /** The slot of nullifier i in its bucket. */
  readonly slots: Uint32Array;
  /** The records in bucket j of table k, at `k × rows + j`. */
  readonly loads: Uint32Array;
  readonly fullest: number;
}

/** The slots and loads of the first `count` prefixes in a layout of `tables` tables of 2^`bits` buckets. */
export function bucketSlots(prefixes: Uint32Array, count: number, tables: number, bits: number): BucketSlots {
  const rows = 2 ** bits;
  const loads = new Uint32Array(tables * rows);
  const slots = new Uint32Array(count);
  const shift = 2 ** (32 - bits);
  let fullest = 0;
  for (let i = 0; i < count; i++) {
    const prefix = prefixes[i]!;
    const at = (prefix % tables) * rows + Math.floor(prefix / shift);
    const slot = loads[at]!;
    slots[i] = slot;
    loads[at] = slot + 1;
    if (slot + 1 > fullest) fullest = slot + 1;
  }
  return { slots, loads, fullest };
}

/** What a bucket fill needs besides `FillOf`: the prefixes in chain order and their slots in the new layout. */
export interface BucketFill extends FillOf {
  readonly prefixes: Uint32Array;
  readonly placed: BucketSlots;
}

/** The parts of table k of the nullifier name: one block at a time, each from the chain range holding its slots. */
export async function* bucketParts(fill: BucketFill): AsyncGenerator<Uint16Array> {
  const { profile, rows, tables, table, prefixes, placed } = fill;
  const g = recordGeometry(profile, fill.recordBytes);
  const shift = 2 ** (32 - Math.log2(rows));
  const lows = new Array<number>(fill.blocks).fill(Number.POSITIVE_INFINITY);
  const highs = new Array<number>(fill.blocks).fill(-1);
  for (let i = 0; i < fill.count; i++) {
    if (prefixes[i]! % tables !== table) continue;
    const block = Math.floor(placed.slots[i]! / g.recordsPerRow);
    if (block >= fill.blocks) throw new RangeError(`nullifier ${i} lies in block ${block}, past the ${fill.blocks} served`);
    if (i < lows[block]!) lows[block] = i;
    highs[block] = i;
  }
  const cells = new Uint16Array(rows * profile.ring);
  for (let b = 0; b < fill.blocks; b++) {
    cells.fill(0);
    if (highs[b]! >= 0) {
      let i = lows[b]!;
      let started = now();
      for await (const piece of itemsOf(fill, lows[b]!, highs[b]! + 1)) {
        let since = 0;
        for (const n of piece as readonly Nullifier[]) {
          const prefix = prefixes[i]!;
          if (n.prefix !== prefix) throw new RangeError(`the source's nullifier ${i} has the prefix ${n.prefix}, not ${prefix}`);
          const slot = placed.slots[i]!;
          if (prefix % tables === table && Math.floor(slot / g.recordsPerRow) === b) {
            if (n.record.length !== fill.recordBytes) throw new RangeError(`a nullifier's record is ${fill.recordBytes} bytes, got ${n.record.length}`);
            write(cells, rows, Math.floor(prefix / shift), (slot % g.recordsPerRow) * g.cellsPerRecord, n.record);
          }
          i++;
          if (++since === ITEMS_BETWEEN_YIELDS) {
            fill.onBusy?.(now() - started);
            await yieldToLoop();
            started = now();
            since = 0;
          }
        }
        fill.onBusy?.(now() - started);
        await yieldToLoop();
        started = now();
      }
    }
    yield cells;
  }
}

/** The prefixes of the source's first `count` nullifiers at `height`, in chain order, yielding as a fill does. */
export async function prefixesOf(source: RecordSource, height: number, count: number): Promise<Uint32Array> {
  const prefixes = new Uint32Array(count);
  let i = 0;
  if (count > 0) {
    for await (const piece of source.read(height, 0, count)) {
      let since = 0;
      for (const n of piece as readonly Nullifier[]) {
        if (i >= count) break;
        prefixes[i++] = n.prefix;
        if (++since === ITEMS_BETWEEN_YIELDS) {
          await yieldToLoop();
          since = 0;
        }
      }
      await yieldToLoop();
    }
  }
  if (i !== count) throw new RangeError(`the source gave ${i} nullifiers at height ${height}, not ${count}`);
  return prefixes;
}
