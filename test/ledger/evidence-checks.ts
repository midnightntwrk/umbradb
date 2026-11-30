import type { RawPackage } from "./adapter-fixtures.js";

// A zswap output's 224-byte ciphertext (`LedgerEvent.ciphertext`), read without the adapter:
// - the curve: the point's 32-byte compressed encoding is a Jubjub point (twisted Edwards over the BLS12-381 scalar
//   field, a = −1), in plain `bigint` arithmetic;
// - the recipient's ownership test, written from the ledger's own encryption (`midnight-ledger`
//   `transient-crypto/src/encryption.rs`, `decrypt`): k* = point × secret, k = Poseidon(k*.x, k*.y), and element i −
//   Poseidon(k, i) is the i-th plaintext element, element 0's being 0. Poseidon is the package's own `transientHash` of
//   two field elements, the ledger's `transient_hash`;
// - the ciphertext a transaction's output holds, read from the output's own serialization (`ZswapOutput.serialize()`,
//   `ZswapTransient.serialize()`): the packages' JavaScript API gives an output's commitment, contract and proof, not
//   its ciphertext. That serialization is the storage's node list (`storage-core` `TopoSortedNodes`: a SCALE compact
//   count, then per node its child indices and its data), and the `CoinCiphertext` (`zswap/src/structure.rs`) is a
//   node of its own, with no child, whose data is the point (32 bytes) then the six elements, each a SCALE compact
//   integer (`Fr` serializes through `ScaleBigInt`).

/** The BLS12-381 scalar field's modulus: Jubjub's base field. */
export const P = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;
/** Jubjub's `d`. */
const D = 0x2a9318e74bfa2b48f5fd9207e6bd7fd4292d7f6d37579d2601065fd6d6343eb1n;

/** The byte length of a ciphertext: the point and six elements of 32 bytes. */
export const CIPHERTEXT_BYTES = 224;

const mod = (a: bigint): bigint => ((a % P) + P) % P;
function pow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return result;
}
const inv = (a: bigint): bigint => pow(a, P - 2n);
const T = (P - 1n) >> 32n;
/** A generator of the 2^32-th roots of unity: g^T for the smallest non-residue g. */
const ROOT = (() => {
  for (let g = 2n; ; g++) if (pow(g, (P - 1n) / 2n) === P - 1n) return pow(g, T);
})();

/** A square root modulo {@link P} (Tonelli–Shanks), or null for a non-residue. */
function sqrt(a: bigint): bigint | null {
  if (a === 0n) return 0n;
  if (pow(a, (P - 1n) / 2n) !== 1n) return null;
  let x = pow(a, (T + 1n) / 2n);
  let b = pow(a, T);
  let z = ROOT;
  let m = 32;
  while (b !== 1n) {
    let i = 0;
    for (let t = b; t !== 1n; t = (t * t) % P) i++;
    let c = z;
    for (let j = 0; j < m - i - 1; j++) c = (c * c) % P;
    x = (x * c) % P;
    z = (c * c) % P;
    b = (b * z) % P;
    m = i;
  }
  return x;
}

/** A little-endian integer. */
export function littleEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!);
  return value;
}

