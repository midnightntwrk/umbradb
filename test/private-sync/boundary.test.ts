import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The private sync libraries under `src/private-sync/` stand apart from UmbraDB: a file there may import Node's
 * built-ins, packages, and other files under `src/private-sync/`, never another part of `src/` nor the package itself.
 * Every library folder is read, so a library added later is checked without changing this test.
 */

const REPOSITORY = fileURLToPath(new URL("../..", import.meta.url));
const SOURCE = path.join(REPOSITORY, "src");
const LIBRARIES = path.join(SOURCE, "private-sync");

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(directory)) {
    const full = path.join(directory, name);
    if (statSync(full).isDirectory()) found.push(...sourceFiles(full));
    else if (/\.(?:[cm]?ts|[cm]?js)$/.test(name)) found.push(full);
  }
  return found;
}

export function boundaryProblems(file: string, text: string): string[] {
  const problems: string[] = [];
  for (const match of text.matchAll(SPECIFIER)) {
    const specifier = match[1]!;
    if (specifier === "umbradb" || specifier.startsWith("umbradb/")) {
      problems.push(`${path.relative(REPOSITORY, file)} imports ${specifier}`);
      continue;
    }
    if (!specifier.startsWith(".")) continue;
    const target = path.resolve(path.dirname(file), specifier);
    const inside = target === LIBRARIES || target.startsWith(LIBRARIES + path.sep);
    if (!inside) problems.push(`${path.relative(REPOSITORY, file)} imports ${specifier}`);
  }
  return problems;
}

describe("the private sync libraries import nothing from the rest of UmbraDB", () => {
  it("every file under src/private-sync/ imports only built-ins, packages and src/private-sync/", () => {
    const files = sourceFiles(LIBRARIES);
    expect(files.length).toBeGreaterThan(0);
    const problems = files.flatMap((file) => boundaryProblems(file, readFileSync(file, "utf8")));
    expect(problems).toEqual([]);
  });

  it("refuses an import of another part of src/ (negative control)", () => {
    const file = path.join(LIBRARIES, "tables", "example.ts");
    expect(boundaryProblems(file, 'import { x } from "../../runner/module-api.js";')).toEqual([
      "src/private-sync/tables/example.ts imports ../../runner/module-api.js",
    ]);
    expect(boundaryProblems(file, 'export * from "../../index.js";')).toHaveLength(1);
    expect(boundaryProblems(file, 'const m = await import("umbradb");')).toHaveLength(1);
  });

  it("allows built-ins, packages and another library under src/private-sync/", () => {
    const file = path.join(LIBRARIES, "tables", "example.ts");
    const text = [
      'import { createHash } from "node:crypto";',
      'import { z } from "zod";',
      'import { setup } from "../ipir-sp/index.js";',
      'import type { Shape } from "./shape.js";',
    ].join("\n");
    expect(boundaryProblems(file, text)).toEqual([]);
  });
});
