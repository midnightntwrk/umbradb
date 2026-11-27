import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";

import { GENERATION_PATHS_NAME } from "../../../src/features/mod-dust-generation-paths/mod-dust-generation-paths.js";
import { GROUP_SIZE, NODE_BYTES, rootFromStored } from "../../../src/private-sync/merkle/index.js";
import { InPlaceFile } from "../../../src/private-sync/tables/files/index.js";
import {
  InPlacePathsBuilder,
  type InPlaceTreeRows,
  type PositionRange,
  type PositionValue,
  type StoredLeaf,
  type StoredTree,
} from "../../../src/private-sync/tables/module/index.js";
import { hex } from "../../private-sync/merkle/fake-hash.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { countedReads, NO_READ } from "../../private-sync/tables/module/paths/stand-in-rows.js";
import { ledgerHash } from "../mod-dust-paths/dust-chain.js";

/**
 * The in-place path builder of `mod-dust-generation-paths` over Mainnet's own generation tree: the Merkle library's
 * extract `mainnet-dust-later` (the tree restored at 3,346,187 with 6,805 records, then every block to 3,347,600 that
 * appended a record or rewrote one in place when its Night was spent, read from a node's stored rows), given to the
 * builder as stored rows. With a file of the restored roots at 3,346,187, a start at 3,347,600 gives it every block
 * after, loading each full group's leaves the first time one is rewritten, and reaches the stored root; followed block
 * by block from 3,346,187, the root after every block is the stored one, and a start in the middle gives the same file.
 */

interface TreeEntry {
  readonly append?: string;
  readonly set?: readonly (readonly [number, string, unknown])[];
  readonly size: number;
  readonly root: string;
}
interface Extract {
  readonly about: string;
  readonly from: number;
  readonly to: number;
  readonly start: { readonly height: number; readonly "dust-generation": { size: number; closedRoots: string; openValues: string; root: string; records: Record<string, string> } };
  readonly blocks: readonly ({ readonly height: number } & Record<string, unknown>)[];
}

const extract = JSON.parse(readFileSync(new URL("../../private-sync/merkle/fixtures/mainnet-dust-later.json", import.meta.url), "utf8")) as Extract;
/** Mainnet's ledger 9 era begins here; the extract's rows begin after its start. */
const ERA = 3_346_139;
const START = extract.start.height;

const values = (base64: string): Uint8Array[] => {
  const bytes = Buffer.from(base64, "base64");
  return Array.from({ length: bytes.length / NODE_BYTES }, (_, i) => Uint8Array.from(bytes.subarray(i * NODE_BYTES, (i + 1) * NODE_BYTES)));
};

/** The extract's generation tree as stored rows: its states, appends and rewrites, and the leaves it holds. */
function extractRows(): InPlaceTreeRows & { readonly heights: readonly number[] } {
  const start = extract.start["dust-generation"];
  const blocks = extract.blocks.filter((b) => b["dust-generation"] !== undefined).map((b) => ({ height: b.height, entry: b["dust-generation"] as TreeEntry }));
  const states: { height: number; size: number; root: Uint8Array }[] = [{ height: START, size: start.size, root: rootFromStored(Buffer.from(start.root, "hex")) }];
  const appended: StoredLeaf[] = [];
  const rewritten: StoredLeaf[] = [];
  let size = start.size;
  for (const { height, entry } of blocks) {
    for (const value of entry.append === undefined ? [] : values(entry.append)) appended.push({ height, position: size++, value });
    for (const [position, value] of entry.set ?? []) rewritten.push({ height, position, value: Uint8Array.from(Buffer.from(value, "hex")) });
    if (size !== entry.size) throw new Error(`the extract's size at ${height}`);
    states.push({ height, size: entry.size, root: rootFromStored(Buffer.from(entry.root, "hex")) });
  }
  // The leaves known at the start: the open group's, and the records of the groups rewritten later.
  const known = new Map<number, Uint8Array>();
  const full = Math.floor(start.size / GROUP_SIZE);
  values(start.openValues).forEach((v, i) => known.set(full * GROUP_SIZE + i, v));
  for (const [group, record] of Object.entries(start.records)) values(record).forEach((v, s) => known.set(Number(group) * GROUP_SIZE + s, v));
  const stateAt = (height: number) => states.filter((s) => s.height <= height).at(-1);
  return {
    heights: blocks.map((b) => b.height),
    async tree(_read, height): Promise<StoredTree> {
      const state = stateAt(height);
      if (state === undefined || height > extract.to) throw new Error(`no ledger state is stored for height ${height}`);
      return { size: state.size, root: state.root };
    },
    async appended(_read, from, to): Promise<StoredLeaf[]> {
      return appended.filter((l) => l.height >= from && l.height <= to);
    },
    async rewritten(_read, from, to): Promise<StoredLeaf[]> {
      return rewritten.filter((l) => l.height >= from && l.height <= to);
    },
    async values(_read, range: PositionRange): Promise<PositionValue[]> {
      const out: PositionValue[] = [];
      for (let p = range.first; p < range.end; p++) {
        const last = rewritten.filter((l) => l.position === p && l.height <= range.height).at(-1);
        const value = last?.value ?? appended.find((l) => l.position === p && l.height <= range.height)?.value ?? known.get(p);
        if (value !== undefined && p < stateAt(range.height)!.size) out.push({ position: p, value });
      }
      return out;
    },
  };
}

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});

