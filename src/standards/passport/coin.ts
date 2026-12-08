/**
 * A shielded coin a contract holds, as Zswap names it on chain: its commitment (a `zswap-output`) and its nullifier
 * (the `zswap-input` that spends it). Both are Compact's `persistentHash` over the coin and the owning contract, which
 * is SHA-256 of domain ‖ nonce ‖ color ‖ value (16 bytes little-endian) ‖ 0x00 (a contract, not a key) ‖ address.
 * The tests check both against the ledger's.
 */

import { createHash } from "node:crypto";

/** A coin's description: what an inbox entry seals. */
export interface ShieldedCoin {
  readonly nonce: Uint8Array;
  /** The token type. */
  readonly color: Uint8Array;
  readonly value: bigint;
}

export const COMMITMENT_DOMAIN = "midnight:zswap-cc[v1]";
export const NULLIFIER_DOMAIN = "midnight:zswap-cn[v1]";

function coinHash(domain: string, coin: ShieldedCoin, contract: Uint8Array): Uint8Array {
  if (coin.nonce.length !== 32 || coin.color.length !== 32 || contract.length !== 32) throw new RangeError("a coin's nonce, color and contract are 32 bytes");
  if (coin.value < 0n || coin.value >= 2n ** 128n) throw new RangeError("a coin's value is a Uint<128>");
  const value = Buffer.alloc(16);
  value.writeBigUInt64LE(coin.value & (2n ** 64n - 1n), 0);
  value.writeBigUInt64LE(coin.value >> 64n, 8);
  const hash = createHash("sha256").update(domain).update(coin.nonce).update(coin.color).update(value).update(Uint8Array.of(0)).update(contract);
  return new Uint8Array(hash.digest());
}

/** The commitment of `coin` held by `contract`. */
export const coinCommitment = (coin: ShieldedCoin, contract: Uint8Array): Uint8Array => coinHash(COMMITMENT_DOMAIN, coin, contract);

/** The nullifier `contract` reveals when it spends `coin`. */
export const coinNullifier = (coin: ShieldedCoin, contract: Uint8Array): Uint8Array => coinHash(NULLIFIER_DOMAIN, coin, contract);
