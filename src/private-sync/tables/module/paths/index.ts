/**
 * The builder a path submodule registers for a tree's name: the file of the full groups' roots and the table of groups
 * of 256 commitments (layout C′), over the tree's stored rows, which the submodule gives. Every tree that only grows
 * uses it as it is; the submodule keeps its rows, its hash and its name.
 */

export * from "./rows.js";
export * from "./builder.js";
