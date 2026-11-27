/**
 * The builder a path submodule registers for a tree's name: the file of the full groups' roots and the table of groups
 * of 256 commitments (layout C′), over the tree's stored rows, which the submodule gives. Every tree that only grows
 * uses it as it is; the submodule keeps its rows, its hash and its name. A tree whose leaves change in place (the Dust
 * generation tree) uses `InPlacePathsBuilder` (`./in-place.ts`), made of the same parts (`./parts.ts`) with its own
 * file, start and block step.
 */

export * from "./rows.js";
export * from "./parts.js";
export * from "./builder.js";
export * from "./in-place.js";
