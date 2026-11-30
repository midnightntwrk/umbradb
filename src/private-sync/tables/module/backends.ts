/**
 * What a sync module logs of the IPIR+SP add-on's answer backends: the add-on's report once, at the module's start
 * (the backend picked, a backend that failed its probe), and each warning the add-on gives while it runs (a table's
 * GPU that failed, the CPU answering), each line with the module's prefix. Both sync modules log them alike. Imports
 * nothing of UmbraDB.
 */

import type { TableEngine } from "../follow/index.js";

/** What an engine reports of its answer backends, when it has the add-on's `backends()`. */
export interface BackendsReport {
  readonly log: readonly string[];
  readonly warnings: readonly string[];
}

/** The warning handler a module loads the add-on with: each warning written by `log` with the module's prefix. */
export function backendWarnings(module: string, log: (line: string) => void): (warning: string) => void {
  return (warning) => log(`${module}: ${warning}`);
}

/**
 * Logs the engine's report of its answer backends, once, if it has one. Its warnings reached the engine's warning
 * handler already, so only its other lines are logged here; a probe that fails is logged, and the first table build
 * meets it again.
 */
export async function logBackends(module: string, engine: TableEngine, log: (line: string) => void): Promise<void> {
  const backends = (engine as { backends?: () => Promise<BackendsReport> }).backends;
  if (typeof backends !== "function") return;
  try {
    const report = await backends.call(engine);
    for (const line of report.log) if (!report.warnings.includes(line)) log(`${module}: ${line}`);
  } catch (error) {
    log(`${module}: the probe of the IPIR+SP answer backends failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
