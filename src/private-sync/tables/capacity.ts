/**
 * Balanced tables, chunks and capacity: how many tables a name has, how much each allocates at a build, and what
 * the next record does to them.
 *
 * - **Balanced tables.** A name is one table while one shape within `maxCells` (and, for a group table,
 *   `GROUP_TABLE_MAX_BLOCKS` blocks) holds its records. Past that it gains tables: N is the fewest whose shape holds
 *   ⌈records / N⌉, and a record's table is key mod N (`./placement.ts`), so every table holds the same number of
 *   records, to one. A split gives every record its place again at key mod the new N; N never goes down. A group
 *   table, 4 groups a row, gains its second table past 131,072 groups.
 * - **Capacity.** At a build (a start, a rebuild, a split) a name's capacity is its records at that moment plus one
 *   chunk, the chunk being an option of its sync module in records (`NAMED_TABLES`: about 6 months of growth). The
 *   server allocates the shape the rule gives for that capacity, rows and columns, and keeps it until the next build.
 *   It serves only the column blocks that hold records, one more when the records reach it: `cols` in the manifest.
 * - **The next record** fits in its block, opens the next block, or finds its table full. A full table is rebuilt
 *   with a new chunk; when no shape for that capacity is allowed (past `maxCells`, or a group table past
 *   `maxRows` rows of 8 blocks), the name gains tables instead (a split).
 * - **Buckets.** The nullifier table's row is a bucket of fixed capacity, the records its columns hold. A full
 *   bucket is a full table: rebuilt with a new chunk, or split past `maxCells`, every nullifier placed again at
 *   prefix mod the new N. At a build the fullest bucket is taken as the larger of the estimate for the capacity
 *   (half again the mean) and the fullest bucket now plus its share of the chunk.
 */

import { checkCount, checkShape, type Profile, type Shape } from "./profile.js";
import {
  type BucketShape,
  bucketCapacity,
  bucketShapeFor,
  capacityOf,
  colsFor,
  estimatedFullestBucket,
  maxColsFor,
  recordGeometry,
  recordsPerBlock,
  shapeFor,
} from "./shape.js";
import { recordsInTable } from "./placement.js";

/** A name's tables: N, and the shape each table allocates (`cols` is the allocation, not the served columns). */
export interface Allocation extends Shape {
  readonly tables: number;
}

/** The nullifier name's tables, cut by `bucketBits` bits. */
export interface BucketAllocation extends Allocation, BucketShape {}

/** An allocation made at a build for `capacity` records: the records then plus one chunk. */
export interface Build extends Allocation {
  readonly capacity: number;
}

/** A bucket allocation made at a build for `capacity` records. */
export interface BucketBuild extends BucketAllocation {
  readonly capacity: number;
}

/** What the next record does. `cols` is what the name serves once it is written. */
export type NextRecord<B extends Build = Build> =
  /** It fits in a block already holding records. */
  | { readonly kind: "fits"; readonly table: number; readonly unit: number; readonly cols: number }
  /** It is the first record of its block (of its unit of S blocks). */
  | { readonly kind: "opens-block"; readonly table: number; readonly unit: number; readonly cols: number }
  /** Its table is full: the name is rebuilt with a new chunk at `build`, N unchanged. */
  | { readonly kind: "rebuild"; readonly build: B }
  /** Its table is full and the new chunk passes `maxCells`: the name gains tables, to `build.tables`. */
  | { readonly kind: "split"; readonly build: B };

/** The tables of a name, by module and name, with the record size and the default chunk the design gives them. */
export interface NamedTable {
  readonly module: "mod-shielded" | "mod-dust";
  readonly name: string;
  readonly recordBytes: number;
  /** Records by key (`records`), groups of 256 leaves (`groups`), or nullifier buckets (`buckets`). */
  readonly layout: "records" | "groups" | "buckets";
  /** About 6 months of growth, in records (groups for a group table), from Mainnet's rates. */
  readonly defaultChunk: number;
}

/**
 * The six tables of the two sync modules. A nullifier record is 36 bytes: bytes 4 to 31 of the nullifier (its first 4
 * are the public file's, its first bits the bucket), the height it was spent at and the transaction's index there.
 */
export const NAMED_TABLES: readonly NamedTable[] = Object.freeze([
  { module: "mod-shielded", name: "commitments", recordBytes: 98, layout: "records", defaultChunk: 28_000 },
  { module: "mod-shielded", name: "nullifiers", recordBytes: 36, layout: "buckets", defaultChunk: 28_000 },
  { module: "mod-shielded", name: "paths", recordBytes: 8192, layout: "groups", defaultChunk: 110 },
  { module: "mod-dust", name: "paths", recordBytes: 8192, layout: "groups", defaultChunk: 38_000 },
  { module: "mod-dust", name: "first-coins", recordBytes: 64, layout: "records", defaultChunk: 110_000 },
  { module: "mod-dust", name: "generation-paths", recordBytes: 8192, layout: "groups", defaultChunk: 420 },
] as const);

