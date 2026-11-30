import { describe, expect, it } from "vitest";
import {
  degrade,
  GROUP_RECORD_BYTES,
  GROUP_SIZE,
  GroupedTree,
  NODE_BYTES,
  TREE_CAPACITY,
  zeroNode,
} from "../../../src/private-sync/merkle/index.js";
import { fakeHash, hex, naiveNode, naiveRoot, valueAt, ZERO } from "./fake-hash.js";

/**
 * The server's half (`GroupedTree`) against the ledger's rules written plainly (`naiveRoot`), with a cheap stand-in
 * hash: the root, each group's record and root, the full groups' roots and the open one, at sizes around a group's and
 * a power of two's edges; what one block costs in hashes; leaves changed in place; restoring from the full groups'
 * roots and the open group's values; and the refusals.
 */

const SIZES = [0, 1, 2, 3, 255, 256, 257, 511, 512, 513, 1000, 65_535, 65_536, 65_537];

const values = (n: number, seed = 0): Uint8Array[] => Array.from({ length: n }, (_, i) => valueAt(i, seed));

function built(n: number, options: { inPlace?: boolean } = {}, seed = 0): { tree: GroupedTree; vs: Uint8Array[] } {
  const hash = fakeHash();
  const tree = new GroupedTree(hash, options);
  const vs = values(n, seed);
  for (const v of vs) tree.append(v);
  return { tree, vs };
}

describe("a grouped tree against the ledger's rules", () => {
  it("an empty tree: size 0, no groups, root and open root zero", () => {
    const tree = new GroupedTree(fakeHash());
    expect([tree.size, tree.groups, tree.fullGroups, tree.inPlace]).toEqual([0, 0, 0, false]);
    expect(hex(tree.root())).toBe(hex(ZERO));
    expect(hex(tree.openRoot())).toBe(hex(ZERO));
    expect(tree.closedRoots()).toHaveLength(0);
    expect(tree.commit()).toEqual({ groups: [], hashes: 0 });
    expect(tree.state()).toEqual({ size: 0, closedRoots: new Uint8Array(0), openValues: new Uint8Array(0) });
    expect(hex(zeroNode())).toBe(hex(ZERO));
  });

  for (const n of SIZES) {
    it(`${n} positions: the root, every group's record and root, the closed roots and the open root`, () => {
      const hash = fakeHash();
      const { tree, vs } = built(n);
      expect(tree.size).toBe(n);
      expect(tree.groups).toBe(Math.ceil(n / GROUP_SIZE));
      expect(tree.fullGroups).toBe(Math.floor(n / GROUP_SIZE));
      expect(hex(tree.root())).toBe(hex(naiveRoot(hash, vs)));
      const closed = tree.closedRoots();
      expect(closed.length).toBe(tree.fullGroups * NODE_BYTES);
      for (let g = 0; g < tree.groups; g++) {
        const record = tree.record(g);
        expect(record.length).toBe(GROUP_RECORD_BYTES);
        for (let s = 0; s < GROUP_SIZE; s++) {
          const p = g * GROUP_SIZE + s;
          expect(hex(record.subarray(s * NODE_BYTES, (s + 1) * NODE_BYTES))).toBe(hex(p < n ? vs[p]! : ZERO));
        }
        const root = naiveNode(hash, vs, 8, g);
        expect(hex(tree.groupRoot(g))).toBe(hex(root));
        if (g < tree.fullGroups) expect(hex(closed.subarray(g * NODE_BYTES, (g + 1) * NODE_BYTES))).toBe(hex(root));
      }
      const open = n % GROUP_SIZE === 0 ? ZERO : naiveNode(hash, vs, 8, Math.floor(n / GROUP_SIZE));
      expect(hex(tree.openRoot())).toBe(hex(open));
      if (n > 0) expect(hex(tree.value(n - 1))).toBe(hex(vs[n - 1]!));
    });
  }

  it("roots read after every append equal a tree built at once: each prefix's root is its own", () => {
    const hash = fakeHash();
    const tree = new GroupedTree(fakeHash());
    const vs = values(600, 7);
    for (let i = 0; i < vs.length; i++) {
      tree.append(vs[i]!);
      if (i % 37 === 0 || i === 255 || i === 256 || i === 511) expect(hex(tree.root()), `size ${i + 1}`).toBe(hex(naiveRoot(hash, vs.slice(0, i + 1))));
    }
    expect(hex(tree.closedRoots(1, 2))).toBe(hex(tree.groupRoot(1)));
  });
});

