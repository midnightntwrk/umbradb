/**
 * The wallet's half: a position's Merkle path, from what layout C′ serves, with no hash but the one given.
 *
 * A path is the leaf and 32 siblings, each with a direction bit: the sibling at level l is the root of the 2^l
 * positions next to the path's node there (the neighbouring leaf at level 0), and `goesLeft[l]` says the path's node is
 * the left child (bit l of the position is 0). Hashing the leaf up through the siblings gives the root.
 *
 * Where each part comes from:
 * - the lower 8 siblings, from the position's group record (256 values, zero where a position is not filled), hashed
 *   with the tree's size, which says which positions are filled;
 * - the upper 24, from the groups' roots: the full groups' roots (the public file), the open group's root (`openRoot`)
 *   where the open group is, and 0 for an empty subtree;
 * - the root, which the wallet checks against the root the server published for that height.
 *
 * A sibling to the left of the path is a subtree of full groups, whose root never changes: {@link UpperMemo} keeps those
 * between calls, so a wallet that refreshes a path hashes again only what lies to its right.
 */

import {
  checkIndex,
  checkNode,
  equalBytes,
  GROUP_DEPTH,
  GROUP_RECORD_BYTES,
  GROUP_SIZE,
  NODE_BYTES,
  TREE_CAPACITY,
  TREE_DEPTH,
  type TreeHash,
  UPPER_DEPTH,
  zeroNode,
} from "./hash.js";

/** What the server publishes for a height, besides a group's record. */
export interface GroupRoots {
  /** The tree's size: its first free position. */
  readonly size: number;
  /** The full groups' roots, 32 bytes each: at least ⌊size / 256⌋ of them (more are not read). */
  readonly closedRoots: Uint8Array;
  /** The root of the group still filling, group ⌊size / 256⌋ (zero when the size is a multiple of 256). */
  readonly openRoot: Uint8Array;
}

/** A position's path. */
export interface MerklePath {
  readonly position: number;
  /** The position's leaf (the leaf of its stored value). */
  readonly leaf: Uint8Array;
  /** The 32 siblings, from the leaf's level up. */
  readonly siblings: readonly Uint8Array[];
  /** `goesLeft[l]`: the path's node at level l is a left child (bit l of the position is 0). */
  readonly goesLeft: readonly boolean[];
  /** The root the path leads to. */
  readonly root: Uint8Array;
}

/** Roots of subtrees of full groups, by level and index: they never change, so a wallet keeps them between calls. */
export type UpperMemo = Map<string, Uint8Array>;

const ZERO: Uint8Array = new Uint8Array(NODE_BYTES);

/** The direction bits of `position`: true where the path's node is a left child. */
export function directions(position: number): boolean[] {
  checkIndex("position", position, TREE_CAPACITY);
  return Array.from({ length: TREE_DEPTH }, (_, l) => Math.floor(position / 2 ** l) % 2 === 0);
}

/** The root `leaf` at `position` leads to through `siblings` (32 of them, leaf level first). */
export function rootFromPath(hash: TreeHash, leaf: Uint8Array, position: number, siblings: readonly Uint8Array[]): Uint8Array {
  checkNode("a leaf", leaf);
  if (siblings.length !== TREE_DEPTH) throw new RangeError(`a path has ${TREE_DEPTH} siblings, not ${siblings.length}`);
  const left = directions(position);
  let node = leaf;
  for (let l = 0; l < TREE_DEPTH; l++) {
    const sibling = siblings[l]!;
    checkNode(`sibling ${l}`, sibling);
    node = left[l] ? hash.node(node, sibling) : hash.node(sibling, node);
  }
  return node;
}

/**
 * The levels of a group from its record, `filled` of its positions filled: level 0 its 256 leaves (zero where not
 * filled), level 8 its root. `filled` leaves and at most 255 node hashes; {@link siblingsInGroup} reads any slot's lower
 * siblings from them. Every node is a new array.
 */
export function groupLevels(hash: TreeHash, record: Uint8Array, filled: number): Uint8Array[][] {
  if (record.length !== GROUP_RECORD_BYTES) throw new RangeError(`a group record has ${GROUP_RECORD_BYTES} bytes, not ${record.length}`);
  if (!Number.isSafeInteger(filled) || filled < 0 || filled > GROUP_SIZE) throw new RangeError(`a group holds 0 to ${GROUP_SIZE} positions, not ${filled}`);
  const levels: Uint8Array[][] = [
    Array.from({ length: GROUP_SIZE }, (_, s) => (s < filled ? hash.leaf(record.subarray(s * NODE_BYTES, (s + 1) * NODE_BYTES)) : zeroNode())),
  ];
  for (let l = 1; l <= GROUP_DEPTH; l++) {
    const below = levels[l - 1]!;
    const width = 2 ** l;
    levels.push(Array.from({ length: below.length / 2 }, (_, j) => (j * width >= filled ? zeroNode() : hash.node(below[2 * j]!, below[2 * j + 1]!))));
  }
  return levels;
}

/** The root of a group from its record, `filled` of its positions filled (an empty group's root is zero). */
export function groupRootOf(hash: TreeHash, record: Uint8Array, filled: number): Uint8Array {
  return groupLevels(hash, record, filled)[GROUP_DEPTH]![0]!;
}

