/**
 * The cells one chain block writes into a name's tables, and the column blocks it changes: a pure function of the
 * name's layout now and the block's changes.
 *
 * - Every appended record, leaf or nullifier and every rewrite becomes runs of cells (`../cells.ts`), grouped per
 *   table and column block, each block's runs in order (appends first, then rewrites).
 * - Every table of a name serves the same blocks: those holding records in its fullest table (for `nullifiers`, the
 *   blocks its fullest bucket fills). When that count grows, every table serves the new blocks, compiled with their
 *   runs or as zeros, so a call's answers stay one length.
 * - A block changed is a block with runs or a block newly served. A table that received nothing has no work.
 * - When the allocation does not hold the block's records (a table's records, or a bucket, past its capacity), the
 *   plan says so (`full`): the name needs a new layout before that height.
 */

import { type CellRun, joinedRuns, leafRuns, nullifierRun, recordRuns, rewriteRuns } from "../cells.js";
import { servedBucketCols, servedCols } from "../capacity.js";
import { GROUP_LEAVES, LEAF_BYTES, placeNullifier, recordsInTable } from "../placement.js";
import { checkCount, type Profile } from "../profile.js";
import { bucketCapacity, capacityOf, recordGeometry } from "../shape.js";
import type { BlockChanges } from "./source.js";

/** How a name's records lie: by key, groups of 256 leaves by group, or nullifier buckets. */
export type NameLayout = "records" | "groups" | "buckets";

/** A name's tables as they are, as the planner reads them. */
export interface NameState {
  readonly layout: NameLayout;
  readonly recordBytes: number;
  readonly tables: number;
  readonly rows: number;
  /** Column blocks allocated in each table. */
  readonly capacity: number;
  /** Records (`records`), leaves (`groups`) or nullifiers (`buckets`). */
  readonly count: number;
  /** Column blocks served in each table. */
  readonly served: number;
  /** `buckets`: the records in bucket `bucket` of table `table`. */
  readonly load?: (table: number, bucket: number) => number;
  /** `buckets`: the fullest bucket's records. */
  readonly fullest?: number;
}

/** One column block's work: the runs written into it, in order (none for a block newly served with no record). */
export interface BlockWork {
  readonly block: number;
  readonly runs: readonly CellRun[];
}

/** One table's changed blocks, in increasing order. */
export interface TableWork {
  readonly table: number;
  readonly blocks: readonly BlockWork[];
}

/** What a chain block does to a name whose allocation holds it. */
export interface BlockPlan {
  readonly kind: "fits";
  /** Records, leaves or nullifiers after it. */
  readonly count: number;
  /** Column blocks served in each table after it. */
  readonly served: number;
  /** `buckets`: the fullest bucket after it. */
  readonly fullest?: number;
  /** `buckets`: the new load of each bucket it wrote, by `table × rows + bucket`. */
  readonly loads?: ReadonlyMap<number, number>;
  /** The tables with work, in order; a table with none is left out. */
  readonly tables: readonly TableWork[];
}

/** A chain block whose records the allocation does not hold: `count` is what the name holds after it. */
export interface FullPlan {
  readonly kind: "full";
  readonly count: number;
}

/** The group records of a tree of `leaves` leaves. */
export const groupsOfLeaves = (leaves: number): number => Math.ceil(leaves / GROUP_LEAVES);

/** The records of one table at the allocation (groups for a group table); a whole name's room is that times N. */
export function recordsPerTable(profile: Profile, state: Pick<NameState, "recordBytes" | "rows" | "capacity">): number {
  const g = recordGeometry(profile, state.recordBytes);
  return capacityOf(profile, g, { rows: state.rows, cols: state.capacity * profile.ring });
}

/**
 * Room left in a name before its allocation is full: records (`records`), groups (`groups`), or free places in the
 * fullest bucket (`buckets`). Keys are given in order, so table 0 fills first.
 */
export function roomLeft(profile: Profile, state: NameState): number {
  if (state.layout === "buckets") {
    const g = recordGeometry(profile, state.recordBytes);
    return bucketCapacity(profile, g, state.capacity * profile.ring) - (state.fullest ?? 0);
  }
  const records = state.layout === "groups" ? groupsOfLeaves(state.count) : state.count;
  return recordsPerTable(profile, state) * state.tables - records;
}

const allocationOf = (profile: Profile, state: NameState) => ({ tables: state.tables, rows: state.rows, cols: state.capacity * profile.ring });

