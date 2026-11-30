import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generationValue, ledgerTreeHash } from "../../../src/ledger/merkle-hash.js";
import { GROUP_SIZE, GroupedTree, NODE_BYTES, rootFromStored, type TreeHash } from "../../../src/private-sync/merkle/index.js";
import { generationRecord, LEDGER_HASH, TREE_HASH, type TreeName } from "./chain-trees.js";
import { hex } from "./fake-hash.js";

/**
 * The library's roots against the roots `core-ledger-state` stored on Mainnet and Preprod (`fixtures/*.json`, written
 * by `fixtures/extract.ts` from UmbraDB databases of those networks, with the statements that read them). Each fixture
 * restores its trees at its start (`GroupedTree.restore`, and `loadRecord` for a full group a leaf is rewritten in),
 * checks the restored root against the stored one, then applies each listed height's appends and in-place rewrites and
 * checks every tree's size and root against the stored ones there. The heights left out store the values of the height
 * before (the script checked it).
 *
 * - `mainnet-zswap`: Mainnet's Zswap tree from 3,200,000 (32,777 commitments) to 3,500,000 (34,682), across the ledger
 *   v8 to v9 upgrade at 3,346,139, which keeps it.
 * - `mainnet-dust-era-start`: both Dust trees from empty at 3,346,139, the first height of the v9 era, through the first
 *   1,725 first coins.
 * - `mainnet-dust-later`: both Dust trees restored at 3,346,187 (6,805 each) to 3,347,600, with generation records
 *   rewritten in place.
 * - `preprod-dust-era-start`: both Dust trees from empty at 3,348,434 (whose block re-creates 100 first coins) to
 *   3,352,000; each appended generation record is kept, and its value computed here.
 */

interface TreeEntry {
  readonly append?: string;
  readonly records?: readonly Record<string, string | null>[];
  readonly set?: readonly [number, string, Record<string, string | null>][];
  readonly size: number;
  readonly root: string;
}

interface Fixture {
  readonly about: string;
  readonly network: string;
  readonly era: string | null;
  readonly trees: readonly TreeName[];
  readonly from: number;
  readonly to: number;
  readonly start: Record<string, unknown>;
  readonly blocks: readonly (Readonly<Record<string, unknown>> & { readonly height: number })[];
}

const NAMES = ["mainnet-zswap", "mainnet-dust-era-start", "mainnet-dust-later", "preprod-dust-era-start"] as const;

const load = (name: string): Fixture => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as Fixture;

/** A fixture's generation record, as `generationValue` takes it. */
const recordOf = (r: Record<string, string | null>) =>
  generationRecord({ value: BigInt(r.value!), owner: BigInt(r.owner!), nonce: r.nonce!, dtime: r.dtime === null ? undefined : new Date(Number(r.dtime) * 1000) });

const valuesOf = (text: string): Uint8Array[] => {
  const bytes = Buffer.from(text, "base64");
  return Array.from({ length: bytes.length / NODE_BYTES }, (_, i) => Uint8Array.from(bytes.subarray(i * NODE_BYTES, (i + 1) * NODE_BYTES)));
};

/** Restores `fixture`'s trees at its start, with `hash`. */
function restore(fixture: Fixture, hash: TreeHash): Record<string, GroupedTree> {
  const trees: Record<string, GroupedTree> = {};
  for (const name of fixture.trees) {
    const entry = fixture.start[name] as { size: number; closedRoots: string; openValues: string; root?: string; records?: Record<string, string> };
    const tree = GroupedTree.restore(
      hash,
      { size: entry.size, closedRoots: Buffer.from(entry.closedRoots, "base64"), openValues: Buffer.from(entry.openValues, "base64") },
      { inPlace: name === "dust-generation" },
    );
    for (const [group, record] of Object.entries(entry.records ?? {})) tree.loadRecord(Number(group), Buffer.from(record, "base64"));
    trees[name] = tree;
  }
  return trees;
}

