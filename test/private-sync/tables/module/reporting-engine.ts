import { IPIR_SP_1 } from "../../../../src/private-sync/tables/index.js";
import { StandInEngine } from "../follow/stand-in-engine.js";

/**
 * The stand-in engine with the add-on's report of its answer backends, for the sync modules' tests of what they log:
 * a probe that warns once, the backend it picked, and a table's warning while it answers.
 */

/** The warning the stand-in's probe gives. */
export const PROBE_WARNING = "the wgpu answer backend failed its probe: no GPU adapter (a test's)";

/** The report's line naming the backend picked. */
export const PICKED = "IPIR+SP answers are made by the cpu backend (setting cuda,metal,wgpu,cpu)";

/** A warning of a table while it runs (its GPU failed, the CPU answered). */
export const CALL_WARNING = "the wgpu backend failed to answer a call of 32 requests (a test's); the CPU answered it";

/**
 * The stand-in engine with the add-on's report of its answer backends: its probe gives one warning to the handler it
 * was made with and lists it among its lines, as the add-on's does.
 */
export class ReportingEngine extends StandInEngine {
  probes = 0;
  readonly #onWarning: ((warning: string) => void) | undefined;

  constructor(onWarning?: (warning: string) => void) {
    super({ profile: IPIR_SP_1 });
    this.#onWarning = onWarning;
  }

  async backends(): Promise<{ readonly log: readonly string[]; readonly warnings: readonly string[] }> {
    this.probes++;
    this.warn(PROBE_WARNING);
    return { log: [PROBE_WARNING, PICKED], warnings: [PROBE_WARNING] };
  }

  /** Gives `warning` to the handler, as a table's answer gives one. */
  warn(warning: string): void {
    this.#onWarning?.(warning);
  }
}
