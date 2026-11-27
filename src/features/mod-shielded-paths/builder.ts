/**
 * The builder `mod-shielded-paths` registers with `mod-shielded`: both parts of the name `paths`, the public file of
 * the full groups' roots and the PIR table of groups of 256 commitments (layout C′,
 * `docs/private-sync/shielded/path.md`).
 *
 * - **The tree.** A `GroupedTree` with the ledger's hash, append-only, held while the builder is started. It keeps the
 *   full groups' roots and the open group's values; the full groups' records are not kept (the table holds them, and
 *   its source reads them from the stored rows).
 * - **The file** `paths`: 32 bytes a full group, entry g the root of group g, appended when a block closes a group. A
 *   block that closes none is given to it all the same, and writes nothing to disk.
 * - **A start** at height h opens the file and reads the tree's size N and root at h. The file holds F roots and
 *   ⌊N / 256⌋ full groups are needed: F more is a file that is not this chain's (the start fails); F fewer is a
 *   first start, or a file behind, and the missing groups are hashed one at a time from the stored rows, their roots
 *   appended in pieces that end at a block's end, at the height of that block, yielding to the event loop after each
 *   group (a stop continues from the file). The tree is then restored from the file's roots and the open group's
 *   commitments, and its root must be the stored root at h: that is what ties the file to the chain; a difference
 *   fails the start, naming both roots.
 * - **A block** at height h: its shielded outputs, in chain order, each at the tree's next position, appended; the
 *   changes hashed; the tree's size and root must be those stored for h; the roots of the groups the block closed
 *   appended to the file. It gives the follower the block's commitments as leaves, and `root` and `openRoot`. A root
 *   that differs or a position out of order is thrown: the sync module drops the submodule, and `paths` leaves the
 *   manifest; a wrong path is never published. The result of the last block is kept, so the same height given again
 *   (after a failure that was not this submodule's) returns it without touching the tree or the file.
 * - **The source** of the table: `count(h)` is the tree's size stored for h, `read(h, first, end)` the commitments of
 *   those positions from the stored rows, in pieces of at most `sourcePiece` positions, each its own short read.
 *
 * Imports nothing of the core but the module library's types: the rows come through {@link ZswapRows}.
 */

import { GROUP_RECORD_BYTES, GROUP_SIZE, GroupedTree, groupRootOf, NODE_BYTES, type TreeHash } from "../../private-sync/merkle/index.js";
import { AppendOnlyFile } from "../../private-sync/tables/files/index.js";
import type { RecordSource, SourcePiece } from "../../private-sync/tables/follow/index.js";
import type {
  BuilderBlock,
  BuilderBlockResult,
  BuilderStart,
  BuilderStarted,
  NameFields,
  ReadSource,
  RowRead,
  SubmoduleBuilder,
} from "../../private-sync/tables/module/index.js";
import { commitmentsOf, heightHolding, STORED_ZSWAP_ROWS, type ZswapRows } from "./rows.js";

/** The name this submodule gives, both its file and its table. */
export const PATHS_NAME = "paths";

/** The most full groups a start hashes before it appends their roots: a piece's roots, 8 KiB. */
export const START_PIECE_GROUPS = 256;

/** The most positions one read of the table's source gives. */
export const SOURCE_PIECE = 65_536;

/** How the builder is made. */
export interface PathsBuilderOptions {
  /** The tree's hash, asked at each start (the module loads it once). */
  readonly hash: () => TreeHash | Promise<TreeHash>;
  /** The stored rows: `core-ledger-state`'s tables by default. */
  readonly rows?: ZswapRows;
  /** The most full groups a start hashes before it appends their roots: {@link START_PIECE_GROUPS} by default. */
  readonly startPieceGroups?: number;
  /** The most positions one read of the source gives: {@link SOURCE_PIECE} by default. */
  readonly sourcePiece?: number;
}

/** What the last start cost. */
export interface PathsStartReport {
  readonly height: number;
  /** The tree's size at the start's height. */
  readonly size: number;
  /** Full groups hashed from the rows (a first start: all of them). */
  readonly groupsHashed: number;
  /** Roots the file held when it was opened. */
  readonly rootsInFile: number;
  readonly ms: number;
}