/** Replays `fixture` and returns the problems, and what it did. */
function replay(fixture: Fixture, hash: TreeHash): { problems: string[]; heights: number; appended: number; rewritten: number; byte31: number } {
  const trees = restore(fixture, hash);
  const problems: string[] = [];
  let appended = 0;
  let rewritten = 0;
  let byte31 = 0;
  for (const name of fixture.trees) {
    const root = (fixture.start[name] as { root?: string }).root;
    if (root !== undefined && hex(trees[name]!.root()) !== hex(rootFromStored(Buffer.from(root, "hex")))) problems.push(`${name}: the restored root`);
  }
  for (const block of fixture.blocks) {
    for (const name of fixture.trees) {
      const entry = block[name] as TreeEntry | undefined;
      if (entry === undefined) continue;
      const tree = trees[name]!;
      tree.commit();
      const before = Array.from({ length: tree.groups }, (_, g) => [hex(tree.groupRoot(g)), tree.hasRecord(g) ? hex(tree.record(g)) : null] as const);
      const touched = new Set<number>();
      const values = entry.append === undefined ? [] : valuesOf(entry.append);
      values.forEach((value, i) => {
        const record = entry.records?.[i];
        if (record !== undefined && hex(generationValue(LEDGER_HASH, recordOf(record))) !== hex(value)) {
          problems.push(`${name} at ${block.height}: appended record ${i} has another value`);
        }
        if (value[NODE_BYTES - 1] !== 0) byte31++;
        touched.add(Math.floor(tree.append(value) / GROUP_SIZE));
        appended++;
      });
      for (const [position, value, record] of entry.set ?? []) {
        if (hex(generationValue(LEDGER_HASH, recordOf(record))) !== value) problems.push(`${name} at ${block.height}: rewritten record ${position} has another value`);
        tree.set(position, Buffer.from(value, "hex"));
        touched.add(Math.floor(position / GROUP_SIZE));
        rewritten++;
      }
      const { groups } = tree.commit();
      if (hex(Uint8Array.from(groups)) !== hex(Uint8Array.from([...touched].sort((a, b) => a - b)))) problems.push(`${name} at ${block.height}: commit reports groups ${groups}`);
      // A group no change touched keeps its record and root.
      before.forEach(([root, record], g) => {
        if (!touched.has(g) && (hex(tree.groupRoot(g)) !== root || (record !== null && hex(tree.record(g)) !== record))) {
          problems.push(`${name} at ${block.height}: untouched group ${g} changed`);
        }
      });
      if (tree.size !== entry.size) problems.push(`${name} at ${block.height}: size ${tree.size}, stored ${entry.size}`);
      else if (hex(tree.root()) !== hex(rootFromStored(Buffer.from(entry.root, "hex")))) problems.push(`${name} at ${block.height}: the root is not the stored one`);
      if (problems.length > 20) return { problems, heights: 0, appended, rewritten, byte31 };
    }
  }
  return { problems, heights: fixture.blocks.length, appended, rewritten, byte31 };
}

describe("the library's roots are the roots stored on Mainnet and Preprod", () => {
  for (const name of NAMES) {
    const fixture = load(name);
    it(`${name}: ${fixture.about}`, () => {
      const { problems, heights, appended, rewritten } = replay(fixture, TREE_HASH);
      expect(problems).toEqual([]);
      expect(heights).toBe(fixture.blocks.length);
      expect(appended).toBeGreaterThan(0);
      if (name === "mainnet-dust-later" || name === "preprod-dust-era-start") expect(rewritten).toBeGreaterThan(0);
    });
  }

  it("the fixtures hold what the spec asks: across the v8 to v9 upgrade, from each era's first height, rewrites in place", () => {
    const zswap = load("mainnet-zswap");
    expect(zswap.blocks.some((b) => b.height < 3_346_139) && zswap.blocks.some((b) => b.height >= 3_346_139)).toBe(true);
    expect(load("mainnet-dust-era-start").from).toBe(3_346_139);
    expect(load("preprod-dust-era-start").from).toBe(3_348_434);
    expect(load("preprod-dust-era-start").blocks[0]).toMatchObject({ height: 3_348_434, "dust-generation": { size: 100 } });
  });

  it("control: a Dust commitment taken whole as its leaf (byte 31 kept) gives other roots than the stored ones", () => {
    const fixture = load("mainnet-dust-era-start");
    const whole: TreeHash = { leaf: (value) => Uint8Array.from(value), node: ledgerTreeHash(LEDGER_HASH).node };
    const kept = replay({ ...fixture, trees: ["dust-commitment"] }, whole);
    expect(kept.problems.length).toBeGreaterThan(0);
    // The stored commitments do have byte 31 set: the leaf drops it.
    expect(replay({ ...fixture, trees: ["dust-commitment"] }, TREE_HASH).byte31).toBeGreaterThan(1_000);
  });
});
