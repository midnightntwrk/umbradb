import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";

import { NODE_BYTES, rootFromStored } from "../../../src/private-sync/merkle/index.js";
import { type BuilderStarted, PathsBuilder, type RowRead, type StoredOutput, type StoredTree, type TreeRows } from "../../../src/private-sync/tables/module/index.js";
import { hex } from "../../private-sync/merkle/fake-hash.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { countedReads, NO_READ } from "../../private-sync/tables/module/paths/stand-in-rows.js";
import { ledgerHash } from "./dust-chain.js";

/**
 * The Dust commitment tree's builder over real chains: the Merkle library's Mainnet and Preprod extracts
 * (`test/private-sync/merkle/fixtures/`, read from UmbraDB databases of those networks with the statements each names),
 * each from its ledger era's first block, where the tree starts empty. The builder, given each extract's commitments and
 * stored states as its rows and the ledger's hash, reaches the stored size and root at every height of the extract, from
 * a start at the era's first block and from a late start hashing its full groups from the rows, and reads nothing below
 * the era. Many of the commitments have a byte 31 that is not zero: the leaf drops it, the record keeps it.
 */

interface Extract {
  readonly from: number;
  readonly to: number;
  readonly blocks: readonly { readonly height: number; readonly "dust-commitment"?: { readonly append?: string; readonly size: number; readonly root: string } }[];
}

const load = (name: string): Extract => JSON.parse(readFileSync(new URL(`../../private-sync/merkle/fixtures/${name}.json`, import.meta.url), "utf8")) as Extract;

/** An extract's Dust commitment tree as stored rows: a height left out of the extract stores the height before's. */
class ExtractRows implements TreeRows {
  readonly from: number;
  readonly to: number;
  /** Heights listed, ascending, with the tree after each and its outputs. */
  readonly #heights: number[] = [];
  readonly #trees: StoredTree[] = [];
  readonly #outputs = new Map<number, StoredOutput[]>();
  lowestRead: number | undefined;

  constructor(extract: Extract) {
    this.from = extract.from;
    this.to = extract.to;
    let size = 0;
    for (const block of extract.blocks) {
      const entry = block["dust-commitment"];
      if (entry === undefined) continue;
      const bytes = Buffer.from(entry.append ?? "", "base64");
      const outputs: StoredOutput[] = [];
      for (let i = 0; i < bytes.length / NODE_BYTES; i++) outputs.push({ height: block.height, position: size + i, commitment: Uint8Array.from(bytes.subarray(i * NODE_BYTES, (i + 1) * NODE_BYTES)) });
      size += outputs.length;
      if (size !== entry.size) throw new Error(`the extract's size at ${block.height} is ${entry.size}, its appends give ${size}`);
      this.#heights.push(block.height);
      this.#trees.push({ size, root: rootFromStored(Buffer.from(entry.root, "hex")) });
      this.#outputs.set(block.height, outputs);
    }
    if (this.#heights[0] !== this.from) throw new Error("the extract does not list its era's first block");
  }

  /** The heights the extract lists. */
  get listed(): readonly number[] {
    return this.#heights;
  }

  #saw(height: number): void {
    if (this.lowestRead === undefined || height < this.lowestRead) this.lowestRead = height;
  }

  async tree(_read: RowRead, height: number): Promise<StoredTree> {
    this.#saw(height);
    if (height < this.from || height > this.to) throw new Error(`no state of the extract is stored for height ${height}`);
    let lo = 0;
    let hi = this.#heights.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (this.#heights[mid]! <= height) lo = mid;
      else hi = mid - 1;
    }
    return this.#trees[lo]!;
  }

  async outputs(_read: RowRead, from: number, to: number): Promise<StoredOutput[]> {
    this.#saw(from);
    return this.#heights.filter((h) => h >= from && h <= to).flatMap((h) => this.#outputs.get(h)!);
  }
}

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});

async function startAt(rows: ExtractRows, height: number): Promise<{ builder: PathsBuilder; started: BuilderStarted }> {
  const f = tempFolder();
  folders.push(f);
  const builder = new PathsBuilder({ id: "mod-dust-paths", name: "paths", hash: () => ledgerHash, rows, leaves: true });
  const started = await builder.start({ module: "mod-dust", height, first: rows.from, genesis: "00".repeat(32), read: NO_READ, reads: countedReads(), folder: f.path, windowHeights: 20 });
  return { builder, started };
}

describe("the Dust commitment tree's builder over Mainnet's and Preprod's stored rows", () => {
  for (const name of ["mainnet-dust-era-start", "preprod-dust-era-start"] as const) {
    it(`${name}: reaches the stored size and root at every height, from the era's first block and from a late start`, async () => {
      const rows = new ExtractRows(load(name));
      const stored = async (h: number) => rows.tree(NO_READ, h);
      const { builder, started } = await startAt(rows, rows.from);
      const at = async (h: number) => ({ leaves: (await stored(h)).size, root: hex((await stored(h)).root) });
      expect({ leaves: started.fields!.paths!.leaves, root: started.fields!.paths!.root }).toEqual(await at(rows.from));
      const middle = rows.listed[Math.floor(rows.listed.length / 2)]!;
      let byte31 = 0;
      let atMiddle: { file: string; openRoot: string } | undefined;
      for (let h = rows.from + 1; h <= rows.to; h++) {
        const result = await builder.block({ height: h, read: NO_READ });
        const fields = result.fields!.paths!;
        expect({ leaves: fields.leaves, root: fields.root }, `at ${h}`).toEqual(await at(h));
        for (const leaf of result.changes!.paths!.appended ?? []) if (leaf[NODE_BYTES - 1] !== 0) byte31++;
        if (h === middle) {
          const file = started.files.paths!;
          atMiddle = { file: hex(await file.read(0, file.size)), openRoot: fields.openRoot! };
        }
      }
      expect(byte31).toBeGreaterThan(0);
      const size = (await stored(rows.to)).size;
      expect(started.files.paths!.size).toBe(Math.floor(size / 256) * NODE_BYTES);
      await builder.close();
      // A late start at the middle: its full groups hashed from the rows, the same file and open group's root.
      const late = await startAt(rows, middle);
      const file = late.started.files.paths!;
      expect({ file: hex(await file.read(0, file.size)), openRoot: late.started.fields!.paths!.openRoot }).toEqual(atMiddle);
      expect(late.started.fields!.paths!.root).toBe((await at(middle)).root);
      await late.builder.close();
      expect(rows.lowestRead).toBe(rows.from);
    }, 120_000);
  }
});
