import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { TABLE_LAYOUT_DOCUMENT, tableLayoutDocument } from "../../../scripts/private-sync/table-layout-document.js";

const REPOSITORY = new URL("../../../", import.meta.url);

describe("the table layout's client document", () => {
  it("is what the generator writes from the code and the vectors (run node --import tsx scripts/private-sync/table-layout-document.ts)", () => {
    const committed = readFileSync(new URL(TABLE_LAYOUT_DOCUMENT, REPOSITORY), "utf8");
    expect(committed).toBe(tableLayoutDocument());
  });

  it("a changed number makes it differ (negative control)", () => {
    const written = tableLayoutDocument();
    expect(written).toContain("row 731, slot 29");
    expect(written.replace("row 731, slot 29", "row 732, slot 29")).not.toBe(written);
  });
});