/** The lower 8 siblings of slot `slot`, from its group's levels ({@link groupLevels}). */
export function siblingsInGroup(levels: readonly (readonly Uint8Array[])[], slot: number): Uint8Array[] {
  checkIndex("slot", slot, GROUP_SIZE);
  if (levels.length !== GROUP_DEPTH + 1) throw new RangeError(`a group has ${GROUP_DEPTH + 1} levels, not ${levels.length}`);
  return Array.from({ length: GROUP_DEPTH }, (_, l) => levels[l]![(slot >> l) ^ 1]!);
}

/** The lower 8 siblings of slot `slot` of a group from its record, `filled` of its positions filled, and its root. */
export function lowerSiblings(hash: TreeHash, record: Uint8Array, slot: number, filled: number): { siblings: Uint8Array[]; root: Uint8Array } {
  checkIndex("slot", slot, GROUP_SIZE);
  const levels = groupLevels(hash, record, filled);
  return { siblings: siblingsInGroup(levels, slot), root: levels[GROUP_DEPTH]![0]! };
}

/** Group `g`'s root in `roots`: a full group's from the file, the open group's, or zero past them. */
function groupRootAt(roots: GroupRoots, g: number): Uint8Array {
  const full = Math.floor(roots.size / GROUP_SIZE);
  if (g < full) return roots.closedRoots.subarray(g * NODE_BYTES, (g + 1) * NODE_BYTES);
  if (g === full && roots.size % GROUP_SIZE !== 0) return roots.openRoot;
  return ZERO;
}

/** Checks `roots` holds what a path at its size reads. */
function checkRoots(roots: GroupRoots): void {
  const { size } = roots;
  if (!Number.isSafeInteger(size) || size < 0 || size > TREE_CAPACITY) throw new RangeError(`a tree's size ${size} is out of range`);
  const full = Math.floor(size / GROUP_SIZE);
  if (roots.closedRoots.length % NODE_BYTES !== 0 || roots.closedRoots.length < full * NODE_BYTES) {
    throw new RangeError(`a tree of ${size} positions needs ${full} full groups' roots; ${roots.closedRoots.length} bytes were given`);
  }
  checkNode("the open root", roots.openRoot);
  if (size % GROUP_SIZE === 0 && !equalBytes(roots.openRoot, ZERO)) throw new Error("a tree with no open group has a non-zero open root");
}

/**
 * The root of the subtree at upper level `u`, index `s` (groups s·2^u to (s + 1)·2^u − 1). A subtree of full groups
 * only is kept in `memo`.
 */
function upperNode(hash: TreeHash, roots: GroupRoots, u: number, s: number, memo: UpperMemo | undefined): Uint8Array {
  const first = s * 2 ** u;
  if (first * GROUP_SIZE >= roots.size) return ZERO;
  if (u === 0) return groupRootAt(roots, s);
  const closed = (first + 2 ** u) * GROUP_SIZE <= roots.size;
  const key = `${u}:${s}`;
  if (closed) {
    const kept = memo?.get(key);
    if (kept !== undefined) return kept;
  }
  const node = hash.node(upperNode(hash, roots, u - 1, 2 * s, memo), upperNode(hash, roots, u - 1, 2 * s + 1, memo));
  if (closed) memo?.set(key, node);
  return node;
}

/** The upper 24 siblings of group `group` (levels 8 to 31 of its positions' paths), from the groups' roots. Copies. */
export function upperSiblings(hash: TreeHash, roots: GroupRoots, group: number, memo?: UpperMemo): Uint8Array[] {
  checkRoots(roots);
  checkIndex("group", group, Math.max(1, Math.ceil(roots.size / GROUP_SIZE)));
  return Array.from({ length: UPPER_DEPTH }, (_, u) => Uint8Array.from(upperNode(hash, roots, u, Math.floor(group / 2 ** u) ^ 1, memo)));
}

/** The tree's root from the groups' roots alone (zero for an empty tree). A copy. */
export function rootFromGroups(hash: TreeHash, roots: GroupRoots, memo?: UpperMemo): Uint8Array {
  checkRoots(roots);
  return Uint8Array.from(upperNode(hash, roots, UPPER_DEPTH, 0, memo));
}

/**
 * The path of `position`, from its group's record and the groups' roots. Refuses a record that does not hash to its
 * group's published root, and, when `expectedRoot` is given, a path that does not lead to it.
 */
export function merklePath(
  hash: TreeHash,
  roots: GroupRoots,
  position: number,
  record: Uint8Array,
  options: { readonly expectedRoot?: Uint8Array; readonly memo?: UpperMemo } = {},
): MerklePath {
  checkRoots(roots);
  checkIndex("position", position, roots.size);
  const group = Math.floor(position / GROUP_SIZE);
  const slot = position % GROUP_SIZE;
  const filled = Math.min(GROUP_SIZE, roots.size - group * GROUP_SIZE);
  const lower = lowerSiblings(hash, record, slot, filled);
  if (!equalBytes(lower.root, groupRootAt(roots, group))) {
    throw new Error(`group ${group}'s record does not hash to its published root`);
  }
  const siblings = [...lower.siblings, ...upperSiblings(hash, roots, group, options.memo)];
  const leaf = hash.leaf(record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES));
  const root = rootFromPath(hash, leaf, position, siblings);
  if (options.expectedRoot !== undefined && !equalBytes(root, options.expectedRoot)) {
    throw new Error(`the path of position ${position} does not lead to the expected root`);
  }
  return { position, leaf, siblings, goesLeft: directions(position), root };
}
