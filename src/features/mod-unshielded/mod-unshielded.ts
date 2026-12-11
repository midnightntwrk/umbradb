/**
 * The `mod-unshielded` module: an address's unshielded outputs over the module API, for a wallet that syncs by
 * address. A public feature module, not one of the core's: a configuration enables it with
 * `MOD_UNSHIELDED.entry(...)`, beside `CORE_UNSHIELDED`'s entry. The documentation is `docs/mod-unshielded.md`.
 *
 * - **Two routes**, under the module's namespace, registered with the core, which checks their inputs and outputs
 *   against their zod schemas (`./schemas.ts`):
 *   - `getOutputs`, `GET /mod-unshielded/v1/outputs`: every output of an address, spent or not, in creation order;
 *   - `getChanges`, `GET /mod-unshielded/v1/changes`: the address's outputs created above a height or spent above it
 *     (one created and spent above it comes twice, the same row).
 * - **One topic**, `mod-unshielded.changes`: for each block, one message per address the block touched, with the
 *   address's spent and created outputs in the ledger's order ({@link changeMessages}). It declares a filter on the
 *   message's `address`, so a subscriber names its addresses and the core sends it only their messages
 *   (`../../modules/topic.ts`). The module emits every message and knows no subscriber.
 * - **Requires** `core-unshielded`'s table item `unshielded-outputs` (`core_unshielded.outputs`) and its block item
 *   `unshielded-changes`, and the core's `blocks` (each output's block time, and a pass's block hash).
 * - **Holds no state**: no table, no migration, no setting. Added to a database whose indexer already ran, it answers
 *   as if it had run from the start, since `core-unshielded`'s table covers the chain from height 0.
 * - **Files by role**: `./schemas.ts` the request, answer, cursor and message schemas, `./routes.ts` the routes,
 *   `./handlers.ts` what each route answers, and `./sql.ts` every statement it sends.
 */

import { z } from "zod";
import { UNSHIELDED_CHANGES_ITEM, UNSHIELDED_OUTPUTS_ITEM, type UnshieldedBlockChange, unshieldedChangesItemOf } from "../../backbone/core-unshielded/core-unshielded.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { defineModule } from "../../modules/declaration.js";
import { defineTopic } from "../../modules/topic.js";
import { hex0x } from "./handlers.js";
import { ROUTES } from "./routes.js";
import { type ChangeRow, ChangesMessage, MAX_FILTER_ADDRESSES, MAX_MESSAGE_CHANGES } from "./schemas.js";

/** The module's id. */
export const MOD_UNSHIELDED_ID = "mod-unshielded";

/** The topic's name: served as `mod-unshielded.changes`. */
export const CHANGES_TOPIC = "changes";

/** The topic `mod-unshielded.changes`: its message, and its filter on the message's `address`. */
export const MOD_UNSHIELDED_CHANGES = defineTopic(CHANGES_TOPIC, ChangesMessage, {
  description: "One address's unshielded outputs spent and created by a block, for the addresses a subscription names.",
  filter: { address: { max: MAX_FILTER_ADDRESSES } },
  indexBy: "address",
});

/**
 * The messages of a block's applied changes: one per address the block touched, in the order the block first touched
 * them, each with the address's spent and created outputs in the block's order. An address with more than
 * {@link MAX_MESSAGE_CHANGES} changes gets a message that carries none and says so (`incompleteResponse`). No change gives
 * no message.
 */
export function changeMessages(changes: readonly UnshieldedBlockChange[]): ChangesMessage[] {
  const byAddress = new Map<string, { spent: ChangeRow[]; created: ChangeRow[] }>();
  for (const change of changes) {
    const address = hex0x(change.owner);
    let rows = byAddress.get(address);
    if (rows === undefined) byAddress.set(address, (rows = { spent: [], created: [] }));
    (change.kind === "spent" ? rows.spent : rows.created).push({
      intentHash: hex0x(change.intentHash),
      outputNo: change.outputNo,
      tokenType: hex0x(change.tokenType),
      value: change.value,
      txIndex: change.txIndex,
    });
  }
  return [...byAddress].map(([address, { spent, created }]) =>
    spent.length + created.length > MAX_MESSAGE_CHANGES ? { address, incompleteResponse: true, spent: [], created: [] } : { address, spent, created },
  );
}

/** The `mod-unshielded` module. */
export const MOD_UNSHIELDED = defineModule({
  id: MOD_UNSHIELDED_ID,
  version: UMBRADB_VERSION,
  side: "public",
  requires: [UNSHIELDED_OUTPUTS_ITEM, UNSHIELDED_CHANGES_ITEM, "blocks"],
  provides: [],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [],
  topics: [MOD_UNSHIELDED_CHANGES],
  points: {
    async "on-start-api"(_p, api) {
      for (const route of ROUTES) api.route(route);
    },
    async "on-db-write"(_p, b, _w, topics) {
      for (const message of changeMessages(unshieldedChangesItemOf(b))) topics.emit(MOD_UNSHIELDED_CHANGES, message);
    },
  },
});
