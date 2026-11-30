import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { directions, GROUP_SIZE, groupRootOf, merklePath, NODE_BYTES, rootFromPath } from "../../../src/private-sync/merkle/index.js";
import { bytesOfCells, IPIR_SP_1, parseManifest, pathOf, recordCells, recordOfRow, treeSize } from "../../../src/private-sync/tables/index.js";
import { ledgerHash } from "./ledger-chain.js";

/**
 * The shielded path vectors (`test/private-sync/vectors/shielded-path/groups.json`, written by its `write-vectors.ts`)
 * against the code a wallet runs: the manifest parsed, each read's place, the record from the row's cells, its slot, its
 * group's root (a closed root of `file/paths`, or `openRoot`), the 32 siblings, the directions and the root, which is
 * the manifest's and the ledger's own; and both positions at the later height, as a refresh reads a coin's group
 * whether it was full or still filling: the full one's record unchanged, the open one's group closed.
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

const vectors = JSON.parse(readFileSync(new URL("../../private-sync/vectors/shielded-path/groups.json", import.meta.url), "utf8")) as {
  readonly profile: string;
  readonly heights: readonly Height[];
};

const bytes = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
const hex = (value: Uint8Array): string => Buffer.from(value).toString("hex");

describe("the shielded path vectors", () => {
  it("are two heights of the ipir-sp-1 profile, both positions read again at the later one, whether their group was full or still filling", () => {
    expect(vectors.profile).toBe(IPIR_SP_1.name);
    const [first, later] = vectors.heights;
    expect(first!.reads.map((r) => r.open)).toEqual([false, true]);
    expect(later!.reads.map((r) => r.position)).toEqual(first!.reads.map((r) => r.position));
    expect(later!.reads.map((r) => r.open)).toEqual([false, false]);
    // The group full at the first height comes back with the same record.
    expect(later!.reads[0]!.record).toBe(first!.reads[0]!.record);
  });

  for (const h of vectors.heights) {
    it(`at height ${h.height}: the manifest, the closed roots, and each read's place, record, siblings and root`, () => {
      const manifest = parseManifest("mod-shielded", h.manifest, [IPIR_SP_1]);
      expect(manifest.height).toBe(h.height);
      const entry = manifest.names.paths!;
      expect(entry.root).toBe(h.ledgerRoot);
      const size = treeSize(manifest, "paths");
      expect(size).toBe(manifest.names.commitments!.entries);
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
        // The row's cells as decoded are the record's bytes at this shape; the record is cut from them.
        const record = bytes(read.record);
        const cells = recordCells(record);
        expect(hex(bytesOfCells(cells))).toBe(read.record);
        expect(hex(recordOfRow(IPIR_SP_1, 8192, { rows: entry.rows!, tables: entry.tables! }, read.group, cells))).toBe(read.record);
        expect(hex(record.subarray(read.slot * NODE_BYTES, (read.slot + 1) * NODE_BYTES)), at).toBe(read.commitment);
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

  it("refreshed: the earlier path does not lead to the later root, and the lower siblings changed with the group", () => {
    const [first, later] = vectors.heights;
    const before = first!.reads[1]!;
    const after = later!.reads[1]!;
    expect(after.root).not.toBe(before.root);
    expect(hex(rootFromPath(ledgerHash, ledgerHash.leaf(bytes(before.commitment)), before.position, before.siblings.map(bytes)))).not.toBe(after.root);
    expect(after.siblings.slice(0, 8)).not.toEqual(before.siblings.slice(0, 8));
    // The sibling left of group 1 is group 0's closed root, the same at both heights.
    expect(after.siblings[8]).toBe(before.siblings[8]);
  });
});