/** The named table of a module; throws for a name the module does not have. */
export function namedTable(module: string, name: string): NamedTable {
  const found = NAMED_TABLES.find((t) => t.module === module && t.name === name);
  if (found === undefined) throw new RangeError(`${module} has no table ${name}`);
  return found;
}

/**
 * No table holds more records of `recordBytes` bytes than this, whatever its shape: the records of 2^30 cells of
 * whole units, and for a group table those of `maxRows` rows of `GROUP_TABLE_MAX_BLOCKS` blocks (131,072 groups).
 */
export function mostRecordsPerTable(profile: Profile, recordBytes: number): number {
  const g = recordGeometry(profile, recordBytes);
  const unitCols = g.blocksPerRecord * profile.ring;
  const byCells = Math.floor((profile.maxCells / unitCols) * g.recordsPerRow);
  const byWidth = profile.maxRows * Math.floor(maxColsFor(profile, g) / unitCols) * g.recordsPerRow;
  return Math.min(byCells, byWidth);
}

/**
 * The fewest tables, at least `atLeast`, whose shape holds ⌈records / N⌉ records, and that shape: a name of `records`
 * records with no room to spare.
 */
export function tablesFor(profile: Profile, recordBytes: number, records: number, atLeast = 1): Allocation {
  checkCount(records, "records");
  checkCount(atLeast, "tables", 1);
  for (let tables = Math.max(atLeast, Math.ceil(records / mostRecordsPerTable(profile, recordBytes))); ; tables++) {
    const shape = shapeFor(profile, recordBytes, Math.ceil(records / tables));
    if (shape !== undefined) return { tables, ...shape };
  }
}

/**
 * The fewest tables of the nullifier name, at least `atLeast`, whose bucket shape holds `fullest(tables, bits)`, the
 * fullest bucket of a table when the name has `tables` tables cut by `bits` bits.
 */
export function bucketTablesFor(
  profile: Profile,
  recordBytes: number,
  fullest: (tables: number, bits: number) => number,
  atLeast = 1,
  most = 1 << 20,
): BucketAllocation {
  checkCount(atLeast, "tables", 1);
  for (let tables = atLeast; tables <= most; tables++) {
    const shape = bucketShapeFor(profile, recordBytes, (bits) => fullest(tables, bits));
    if (shape !== undefined) return { tables, ...shape };
  }
  throw new RangeError(`no ${most} tables or fewer hold the fullest bucket`);
}

function checkChunk(chunk: number): void {
  checkCount(chunk, "a chunk", 1);
}

/** The allocation at a build: capacity = `entries` + `chunk`, at least the `tables` the name has. */
export function planBuild(
  profile: Profile,
  recordBytes: number,
  at: { readonly entries: number; readonly chunk: number; readonly tables?: number },
): Build {
  checkCount(at.entries, "entries");
  checkChunk(at.chunk);
  const capacity = at.entries + at.chunk;
  return { ...tablesFor(profile, recordBytes, capacity, at.tables ?? 1), capacity };
}

/**
 * The nullifier name's allocation at a build: capacity = `entries` + `chunk`. Each cut's fullest bucket is the
 * estimate for the capacity, or, when `fullest(tables, bits)` gives the buckets' loads now, that plus the bucket's
 * share of the chunk if it is more.
 */
export function planBucketBuild(
  profile: Profile,
  recordBytes: number,
  at: {
    readonly entries: number;
    readonly chunk: number;
    readonly tables?: number;
    readonly fullest?: (tables: number, bits: number) => number;
  },
): BucketBuild {
  checkCount(at.entries, "entries");
  checkChunk(at.chunk);
  const capacity = at.entries + at.chunk;
  const { fullest } = at;
  const load = (tables: number, bits: number): number => {
    const estimate = estimatedFullestBucket(Math.ceil(capacity / tables), bits);
    if (fullest === undefined) return estimate;
    const now = fullest(tables, bits);
    checkCount(now, "a bucket's load");
    return Math.max(estimate, now + Math.ceil(at.chunk / (tables * 2 ** bits)));
  };
  return { ...bucketTablesFor(profile, recordBytes, load, at.tables ?? 1, Math.max(at.tables ?? 1, capacity)), capacity };
}

function checkAllocation(profile: Profile, allocation: Allocation): void {
  checkShape(profile, allocation);
  checkCount(allocation.tables, "tables", 1);
}

/**
 * The columns a name of `entries` records serves: the blocks holding records in its fullest table (table 0), at
 * least one unit. Throws when the allocation does not hold them, or is wider than a table of these records may be.
 */