/** The column blocks served in each table of a name of these records (never fewer than now). */
export function servedAfter(profile: Profile, state: NameState, count: number, fullest: number): number {
  const allocation = allocationOf(profile, state);
  const cols =
    state.layout === "buckets"
      ? servedBucketCols(profile, state.recordBytes, { ...allocation, bucketBits: Math.log2(state.rows) }, fullest)
      : servedCols(profile, state.recordBytes, allocation, state.layout === "groups" ? groupsOfLeaves(count) : count);
  return Math.max(state.served, cols / profile.ring);
}

/** Every run of a chain block's changes on a name, and what the name holds after it; `undefined` when it does not fit. */
function runsOf(
  profile: Profile,
  state: NameState,
  changes: BlockChanges,
): { runs: CellRun[]; count: number; fullest: number; loads: Map<number, number> } | undefined {
  const appended = changes.appended ?? [];
  const rewritten = changes.rewritten ?? [];
  const nullifiers = changes.nullifiers ?? [];
  const layout = { rows: state.rows, tables: state.tables };
  const runs: CellRun[] = [];
  let count = state.count;
  let fullest = state.fullest ?? 0;
  const loads = new Map<number, number>();
  if (state.layout === "buckets") {
    if (appended.length > 0 || rewritten.length > 0) throw new RangeError("a bucket table takes nullifiers, not records");
    const load = state.load;
    if (load === undefined) throw new RangeError("a bucket table's state gives its buckets' loads");
    const most = bucketCapacity(profile, recordGeometry(profile, state.recordBytes), state.capacity * profile.ring);
    for (const n of nullifiers) {
      const place = placeNullifier(profile, layout, n.prefix);
      const key = place.table * state.rows + place.row;
      const slot = loads.get(key) ?? load(place.table, place.row);
      if (slot >= most) return undefined;
      runs.push(nullifierRun(profile, layout, n.prefix, slot, n.record));
      loads.set(key, slot + 1);
      fullest = Math.max(fullest, slot + 1);
      count++;
    }
    return { runs, count, fullest, loads };
  }
  if (nullifiers.length > 0) throw new RangeError(`a ${state.layout} table takes no nullifiers`);
  const after = state.count + appended.length;
  const records = state.layout === "groups" ? groupsOfLeaves(after) : after;
  if (recordsInTable(records, state.tables, 0) > recordsPerTable(profile, state)) return undefined;
  for (const bytes of appended) {
    if (state.layout === "groups") {
      if (bytes.length !== LEAF_BYTES) throw new RangeError(`a leaf is ${LEAF_BYTES} bytes, got ${bytes.length}`);
      runs.push(...leafRuns(profile, layout, count, bytes));
    } else {
      runs.push(...recordRuns(profile, state.recordBytes, layout, count, bytes));
    }
    count++;
  }
  for (const r of rewritten) {
    checkCount(r.key, "a rewritten key");
    if (r.key >= count) throw new RangeError(`a rewrite of ${state.layout === "groups" ? "leaf" : "record"} ${r.key}, past the ${count} the name holds`);
    runs.push(
      ...(state.layout === "groups"
        ? leafRuns(profile, layout, r.key, r.bytes, r.offset)
        : rewriteRuns(profile, state.recordBytes, layout, r.key, r.offset, r.bytes)),
    );
  }
  return { runs, count, fullest, loads };
}

/** The work of one chain block's changes on a name: its runs per table and block, or `full`. */
export function planBlock(profile: Profile, state: NameState, changes: BlockChanges): BlockPlan | FullPlan {
  const written = runsOf(profile, state, changes);
  if (written === undefined) {
    const added = state.layout === "buckets" ? (changes.nullifiers ?? []).length : (changes.appended ?? []).length;
    return { kind: "full", count: state.count + added };
  }
  const { runs, count, fullest, loads } = written;
  const served = servedAfter(profile, state, count, fullest);
  const byTable = new Map<number, Map<number, CellRun[]>>();
  const blocksOf = (table: number): Map<number, CellRun[]> => {
    let blocks = byTable.get(table);
    if (blocks === undefined) byTable.set(table, (blocks = new Map()));
    return blocks;
  };
  for (const run of runs) {
    const blocks = blocksOf(run.table);
    const list = blocks.get(run.block);
    if (list === undefined) blocks.set(run.block, [run]);
    else list.push(run);
  }
  for (let t = 0; t < state.tables; t++) {
    for (let b = state.served; b < served; b++) {
      const blocks = blocksOf(t);
      if (!blocks.has(b)) blocks.set(b, []);
    }
  }
  const tables: TableWork[] = [...byTable.entries()]
    .sort(([a], [b]) => a - b)
    .map(([table, blocks]) => ({
      table,
      blocks: [...blocks.entries()].sort(([a], [b]) => a - b).map(([block, list]) => ({ block, runs: joinedRuns(list) })),
    }));
  return { kind: "fits", count, served, ...(state.layout === "buckets" ? { fullest, loads } : {}), tables };
}
