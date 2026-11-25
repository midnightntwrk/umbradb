import { createHash } from "node:crypto";
import { degrade, NODE_BYTES, TREE_DEPTH, type TreeHash } from "../../../src/private-sync/merkle/index.js";

/**
 * A cheap stand-in for the ledger's hash, for the structure tests: a node is SHA-256 of a tag byte and its two
 * children, with byte 31 cleared (so it stays a valid leaf-sized value), and a leaf is the ledger's rule (byte 31
 * cleared). Order matters, as Poseidon's does. It counts its calls.
 */
export interface CountingHash extends TreeHash {
  nodes: number;
  leaves: number;
}

export function fakeHash(): CountingHash {
  const hash: CountingHash = {
    nodes: 0,
    leaves: 0,
    leaf: (value) => {
      hash.leaves++;
      return degrade(value);
    },
    node: (left, right) => {
      hash.nodes++;
      if (left.length !== NODE_BYTES || right.length !== NODE_BYTES) throw new RangeError("a node hashes two 32-byte elements");
      const out = Uint8Array.from(createHash("sha256").update(Uint8Array.of(1)).update(left).update(right).digest());
      out[NODE_BYTES - 1] = 0;
      return out;
    },
  };
  return hash;
}

/**
 * A deterministic stored value for position `i` of a test tree (`seed` tells trees apart), its byte 31 set, as most
 * Dust commitments' is: the leaf must drop it.
 */
export function valueAt(i: number, seed = 0): Uint8Array {
  const out = Uint8Array.from(createHash("sha256").update(`value ${seed} ${i}`).digest());
  out[NODE_BYTES - 1] = out[NODE_BYTES - 1]! | 0x80;
  return out;
}

export const ZERO = new Uint8Array(NODE_BYTES);

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/**
 * The ledger's rules written plainly, as the reference: the root of the subtree at `level` and `index` over `values`
 * (positions filled in order), an empty subtree being zero and never hashed.
 */
export function naiveNode(hash: TreeHash, values: readonly Uint8Array[], level: number, index: number): Uint8Array {
  if (index * 2 ** level >= values.length) return ZERO;
  if (level === 0) return hash.leaf(values[index]!);
  return hash.node(naiveNode(hash, values, level - 1, 2 * index), naiveNode(hash, values, level - 1, 2 * index + 1));
}

export const naiveRoot = (hash: TreeHash, values: readonly Uint8Array[]): Uint8Array => naiveNode(hash, values, TREE_DEPTH, 0);
