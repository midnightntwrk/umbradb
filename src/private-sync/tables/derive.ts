/**
 * Deriving the rest: every rule that turns a manifest into what a wallet reads, on top of the table layout
 * (`./placement.ts`, `./shape.ts`). The server and a wallet run the same functions, so they agree on every place,
 * size and route.
 *
 * - **Records of a name.** `commitments` and `first-coins`: `entries`, by key. A group table (`paths`,
 *   `generation-paths`): the groups of its tree, ⌈tree size / 256⌉, the tree size being the shielded
 *   `commitments.entries`, the Dust `paths.leaves` or `first-coins.entries`. `nullifiers`: buckets, which every served
 *   block holds (`cols` follows the fullest bucket, which a wallet does not know).
 * - **Masks.** A wallet downloads the masks of every block holding records, in every table of every name it queries.
 *   The list depends on the manifest alone, never on a key: asking only for the blocks its records are in would tell
 *   the server where they are.
 * - **Files.** Entry i of a file of fixed-size entries is bytes [i × `fileBytes`, (i + 1) × `fileBytes`). A group-roots
 *   file holds the full groups, ⌊tree size / 256⌋; the group still filling has its root in `openRoot`. The Dust spend
 *   file is read by chunk, from its start in `spends-chunks` (8 bytes, little-endian, per chunk).
 * - **Date map.** Pointer j is the sum of the pairs 0 to j, j = ⌊(date − T0) / 86,400⌋ kept within 0 and
 *   `entries` − 1; a map with no pair gives the start, positions 0 and 0.
 */

import { describeName, type Manifest, type NameDescription, type NameEntry, tableOfName } from "./manifest.js";
import {
  blocksHoldingRecords,
  fullGroups,
  groupCount,
  groupOf,
  isOpenGroup,
  placeRecord,
  type RecordPlace,
  recordsInTable,
  requestsPerTable,
} from "./placement.js";
import { checkCount, type Profile, type Shape } from "./profile.js";
import { type RecordGeometry, recordGeometry, recordsPerBlock } from "./shape.js";

/** Bytes of the seed and of the snapshot of every table: 32 zero bytes each. */
export const SETUP_SEED_BYTES = 32;

/** Seconds of one day of the date map. */
export const DAY_SECONDS = 86_400;

/** Bytes of one entry of `spends-chunks`: where a chunk starts in `spends`, as a little-endian u64. */
export const SPEND_INDEX_ENTRY_BYTES = 8;

/** A range of bytes or entries, [first, end): the end is not in it. */
export type Range = readonly [number, number];

function entryOf(manifest: Manifest, name: string): { description: NameDescription; entry: NameEntry } {
  const entry = manifest.names[name];
  if (entry === undefined) throw new RangeError(`the ${manifest.module} manifest at ${manifest.height} has no name ${name}`);
  return { description: describeName(manifest.module, name), entry };
}

/** The size of the tree behind a group table: the shielded `commitments.entries`, the Dust `paths.leaves` or `first-coins.entries`. */
export function treeSize(manifest: Manifest, name: string): number {
  const { description } = entryOf(manifest, name);
  const tree = description.tree;
  if (tree === undefined) throw new RangeError(`${name} is not a group table`);
  return entryOf(manifest, tree.name).entry[tree.field]!;
}

/** A name's tables as the manifest publishes them, with its records' geometry. */
export interface NameTables extends Shape {
  readonly name: string;
  readonly recordBytes: number;
  readonly layout: "records" | "groups" | "buckets";
  /** N. */
  readonly tables: number;
  readonly geometry: RecordGeometry;
  /** P: the records of one unit of S column blocks. */
  readonly recordsPerBlock: number;
  /** The records by key in all tables (`entries`, or the tree's groups); `undefined` for the nullifier buckets. */
  readonly records: number | undefined;
}

