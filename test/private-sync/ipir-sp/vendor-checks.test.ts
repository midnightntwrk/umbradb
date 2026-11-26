import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The checks the workflow `ipir-sp.yml` runs around the vendored IPIR+SP crates (native/ipir-sp/vendor/ORIGIN.md):
// what `check-copy.sh` compares.

const VENDOR = fileURLToPath(new URL("../../../native/ipir-sp/vendor/", import.meta.url));

describe("check-copy.sh compares every path of the copy", () => {
  const script = readFileSync(join(VENDOR, "check-copy.sh"), "utf8");
  const code = script.split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n");

  it("skips no name: diff excludes nothing, and the listing of links and executable bits filters no file", () => {
    expect(code).toMatch(/\bdiff -r "\$fresh" "\$copy"/);
    expect(code).not.toMatch(/\bdiff\b[^\n]*\s-x\s/);
    expect(code).not.toMatch(/\bdiff\b[^\n]*--exclude/);
    expect(code).not.toMatch(/\bfind\b[^\n]*!\s*-name/);
  });
});
