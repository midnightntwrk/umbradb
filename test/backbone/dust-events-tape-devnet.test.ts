import { describe, expect } from "vitest";
import { dustTapeTest } from "./dust-events-tapes.js";

// The Dust modules on the recorded devnet (`./dust-events-tapes.ts`): ledger v8 to 102, then v9 as runtime 2.1.0 built
// it (the `v9-rc5` package) from the conversion at 103. Both eras hold Dust events of every kind; only the second's are
// stored.
describe("the Dust modules on devnet-v8-v9-0-235 (UMBRADB_TAPES)", () => {
  dustTapeTest("devnet-v8-v9-0-235", (replay) => {
    for (const ledger of ["v8", "v9-rc5"]) {
      for (const kind of ["dust-initial-utxo", "dust-spend-processed", "dust-generation-dtime-update"]) {
        expect(replay.events[`${ledger} ${kind}`] ?? 0, `${replay.backend} ${ledger} ${kind}`).toBeGreaterThan(0);
      }
    }
    // One row per Dust event of ledger 9, none for ledger 8's.
    expect([replay.stored.firstCoins.length, replay.stored.spends.length, replay.stored.updates.length]).toEqual([
      replay.events["v9-rc5 dust-initial-utxo"],
      replay.events["v9-rc5 dust-spend-processed"],
      replay.events["v9-rc5 dust-generation-dtime-update"],
    ]);
    expect(replay.stored.firstCoins.every((row) => BigInt(row.height as string) >= 103n)).toBe(true);
    // The helper's eras are the tape's: v8 from genesis, v9-rc5 from the conversion, the current era from there.
    expect(replay.eras.runs.map((run) => [run.ledger, run.first, run.last])).toEqual([
      ["v8", 0n, 102n],
      ["v9-rc5", 103n, 235n],
    ]);
    expect(replay.eras.eraStart).toBe(103n);
  });
});
