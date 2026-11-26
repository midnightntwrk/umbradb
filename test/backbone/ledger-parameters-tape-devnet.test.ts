import { describe, expect } from "vitest";
import { parametersTapeTest } from "./ledger-parameters-tapes.js";

// `core-ledger-parameters` on the recorded devnet (`./ledger-parameters-tapes.ts`): ledger v8 to 102, then v9 as runtime
// 2.1.0 built it (the `v9-rc5` package) from the conversion at 103, where the parameters' layout changes and the
// parameters hold `global_ttl` 1,209,600 s, which is the shielded root window from there on (3,600 under ledger 8). Its `param-change` events at 193 and 230 change the parameters, each adding
// an entry; those at 0, 61 and 166 set what was in force already, and add none but the first.
describe("core-ledger-parameters on devnet-v8-v9-0-235 (UMBRADB_TAPES)", () => {
  parametersTapeTest("devnet-v8-v9-0-235", (replay, changes) => {
    expect(changes).toEqual([0n, 103n, 193n, 230n]);
    expect([...replay.kept].filter(([, block]) => block.paramChanges.length > 0).map(([height]) => height)).toEqual([0n, 61n, 166n, 193n, 230n]);
    expect(replay.history.shieldedRootTtl.entries()).toEqual([
      [0n, 3600n],
      [103n, 1_209_600n],
    ]);
    // global_ttl as the parameters hold it: 1,209,600 from the conversion on, whatever ledger 8's held.
    expect(replay.history.globalTtl.entries().at(-1)?.[1]).toBe(1_209_600n);
    expect(replay.history.dust.entries()).toEqual([[0n, { nightDustRatio: 5_000_000_000n, generationDecayRate: 8267n, dustGracePeriodSeconds: 10_800n }]]);
    expect([replay.kept.get(102n)?.ledger, replay.kept.get(103n)?.ledger]).toEqual(["v8", "v9-rc5"]);
  });
});
