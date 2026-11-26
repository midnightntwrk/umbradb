import { describe, expect } from "vitest";
import { parametersTapeTest } from "./ledger-parameters-tapes.js";

// `core-ledger-parameters` on the recorded Preprod from genesis (`./ledger-parameters-tapes.ts`): ledger v8 throughout.
// Block 0's two `param-change` events set `global_ttl` to 1,209,600 s, which the parameters hold from then on; a ledger 8
// height answers 3,600, its zswap root window.
describe("core-ledger-parameters on preprod-0-10000 (UMBRADB_TAPES)", () => {
  parametersTapeTest("preprod-0-10000", (replay, changes) => {
    expect(changes).toEqual([0n]);
    expect(replay.kept.get(0n)?.paramChanges).toHaveLength(2);
    expect(replay.history.globalTtl.entries()).toEqual([[0n, 3600n]]);
  });
});
