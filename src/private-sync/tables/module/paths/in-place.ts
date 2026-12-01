/**
 * The builder of a name whose tree's leaves are rewritten in place (the Dust generation tree, whose leaf is rewritten
 * when its Night is spent): its file of the full groups' roots and its table of groups of 256 leaves (layout C′), over
 * the tree's stored rows ({@link InPlaceTreeRows}). The submodule gives it the tree's hash, its rows, its own id and the
 * name. It is made of the parts `PathsBuilder` is made of (`./parts.ts`: the restore with its root check, the source,
 * the fields) and has its own file, start and block step.
 *
 * - **The tree.** A `GroupedTree` made `inPlace`, with the hash given, held while the builder is started. Restored, it
 *   holds the full groups' roots and the open group's leaves. A full group's 256 leaves are loaded from the stored rows
 *   the first time one of its leaves is rewritten (`loadRecord` checks them against the group's root: 255 hashes); from
 *   then on the tree keeps that group's record and inner nodes (24 KB) until the builder is closed. Groups filled by
 *   appends keep theirs too.
 * - **The file** (`InPlaceFile`): 32 bytes a full group, entry g the root of group g. A block writes one edit for each
 *   group it closed (at the file's end) and each full group whose root changed; a block that changes no byte of the
 *   file (no group closed, no leaf of a full group rewritten) writes nothing to disk. The file's content hash is
 *   computed again over the whole file at a block that changed it.
 * - **The era's first block.** Positions count from `BuilderStart.first`; no row of an earlier height is read; the file
 *   lives in `BuilderStart.folder`, the era's own.
 * - **A start** at height h opens the file, whose record holds the height H of the last block that changed it (a later
 *   block that changed nothing wrote nothing). It restores the tree as at H: the file's roots, which must be the full
 *   groups of the stored size at H, and the open group's leaves as at H, its root required to be the stored root at H;
 *   with no file, the tree starts empty before the era's first block. It then gives the tree every block after H up to
 *   h, from the stored rows read in ranges of heights, each range's changes written to the file in one write at the
 *   range's last block once the tree's size and root there are the stored ones, yielding to the event loop between
 *   ranges and after every {@link START_COMMIT_LEAVES} changes. The tree's size and root at h must be the stored ones:
 *   a difference fails the start, naming both roots.
 * - **A block** at height h: its appended leaves, each at the tree's next position, then its rewritten leaves in chain
 *   order (a leaf appended and rewritten in one block ends rewritten); the changes hashed; the tree's size and root must
 *   be those stored for h; the file's edits written. It gives the follower the appended leaves and the rewrites (the
 *   whole leaf, keyed by its position), and `root` and `openRoot`. A root that differs, a position out of order, a
 *   rewrite past the tree's size, or a group's stored leaves that do not hash to its root are thrown: the sync module
 *   drops the submodule, and the name leaves the manifest. The result of the last block is kept, so the same height
 *   given again returns it without touching the tree or the file.
 * - **The source** of the table: `count(h)` is the tree's size stored for h, `read(h, first, end)` the leaves of those
 *   positions as at h (each its appended value, or that of its last rewrite at or below h), in pieces of at most
 *   `sourcePiece` positions, each its own short read.
 *
 * A wallet keeps no memo of upper nodes for such a tree: any full group's root may change (the Merkle library refuses a
 * memo for a tree named `inPlace`).
 *
 * Its errors begin with the submodule's id.
 */

import { GROUP_RECORD_BYTES, GROUP_SIZE, GroupedTree, NODE_BYTES, type TreeHash } from "../../../merkle/index.js";
import { type FileEdit, InPlaceFile } from "../../files/index.js";
import type { BuilderBlock, BuilderBlockResult, BuilderStart, BuilderStarted, RowRead, SubmoduleBuilder } from "../builder.js";
import { type PositionRange, requireStoredRoot, restoreTree, treeFields, treeSource, type ValuesOf } from "./parts.js";
import type { StoredTree } from "./rows.js";

/** The most heights a start reads the rows of at once, and writes the file once for. */
export const START_RANGE_HEIGHTS = 10_000;

