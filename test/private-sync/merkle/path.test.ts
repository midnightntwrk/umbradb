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
  type TreeId,
  UpperMemo,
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
      const id = { name: `test ${n}` };
      const memo = new UpperMemo(id);
      for (let g = 0; g < tree.groups; g++) {
        const record = tree.record(g);
        const filled = Math.min(GROUP_SIZE, n - g * GROUP_SIZE);
        const levels = groupLevels(hash, record, filled);
        const upper = upperSiblings(hash, roots, g, { memo, tree: id, expectedRoot: root });
        for (let s = 0; s < filled; s++) {
          const position = g * GROUP_SIZE + s;
          const leaf = hash.leaf(record.subarray(s * NODE_BYTES, (s + 1) * NODE_BYTES));
          const got = rootFromPath(hash, leaf, position, [...siblingsInGroup(levels, s), ...upper]);
          if (hex(got) !== hex(root)) expect.fail(`position ${position} of ${n}: its path leads to ${hex(got)}, not the root`);
        }
      }
      // merklePath itself on its first, last and a group edge's positions, the root checked.
      for (const position of new Set([0, n - 1, Math.min(n - 1, 255), Math.min(n - 1, 256), Math.floor(n / 2)])) {
        const path = merklePath(hash, roots, position, tree.record(Math.floor(position / GROUP_SIZE)), { expectedRoot: root, memo, tree: id });
        expect(hex(path.root)).toBe(hex(root));
        expect(path.siblings).toHaveLength(32);
        expect(path.goesLeft).toEqual(directions(position));
        expect(hex(path.leaf)).toBe(hex(hash.leaf(valueAt(position, n))));
      }
    });
  }

  it("the siblings and roots it gives are new arrays: changing them changes no later path", () => {
    const hash = fakeHash();
    const { tree, roots } = served(1100);
    const commitments = { name: "commitments" };
    const memo = new UpperMemo(commitments);
    const first = merklePath(hash, roots, 1099, tree.record(4), { memo, tree: commitments, expectedRoot: tree.root() });
    // Groups 0 to 3 are full: the subtree of all four, and its two halves, are kept.
    expect([...memo.keys()].sort()).toEqual(["1:0", "1:1", "2:0"]);
    const before = first.siblings.map(hex);
    for (const sibling of first.siblings) sibling.fill(0xff);
    rootFromGroups(hash, roots, { memo, tree: commitments }).fill(0xff);
    upperSiblings(hash, roots, 4, { memo, tree: commitments }).forEach((sibling) => sibling.fill(0xff));
    const again = merklePath(hash, roots, 1099, tree.record(4), { memo, tree: commitments, expectedRoot: tree.root() });
    expect(again.siblings.map(hex)).toEqual(before);
    expect(hex(roots.closedRoots)).toBe(hex(tree.closedRoots()));
  });

  it("an empty tree's root from the groups is zero; the directions are the position's bits", () => {
    const hash = fakeHash();
    const empty = { size: 0, closedRoots: new Uint8Array(0), openRoot: ZERO };
    expect(hex(rootFromGroups(hash, empty))).toBe(hex(ZERO));
    expect(hex(rootFromGroups(hash, empty, { expectedRoot: ZERO }))).toBe(hex(ZERO));
    expect(upperSiblings(hash, empty, 0, { expectedRoot: ZERO }).map(hex)).toEqual(Array.from({ length: 24 }, () => hex(ZERO)));
    expect(() => upperSiblings(hash, empty, 0, { expectedRoot: Uint8Array.of(1, ...ZERO.subarray(1)) })).toThrow(/expected root/);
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

describe("the memo: one append-only tree, and only the nodes of a checked path", () => {
  const at = (t: GroupedTree): GroupRoots => ({ size: t.size, closedRoots: t.closedRoots(), openRoot: t.openRoot() });
  const commitments = { name: "preprod/zswap" };

  function appended(n: number, inPlace = false): GroupedTree {
    const tree = new GroupedTree(fakeHash(), { inPlace });
    for (let i = 0; i < n; i++) tree.append(valueAt(i));
    return tree;
  }

  it("a tree whose leaves change in place takes no memo; its paths from the roots alone stay right across a rewrite of another group", () => {
    const hash = fakeHash();
    const generations = { name: "preprod/generations", inPlace: true };
    expect(() => new UpperMemo(generations)).toThrow(/in place/);
    const tree = appended(1100, true);
    const memo = new UpperMemo({ name: generations.name });
    expect(() => merklePath(hash, at(tree), 900, tree.record(3), { memo, tree: generations, expectedRoot: tree.root() })).toThrow(/in place/);
    expect(() => rootFromGroups(hash, at(tree), { memo, tree: generations, expectedRoot: tree.root() })).toThrow(/in place/);
    expect(() => upperSiblings(hash, at(tree), 3, { memo, tree: generations, expectedRoot: tree.root() })).toThrow(/in place/);
    expect(memo.size).toBe(0);
    const left = merklePath(hash, at(tree), 900, tree.record(3), { tree: generations, expectedRoot: tree.root() });
    const right = merklePath(hash, at(tree), 100, tree.record(0), { tree: generations, expectedRoot: tree.root() });
    // Group 0 lies under position 900's sibling at level 9 (groups 0 and 1), to its left.
    tree.set(5, valueAt(5, 99));
    const leftAfter = merklePath(hash, at(tree), 900, tree.record(3), { tree: generations, expectedRoot: tree.root() });
    expect(hex(leftAfter.siblings[9]!)).not.toBe(hex(left.siblings[9]!));
    // Group 3 lies under position 100's sibling at level 9 (groups 2 and 3), to its right.
    tree.set(900, valueAt(900, 99));
    const rightAfter = merklePath(hash, at(tree), 100, tree.record(0), { tree: generations, expectedRoot: tree.root() });
    expect(hex(rightAfter.siblings[9]!)).not.toBe(hex(right.siblings[9]!));
    expect(hex(rightAfter.root)).toBe(hex(tree.root()));
    expect(hex(rootFromGroups(hash, at(tree), { tree: generations, expectedRoot: tree.root() }))).toBe(hex(tree.root()));
  });

  it("a path refused for a wrong closed root keeps nothing, and the same memo then gives the right path", () => {
    const hash = fakeHash();
    const tree = appended(1100);
    const good = at(tree);
    const bad = { ...good, closedRoots: Uint8Array.from(good.closedRoots) };
    bad.closedRoots[3] = bad.closedRoots[3]! ^ 1; // group 0's root, one byte wrong, as a damaged download gives it
    const memo = new UpperMemo(commitments);
    const options = { memo, tree: commitments, expectedRoot: tree.root() };
    expect(() => merklePath(hash, bad, 900, tree.record(3), options)).toThrow(/does not lead to the expected root/);
    expect(() => rootFromGroups(hash, bad, options)).toThrow(/do not lead to the expected root/);
    expect(() => upperSiblings(hash, bad, 3, options)).toThrow(/do not lead to the expected root/);
    expect(memo.size).toBe(0);
    expect(hex(merklePath(hash, good, 900, tree.record(3), options).root)).toBe(hex(tree.root()));
    expect([...memo.keys()]).toEqual(["1:0"]);
    // What it kept is right: the next path read from it leads to the root, and so does a root from the groups.
    expect(hex(merklePath(hash, good, 900, tree.record(3), options).root)).toBe(hex(tree.root()));
    expect(hex(rootFromGroups(hash, good, options))).toBe(hex(tree.root()));
  });

  it("with no expected root the memo is read and nothing is added to it", () => {
    const tree = appended(1100);
    const memo = new UpperMemo(commitments);
    const unchecked = { memo, tree: commitments };
    merklePath(fakeHash(), at(tree), 900, tree.record(3), unchecked);
    rootFromGroups(fakeHash(), at(tree), unchecked);
    upperSiblings(fakeHash(), at(tree), 3, unchecked);
    expect(memo.size).toBe(0);
    expect(hex(rootFromGroups(fakeHash(), at(tree), { ...unchecked, expectedRoot: tree.root() }))).toBe(hex(tree.root()));
    expect([...memo.keys()].sort()).toEqual(["1:0", "1:1", "2:0"]);
    // Read: the three kept nodes are not hashed again.
    const withMemo = fakeHash();
    const without = fakeHash();
    expect(hex(rootFromGroups(withMemo, at(tree), unchecked))).toBe(hex(tree.root()));
    expect(hex(rootFromGroups(without, at(tree)))).toBe(hex(tree.root()));
    expect(withMemo.nodes).toBe(without.nodes - 3);
    expect(memo.size).toBe(3);
  });

  it("a memo given for another tree, or with no tree named, is refused", () => {
    const hash = fakeHash();
    const tree = appended(1100);
    const other = new GroupedTree(fakeHash());
    for (let i = 0; i < 1100; i++) other.append(valueAt(i, 5000));
    const memo = new UpperMemo(commitments);
    merklePath(hash, at(tree), 900, tree.record(3), { memo, tree: commitments, expectedRoot: tree.root() });
    const dust = { name: "preprod/dust-commitments" };
    expect(() => merklePath(hash, at(other), 900, other.record(3), { memo, tree: dust, expectedRoot: other.root() })).toThrow(
      "this memo belongs to the tree preprod/zswap, not preprod/dust-commitments",
    );
    expect(() => rootFromGroups(hash, at(other), { memo, tree: dust })).toThrow(/belongs to the tree preprod\/zswap/);
    expect(() => upperSiblings(hash, at(other), 3, { memo, tree: dust })).toThrow(/belongs to the tree preprod\/zswap/);
    expect(() => merklePath(hash, at(other), 900, other.record(3), { memo, expectedRoot: other.root() })).toThrow(/name the tree/);
    expect(() => merklePath(hash, at(other), 900, other.record(3), { memo: new Map() as unknown as UpperMemo, tree: dust })).toThrow(/UpperMemo/);
    expect(() => new UpperMemo({ name: "" })).toThrow(/name/);
    expect(() => new UpperMemo({} as TreeId)).toThrow(/name/);
    expect(memo.tree).toBe("preprod/zswap");
    // The second tree with a memo of its own.
    const own = new UpperMemo(dust);
    expect(hex(merklePath(hash, at(other), 900, other.record(3), { memo: own, tree: dust, expectedRoot: other.root() }).root)).toBe(hex(other.root()));
  });

  it("a refreshed path reads its kept nodes: at 40,000 positions it hashes 199 nodes with the memo and 351 without", () => {
    const tree = appended(40_000);
    const memo = new UpperMemo(commitments);
    merklePath(fakeHash(), at(tree), 39_990, tree.record(156), { memo, tree: commitments, expectedRoot: tree.root() });
    for (let i = 40_000; i < 40_100; i++) tree.append(valueAt(i));
    const nodes = (options: { memo?: UpperMemo; tree?: typeof commitments }): number => {
      const hash = fakeHash();
      const path = merklePath(hash, at(tree), 39_990, tree.record(156), { ...options, expectedRoot: tree.root() });
      expect(hex(path.root)).toBe(hex(tree.root()));
      return hash.nodes;
    };
    // The open group (164 positions filled: 167 nodes) and the 32 of the check, with the memo; without it, also the
    // four subtrees to the left of the path (groups 152 to 155, 144 to 151, 128 to 143 and 0 to 127: 152 nodes).
    expect(nodes({ memo, tree: commitments })).toBe(167 + 32);
    expect(nodes({})).toBe(167 + 32 + 3 + 7 + 15 + 127);
  });

  it("a path from the roots alone, as a tree whose leaves change in place takes it: what it hashes at two sizes", () => {
    // The newest position of a tree of `size`, from published roots only (the closed roots stand-ins: their values do
    // not change what is hashed).
    const nodes = (size: number): number => {
      const hash = fakeHash();
      const full = Math.floor(size / GROUP_SIZE);
      const filled = size - full * GROUP_SIZE;
      const closedRoots = new Uint8Array(full * NODE_BYTES);
      for (let g = 0; g < full; g++) closedRoots.set(hash.leaf(valueAt(g, 77)), g * NODE_BYTES);
      const record = new Uint8Array(GROUP_SIZE * NODE_BYTES);
      for (let s = 0; s < filled; s++) record.set(valueAt(full * GROUP_SIZE + s), s * NODE_BYTES);
      const roots = { size, closedRoots, openRoot: groupRootOf(fakeHash(), record, filled) };
      merklePath(hash, roots, size - 1, record, { tree: { name: "generations", inPlace: true } });
      return hash.nodes;
    };
    // 10,392 generation records (Mainnet's era, 2026-11-23): the open group of 152 (154 nodes), the full groups to the
    // left of the path (32 to 39 and 0 to 31: 7 + 31 nodes) and the 32 of the check.
    expect(nodes(10_392)).toBe(154 + 7 + 31 + 32);
    // A million: 64 in the open group (65 nodes), the 3,906 full groups to the left of the path in six subtrees
    // (3,906 − 6 nodes), and the check.
    expect(nodes(1_000_000)).toBe(65 + 3_900 + 32);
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

  it("an expected root that is not 32 bytes is not reached", () => {
    expect(() => merklePath(hash, roots, position, tree.record(2), { expectedRoot: root.subarray(0, 31) })).toThrow(/expected root/);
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
