/**
 * What `mod-shielded-outputs` reads of the core: the stored shielded outputs (`zswap-output` rows of
 * `core_ledger_state.events`, the item `ledger-events`: commitment, tree position, evidence and ciphertext) and the
 * Zswap tree's size after a block (`zswap_first_free` of `core_ledger_state.states`, the item `ledger-state`). Every
 * read selects rows by height, so a read whose committed height is later than the height asked gives that height's rows.
 *
 * **A position among the rows.** No stored value maps a tree position to its block, and the events table has no index
 * on `tree_index`. {@link heightHolding} finds the block holding a position by a binary search over the heights on the
 * stored sizes, one read by primary key a step (about 22 at 3.6 million heights); the outputs of a height range are
 * then read by the events' primary key, which starts with the height, and cut to the positions wanted.
 */

import { EVENTS_TABLE, STATES_TABLE } from "../../backbone/core-ledger-state/sql.js";
import { OUTPUT_CIPHERTEXT_BYTES, OUTPUT_COMMITMENT_BYTES } from "../../private-sync/tables/index.js";
import type { RowRead } from "../../private-sync/tables/module/index.js";

/** The outputs of the blocks `$1` to `$2`, in chain order: what a read record takes of each. */
const OUTPUTS_SQL = `SELECT height, tree_index, commitment, evidence, ciphertext FROM ${EVENTS_TABLE}
  WHERE kind = 'zswap-output' AND height >= $1::bigint AND height <= $2::bigint
  ORDER BY height, tx_index, event_index`;

/** The Zswap tree's size after block `$1`: the tree position of the next output. */
const FIRST_FREE_SQL = `SELECT zswap_first_free FROM ${STATES_TABLE} WHERE height = $1::bigint`;

/** A stored shielded output, as its read record takes it. */
export interface StoredOutput {
  readonly height: number;
  /** Its tree position. */
  readonly position: number;
  /** Its 32-byte commitment. */
  readonly commitment: Uint8Array;
  /** Its 224-byte ciphertext; null when its evidence is not a ciphertext (`none`, `public`). */
  readonly ciphertext: Uint8Array | null;
}

/** A `bigint` column as a number: the drivers give a string, a `bigint` or a number. */
function whole(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`mod-shielded-outputs: ${what} is ${String(value)}, not a whole number`);
  return n;
}

/** A `bytea` column of `length` bytes, as its own bytes. */
function bytesOf(value: unknown, length: number, what: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new TypeError(`mod-shielded-outputs: ${what} is not ${length} bytes`);
  }
  return Uint8Array.from(value);
}

/** The stored outputs of the blocks `from` to `to`, both included, in chain order. */
export async function outputsBetween(read: RowRead, from: number, to: number): Promise<StoredOutput[]> {
  if (to < from) return [];
  const rows = await read.query(OUTPUTS_SQL, [from, to]);
  return rows.map((row) => {
    const height = whole(row.height, "a shielded output's height");
    const position = whole(row.tree_index, `a shielded output's tree position at height ${height}`);
    const at = `the shielded output at height ${height}, position ${position}`;
    return {
      height,
      position,
      commitment: bytesOf(row.commitment, OUTPUT_COMMITMENT_BYTES, `the commitment of ${at}`),
      ciphertext: row.evidence === "ciphertext" ? bytesOf(row.ciphertext, OUTPUT_CIPHERTEXT_BYTES, `the ciphertext of ${at}`) : null,
    };
  });
}

/** The Zswap tree's size after block `height`; throws when no state of that height is stored. */
export async function treeSizeAfter(read: RowRead, height: number): Promise<number> {
  const [row] = await read.query(FIRST_FREE_SQL, [height]);
  if (row === undefined) throw new Error(`mod-shielded-outputs: no ledger state of height ${height} is stored`);
  return whole(row.zswap_first_free, `zswap_first_free at height ${height}`);
}

/** The outputs before block `height`: the tree's size after the block before it, 0 for the genesis block. */
export async function outputsBefore(read: RowRead, height: number): Promise<number> {
  return height === 0 ? 0 : treeSizeAfter(read, height - 1);
}

/**
 * The block holding tree position `position`: the first height in [`low`, `high`] after which the tree holds it. `low`
 * is a height known not to be past that block, and the tree after `high` must hold the position.
 */
export async function heightHolding(read: RowRead, position: number, low: number, high: number): Promise<number> {
  let lo = low;
  let hi = high;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await treeSizeAfter(read, mid)) > position) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}
