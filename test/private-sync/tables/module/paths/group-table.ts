import { createHash } from "node:crypto";

import { GROUP_RECORD_BYTES, GROUP_SIZE, NODE_BYTES } from "../../../../../src/private-sync/merkle/index.js";
import { type Manifest, type PathPlace, placeRecord, type Profile, recordOfRow, treeSize } from "../../../../../src/private-sync/tables/index.js";
import type { SyncModuleCore } from "../../../../../src/private-sync/tables/module/index.js";
import type { StandInTable } from "../../follow/stand-in-engine.js";
import { filler } from "../../stand-in.js";

/**
 * A group table's reads in the tests of a path builder's name: a row's cells and a group's record as the stand-in engine
 * holds them, the stand-in's "decoding" of an answer, and the masks file a client takes for a table two column blocks
 * wide or more. `name` is the name the builder gives, `paths` by default.
 */

/**
 * The cells of `row` across a stand-in table's served blocks, as a decoded answer gives them: what a wallet's decoding
 * yields, read from the engine (the stand-in's answer is drawn from the same cells and carries none of them).
 */
export function rowCells(table: StandInTable, profile: Profile, row: number): Uint16Array {
  const out = new Uint16Array(table.served * profile.ring);
  for (let b = 0; b < table.served; b++) {
    const cells = table.cellsOf(b);
    for (let c = 0; c < profile.ring; c++) out[b * profile.ring + c] = cells[c * table.rows + row]!;
  }
  return out;
}

/** Group `group`'s record from the table of `name` the core's follower serves now. */
export function groupRecord(core: SyncModuleCore, profile: Profile, group: number, name = "paths"): Uint8Array {
  const view = core.follower!.view(name);
  const place = placeRecord(profile, GROUP_RECORD_BYTES, { rows: view.rows, tables: view.tables }, group);
  const table = core.follower!.name(name).table(place.table)!.table as StandInTable;
  return recordOfRow(profile, GROUP_RECORD_BYTES, { rows: view.rows, tables: view.tables }, group, rowCells(table, profile, place.row));
}

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * The stand-in's "decoding" of an answer (it carries no cells, only a digest of them): the row's cells as the table
 * held them at the manifest's height (its cells now, the blocks served then, the leaves past the tree's size then
 * zero), accepted only when the answer is the one the stand-in gives for those cells and this request. A row holding
 * one group only (the tests' shapes).
 */
export function standInDecode(
  table: StandInTable,
  profile: Profile,
  manifest: Manifest,
  read: { place: PathPlace; request: { bytes: Uint8Array }; answer: Uint8Array },
  name = "paths",
): Uint16Array {
  const entry = manifest.names[name]!;
  const blocks = entry.cols! / profile.ring;
  const now = rowCells(table, profile, read.place.place.row).subarray(0, blocks * profile.ring);
  const cells = Uint16Array.from(now);
  const size = treeSize(manifest, name);
  const filled = Math.min(GROUP_SIZE, Math.max(0, size - read.place.group * GROUP_SIZE));
  const cellsPerLeaf = NODE_BYTES / profile.cellBytes;
  cells.fill(0, read.place.place.firstColumn + filled * cellsPerLeaf, read.place.place.firstColumn + GROUP_SIZE * cellsPerLeaf);
  const want = filler(`answer/${sha(new Uint8Array(cells.buffer))}/${sha(read.request.bytes)}`, read.answer.byteLength);
  if (!Buffer.from(want).equals(Buffer.from(read.answer))) throw new Error("the stand-in's answer is not the one these cells give");
  return cells;
}

/**
 * The masks file a client takes for a table, from the masks of its column blocks in their order
 * (`docs/private-sync/ipir-sp/request-and-answer.md`): the header (the profile's magic and the setup identifier), then
 * every block's first mask, then every block's second mask. A group table is two blocks wide or more, so laying the
 * blocks' masks one after another decodes nothing.
 */
export function clientMasks(header: Uint8Array, blocks: readonly Uint8Array[]): Uint8Array {
  const halves = (first: boolean) => blocks.map((b) => (first ? b.subarray(0, b.length / 2) : b.subarray(b.length / 2)));
  return Buffer.concat([header, ...halves(true), ...halves(false)]);
}
