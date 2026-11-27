import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";

import { directions, GROUP_SIZE, groupRootOf, merklePath, NODE_BYTES, rootFromPath } from "../../../src/private-sync/merkle/index.js";
import { bytesOfCells, IPIR_SP_1, parseManifest, pathOf, recordCells, recordOfRow, treeSize } from "../../../src/private-sync/tables/index.js";
import { type DustChain, fieldBytes, ledger, ledgerHash, PARAMETERS, testChain } from "./dust-chain.js";

/**
 * The Dust commitment path vectors (`test/private-sync/vectors/dust-commitment-path/`, written by its
 * `write-vectors.ts`) against the code a wallet runs and against the tests' chain they come from.
 *
 * - `groups.json`: the manifest parsed, `leaves` the tree's size, each read's place, the record from the row's cells,
 *   its slot (all 32 bytes, one with byte 31 not 0), its group's root (a closed root of `file/paths`, or `openRoot`),
 *   the 32 siblings, the directions and the root, which is the manifest's and the ledger's own; the open position again
 *   after its group closed.
 * - `check.json`: each chain's end, its commitment the ledger's for that coin; each candidate read, the commitment the
 *   wallet derives from its spend entry against the 32 bytes its slot held, equal only for the chains' own coins; the
 *   candidates past `leaves` at height 8.
 */

interface Read {
  readonly position: number;
  readonly group: number;
  readonly slot: number;
  readonly open: boolean;
  readonly table: number;
  readonly row: number;
  readonly blocks: readonly number[];
  readonly firstColumn: number;
  readonly commitment: string;
  readonly record: string;
  readonly siblings: readonly string[];
  readonly goesLeft: readonly boolean[];
  readonly root: string;
}

interface Height {
  readonly height: number;
  readonly manifest: string;
  readonly filePaths: string;
  readonly ledgerRoot: string;
  readonly reads: readonly Read[];
}

interface Walk {
  readonly height: number;
  readonly leaves: number;
  readonly spendsHeight: number;
  readonly calls: readonly (readonly number[])[];
  readonly reads: readonly { readonly position: number; readonly group: number; readonly slot: number; readonly held: string }[];
  readonly chains: readonly {
    readonly name: string;
    readonly first: number;
    readonly steps: readonly number[];
    readonly dropped: readonly number[];
    readonly status: string;
    readonly position: number;
    readonly commitment: string;
    readonly group: number;
    readonly slot: number;
  }[];
}

const load = <T>(name: string): T => JSON.parse(readFileSync(new URL(`../../private-sync/vectors/dust-commitment-path/${name}`, import.meta.url), "utf8")) as T;
const groups = load<{ readonly profile: string; readonly eraFirstHeight: number; readonly heights: readonly Height[] }>("groups.json");
const check = load<{ readonly profile: string; readonly headWalk: Walk; readonly pastLeaves: Walk }>("check.json");

const bytes = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
const hex = (value: Uint8Array): string => Buffer.from(value).toString("hex");

let chain: DustChain;
beforeAll(() => {
  chain = testChain();
}, 120_000);