/** `value` as `length` little-endian bytes. */
export function littleEndianBytes(value: bigint, length = 32): Uint8Array {
  const bytes = new Uint8Array(length);
  let rest = value;
  for (let i = 0; i < length; i++) {
    bytes[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  if (rest !== 0n) throw new RangeError(`${value} does not fit in ${length} bytes`);
  return bytes;
}

/** A Jubjub point's affine coordinates (u, v). */
export type Point = readonly [bigint, bigint];

/**
 * A 32-byte compressed Jubjub point (v little-endian, u's sign in the top bit) as its coordinates, or null when the
 * bytes encode no point of the curve.
 */
export function decompressPoint(bytes: Uint8Array): Point | null {
  if (bytes.length !== 32) return null;
  const copy = Uint8Array.from(bytes);
  const sign = copy[31]! >> 7;
  copy[31] = copy[31]! & 0x7f;
  const v = littleEndian(copy);
  if (v >= P) return null;
  const v2 = (v * v) % P;
  let u = sqrt(mod((v2 - 1n) * inv(1n + D * v2)));
  if (u === null) return null;
  if (u === 0n && sign === 1) return null;
  if (Number(u & 1n) !== sign) u = mod(-u);
  return [u, v];
}

function add([u1, v1]: Point, [u2, v2]: Point): Point {
  const k = mod(D * u1 * u2 * v1 * v2);
  return [mod((u1 * v2 + v1 * u2) * inv(1n + k)), mod((v1 * v2 + u1 * u2) * inv(1n - k))];
}

/** `point` × `scalar`. */
export function multiply(point: Point, scalar: bigint): Point {
  let result: Point = [0n, 1n];
  for (let i = 255; i >= 0; i--) {
    result = add(result, result);
    if ((scalar >> BigInt(i)) & 1n) result = add(result, point);
  }
  return result;
}

/** A SCALE compact integer (the ledger's `ScaleBigInt`, its `u32`/`u64` and field elements' serialization). */
export function scaleCompact(value: bigint): Uint8Array {
  if (value < 0n) throw new RangeError("not a natural number");
  if (value < 1n << 6n) return Uint8Array.of(Number(value << 2n));
  if (value < 1n << 14n) {
    const v = (value << 2n) | 1n;
    return Uint8Array.of(Number(v & 0xffn), Number(v >> 8n));
  }
  if (value < 1n << 30n) {
    const v = (value << 2n) | 2n;
    return Uint8Array.from([0, 1, 2, 3].map((i) => Number((v >> BigInt(8 * i)) & 0xffn)));
  }
  const bytes: number[] = [];
  for (let rest = value; rest > 0n; rest >>= 8n) bytes.push(Number(rest & 0xffn));
  return Uint8Array.from([((bytes.length - 4) << 2) | 3, ...bytes]);
}

/** The SCALE compact integer at `at` in `bytes`, and where the next value starts; throws past the end. */
export function readCompact(bytes: Uint8Array, at: number): { readonly value: bigint; readonly next: number } {
  const first = bytes[at];
  if (first === undefined) throw new RangeError(`no compact integer at ${at}: the bytes end`);
  const take = (length: number): Uint8Array => {
    if (at + length > bytes.length) throw new RangeError(`a compact integer at ${at} runs past the end`);
    return bytes.subarray(at, at + length);
  };
  switch (first & 3) {
    case 0:
      return { value: BigInt(first >> 2), next: at + 1 };
    case 1:
      return { value: littleEndian(take(2)) >> 2n, next: at + 2 };
    case 2:
      return { value: littleEndian(take(4)) >> 2n, next: at + 4 };
    default: {
      const length = (first >> 2) + 4;
      return { value: littleEndian(take(1 + length).subarray(1)), next: at + 1 + length };
    }
  }
}

/** The ciphertext's six elements, each its 32-byte little-endian integer. */
export const elementsOf = (ciphertext: Uint8Array): bigint[] =>
  Array.from({ length: 6 }, (_, i) => littleEndian(ciphertext.subarray(32 + 32 * i, 64 + 32 * i)));

/** The bytes the ledger serializes the ciphertext as: the point, then each element as a SCALE compact integer. */
export function serializedCiphertext(ciphertext: Uint8Array): Uint8Array {
  const parts = [ciphertext.subarray(0, 32), ...elementsOf(ciphertext).map(scaleCompact)];
  return Uint8Array.from(parts.flatMap((part) => [...part]));
}

/** Poseidon of two field elements: the package's `transientHash` over two field atoms. */
export function hash2(raw: RawPackage, a: bigint, b: bigint): bigint {
  const field = { tag: "atom" as const, value: { tag: "field" as const } };
  return raw.valueToBigInt(raw.transientHash([field, field], [...raw.bigIntToValue(a), ...raw.bigIntToValue(b)]));
}

/** The plaintext elements of `ciphertext` under the encryption secret `secret` (element 0 is 0 for its owner). */
export function decrypt(raw: RawPackage, ciphertext: Uint8Array, secret: bigint): bigint[] {
  const point = decompressPoint(ciphertext.subarray(0, 32));
  if (point === null) throw new Error("the ciphertext's point is not on the curve");
  const [x, y] = multiply(point, secret);
  const key = hash2(raw, x, y);
  return elementsOf(ciphertext).map((element, i) => mod(element - hash2(raw, key, BigInt(i))));
}

/** `needle`'s first position in `haystack`, or −1. */
export function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  return Buffer.from(haystack).indexOf(Buffer.from(needle));
}

/** A node of a storage serialization: its children (indices into the list) and its data. */
export interface StorageNode {
  readonly children: readonly bigint[];
  readonly data: Uint8Array;
}

/**
 * The nodes of a tagged storage serialization (`midnight:<tag>:` then `TopoSortedNodes`); throws when the bytes are not
 * exactly one such list.
 */
export function storageNodes(tagged: Uint8Array): StorageNode[] {
  const text = Buffer.from(tagged.subarray(0, Math.min(tagged.length, 512))).toString("latin1");
  if (!text.startsWith("midnight:")) throw new Error("not a tagged serialization");
  const end = text.indexOf(":", "midnight:".length);
  if (end < 0) throw new Error("a tag without its end");
  let at = end + 1;
  const count = readCompact(tagged, at);
  at = count.next;
  const nodes: StorageNode[] = [];
  for (let n = 0n; n < count.value; n++) {
    const childCount = readCompact(tagged, at);
    at = childCount.next;
    const children: bigint[] = [];
    for (let c = 0n; c < childCount.value; c++) {
      const child = readCompact(tagged, at);
      at = child.next;
      children.push(child.value);
    }
    const length = readCompact(tagged, at);
    at = length.next;
    const stop = at + Number(length.value);
    if (stop > tagged.length) throw new RangeError(`node ${n}'s data runs past the end`);
    nodes.push({ children, data: tagged.subarray(at, stop) });
    at = stop;
  }
  if (at !== tagged.length) throw new Error(`${tagged.length - at} bytes after the node list`);
  return nodes;
}

/**
 * A node's data read as a coin ciphertext: exactly a point of the curve then six SCALE compact field elements. Its 224
 * bytes (the point, then each element as its 32-byte little-endian integer), or null when the data is not one.
 */
export function ciphertextOfNode(data: Uint8Array): Uint8Array | null {
  if (data.length < 32 + 6 || decompressPoint(data.subarray(0, 32)) === null) return null;
  const elements: bigint[] = [];
  let at = 32;
  try {
    for (let i = 0; i < 6; i++) {
      const element = readCompact(data, at);
      if (element.value >= P) return null;
      elements.push(element.value);
      at = element.next;
    }
  } catch {
    return null;
  }
  if (at !== data.length) return null;
  return Uint8Array.from([...data.subarray(0, 32), ...elements.flatMap((element) => [...littleEndianBytes(element)])]);
}

/** The ciphertexts a serialized output (or transient) holds: its nodes with no child whose data reads as one. */
export function ciphertextsOf(serialized: Uint8Array): Uint8Array[] {
  return storageNodes(serialized)
    .filter((node) => node.children.length === 0)
    .map((node) => ciphertextOfNode(node.data))
    .filter((ciphertext): ciphertext is Uint8Array => ciphertext !== null);
}

/** The deserialization markers a transaction's tag names (as the adapter reads them). */
export function transactionMarkers(bytes: Uint8Array): ["signature" | "signature-erased", "proof" | "pre-proof" | "no-proof", "binding" | "pre-binding" | "no-binding"] {
  const text = Buffer.from(bytes.subarray(0, 160)).toString("latin1");
  const match = /^midnight:transaction\[v[0-9]+\]\(([^,]*),([^,]*),([^,]*)\):/.exec(text);
  if (match === null) throw new Error(`not a regular transaction: ${JSON.stringify(text.slice(0, 60))}`);
  const [, s, p, b] = match as unknown as [string, string, string, string];
  const signature = s.startsWith("signature[") ? "signature" : "signature-erased";
  const proof = p === "proof" ? "proof" : p === "proof-preimage" ? "pre-proof" : "no-proof";
  const binding = b.startsWith("pedersen-schnorr[") ? "binding" : b.startsWith("embedded-fr[") ? "pre-binding" : "no-binding";
  return [signature, proof, binding];
}

/** An output of a transaction's offers (an output or a transient's), as the transaction holds it. */
export interface TransactionOutput {
  /** Its offer's segment: 0 for the guaranteed offer. */
  readonly segment: number;
  /** Its commitment, as hex. */
  readonly commitment: string;
  /** The ciphertexts its serialization holds: one, or none when the sender left it out. */
  readonly ciphertexts: readonly Uint8Array[];
}

interface OutputLike {
  readonly commitment: string;
  serialize(): Uint8Array;
  free?(): void;
}
interface OfferLike {
  readonly outputs: OutputLike[];
  readonly transients: OutputLike[];
  free?(): void;
}

/**
 * Every output of a regular transaction's offers, guaranteed (segment 0) and fallible, outputs and transients, with
 * the ciphertexts each one's own serialization holds. Read with the package's published API only.
 */
export function transactionOutputs(raw: RawPackage, bytes: Uint8Array): TransactionOutput[] {
  const transaction = (raw.Transaction.deserialize as (...args: unknown[]) => {
    readonly guaranteedOffer: OfferLike | undefined;
    readonly fallibleOffer: Map<number, OfferLike> | undefined;
    free?(): void;
  })(...transactionMarkers(bytes), bytes);
  try {
    const offers: [number, OfferLike][] = [];
    if (transaction.guaranteedOffer !== undefined) offers.push([0, transaction.guaranteedOffer]);
    for (const [segment, offer] of transaction.fallibleOffer ?? new Map<number, OfferLike>()) offers.push([segment, offer]);
    const outputs: TransactionOutput[] = [];
    for (const [segment, offer] of offers) {
      for (const output of [...offer.outputs, ...offer.transients]) {
        outputs.push({ segment, commitment: output.commitment, ciphertexts: ciphertextsOf(output.serialize()) });
        output.free?.();
      }
      offer.free?.();
    }
    return outputs;
  } finally {
    transaction.free?.();
  }
}

/** A stored zswap output, as the checks read it: where it is, its commitment, evidence and ciphertext. */
export interface StoredOutput {
  readonly height: bigint;
  readonly tx: number;
  readonly commitment: string;
  readonly evidence: string | null;
  readonly ciphertext: Uint8Array | null;
}

/**
 * What is wrong with `stored`, a zswap output stored for a transaction whose outputs are `outputs`: none when the
 * transaction has an output of that commitment, with a ciphertext equal to the stored one and `ciphertext` evidence, or
 * with none and `none` evidence.
 */
export function storedOutputProblems(stored: StoredOutput, outputs: readonly TransactionOutput[]): string[] {
  const at = `the output ${stored.commitment} at ${stored.height}/${stored.tx}`;
  const found = outputs.filter((output) => output.commitment === stored.commitment);
  if (found.length !== 1) return [`${at}: the transaction has ${found.length} outputs of that commitment`];
  const [output] = found as [TransactionOutput];
  if (output.ciphertexts.length > 1) return [`${at}: the transaction's output holds ${output.ciphertexts.length} ciphertexts`];
  const theirs = output.ciphertexts[0];
  if (theirs === undefined) {
    return stored.evidence === "none" && stored.ciphertext === null ? [] : [`${at}: stored as ${stored.evidence}, the transaction's has no ciphertext`];
  }
  if (stored.evidence !== "ciphertext") return [`${at}: stored as ${stored.evidence}, the transaction's has a ciphertext`];
  if (stored.ciphertext === null || Buffer.compare(Buffer.from(stored.ciphertext), Buffer.from(theirs)) !== 0) {
    return [`${at}: the stored ciphertext is not the transaction's`];
  }
  return [];
}

/**
 * What is wrong the other way round, for one transaction at `at` whose outputs are `outputs` and whose stored zswap
 * outputs are `stored`: every output of an offer whose segment applied (`applied`: the guaranteed offer's segment 0, a
 * fallible offer's own) has exactly one stored row of its commitment, and no other row is stored for the transaction.
 * None when both hold.
 */
export function unstoredOutputProblems(
  at: { readonly height: bigint; readonly tx: number },
  outputs: readonly TransactionOutput[],
  applied: (segment: number) => boolean,
  stored: readonly StoredOutput[],
): string[] {
  const where = `${at.height}/${at.tx}`;
  const expected = outputs.filter((output) => applied(output.segment));
  const problems: string[] = [];
  for (const output of expected) {
    const rows = stored.filter((row) => row.commitment === output.commitment).length;
    if (rows !== 1) problems.push(`the output ${output.commitment} of segment ${output.segment} at ${where}: ${rows} stored rows`);
  }
  if (stored.length !== expected.length) {
    problems.push(`${stored.length} outputs stored at ${where}, where the transaction's applied offers have ${expected.length}`);
  }
  return problems;
}