/** The most leaves a start appends or rewrites before it hashes them and yields to the event loop. */
export const START_COMMIT_LEAVES = 16_384;

/** The most positions one read of the table's source gives. */
export const IN_PLACE_SOURCE_PIECE = 65_536;

/** A leaf as stored: the block that appended or rewrote it, its tree position and its value. */
export interface StoredLeaf {
  readonly height: number;
  readonly position: number;
  /** The 32 bytes the position stores. */
  readonly value: Uint8Array;
}

/** A position's value, as a range read gives it. */
export interface PositionValue {
  readonly position: number;
  readonly value: Uint8Array;
}

/** What an {@link InPlacePathsBuilder} reads of a tree's stored rows. Rows are selected by height. */
export interface InPlaceTreeRows {
  /** The tree after block `height`; throws when no state of that height is stored. */
  tree(read: RowRead, height: number): Promise<StoredTree>;
  /** The leaves the blocks `from` to `to` appended, in chain order. */
  appended(read: RowRead, from: number, to: number): Promise<StoredLeaf[]>;
  /** The leaves the blocks `from` to `to` rewrote, in chain order, each with its new value. */
  rewritten(read: RowRead, from: number, to: number): Promise<StoredLeaf[]>;
  /**
   * The values of positions [`range.first`, `range.end`) as at block `range.height`: each position's appended value, or
   * that of its last rewrite at or below the height; no row below `range.low`, the era's first block. Gives what it
   * finds, in position order; the builder checks that every position is there once.
   */
  values(read: RowRead, range: PositionRange): Promise<PositionValue[]>;
}

/** The values of a tree whose leaves change in place, each position's as at the range's height. */
export function leafValues(rows: InPlaceTreeRows, who: string): ValuesOf {
  return async (read, range) => {
    const got = await rows.values(read, range);
    const values: Uint8Array[] = [];
    for (const { position, value } of got) {
      const want = range.first + values.length;
      if (position !== want) {
        throw new Error(
          position < want
            ? `${who}: the stored rows give position ${position} twice, or out of order, as at height ${range.height}`
            : `${who}: the stored rows give no leaf at position ${want} as at height ${range.height}`,
        );
      }
      if (value.length !== NODE_BYTES) throw new RangeError(`${who}: the stored leaf at position ${position} has ${value.length} bytes, not ${NODE_BYTES}`);
      values.push(value);
    }
    if (values.length !== range.end - range.first) {
      throw new Error(`${who}: the stored rows give ${values.length} of positions [${range.first}, ${range.end}) as at height ${range.height}`);
    }
    return { values, last: range.low };
  };
}

/** How the builder is made. */
export interface InPlacePathsBuilderOptions {
  /** The submodule's id, which its errors begin with. */
  readonly id: string;
  /** The name it gives, both its file and its table. */
  readonly name: string;
  /** The tree's hash, asked at each start (the module loads it once). */
  readonly hash: () => TreeHash | Promise<TreeHash>;
  /** The tree's stored rows. */
  readonly rows: InPlaceTreeRows;
  /** The most heights a start reads at once: {@link START_RANGE_HEIGHTS} by default. */
  readonly startRangeHeights?: number;
  /** The most positions one read of the source gives: {@link IN_PLACE_SOURCE_PIECE} by default. */
  readonly sourcePiece?: number;
}

/** What the last start cost. */
export interface InPlaceStartReport {
  readonly height: number;
  /** The tree's size at the start's height. */
  readonly size: number;
  /** The height the file was at when it was opened (undefined for no file). */
  readonly fileHeight: number | undefined;
  /** Blocks given after the file's height, and the file's writes for them. */
  readonly blocks: number;
  readonly writes: number;
  /** Full groups whose leaves were loaded from the rows (a leaf of them rewritten). */
  readonly loaded: number;
  readonly hashes: number;
  readonly ms: number;
}

