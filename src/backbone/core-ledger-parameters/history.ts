/**
 * What `core-ledger-parameters` (`./core-ledger-parameters.ts`) holds in memory: the values governance (or the
 * ledger's version) changes, each in a map from the height it takes effect at to the value (Mainnet's shielded root
 * window `{ 0: 3600, 3346139: 1209600 }`), built from the backup table `core_ledger_parameters.changes` (`./sql.ts`)
 * and extended as changes are stored.
 *
 * - {@link HeightMap}: one such map. A value is added only where it differs from the one in force before it, so a map
 *   holds as many entries as its value had changes.
 * - {@link ParameterHistory}: four maps, `global_ttl`, the shielded root window, the Dust parameters, and the rest of the
 *   parameters but the fee prices (`governance`, the serialization the change was stored with), and the last height
 *   they cover. The parameters at a height are the governance entry in force there with that height's fee prices put
 *   in its place ({@link answerOf}).
 */

import {
  type DustParameterValues,
  FEE_PRICE_NAMES,
  FEE_PRICES_BYTES,
  type FeePriceValues,
} from "../../ledger/types.js";
import type { ChangeRow } from "./sql.js";

/** A map from the height a value takes effect at to the value; heights ascend. */
export class HeightMap<T> {
  readonly #heights: bigint[] = [];
  readonly #values: T[] = [];
  readonly #same: (a: T, b: T) => boolean;

  constructor(same: (a: T, b: T) => boolean) {
    this.#same = same;
  }

