/**
 * The seam to the window of past heights: which heights a sync module's tables answer once a height is published. A
 * manifest's `oldestHeight`, the window of manifests the module keeps, and the heights its routes resolve all follow
 * from it, so a manifest never names a height its tables do not answer.
 *
 * The follower (`../follow/`) answers every height of its own window: the heights published since it started, up to
 * the last `windowHeights` (the latest and the 19 before it by default), each as its tables were then. The default
 * ({@link FOLLOWER_WINDOW}) is that window, so a manifest of each of those heights is served at `/<height>/manifest`. A
 * seam that gives a height below the follower's oldest is raised to it: the follower no longer answers below.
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

/** The follower's own window: from its oldest height to the latest. */
export const FOLLOWER_WINDOW: TablesWindow = ({ follower }) => follower.oldest;

/**
 * The last `length` heights published since the start, within the follower's window. For tests of the module's window
 * of manifests shorter than the follower's.
 */
export function lastHeights(length: number): TablesWindow {
  if (!Number.isSafeInteger(length) || length < 1) throw new RangeError(`a window's length is a whole number of 1 or more, got ${length}`);
  return ({ latest, first }) => Math.max(first, latest - length + 1);
}
