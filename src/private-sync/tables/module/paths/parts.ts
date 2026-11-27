/**
 * The parts of a path builder that do not depend on how its tree changes: the values of a range of positions read from
 * the stored rows, the table's record source, the tree restored at a height and tied to the stored root, and the fields
 * the manifest takes. {@link PathsBuilder} (`./builder.ts`) composes them for a tree that only grows; a builder of a tree
 * whose leaves are rewritten in place takes the same parts with its own {@link ValuesOf}, and writes its own block step
 * and file.
 *
 * **The era's first block.** Every part takes `first`, the first block of the files (`BuilderStart.first`): positions
 * are counted from it, no row of an earlier height is read, and a search for the block holding a position starts there.
 * Below it the stored sizes are another era's (the Dust trees start again empty at a ledger era), so a search that
 * started lower could stop in the wrong era.
 *
 * Errors begin with `who`, the submodule's id.
 */

import { GROUP_SIZE, GroupedTree, NODE_BYTES, type TreeHash } from "../../../merkle/index.js";
import type { RecordSource, SourcePiece } from "../../follow/index.js";
import type { NameFields, ReadSource, RowRead } from "../builder.js";
import { commitmentsOf, type StoredTree, type TreeRows } from "./rows.js";

/** Positions [`first`, `end`) of a tree as it was after block `height`. */
export interface PositionRange {
  readonly first: number;
  readonly end: number;
  readonly height: number;
  /** A height known not to be past the block holding `first`: the era's first block at least. */
  readonly low: number;
}

/** The values stored at a range of positions, in order, and the height of the block holding the last. */
export interface RangeValues {
  readonly values: readonly Uint8Array[];
  /** The block holding the range's last position; `low` for an empty range. */
  readonly last: number;
}

/** Reads the values of a range of a tree's positions from the stored rows. */
export type ValuesOf = (read: RowRead, range: PositionRange) => Promise<RangeValues>;

/** The values of a tree that only grows: each position's output, by the rows rule of `./rows.ts`. */
export function outputValues(rows: TreeRows, who: string): ValuesOf {
  return async (read, range) => {
    const { commitments, last } = await commitmentsOf(rows, read, range, who);
    return { values: commitments, last };
  };
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** Whether two roots are equal. */
export function sameRoot(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/**
 * Throws unless `root` is the root stored for the same height, naming both: `what` says whose root it is ("the tree
 * restored at height 8 has the root", "after block 9 the tree's root is").
 */
export function requireStoredRoot(who: string, what: string, root: Uint8Array, stored: StoredTree): void {
  if (!sameRoot(root, stored.root)) throw new Error(`${who}: ${what} ${hex(root)}, and the stored root is ${hex(stored.root)}`);
}

/** How {@link restoreTree} restores a tree. */
export interface RestoreAt {
  readonly hash: TreeHash;
  readonly who: string;
  /** The read the start was given. */
  readonly read: RowRead;
  /** The start's height, and the tree as stored after its block. */
  readonly height: number;
  readonly stored: StoredTree;
  /** The era's first block. */
  readonly first: number;
  /** The roots of the full groups, 32 bytes each: ⌊stored size / 256⌋ of them. */
  readonly closedRoots: Uint8Array;
  /** The open group's values, read from the stored rows. */
  readonly values: ValuesOf;
  /**
   * A tree whose leaves are rewritten in place: it keeps its full groups' records. A tree that only grows is restored
   * with `dropFullRecords`, so it keeps no full group's record (the table's source reads them from the stored rows).
   */
  readonly inPlace?: boolean;
}

/**
 * The tree at `height`, restored from the full groups' roots and the open group's values, its root required to be the
 * stored one: that is what ties a file of group roots to the chain. A difference throws, naming both roots.
 */
export async function restoreTree(at: RestoreAt): Promise<GroupedTree> {
  const full = at.closedRoots.length / NODE_BYTES;
  if (!Number.isInteger(full)) throw new Error(`${at.who}: ${at.closedRoots.length} bytes of group roots are not whole roots of ${NODE_BYTES}`);
  const open = await at.values(at.read, { first: full * GROUP_SIZE, end: at.stored.size, height: at.height, low: at.first });
  const openValues = new Uint8Array(open.values.length * NODE_BYTES);
  open.values.forEach((value, i) => openValues.set(value, i * NODE_BYTES));
  const tree = GroupedTree.restore(at.hash, { size: at.stored.size, closedRoots: at.closedRoots, openValues }, {
    inPlace: at.inPlace === true,
    dropFullRecords: at.inPlace !== true,
  });
  requireStoredRoot(at.who, `the tree restored at height ${at.height} has the root`, tree.root(), at.stored);
  return tree;
}

/** How {@link treeSource} reads. */
export interface TreeSourceOptions {
  readonly who: string;
  /** Reads opened outside the steps: `BuilderStart.reads`. */
  readonly reads: ReadSource;
  /** The era's first block. */
  readonly first: number;
  /** The most positions one read gives. */
  readonly piece: number;
  /** The tree's size stored after block `height`: the table's count of records. */
  readonly size: (read: RowRead, height: number) => Promise<number>;
  readonly values: ValuesOf;
}

/**
 * The record source of a group table: `count(h)` is the tree's stored size after block h, `read(h, first, end)` the
 * values of those positions as at h, in pieces of at most `piece` positions, each its own short read.
 */
export function treeSource(options: TreeSourceOptions): RecordSource {
  const { reads, values, piece, first: eraFirst } = options;
  return {
    count: (height: number) => reads.read((read) => options.size(read, height)),
    read: (height: number, first: number, end: number): AsyncIterable<SourcePiece> => ({
      async *[Symbol.asyncIterator]() {
        let at = first;
        let low = eraFirst;
        while (at < end) {
          const stop = Math.min(end, at + piece);
          const got = await reads.read((read) => values(read, { first: at, end: stop, height, low }));
          yield got.values;
          low = got.last;
          at = stop;
        }
      },
    }),
  };
}

/** What the manifest takes of a tree: `root` and `openRoot`, and its size as `leaves` when asked. */
export function treeFields(tree: GroupedTree, options: { readonly leaves?: boolean } = {}): NameFields {
  const fields: NameFields = { root: hex(tree.root()), openRoot: hex(tree.openRoot()) };
  return options.leaves === true ? { leaves: tree.size, ...fields } : fields;
}
