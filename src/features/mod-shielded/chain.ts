/**
 * What `mod-shielded` reads of the chain through the core: the genesis hash and the database's first height
 * (`core_chain.identity`), a block's hash and time (`core_block_commit.blocks`), and `global_ttl` in force at a height
 * (`core-ledger-parameters`' reader). The sync module's core (`src/private-sync/tables/module/`) takes them as
 * `ChainFacts`; it imports nothing of the core.
 */

import type { LedgerParameterReader } from "../../backbone/core-ledger-parameters/core-ledger-parameters.js";
import type { ReadHandle } from "../../db/api.js";
import type { ChainFacts, RowRead } from "../../private-sync/tables/module/index.js";

/** The chain's identity: its genesis hash and the database's first height S. */
const IDENTITY_SQL = "SELECT genesis_hash, start_height FROM core_chain.identity WHERE id = 1";

/** A block's hash and time, whole seconds since 1970 rounded down, as `core-ledger-state` reads a block's time. */
const BLOCK_SQL = "SELECT hash, floor(extract(epoch FROM block_time))::bigint AS seconds FROM core_block_commit.blocks WHERE height = $1::bigint";

const hex = (bytes: unknown): string => Buffer.from(bytes as Uint8Array).toString("hex");

/** The chain's identity, or null on a database whose identity is not recorded yet. */
export async function chainIdentity(read: Pick<ReadHandle, "query">): Promise<{ readonly genesis: string; readonly start: number } | null> {
  const [row] = await read.query(IDENTITY_SQL);
  if (row === undefined) return null;
  return { genesis: hex(row.genesis_hash), start: Number(row.start_height) };
}

/**
 * `mod-shielded`'s chain facts over the stored blocks and the parameters' reader, taken when first needed: a `process`
 * item is read from `on-start-api` on.
 */
export function shieldedChainFacts(parametersOf: () => LedgerParameterReader): ChainFacts {
  return {
    async block(height: number, read: RowRead) {
      const [row] = await read.query(BLOCK_SQL, [height]);
      if (row === undefined) throw new Error(`mod-shielded: no block of height ${height} is stored`);
      return { hash: hex(row.hash), time: Number(row.seconds) };
    },
    async globalTtl(height: number, read: RowRead) {
      // From the maps in memory; read from the table when they do not cover the height.
      const parameters = parametersOf();
      const known = parameters.governanceAt(BigInt(height));
      const ttl = known?.globalTtl ?? (await parameters.at(BigInt(height), read as unknown as ReadHandle))?.globalTtl;
      if (ttl === undefined) throw new Error(`mod-shielded: no ledger parameters are stored for height ${height}`);
      return Number(ttl);
    },
  };
}
