import { describe, expect, it } from "vitest";
import {
  directions,
  GROUP_SIZE,
  groupLevels,
  groupRootOf,
  GroupedTree,
  type GroupRoots,
  lowerSiblings,
  merklePath,
  NODE_BYTES,
  rootFromGroups,
  rootFromPath,
  siblingsInGroup,
  TREE_CAPACITY,
  type UpperMemo,
  upperSiblings,
} from "../../../src/private-sync/merkle/index.js";
import { fakeHash, hex, naiveNode, valueAt, ZERO } from "./fake-hash.js";

/**
 * The wallet's half: from a group's record, the full groups' roots, the open group's root and the tree's size, the path
 * of every position of trees whose sizes sit at a group's and a power of two's edges leads to the tree's root. The
 * cheap stand-in hash is used here, on every position; the ledger's hash on a sample is in `ledger-hash.test.ts`.
 */

const SIZES = [1, 255, 256, 257, 511, 512, 65_535, 65_536, 65_537];

function served(n: number): { tree: GroupedTree; roots: GroupRoots } {
  const tree = new GroupedTree(fakeHash());
  for (let i = 0; i < n; i++) tree.append(valueAt(i, n));
  return { tree, roots: { size: n, closedRoots: tree.closedRoots(), openRoot: tree.openRoot() } };
}

describe("every position's path leads to the tree's root", () => {
  for (const n of SIZES) {
    it(`${n} positions: each of the ${n} paths, from its group's record and the groups' roots`, () => {
      const hash = fakeHash();
      const { tree, roots } = served(n);
      const root = tree.root();
      expect(hex(rootFromGroups(hash, roots))).toBe(hex(root));
      const memo: UpperMemo = new Map();
      for (let g = 0; g < tree.groups; g++) {
        const record = tree.record(g);
        const filled = Math.min(GROUP_SIZE, n - g * GROUP_SIZE);
        const levels = groupLevels(hash, record, filled);
        const upper = upperSiblings(hash, roots, g, memo);
        for (let s = 0; s < filled; s++) {
          const position = g * GROUP_SIZE + s;
          const leaf = hash.leaf(record.subarray(s * NODE_BYTES, (s + 1) * NODE_BYTES));
          const got = rootFromPath(hash, leaf, position, [...siblingsInGroup(levels, s), ...upper]);
          if (hex(got) !== hex(root)) expect.fail(`position ${position} of ${n}: its path leads to ${hex(got)}, not the root`);
        }
      }
      // merklePath itself on its first, last and a group edge's positions, the root checked.
      for (const position of new Set([0, n - 1, Math.min(n - 1, 255), Math.min(n - 1, 256), Math.floor(n / 2)])) {
        const path = merklePath(hash, roots, position, tree.record(Math.floor(position / GROUP_SIZE)), { expectedRoot: root, memo });
        expect(hex(path.root)).toBe(hex(root));
        expect(path.siblings).toHaveLength(32);
        expect(path.goesLeft).toEqual(directions(position));
        expect(hex(path.leaf)).toBe(hex(hash.leaf(valueAt(position, n))));
      }
    });
  }

  it("the memo keeps only subtrees of full groups, and a path refreshed after the tree grew uses them", () => {
    const hash = fakeHash();
    const tree = new GroupedTree(fakeHash());
    for (let i = 0; i < 1000; i++) tree.append(valueAt(i));
    const memo: UpperMemo = new Map();
    const at = (t: GroupedTree): GroupRoots => ({ size: t.size, closedRoots: t.closedRoots(), openRoot: t.openRoot() });
    merklePath(hash, at(tree), 900, tree.record(3), { memo, expectedRoot: tree.root() });
    // Groups 0 to 2 are full: the subtree of groups 0 and 1 is kept; nothing holding group 3 (open) is.
    expect([...memo.keys()]).toEqual(["1:0"]);
    for (let i = 1000; i < 1100; i++) tree.append(valueAt(i));
    const before = hash.nodes;
    const refreshed = merklePath(hash, at(tree), 900, tree.record(3), { memo, expectedRoot: tree.root() });
    expect(hex(refreshed.root)).toBe(hex(tree.root()));
    // Its group, 511 at most; above it only what is not kept.
    expect(hash.nodes - before).toBeLessThan(511 + 32);
  });

  it("the siblings and roots it gives are new arrays: changing them changes no later path", () => {
    const hash = fakeHash();
    const { tree, roots } = served(300);
    const memo: UpperMemo = new Map();
    const first = merklePath(hash, roots, 299, tree.record(1), { memo });
    const before = first.siblings.map(hex);
    for (const sibling of first.siblings) sibling.fill(0xff);
    rootFromGroups(hash, roots, memo).fill(0xff);
    const again = merklePath(hash, roots, 299, tree.record(1), { memo, expectedRoot: tree.root() });
    expect(again.siblings.map(hex)).toEqual(before);
    expect(hex(roots.closedRoots)).toBe(hex(tree.closedRoots()));
  });

  it("an empty tree's root from the groups is zero; the directions are the position's bits", () => {
    const hash = fakeHash();
    expect(hex(rootFromGroups(hash, { size: 0, closedRoots: new Uint8Array(0), openRoot: ZERO }))).toBe(hex(ZERO));
    expect(directions(0).every((left) => left)).toBe(true);
    expect(directions(5).slice(0, 4)).toEqual([false, true, false, true]);
    expect(directions(TREE_CAPACITY - 1).every((left) => !left)).toBe(true);
    expect(() => directions(TREE_CAPACITY)).toThrow(RangeError);
  });

  it("a group's root and lower siblings from its record match the tree's own", () => {
    const hash = fakeHash();
    const { tree } = served(300);
    const record = tree.record(1);
    expect(hex(groupRootOf(hash, record, 44))).toBe(hex(tree.openRoot()));
    expect(hex(groupRootOf(hash, tree.record(0), 256))).toBe(hex(tree.groupRoot(0)));
    expect(hex(groupRootOf(hash, new Uint8Array(8192), 0))).toBe(hex(ZERO));
    const { siblings, root } = lowerSiblings(hash, record, 43, 44);
    expect(hex(root)).toBe(hex(tree.openRoot()));
    // Position 299 is the last filled one: its neighbour 298 is filled, slots 44 to 47 (level 2's sibling) are empty.
    const values = Array.from({ length: 300 }, (_, i) => valueAt(i, 300));
    expect(hex(siblings[0]!)).toBe(hex(hash.leaf(values[298]!)));
    expect(hex(siblings[1]!)).toBe(hex(naiveNode(hash, values, 1, (299 >> 1) ^ 1)));
    expect(hex(siblings[2]!)).toBe(hex(ZERO));
  });
});

