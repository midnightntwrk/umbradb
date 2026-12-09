/**
 * A contract's state for the holdings sources: located and loaded with the shared `ContractStateReader`, and
 * deserialized on this thread with the vendored package of the block's ledger, loaded once per ledger.
 * {@link contractStateCache} keeps each contract's newest decoded state, checked after the one query that locates the
 * state and before any node is read: for a source over a fixed set of contracts. A source whose contracts are its
 * users' own uses {@link decodeContractState} and keeps the state in its session cache, which the hub bounds.
 */

import type { ContractStateRef } from "../../backbone/core-contract-states/read.js";
import { sharedContractStateReader } from "../../backbone/core-contract-states/read.js";
import type { ReadHandle } from "../../db/api.js";
import { loadLedgerPackage } from "../../ledger/load.js";
import { LEDGER_RELEASES } from "../../ledger/releases.js";
import type { LedgerName } from "../../ledger/types.js";
import type { StateValueLike } from "../../standards/oz-cft/state.js";

/** The part of a ledger package read here. */
interface ContractStatePackage {
  readonly ContractState: { deserialize(bytes: Uint8Array): { data: { state: StateValueLike }; free?(): void } };
}

const packages = new Map<LedgerName, Promise<ContractStatePackage>>();

function rawPackage(ledger: LedgerName): Promise<ContractStatePackage> {
  let loaded = packages.get(ledger);
  if (loaded === undefined) {
    loaded = loadLedgerPackage(ledger, { networkId: "undeployed" }).then((adapter) => {
      const release = (LEDGER_RELEASES as Readonly<Record<string, { readonly packages: readonly [{ readonly name: string }] } | undefined>>)[ledger];
      const raw = release === undefined ? undefined : adapter.rawPackages()[release.packages[0].name];
      if (raw === undefined) throw new Error(`the ${ledger} ledger adapter holds no package of its release`);
      return raw as ContractStatePackage;
    });
    packages.set(ledger, loaded);
    loaded.catch(() => packages.delete(ledger));
  }
  return loaded;
}

/** Where contract states are found and loaded from. */
export interface ContractStateStore {
  locate(read: ReadHandle, address: Uint8Array, height: bigint): Promise<ContractStateRef | null>;
  /** `decode` of the state; nothing of the ledger's outlives the call. */
  load<T>(read: ReadHandle, ref: ContractStateRef, decode: (state: StateValueLike) => T): Promise<T>;
}

export const ledgerStateStore: ContractStateStore = {
  locate: (read, address, height) => sharedContractStateReader().locate(read, address, height),
  async load(read, ref, decode) {
    const bytes = await sharedContractStateReader().load(read, ref);
    const decoded = (await rawPackage(ref.ledger)).ContractState.deserialize(bytes);
    try {
      return decode(decoded.data.state);
    } finally {
      decoded.free?.();
    }
  },
};

/** A decoded state with the height it was recorded at. */
export interface DecodedState<T> {
  readonly height: bigint;
  readonly value: T;
}

/** A contract's decoded state as of a height (`contract` as `0x` and lowercase hex), or null when no block touched it. */
export type ContractStates<T> = (read: ReadHandle, contract: string, height: bigint) => Promise<DecodedState<T> | null>;

/**
 * Contract states decoded with `decode`, keeping each contract's newest (or its load in flight, which concurrent reads
 * share). The cache holds one value per contract read, so its size is bounded by the contracts a source serves.
 */
export function contractStateCache<T>(
  decode: (contract: string, state: StateValueLike) => T,
  store: ContractStateStore = ledgerStateStore,
): ContractStates<T> {
  const last = new Map<string, { height: bigint; value: Promise<T> }>();
  return async (read, contract, height) => {
    const ref = await store.locate(read, Buffer.from(contract.slice(2), "hex"), height);
    if (ref === null) return null;
    const cached = last.get(contract);
    if (cached?.height === ref.height) return { height: ref.height, value: await cached.value };
    const value = store.load(read, ref, (state) => decode(contract, state));
    // A read of an older height does not evict the newest state.
    if (cached === undefined || ref.height > cached.height) {
      last.set(contract, { height: ref.height, value });
      // A failed load is not cached: the next read tries again.
      value.catch(() => {
        if (last.get(contract)?.value === value) last.delete(contract);
      });
    }
    return { height: ref.height, value: await value };
  };
}

/**
 * `decode` of the contract's state at `height`, with the height it was recorded at; null when no block at or below
 * `height` touched the contract. `skip` returns a value for a recorded height without loading the state.
 */
export async function decodeContractState<T>(
  read: ReadHandle,
  contract: string,
  height: bigint,
  decode: (state: StateValueLike) => T,
  skip?: (recorded: bigint) => T | undefined,
): Promise<DecodedState<T> | null> {
  const ref = await ledgerStateStore.locate(read, Buffer.from(contract.slice(2), "hex"), height);
  if (ref === null) return null;
  const known = skip?.(ref.height);
  if (known !== undefined) return { height: ref.height, value: known };
  return { height: ref.height, value: await ledgerStateStore.load(read, ref, decode) };
}
