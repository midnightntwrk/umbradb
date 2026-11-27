import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { TABLE_LAYOUT_DOCUMENT, tableLayoutDocument } from "../../../scripts/private-sync/table-layout-document.js";
import { IPIR_SP_1, NAMED_TABLES } from "../../../src/private-sync/tables/index.js";

const REPOSITORY = new URL("../../../", import.meta.url);

describe("the table layout's client document", () => {
  it("is what the generator writes from the code and the vectors (run node --import tsx scripts/private-sync/table-layout-document.ts)", () => {
    const committed = readFileSync(new URL(TABLE_LAYOUT_DOCUMENT, REPOSITORY), "utf8");
    expect(committed).toBe(tableLayoutDocument());
  });

  it("says which records leave bytes of their last cell unused, and that those bytes are zero", () => {
    const written = tableLayoutDocument();
    const odd = NAMED_TABLES.filter((t) => t.recordBytes % IPIR_SP_1.cellBytes !== 0).map((t) => t.name);
    expect(odd).toEqual(["nullifiers"]);
    expect(written).toContain("the last cell's bytes past\n  the record are zero, and a reader drops them: of the tables below, `nullifiers` (33 bytes in 17 cells).");
    expect(written).toContain("Its 17 cells hold 34 bytes: the last, byte 33, is zero");
  });

  it("a changed number makes it differ (negative control)", () => {
    const written = tableLayoutDocument();
    expect(written).toContain("row 731, slot 29");
    expect(written.replace("row 731, slot 29", "row 732, slot 29")).not.toBe(written);
  });
});
