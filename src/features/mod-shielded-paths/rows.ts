/**
 * What `mod-shielded-paths` reads of the stored chain: the Zswap tree after each block (`core_ledger_state.states`:
 * `zswap_first_free`, its size, and `zswap_root`, its root) and the shielded outputs in chain order
 * (`core_ledger_state.events`, kind `zswap-output`: `commitment`, the 32 bytes a tree position stores, and
 * `tree_index`, the position). Both are `core-ledger-state`'s tables, its items `ledger-state` and `ledger-events`.
 *
 * Rows are selected by height, so a read whose committed height is later than the height asked gives that height's
 * rows. The submodule reads through {@link ZswapRows}, so its tests give the rows without a database.
 *
 * **A position among the rows.** No stored value maps a tree position to its block. {@link heightHolding} finds the
 * block holding a position by a binary search over the heights on the stored sizes, one read by primary key a step
 * (about 22 at 3.6 million heights); the outputs of a height range are then read by the events' primary key and cut to
 * the positions wanted.
 */

import { rootFromStored } from "../../private-sync/merkle/index.js";
import type { RowRead } from "../../private-sync/tables/module/index.js";

/** A shielded output as stored: the block it is in, its tree position and its commitment. */
export interface StoredOutput {
  readonly height: number;
  readonly position: number;
  /** The 32 bytes the position stores (its leaf is bytes 0 to 30). */
  readonly commitment: Uint8Array;
}

/** The Zswap tree after a block, as stored. */
export interface StoredTree {
  /** Its first free position. */
  readonly size: number;
  /** Its root, 32 little-endian bytes. */
  readonly root: Uint8Array;
}

/** The submodule's reads of the stored rows (see the module comment). */
export interface ZswapRows {
  /** The tree after block `height`; throws when no state of that height is stored. */
  tree(read: RowRead, height: number): Promise<StoredTree>;
  /** The shielded outputs of the blocks `from` to `to`, both included, in chain order. */
  outputs(read: RowRead, from: number, to: number): Promise<StoredOutput[]>;
}

const TREE_SQL = "SELECT zswap_first_free, zswap_root FROM core_ledger_state.states WHERE height = $1::bigint";

const OUTPUTS_SQL =
  "SELECT height, tree_index, commitment FROM core_ledger_state.events " +
  "WHERE height >= $1::bigint AND height <= $2::bigint AND kind = 'zswap-output' ORDER BY height, tx_index, event_index";

/** A `bigint` column as a number: the drivers give a string, a `bigint` or a number. */
function whole(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`mod-shielded-paths: ${what} is ${String(value)}, not a whole number`);
  return n;
}

/** A `bytea` column as its own bytes. */
function bytes(value: unknown, what: string): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new TypeError(`mod-shielded-paths: ${what} is not bytes`);
  return Uint8Array.from(value);
}

/** The rows as `core-ledger-state` stores them. */
export const STORED_ZSWAP_ROWS: ZswapRows = Object.freeze({
  async tree(read: RowRead, height: number): Promise<StoredTree> {
    const [row] = await read.query(TREE_SQL, [height]);
    if (row === undefined) throw new Error(`mod-shielded-paths: no ledger state is stored for height ${height}`);
    return { size: whole(row.zswap_first_free, `zswap_first_free at ${height}`), root: rootFromStored(bytes(row.zswap_root, `zswap_root at ${height}`)) };
  },
  async outputs(read: RowRead, from: number, to: number): Promise<StoredOutput[]> {
    if (to < from) return [];
    const rows = await read.query(OUTPUTS_SQL, [from, to]);
    return rows.map((row) => {
      const height = whole(row.height, "a zswap output's height");
      const commitment = bytes(row.commitment, `a zswap output's commitment at ${height}`);
      if (commitment.length !== 32) throw new RangeError(`mod-shielded-paths: a zswap output's commitment at ${height} has ${commitment.length} bytes, not 32`);
      return { height, position: whole(row.tree_index, `a zswap output's tree index at ${height}`), commitment };
    });
  },
});

/**
 * The first height in [`low`, `high`] after whose block the tree holds `position`: the block holding it. `low` is a
 * height known not to be past it. Throws when the tree at `high` does not hold the position.
 */
export async function heightHolding(rows: ZswapRows, read: RowRead, position: number, low: number, high: number): Promise<number> {
  if ((await rows.tree(read, high)).size <= position) throw new RangeError(`mod-shielded-paths: the tree at height ${high} does not hold position ${position}`);
  let lo = low;
  let hi = high;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await rows.tree(read, mid)).size > position) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * The commitments of positions [`first`, `end`) as at `height` (the tree at `height` must hold them), each checked to
 * be the next position, and the height of the block holding the last: `low` is a height known not to be past the
 * block holding `first`.
 */
export async function commitmentsOf(
  rows: ZswapRows,
  read: RowRead,
  range: { readonly first: number; readonly end: number; readonly height: number; readonly low?: number },
): Promise<{ readonly commitments: Uint8Array[]; readonly last: number }> {
  const { first, end, height } = range;
  if (end <= first) return { commitments: [], last: range.low ?? 0 };
  const from = await heightHolding(rows, read, first, range.low ?? 0, height);
  const to = await heightHolding(rows, read, end - 1, from, height);
  const commitments: Uint8Array[] = [];
  for (const output of await rows.outputs(read, from, to)) {
    if (output.position < first || output.position >= end) continue;
    const want = first + commitments.length;
    if (output.position !== want) {
      throw new Error(`mod-shielded-paths: the stored outputs give position ${output.position} at height ${output.height}, where position ${want} comes next`);
    }
    commitments.push(output.commitment);
  }
  if (commitments.length !== end - first) {
    throw new Error(`mod-shielded-paths: the stored outputs of heights ${from} to ${to} give ${commitments.length} of positions [${first}, ${end}), not ${end - first}`);
  }
  return { commitments, last: to };
}