/** What the last block cost. */
export interface InPlaceBlockReport {
  readonly height: number;
  readonly appended: number;
  readonly rewritten: number;
  /** Full groups whose leaves were loaded from the rows for it. */
  readonly loaded: number;
  /** Node hashes made for it (a group's load, 255, included). */
  readonly hashes: number;
  /** The file's edits it wrote: the groups it closed and the full groups whose root changed. */
  readonly edits: number;
  readonly ms: number;
}

const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function positive(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${what} is a whole number of 1 or more, got ${value}`);
  return value;
}

/** The edits of the file for `groups`, the groups a commit changed: each full one's root, in order. */
function editsOf(tree: GroupedTree, groups: Iterable<number>): FileEdit[] {
  const full = tree.fullGroups;
  return [...groups]
    .filter((g) => g < full)
    .sort((a, b) => a - b)
    .map((g) => ({ offset: g * NODE_BYTES, bytes: tree.groupRoot(g) }));
}

/** Leaves in chain order: heights never go down. */
function inChainOrder(leaves: readonly StoredLeaf[], from: number, to: number, who: string, what: string): void {
  let height = from;
  for (const leaf of leaves) {
    if (leaf.height < height || leaf.height > to) throw new Error(`${who}: the stored ${what} leaves of heights ${from} to ${to} are not in chain order at height ${leaf.height}`);
    if (leaf.value.length !== NODE_BYTES) throw new RangeError(`${who}: a stored leaf at height ${leaf.height} has ${leaf.value.length} bytes, not ${NODE_BYTES}`);
    height = leaf.height;
  }
}

/** The builder of a tree's name whose leaves are rewritten in place (see the module comment). */
export class InPlacePathsBuilder implements SubmoduleBuilder {
  readonly #id: string;
  readonly #name: string;
  readonly #hash: InPlacePathsBuilderOptions["hash"];
  readonly #rows: InPlaceTreeRows;
  readonly #rangeHeights: number;
  readonly #sourcePiece: number;
  readonly #values: ValuesOf;
  #file: InPlaceFile | undefined;
  #tree: GroupedTree | undefined;
  #first = 0;
  /** The last height given: the start's, then each block's. */
  #height: number | undefined;
  #last: { readonly height: number; readonly result: BuilderBlockResult } | undefined;
  #startReport: InPlaceStartReport | undefined;
  #blockReport: InPlaceBlockReport | undefined;
  /** Groups loaded since the counter was set to 0. */
  #loaded = 0;

  constructor(options: InPlacePathsBuilderOptions) {
    this.#id = options.id;
    this.#name = options.name;
    this.#hash = options.hash;
    this.#rows = options.rows;
    this.#rangeHeights = positive(options.startRangeHeights ?? START_RANGE_HEIGHTS, "a start's range of heights");
    this.#sourcePiece = positive(options.sourcePiece ?? IN_PLACE_SOURCE_PIECE, "a source's piece of positions");
    this.#values = leafValues(this.#rows, this.#id);
  }

  /** What the last start cost; undefined before one. */
  get startReport(): InPlaceStartReport | undefined {
    return this.#startReport;
  }

  /** What the last block cost; undefined before one. */
  get blockReport(): InPlaceBlockReport | undefined {
    return this.#blockReport;
  }

  /** The tree held, for tests and reports; undefined while not started. */
  get tree(): GroupedTree | undefined {
    return this.#tree;
  }

  async start(start: BuilderStart): Promise<BuilderStarted> {
    if (this.#file !== undefined) throw new Error(`${this.#id} is started already: close it first`);
    const began = performance.now();
    const { height, read, first } = start;
    if (!Number.isSafeInteger(first) || first < 0 || first > height) throw new Error(`${this.#id}: a start at height ${height} is given the first block ${first}`);
    const hash = await this.#hash();
    const file = await InPlaceFile.open(start.folder, this.#name, { windowHeights: start.windowHeights });
    try {
      if (file.size % NODE_BYTES !== 0) throw new Error(`${this.#id}: its file has ${file.size} bytes, not whole roots of ${NODE_BYTES}`);
      const fileHeight = file.height;
      if (fileHeight !== undefined && fileHeight > height) {
        throw new Error(`${this.#id}: its file was written at height ${fileHeight}, past the start's height ${height}`);
      }
      if (fileHeight !== undefined && fileHeight < first) {
        throw new Error(`${this.#id}: its file was written at height ${fileHeight}, before the era's first block ${first}`);
      }
      this.#first = first;
      this.#loaded = 0;
      let tree: GroupedTree;
      if (fileHeight === undefined) {
        if (file.size !== 0) throw new Error(`${this.#id}: its file holds ${file.size} bytes and no height`);
        tree = new GroupedTree(hash, { inPlace: true });
      } else {
        const stored = await this.#rows.tree(read, fileHeight);
        const full = Math.floor(stored.size / GROUP_SIZE);
        if (file.size !== full * NODE_BYTES) {
          throw new Error(`${this.#id}: its file holds ${file.size / NODE_BYTES} group roots at height ${fileHeight}, and the tree there has ${full} full groups`);
        }
        tree = await restoreTree({ hash, who: this.#id, read, height: fileHeight, stored, first, closedRoots: await file.read(0, file.size), values: this.#values, inPlace: true });
      }
      const from = fileHeight === undefined ? first : fileHeight + 1;
      const caught = await this.#catchUp(tree, file, read, from, height);
      const stored = await this.#rows.tree(read, height);
      this.#requireStored(tree, stored, `the tree brought to height ${height}`);
      if (file.height === undefined || file.height < height) await file.write(height, []);
      this.#file = file;
      this.#tree = tree;
      this.#height = height;
      this.#last = undefined;
      this.#startReport = Object.freeze({
        height,
        size: tree.size,
        fileHeight,
        blocks: height - from + 1,
        writes: caught.writes,
        loaded: this.#loaded,
        hashes: caught.hashes,
        ms: performance.now() - began,
      });
      const rows = this.#rows;
      const source = treeSource({
        who: this.#id,
        reads: start.reads,
        first,
        piece: this.#sourcePiece,
        size: async (r, h) => (await rows.tree(r, h)).size,
        values: this.#values,
      });
      return { files: { [this.#name]: file }, sources: { [this.#name]: source }, fields: { [this.#name]: treeFields(tree) } };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  /** Throws unless the tree's size and root are `stored`'s; `what` names the tree in the message. */
  #requireStored(tree: GroupedTree, stored: StoredTree, what: string): void {
    if (stored.size !== tree.size) throw new Error(`${this.#id}: ${what} has ${tree.size} positions, and the stored size is ${stored.size}`);
    requireStoredRoot(this.#id, `${what} has the root`, tree.root(), stored);
  }

  /**
   * Gives `tree` blocks `from` to `to` from the stored rows, in ranges of heights: each range's appends and rewrites in
   * chain order, the tree's size and root then required to be the stored ones at the range's last block, and the
   * file's edits of the range written there. Returns the writes and the hashes made.
   */
  async #catchUp(tree: GroupedTree, file: InPlaceFile, read: RowRead, from: number, to: number): Promise<{ writes: number; hashes: number }> {
    let writes = 0;
    let hashes = 0;
    for (let a = from; a <= to; a += this.#rangeHeights) {
      const b = Math.min(to, a + this.#rangeHeights - 1);
      const appended = await this.#rows.appended(read, a, b);
      const rewritten = await this.#rows.rewritten(read, a, b);
      inChainOrder(appended, a, b, this.#id, "appended");
      inChainOrder(rewritten, a, b, this.#id, "rewritten");
      const changed = new Set<number>();
      let since = 0;
      let i = 0;
      let j = 0;
      while (i < appended.length || j < rewritten.length) {
        // One block at a time: its appends, then its rewrites.
        const h = Math.min(appended[i]?.height ?? Infinity, rewritten[j]?.height ?? Infinity);
        for (; i < appended.length && appended[i]!.height === h; i++, since++) this.#append(tree, appended[i]!);
        for (; j < rewritten.length && rewritten[j]!.height === h; j++, since++) await this.#rewrite(tree, rewritten[j]!, read);
        if (since >= START_COMMIT_LEAVES) {
          const commit = tree.commit();
          for (const g of commit.groups) changed.add(g);
          hashes += commit.hashes;
          since = 0;
          await yieldToLoop();
        }
      }
      const commit = tree.commit();
      for (const g of commit.groups) changed.add(g);
      hashes += commit.hashes;
      const edits = editsOf(tree, changed);
      if (edits.length > 0) {
        this.#requireStored(tree, await this.#rows.tree(read, b), `the tree brought to height ${b}`);
        await file.write(b, edits);
        writes++;
      }
      await yieldToLoop();
    }
    return { writes, hashes };
  }

  /** Appends `leaf`, which must be at the tree's next position. */
  #append(tree: GroupedTree, leaf: StoredLeaf): void {
    if (leaf.position !== tree.size) {
      throw new Error(`${this.#id}: block ${leaf.height} appends a leaf at position ${leaf.position}, where the tree's next position is ${tree.size}`);
    }
    tree.append(leaf.value);
  }

  /** Rewrites `leaf`'s position, its group's leaves loaded first (as at the block before) when the tree lacks them. */
  async #rewrite(tree: GroupedTree, leaf: StoredLeaf, read: RowRead): Promise<void> {
    const { position, height } = leaf;
    if (position >= tree.size) throw new Error(`${this.#id}: block ${height} rewrites position ${position}, past the tree's size ${tree.size}`);
    const group = Math.floor(position / GROUP_SIZE);
    if (!tree.hasRecord(group)) {
      const range = { first: group * GROUP_SIZE, end: (group + 1) * GROUP_SIZE, height: height - 1, low: this.#first };
      const { values } = await this.#values(read, range);
      const record = new Uint8Array(GROUP_RECORD_BYTES);
      values.forEach((value, s) => record.set(value, s * NODE_BYTES));
      try {
        tree.loadRecord(group, record);
      } catch (error) {
        throw new Error(`${this.#id}: group ${group}'s stored leaves as at height ${height - 1} do not hash to its root (${(error as Error).message})`);
      }
      this.#loaded++;
    }
    tree.set(position, leaf.value);
  }

  async block(block: BuilderBlock): Promise<BuilderBlockResult> {
    const { height, read } = block;
    if (this.#last?.height === height) return this.#last.result;
    const tree = this.#tree;
    const file = this.#file;
    if (tree === undefined || file === undefined || this.#height === undefined) throw new Error(`${this.#id} is not started`);
    if (height !== this.#height + 1) throw new Error(`${this.#id}: block ${height} given after height ${this.#height}`);
    const began = performance.now();
    this.#loaded = 0;
    const appended = await this.#rows.appended(read, height, height);
    const rewritten = await this.#rows.rewritten(read, height, height);
    inChainOrder(appended, height, height, this.#id, "appended");
    inChainOrder(rewritten, height, height, this.#id, "rewritten");
    for (const leaf of appended) this.#append(tree, leaf);
    for (const leaf of rewritten) await this.#rewrite(tree, leaf, read);
    const { groups, hashes } = tree.commit();
    this.#requireStored(tree, await this.#rows.tree(read, height), `after block ${height} the tree`);
    const edits = editsOf(tree, groups);
    await file.write(height, edits);
    const result: BuilderBlockResult = Object.freeze({
      changes: {
        [this.#name]: {
          appended: appended.map((leaf) => leaf.value),
          rewritten: rewritten.map((leaf) => ({ key: leaf.position, offset: 0, bytes: leaf.value })),
        },
      },
      fields: { [this.#name]: treeFields(tree) },
    });
    this.#height = height;
    this.#last = { height, result };
    this.#blockReport = Object.freeze({
      height,
      appended: appended.length,
      rewritten: rewritten.length,
      loaded: this.#loaded,
      hashes,
      edits: edits.length,
      ms: performance.now() - began,
    });
    return result;
  }

  async close(): Promise<void> {
    const file = this.#file;
    this.#file = undefined;
    this.#tree = undefined;
    this.#height = undefined;
    this.#last = undefined;
    await file?.close();
  }
}
