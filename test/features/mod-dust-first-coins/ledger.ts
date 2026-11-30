import { generationValue, type LedgerHashFunctions } from "../../../src/ledger/merkle-hash.js";
import { DUST_KEY_BYTES, type FirstCoinRecordParts } from "../../../src/private-sync/tables/index.js";
import { RAW } from "../../ledger/adapter-fixtures.js";

/**
 * What a wallet computes from a first-coin record with its own Dust public key, through the vendored ledger package
 * (ledger 9): the coin's nonce (`dustFirstNonce` of the record's initial nonce and the key), its commitment
 * (`dustCommitment` of the coin: initial value, owner, nonce, sequence 0, creation time, initial nonce, position) and
 * the generation record's leaf (`generationValue`: the Night value, the key, the initial nonce, the spent time). The
 * server never computes them: they are the wallet's checks.
 */

const ledger = RAW.v9;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** A field element as 32 bytes, little-endian. */
export function elementBytes(value: bigint): Uint8Array {
  const out = new Uint8Array(DUST_KEY_BYTES);
  for (let i = 0; i < DUST_KEY_BYTES; i++) out[i] = Number((value >> BigInt(8 * i)) & 0xffn);
  return out;
}

/** 32 bytes, little-endian, as a field element. */
export function elementOf(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!);
  return value;
}

/** The coin's nonce: the ledger's `dust_first_nonce(initial nonce, owner)`. */
export function coinNonce(owner: bigint, initialNonce: Uint8Array): bigint {
  return ledger.dustFirstNonce(hex(initialNonce), owner);
}

/** The coin's commitment, 32 bytes little-endian, computed with `owner` from the record's fields. */
export function coinCommitment(owner: bigint, record: FirstCoinRecordParts): Uint8Array {
  const commitment = ledger.dustCommitment({
    initialValue: record.initialValue,
    owner,
    nonce: coinNonce(owner, record.initialNonce),
    seq: 0,
    ctime: new Date(Number(record.creationTime) * 1000),
    backingNight: hex(record.initialNonce),
    mtIndex: record.position,
  });
  return elementBytes(commitment);
}

/** The generation record's leaf, computed with `owner` from the record's fields (its spent time as it is). */
export function recordLeaf(owner: bigint, record: Pick<FirstCoinRecordParts, "nightValue" | "initialNonce" | "spentTime">): Uint8Array {
  return generationValue(ledger as unknown as LedgerHashFunctions, {
    value: record.nightValue,
    owner,
    nonce: record.initialNonce,
    dtime: record.spentTime ?? undefined,
  });
}

/** A Dust secret key's public key, from a test seed of 32 bytes. */
export function publicKeyOf(seed: Uint8Array): bigint {
  const key = ledger.DustSecretKey.fromSeed(seed);
  const pk = key.publicKey;
  key.clear();
  return pk;
}
