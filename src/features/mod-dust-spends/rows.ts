/**
 * What `mod-dust-spends` reads of the core: the stored Dust spends (`core_dust_spends.spends`, the item `dust-spends`)
 * and the two Dust tree counts after a block (`core_ledger_state.states`, the item `ledger-state`). Every read selects
 * rows by height, so a read whose committed height is later gives the heights asked, and none below the ledger era's
 * first block is asked.
 *
 * **The spends of the era up to a block** are the Dust commitment tree's size less the generation tree's after it:
 * first coins and spends share the commitment tree's positions, only first coins append to the generation tree, and
 * both trees start from empty at the era's first block (`docs/private-sync/dust/events.md`). The state of the block
 * before the era holds the earlier era's counts, so the count before the era's first block is 0, never read.
 */

import { SPENDS_TABLE } from "../../backbone/core-dust-spends/sql.js";
import { STATES_TABLE } from "../../backbone/core-ledger-state/sql.js";
import { DUST_NULLIFIER_BYTES, type SpendFileEntry, spendEntryOf } from "../../private-sync/tables/index.js";
import type { RowRead } from "../../private-sync/tables/module/index.js";

/** The spends of the blocks `$1` to `$2`, in chain order (the table's key). */
export const SPENDS_SQL = `SELECT height, nullifier, declared_time, fee, commitment_index FROM ${SPENDS_TABLE}
  WHERE height >= $1::bigint AND height <= $2::bigint
  ORDER BY height, tx_index, event_index`;

/** The spends of the era up to and with block `$1`: the commitment tree's size less the generation tree's. */
export const SPEND_COUNT_SQL = `SELECT dust_commitment_first_free - dust_generation_first_free AS spends FROM ${STATES_TABLE}
  WHERE height = $1::bigint`;

/** A stored spend, as the file takes it. */
export interface StoredSpend {
  readonly height: number;
  readonly entry: SpendFileEntry;
}

/** A whole number a row holds (`bigint`, a number, or the decimal text of a `numeric`). */
function wholeOf(value: unknown, what: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return BigInt(value);
  throw new TypeError(`${what} is not a whole number: ${String(value)}`);
}

/** The stored spends of the blocks `from` to `to`, in chain order, each as its entry of the file. */
export async function spendsBetween(read: RowRead, from: number, to: number): Promise<StoredSpend[]> {
  const rows = await read.query(SPENDS_SQL, [from, to]);
  return rows.map((row) => {
    const height = Number(wholeOf(row.height, "a stored spend's height"));
    const at = `the stored spend at height ${height}`;
    const nullifier = row.nullifier;
    if (!(nullifier instanceof Uint8Array) || nullifier.length !== DUST_NULLIFIER_BYTES) throw new TypeError(`${at} has no nullifier of ${DUST_NULLIFIER_BYTES} bytes`);
    const entry = spendEntryOf(nullifier, wholeOf(row.declared_time, `${at}'s declared time`), wholeOf(row.fee, `${at}'s fee`), wholeOf(row.commitment_index, `${at}'s position`));
    return { height, entry };
  });
}

/** The spends of the era beginning at `first` up to and with block `height`; throws when no state of it is stored. */
export async function spendsAfter(read: RowRead, first: number, height: number): Promise<number> {
  if (height < first) return 0;
  const [row] = await read.query(SPEND_COUNT_SQL, [height]);
  if (row === undefined) throw new Error(`no ledger state of height ${height} is stored`);
  const count = wholeOf(row.spends, `the spends after height ${height}`);
  if (count < 0n) throw new Error(`the stored Dust trees after height ${height} give ${count} spends`);
  return Number(count);
}

/** The spends of the era beginning at `first` before block `height`: 0 at the era's first block. */
export function spendsBefore(read: RowRead, first: number, height: number): Promise<number> {
  return height <= first ? Promise.resolve(0) : spendsAfter(read, first, height - 1);
}
