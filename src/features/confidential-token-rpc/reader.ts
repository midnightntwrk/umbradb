/**
 * How `confidential-token-rpc` reads a contract. Confidential tokens have no standard yet, so each kind of contract
 * brings its own: what a holder's key looks like, and how a balance is read with it.
 */

import type { ReadHandle } from "../../db/api.js";

/** The token's public metadata, as ERC-20's `name()`, `symbol()` and `decimals()` give it. */
export interface TokenMetadata {
  readonly name: string;
  readonly symbol: string;
  readonly decimals: number;
}

/** One kind of token contract, with `Key` the parsed form of a holder's key for it. */
export interface TokenKind<Key> {
  /** What a contract's `kind` setting names: lowercase letters, digits, dots and hyphens. */
  readonly name: string;
  /** The holder's key from a registration's JSON, or null when it is not one. A secret: never echo or log it. */
  parseKey(key: unknown): Key | null;
  /** The holder's balance in `contract` after `height`, in the token's smallest unit. */
  balanceOf(key: Key, contract: string, read: ReadHandle, height: bigint): Promise<bigint>;
  /** The token's metadata after `height`, or null when it cannot be read. */
  metadata(contract: string, read: ReadHandle, height: bigint): Promise<TokenMetadata | null>;
}

/** A kind with its key type erased, as the module holds kinds of every key type together. */
export type AnyTokenKind = TokenKind<unknown>;

/** `kind`, typed for the module's list of kinds. */
export function defineTokenKind<Key>(kind: TokenKind<Key>): AnyTokenKind {
  return kind as AnyTokenKind;
}

const SCALAR = /^0x[0-9a-f]{64}$/;

/** True for a scalar `ElGamal.secretToScalar` can give: not 0, and below 2^248 (its top byte is 0). */
export function isDerivedScalar(scalar: Uint8Array): boolean {
  return scalar.length === 32 && scalar[31] === 0 && scalar.some((byte) => byte !== 0);
}

/**
 * OpenZeppelin's ConfidentialFungibleToken v0.4. A key is `ElGamal.secretToScalar(ek)` as 32 bytes of little-endian
 * 0x-prefixed lowercase hex. Reading the contract's state is not written yet: every balance is 0, the metadata unknown.
 */
export const OZ_CFT_V0_4 = defineTokenKind<Uint8Array>({
  name: "oz-cft-v0.4",
  parseKey(key) {
    if (typeof key !== "string" || !SCALAR.test(key)) return null;
    const scalar = Buffer.from(key.slice(2), "hex");
    return isDerivedScalar(scalar) ? scalar : null;
  },
  balanceOf: async () => 0n,
  metadata: async () => null,
});
