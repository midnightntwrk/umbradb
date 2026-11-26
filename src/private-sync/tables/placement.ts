/**
 * Where a record lies: from its key to its table, row and columns, and back. The wallet runs it to know which row to
 * request and which columns of the answer to decode; the server to know which cells a record fills and which column
 * block a write changes.
 *
 * - **Key.** The tree position for a `commitments` record; the group, ⌊position / 256⌋, for a group record (`paths`,
 *   `generation-paths`), since the 256 leaves of a group move together; the map index for a first coin; the 4-byte
 *   prefix for a nullifier.
 * - **Table and index.** With N balanced tables of a name, a record's table is k = key mod N and its index there
 *   l = ⌊key / N⌋: every table holds ⌈(entries − k) / N⌉ records, the same to one.
 * - **Block, row and slot.** With P records a unit of S blocks (`./shape.ts`): unit b = ⌊l / P⌋, r = l mod P,
 *   row = ⌊r / records per row⌋, slot = r mod records per row. Its first column is b × S × `ring` + slot × E, and it
 *   spans E columns inside blocks b × S to b × S + S − 1; the columns past the last whole record of a block's row are
 *   zeros, never part of a record.
 * - **Buckets.** A nullifier's row is its bucket, its prefix's first bits: row = prefix >> (32 − bits) with
 *   bits = log2(`rows`); its table is prefix mod N. The answer is the whole row; the bucket's s-th record lies in
 *   unit ⌊s / records per row⌋ at slot s mod records per row.
 * - **Safe integers.** Places are JavaScript numbers. A key whose columns would pass 2^53 − 1, or a place whose key
 *   would, is refused with a `RangeError` naming it, never given inexactly. No key of the design comes near: a tree
 *   position is below 2^32.
 */

import { checkCount, type Profile, type Shape } from "./profile.js";
import { recordGeometry, recordsPerBlock } from "./shape.js";

/** The leaves of a group, fixed by the manifest's format. */
export const GROUP_LEAVES = 256;
/** Bytes of one leaf (a commitment) in a group record. */
export const LEAF_BYTES = 32;
/** Bytes of a group record: its 256 commitments. */
export const GROUP_RECORD_BYTES = GROUP_LEAVES * LEAF_BYTES;

/** What a name's placement depends on: the tables' rows and N, the number of tables. */
export interface Layout {
  readonly rows: number;
  readonly tables: number;
}

/** Where a record lies. */
export interface RecordPlace {
  readonly key: number;
  /** k: its table, key mod N. */
  readonly table: number;
  /** l: its index in that table, ⌊key / N⌋. */
  readonly index: number;
  /** b: its unit of S column blocks (its column block when S = 1). */
  readonly unit: number;
  readonly row: number;
  readonly slot: number;
  /** The column blocks it spans, b × S to b × S + S − 1. */
  readonly firstBlock: number;
  readonly lastBlock: number;
  /** The columns it spans, E of them. */
  readonly firstColumn: number;
  readonly lastColumn: number;
}

function checkLayout(profile: Profile, layout: Layout): void {
  const { rows, tables } = layout;
  if (!Number.isSafeInteger(rows) || rows <= 0 || rows % profile.ring !== 0 || rows > profile.maxRows) {
    throw new RangeError(`rows must be a multiple of ${profile.ring} from ${profile.ring} to ${profile.maxRows}, got ${rows}`);
  }
  checkCount(tables, "tables", 1);
}

/** Where the record of `key` lies, for records of `recordBytes` bytes in a name of `layout`. */
export function placeRecord(profile: Profile, recordBytes: number, layout: Layout, key: number): RecordPlace {
  checkLayout(profile, layout);
  checkCount(key, "a key");
  const g = recordGeometry(profile, recordBytes);
  const p = recordsPerBlock(g, layout.rows);
  const table = key % layout.tables;
  const index = Math.floor(key / layout.tables);
  const unit = Math.floor(index / p);
  const r = index % p;
  const row = Math.floor(r / g.recordsPerRow);
  const slot = r % g.recordsPerRow;
  const firstBlock = unit * g.blocksPerRecord;
  const firstColumn = firstBlock * profile.ring + slot * g.cellsPerRecord;
  const lastColumn = firstColumn + g.cellsPerRecord - 1;
  checkSafe(lastColumn, () => `the record of key ${key} lies past column 2^53 − 1 in tables of ${layout.rows} rows`);
  return {
    key,
    table,
    index,
    unit,
    row,
    slot,
    firstBlock,
    lastBlock: firstBlock + g.blocksPerRecord - 1,
    firstColumn,
    lastColumn,
  };
}

