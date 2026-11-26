import { describe, expect } from "vitest";
import { coreDustGenerations, dustGenerationsOf } from "../../src/backbone/core-dust-generations/core-dust-generations.js";
import { coreDustSpends, dustSpendsOf } from "../../src/backbone/core-dust-spends/core-dust-spends.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { tapeTest } from "../tape/real/real-tapes.js";
import { replayDust } from "./dust-events-tapes.js";

// Negative control of `./dust-events-tape-devnet.test.ts`: the same replay with modules that store wrong rows (each
// spend's fee one more; no generation update) on PGlite. The replay's comparison of the stored rows with the stored
// events' values must find both, and nothing else.
describe("negative control: Dust modules storing wrong rows on devnet-v8-v9-0-235 (UMBRADB_TAPES)", () => {
  tapeTest(
    "devnet-v8-v9-0-235",
    "a fee changed and the updates dropped: the stored rows are not the events' values, and the difference is exactly those",
    async (found) => {
      const backend = PROCESS_BACKENDS.find((b) => b.name.startsWith("PGlite")) as ProcessBackend;
      const wrong = [
        coreDustGenerations({ rowsOf: (b) => ({ firstCoins: dustGenerationsOf(b).firstCoins, updates: [] }) }),
        coreDustSpends({ rowsOf: (b) => dustSpendsOf(b).map((row) => Object.freeze({ ...row, fee: row.fee + 1n })) }),
      ];
      const replay = await replayDust(found, backend, BigInt(found.tape.to), wrong);
      expect(replay.status).toMatchObject({ reason: null });
      expect(replay.stored).not.toEqual(replay.expected);
      expect(replay.stored.firstCoins).toEqual(replay.expected.firstCoins);
      expect([replay.stored.updates.length, replay.expected.updates.length]).toEqual([0, 4]);
      expect(replay.stored.spends.map((row) => BigInt(row.fee as string) - 1n)).toEqual(replay.expected.spends.map((row) => BigInt(row.fee as string)));
      expect(replay.stored.spends.map((row) => ({ ...row, fee: null }))).toEqual(replay.expected.spends.map((row) => ({ ...row, fee: null })));
    },
    { timeoutMs: 3_600_000 },
  );
});