describe("what a block costs", () => {
  it("one append into a group already hashed: 8 hashes in the group and 24 above it", () => {
    const hash = fakeHash();
    const tree = new GroupedTree(hash);
    for (const v of values(300)) tree.append(v);
    tree.commit();
    const before = hash.nodes;
    tree.append(valueAt(300));
    expect(tree.commit()).toEqual({ groups: [1], hashes: 32 });
    expect(hash.nodes - before).toBe(32);
  });

  it("a group filled in one block: 255 hashes in it and 24 above it", () => {
    const hash = fakeHash();
    const tree = new GroupedTree(hash);
    for (const v of values(256)) tree.append(v);
    tree.commit();
    for (let i = 256; i < 512; i++) tree.append(valueAt(i));
    expect(tree.commit()).toEqual({ groups: [1], hashes: 255 + 24 });
  });

  it("100 groups filled in one block share the nodes above them: fewer than 100 × 24 hashes above", () => {
    const hash = fakeHash();
    const tree = new GroupedTree(hash);
    for (let i = 0; i < 100 * GROUP_SIZE; i++) tree.append(valueAt(i));
    const { groups, hashes } = tree.commit();
    expect(groups).toEqual(Array.from({ length: 100 }, (_, g) => g));
    // 255 a group, then the levels above: 50 + 25 + 13 + 7 + 4 + 2 + 1 and one a level up to the root.
    expect(hashes).toBe(100 * 255 + 50 + 25 + 13 + 7 + 4 + 2 + 1 + 17);
  });

  it("nothing changed: a commit hashes nothing and reports no group", () => {
    const { tree } = built(700);
    tree.commit();
    tree.root();
    expect(tree.commit()).toEqual({ groups: [], hashes: 0 });
  });
});

describe("leaves changed in place (the generation tree)", () => {
  it("one leaf rewritten in a full group: 32 hashes; its group's record and root change, the others' do not", () => {
    const hash = fakeHash();
    const { tree, vs } = built(1000, { inPlace: true });
    tree.commit();
    const records = Array.from({ length: tree.groups }, (_, g) => hex(tree.record(g)));
    const roots = Array.from({ length: tree.groups }, (_, g) => hex(tree.groupRoot(g)));
    const changed = valueAt(1, 99);
    tree.set(300, changed);
    vs[300] = changed;
    expect(tree.commit()).toEqual({ groups: [1], hashes: 32 });
    expect(hex(tree.root())).toBe(hex(naiveRoot(hash, vs)));
    for (let g = 0; g < tree.groups; g++) {
      expect(hex(tree.record(g)) === records[g], `group ${g}'s record`).toBe(g !== 1);
      expect(hex(tree.groupRoot(g)) === roots[g], `group ${g}'s root`).toBe(g !== 1);
    }
    expect(hex(tree.value(300))).toBe(hex(changed));
  });

  it("leaves rewritten in the open group and appends in the same block", () => {
    const hash = fakeHash();
    const { tree, vs } = built(600, { inPlace: true });
    tree.commit();
    tree.set(599, valueAt(0, 5));
    vs[599] = valueAt(0, 5);
    tree.set(0, valueAt(1, 5));
    vs[0] = valueAt(1, 5);
    for (let i = 600; i < 620; i++) {
      tree.append(valueAt(i));
      vs.push(valueAt(i));
    }
    expect(tree.commit().groups).toEqual([0, 2]);
    expect(hex(tree.root())).toBe(hex(naiveRoot(hash, vs)));
  });

  it("a value rewritten with the value it holds changes nothing: no group reported, nothing hashed", () => {
    const hash = fakeHash();
    const tree = new GroupedTree(hash, { inPlace: true });
    for (const v of values(1000)) tree.append(v);
    tree.commit();
    const root = hex(tree.root());
    const before = hash.nodes;
    tree.set(300, tree.value(300));
    tree.set(999, valueAt(999));
    expect(tree.commit()).toEqual({ groups: [], hashes: 0 });
    expect(hash.nodes).toBe(before);
    expect(hex(tree.root())).toBe(root);
  });

  it("refused in an append-only tree, and outside the filled positions", () => {
    const { tree } = built(10);
    expect(() => tree.set(0, valueAt(0))).toThrow(/cannot change in place/);
    const inPlace = built(10, { inPlace: true }).tree;
    expect(() => inPlace.set(10, valueAt(0))).toThrow(RangeError);
    expect(() => inPlace.set(-1, valueAt(0))).toThrow(RangeError);
    expect(() => inPlace.set(0.5, valueAt(0))).toThrow(RangeError);
    expect(() => inPlace.set(0, new Uint8Array(31))).toThrow(/32 bytes/);
  });
});