/** A folder holding the file of the extract's restored roots, at its start height. */
async function startFolder(): Promise<string> {
  const f = tempFolder();
  folders.push(f);
  const file = await InPlaceFile.open(f.path, GENERATION_PATHS_NAME);
  await file.write(START, [{ offset: 0, bytes: Uint8Array.from(Buffer.from(extract.start["dust-generation"].closedRoots, "base64")) }]);
  await file.close();
  return f.path;
}

const builderOf = (rows: InPlaceTreeRows) => new InPlacePathsBuilder({ id: "mod-dust-generation-paths", name: GENERATION_PATHS_NAME, hash: () => ledgerHash, rows });
const startOf = (builder: InPlacePathsBuilder, folder: string, height: number) =>
  builder.start({ module: "mod-dust", height, first: ERA, genesis: "00".repeat(32), read: NO_READ, reads: countedReads(), folder, windowHeights: 20 });

describe(`the generation path builder on Mainnet's extract: ${extract.about}`, () => {
  it("brought from the restored file to the extract's last height, and followed block by block, reaches every stored root; a start in the middle gives the same file", async () => {
    const rows = extractRows();
    expect(rows.heights.length).toBeGreaterThan(10);
    const caught = builderOf(rows);
    const atEnd = await startOf(caught, await startFolder(), extract.to);
    expect(atEnd.fields![GENERATION_PATHS_NAME]!.root).toBe(hex((await rows.tree(NO_READ, extract.to)).root));
    expect(caught.startReport).toMatchObject({ fileHeight: START, blocks: extract.to - START });
    expect(caught.startReport!.loaded).toBeGreaterThan(0);
    const endFile = await atEnd.files[GENERATION_PATHS_NAME]!.read(0, atEnd.files[GENERATION_PATHS_NAME]!.size);
    await caught.close();

    const followed = builderOf(rows);
    await startOf(followed, await startFolder(), START);
    const middle = rows.heights[Math.floor(rows.heights.length / 2)]!;
    let rewrites = 0;
    let loaded = 0;
    for (const height of rows.heights) {
      for (let h = followed.blockReport?.height ?? START; h < height - 1; h++) await followed.block({ height: h + 1, read: NO_READ });
      const result = await followed.block({ height, read: NO_READ });
      expect(result.fields![GENERATION_PATHS_NAME]!.root, `the root after ${height}`).toBe(hex((await rows.tree(NO_READ, height)).root));
      rewrites += followed.blockReport!.rewritten;
      loaded += followed.blockReport!.loaded;
      if (height === middle) {
        const late = builderOf(rows);
        const started = await startOf(late, await startFolder(), middle);
        expect(started.fields![GENERATION_PATHS_NAME]).toEqual(result.fields![GENERATION_PATHS_NAME]);
        await late.close();
      }
    }
    for (let h = followed.blockReport!.height; h < extract.to; h++) await followed.block({ height: h + 1, read: NO_READ });
    expect(rewrites).toBe(12);
    expect(loaded).toBeGreaterThan(0);
    expect(followed.tree!.size).toBe(6_818);
    expect(hex(followed.tree!.closedRoots())).toBe(hex(endFile));
    await followed.close();
  }, 120_000);
});