/** The tables of `name`; throws for a name with no table. */
export function tablesOf(manifest: Manifest, name: string): NameTables {
  const { description, entry } = entryOf(manifest, name);
  const table = tableOfName(description);
  if (table === undefined) throw new RangeError(`${name} has no table`);
  const geometry = recordGeometry(manifest.profile, table.recordBytes);
  const records = table.layout === "records" ? entry.entries! : table.layout === "groups" ? groupCount(treeSize(manifest, name)) : undefined;
  return {
    name,
    recordBytes: table.recordBytes,
    layout: table.layout,
    tables: entry.tables!,
    rows: entry.rows!,
    cols: entry.cols!,
    geometry,
    recordsPerBlock: recordsPerBlock(geometry, entry.rows!),
    records,
  };
}

function checkTable(t: NameTables, table: number): void {
  if (!Number.isSafeInteger(table) || table < 0 || table >= t.tables) throw new RangeError(`${t.name} has no table ${table} of ${t.tables}`);
}

/** Records in table k: ⌈(records − k) / N⌉. A nullifier table's count follows the prefixes, which no wallet holds. */
export function recordsIn(manifest: Manifest, name: string, table: number): number {
  const t = tablesOf(manifest, name);
  checkTable(t, table);
  if (t.records === undefined) throw new RangeError(`${name} is a bucket table: its records per table follow the prefixes`);
  return recordsInTable(t.records, t.tables, table);
}

/**
 * The column blocks holding records in table k: ⌈records / P⌉ × S, at most `cols` / `ring`. For the nullifier table,
 * every served block (`cols` / `ring`) once it has any nullifier.
 */
export function blocksHolding(manifest: Manifest, name: string, table: number): number {
  const t = tablesOf(manifest, name);
  checkTable(t, table);
  if (t.records === undefined) return manifest.names[name]!.entries! === 0 ? 0 : t.cols / manifest.profile.ring;
  return blocksHoldingRecords(manifest.profile, t.recordBytes, t, recordsInTable(t.records, t.tables, table));
}

/** One column block's masks to download. */
export interface MaskPart {
  readonly name: string;
  readonly table: number;
  readonly block: number;
  /** The route's parts after the module's prefix: `<height>/masks/<name>/<table>/<block>`. */
  readonly route: string;
}

/** The route of one column block's masks at `height`. */
export function maskRoute(height: number, name: string, table: number, block: number): string {
  return `${height}/masks/${name}/${table}/${block}`;
}

const maskPart = (height: number, name: string, table: number, block: number): MaskPart => ({
  name,
  table,
  block,
  route: maskRoute(height, name, table, block),
});

/** Every block holding records in every table of `name`, table by table. */
export function masksOf(manifest: Manifest, name: string): MaskPart[] {
  const t = tablesOf(manifest, name);
  const parts: MaskPart[] = [];
  for (let k = 0; k < t.tables; k++) {
    const blocks = blocksHolding(manifest, name, k);
    for (let b = 0; b < blocks; b++) parts.push(maskPart(manifest.height, name, k, b));
  }
  return parts;
}

/** The names of the manifest that have a table, in the module's order: the names a wallet may query. */
export function queryNames(manifest: Manifest): string[] {
  return Object.keys(manifest.names).filter((name) => tableOfName(describeName(manifest.module, name)) !== undefined);
}

/**
 * The masks a wallet downloads at the manifest's height: every block holding records, in every table of every name
 * it queries (by default every name with a table). It takes no key: the list is the same for every wallet.
 */
export function masksToDownload(manifest: Manifest, names: readonly string[] = queryNames(manifest)): MaskPart[] {
  return names.flatMap((name) => masksOf(manifest, name));
}

/** Where the record of `key` lies in `name`'s tables; for `nullifiers` the key is the entry's position in its file. */
export function placeKey(manifest: Manifest, name: string, key: number): RecordPlace {
  const t = tablesOf(manifest, name);
  if (t.records === undefined) throw new RangeError(`${name} is a bucket table: place a nullifier by its prefix`);
  checkCount(key, "a key");
  if (key >= t.records) throw new RangeError(`${name} has ${t.records} records at height ${manifest.height}, no key ${key}`);
  return placeRecord(manifest.profile, t.recordBytes, t, key);
}

