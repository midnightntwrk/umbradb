/**
 * The formats of `mod-shielded`'s files and records that a wallet and the server both read: pure functions of bytes.
 *
 * **An entry of `file/commitments`** is 36 bytes per shielded output, in tree order, so entry i is bytes [36 i, 36 i +
 * 36) and i is the output's tree position. It is the first 36 bytes of the output's 224-byte ciphertext: the sender's
 * point (32 bytes, compressed) and the first 4 bytes of element 0, which encrypts zero, so it equals the first pad
 * `Poseidon(k, 0)`. A wallet computes the pad from the point with its encryption secret and compares 4 bytes: a match is
 * a candidate, its own output or another's sharing the 4 bytes, settled by the output's record. An output with no
 * ciphertext (a contract owns it, or its sender left the ciphertext out) has an entry of 36 zero bytes, which matches no
 * key. `docs/private-sync/shielded/commitments-file.md` is the client document.
 */

/** Bytes of a shielded output's ciphertext: the point, then six elements of 32 bytes. */
export const OUTPUT_CIPHERTEXT_BYTES = 224;

/** Bytes of the point at the start of a ciphertext and of an entry. */
export const COMMITMENT_POINT_BYTES = 32;

/** Bytes of element 0 an entry keeps after the point: the 4 bytes a wallet compares with its pad. */
export const COMMITMENT_TAG_BYTES = 4;

/** Bytes of one entry of `file/commitments`. */
export const COMMITMENT_ENTRY_BYTES = COMMITMENT_POINT_BYTES + COMMITMENT_TAG_BYTES;

/** The parts of an entry a wallet's scan takes. */
export interface CommitmentEntryParts {
  /** The ciphertext's point, its 32-byte compressed encoding. */
  readonly point: Uint8Array;
  /** The first 4 bytes of element 0 (little-endian, as the element is). */
  readonly tag: Uint8Array;
}

/**
 * The entry of an output in `file/commitments`: its ciphertext's first 36 bytes, or 36 zero bytes for an output with no
 * ciphertext (`null`). Throws for a ciphertext of another length than 224 bytes.
 */
export function commitmentEntry(ciphertext: Uint8Array | null): Uint8Array {
  const entry = new Uint8Array(COMMITMENT_ENTRY_BYTES);
  if (ciphertext === null) return entry;
  if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== OUTPUT_CIPHERTEXT_BYTES) {
    throw new RangeError(`a shielded output's ciphertext is ${OUTPUT_CIPHERTEXT_BYTES} bytes, got ${describe(ciphertext)}`);
  }
  entry.set(ciphertext.subarray(0, COMMITMENT_ENTRY_BYTES));
  return entry;
}

/**
 * The point and 4 bytes of an entry, as copies; `undefined` for an entry of 36 zero bytes (an output with no ciphertext,
 * which a scan skips). Throws for an entry of another length than 36 bytes.
 */
export function commitmentEntryParts(entry: Uint8Array): CommitmentEntryParts | undefined {
  if (!(entry instanceof Uint8Array) || entry.length !== COMMITMENT_ENTRY_BYTES) {
    throw new RangeError(`an entry of file/commitments is ${COMMITMENT_ENTRY_BYTES} bytes, got ${describe(entry)}`);
  }
  if (entry.every((byte) => byte === 0)) return undefined;
  return Object.freeze({ point: entry.slice(0, COMMITMENT_POINT_BYTES), tag: entry.slice(COMMITMENT_POINT_BYTES) });
}

const describe = (value: unknown): string => (value instanceof Uint8Array ? `${value.length}` : typeof value);
