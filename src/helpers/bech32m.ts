/**
 * Bech32m (BIP-350): text of a human-readable part, the separator `1`, and data with a six-character checksum, as
 * Midnight writes its addresses. A core helper for a module that takes or gives one.
 *
 * - **No length limit.** BIP-173's limit of 90 characters does not apply to Midnight addresses, whose network
 *   identifier is unbounded and whose shielded addresses are longer; a caller checks the length of the bytes it
 *   expects.
 * - **Lowercase only.** {@link encodeBech32m} writes lowercase, and {@link decodeBech32m} refuses any uppercase
 *   letter, so a value has one text form and two texts of one value never differ.
 * - {@link unshieldedAddressPrefix}, {@link encodeUnshieldedAddress} and {@link decodeUnshieldedAddress} are the
 *   unshielded payment address: the 32 address bytes under `mn_addr` on Mainnet and `mn_addr_<network>` elsewhere.
 */

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;
/** The constant a Bech32m checksum leaves (a Bech32 one leaves 1). */
const BECH32M = 0x2bc830a3;
const CHECKSUM_LENGTH = 6;

function polymod(values: readonly number[]): number {
  let check = 1;
  for (const value of values) {
    const top = check >>> 25;
    check = ((check & 0x1ffffff) << 5) ^ value;
    for (let bit = 0; bit < 5; bit++) if (((top >>> bit) & 1) === 1) check ^= GENERATOR[bit] as number;
  }
  return check;
}

function expanded(prefix: string): number[] {
  const codes = [...prefix].map((character) => character.charCodeAt(0));
  return [...codes.map((code) => code >>> 5), 0, ...codes.map((code) => code & 31)];
}

/** A human-readable part this module writes and reads: printable ASCII without uppercase letters, 1 character or more. */
const isPrefix = (prefix: string): boolean => /^[\x21-\x40\x5b-\x7e]+$/.test(prefix);

/** `bytes` under `prefix` as Bech32m text, lowercase. Throws for a prefix that is empty or not lowercase ASCII. */
export function encodeBech32m(prefix: string, bytes: Uint8Array): string {
  if (!isPrefix(prefix)) throw new RangeError("a Bech32m prefix is printable ASCII without uppercase letters, 1 character or more");
  const data: number[] = [];
  let bits = 0;
  let held = 0;
  for (const byte of bytes) {
    held = (held << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data.push((held >>> bits) & 31);
    }
    held &= (1 << bits) - 1;
  }
  if (bits > 0) data.push((held << (5 - bits)) & 31);
  const check = polymod([...expanded(prefix), ...data, 0, 0, 0, 0, 0, 0]) ^ BECH32M;
  for (let place = 0; place < CHECKSUM_LENGTH; place++) data.push((check >>> (5 * (CHECKSUM_LENGTH - 1 - place))) & 31);
  return `${prefix}1${data.map((value) => CHARSET[value]).join("")}`;
}

/**
 * The prefix and bytes of Bech32m `text`, or undefined when it is not one: an uppercase letter, no separator, a
 * character outside the alphabet, a wrong checksum (a Bech32 one included), or padding that is not zero bits.
 */
export function decodeBech32m(text: string): { prefix: string; bytes: Uint8Array } | undefined {
  const separator = text.lastIndexOf("1");
  if (separator < 1 || text.length - separator - 1 < CHECKSUM_LENGTH) return undefined;
  const prefix = text.slice(0, separator);
  if (!isPrefix(prefix)) return undefined;
  const data: number[] = [];
  for (const character of text.slice(separator + 1)) {
    const value = CHARSET.indexOf(character);
    if (value < 0) return undefined;
    data.push(value);
  }
  if (polymod([...expanded(prefix), ...data]) !== BECH32M) return undefined;
  const bytes: number[] = [];
  let bits = 0;
  let held = 0;
  for (const value of data.slice(0, -CHECKSUM_LENGTH)) {
    held = (held << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((held >>> bits) & 0xff);
    }
    held &= (1 << bits) - 1;
  }
  if (bits >= 5 || held !== 0) return undefined;
  return { prefix, bytes: Uint8Array.from(bytes) };
}

/** The bytes of an unshielded address. */
export const UNSHIELDED_ADDRESS_BYTES = 32;

/** A network identifier as an address's prefix carries it: lowercase letters, digits and hyphens. */
export const NETWORK_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * The prefix of an unshielded address on the network `networkId`: `mn_addr` on `mainnet`, whose identifier is left
 * out, and `mn_addr_<networkId>` on any other. Throws for an identifier that is not {@link NETWORK_ID_PATTERN}'s.
 */
export function unshieldedAddressPrefix(networkId: string): string {
  if (!NETWORK_ID_PATTERN.test(networkId)) throw new RangeError("a network identifier is lowercase letters, digits and hyphens");
  return networkId === "mainnet" ? "mn_addr" : `mn_addr_${networkId}`;
}

/** The 32 address bytes as the unshielded address text of `prefix` ({@link unshieldedAddressPrefix}). */
export function encodeUnshieldedAddress(prefix: string, address: Uint8Array): string {
  if (address.length !== UNSHIELDED_ADDRESS_BYTES) throw new RangeError(`an unshielded address is ${UNSHIELDED_ADDRESS_BYTES} bytes, not ${address.length}`);
  return encodeBech32m(prefix, address);
}

/**
 * The 32 bytes of the unshielded address `text`, or undefined when it is not an unshielded address of `prefix`: not
 * Bech32m, another prefix (another network's address, or another kind of address), or not 32 bytes.
 */
export function decodeUnshieldedAddress(prefix: string, text: string): Uint8Array | undefined {
  const decoded = decodeBech32m(text);
  return decoded !== undefined && decoded.prefix === prefix && decoded.bytes.length === UNSHIELDED_ADDRESS_BYTES ? decoded.bytes : undefined;
}