/** One padded call to a name: ⌈`callRequests` / N⌉ requests to each of its N tables. */
export interface Call {
  readonly tables: number;
  readonly requestsPerTable: number;
  readonly requests: number;
}

/** The call a wallet sends to `name`, whatever it reads. */
export function callOf(manifest: Manifest, name: string): Call {
  const { tables } = tablesOf(manifest, name);
  const perTable = requestsPerTable(manifest.profile, tables);
  return { tables, requestsPerTable: perTable, requests: tables * perTable };
}

/**
 * What identifies the setup of table k: the profile, the rows, the seed and the snapshot (the setup without the
 * column count). The identifier itself is the IPIR+SP library's.
 */
export interface SetupInputs {
  readonly profile: Profile;
  readonly rows: number;
  readonly seed: Uint8Array;
  readonly snapshot: Uint8Array;
}

/** The setup inputs of table k of `name`: the same for every table of a name, the seed and snapshot zeros. */
export function setupInputs(manifest: Manifest, name: string, table: number): SetupInputs {
  const t = tablesOf(manifest, name);
  checkTable(t, table);
  return { profile: manifest.profile, rows: t.rows, seed: new Uint8Array(SETUP_SEED_BYTES), snapshot: new Uint8Array(SETUP_SEED_BYTES) };
}

/** A group table's tree: its groups, the full ones (the file's entries) and the one still filling. */
export interface Groups {
  readonly treeSize: number;
  /** ⌈tree size / 256⌉: the records of the table. */
  readonly groups: number;
  /** ⌊tree size / 256⌋: the group roots in the file. */
  readonly fullGroups: number;
  /** The group still filling, whose root is `openRoot`; `undefined` when every group is full. */
  readonly openGroup: number | undefined;
}

/** The groups of a group table. */
export function groupsOf(manifest: Manifest, name: string): Groups {
  const size = treeSize(manifest, name);
  const full = fullGroups(size);
  return { treeSize: size, groups: groupCount(size), fullGroups: full, openGroup: isOpenGroup(full, size) ? full : undefined };
}

/** Where a tree position's path comes from: its group's record in the table, and the group roots above it. */
export interface PathPlace {
  readonly position: number;
  readonly group: number;
  /** Its leaf's slot in the group, and the leaf's bytes in the 8 KB record. */
  readonly offset: number;
  readonly leafBytes: Range;
  /** The group's record in the table. */
  readonly place: RecordPlace;
  /** Whether its group is the one still filling, whose root is `openRoot` rather than a file entry. */
  readonly open: boolean;
  /** The upper siblings: group roots 0 to `fileEntries` − 1 of the file, and `openRoot` when a group is filling. */
  readonly fileEntries: number;
  readonly openGroup: number | undefined;
}

/** Where the path of tree position `position` comes from, in the group table `name`. */
export function pathOf(manifest: Manifest, name: string, position: number): PathPlace {
  const groups = groupsOf(manifest, name);
  checkCount(position, "a position");
  if (position >= groups.treeSize) throw new RangeError(`${name}'s tree has ${groups.treeSize} leaves, no position ${position}`);
  const g = groupOf(position);
  return {
    position,
    group: g.group,
    offset: g.offset,
    leafBytes: [g.firstByte, g.lastByte + 1],
    place: placeKey(manifest, name, g.group),
    open: g.group === groups.openGroup,
    fileEntries: groups.fullGroups,
    openGroup: groups.openGroup,
  };
}

/** The entries of `file/<name>`: `entries`, or the full groups for a group-roots file. */
export function fileEntries(manifest: Manifest, name: string): number {
  const { description, entry } = entryOf(manifest, name);
  return description.tree !== undefined ? fullGroups(treeSize(manifest, name)) : entry.entries!;
}

function fixedSize(manifest: Manifest, name: string): number {
  const { description } = entryOf(manifest, name);
  if (description.fileBytes === undefined) throw new RangeError(`file/${name}'s entries have no fixed size`);
  return description.fileBytes;
}

