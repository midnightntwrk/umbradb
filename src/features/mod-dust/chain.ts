/**
 * What `mod-dust` reads of the chain through the core: the genesis hash (`core_chain.identity`), a block's hash and
 * time (`core_block_commit.blocks`), the ledger era of a height (`./era.ts`), and `global_ttl` and the Dust parameters
 * in force at a height (`core-ledger-parameters`' reader). The sync module's core (`src/private-sync/tables/module/`)
 * takes them as `ChainFacts`; it imports nothing of the core.
 */

import type { LedgerParameterReader } from "../../backbone/core-ledger-parameters/core-ledger-parameters.js";
import type { ReadHandle } from "../../db/api.js";
import type { DustParameterValues } from "../../ledger/types.js";
import type { DustParameters } from "../../private-sync/tables/index.js";
import type { ChainFacts, RowRead } from "../../private-sync/tables/module/index.js";
import { type EraSource, filesFromEra } from "./era.js";

/** The chain's identity: its genesis hash and the database's first height. */
const IDENTITY_SQL = "SELECT genesis_hash, start_height FROM core_chain.identity WHERE id = 1";

/** A block's hash and time, whole seconds since 1970 rounded down, as `core-ledger-state` reads a block's time. */
const BLOCK_SQL = "SELECT hash, floor(extract(epoch FROM block_time))::bigint AS seconds FROM core_block_commit.blocks WHERE height = $1::bigint";

const hex = (bytes: unknown): string => Buffer.from(bytes as Uint8Array).toString("hex");

/** The chain's genesis hash, or null on a database whose identity is not recorded yet. */
export async function genesisOf(read: Pick<ReadHandle, "query">): Promise<string | null> {
  const [row] = await read.query(IDENTITY_SQL);
  return row === undefined ? null : hex(row.genesis_hash);
}

/** The Dust parameters as the manifest writes them: decimal strings. */
export function dustParametersText(values: DustParameterValues): DustParameters {
  return {
    nightDustRatio: String(values.nightDustRatio),
    generationDecayRate: String(values.generationDecayRate),
    dustGracePeriodSeconds: String(values.dustGracePeriodSeconds),
  };
}

/**
 * `mod-dust`'s chain facts over the stored blocks, its eras and the parameters' reader, taken when first needed: a
 * `process` item is read from `on-start-api` on.
 */
export function dustChainFacts(parametersOf: () => LedgerParameterReader, eras: EraSource): ChainFacts {
  /** The values in force at `height`: from the maps in memory, read from the table when they do not cover it. */
  const inForce = async (height: number, read: RowRead): Promise<{ readonly globalTtl: bigint; readonly dust: DustParameterValues }> => {
    const parameters = parametersOf();
    const known = parameters.governanceAt(BigInt(height));
    if (known !== null) return known;
    const stored = await parameters.at(BigInt(height), read as unknown as ReadHandle);
    if (stored === null) throw new Error(`mod-dust: no ledger parameters are stored for height ${height}`);
    return stored;
  };
  return {
    async block(height: number, read: RowRead) {
      const [row] = await read.query(BLOCK_SQL, [height]);
      if (row === undefined) throw new Error(`mod-dust: no block of height ${height} is stored`);
      return { hash: hex(row.hash), time: Number(row.seconds) };
    },
    async globalTtl(height: number, read: RowRead) {
      return Number((await inForce(height, read)).globalTtl);
    },
    async filesFrom(height: number, read: RowRead) {
      return filesFromEra(await eras.at(height, read));
    },
    async dust(height: number, read: RowRead) {
      return dustParametersText((await inForce(height, read)).dust);
    },
  };
}
