/**
 * The seam to the window of past heights: which heights a sync module's tables answer once a height is published. A
 * manifest's `oldestHeight`, the window of manifests the module keeps, and the heights its routes resolve all follow
 * from it, so a manifest never names a height its tables do not answer.
 *
 * The follower of this branch (`../follow/`) answers the height it serves only: a call at an earlier height is
 * `HeightLeft` (`410 height-gone`). So the window is that one height ({@link SERVED_HEIGHT_ONLY}). When the window of
 * past heights is added to the follower, this seam takes the oldest height from it, and the manifest of each height
 * of the window is then served at `/<height>/manifest`.
 */

import type { ModuleFollower } from "../follow/index.js";

/** What the seam reads at a publication. */
export interface WindowAt {
  readonly follower: ModuleFollower;
  /** The height published. */
  readonly latest: number;
  /** The first height published since the start. */
  readonly first: number;
}

/** The oldest height the tables answer once `latest` is published: between `first` and `latest`. */
export type TablesWindow = (at: WindowAt) => number;

/** The follower's window: the height it serves, alone. */
export const SERVED_HEIGHT_ONLY: TablesWindow = ({ latest }) => latest;

/**
 * The last `length` heights published since the start. For tests of the module's window of manifests over a
 * follower that answers its served height only; the follower's own window replaces it.
 */
export function lastHeights(length: number): TablesWindow {
  if (!Number.isSafeInteger(length) || length < 1) throw new RangeError(`a window's length is a whole number of 1 or more, got ${length}`);
  return ({ latest, first }) => Math.max(first, latest - length + 1);
}