describe("negative controls: a wrong part gives another root", () => {
  const hash = fakeHash();
  const { tree, roots } = served(1000);
  const root = tree.root();
  const position = 600;
  const path = merklePath(hash, roots, position, tree.record(2), { expectedRoot: root });

  it("a wrong sibling at any level", () => {
    for (let l = 0; l < 32; l++) {
      const siblings = path.siblings.map((s, i) => (i === l ? Uint8Array.from(s, (b, j) => (j === 0 ? b ^ 1 : b)) : s));
      expect(hex(rootFromPath(hash, path.leaf, position, siblings)), `level ${l}`).not.toBe(hex(root));
    }
  });

  it("a wrong direction bit at any level", () => {
    for (let l = 0; l < 32; l++) {
      const flipped = Math.floor(position / 2 ** l) % 2 === 0 ? position + 2 ** l : position - 2 ** l;
      expect(hex(rootFromPath(hash, path.leaf, flipped, path.siblings)), `level ${l}`).not.toBe(hex(root));
    }
  });

  it("the leaf of the neighbouring position", () => {
    const neighbour = hash.leaf(valueAt(position + 1, 1000));
    expect(hex(rootFromPath(hash, neighbour, position, path.siblings))).not.toBe(hex(root));
  });

  it("a stale open root: the path no longer leads to the root, and merklePath refuses it", () => {
    const stale = { ...roots, openRoot: served(990).roots.openRoot };
    expect(() => merklePath(hash, stale, position, tree.record(2), { expectedRoot: root })).toThrow(/expected root/);
    // A position in the open group: its record no longer hashes to the stale open root.
    expect(() => merklePath(hash, stale, 900, tree.record(3))).toThrow(/published root/);
    // The open group's record taken at the stale size leads elsewhere too.
    const older = served(990);
    const olderPath = merklePath(hash, older.roots, position, older.tree.record(2));
    expect(hex(olderPath.root)).not.toBe(hex(root));
    expect(() => merklePath(hash, older.roots, position, older.tree.record(2), { expectedRoot: root })).toThrow(/expected root/);
  });

  it("a record of another group is refused", () => {
    expect(() => merklePath(hash, roots, position, tree.record(1))).toThrow(/published root/);
  });
});

describe("refusals", () => {
  const hash = fakeHash();
  const { tree, roots } = served(300);

  it("positions, groups and slots outside the tree", () => {
    expect(() => merklePath(hash, roots, 300, tree.record(1))).toThrow(RangeError);
    expect(() => upperSiblings(hash, roots, 2)).toThrow(RangeError);
    expect(() => lowerSiblings(hash, tree.record(0), 256, 256)).toThrow(RangeError);
    expect(() => siblingsInGroup([], 0)).toThrow(/levels/);
  });

  it("parts of the wrong size", () => {
    expect(() => groupRootOf(hash, new Uint8Array(100), 1)).toThrow(/8192 bytes/);
    expect(() => groupRootOf(hash, new Uint8Array(8192), 257)).toThrow(/0 to 256/);
    expect(() => rootFromPath(hash, new Uint8Array(32), 0, [])).toThrow(/32 siblings/);
    expect(() => rootFromPath(hash, new Uint8Array(31), 0, [])).toThrow(/32 bytes/);
    expect(() => rootFromPath(hash, new Uint8Array(32), 0, Array.from({ length: 32 }, () => new Uint8Array(1)))).toThrow(/sibling 0/);
    expect(() => rootFromGroups(hash, { ...roots, closedRoots: new Uint8Array(0) })).toThrow(/full groups' roots/);
    expect(() => rootFromGroups(hash, { ...roots, closedRoots: new Uint8Array(33) })).toThrow(/full groups' roots/);
    expect(() => rootFromGroups(hash, { ...roots, size: -1 })).toThrow(/out of range/);
    expect(() => rootFromGroups(hash, { ...roots, openRoot: new Uint8Array(1) })).toThrow(/open root/);
    expect(() => rootFromGroups(hash, { size: 256, closedRoots: tree.closedRoots(), openRoot: Uint8Array.of(...ZERO.subarray(1), 1) })).toThrow(/no open group/);
  });
});
