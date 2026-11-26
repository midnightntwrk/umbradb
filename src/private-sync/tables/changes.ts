/**
 * What changed since a wallet's copy: from the manifest it read last and the one it reads now, what it downloads
 * again. It depends on the two manifests alone, never on which records are the wallet's.
 *
 * - **Files.** From the count it holds to `entries` (a group-roots file: to the full groups; `nullifiers-next`: the
 *   same entries as `nullifiers`). The Dust spend file from the start of the chunk holding its next entry. The date
 *   map, whose entries vary in size, whole when its `etag` changed. `generation-paths`, whose roots change in place,
 *   also gives back the roots of each changed unit: entries u × P × N to (u + 1) × P × N − 1, every table's records
 *   of unit u, cut at the full groups.
 * - **Masks of a table whose records are appended** (`commitments`, both `paths`): per table, the blocks holding the
 *   records that changed. For `commitments` those are the new records; for a group table, the groups holding the new
 *   leaves, the group that was still filling among them. A block that was full and stayed so is not read again.
 * - **Masks of a table that carries `changed`** (`first-coins`, `generation-paths`): the blocks holding records whose
 *   `changed` is above the copy's height.
 * - **No masks of `nullifiers`**: a match on the nullifier file's 7 bytes is a spend, so the table is not read at a
 *   sync. A wallet that shows where a coin was spent downloads its masks then (`nullifierReadMasks`).
 * - **Everything of a name again** when its `rows`, `tables` or the profile changed (a rebuild or a split moves every
 *   record), and **everything of the module** when `genesis` changed, or, for Dust, `eraFirstHeight` (a new chain or
 *   ledger era: the wallet drops its files). A name the copy did not have is read whole; a name gone is dropped.
 */

import { fileEntries, maskRoute, masksOf, type MaskPart, type Range, spendEntry, tablesOf, treeSize } from "./derive.js";
import { type Manifest, manifestNames, type NameDescription, tableOfName } from "./manifest.js";
import { fullGroups, GROUP_LEAVES, recordsInTable } from "./placement.js";

/** What a wallet reads of `file/<name>`; it reads with `If-Match` the name's `etag`. */
export type FileRead =
  /** Entries [first, end) of a file of fixed-size entries, and the same as bytes. */
  | { readonly kind: "entries"; readonly entries: readonly Range[]; readonly bytes: readonly Range[]; readonly ifMatch: string }
  /**
   * The Dust spend file from entry `from`: index entry `chunk` (bytes `indexBytes` of `spends-chunks`) gives where
   * that chunk starts in `spends`; the wallet reads from there to the end and skips `skip` entries of the chunk.
   */
  | { readonly kind: "chunks"; readonly from: number; readonly chunk: number; readonly indexBytes: Range; readonly skip: number; readonly ifMatch: string }
  /** The whole file. */
  | { readonly kind: "whole"; readonly ifMatch: string };

/** What a wallet reads again of one name. */
export interface NameChanges {
  readonly name: string;
  /** `new`: the copy did not have it, or the module restarted; `rebuilt`: its rows, tables or profile changed; `updated`: anything else. */
  readonly why: "new" | "rebuilt" | "updated";
  /** What to read of its file; absent when nothing. */
  readonly file?: FileRead;
  /** The masks to download at the new height. */
  readonly masks: readonly MaskPart[];
}

/** What changed since a wallet's copy. */
export interface Changes {
  /** Why every name is read again from the start: a new genesis, or a new ledger era (Dust). */
  readonly restart?: "genesis" | "era";
  /** The copy's names the wallet drops: those gone from the manifest, or all of them at a restart. */
  readonly dropped: readonly string[];
  /** The names with something to read, and every new name, in the module's order. */
  readonly names: readonly NameChanges[];
}

