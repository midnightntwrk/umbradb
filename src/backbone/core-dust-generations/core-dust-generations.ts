/**
 * The core module `core-dust-generations`: every Dust first coin (`dust-initial-utxo`) and generation update
 * (`dust-generation-dtime-update`) of ledger 9 or later, as values. Each first coin is a Night output's first Dust coin
 * and comes with the generation record the same event appends to the generation tree, at the same index as the coin's
 * record; an update rewrites a record in place when its Night is spent. So these rows hold the generation tree, its
 * leaves and the records behind them, and the first coins a wallet finds its own among. No reader decodes ledger
 * bytes: the ledger adapter reads the values from the event with the block's own package (`LedgerEvent.dust`),
 * computing the two the event does not carry (a first coin's commitment, its record's leaf), and `core-ledger-state`
 * puts them in its `ledger-events` item.
 *
 * It requires `ledger-events`, so it is off by default and cannot start mid-chain (`core-ledger-state` cannot). A block
 * of ledger 8 has no row: the fork to ledger 9 wiped the Dust state (`../dust-events.ts`). Each stored first coin's
 * generation index is checked against what `core-ledger-state` extracted of the same event.
 *
 * **At `on-compute`** it puts the `block` item `dust-generations` ({@link DustGenerations}: the block's first coins and
 * updates, each in emission order, frozen), read with {@link dustGenerationsItemOf}. **At `on-db-write`** it writes each
 * list in one statement. **The tables** and the statements are in `./sql.ts`.
 *
 * The declaration ({@link CORE_DUST_GENERATIONS}) is a constant built over its rule. A negative control's build
 * composes its own with {@link coreDustGenerations}.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { BlockWriteHandle } from "../../db/api.js";
import type { DustFirstCoin, DustGenerationUpdate } from "../../ledger/types.js";
import { type BlockContext, type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import { LEDGER_EVENTS_ITEM } from "../core-ledger-state/core-ledger-state.js";
import { type DustRow, dustRowsOf } from "../dust-events.js";
import { DUST_GENERATIONS_MIGRATIONS, insertFirstCoinRows, insertUpdateRows } from "./sql.js";

/** The module's id. */
export const CORE_DUST_GENERATIONS_ID = "core-dust-generations";

/** The `block` (and `table`) item it provides. */
export const DUST_GENERATIONS_ITEM = "dust-generations";

/** A block's first coins and generation updates, as the module stores them (each with where its event is). */
export interface DustGenerations {
  readonly firstCoins: readonly DustRow<DustFirstCoin>[];
  readonly updates: readonly DustRow<DustGenerationUpdate>[];
}

/** Block `b`'s first coins and updates (see the module comment). */
export function dustGenerationsOf(b: BlockContext): DustGenerations {
  const rows = dustRowsOf(b, CORE_DUST_GENERATIONS_ID, ["first-coin", "generation-update"]);
  return {
    firstCoins: rows.filter((row): row is DustRow<DustFirstCoin> => row.kind === "first-coin"),
    updates: rows.filter((row): row is DustRow<DustGenerationUpdate> => row.kind === "generation-update"),
  };
}

/** The `dust-generations` item of `b`; throws a `TypeError` when it has none. */
export function dustGenerationsItemOf(b: BlockContext): DustGenerations {
  const item = b.items.get(DUST_GENERATIONS_ITEM) as Partial<DustGenerations> | undefined;
  if (!Array.isArray(item?.firstCoins) || !Array.isArray(item?.updates)) {
    throw new TypeError(
      `the block at height ${b.height} has no dust-generations item: ${CORE_DUST_GENERATIONS_ID} puts it at on-compute`,
    );
  }
  return item as DustGenerations;
}

/** Writes `generations`, block `height`'s: each list in one statement, none for an empty one. */
export async function writeGenerationRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  generations: DustGenerations,
): Promise<void> {
  if (generations.firstCoins.length > 0) await insertFirstCoinRows(w, height, generations.firstCoins);
  if (generations.updates.length > 0) await insertUpdateRows(w, height, generations.updates);
}

/** The rule a negative control may replace (see the module comment). */
export interface CoreDustGenerationsOptions {
  /** The block's rows: {@link dustGenerationsOf}. */
  readonly rowsOf?: (b: BlockContext) => DustGenerations;
}

/**
 * `core-dust-generations` with `options`' rule (see the module comment): a core module that requires `ledger-events`
 * and `ledger-version`, provides `dust-generations` and cannot start mid-chain.
 */
export function coreDustGenerations(options: CoreDustGenerationsOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: CORE_DUST_GENERATIONS_ID,
    version: UMBRADB_VERSION,
    side: "public",
    requires: [LEDGER_EVENTS_ITEM, "ledger-version"],
    provides: [
      {
        name: DUST_GENERATIONS_ITEM,
        lifetimes: ["block", "table"],
        table: { schema: "core_dust_generations", tables: ["first_coins", "updates"], kind: "append-only" },
      },
    ],
    startsMidChain: false,
    configSchema: z.object({}),
    migrations: DUST_GENERATIONS_MIGRATIONS.map(({ id, sql }) => ({ id, sql })),
    points: {
      async "on-compute"(_p, b, _read, out) {
        const { firstCoins, updates } = (options.rowsOf ?? dustGenerationsOf)(b);
        out.put(DUST_GENERATIONS_ITEM, Object.freeze({ firstCoins: Object.freeze([...firstCoins]), updates: Object.freeze([...updates]) }));
      },
      async "on-db-write"(_p, b, w) {
        await writeGenerationRows(w, b.height, dustGenerationsItemOf(b));
      },
    },
  });
}

/** `core-dust-generations` (see the module comment). */
export const CORE_DUST_GENERATIONS = coreDustGenerations();
