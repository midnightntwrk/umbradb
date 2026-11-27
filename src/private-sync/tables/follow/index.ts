/**
 * Following the chain with the server's IPIR+SP tables: a sync module's names built at a start, changed a chain block
 * at a time, served one height at a time, rebuilt or split in the background when they fill. Server code: the table
 * layer's own index (`../index.ts`), which a wallet bundles, does not export it. It reaches the add-on only through
 * the {@link TableEngine} it is given.
 */

export * from "./errors.js";
export * from "./engine.js";
export * from "./source.js";
export * from "./plan.js";
export * from "./fill.js";
export * from "./name.js";
export * from "./follower.js";
export * from "./window.js";
