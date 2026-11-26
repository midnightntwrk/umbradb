import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { CALLS_DOCUMENTS, callsDocuments, secondCallChance, staleCallsDocuments } from "../../../scripts/private-sync/calls-documents.js";
import { seeded } from "./random.js";

const REPOSITORY = new URL("../../../", import.meta.url);

describe("the client documents of the calls, the masks and the refusals", () => {
  it("are what the generator writes from the code and the vectors (run node --import tsx scripts/private-sync/calls-documents.ts)", () => {
    const written = callsDocuments();
    expect(Object.keys(written).sort()).toEqual(Object.values(CALLS_DOCUMENTS).sort());
    for (const [path, text] of Object.entries(written)) expect(readFileSync(new URL(path, REPOSITORY), "utf8"), path).toBe(text);
    expect(staleCallsDocuments()).toEqual([]);
  });

  it("a changed number makes one differ (negative control)", () => {
    const calls = callsDocuments()[CALLS_DOCUMENTS.calls]!;
    expect(calls).toContain("| Shielded, Mainnet | `commitments` | 1 | 32 | 2,048 × 2,048 | 40,228 | 5,700 | 1,287,296 | 182,400 |");
    expect(calls.replace("1,287,296 | 182,400", "1,287,297 | 182,400")).not.toBe(calls);
    const refusals = callsDocuments()[CALLS_DOCUMENTS.refusals]!;
    expect(refusals).toContain("| 5 | 409 | `height-ahead` | `Retry-After` (2 s by default) |");
    expect(callsDocuments()[CALLS_DOCUMENTS.masks]).toContain("| Shielded, 50 million outputs | 76 (1,128,448 bytes) | 42 (623,616 bytes) |");
  });

  it("gives the chance of a second full call by counting: closed forms, and a seeded draw of the rows' tables", () => {
    // N = 1: a second call exactly when more than R = 32 rows are read.
    expect([32, 33].map((rows) => secondCallChance(rows, 1, 32))).toEqual([0, 1]);
    // One row more than R: a second call only when every row falls in one table.
    expect(secondCallChance(5, 8, 4)).toBeCloseTo(8 / 8 ** 5, 15);
    expect(secondCallChance(12, 3, 11)).toBeCloseTo(3 / 3 ** 12, 15);
    expect(secondCallChance(17, 2, 16)).toBeCloseTo(2 / 2 ** 17, 15);
    // Two more than R at N = 2: one table holds 17 or 18 of the 18 rows.
    expect(secondCallChance(18, 2, 16)).toBeCloseTo((2 * (18 + 1)) / 2 ** 18, 15);
    // Against rows placed at random (fixed seed): within a point of the counted chance.
    const random = seeded(2026_11_26);
    for (const [rows, tables, perTable] of [
      [20, 3, 11],
      [20, 8, 4],
      [24, 5, 7],
    ] as const) {
      let second = 0;
      const trials = 20_000;
      for (let t = 0; t < trials; t++) {
        const counts = new Array<number>(tables).fill(0);
        for (let r = 0; r < rows; r++) counts[random.int(0, tables - 1)]!++;
        if (counts.some((c) => c > perTable)) second++;
      }
      expect(Math.abs(second / trials - secondCallChance(rows, tables, perTable))).toBeLessThan(0.01);
    }
  });

  it("names every function it cites as the library exports it", async () => {
    const library: Record<string, unknown> = await import("../../../src/private-sync/tables/index.js");
    const cited = Object.values(callsDocuments()).flatMap((text) => [...text.matchAll(/`([a-z][A-Za-z]+)`(?: and|,|\)|;)/g)].map((m) => m[1]!));
    const functions = [...new Set(cited)].filter((name) => /^(call|plan|assemble|split|join|request|answer|mask|nullifier|changes|place|sync|query|resolve)[A-Z]/.test(name));
    expect(functions.length).toBeGreaterThanOrEqual(8);
    for (const name of functions) expect(typeof library[name], name).toBe("function");
  });
});
