/**
 * A Passport account's inbox entries (MIP-0012 §6.4): a coin's description sealed to the account's X25519 `enc_key`,
 * in 192 bytes:
 *
 *   version 0x01 ‖ suite 0x01 ‖ ephemeral X25519 key (32) ‖ AES-GCM nonce (12) ‖ tag (16) ‖ ciphertext (80) ‖ zeros (50)
 *
 * The plaintext is the coin's nonce (32) ‖ color (32) ‖ value (16, big-endian). The AES-256-GCM key is
 * HKDF-SHA256(X25519(ephemeral secret, enc_key), salt empty, info `midnight:custody:inbox:v1`), and the first two bytes
 * are the associated data. The contract stores entries as opaque bytes: anyone can append one.
 */

import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomBytes } from "node:crypto";
import type { ShieldedCoin } from "./coin.js";

export const ENTRY_SIZE = 192;
export const ENTRY_VERSION = 1;
export const ENTRY_SUITE = 1;
export const INBOX_INFO = "midnight:custody:inbox:v1";
// Fixed, so a shorter tag is never accepted.
const TAG_SIZE = 16;

// DER prefixes of a raw X25519 key (RFC 8410).
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

const privateKey = (secret: Uint8Array) => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, secret]), format: "der", type: "pkcs8" });
const publicKey = (key: Uint8Array) => createPublicKey({ key: Buffer.concat([SPKI_PREFIX, key]), format: "der", type: "spki" });

function check32(bytes: Uint8Array, what: string): void {
  if (bytes.length !== 32) throw new RangeError(`${what} is ${bytes.length} bytes, not 32`);
}

/** The account's `enc_key` for an X25519 secret: the secret's public key. */
export function encKeyOf(secret: Uint8Array): Uint8Array {
  check32(secret, "an X25519 secret");
  // A private key's JWK carries its public key as `x`.
  return new Uint8Array(Buffer.from(privateKey(secret).export({ format: "jwk" }).x as string, "base64url"));
}

function aeadKey(secret: Uint8Array, peer: Uint8Array): Buffer {
  const shared = diffieHellman({ privateKey: privateKey(secret), publicKey: publicKey(peer) });
  return Buffer.from(hkdfSync("sha256", shared, new Uint8Array(0), INBOX_INFO, 32));
}

/** The coin sealed in `entry`, or null when it is not an entry this secret opens (any version, suite or tag fails). */
export function openInboxEntry(secret: Uint8Array, entry: Uint8Array): ShieldedCoin | null {
  check32(secret, "an X25519 secret");
  if (entry.length !== ENTRY_SIZE || entry[0] !== ENTRY_VERSION || entry[1] !== ENTRY_SUITE) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", aeadKey(secret, entry.subarray(2, 34)), entry.subarray(34, 46), { authTagLength: TAG_SIZE });
    decipher.setAAD(entry.subarray(0, 2));
    decipher.setAuthTag(entry.subarray(46, 62));
    const plain = Buffer.concat([decipher.update(entry.subarray(62, 142)), decipher.final()]);
    return { nonce: new Uint8Array(plain.subarray(0, 32)), color: new Uint8Array(plain.subarray(32, 64)), value: plain.readBigUInt64BE(64) * 2n ** 64n + plain.readBigUInt64BE(72) };
  } catch {
    // A failed tag, or a low-order ephemeral key X25519 refuses.
    return null;
  }
}

/** Seals `coin` to `encKey`, as a depositor does. The randomness is drawn unless given. */
export function sealInboxEntry(
  encKey: Uint8Array,
  coin: ShieldedCoin,
  ephemeralSecret: Uint8Array = randomBytes(32),
  nonce: Uint8Array = randomBytes(12),
): Uint8Array {
  check32(encKey, "an enc_key");
  if (coin.value < 0n || coin.value >= 2n ** 128n) throw new RangeError("a coin's value is a Uint<128>");
  const plain = Buffer.alloc(80);
  plain.set(coin.nonce, 0);
  plain.set(coin.color, 32);
  plain.writeBigUInt64BE(coin.value >> 64n, 64);
  plain.writeBigUInt64BE(coin.value & (2n ** 64n - 1n), 72);
  const entry = new Uint8Array(ENTRY_SIZE);
  entry.set([ENTRY_VERSION, ENTRY_SUITE], 0);
  entry.set(encKeyOf(ephemeralSecret), 2);
  entry.set(nonce, 34);
  const cipher = createCipheriv("aes-256-gcm", aeadKey(ephemeralSecret, encKey), nonce, { authTagLength: TAG_SIZE });
  cipher.setAAD(entry.subarray(0, 2));
  entry.set(Buffer.concat([cipher.update(plain), cipher.final()]), 62);
  entry.set(cipher.getAuthTag(), 46);
  return entry;
}