/**
 * Throws a `RangeError` when `value`, the largest number a place gives, is not a safe integer: past 2^53 − 1 a number
 * no longer holds every integer, so a column or key computed there may be wrong. Every smaller value of the place is
 * then exact too.
 */
function checkSafe(value: number, problem: () => string): void {
  if (!Number.isSafeInteger(value)) throw new RangeError(problem());
}

/** The key of the record at a table's unit, row and slot: the inverse of `placeRecord`. */
export function keyOf(
  profile: Profile,
  recordBytes: number,
  layout: Layout,
  at: { readonly table: number; readonly unit: number; readonly row: number; readonly slot: number },
): number {
  checkLayout(profile, layout);
  const g = recordGeometry(profile, recordBytes);
  checkCount(at.unit, "a unit");
  if (!Number.isSafeInteger(at.table) || at.table < 0 || at.table >= layout.tables) throw new RangeError(`no table ${at.table} of ${layout.tables}`);
  if (!Number.isSafeInteger(at.row) || at.row < 0 || at.row >= layout.rows) throw new RangeError(`no row ${at.row} of ${layout.rows}`);
  if (!Number.isSafeInteger(at.slot) || at.slot < 0 || at.slot >= g.recordsPerRow) throw new RangeError(`no slot ${at.slot} of ${g.recordsPerRow}`);
  const index = at.unit * recordsPerBlock(g, layout.rows) + at.row * g.recordsPerRow + at.slot;
  const key = index * layout.tables + at.table;
  checkSafe(key, () => `the record at unit ${at.unit}, row ${at.row}, slot ${at.slot} of table ${at.table} has a key past 2^53 − 1`);
  return key;
}

/**
 * The key of the record holding the cell at `row` and `column` of table `table`, or `undefined` for a cell past the
 * last whole record of its block's row, which holds zeros.
 */
export function keyAtCell(profile: Profile, recordBytes: number, layout: Layout, table: number, row: number, column: number): number | undefined {
  checkLayout(profile, layout);
  checkCount(column, "a column");
  const g = recordGeometry(profile, recordBytes);
  const unitWidth = g.blocksPerRecord * profile.ring;
  const unit = Math.floor(column / unitWidth);
  const slot = Math.floor((column - unit * unitWidth) / g.cellsPerRecord);
  if (slot >= g.recordsPerRow) return undefined;
  return keyOf(profile, recordBytes, layout, { table, unit, row, slot });
}

/** Records in table k of a name of `entries` records in `tables` tables: ⌈(entries − k) / N⌉. */
export function recordsInTable(entries: number, tables: number, table: number): number {
  checkCount(entries, "entries");
  checkCount(tables, "tables", 1);
  if (!Number.isSafeInteger(table) || table < 0 || table >= tables) throw new RangeError(`no table ${table} of ${tables}`);
  return Math.max(0, Math.ceil((entries - table) / tables));
}

/** The column blocks holding records in a table of `shape` with `records` records: ⌈records / P⌉ × S, at most the shape's. */
export function blocksHoldingRecords(profile: Profile, recordBytes: number, shape: Shape, records: number): number {
  checkCount(records, "records");
  const g = recordGeometry(profile, recordBytes);
  const blocks = Math.ceil(records / recordsPerBlock(g, shape.rows)) * g.blocksPerRecord;
  return Math.min(blocks, Math.floor(shape.cols / profile.ring));
}

/** Requests to each table of a name in one call: ⌈`callRequests` / N⌉. */
export function requestsPerTable(profile: Profile, tables: number): number {
  checkCount(tables, "tables", 1);
  return Math.ceil(profile.callRequests / tables);
}

