import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The date map's reader (`decodeDateMap`, `dateMapDay`, `dateMapPointer` in `date-map.ts`) is imported by a Web wallet
 * as it is: the files it imports, followed to the end, import nothing of Node.js and use no `Buffer`.
 */

const FILES = fileURLToPath(new URL("../../../../src/private-sync/tables/files/", import.meta.url));

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;
const BUILT_IN = new Set(builtinModules);

/** What the files reached from `entry` use of Node.js: built-in imports and `Buffer`, each with its file. */
function nodeUses(entry: string): string[] {
  const uses: string[] = [];
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    const name = path.relative(FILES, file);
    if (/\bBuffer\b/.test(text)) uses.push(`${name} uses Buffer`);
    for (const match of text.matchAll(SPECIFIER)) {
      const specifier = match[1]!;
      if (specifier.startsWith(".")) visit(path.resolve(path.dirname(file), specifier.replace(/\.js$/, ".ts")));
      else if (specifier.startsWith("node:") || BUILT_IN.has(specifier.split("/")[0]!)) uses.push(`${name} imports ${specifier}`);
    }
  };
  visit(path.join(FILES, entry));
  return uses;
}

describe("the date map's reader, for a Web wallet", () => {
  it("imports nothing of Node.js, through any file it reaches", () => {
    expect(nodeUses("date-map.ts")).toEqual([]);
  });

  it("is told apart from a file that does (negative control)", () => {
    expect(nodeUses("public-file.ts")).toEqual(expect.arrayContaining(["io.ts imports node:fs", "public-file.ts uses Buffer"]));
  });
});