describe("the Dust commitment path vectors: groups.json", () => {
  it("are two heights of the ipir-sp-1 profile from the era's first block, the open position read again after its group closed", () => {
    expect(groups.profile).toBe(IPIR_SP_1.name);
    expect(groups.eraFirstHeight).toBe(3);
    const [first, later] = groups.heights;
    expect(first!.reads.map((r) => r.open)).toEqual([false, true]);
    expect(later!.reads.map((r) => r.open)).toEqual([false, true]);
    expect(later!.reads[0]!.position).toBe(first!.reads[1]!.position);
    expect(first!.reads.some((r) => bytes(r.commitment)[NODE_BYTES - 1] !== 0)).toBe(true);
  });

  for (const h of groups.heights) {
    it(`at height ${h.height}: the manifest, leaves, the closed roots, and each read's place, record, siblings and root`, () => {
      const manifest = parseManifest("mod-dust", h.manifest, [IPIR_SP_1]);
      expect([manifest.height, manifest.eraFirstHeight]).toEqual([h.height, groups.eraFirstHeight]);
      const entry = manifest.names.paths!;
      expect(entry.root).toBe(h.ledgerRoot);
      expect(h.ledgerRoot).toBe(hex(chain.roots[h.height]!));
      const size = treeSize(manifest, "paths");
      expect(size).toBe(entry.leaves);
      expect(size).toBe(chain.sizes[h.height]);
      const closedRoots = bytes(h.filePaths);
      expect(closedRoots.length).toBe(Math.floor(size / GROUP_SIZE) * NODE_BYTES);
      for (const read of h.reads) {
        const at = `position ${read.position} at ${h.height}`;
        const place = pathOf(manifest, "paths", read.position);
        expect({ group: place.group, slot: place.offset, open: place.open, table: place.place.table, row: place.place.row }, at).toEqual({
          group: read.group,
          slot: read.slot,
          open: read.open,
          table: read.table,
          row: read.row,
        });
        expect([place.place.firstBlock, place.place.firstBlock + 1]).toEqual(read.blocks);
        expect(place.place.firstColumn).toBe(read.firstColumn);
        const record = bytes(read.record);
        const cells = recordCells(record);
        expect(hex(bytesOfCells(cells))).toBe(read.record);
        expect(hex(recordOfRow(IPIR_SP_1, 8192, { rows: entry.rows!, tables: entry.tables! }, read.group, cells))).toBe(read.record);
        // The slot holds the whole commitment, byte 31 included; the chain's own.
        expect(hex(record.subarray(read.slot * NODE_BYTES, (read.slot + 1) * NODE_BYTES)), at).toBe(read.commitment);
        expect(read.commitment).toBe(hex(chain.coins[read.position]!.commitment));
        const filled = Math.min(GROUP_SIZE, size - read.group * GROUP_SIZE);
        expect(record.subarray(filled * NODE_BYTES).every((b) => b === 0)).toBe(true);
        const groupRoot = hex(groupRootOf(ledgerHash, record, filled));
        expect(groupRoot, at).toBe(read.open ? entry.openRoot : hex(closedRoots.subarray(read.group * NODE_BYTES, (read.group + 1) * NODE_BYTES)));
        const roots = { size, closedRoots, openRoot: bytes(entry.openRoot!) };
        const path = merklePath(ledgerHash, roots, read.position, record, { expectedRoot: bytes(entry.root!) });
        expect(path.siblings.map(hex), at).toEqual(read.siblings);
        expect(path.goesLeft).toEqual(read.goesLeft);
        expect(read.goesLeft).toEqual(directions(read.position));
        expect(hex(path.root)).toBe(read.root);
        expect(read.root).toBe(h.ledgerRoot);
        expect(hex(rootFromPath(ledgerHash, ledgerHash.leaf(bytes(read.commitment)), read.position, read.siblings.map(bytes)))).toBe(read.root);
      }
    });
  }

  it("refreshed: the earlier path does not lead to the later root, and the lower siblings changed as the group filled", () => {
    const [first, later] = groups.heights;
    const before = first!.reads[1]!;
    const after = later!.reads[0]!;
    expect(after.root).not.toBe(before.root);
    expect(hex(rootFromPath(ledgerHash, ledgerHash.leaf(bytes(before.commitment)), before.position, before.siblings.map(bytes)))).not.toBe(after.root);
    expect(after.siblings.slice(0, 8)).not.toEqual(before.siblings.slice(0, 8));
  });
});

describe("the Dust commitment path vectors: check.json", () => {
  /** The commitment the wallet derives for `position` from its spend entry, as a successor of chain `name`'s coin before it. */
  function derived(name: string, position: number, from: number): string {
    const row = chain.spendRows.find((r) => r.position === position)!;
    const before = chain.coins[from]!;
    const key = chain.keyOf(before.owner);
    const coin = ledger.successorDustUtxo(before.coin, new Date(row.declaredTime * 1000), row.fee, BigInt(position), chain.records[before.generation]!, key, PARAMETERS);
    return hex(fieldBytes(ledger.dustCommitment(coin)));
  }

  it("at the head: each chain ends at its own last coin, every candidate's slot read, the other owners' entries refused", () => {
    const walk = check.headWalk;
    expect([walk.height, walk.leaves, walk.spendsHeight]).toEqual([13, 775, 13]);
    expect(walk.calls).toEqual([[200, 261, 524, 422], [200, 422], [523, 774], [773], [773]]);
    for (const c of walk.chains) {
      const last = chain.lastCoin(c.name, walk.height);
      expect([c.position, c.commitment, c.group, c.slot], c.name).toEqual([Number(last.coin.mtIndex), hex(last.commitment), Math.floor(c.position / GROUP_SIZE), c.position % GROUP_SIZE]);
      expect(c.status).toBe(c.steps.length > 0 ? "checked" : "first-coin");
    }
    expect(Object.fromEntries(walk.chains.map((c) => [c.name, c.dropped]))).toEqual({ A: [200, 773], B: [], C: [422], D: [] });
    // Each candidate: the coin it would have made, from the coin its chain was at, against the value its slot held.
    const candidates: [string, number, number, boolean][] = [
      ["A", 200, 10, false],
      ["A", 261, 10, true],
      ["B", 524, 50, true],
      ["C", 422, 90, false],
      ["A", 523, 261, true],
      ["B", 774, 524, true],
      ["A", 773, 523, false],
    ];
    for (const [name, position, from, passes] of candidates) {
      const held = walk.reads.find((r) => r.position === position)!.held;
      expect(held, `the slot of ${position}`).toBe(hex(chain.coins[position]!.commitment));
      expect(derived(name, position, from) === held, `${name}'s candidate ${position}`).toBe(passes);
    }
  });

  it("at height 8 with the head's spend entries: the candidates at or past its leaves are not checkable yet", () => {
    const walk = check.pastLeaves;
    expect([walk.height, walk.leaves, walk.spendsHeight]).toEqual([8, 422, 13]);
    expect(walk.chains.map((c) => [c.name, c.status, c.position])).toEqual([
      ["A", "not-checkable", 261],
      ["B", "not-checkable", 50],
      ["C", "not-checkable", 90],
    ]);
    // A wallet with nothing left to read in a round still sends its call: the third.
    expect(walk.calls).toEqual([[200, 261], [200], []]);
  });
});