/** A nullifier's 4-byte prefix: its first 4 bytes as a big-endian integer, so its high bits are the first bits. */
export function nullifierPrefix(nullifier: Uint8Array): number {
  if (nullifier.length < 4) throw new RangeError(`a nullifier has at least 4 bytes, got ${nullifier.length}`);
  return ((nullifier[0]! << 24) | (nullifier[1]! << 16) | (nullifier[2]! << 8) | nullifier[3]!) >>> 0;
}

/** Where a nullifier's bucket lies. */
export interface BucketPlace {
  readonly prefix: number;
  /** k: prefix mod N. */
  readonly table: number;
  /** log2 of the rows. */
  readonly bucketBits: number;
  /** Its bucket: prefix >> (32 − bits). */
  readonly row: number;
}

/** The table and row (bucket) of the nullifier of `prefix`, in a name of `layout` whose rows are a power of two. */
export function placeNullifier(profile: Profile, layout: Layout, prefix: number): BucketPlace {
  checkLayout(profile, layout);
  if (!Number.isSafeInteger(prefix) || prefix < 0 || prefix > 0xffff_ffff) throw new RangeError(`a prefix is a 32-bit unsigned integer, got ${prefix}`);
  const bucketBits = Math.log2(layout.rows);
  if (!Number.isInteger(bucketBits)) throw new RangeError(`a bucket table's rows are a power of two, got ${layout.rows}`);
  return { prefix, table: prefix % layout.tables, bucketBits, row: Math.floor(prefix / 2 ** (32 - bucketBits)) };
}

/** Where the s-th record of a bucket lies in its row. */
export interface SlotPlace {
  /** s, the record's place in its bucket. */
  readonly index: number;
  readonly unit: number;
  readonly slot: number;
  readonly firstBlock: number;
  readonly lastBlock: number;
  readonly firstColumn: number;
  readonly lastColumn: number;
}

/** Where the `index`-th record of a bucket lies in the bucket's row: buckets fill a block's row before the next. */
export function bucketSlot(profile: Profile, recordBytes: number, index: number): SlotPlace {
  checkCount(index, "a bucket's record index");
  const g = recordGeometry(profile, recordBytes);
  const unit = Math.floor(index / g.recordsPerRow);
  const slot = index % g.recordsPerRow;
  const firstBlock = unit * g.blocksPerRecord;
  const firstColumn = firstBlock * profile.ring + slot * g.cellsPerRecord;
  const lastColumn = firstColumn + g.cellsPerRecord - 1;
  checkSafe(lastColumn, () => `a bucket's record ${index} lies past column 2^53 − 1`);
  return { index, unit, slot, firstBlock, lastBlock: firstBlock + g.blocksPerRecord - 1, firstColumn, lastColumn };
}

/** A tree position's group: the key of its group record, and where its leaf lies in that record. */
export interface GroupPlace {
  readonly position: number;
  /** ⌊position / 256⌋. */
  readonly group: number;
  /** position mod 256: the leaf's slot in the group. */
  readonly offset: number;
  /** The leaf's bytes in the group record, [firstByte, lastByte]. */
  readonly firstByte: number;
  readonly lastByte: number;
}

/** The group of a tree position, and its leaf's bytes in the 8 KB group record. */
export function groupOf(position: number): GroupPlace {
  checkCount(position, "a position");
  const group = Math.floor(position / GROUP_LEAVES);
  const offset = position % GROUP_LEAVES;
  return { position, group, offset, firstByte: offset * LEAF_BYTES, lastByte: offset * LEAF_BYTES + LEAF_BYTES - 1 };
}

/** The group records of a tree of `treeSize` leaves: ⌈treeSize / 256⌉, the last one still filling unless it is full. */
export function groupCount(treeSize: number): number {
  checkCount(treeSize, "a tree's size");
  return Math.ceil(treeSize / GROUP_LEAVES);
}

/** The full groups of a tree of `treeSize` leaves: ⌊treeSize / 256⌋. */
export function fullGroups(treeSize: number): number {
  checkCount(treeSize, "a tree's size");
  return Math.floor(treeSize / GROUP_LEAVES);
}

/** Whether `group` is the one still filling in a tree of `treeSize` leaves (its root is the manifest's `openRoot`). */
export function isOpenGroup(group: number, treeSize: number): boolean {
  checkCount(group, "a group");
  return group === fullGroups(treeSize) && group < groupCount(treeSize);
}