export function servedCols(profile: Profile, recordBytes: number, allocation: Allocation, entries: number): number {
  checkAllocation(profile, allocation);
  const g = recordGeometry(profile, recordBytes);
  const maxCols = maxColsFor(profile, g);
  if (allocation.cols > maxCols) {
    throw new RangeError(`a table of ${recordBytes}-byte records is at most ${maxCols} columns wide, got ${allocation.rows} × ${allocation.cols}`);
  }
  const records = recordsInTable(entries, allocation.tables, 0);
  const cols = colsFor(profile, g, allocation.rows, records);
  if (cols > allocation.cols) throw new RangeError(`${entries} records do not fit ${allocation.tables} tables of ${allocation.rows} × ${allocation.cols}`);
  return cols;
}

/** The columns the nullifier name serves: the blocks its fullest bucket fills, at least one. */
export function servedBucketCols(profile: Profile, recordBytes: number, allocation: BucketAllocation, fullestLoad: number): number {
  checkBucketAllocation(profile, allocation);
  checkCount(fullestLoad, "the fullest bucket's load");
  const g = recordGeometry(profile, recordBytes);
  const cols = Math.max(1, Math.ceil(fullestLoad / g.recordsPerRow)) * g.blocksPerRecord * profile.ring;
  if (cols > allocation.cols) throw new RangeError(`a bucket of ${fullestLoad} records does not fit ${allocation.cols} columns`);
  return cols;
}

/**
 * What the next record of a name does, its key being `entries` (records are appended by key): it fits, it opens a
 * block, or its table is full and the name is rebuilt with a new `chunk` or split.
 */
export function nextRecord(
  profile: Profile,
  recordBytes: number,
  at: { readonly entries: number; readonly chunk: number; readonly allocation: Allocation },
): NextRecord {
  const { entries, chunk, allocation } = at;
  checkChunk(chunk);
  const g = recordGeometry(profile, recordBytes);
  const perTable = capacityOf(profile, g, allocation);
  servedCols(profile, recordBytes, allocation, entries);
  const table = entries % allocation.tables;
  const index = Math.floor(entries / allocation.tables);
  if (index >= perTable) {
    const build = planBuild(profile, recordBytes, { entries, chunk, tables: allocation.tables });
    return build.tables > allocation.tables ? { kind: "split", build } : { kind: "rebuild", build };
  }
  const p = recordsPerBlock(g, allocation.rows);
  const unit = Math.floor(index / p);
  const cols = servedCols(profile, recordBytes, allocation, entries + 1);
  return { kind: index % p === 0 ? "opens-block" : "fits", table, unit, cols };
}

function checkBucketAllocation(profile: Profile, allocation: BucketAllocation): void {
  checkAllocation(profile, allocation);
  if (allocation.rows !== 2 ** allocation.bucketBits) throw new RangeError(`${allocation.rows} rows are not 2^${allocation.bucketBits} buckets`);
}

/**
 * What the next nullifier does: `prefix` its 4-byte prefix, `bucketLoad` the records in its bucket now,
 * `fullestLoad` the fullest bucket of the name now, and `fullest(tables, bits)` the fullest bucket at any cut, for a
 * rebuild (the server has every prefix). A full bucket is a full table: rebuilt with a new chunk, or split.
 */
export function nextNullifier(
  profile: Profile,
  recordBytes: number,
  at: {
    readonly entries: number;
    readonly chunk: number;
    readonly allocation: BucketAllocation;
    readonly prefix: number;
    readonly bucketLoad: number;
    readonly fullestLoad: number;
    readonly fullest: (tables: number, bits: number) => number;
  },
): NextRecord<BucketBuild> {
  const { allocation, bucketLoad, fullestLoad } = at;
  checkBucketAllocation(profile, allocation);
  checkChunk(at.chunk);
  checkCount(bucketLoad, "a bucket's load");
  if (bucketLoad > fullestLoad) throw new RangeError(`a bucket of ${bucketLoad} records is fuller than the fullest, ${fullestLoad}`);
  if (!Number.isSafeInteger(at.prefix) || at.prefix < 0 || at.prefix > 0xffff_ffff) throw new RangeError(`a prefix is a 32-bit unsigned integer, got ${at.prefix}`);
  const g = recordGeometry(profile, recordBytes);
  servedBucketCols(profile, recordBytes, allocation, fullestLoad);
  if (bucketLoad >= bucketCapacity(profile, g, allocation.cols)) {
    const build = planBucketBuild(profile, recordBytes, { entries: at.entries, chunk: at.chunk, tables: allocation.tables, fullest: at.fullest });
    return build.tables > allocation.tables ? { kind: "split", build } : { kind: "rebuild", build };
  }
  const table = at.prefix % allocation.tables;
  const unit = Math.floor(bucketLoad / g.recordsPerRow);
  const cols = servedBucketCols(profile, recordBytes, allocation, Math.max(fullestLoad, bucketLoad + 1));
  const opens = bucketLoad === fullestLoad && bucketLoad % g.recordsPerRow === 0;
  return { kind: opens ? "opens-block" : "fits", table, unit, cols };
}
