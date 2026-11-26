import { describe, expect, expectTypeOf, it } from "vitest";

import {
  assembleCall,
  callLayout,
  cryptoRandom,
  joinAnswers,
  type Manifest,
  type PlannedCall,
  planCalls,
  queryNames,
  type RowRead,
  splitAnswers,
  splitCall,
} from "../../../src/private-sync/tables/index.js";
import { dustMainnet, patched, shielded50Million, shieldedMainnet } from "./manifests.js";
import { seeded } from "./random.js";
import { answers, requestRow, standInAnswers, standInScheme } from "./stand-in.js";
import { tinyShielded } from "./tiny.js";

const VECTOR_MANIFESTS: readonly (readonly [string, () => Manifest])[] = [
  ["shielded Mainnet", shieldedMainnet],
  ["Dust Mainnet", dustMainnet],
  ["shielded 50 million", shielded50Million],
];

/** A seeded random source in the planner's form. */
const seededSource = (seed: number) => {
  const random = seeded(seed);
  return (bound: number) => random.int(0, bound - 1);
};

/** `count` distinct rows of table `table`, and `count` spread over the tables (row i of table i mod N). */
const inOne = (count: number, table = 0): RowRead[] => Array.from({ length: count }, (_, i) => ({ table, row: i }));
const spread = (count: number, tables: number): RowRead[] => Array.from({ length: count }, (_, i) => ({ table: i % tables, row: Math.floor(i / tables) }));

/** The stand-in server's answer to `body`: split, answered per table, joined. */
function serve(manifest: Manifest, name: string, body: Uint8Array): Uint8Array {
  const { layout, tables } = splitCall(manifest, name, body);
  return joinAnswers(
    layout,
    tables.map((share, k) => standInAnswers(manifest.profile, layout.rows, layout.cols, { name, table: k, height: manifest.height }, share)),
  );
}

