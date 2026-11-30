import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  degrade,
  directions,
  GROUP_SIZE,
  groupRootOf,
  merklePath,
  NODE_BYTES,
  rootFromPath,
  rootFromStored,
  upperSiblings,
} from "../../../src/private-sync/merkle/index.js";
import { TREE_HASH } from "./chain-trees.js";

/**
 * The Merkle path vectors a client developer runs (`test/private-sync/vectors/merkle-path/`, written by its
 * `write-vectors.ts` from Mainnet's Zswap tree after block 3,499,992): what a wallet is given (the tree's size, the full
 * groups' roots, the open root, its position and its group's record) and what it computes (its leaf, 32 siblings,
 * direction bits and the root, which is the root the chain stored there). Checked with the ledger's hash.
 */

interface Vector {
  readonly about: string;
  readonly given: {
    readonly size: number;
    readonly closedRoots: string;
    readonly openRoot: string;
    readonly position: number;
    readonly record: string;
    readonly root: string;
    readonly storedRoot: string;
  };
  readonly computed: {
    readonly group: number;
    readonly slot: number;
    readonly filled: number;
    readonly groupRoot: string;
    readonly leaf: string;
    readonly siblings: readonly string[];
    readonly goesLeft: readonly boolean[];
    readonly root: string;
  };
}

const bytes = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
const hex = (value: Uint8Array): string => Buffer.from(value).toString("hex");

for (const name of ["full-group", "open-group"]) {
  const v = JSON.parse(readFileSync(new URL(`../vectors/merkle-path/${name}.json`, import.meta.url), "utf8")) as Vector;
  describe(`the Merkle path vector ${name}`, () => {
    const { given, computed } = v;
    const roots = { size: given.size, closedRoots: bytes(given.closedRoots), openRoot: bytes(given.openRoot) };
    const record = bytes(given.record);

    it("its given parts are consistent: sizes, the group and slot, the stored root", () => {
      expect(roots.closedRoots.length).toBe(Math.floor(given.size / GROUP_SIZE) * NODE_BYTES);
      expect(record.length).toBe(GROUP_SIZE * NODE_BYTES);
      expect(computed.group).toBe(Math.floor(given.position / GROUP_SIZE));
      expect(computed.slot).toBe(given.position % GROUP_SIZE);
      expect(computed.filled).toBe(Math.min(GROUP_SIZE, given.size - computed.group * GROUP_SIZE));
      // Past the filled positions the record is zero.
      expect(record.subarray(computed.filled * NODE_BYTES).every((b) => b === 0)).toBe(true);
      expect(hex(rootFromStored(bytes(given.storedRoot)))).toBe(given.root);
    });

    it("the group's record hashes to its group's root, a full group's in the file or the open root", () => {
      const groupRoot = groupRootOf(TREE_HASH, record, computed.filled);
      expect(hex(groupRoot)).toBe(computed.groupRoot);
      const published =
        computed.filled === GROUP_SIZE ? given.closedRoots.slice(computed.group * 64, (computed.group + 1) * 64) : given.openRoot;
      expect(hex(groupRoot)).toBe(published);
    });

    it("the leaf, the 32 siblings, the direction bits and the root are the ones computed from the given parts", () => {
      const path = merklePath(TREE_HASH, roots, given.position, record, { expectedRoot: bytes(given.root) });
      expect(hex(path.leaf)).toBe(computed.leaf);
      expect(computed.leaf).toBe(hex(degrade(record.subarray(computed.slot * NODE_BYTES, (computed.slot + 1) * NODE_BYTES))));
      expect(path.siblings.map(hex)).toEqual(computed.siblings);
      expect(path.goesLeft).toEqual(computed.goesLeft);
      expect(directions(given.position)).toEqual(computed.goesLeft);
      expect(hex(path.root)).toBe(computed.root);
      expect(computed.root).toBe(given.root);
      expect(upperSiblings(TREE_HASH, roots, computed.group).map(hex)).toEqual(computed.siblings.slice(8));
      expect(hex(rootFromPath(TREE_HASH, bytes(computed.leaf), given.position, computed.siblings.map(bytes)))).toBe(given.root);
    });
  });
}
