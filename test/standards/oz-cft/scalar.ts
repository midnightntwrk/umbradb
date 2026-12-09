/**
 * A holder's ElGamal scalar and public key, derived as the contract derives them (OpenZeppelin `ElGamal.compact`):
 * `secretToScalar(ek) = degradeToTransient(persistentHash([pad(32, "ElGamal:secretToScalar"), ek]))` and
 * `derivePk(ek) = ecMulGenerator(secretToScalar(ek))`, computed with the vendored ledger.
 */

import { degradeToTransient, ecMulGenerator, persistentHash } from "../../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";

const BYTES32 = { tag: "atom", value: { tag: "bytes", length: 32 } } as const;
const TAG = "ElGamal:secretToScalar";

/** A value's field-aligned encoding drops trailing zero bytes, as compact-runtime's does. */
function trimmed(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return Uint8Array.from(bytes.subarray(0, end));
}

/** A field element as 32 bytes little-endian. */
function padded(element: Uint8Array | undefined): Buffer {
  if (element === undefined || element.length > 32) throw new Error("the ledger returned no field element");
  return Buffer.concat([element, Buffer.alloc(32 - element.length)]);
}

/** `secretToScalar(ek)`: 32 bytes little-endian, below 2^248. */
export function scalarOf(ek: Uint8Array): Buffer {
  if (ek.length !== 32) throw new Error("an encryption secret is 32 bytes");
  const tag = Buffer.alloc(32);
  tag.write(TAG, "utf8");
  return padded(degradeToTransient(persistentHash([BYTES32, BYTES32], [trimmed(tag), trimmed(ek)]))[0]);
}

/** `ecMulGenerator(scalar)`: the public key the contract stores in `_encryptionKeys`, as its x and y. */
export function publicKeyOf(scalar: Uint8Array): { x: Buffer; y: Buffer } {
  const [x, y] = ecMulGenerator([trimmed(scalar)]);
  return { x: padded(x), y: padded(y) };
}