/** Ranges sorted and joined where they touch or overlap; empty ones left out. */
function merged(ranges: readonly Range[]): Range[] {
  const out: [number, number][] = [];
  for (const [a, b] of [...ranges].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last !== undefined && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function entriesRead(description: NameDescription, ranges: readonly Range[], ifMatch: string): FileRead | undefined {
  const entries = merged(ranges);
  if (entries.length === 0) return undefined;
  const size = description.fileBytes!;
  return { kind: "entries", entries, bytes: entries.map(([a, b]) => [a * size, b * size] as const), ifMatch };
}

function grown(name: string, what: string, before: number, after: number): boolean {
  if (after < before) throw new RangeError(`${name}: ${what} went from ${before} to ${after} with neither a new genesis nor a new era`);
  return after > before;
}

/** The read of a name's file from entry `from` (0 for a name read whole), or `undefined` when there is nothing new. */
function fileFrom(now: Manifest, description: NameDescription, from: number, extra: readonly Range[] = []): FileRead | undefined {
  const entry = now.names[description.name]!;
  if (description.chunkEntries !== undefined) {
    if (entry.entries! <= from) return undefined;
    const { chunk, indexBytes, skip } = spendEntry(now, from);
    return { kind: "chunks", from, chunk, indexBytes, skip, ifMatch: entry.etag };
  }
  if (description.fileBytes === undefined) return { kind: "whole", ifMatch: entry.etag };
  return entriesRead(description, [[from, fileEntries(now, description.name)], ...extra], entry.etag);
}

/** Whether a wallet keeps the masks of a name's table at a sync: a name with a table read at a sync. */
function syncedMasks(description: NameDescription): boolean {
  return tableOfName(description) !== undefined && description.readAt === "sync";
}

/** Everything of a name: its file from the start and every mask it keeps at a sync. */
function everything(now: Manifest, description: NameDescription): NameChanges {
  const file = fileFrom(now, description, 0);
  const masks = syncedMasks(description) ? masksOf(now, description.name) : [];
  return { name: description.name, why: "new", ...(file === undefined ? {} : { file }), masks };
}

/** The keys of the records holding entries [before, after) of a name whose records are appended. */
function appendedKeys(copy: Manifest, now: Manifest, description: NameDescription): Range | undefined {
  if (description.tree === undefined) {
    const before = copy.names[description.name]!.entries!;
    const after = now.names[description.name]!.entries!;
    return after > before ? [before, after] : undefined;
  }
  const before = treeSize(copy, description.name);
  const after = treeSize(now, description.name);
  return after > before ? [Math.floor(before / GROUP_LEAVES), Math.ceil(after / GROUP_LEAVES)] : undefined;
}

/** Per table, the blocks holding the records of keys [first, end). */
function blocksOfKeys(now: Manifest, name: string, [first, end]: Range): MaskPart[] {
  const t = tablesOf(now, name);
  const s = t.geometry.blocksPerRecord;
  const parts: MaskPart[] = [];
  for (let k = 0; k < t.tables; k++) {
    const l0 = recordsInTable(first, t.tables, k);
    const l1 = recordsInTable(end, t.tables, k);
    if (l1 <= l0) continue;
    for (let u = Math.floor(l0 / t.recordsPerBlock); u <= Math.floor((l1 - 1) / t.recordsPerBlock); u++) {
      for (let b = u * s; b < u * s + s; b++) parts.push({ name, table: k, block: b, route: maskRoute(now.height, name, k, b) });
    }
  }
  return parts;
}

/** The blocks holding records whose `changed` is above the copy's height. */
function changedBlocks(copy: Manifest, now: Manifest, name: string): MaskPart[] {
  const changed = now.names[name]!.changed!;
  return masksOf(now, name).filter((p) => changed[p.table]![p.block]! > copy.height);
}

/** For a group table carrying `changed`, the file entries of every changed unit, across all tables, cut at the full groups. */
function changedRoots(copy: Manifest, now: Manifest, name: string): Range[] {
  const t = tablesOf(now, name);
  const units = new Set(changedBlocks(copy, now, name).map((p) => Math.floor(p.block / t.geometry.blocksPerRecord)));
  const full = fullGroups(treeSize(now, name));
  const span = t.recordsPerBlock * t.tables;
  return [...units].map((u) => [u * span, Math.min((u + 1) * span, full)] as const);
}

function since(copy: Manifest, now: Manifest, description: NameDescription): NameChanges | undefined {
  const { name } = description;
  const old = copy.names[name]!;
  const entry = now.names[name]!;
  const hasChanged = description.fields.includes("changed");
  let file: FileRead | undefined;
  if (description.tree !== undefined) {
    const before = fullGroups(treeSize(copy, name));
    grown(name, "the tree's size", treeSize(copy, name), treeSize(now, name));
    file = fileFrom(now, description, before, hasChanged ? changedRoots(copy, now, name) : []);
  } else if (description.fileBytes === undefined && description.chunkEntries === undefined) {
    file = entry.etag === old.etag ? undefined : { kind: "whole", ifMatch: entry.etag };
  } else {
    const before = fileEntries(copy, name);
    grown(name, "entries", before, fileEntries(now, name));
    file = fileFrom(now, description, before);
  }
  let why: NameChanges["why"] = "updated";
  let masks: MaskPart[] = [];
  if (syncedMasks(description)) {
    const t0 = tablesOf(copy, name);
    const t1 = tablesOf(now, name);
    if (t0.rows !== t1.rows || t0.tables !== t1.tables || copy.profile.name !== now.profile.name) {
      why = "rebuilt";
      masks = masksOf(now, name);
    } else if (hasChanged) {
      masks = changedBlocks(copy, now, name);
    } else {
      const keys = appendedKeys(copy, now, description);
      if (keys !== undefined) masks = blocksOfKeys(now, name, keys);
    }
  }
  if (file === undefined && masks.length === 0) return undefined;
  return { name, why, ...(file === undefined ? {} : { file }), masks };
}

/**
 * What a wallet whose copy is the manifest `copy` reads again now that the module serves `now`. Throws when the two
 * are of different modules, when `now` is older on the same chain, or when a count went down without a new genesis
 * or era.
 */
export function changesSince(copy: Manifest, now: Manifest): Changes {
  if (copy.module !== now.module) throw new RangeError(`a ${copy.module} copy and a ${now.module} manifest`);
  // A new chain starts its heights again; on one chain the manifest read now is never older than the copy.
  if (copy.genesis === now.genesis && now.height < copy.height) throw new RangeError(`the manifest at ${now.height} is older than the copy at ${copy.height}`);
  const restart = copy.genesis !== now.genesis ? "genesis" : now.module === "mod-dust" && copy.eraFirstHeight !== now.eraFirstHeight ? "era" : undefined;
  const dropped = Object.keys(copy.names).filter((name) => restart !== undefined || now.names[name] === undefined);
  const names: NameChanges[] = [];
  for (const description of manifestNames(now.module)) {
    if (now.names[description.name] === undefined) continue;
    const kept = restart === undefined && copy.names[description.name] !== undefined;
    const change = kept ? since(copy, now, description) : everything(now, description);
    if (change !== undefined) names.push(change);
  }
  return { ...(restart === undefined ? {} : { restart }), dropped, names };
}

