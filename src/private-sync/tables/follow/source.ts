/**
 * What a sync module hands the follower: each chain block's changes of a name, and a source of a name's records at a
 * height, which a start and a rebuild read. Records by kind, never cells: the library places them.
 *
 * - `records` names (`commitments`, `nullifiers`, `first-coins`): records appended in key order, and records rewritten
 *   in place. A nullifier's 33-byte record (`nullifierRecord`) is appended in chain order: its key is its entry's
 *   position in the nullifier file.
 * - `groups` names (`paths` of both modules, `generation-paths`): leaves appended in tree order (32 bytes each), and
 *   leaves rewritten in place, keyed by tree position.
 */

/**
 * Bytes rewritten in place: bytes [offset, offset + length) of the record of `key` (of the leaf at tree position
 * `key` in a group table), whole cells: an even offset, and an even length or one that reaches the record's end.
 */
export interface Rewrite {
  readonly key: number;
  readonly offset: number;
  readonly bytes: Uint8Array;
}

/**
 * What one chain block changed in a name. Appended items apply first, in order, then the rewrites, in order: a record
 * appended and rewritten in one chain block ends with its rewritten bytes.
 */
export interface BlockChanges {
  /** Records appended in key order (`records`), or leaves appended in tree order (`groups`). */
  readonly appended?: readonly Uint8Array[];
  /** Records or leaves rewritten in place. */
  readonly rewritten?: readonly Rewrite[];
}

/** One piece of the items a source gives: records or leaves. */
export type SourcePiece = readonly Uint8Array[];

/**
 * A name's records at a height, as the database holds them: what a start and a rebuild read.
 *
 * - `count(height)`: the records (`records`) or the leaves (`groups`) at `height`.
 * - `read(height, first, end)`: items [first, end) as they were at `height` (a record rewritten after it with its
 *   earlier bytes), in key order (tree order for leaves), in pieces of any size.
 *
 * A source is read at heights the follower has published or is publishing, while later chain blocks may already be
 * stored: a build that runs beside the chain reads the height it started at.
 */
export interface RecordSource {
  count(height: number): number | Promise<number>;
  read(height: number, first: number, end: number): Iterable<SourcePiece> | AsyncIterable<SourcePiece>;
}

/** The changes of several chain blocks as one: every append in order, then every rewrite in order. */
export function joinedChanges(blocks: readonly BlockChanges[]): BlockChanges {
  return {
    appended: blocks.flatMap((b) => b.appended ?? []),
    rewritten: blocks.flatMap((b) => b.rewritten ?? []),
  };
}
