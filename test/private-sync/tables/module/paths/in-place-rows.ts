import { GROUP_RECORD_BYTES, GROUP_SIZE, GroupedTree, NODE_BYTES, type TreeHash } from "../../../../../src/private-sync/merkle/index.js";
import type {
  InPlaceTreeRows,
  PositionRange,
  PositionValue,
  RowRead,
  StoredLeaf,
  StoredTree,
} from "../../../../../src/private-sync/tables/module/index.js";
import { valueAt } from "../../../merkle/fake-hash.js";

/**
 * A stand-in for the stored rows of a tree whose leaves are rewritten in place, as the module library's in-place path
 * builder reads them, without a database: a chain of blocks, each with the leaves it appends (positions in order) and
 * the positions it rewrites (in its order), every value drawn from a seed and the position's version (0 when appended,
 * then one more at each rewrite), and the tree after each block (its size, and its root by the hash given, through the
 * Merkle library's tree made `inPlace`, fed the same leaves).
 *
 * {@link StandInLeafRows.earlierEra} first stores heights of an earlier era (sizes and roots of another tree, no rows),
 * as the Dust trees start empty at a new ledger era; the lowest height read is kept. A test can change what a height
 * stores (a root, a stored value) and counts the reads made.
 */
export class StandInLeafRows implements InPlaceTreeRows {
  readonly hash: TreeHash;
  readonly seed: number;
  /** Per block from 0: the leaves it appends, and the positions it rewrites. */
  readonly blocks: { readonly appended: number; readonly rewritten: readonly number[] }[] = [];
  readonly sizes: number[] = [];
  readonly roots: Uint8Array[] = [];
  /** Stored roots changed by the test, by height. */
  readonly forcedRoots = new Map<number, Uint8Array>();
  /** Stored values changed by the test, by `position/version`. */
  readonly forcedValues = new Map<string, Uint8Array>();
  /** Positions a values read leaves out. */
  readonly hidden = new Set<number>();
  reads = { tree: 0, appended: 0, rewritten: 0, values: 0 };
  /** The lowest height read; undefined before a read. */
  lowestRead: number | undefined;
  /** The first block of the tree's era. */
  first = 0;
  /** Per position, the heights of its versions: appended, then each rewrite. */
  readonly #versions: number[][] = [];
  readonly #tree: GroupedTree;

  constructor(hash: TreeHash, seed = 0) {
    this.hash = hash;
    this.seed = seed;
    this.#tree = new GroupedTree(hash, { inPlace: true });
  }

  get head(): number {
    return this.blocks.length - 1;
  }

  /** Stores `heights` heights of an earlier era before any block of this one. */
  earlierEra(heights: number): this {
    if (this.blocks.length > 0) throw new Error("an earlier era goes before every block");
    for (let h = 0; h < heights; h++) {
      this.blocks.push({ appended: 0, rewritten: [] });
      this.sizes.push(300 + h);
      this.roots.push(valueAt(2_000_000 + h, this.seed));
    }
    this.first = heights;
    return this;
  }

  /** Value `version` of `position`, as drawn (before any change the test made). */
  drawn(position: number, version: number): Uint8Array {
    const out = valueAt(position + 1_000_003 * version, this.seed);
    out[NODE_BYTES - 1] = 0;
    return out;
  }

  /** The stored value of version `version` of `position`. */
  stored(position: number, version: number): Uint8Array {
    return this.forcedValues.get(`${position}/${version}`) ?? this.drawn(position, version);
  }