/** What the last block cost. */
export interface PathsBlockReport {
  readonly height: number;
  readonly outputs: number;
  /** Node hashes made for it (the tree's commit). */
  readonly hashes: number;
  /** Groups it closed. */
  readonly closed: number;
  readonly ms: number;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);
const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function positive(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${what} is a whole number of 1 or more, got ${value}`);
  return value;
}

/** `root` and `openRoot` of a tree, as the manifest writes them. */
function fieldsOf(tree: GroupedTree): NameFields {
  return { root: hex(tree.root()), openRoot: hex(tree.openRoot()) };
}

/** The builder of `paths` (see the module comment). */
export class PathsBuilder implements SubmoduleBuilder {
  readonly #hash: PathsBuilderOptions["hash"];
  readonly #rows: ZswapRows;
  readonly #startPieceGroups: number;
  readonly #sourcePiece: number;
  #file: AppendOnlyFile | undefined;
  #tree: GroupedTree | undefined;
  /** The last height given: the start's, then each block's. */
  #height: number | undefined;
  #last: { readonly height: number; readonly result: BuilderBlockResult } | undefined;
  #startReport: PathsStartReport | undefined;
  #blockReport: PathsBlockReport | undefined;

  constructor(options: PathsBuilderOptions) {
    this.#hash = options.hash;
    this.#rows = options.rows ?? STORED_ZSWAP_ROWS;
    this.#startPieceGroups = positive(options.startPieceGroups ?? START_PIECE_GROUPS, "a start's piece of groups");
    this.#sourcePiece = positive(options.sourcePiece ?? SOURCE_PIECE, "a source's piece of positions");
  }

  /** What the last start cost; undefined before one. */
  get startReport(): PathsStartReport | undefined {
    return this.#startReport;
  }

  /** What the last block cost; undefined before one. */
  get blockReport(): PathsBlockReport | undefined {
    return this.#blockReport;
  }

  async start(start: BuilderStart): Promise<BuilderStarted> {
    if (this.#file !== undefined) throw new Error("mod-shielded-paths is started already: close it first");
    const began = performance.now();
    const hash = await this.#hash();
    const { height, read } = start;
    const file = await AppendOnlyFile.open(start.folder, PATHS_NAME, { windowHeights: start.windowHeights });
    try {
      if (file.size % NODE_BYTES !== 0) throw new Error(`mod-shielded-paths: its file has ${file.size} bytes, not whole roots of ${NODE_BYTES}`);
      if (file.height !== undefined && file.height > height) {
        throw new Error(`mod-shielded-paths: its file was written at height ${file.height}, past the start's height ${height}`);
      }
      const stored = await this.#rows.tree(read, height);
      const full = Math.floor(stored.size / GROUP_SIZE);
      const rootsInFile = file.size / NODE_BYTES;
      if (rootsInFile > full) {
        throw new Error(`mod-shielded-paths: its file holds ${rootsInFile} group roots, and the tree at height ${height} has ${full} full groups`);
      }
      const groupsHashed = await this.#catchUp(hash, file, read, height, full);
      const openFirst = full * GROUP_SIZE;
      const open = await commitmentsOf(this.#rows, read, { first: openFirst, end: stored.size, height });
      const openValues = new Uint8Array(open.commitments.length * NODE_BYTES);
      open.commitments.forEach((c, i) => openValues.set(c, i * NODE_BYTES));
      const tree = GroupedTree.restore(hash, { size: stored.size, closedRoots: await file.read(0, full * NODE_BYTES), openValues });
      const root = tree.root();
      if (!equal(root, stored.root)) {
        throw new Error(`mod-shielded-paths: the tree restored at height ${height} has the root ${hex(root)}, and the stored root is ${hex(stored.root)}`);
      }
      if (file.height === undefined || file.height < height) await file.append(height, new Uint8Array(0));
      this.#file = file;
      this.#tree = tree;
      this.#height = height;
      this.#last = undefined;
      this.#startReport = Object.freeze({ height, size: stored.size, groupsHashed, rootsInFile, ms: performance.now() - began });
      return { files: { [PATHS_NAME]: file }, sources: { [PATHS_NAME]: this.#source(start.reads) }, fields: { [PATHS_NAME]: fieldsOf(tree) } };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  /**
   * Appends to `file` the roots of the full groups it lacks, up to `full`, hashed from the stored rows: in pieces of at
   * most `startPieceGroups` groups that end at a block's end, each appended at that block's height. Returns
   * the groups hashed.
   */
  async #catchUp(hash: TreeHash, file: AppendOnlyFile, read: RowRead, height: number, full: number): Promise<number> {
    let have = file.size / NODE_BYTES;
    const from = have;
    let low = 0;
    while (have < full) {
      const wanted = Math.min(full, have + this.#startPieceGroups);
      // The piece ends at the block holding its last position, and takes every group that block closes.
      const last = await heightHolding(this.#rows, read, wanted * GROUP_SIZE - 1, low, height);
      const closed = Math.min(full, Math.floor((await this.#rows.tree(read, last)).size / GROUP_SIZE));
      const { commitments } = await commitmentsOf(this.#rows, read, { first: have * GROUP_SIZE, end: closed * GROUP_SIZE, height: last, low });
      const roots = new Uint8Array((closed - have) * NODE_BYTES);
      const record = new Uint8Array(GROUP_RECORD_BYTES);
      for (let g = 0; g < closed - have; g++) {
        for (let s = 0; s < GROUP_SIZE; s++) record.set(commitments[g * GROUP_SIZE + s]!, s * NODE_BYTES);
        roots.set(groupRootOf(hash, record, GROUP_SIZE), g * NODE_BYTES);
        await yieldToLoop();
      }
      if (file.height !== undefined && file.height >= last) {
        throw new Error(`mod-shielded-paths: its file was written at height ${file.height}, and group ${have} closes at height ${last}`);
      }
      await file.append(last, roots);
      have = closed;
      low = last;
    }
    return have - from;
  }

  async block(block: BuilderBlock): Promise<BuilderBlockResult> {
    const { height, read } = block;
    if (this.#last?.height === height) return this.#last.result;
    const tree = this.#tree;
    const file = this.#file;
    if (tree === undefined || file === undefined || this.#height === undefined) throw new Error("mod-shielded-paths is not started");
    if (height !== this.#height + 1) throw new Error(`mod-shielded-paths: block ${height} given after height ${this.#height}`);
    const began = performance.now();
    const outputs = await this.#rows.outputs(read, height, height);
    const closedBefore = tree.fullGroups;
    const appended: Uint8Array[] = [];
    for (const output of outputs) {
      if (output.position !== tree.size) {
        throw new Error(`mod-shielded-paths: block ${height} has an output at position ${output.position}, where the tree's next position is ${tree.size}`);
      }
      tree.append(output.commitment);
      appended.push(output.commitment);
    }
    const { hashes } = tree.commit();
    const stored = await this.#rows.tree(read, height);
    if (stored.size !== tree.size) throw new Error(`mod-shielded-paths: after block ${height} the tree has ${tree.size} positions, and the stored size is ${stored.size}`);
    const root = tree.root();
    if (!equal(root, stored.root)) {
      throw new Error(`mod-shielded-paths: after block ${height} the tree's root is ${hex(root)}, and the stored root is ${hex(stored.root)}`);
    }
    await file.append(height, tree.closedRoots(closedBefore, tree.fullGroups));
    const result: BuilderBlockResult = Object.freeze({
      changes: { [PATHS_NAME]: { appended } },
      fields: { [PATHS_NAME]: fieldsOf(tree) },
    });
    this.#height = height;
    this.#last = { height, result };
    this.#blockReport = Object.freeze({ height, outputs: outputs.length, hashes, closed: tree.fullGroups - closedBefore, ms: performance.now() - began });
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

  /** The table's source: positions read from the stored rows through reads of its own (see the module comment). */
  #source(reads: ReadSource): RecordSource {
    const rows = this.#rows;
    const most = this.#sourcePiece;
    return {
      count: (height: number) => reads.read(async (read) => (await rows.tree(read, height)).size),
      read: (height: number, first: number, end: number): AsyncIterable<SourcePiece> => ({
        async *[Symbol.asyncIterator]() {
          let at = first;
          let low = 0;
          while (at < end) {
            const stop = Math.min(end, at + most);
            const piece = await reads.read((read) => commitmentsOf(rows, read, { first: at, end: stop, height, low }));
            yield piece.commitments;
            low = piece.last;
            at = stop;
          }
        },
      }),
    };
  }
}
