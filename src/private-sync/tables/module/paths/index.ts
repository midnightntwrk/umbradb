/**
 * The builder a path submodule registers for a tree's name: the file of the full groups' roots and the table of groups
 * of 256 commitments (layout C′), over the tree's stored rows, which the submodule gives. Every tree that only grows
 * uses it as it is; the submodule keeps its rows, its hash and its name. A tree whose leaves change in place takes the
 * builder's parts (`./parts.ts`) and writes its own block step and file.
 */

export * from "./rows.js";
export * from "./parts.js";
export * from "./builder.js";
