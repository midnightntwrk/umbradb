/**
 * A full build's cells, one unit of column blocks at a time: the parts `TableEngine.build({ blocks })` takes. The
 * JavaScript side holds one unit (one block of records, a group's blocks) of one table, never a whole table, and
 * yields to the event loop between the source's pieces so the routes keep answering while a build is filled.
 *
 * - `records`: unit u of table k holds indexes uP to (u + 1)P − 1, the keys index × N + k: the source's keys uPN to
 *   (u + 1)PN − 1, of which those of table k. A nullifier's record is one, keyed by its entry's position.
 * - `groups`: the same by group, a group's leaves being tree positions 256g to 256g + 255; a leaf's 16 cells start at
 *   cell 16 × (p mod 256) of its group's record.
 */

import { GROUP_LEAVES, LEAF_BYTES } from "../placement.js";
import type { Profile } from "../profile.js";
import { recordGeometry, recordsPerBlock } from "../shape.js";
import type { RecordSource, SourcePiece } from "./source.js";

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
  /** Items (records or leaves) at `height`. */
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
      for (const item of piece) {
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
