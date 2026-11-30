import { readRecordParts, rebuildElements } from "../../../src/private-sync/tables/index.js";
import { RAW } from "../../ledger/adapter-fixtures.js";
import { decompressPoint, hash2, littleEndian, littleEndianBytes, P } from "../../ledger/evidence-checks.js";
import { multiplyPoint, primeOrder } from "../mod-shielded-commitments/scan.js";

/**
 * The test wallet's half of a read record (`docs/private-sync/shielded/read-record.md`), in plain `bigint` over the
 * vendored v9 package: the six pads of a ciphertext's point (`k* = point × x`, `k = Poseidon(k*.u, k*.v)`, pad i =
 * `Poseidon(k, i)`), elements 1 to 5 rebuilt from the record (`rebuildElements`), the coin decrypted as the ledger
 * does, and its commitment recomputed with the wallet's coin public key (`coinCommitment`). A match of the commitments
 * file is settled when the commitment's first 16 bytes are the record's.
 *
 * **The ledger's decryption.** Element i less pad i is the coin's message i: the ledger's field encoding of a 32-byte
 * value (`FieldRepr for [u8]`) writes its last byte as one element, then its bytes 0 to 30 as the next, little-endian;
 * a coin is its nonce, its token type and its value (u128). So m1 is the nonce's byte 31, m2 its bytes 0 to 30, m3 and
 * m4 the token type's, and m5 the value; a message out of its range is not a coin.
 */

const v9 = RAW.v9;

/** A wallet's keys as the record's check takes them. */
export interface RecordKeys {
  /** The encryption secret key's scalar, 32 bytes little-endian (`encryptionSecretScalar`). */
  readonly secret: Uint8Array;
  /** The coin public key, hex, as the package gives it. */
  readonly coinPublicKey: string;
}

/** A coin as the ledger's package takes it. */
export interface Coin {
  readonly nonce: string;
  readonly type: string;
  readonly value: bigint;
}

/** The six pads of a ciphertext's point for the secret, 6 × 32 bytes little-endian; undefined for a point the ledger refuses. */
export function padsOf(point: Uint8Array, secret: Uint8Array): Uint8Array | undefined {
  const decoded = decompressPoint(point);
  if (decoded === null || !primeOrder(decoded)) return undefined;
  const [u, v] = multiplyPoint(decoded, littleEndian(secret));
  const key = hash2(v9, u, v);
  const pads = new Uint8Array(6 * 32);
  for (let i = 0; i < 6; i++) pads.set(littleEndianBytes(hash2(v9, key, BigInt(i))), 32 * i);
  return pads;
}

const BYTE = 1n << 8n;
const BYTES_31 = 1n << 248n;
const U128 = 1n << 128n;

/** The 32 bytes the ledger encodes as (m_last, m_rest): `m_rest` as 31 bytes, then `m_last`. */
const bytes32 = (last: bigint, rest: bigint): string => Buffer.from([...littleEndianBytes(rest, 31), Number(last)]).toString("hex");

/** The coin elements 1 to 5 (5 × 32 bytes) decrypt to under `pads`, or undefined when a message is out of its range. */
export function coinOf(elements: Uint8Array, pads: Uint8Array): Coin | undefined {
  const m = [1, 2, 3, 4, 5].map((i) => {
    const e = littleEndian(elements.subarray(32 * (i - 1), 32 * i));
    const pad = littleEndian(pads.subarray(32 * i, 32 * i + 32));
    return (((e - pad) % P) + P) % P;
  });
  const [m1, m2, m3, m4, m5] = m as [bigint, bigint, bigint, bigint, bigint];
  if (m1 >= BYTE || m2 >= BYTES_31 || m3 >= BYTE || m4 >= BYTES_31 || m5 >= U128) return undefined;
  return { nonce: bytes32(m1, m2), type: bytes32(m3, m4), value: m5 };
}

/** The coin's commitment with the coin public key, hex: the ledger's own. */
export const commitmentOf = (coin: Coin, coinPublicKey: string): string => v9.coinCommitment(coin, coinPublicKey);

/** A settled match: the coin and its whole commitment. */
export interface SettledCoin {
  readonly coin: Coin;
  readonly commitment: string;
}

/**
 * Settles a match of the commitments file with the record read at its position: the pads of the entry's point, the
 * rebuilt elements, the decrypted coin, and its commitment, whose first 16 bytes must be the record's. A reason when
 * the record is not the wallet's coin (or the cells are not the record's).
 */
export function settle(entry: Uint8Array, record: Uint8Array, keys: RecordKeys): SettledCoin | { readonly reason: string } {
  const parts = readRecordParts(record);
  if (parts.elements === undefined) return { reason: "the record is of an output with no ciphertext" };
  const pads = padsOf(entry.subarray(0, 32), keys.secret);
  if (pads === undefined) return { reason: "the entry's point is not one the ledger accepts" };
  const coin = coinOf(rebuildElements(parts.elements, pads), pads);
  if (coin === undefined) return { reason: "the record does not decrypt to a coin" };
  const commitment = commitmentOf(coin, keys.coinPublicKey);
  if (commitment.slice(0, 32) !== Buffer.from(parts.commitment).toString("hex")) return { reason: "the coin's commitment is not the record's" };
  return { coin, commitment };
}