/** The bytes of `file/<name>`, a file of fixed-size entries. */
export function fileLength(manifest: Manifest, name: string): number {
  return fileEntries(manifest, name) * fixedSize(manifest, name);
}

/** Entry i of `file/<name>`: bytes [i × `fileBytes`, (i + 1) × `fileBytes`). */
export function entryRange(manifest: Manifest, name: string, i: number): Range {
  const size = fixedSize(manifest, name);
  checkCount(i, "an entry");
  const n = fileEntries(manifest, name);
  if (i >= n) throw new RangeError(`file/${name} has ${n} entries at height ${manifest.height}, no entry ${i}`);
  return [i * size, (i + 1) * size];
}

/** The Dust spend file's chunks and its index, `spends-chunks`. */
export interface SpendChunks {
  readonly entries: number;
  /** ⌈entries / 4,096⌉ chunks, the index's entries. */
  readonly chunks: number;
  readonly fullChunks: number;
  /** Entries in the chunk still filling; 0 when every chunk is full. */
  readonly openEntries: number;
  /** Bytes of `spends-chunks`: 8 per chunk. */
  readonly indexBytes: number;
}

/** The chunks of the Dust spend file at the manifest's height. */
export function spendChunks(manifest: Manifest): SpendChunks {
  const { entry } = entryOf(manifest, "spends");
  const entries = entry.entries!;
  const per = entry.chunkEntries!;
  const chunks = Math.ceil(entries / per);
  return { entries, chunks, fullChunks: Math.floor(entries / per), openEntries: entries % per, indexBytes: chunks * SPEND_INDEX_ENTRY_BYTES };
}

/** Where entry e of the Dust spend file is read from. */
export interface SpendEntry {
  readonly entry: number;
  /** k = ⌊e / 4,096⌋. */
  readonly chunk: number;
  /** Index entry k: bytes [8k, 8k + 8) of `spends-chunks`, the byte where chunk k starts in `spends`. */
  readonly indexBytes: Range;
  /** The entries of chunk k before e, decoded and skipped. */
  readonly skip: number;
}

/** How a wallet reads the Dust spend file from entry `e`: chunk k from its start, skipping the entries before e. */
export function spendEntry(manifest: Manifest, e: number): SpendEntry {
  const { entries } = spendChunks(manifest);
  checkCount(e, "an entry");
  if (e >= entries) throw new RangeError(`the spend file has ${entries} entries at height ${manifest.height}, no entry ${e}`);
  const per = manifest.names.spends!.chunkEntries!;
  const chunk = Math.floor(e / per);
  return { entry: e, chunk, indexBytes: [chunk * SPEND_INDEX_ENTRY_BYTES, (chunk + 1) * SPEND_INDEX_ENTRY_BYTES], skip: e - chunk * per };
}

/** Where a wallet of a known date starts: the day's index in the date map, and the position in each of the two files. */
export interface DateStart {
  readonly day: number;
  /** The sum of the pairs 0 to `day`: shielded, the commitments file and the nullifier prefixes; Dust, the spend file and the first-coins map. */
  readonly positions: readonly [number, number];
}

/**
 * Where a wallet of date `date` (seconds since 1970-01-01 UTC) starts, from the date map's T0 and its pairs, already
 * decoded: j = ⌊(date − T0) / 86,400⌋ kept within 0 and the pairs' count − 1, and the sum of the pairs 0 to j. A map
 * with no pair gives the start, positions 0 and 0.
 */
export function dateStart(t0: number, pairs: readonly (readonly [number, number])[], date: number): DateStart {
  checkCount(t0, "T0");
  checkCount(date, "a date");
  if (pairs.length === 0) return { day: 0, positions: [0, 0] };
  const day = Math.min(pairs.length - 1, Math.max(0, Math.floor((date - t0) / DAY_SECONDS)));
  let a = 0;
  let b = 0;
  for (let j = 0; j <= day; j++) {
    const [x, y] = pairs[j]!;
    checkCount(x, "a pair's value");
    checkCount(y, "a pair's value");
    a += x;
    b += y;
  }
  return { day, positions: [a, b] };
}

