/**
 * Builds token states for tests, encrypting as OZ's circuits do: `ElGamal.encrypt` (c1 = r·G, c2 = r·pk + v·G) and
 * `EcdhMask.encrypt` (R = e·G, ct = v + kdf(e·pk)). The kdf is the library's own, checked against the ledger's
 * hashes in `oz-cft.test.ts`.
 */

import { CREDIT_MEMO_DOMAIN, ESCROW_OWNER_MEMO_DOMAIN, publicKeyOf } from "../../../src/standards/oz-cft/decrypt.js";
import { degradeToTransient, hashPoint, sha256 } from "../../../src/standards/oz-cft/hash.js";
import { add, FIELD_MODULUS, GENERATOR, multiply, type Point } from "../../../src/standards/oz-cft/jubjub.js";
import type { CftState, Ciphertext, EscrowEntry, MemoCiphertext } from "../../../src/standards/oz-cft/state.js";

export const encrypt = (pk: Point, value: bigint, r: bigint): Ciphertext => ({
  c1: multiply(GENERATOR, r),
  c2: add(multiply(pk, r), multiply(GENERATOR, value)),
});

export function memo(pk: Point, value: bigint, e: bigint, domain: Uint8Array = CREDIT_MEMO_DOMAIN): MemoCiphertext {
  const mask = degradeToTransient(sha256(hashPoint(multiply(pk, e)), domain));
  return { ephemeralPk: multiply(GENERATOR, e), ct: (value + mask) % FIELD_MODULUS };
}

export interface HolderAmounts {
  readonly scalar: bigint;
  readonly account: string;
  readonly spendable: bigint;
  readonly pending: bigint;
  /** Credits, newest first. */
  readonly credits?: readonly bigint[];
  /** Remaining allowance per spender. */
  readonly escrow?: Readonly<Record<string, bigint>>;
}

/** A state holding each holder's amounts, with the token's metadata. */
export function stateOf(holders: readonly HolderAmounts[]): CftState {
  let r = 1000n;
  const balances = new Map<string, Ciphertext>();
  const pending = new Map<string, Ciphertext>();
  const encryptionKeys = new Map<string, Point>();
  const memos = new Map<string, MemoCiphertext[]>();
  const escrow = new Map<string, Map<string, EscrowEntry>>();
  for (const holder of holders) {
    const pk = publicKeyOf(holder.scalar);
    encryptionKeys.set(holder.account, pk);
    balances.set(holder.account, encrypt(pk, holder.spendable, r++));
    pending.set(holder.account, encrypt(pk, holder.pending, r++));
    memos.set(holder.account, (holder.credits ?? []).map((value) => memo(pk, value, r++)));
    const entries = new Map<string, EscrowEntry>();
    for (const [spender, value] of Object.entries(holder.escrow ?? {})) {
      entries.set(spender, {
        spenderCt: encrypt(pk, value, r++),
        ownerCt: encrypt(pk, value, r++),
        ownerMemo: memo(pk, value, r++, ESCROW_OWNER_MEMO_DOMAIN),
      });
    }
    if (entries.size > 0) escrow.set(holder.account, entries);
  }
  return {
    balances,
    pending,
    encryptionKeys,
    memos,
    escrow,
    escrowSpendEpochs: new Map(),
    creditEpochs: new Map(),
    initialized: true,
    name: "Test Token",
    symbol: "TT",
    decimals: 6,
  };
}