  /**
   * Adds `value` from `height` on when it differs from the value in force before `height` (or the map is empty), and
   * says whether it did. Throws for a height at or below the last entry's: the map is only extended.
   */
  set(height: bigint, value: T): boolean {
    const last = this.#heights.length - 1;
    if (last >= 0 && height <= (this.#heights[last] as bigint)) {
      throw new RangeError(`a height map is extended only above its last entry (${this.#heights[last]}), not at ${height}`);
    }
    if (last >= 0 && this.#same(this.#values[last] as T, value)) return false;
    this.#heights.push(height);
    this.#values.push(value);
    return true;
  }

  /** The value in force at `height`: the entry at the greatest height at or below it; undefined below the first. */
  at(height: bigint): T | undefined {
    let low = 0;
    let high = this.#heights.length - 1;
    let found = -1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if ((this.#heights[middle] as bigint) <= height) {
        found = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return found < 0 ? undefined : this.#values[found];
  }

  /** The entries, in height order. */
  entries(): [bigint, T][] {
    return this.#heights.map((height, i) => [height, this.#values[i] as T]);
  }

  get size(): number {
    return this.#heights.length;
  }
}

/** The parameters' serialization a governance entry holds, and where its fee prices are. */
export interface StoredParameters {
  readonly parameters: Uint8Array;
  readonly feePricesOffset: number;
}

/** What changes only by governance (or with the ledger's version) in the parameters after a block. */
export interface GovernanceValues extends StoredParameters {
  /** The ledger parameter `global_ttl`, in seconds, as the parameters hold it (see `./core-ledger-parameters.ts`). */
  readonly globalTtl: bigint;
  /** How long a shielded path's root stays accepted, in seconds (see `./core-ledger-parameters.ts`). */
  readonly shieldedRootTtl: bigint;
  readonly dust: DustParameterValues;
}

/** The parameters in force after the block at a height, as the module answers them. */
export interface LedgerParametersAt {
  readonly height: bigint;
  /** The ledger parameter `global_ttl`, in seconds, as the parameters hold it (see `./core-ledger-parameters.ts`). */
  readonly globalTtl: bigint;
  /** How long a shielded path's root stays accepted, in seconds (see `./core-ledger-parameters.ts`). */
  readonly shieldedRootTtl: bigint;
  readonly dust: DustParameterValues;
  /** The fee prices, each a `FixedPoint`'s integer (the value × 2^64). */
  readonly feePrices: FeePriceValues;
  /** The parameters after the block, in the ledger's tagged serialization, as `LedgerParameters.deserialize` takes them. */
  readonly parameters: Uint8Array;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** The parameters without their fee prices: the bytes before them, then the bytes after them. */
function withoutFeePrices(stored: StoredParameters): Uint8Array {
  const { parameters, feePricesOffset } = stored;
  return Uint8Array.from([...parameters.subarray(0, feePricesOffset), ...parameters.subarray(feePricesOffset + FEE_PRICES_BYTES)]);
}

/** Whether two serializations are the same but for their fee prices. */
export function sameGovernance(a: StoredParameters, b: StoredParameters): boolean {
  return a.feePricesOffset === b.feePricesOffset && sameBytes(withoutFeePrices(a), withoutFeePrices(b));
}

const sameDust = (a: DustParameterValues, b: DustParameterValues): boolean =>
  a.nightDustRatio === b.nightDustRatio &&
  a.generationDecayRate === b.generationDecayRate &&
  a.dustGracePeriodSeconds === b.dustGracePeriodSeconds;

/** The fee prices' 80 bytes as values. */
export function feePricesOf(bytes: Uint8Array): FeePriceValues {
  if (bytes.length !== FEE_PRICES_BYTES) throw new RangeError(`fee prices are ${FEE_PRICES_BYTES} bytes, not ${bytes.length}`);
  const values = FEE_PRICE_NAMES.map((_, k) => {
    let value = 0n;
    for (let i = 15; i >= 0; i--) value = (value << 8n) | BigInt(bytes[16 * k + i] as number);
    return BigInt.asIntN(128, value);
  });
  return Object.fromEntries(FEE_PRICE_NAMES.map((name, k) => [name, values[k]])) as unknown as FeePriceValues;
}

/** The parameters at `height`: `governance`'s serialization with the fee prices `feePrices` (80 bytes) in place. */
export function answerOf(height: bigint, governance: GovernanceValues, feePrices: Uint8Array): LedgerParametersAt {
  const parameters = Uint8Array.from(governance.parameters);
  parameters.set(feePrices, governance.feePricesOffset);
  return Object.freeze({
    height,
    globalTtl: governance.globalTtl,
    shieldedRootTtl: governance.shieldedRootTtl,
    dust: governance.dust,
    feePrices: Object.freeze(feePricesOf(feePrices)),
    parameters,
  });
}

/** A change as its backup row holds it. */
export function changeOfRow(row: ChangeRow): GovernanceValues & { readonly height: bigint } {
  return {
    height: row.height,
    globalTtl: row.globalTtl,
    shieldedRootTtl: row.shieldedRootTtl,
    dust: Object.freeze({
      nightDustRatio: row.nightDustRatio,
      generationDecayRate: row.generationDecayRate,
      dustGracePeriodSeconds: row.dustGracePeriodSeconds,
    }),
    parameters: row.parameters,
    feePricesOffset: row.feePricesOffset,
  };
}

/** A change as its backup row stores it. */
export function rowOfChange(height: bigint, values: GovernanceValues): ChangeRow {
  return {
    height,
    globalTtl: values.globalTtl,
    shieldedRootTtl: values.shieldedRootTtl,
    nightDustRatio: values.dust.nightDustRatio,
    generationDecayRate: values.dust.generationDecayRate,
    dustGracePeriodSeconds: values.dust.dustGracePeriodSeconds,
    parameters: values.parameters,
    feePricesOffset: values.feePricesOffset,
  };
}

/** The maps of the values governance changes (see the module comment). */
export class ParameterHistory {
  readonly globalTtl = new HeightMap<bigint>((a, b) => a === b);
  readonly shieldedRootTtl = new HeightMap<bigint>((a, b) => a === b);
  readonly dust = new HeightMap<DustParameterValues>(sameDust);
  readonly governance = new HeightMap<StoredParameters>(sameGovernance);
  #through: bigint | null;

  /** An empty history that covers every height up to `through` (none: nothing stored). */
  constructor(through: bigint | null) {
    this.#through = through;
  }

  /**
   * The history of the backup rows `rows` (in height order), covering every height up to `through`, the committed
   * height they were read at.
   */
  static of(rows: readonly ChangeRow[], through: bigint | null): ParameterHistory {
    const history = new ParameterHistory(null);
    for (const row of rows) history.add(changeOfRow(row));
    history.#through = through;
    return history;
  }

  /** The last height the maps cover: every change up to it is in them. Null when none is. */
  get through(): bigint | null {
    return this.#through;
  }

  /** Whether `values`, the governance values after block `height`, differ from those in force at `height` − 1. */
  differs(height: bigint, values: GovernanceValues): boolean {
    const before = this.at(height - 1n);
    return (
      before === null ||
      before.globalTtl !== values.globalTtl ||
      before.shieldedRootTtl !== values.shieldedRootTtl ||
      !sameDust(before.dust, values.dust) ||
      !sameGovernance(before, values)
    );
  }

  /** Adds the change at `height` to each map whose value it changes, and covers the maps up to `height`. */
  add(change: GovernanceValues & { readonly height: bigint }): void {
    this.globalTtl.set(change.height, change.globalTtl);
    this.shieldedRootTtl.set(change.height, change.shieldedRootTtl);
    this.dust.set(change.height, change.dust);
    this.governance.set(change.height, { parameters: change.parameters, feePricesOffset: change.feePricesOffset });
    this.#through = change.height;
  }

  /** Covers the maps up to `height`, which holds no change. */
  cover(height: bigint): void {
    this.#through = height;
  }

  /** The governance values in force at `height`; null below the first change. */
  at(height: bigint): GovernanceValues | null {
    const globalTtl = this.globalTtl.at(height);
    const shieldedRootTtl = this.shieldedRootTtl.at(height);
    const dust = this.dust.at(height);
    const stored = this.governance.at(height);
    if (globalTtl === undefined || shieldedRootTtl === undefined || dust === undefined || stored === undefined) return null;
    return { globalTtl, shieldedRootTtl, dust, ...stored };
  }
}
