/**
 * The shape rule: the rows and columns of a table that holds a number of records, column block first.
 *
 * - **Records.** A record of B bytes takes E = ⌈B / `cellBytes`⌉ cells side by side in one row, and spans S =
 *   ⌈E / `ring`⌉ column blocks: 1 for every record but the groups of 256 commitments (E = 4,096, S = 2). A row of a
 *   block holds ⌊`ring` / E⌋ records when S = 1, and one record per S blocks otherwise; no record crosses the edge
 *   of a block it does not fill. With `rows` rows a block (a unit of S blocks) holds P = `rows` × that many.
 * - **Column block first.** Records fill one block, row by row, before the next block starts, so a table of n
 *   records has ⌈n / P⌉ units of S blocks, at least one, and a new record changes one block.
 * - **The rule.** Among the row counts the profile allows (multiples of `ring` up to `maxRows`), the shape whose
 *   columns hold the records and whose request plus answer is fewest bytes, at most `maxCells` cells. Ties go to
 *   fewer cells, then to fewer rows. No shape past `maxCells`: the name then gains a table (`./capacity.ts`).
 * - **Buckets** (the nullifier table): row j is bucket j, the records whose key's first bits are j, so the rows are
 *   2^bits with bits from log2(`ring`) to log2(`maxRows`) (11 to 15). A row holds the fullest bucket's load; bits
 *   and columns come from the same rule, from the fullest bucket at each cut.
 */

import { checkCount, exchangeBytes, type Profile, type Shape } from "./profile.js";

/** How a record of some size lies in a table. */
export interface RecordGeometry {
  readonly recordBytes: number;
  /** E: the cells of one record. */
  readonly cellsPerRecord: number;
  /** S: the column blocks one record spans. */
  readonly blocksPerRecord: number;
  /** Records side by side in a row of one block, or 1 per S blocks when S > 1. */
  readonly recordsPerRow: number;
}

/** A shape of the nullifier table: `rows` = 2^`bucketBits` buckets. */
export interface BucketShape extends Shape {
  readonly bucketBits: number;
}

/** E, S and the records a row holds, for records of `recordBytes` bytes. */
export function recordGeometry(profile: Profile, recordBytes: number): RecordGeometry {
  checkCount(recordBytes, "a record's size", 1);
  const cellsPerRecord = Math.ceil(recordBytes / profile.cellBytes);
  const blocksPerRecord = Math.ceil(cellsPerRecord / profile.ring);
  if (profile.ring * blocksPerRecord * profile.ring > profile.maxCells) {
    throw new RangeError(`a record of ${recordBytes} bytes is larger than one table of ${profile.maxCells} cells`);
  }
  const recordsPerRow = blocksPerRecord === 1 ? Math.floor(profile.ring / cellsPerRecord) : 1;
  return { recordBytes, cellsPerRecord, blocksPerRecord, recordsPerRow };
}

/** P: the records one block holds at `rows` rows (one unit of S blocks when a record spans several). */
export function recordsPerBlock(geometry: RecordGeometry, rows: number): number {
  return rows * geometry.recordsPerRow;
}

/** The columns of `records` records at `rows` rows, column block first: whole units of S blocks, at least one. */
export function colsFor(profile: Profile, geometry: RecordGeometry, rows: number, records: number): number {
  checkCount(records, "records");
  return Math.max(1, Math.ceil(records / recordsPerBlock(geometry, rows))) * geometry.blocksPerRecord * profile.ring;
}

/** The whole units of S blocks in `cols` columns. */
export function unitsOf(profile: Profile, geometry: RecordGeometry, cols: number): number {
  return Math.floor(cols / (geometry.blocksPerRecord * profile.ring));
}

/** The records a table of `shape` holds, column block first. */
export function capacityOf(profile: Profile, geometry: RecordGeometry, shape: Shape): number {
  return unitsOf(profile, geometry, shape.cols) * recordsPerBlock(geometry, shape.rows);
}

/** The smallest table of records of `recordBytes` bytes: `ring` rows, one unit of S blocks. */
export function smallestShape(profile: Profile, recordBytes: number): Shape {
  const geometry = recordGeometry(profile, recordBytes);
  return { rows: profile.ring, cols: geometry.blocksPerRecord * profile.ring };
}

/** The cheapest by the rule: fewest request plus answer bytes, then fewest cells; the first of equals. */
function cheapest<T extends Shape>(profile: Profile, candidates: Iterable<T>): T | undefined {
  let best: T | undefined;
  let bestCost = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    const cost = exchangeBytes(profile, c);
    if (best === undefined || cost < bestCost || (cost === bestCost && c.rows * c.cols < best.rows * best.cols)) {
      best = c;
      bestCost = cost;
    }
  }
  return best;
}

function* positional(profile: Profile, geometry: RecordGeometry, records: number): Generator<Shape> {
  for (let rows = profile.ring; rows <= profile.maxRows; rows += profile.ring) {
    const cols = colsFor(profile, geometry, rows, records);
    if (rows * cols <= profile.maxCells) yield { rows, cols };
  }
}

/**
 * The shape of one table of `records` records of `recordBytes` bytes, by the rule; `undefined` when no shape within
 * `maxCells` holds them.
 */
export function shapeFor(profile: Profile, recordBytes: number, records: number): Shape | undefined {
  checkCount(records, "records");
  return cheapest(profile, positional(profile, recordGeometry(profile, recordBytes), records));
}

/** The bucket bits a table may be cut by: at least `ring` rows, at most `maxRows`. */
export function bucketBitsRange(profile: Profile): { readonly min: number; readonly max: number } {
  return { min: Math.ceil(Math.log2(profile.ring)), max: Math.floor(Math.log2(profile.maxRows)) };
}

/** The records one bucket (a row) holds in `cols` columns. */
export function bucketCapacity(profile: Profile, geometry: RecordGeometry, cols: number): number {
  return unitsOf(profile, geometry, cols) * geometry.recordsPerRow;
}

/**
 * The fullest bucket of `records` records cut by `bits` bits, estimated as half again the mean (the proof of
 * concept's estimate, which the design's sizes use) for a table whose entries are not known yet.
 */
export function estimatedFullestBucket(records: number, bits: number): number {
  checkCount(records, "records");
  return Math.ceil((1.5 * records) / 2 ** bits);
}

function* buckets(profile: Profile, geometry: RecordGeometry, fullest: (bits: number) => number): Generator<BucketShape> {
  const { min, max } = bucketBitsRange(profile);
  for (let bits = min; bits <= max; bits++) {
    const rows = 2 ** bits;
    const load = fullest(bits);
    checkCount(load, "a bucket's load");
    const cols = Math.max(1, Math.ceil(load / geometry.recordsPerRow)) * geometry.blocksPerRecord * profile.ring;
    if (rows * cols <= profile.maxCells) yield { bucketBits: bits, rows, cols };
  }
}

/**
 * The nullifier table's shape: its bucket bits and columns by the rule, from `fullest(bits)`, the fullest bucket when
 * the keys are cut by `bits` bits (the real loads, or `estimatedFullestBucket`); `undefined` when no shape within
 * `maxCells` holds it.
 */
export function bucketShapeFor(profile: Profile, recordBytes: number, fullest: (bits: number) => number): BucketShape | undefined {
  return cheapest(profile, buckets(profile, recordGeometry(profile, recordBytes), fullest));
}