  /** Adds a block appending `appended` leaves and rewriting `rewritten` (in order); returns its height. */
  block(appended: number, ...rewritten: number[]): number {
    const height = this.blocks.length;
    for (let i = 0; i < appended; i++) {
      const position = this.#tree.size;
      this.#versions.push([height]);
      this.#tree.append(this.drawn(position, 0));
    }
    for (const position of rewritten) {
      const versions = this.#versions[position];
      if (versions === undefined) throw new RangeError(`no position ${position} to rewrite at ${height}`);
      versions.push(height);
      this.#tree.set(position, this.drawn(position, versions.length - 1));
    }
    this.#tree.commit();
    this.blocks.push({ appended, rewritten });
    this.sizes.push(this.#tree.size);
    this.roots.push(this.#tree.root());
    return height;
  }

  /** Adds blocks of `perBlock` appended leaves until the tree holds `size`; returns the last height. */
  growTo(size: number, perBlock: number): number {
    while (this.#tree.size < size) this.block(Math.min(perBlock, size - this.#tree.size));
    return this.head;
  }

  /** The version of `position` at `height` (−1 when not appended yet). */
  versionAt(position: number, height: number): number {
    return (this.#versions[position] ?? []).filter((h) => h <= height).length - 1;
  }

  /** The value of `position` at `height`, as drawn. */
  valueAt(position: number, height: number): Uint8Array {
    const version = this.versionAt(position, height);
    if (version < 0) throw new RangeError(`position ${position} is not in the tree at ${height}`);
    return this.drawn(position, version);
  }

  /** Every value of the tree at `height`. */
  valuesAt(height: number): Uint8Array[] {
    return Array.from({ length: this.sizes[height]! }, (_, p) => this.valueAt(p, height));
  }

  /** Group `g`'s record at `height`: zero past the size. */
  record(group: number, height: number): Uint8Array {
    const out = new Uint8Array(GROUP_RECORD_BYTES);
    const size = this.sizes[height]!;
    for (let s = 0; s < GROUP_SIZE && group * GROUP_SIZE + s < size; s++) out.set(this.valueAt(group * GROUP_SIZE + s, height), s * NODE_BYTES);
    return out;
  }

  /** The first position of block `height`. */
  firstOf(height: number): number {
    return height === this.first ? 0 : this.sizes[height - 1]!;
  }

  #saw(height: number): void {
    if (this.lowestRead === undefined || height < this.lowestRead) this.lowestRead = height;
  }

  async tree(_read: RowRead, height: number): Promise<StoredTree> {
    this.reads.tree++;
    this.#saw(height);
    if (!Number.isSafeInteger(height) || height < 0 || height > this.head) throw new Error(`no ledger state is stored for height ${height}`);
    return { size: this.sizes[height]!, root: this.forcedRoots.get(height) ?? this.roots[height]! };
  }

  async appended(_read: RowRead, from: number, to: number): Promise<StoredLeaf[]> {
    this.reads.appended++;
    this.#saw(from);
    const out: StoredLeaf[] = [];
    for (let h = Math.max(this.first, from); h <= Math.min(to, this.head); h++) {
      for (let p = this.firstOf(h); p < this.sizes[h]!; p++) out.push({ height: h, position: p, value: this.stored(p, 0) });
    }
    return out;
  }

  async rewritten(_read: RowRead, from: number, to: number): Promise<StoredLeaf[]> {
    this.reads.rewritten++;
    this.#saw(from);
    const out: StoredLeaf[] = [];
    for (let h = Math.max(this.first, from); h <= Math.min(to, this.head); h++) {
      const seen = new Map<number, number>();
      for (const p of this.blocks[h]!.rewritten) {
        // The version this rewrite made: the versions of earlier blocks, the append if it is this block's, then the
        // block's earlier rewrites of p.
        const before = this.#versions[p]!.filter((v) => v < h).length + (this.#versions[p]![0] === h ? 1 : 0);
        const k = seen.get(p) ?? 0;
        seen.set(p, k + 1);
        out.push({ height: h, position: p, value: this.stored(p, before + k) });
      }
    }
    return out;
  }

  async values(_read: RowRead, range: PositionRange): Promise<PositionValue[]> {
    this.reads.values++;
    this.#saw(range.low);
    if (range.low < this.first) throw new Error(`a values read below the era's first block ${this.first}`);
    const out: PositionValue[] = [];
    const size = this.sizes[range.height]!;
    for (let p = range.first; p < Math.min(range.end, size); p++) {
      if (this.hidden.has(p)) continue;
      out.push({ position: p, value: this.stored(p, this.versionAt(p, range.height)) });
    }
    return out;
  }
}
