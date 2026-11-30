import { describe } from "vitest";
import { evidenceTapeTest } from "./ledger-events-evidence-tapes.js";

// The stored zswap outputs' evidence on the recorded devnet (`./ledger-events-evidence-tapes.ts`): ledger v8, then v9 as
// runtime 2.1.0 built it (the `v9-rc5` package), so both a v8 and a v9 package read the transactions.
describe("zswap output evidence on devnet-v8-v9-0-235 (UMBRADB_TAPES)", () => {
  evidenceTapeTest("devnet-v8-v9-0-235", (replay) => {
    // Outputs on both sides of the v8 → v9 conversion at 103.
    const heights = replay.outputs.map((output) => output.height);
    if (!heights.some((height) => height < 103n) || !heights.some((height) => height >= 103n)) {
      throw new Error(`the devnet's outputs are not on both sides of the conversion: ${heights.join(", ")}`);
    }
  });
});
