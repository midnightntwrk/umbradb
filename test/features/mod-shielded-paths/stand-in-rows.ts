import { GROUP_SIZE, GroupedTree, NODE_BYTES, type TreeHash } from "../../../src/private-sync/merkle/index.js";
import type { ReadSource, RowRead } from "../../../src/private-sync/tables/module/index.js";
import type { StoredOutput, StoredTree, ZswapRows } from "../../../src/features/mod-shielded-paths/rows.js";
import { valueAt } from "../../private-sync/merkle/fake-hash.js";

/**
 * A stand-in for the stored rows `mod-shielded-paths` reads, without a database: a chain of blocks, each with its
 * shielded outputs (commitments drawn from a seed, positions in order), and the tree after each block (its size, and
 * its root by the hash given, through the Merkle library's tree fed the same commitments). A test can change what a
 * height stores (a root, an output's position) to see the submodule refuse it, and counts the reads made.
 */
export class StandInRows implements ZswapRows {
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
    return height === 0 ? 0 : this.sizes[height - 1]!;
  }

  /** Group `g`'s 8,192-byte record at a tree of `size` positions: zero past the size. */
  record(group: number, size: number): Uint8Array {
    const out = new Uint8Array(GROUP_SIZE * NODE_BYTES);
    for (let s = 0; s < GROUP_SIZE && group * GROUP_SIZE + s < size; s++) out.set(this.commitment(group * GROUP_SIZE + s), s * NODE_BYTES);
    return out;
  }

  async tree(_read: RowRead, height: number): Promise<StoredTree> {
    this.treeReads++;
    if (!Number.isSafeInteger(height) || height < 0 || height > this.head) throw new Error(`no ledger state is stored for height ${height}`);
    return { size: this.sizes[height]!, root: this.forcedRoots.get(height) ?? this.roots[height]! };
  }

  async outputs(_read: RowRead, from: number, to: number): Promise<StoredOutput[]> {
    this.outputReads++;
    const out: StoredOutput[] = [];
    for (let h = Math.max(0, from); h <= Math.min(to, this.head); h++) {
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
