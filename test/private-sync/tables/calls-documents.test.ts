import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { CALLS_DOCUMENTS, callsDocuments, staleCallsDocuments } from "../../../scripts/private-sync/calls-documents.js";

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

  it("names every function it cites as the library exports it", async () => {
    const library: Record<string, unknown> = await import("../../../src/private-sync/tables/index.js");
    const cited = Object.values(callsDocuments()).flatMap((text) => [...text.matchAll(/`([a-z][A-Za-z]+)`(?: and|,|\)|;)/g)].map((m) => m[1]!));
    const functions = [...new Set(cited)].filter((name) => /^(call|plan|assemble|split|join|request|answer|mask|nullifier|changes|place|sync|query|resolve)[A-Z]/.test(name));
    expect(functions.length).toBeGreaterThanOrEqual(8);
    for (const name of functions) expect(typeof library[name], name).toBe("function");
  });
});
