import { GROUP_SIZE, GroupedTree, NODE_BYTES, type TreeHash } from "../../../../../src/private-sync/merkle/index.js";
import type { ReadSource, RowRead, StoredOutput, StoredTree, TreeRows } from "../../../../../src/private-sync/tables/module/index.js";
import { valueAt } from "../../../merkle/fake-hash.js";

/**
 * A stand-in for a tree's stored rows, as the module library's path builder reads them, without a database: a chain of
 * blocks, each with its outputs (commitments drawn from a seed, positions in order), and the tree after each block (its
 * size, and its root by the hash given, through the Merkle library's tree fed the same commitments). A test can change
 * what a height stores (a root, an output's position) to see the builder refuse it, and counts the reads made.
 *
 * {@link StandInRows.earlierEra} first stores heights of an earlier ledger era: sizes and roots of another tree, larger
 * than the new era's at its start, and no outputs; the tree then starts empty at {@link StandInRows.first}, as the Dust
 * trees do at a new era. The lowest height read is kept, so a test can see that nothing below the era was read.
 */
export class StandInRows implements TreeRows {
  readonly hash: TreeHash;
  readonly seed: number;
  /** Outputs per block, from block 0. */
  readonly counts: number[] = [];
  /** The tree's size after each block. */
  readonly sizes: number[] = [];
  readonly roots: Uint8Array[] = [];
  /** Stored roots changed by the test, by height. */
  readonly forcedRoots = new Map<number, Uint8Array>();
  /** Stored positions changed by the test: position → the position the row says. */
  readonly forcedPositions = new Map<number, number>();
  /** Reads of a tree's state, and of outputs. */
  treeReads = 0;
  outputReads = 0;
  /** The lowest height read, of a tree's state or of outputs; undefined before a read. */
  lowestRead: number | undefined;
  /** The first block of the tree's era: 0 unless {@link earlierEra} stored heights before it. */
  first = 0;
  readonly #tree: GroupedTree;

  constructor(hash: TreeHash, seed = 0) {
    this.hash = hash;
    this.seed = seed;
    this.#tree = new GroupedTree(hash);
  }

  /** The commitment at `position`. */
  commitment(position: number): Uint8Array {
    return valueAt(position, this.seed);
  }

  /** The latest height. */
  get head(): number {
    return this.counts.length - 1;
  }

  /**
   * Stores `heights` heights of an earlier era before any block of this one: their sizes run from 500 + height, their
   * roots are drawn, and they have no outputs. The tree's era then begins at the next height.
   */
  earlierEra(heights: number): this {
    if (this.counts.length > 0) throw new Error("an earlier era goes before every block");
    for (let h = 0; h < heights; h++) {
      this.counts.push(0);
      this.sizes.push(500 + h);
      this.roots.push(valueAt(1_000_000 + h, this.seed));
    }
    this.first = heights;
    return this;
  }

  /** Adds blocks with these outputs each; returns the last height. */
  add(...counts: number[]): number {
    for (const count of counts) {
      for (let i = 0; i < count; i++) this.#tree.append(this.commitment(this.#tree.size));
      this.#tree.commit();
      this.counts.push(count);
      this.sizes.push(this.#tree.size);
      this.roots.push(this.#tree.root());
    }
    return this.head;
  }

  /** Adds blocks until the tree holds `size` positions, `perBlock` outputs a block (the last one fewer). */
  growTo(size: number, perBlock: number): number {
    while (this.#tree.size < size) this.add(Math.min(perBlock, size - this.#tree.size));
    return this.head;
  }

  /** The first position of block `height`. */
  firstOf(height: number): number {
    return height === this.first ? 0 : this.sizes[height - 1]!;
  }

  #saw(height: number): void {
    if (this.lowestRead === undefined || height < this.lowestRead) this.lowestRead = height;
  }

  /** Group `g`'s 8,192-byte record at a tree of `size` positions: zero past the size. */
  record(group: number, size: number): Uint8Array {
    const out = new Uint8Array(GROUP_SIZE * NODE_BYTES);
    for (let s = 0; s < GROUP_SIZE && group * GROUP_SIZE + s < size; s++) out.set(this.commitment(group * GROUP_SIZE + s), s * NODE_BYTES);
    return out;
  }

  async tree(_read: RowRead, height: number): Promise<StoredTree> {
    this.treeReads++;
    this.#saw(height);
    if (!Number.isSafeInteger(height) || height < 0 || height > this.head) throw new Error(`no ledger state is stored for height ${height}`);
    return { size: this.sizes[height]!, root: this.forcedRoots.get(height) ?? this.roots[height]! };
  }

  async outputs(_read: RowRead, from: number, to: number): Promise<StoredOutput[]> {
    this.outputReads++;
    this.#saw(from);
    const out: StoredOutput[] = [];
    for (let h = Math.max(this.first, from); h <= Math.min(to, this.head); h++) {
      for (let p = this.firstOf(h); p < this.sizes[h]!; p++) {
        out.push({ height: h, position: this.forcedPositions.get(p) ?? p, commitment: this.commitment(p) });
      }
    }
    return out;
  }
}

/** A read the stand-in rows do not use. */
export const NO_READ: RowRead = Object.freeze({ height: null, query: async () => [] });

/** Reads outside the steps, counted. */
export function countedReads(): ReadSource & { count: number } {
  const reads = {
    count: 0,
    read: async <T>(body: (read: RowRead) => Promise<T>): Promise<T> => {
      reads.count++;
      return body(NO_READ);
    },
  };
  return reads;
}
