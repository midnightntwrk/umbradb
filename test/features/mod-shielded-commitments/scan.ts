import { RAW } from "../../ledger/adapter-fixtures.js";
import { decompressPoint, hash2, littleEndian, littleEndianBytes, P, type Point } from "../../ledger/evidence-checks.js";

/**
 * A reference scan of `file/commitments`, as `docs/private-sync/shielded/scan.md` gives it, in plain `bigint` over the
 * vendored package's Poseidon (`transientHash`, through `hash2` of `test/ledger/evidence-checks.ts`): for each 36-byte
 * entry, the point decoded (`decompressPoint`), `k* = point × x` with the wallet's encryption secret x,
 * `k = Poseidon(k*.u, k*.v)`, pad 0 `= Poseidon(k, 0)`, and the entry matches when pad 0's first 4 little-endian bytes
 * are its last 4 and the point is in the prime-order subgroup and not the identity (the ledger's own decoding). An entry
 * of 36 zero bytes is skipped; one whose point does not decode never matches. Slow (a few milliseconds an entry): for the fixture chain and a tape's
 * outputs. The fast scans (GPU, WebAssembly) are the wallets'.
 */

/** Jubjub's `d`. */
const D = 0x2a9318e74bfa2b48f5fd9207e6bd7fd4292d7f6d37579d2601065fd6d6343eb1n;
/** The order of Jubjub's prime-order subgroup. */
export const JUBJUB_ORDER = 0x0e7db4ea6533afa906673b0101343b00a6682093ccc81082d0970e5ed6f72cb7n;

const mod = (a: bigint): bigint => ((a % P) + P) % P;
function invert(a: bigint): bigint {
  let result = 1n;
  let base = mod(a);
  for (let e = P - 2n; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * base) % P;
    base = (base * base) % P;
  }
  return result;
}

/** A point in extended coordinates (X : Y : Z : T), u = X/Z, v = Y/Z, T = XY/Z. */
type Extended = readonly [bigint, bigint, bigint, bigint];

const IDENTITY: Extended = [0n, 1n, 1n, 0n];
const extended = ([u, v]: Point): Extended => [u, v, 1n, mod(u * v)];

/** The complete addition of the twisted Edwards curve with a = −1 (it also doubles). */
function add([x1, y1, z1, t1]: Extended, [x2, y2, z2, t2]: Extended): Extended {
  const a = mod((y1 - x1) * (y2 - x2));
  const b = mod((y1 + x1) * (y2 + x2));
  const c = mod(t1 * 2n * D * t2);
  const d = mod(z1 * 2n * z2);
  const e = b - a;
  const f = d - c;
  const g = d + c;
  const h = b + a;
  return [mod(e * f), mod(g * h), mod(f * g), mod(e * h)];
}

function times(point: Extended, scalar: bigint): Extended {
  let result = IDENTITY;
  for (let i = 255; i >= 0; i--) {
    result = add(result, result);
    if ((scalar >> BigInt(i)) & 1n) result = add(result, point);
  }
  return result;
}

const affine = ([x, y, z]: Extended): Point => {
  const inverse = invert(z);
  return [mod(x * inverse), mod(y * inverse)];
};

/** `point` × `scalar`, affine. */
export const multiplyPoint = (point: Point, scalar: bigint): Point => affine(times(extended(point), scalar));

/** Whether `point` is in the prime-order subgroup and not the identity. */
export function primeOrder(point: Point): boolean {
  if (point[0] === 0n && point[1] === 1n) return false;
  const [x, y, z] = times(extended(point), JUBJUB_ORDER);
  return x === 0n && y === z;
}

/** Pad 0 of a ciphertext's point for the secret `x` (little-endian 32 bytes), or undefined when the point does not decode. */
export function padZero(point: Uint8Array, secret: Uint8Array): bigint | undefined {
  const decoded = decompressPoint(point);
  if (decoded === null) return undefined;
  const [u, v] = multiplyPoint(decoded, littleEndian(secret));
  const key = hash2(RAW.v9, u, v);
  return hash2(RAW.v9, key, 0n);
}

/** One entry's test (see the module comment). */
export function entryMatches(entry: Uint8Array, secret: Uint8Array): boolean {
  if (entry.every((byte) => byte === 0)) return false;
  const pad = padZero(entry.subarray(0, 32), secret);
  if (pad === undefined) return false;
  const tag = littleEndianBytes(pad).subarray(0, 4);
  if (!tag.every((byte, i) => byte === entry[32 + i])) return false;
  return primeOrder(decompressPoint(entry.subarray(0, 32))!);
}

/** The positions of every entry of `file` that matches `secret`: every candidate, never only the first. */
export function scan(file: Uint8Array, secret: Uint8Array): number[] {
  if (file.length % 36 !== 0) throw new Error(`a commitments file of ${file.length} bytes`);
  const found: number[] = [];
  for (let i = 0; i < file.length / 36; i++) if (entryMatches(file.subarray(36 * i, 36 * i + 36), secret)) found.push(i);
  return found;
}
