/**
 * The fields of a Passport account contract (`account.compact`, spec_version 3) a holdings reader needs, read from the
 * contract's state. Compact groups the contract's fields: these are the first six of the first group, `round`,
 * `enc_key`, `inbox`, `inbox_count`, `unshielded_balances` and `spec_version`.
 *
 * The state is read through {@link StateValueLike}, which the ledger's `StateValue` already is.
 */

import type { StateValueLike } from "../oz-cft/state.js";
import { ENTRY_SIZE } from "./inbox.js";

/** The `spec_version`s whose layout this reads. */
export const PASSPORT_SPEC_VERSIONS: readonly bigint[] = [3n];

const SHAPE = ["cell", "cell", "map", "cell", "map", "cell"] as const;

export interface PassportState {
  readonly specVersion: bigint;
  /** The X25519 key deposits seal their inbox entries to. */
  readonly encKey: Uint8Array;
  /** The entries by index; anyone may append one, so some may not open. */
  readonly inbox: ReadonlyMap<bigint, Uint8Array>;
  readonly inboxCount: bigint;
  /** The account's own count of each unshielded color, as `0x` and lowercase hex, that it took in by deposit. */
  readonly unshieldedBalances: ReadonlyMap<string, bigint>;
}

export class PassportStateError extends Error {
  override readonly name = "PassportStateError";
}

function atom(value: StateValueLike, what: string): Uint8Array {
  if (value.type() !== "cell") throw new PassportStateError(`${what} is a ${value.type()}, not a cell`);
  const cell = value.asCell().value;
  if (cell.length !== 1) throw new PassportStateError(`${what} has ${cell.length} values, not 1`);
  return cell[0] as Uint8Array;
}

/** An atom's bytes, which drop trailing zeros, padded back to `size`. */
function padded(bytes: Uint8Array, size: number, what: string): Uint8Array {
  if (bytes.length > size) throw new PassportStateError(`${what} is longer than ${size} bytes`);
  const out = new Uint8Array(size);
  out.set(bytes);
  return out;
}

function uint(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i] as number);
  return value;
}

function entries(value: StateValueLike, what: string): [Uint8Array, StateValueLike][] {
  const map = value.asMap();
  if (map === undefined) throw new PassportStateError(`${what} is not a map`);
  return map.keys().map((key) => {
    const entry = map.get(key);
    if (entry === undefined || key.value.length !== 1) throw new PassportStateError(`${what} has a key it cannot read`);
    return [key.value[0] as Uint8Array, entry];
  });
}

/** The account's fields from its contract's state (`ContractState.data.state`); another layout or version is refused. */
export function readPassportState(state: StateValueLike): PassportState {
  const group = state.asArray()?.[0]?.asArray();
  if (group === undefined || !SHAPE.every((type, i) => group[i]?.type() === type)) {
    throw new PassportStateError("the contract's state does not have a Passport account's fields");
  }
  const f = (i: number): StateValueLike => group[i] as StateValueLike;
  const specVersion = uint(atom(f(5), "spec_version"));
  if (!PASSPORT_SPEC_VERSIONS.includes(specVersion)) throw new PassportStateError(`spec_version ${specVersion} is not one this reads`);
  return {
    specVersion,
    encKey: padded(atom(f(1), "enc_key"), 32, "enc_key"),
    inbox: new Map(entries(f(2), "inbox").map(([key, entry]) => [uint(key), padded(atom(entry, "an inbox entry"), ENTRY_SIZE, "an inbox entry")])),
    inboxCount: uint(atom(f(3), "inbox_count")),
    unshieldedBalances: new Map(
      entries(f(4), "unshielded_balances").map(([key, amount]) => [
        `0x${Buffer.from(padded(key, 32, "a color")).toString("hex")}`,
        uint(atom(amount, "a balance")),
      ]),
    ),
  };
}
