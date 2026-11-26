import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { MANIFEST_DOCUMENT, manifestDocument } from "../../../scripts/private-sync/manifest-document.js";

const REPOSITORY = new URL("../../../", import.meta.url);

describe("the manifest's client document", () => {
  it("is what the generator writes from the code and the vectors (run node --import tsx scripts/private-sync/manifest-document.ts)", () => {
    const committed = readFileSync(new URL(MANIFEST_DOCUMENT, REPOSITORY), "utf8");
    expect(committed).toBe(manifestDocument());
  });

  it("a changed number makes it differ (negative control)", () => {
    const written = manifestDocument();
    const changed = written.replace("row 731 of 2,048", "row 732 of 2,048");
    expect(changed).not.toBe(written);
    expect(written).toContain("row 731 of 2,048");
  });

  it("names every rule's function as the library exports it", async () => {
    const library: Record<string, unknown> = await import("../../../src/private-sync/tables/index.js");
    const doc = manifestDocument();
    const rules = doc.slice(doc.indexOf("## Deriving the rest"), doc.indexOf("## Worked examples"));
    const rows = rules.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| What"));
    const named = rows.flatMap((row) => [...row.split(" | ")[2]!.matchAll(/`([a-zA-Z]+)/g)].map((m) => m[1]!));
    expect(named.length).toBeGreaterThan(15);
    for (const name of named) expect(typeof library[name], name).toBe("function");
  });
});