describe("restoring a tree", () => {
  for (const n of [0, 1, 255, 256, 257, 1000, 65_537]) {
    it(`${n} positions: restored from the full groups' roots and the open group's values, it has the same roots and goes on the same`, () => {
      const { tree } = built(n);
      const state = tree.state();
      const hash = fakeHash();
      const restored = GroupedTree.restore(hash, state);
      // Only the open group is hashed (255 at most), and the nodes above the groups (one a group, up to 24 levels).
      expect(hash.nodes).toBeLessThanOrEqual(255 + restored.groups + 24);
      expect(restored.commit()).toEqual({ groups: [], hashes: 0 });
      expect([restored.size, restored.groups, restored.fullGroups]).toEqual([tree.size, tree.groups, tree.fullGroups]);
      expect(hex(restored.root())).toBe(hex(tree.root()));
      expect(hex(restored.closedRoots())).toBe(hex(tree.closedRoots()));
      expect(hex(restored.openRoot())).toBe(hex(tree.openRoot()));
      for (let i = n; i < n + 300; i++) {
        tree.append(valueAt(i));
        restored.append(valueAt(i));
      }
      expect(hex(restored.root())).toBe(hex(tree.root()));
      expect(hex(restored.closedRoots())).toBe(hex(tree.closedRoots()));
    });
  }

  it("without records a full group's record cannot be read, nor its leaves changed; with them, both", () => {
    const { tree } = built(700, { inPlace: true });
    const bare = GroupedTree.restore(fakeHash(), tree.state(), { inPlace: true });
    expect(() => bare.record(0)).toThrow(/was not restored/);
    expect(() => bare.value(5)).toThrow(/was not restored/);
    expect(() => bare.set(5, valueAt(5, 1))).toThrow(/was not restored/);
    expect(hex(bare.record(2))).toBe(hex(tree.record(2)));
    expect(() => bare.state(true)).toThrow(/was not restored/);

    const hash = fakeHash();
    const full = GroupedTree.restore(hash, tree.state(true), { inPlace: true });
    expect(hex(full.record(1))).toBe(hex(tree.record(1)));
    const before = hash.nodes;
    full.set(300, valueAt(3, 3));
    tree.set(300, valueAt(3, 3));
    // A restored full group is hashed whole the first time one of its leaves changes.
    expect(full.commit()).toEqual({ groups: [1], hashes: 255 + 24 });
    expect(hash.nodes - before).toBe(279);
    expect(hex(full.root())).toBe(hex(tree.root()));
    full.set(301, valueAt(4, 3));
    tree.set(301, valueAt(4, 3));
    expect(full.commit().hashes).toBe(32);
    expect(hex(full.root())).toBe(hex(tree.root()));
  });

  it("records given to a restore are checked against their groups' roots when asked, and trusted by default", () => {
    const { tree } = built(700, { inPlace: true });
    const state = tree.state(true);
    const records = Uint8Array.from(state.closedRecords!);
    records[GROUP_RECORD_BYTES + 5] = records[GROUP_RECORD_BYTES + 5]! ^ 1; // group 1's record, one byte wrong
    expect(() => GroupedTree.restore(fakeHash(), { ...state, closedRecords: records }, { inPlace: true, checkRecords: true })).toThrow(
      "the record given for group 1 does not hash to its root",
    );
    // By default the records are taken as they are, unhashed: the wrong one is served as given.
    const trusted = GroupedTree.restore(fakeHash(), { ...state, closedRecords: records }, { inPlace: true });
    expect(hex(trusted.record(1))).toBe(hex(records.subarray(GROUP_RECORD_BYTES, 2 * GROUP_RECORD_BYTES)));
    // Checked: 255 hashes a full group besides the restore's own; the nodes the check made are kept by an in-place
    // tree, so a rewritten leaf then costs 8 + 24.
    const plain = fakeHash();
    GroupedTree.restore(plain, state, { inPlace: true });
    const hash = fakeHash();
    const checked = GroupedTree.restore(hash, state, { inPlace: true, checkRecords: true });
    expect(hash.nodes).toBe(plain.nodes + 2 * 255);
    expect(checked.commit()).toEqual({ groups: [], hashes: 0 });
    checked.set(300, valueAt(9, 9));
    tree.set(300, valueAt(9, 9));
    expect(checked.commit()).toEqual({ groups: [1], hashes: 32 });
    expect(hex(checked.root())).toBe(hex(tree.root()));
    // An append-only tree is checked the same, and keeps the records; with no records there is nothing to check.
    const appendOnly = built(700).tree;
    const wrong = Uint8Array.from(appendOnly.state(true).closedRecords!);
    wrong[7] = wrong[7]! ^ 1;
    expect(() => GroupedTree.restore(fakeHash(), { ...appendOnly.state(), closedRecords: wrong }, { checkRecords: true })).toThrow(/group 0/);
    const restored = GroupedTree.restore(fakeHash(), appendOnly.state(true), { checkRecords: true });
    expect(hex(restored.record(1))).toBe(hex(appendOnly.record(1)));
    expect(hex(GroupedTree.restore(fakeHash(), appendOnly.state(), { checkRecords: true }).root())).toBe(hex(appendOnly.root()));
  });

  it("a full group's record loaded later is checked against its root, then serves and changes in place", () => {
    const { tree } = built(700, { inPlace: true });
    const hash = fakeHash();
    const bare = GroupedTree.restore(hash, tree.state(), { inPlace: true });
    expect([bare.hasRecord(0), bare.hasRecord(1), bare.hasRecord(2)]).toEqual([false, false, true]);
    const wrong = tree.record(1);
    wrong[5] = wrong[5]! ^ 1;
    expect(() => bare.loadRecord(1, wrong)).toThrow(/does not hash to its root/);
    expect(bare.hasRecord(1)).toBe(false);
    expect(() => bare.loadRecord(1, new Uint8Array(100))).toThrow(/8192 bytes/);
    expect(() => bare.loadRecord(2, tree.record(2))).toThrow(RangeError);
    bare.loadRecord(1, tree.record(1));
    expect(bare.hasRecord(1)).toBe(true);
    expect(() => bare.loadRecord(1, tree.record(1))).toThrow(/loaded already/);
    expect(hex(bare.record(1))).toBe(hex(tree.record(1)));
    bare.commit();
    // Its nodes were kept by the check, so a rewritten leaf costs 8 + 24 hashes.
    bare.set(300, valueAt(9, 9));
    tree.set(300, valueAt(9, 9));
    expect(bare.commit()).toEqual({ groups: [1], hashes: 32 });
    expect(hex(bare.root())).toBe(hex(tree.root()));
    // An append-only tree keeps the record but not the nodes.
    const appendOnly = built(700).tree;
    const restored = GroupedTree.restore(fakeHash(), appendOnly.state());
    restored.loadRecord(0, appendOnly.record(0));
    expect(hex(restored.record(0))).toBe(hex(appendOnly.record(0)));
  });

  it("keeps copies of what it is restored from, a Buffer's views included", () => {
    const { tree } = built(700, { inPlace: true });
    const state = tree.state(true);
    const roots = Buffer.from(state.closedRoots);
    const records = Buffer.from(state.closedRecords!);
    const record = Buffer.from(tree.record(1));
    const restored = GroupedTree.restore(fakeHash(), { ...state, closedRoots: roots, closedRecords: records }, { inPlace: true });
    const bare = GroupedTree.restore(fakeHash(), { size: state.size, closedRoots: roots, openValues: state.openValues }, { inPlace: true });
    bare.loadRecord(1, record);
    roots.fill(0);
    records.fill(0);
    record.fill(0);
    expect(hex(restored.closedRoots())).toBe(hex(tree.closedRoots()));
    expect(hex(restored.record(0))).toBe(hex(tree.record(0)));
    expect(hex(bare.record(1))).toBe(hex(tree.record(1)));
    expect(hex(bare.root())).toBe(hex(tree.root()));
  });

  it("refuses a state whose parts do not match its size", () => {
    const { tree } = built(300);
    const state = tree.state(true);
    const hash = fakeHash();
    expect(() => GroupedTree.restore(hash, { ...state, size: 301 })).toThrow(/open values/);
    expect(() => GroupedTree.restore(hash, { ...state, size: 600 })).toThrow(/full groups' roots/);
    expect(() => GroupedTree.restore(hash, { ...state, closedRecords: new Uint8Array(10) })).toThrow(/records/);
    expect(() => GroupedTree.restore(hash, { ...state, size: -1 })).toThrow(/out of range/);
    expect(() => GroupedTree.restore(hash, { ...state, size: TREE_CAPACITY + 1 })).toThrow(/out of range/);
  });
});

describe("an append-only tree that drops its full groups' records", () => {
  /** The groups whose record the tree holds. */
  const held = (tree: GroupedTree): number[] => Array.from({ length: tree.groups }, (_, g) => g).filter((g) => tree.hasRecord(g));

  it("holds only the open group's record after 40 groups, and after a restore and 10 more; its roots are those of a tree that keeps them", () => {
    const tree = new GroupedTree(fakeHash(), { dropFullRecords: true });
    const kept = new GroupedTree(fakeHash());
    for (let i = 0; i < 40 * GROUP_SIZE + 7; i++) {
      tree.append(valueAt(i));
      kept.append(valueAt(i));
    }
    expect(tree.commit()).toEqual(kept.commit());
    expect([tree.fullGroups, held(tree)]).toEqual([40, [40]]);
    expect(held(kept)).toHaveLength(41);
    expect(hex(tree.root())).toBe(hex(kept.root()));
    expect(hex(tree.closedRoots())).toBe(hex(kept.closedRoots()));
    expect(hex(tree.openRoot())).toBe(hex(kept.openRoot()));
    expect(hex(tree.record(40))).toBe(hex(kept.record(40)));
    expect(tree.state()).toEqual(kept.state());

    const restored = GroupedTree.restore(fakeHash(), tree.state(), { dropFullRecords: true });
    for (let i = 40 * GROUP_SIZE + 7; i < 50 * GROUP_SIZE; i++) {
      restored.append(valueAt(i));
      kept.append(valueAt(i));
    }
    restored.commit();
    // A size that is a multiple of 256: no open group, and no record held at all.
    expect([restored.fullGroups, held(restored)]).toEqual([50, []]);
    expect(hex(restored.root())).toBe(hex(kept.root()));
    expect(hex(restored.closedRoots())).toBe(hex(kept.closedRoots()));
    restored.append(valueAt(50 * GROUP_SIZE));
    expect(held(restored)).toEqual([50]);
  });

  it("keeps a group's values until the group is hashed, so a group filled and read in one block has its root", () => {
    const tree = new GroupedTree(fakeHash(), { dropFullRecords: true });
    const kept = new GroupedTree(fakeHash());
    for (let i = 0; i < 300; i++) {
      tree.append(valueAt(i));
      kept.append(valueAt(i));
    }
    // Group 0 filled and not hashed yet: its record is still held.
    expect(tree.hasRecord(0)).toBe(true);
    expect(hex(tree.groupRoot(0))).toBe(hex(kept.groupRoot(0)));
    expect(tree.hasRecord(0)).toBe(false);
  });

  it("refuses to read a full group's record or value, to load one, to be restored with records, and to change leaves in place", () => {
    const { tree: source } = built(700);
    const tree = GroupedTree.restore(fakeHash(), source.state(), { dropFullRecords: true });
    expect(() => tree.record(0)).toThrow("group 0's record is not kept by this tree");
    expect(() => tree.value(5)).toThrow("group 0's record is not kept by this tree");
    expect(() => tree.state(true)).toThrow(/is not kept by this tree/);
    expect(() => tree.loadRecord(1, source.record(1))).toThrow("this tree keeps no full group's record");
    expect(hex(tree.record(2))).toBe(hex(source.record(2)));
    expect(() => GroupedTree.restore(fakeHash(), source.state(true), { dropFullRecords: true })).toThrow(
      "a tree that keeps no full group's record is restored without records",
    );
    expect(() => new GroupedTree(fakeHash(), { inPlace: true, dropFullRecords: true })).toThrow(RangeError);
  });
});

describe("refusals", () => {
  it("a value that is not 32 bytes, and groups and positions outside the tree", () => {
    const { tree } = built(300);
    expect(() => tree.append(new Uint8Array(33))).toThrow(/32 bytes/);
    expect(() => degrade(new Uint8Array(31))).toThrow(/32 bytes/);
    expect(() => tree.record(2)).toThrow(RangeError);
    expect(() => tree.groupRoot(-1)).toThrow(RangeError);
    expect(() => tree.value(300)).toThrow(RangeError);
    expect(() => tree.closedRoots(0, 2)).toThrow(RangeError);
    expect(() => tree.closedRoots(1, 0)).toThrow(RangeError);
    expect(() => tree.closedRoots(-1)).toThrow(RangeError);
    expect(() => tree.closedRoots(0.5)).toThrow(RangeError);
  });

  it("the record, value and roots it gives are copies", () => {
    const { tree } = built(10);
    tree.record(0).fill(1);
    tree.value(0).fill(1);
    tree.groupRoot(0).fill(1);
    tree.root().fill(1);
    tree.closedRoots().fill(1);
    expect(hex(tree.value(0))).toBe(hex(valueAt(0)));
    expect(hex(tree.root())).toBe(hex(naiveRoot(fakeHash(), values(10))));
  });
});
