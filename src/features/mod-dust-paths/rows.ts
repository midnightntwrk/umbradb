/**
 * What `mod-dust-paths` reads of the stored chain: the Dust commitment tree after each block
 * (`core_ledger_state.states`: `dust_commitment_first_free`, its size, and `dust_commitment_root`, its root) and the
 * commitments it holds, from two tables: each first coin's (`core_dust_generations.first_coins`) and each Dust spend's
 * new coin's (`core_dust_spends.spends`), both with `commitment`, the 32 bytes the position stores, and
 * `commitment_index`, the position. A block's commitments are the rows of both tables at its height, in position order.
 *
 * They are given to the module library's path builder as its {@link TreeRows}, which finds a position's block by the
 * stored sizes, from the ledger era's first block; the states are read by primary key and the commitments of a height
 * range by each table's primary key. A position held by two rows is thrown; a missing one the builder finds (the next
 * position is not the one the rows give).
 */

import { rootFromStored } from "../../private-sync/merkle/index.js";
import type { RowRead, StoredOutput, StoredTree, TreeRows } from "../../private-sync/tables/module/index.js";

const TREE_SQL = "SELECT dust_commitment_first_free, dust_commitment_root FROM core_ledger_state.states WHERE height = $1::bigint";

const COMMITMENTS_SQL =
  "SELECT height, commitment_index, commitment FROM core_dust_generations.first_coins WHERE height >= $1::bigint AND height <= $2::bigint " +
  "UNION ALL " +
  "SELECT height, commitment_index, commitment FROM core_dust_spends.spends WHERE height >= $1::bigint AND height <= $2::bigint " +
  "ORDER BY height, commitment_index";

/** A `bigint` column as a number: the drivers give a string, a `bigint` or a number. */
function whole(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`mod-dust-paths: ${what} is ${String(value)}, not a whole number`);
  return n;
}

/** A `bytea` column as its own bytes. */
function bytes(value: unknown, what: string): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new TypeError(`mod-dust-paths: ${what} is not bytes`);
  return Uint8Array.from(value);
}

/** The Dust commitment tree's rows as `core-ledger-state`, `core-dust-generations` and `core-dust-spends` store them. */
export const STORED_DUST_COMMITMENT_ROWS: TreeRows = Object.freeze({
  async tree(read: RowRead, height: number): Promise<StoredTree> {
    const [row] = await read.query(TREE_SQL, [height]);
    if (row === undefined) throw new Error(`mod-dust-paths: no ledger state is stored for height ${height}`);
    return {
      size: whole(row.dust_commitment_first_free, `dust_commitment_first_free at ${height}`),
      root: rootFromStored(bytes(row.dust_commitment_root, `dust_commitment_root at ${height}`)),
    };
  },
  async outputs(read: RowRead, from: number, to: number): Promise<StoredOutput[]> {
    if (to < from) return [];
    const rows = await read.query(COMMITMENTS_SQL, [from, to]);
    const held = new Map<number, number>();
    return rows.map((row) => {
      const height = whole(row.height, "a Dust commitment's height");
      const position = whole(row.commitment_index, `a Dust commitment's position at ${height}`);
      const commitment = bytes(row.commitment, `a Dust commitment at ${height}`);
      if (commitment.length !== 32) throw new RangeError(`mod-dust-paths: a Dust commitment at ${height} has ${commitment.length} bytes, not 32`);
      const other = held.get(position);
      if (other !== undefined) throw new Error(`mod-dust-paths: position ${position} is held by two stored rows, at heights ${other} and ${height}`);
      held.set(position, height);
      return { height, position, commitment };
    });
  },
});