describe("the wallet's half: planning, assembling and splitting calls", () => {
  it.each(VECTOR_MANIFESTS)("%s: every call has the layout's length and every answer the layout's answer length", async (_, manifest) => {
    const m = manifest();
    for (const name of queryNames(m)) {
      const layout = callLayout(m, name);
      const r = layout.requestsPerTable;
      const readSets = [0, 1, r, r + 1, 2 * r + 1].flatMap((count) => [inOne(count), spread(count, layout.tables)]);
      for (const reads of readSets) {
        const plans = planCalls(m, name, reads, seededSource(reads.length));
        for (const plan of plans) {
          const { body, requests } = await assembleCall(plan, standInScheme);
          expect(body.byteLength).toBe(layout.bodyBytes);
          const answer = serve(m, name, body);
          expect(answer.byteLength).toBe(layout.answerBodyBytes);
          const split = splitAnswers(plan, answer);
          split.forEach((got, i) => {
            expect([got.table, got.row]).toEqual([plan.requests[i]!.table, plan.requests[i]!.row]);
            expect(requests[i]!.row).toBe(got.row);
            expect(answers(m.profile, layout.rows, layout.cols, { name, table: got.table, height: m.height }, requests[i]!.bytes, got.answer)).toBe(true);
          });
        }
        // Every row read is in exactly one call, as a real request of its table.
        const real = plans.flatMap((plan) => plan.requests.filter((q) => q.real).map((q) => `${q.table}/${q.row}`));
        expect(real.sort()).toEqual(reads.map((q) => `${q.table}/${q.row}`).sort());
      }
    }
  });

  it("sends one call for no read, one for R rows of a table, then one more for each further R rows of the fullest table", () => {
    const m = shieldedMainnet();
    const calls = (reads: RowRead[]) => planCalls(m, "commitments", reads, seededSource(1)).length;
    expect([0, 1, 32, 33, 64, 65].map((count) => calls(inOne(count)))).toEqual([1, 1, 1, 2, 2, 3]);
    const fifty = shielded50Million();
    const calls3 = (reads: RowRead[]) => planCalls(fifty, "commitments", reads, seededSource(1)).length;
    // 11 requests to each of 3 tables: 33 rows spread evenly fit one call, 12 in one table do not.
    expect([calls3(spread(33, 3)), calls3(inOne(11, 2)), calls3(inOne(12, 2)), calls3(spread(34, 3))]).toEqual([1, 1, 2, 2]);
  });

  it("puts the wallet's rows first in each table's share, each table and row once, then dummies", () => {
    const m = shielded50Million();
    const reads: RowRead[] = [
      { table: 2, row: 7 },
      { table: 0, row: 5 },
      { table: 2, row: 7 },
      { table: 2, row: 1 },
    ];
    const [plan, ...more] = planCalls(m, "commitments", reads, seededSource(9));
    expect(more).toEqual([]);
    const share = (k: number) => plan!.requests.slice(11 * k, 11 * (k + 1));
    expect(share(0).map((q) => q.real)).toEqual([true, ...Array(10).fill(false)]);
    expect(share(0)[0]).toEqual({ table: 0, row: 5, real: true });
    expect(share(1).every((q) => !q.real && q.table === 1)).toBe(true);
    expect(share(2).slice(0, 2)).toEqual([
      { table: 2, row: 7, real: true },
      { table: 2, row: 1, real: true },
    ]);
    expect(plan!.requests).toHaveLength(33);
  });

  it("draws each dummy from the random source given, in [0, rows); over many seeded plans every row of a small table is drawn", () => {
    const m = tinyShielded();
    const drawn = new Set<number>();
    for (let seed = 0; seed < 40; seed++) {
      for (const q of planCalls(m, "commitments", [], seededSource(seed))[0]!.requests) {
        expect(q.real).toBe(false);
        expect(q.row).toBeGreaterThanOrEqual(0);
        expect(q.row).toBeLessThan(16);
        drawn.add(q.row);
      }
    }
    expect([...drawn].sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, i) => i));
    const bounds: number[] = [];
    planCalls(shielded50Million(), "paths", [], (bound) => {
      bounds.push(bound);
      return bound - 1;
    });
    expect(bounds).toEqual(Array(32).fill(24_576));
  });

  it("by default draws from the platform's cryptographic source: uniform integers below the bound", () => {
    const plans = planCalls(shieldedMainnet(), "commitments", []);
    expect(plans[0]!.requests.every((q) => Number.isSafeInteger(q.row) && q.row >= 0 && q.row < 2048)).toBe(true);
    expect(cryptoRandom(1)).toBe(0);
    const seen = new Set(Array.from({ length: 400 }, () => cryptoRandom(4)));
    expect([...seen].sort()).toEqual([0, 1, 2, 3]);
    expect(cryptoRandom(2 ** 32)).toBeLessThan(2 ** 32);
    // A bound just over 2^31 rejects about half of the draws, which are drawn again: every value stays below it.
    const draws = Array.from({ length: 64 }, () => cryptoRandom(2 ** 31 + 1));
    expect(draws.every((x) => Number.isInteger(x) && x >= 0 && x <= 2 ** 31)).toBe(true);
    for (const bound of [0, -1, 1.5, 2 ** 32 + 1, Number.NaN]) expect(() => cryptoRandom(bound)).toThrow(RangeError);
  });

  it("refuses a read of a table or row the layout does not have, and a random source that leaves [0, rows)", () => {
    const m = shieldedMainnet();
    expect(() => planCalls(m, "commitments", [{ table: 1, row: 0 }])).toThrow(/commitments has 1 tables at height 3605000, no table 1/);
    expect(() => planCalls(m, "commitments", [{ table: 0, row: 2048 }])).toThrow(/2048 rows at height 3605000, no row 2048/);
    expect(() => planCalls(m, "commitments", [{ table: 0, row: -1 }])).toThrow(RangeError);
    expect(() => planCalls(m, "commitments", [], () => 2048)).toThrow(/the random source gave 2048, not an integer in \[0, 2048\)/);
    expect(() => planCalls(m, "commitments", [], () => 0.5)).toThrow(RangeError);
    expect(() => planCalls(m, "date-map", [])).toThrow(/date-map has no table/);
  });

  it("gives the scheme each table's setup inputs and the row, the same call for a wallet's row and a dummy", async () => {
    const m = shielded50Million();
    const [plan] = planCalls(m, "paths", [{ table: 1, row: 3 }], seededSource(4));
    const seen: { rows: number; seed: number; row: number }[] = [];
    await assembleCall(plan!, {
      request: (setup, row) => {
        seen.push({ rows: setup.rows, seed: setup.seed.length, row });
        return standInScheme.request(setup, row);
      },
    });
    expect(seen).toHaveLength(32);
    expect(seen.every((s) => s.rows === 24_576 && s.seed === 32)).toBe(true);
    expect(seen[16]!.row).toBe(3);
    expect(plan!.setups.map((s) => s.rows)).toEqual([24_576, 24_576]);
  });

  it("refuses a request of another length from the scheme, and an answer of another length from the server", async () => {
    const m = shieldedMainnet();
    const [plan] = planCalls(m, "commitments", [], seededSource(2));
    await expect(assembleCall(plan!, { request: () => ({ bytes: new Uint8Array(40_227) }) })).rejects.toThrow(
      "the scheme built a request of 40227 bytes for commitments, not 40228",
    );
    await expect(assembleCall(plan!, { request: () => ({ bytes: "x" }) as never })).rejects.toThrow("the scheme built a request of no bytes");
    await expect(assembleCall(plan!, { request: async (setup, row) => standInScheme.request(setup, row) })).resolves.toMatchObject({ plan });
    expect(() => splitAnswers(plan!, new Uint8Array(182_399))).toThrow(/is 182400 bytes, got 182399/);
  });

  it("is the same size for every read set: over generated manifests and reads, a function of the manifest and the name (fixed seed)", async () => {
    const random = seeded(20_261_126);
    const base = shieldedMainnet();
    for (let run = 0; run < 25; run++) {
      const tables = random.int(1, 5);
      const rows = 2048 * random.int(1, 3);
      const cols = 2048 * random.int(1, 3);
      const m = patched(base, { names: { commitments: { tables, rows, cols } } });
      const layout = callLayout(m, "commitments");
      const reads = Array.from({ length: random.int(0, 3 * layout.requestsPerTable) }, () => ({ table: random.int(0, tables - 1), row: random.int(0, rows - 1) }));
      for (const plan of planCalls(m, "commitments", reads, seededSource(run))) {
        const perTable = Array.from({ length: tables }, (_, k) => plan.requests.filter((q) => q.table === k).length);
        expect(perTable).toEqual(Array(tables).fill(Math.ceil(32 / tables)));
        const { body } = await assembleCall(plan, standInScheme);
        expect(body.byteLength).toBe(layout.bodyBytes);
        const answer = serve(m, "commitments", body);
        expect(answer.byteLength).toBe(layout.answerBodyBytes);
        // What the server receives tells it nothing of which requests are real: the rows of its stand-in are all in range.
        const { tables: shares } = splitCall(m, "commitments", body);
        for (const share of shares) {
          for (let i = 0; i < share.byteLength / layout.requestBytes; i++) {
            expect(requestRow(m.profile, share.subarray(i * layout.requestBytes))).toBeLessThan(rows);
          }
        }
      }
    }
  });

  it("keeps the server's half free of keys, positions and rows: it takes the manifest, the name and the body's bytes", () => {
    expectTypeOf(splitCall).parameters.toEqualTypeOf<[Manifest, string, Uint8Array]>();
    expectTypeOf(joinAnswers).parameters.toEqualTypeOf<[ReturnType<typeof callLayout>, readonly Uint8Array[]]>();
    expectTypeOf(planCalls).parameter(2).toEqualTypeOf<readonly RowRead[]>();
    expectTypeOf<PlannedCall["requests"][number]>().toHaveProperty("real");
    expect(splitCall.length).toBe(3);
  });
});
