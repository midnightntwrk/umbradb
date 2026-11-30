import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The date map's reader (`decodeDateMap`, `dateMapDay`, `dateMapPointer` in `date-map.ts`) is copied by a Web wallet
 * with the files it imports: those files, followed to the end, import nothing of Node.js and no package, and use no
 * `Buffer`.
 */

const FILES = fileURLToPath(new URL("../../../../src/private-sync/tables/files/", import.meta.url));

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;
const BUILT_IN = new Set(builtinModules);

/**
 * What `entry` reaches: the files, their imports of packages, and their uses of Node.js (built-in imports and `Buffer`),
 * each with its file.
 */
function reach(entry: string): { files: string[]; packages: string[]; nodeUses: string[] } {
  const packages: string[] = [];
  const nodeUses: string[] = [];
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    const name = path.relative(FILES, file);
    if (/\bBuffer\b/.test(text)) nodeUses.push(`${name} uses Buffer`);
    for (const match of text.matchAll(SPECIFIER)) {
      const specifier = match[1]!;
      if (specifier.startsWith(".")) visit(path.resolve(path.dirname(file), specifier.replace(/\.js$/, ".ts")));
      else if (specifier.startsWith("node:") || BUILT_IN.has(specifier.split("/")[0]!)) nodeUses.push(`${name} imports ${specifier}`);
      else packages.push(`${name} imports ${specifier}`);
    }
  };
  visit(path.join(FILES, entry));
  return { files: [...seen].map((file) => path.relative(FILES, file)).sort(), packages, nodeUses };
}

describe("the date map's reader, for a Web wallet", () => {
  it("imports nothing of Node.js, through any file it reaches", () => {
    expect(reach("date-map.ts").nodeUses).toEqual([]);
  });

  it("is told apart from a file that does (negative control)", () => {
    expect(reach("public-file.ts").nodeUses).toEqual(expect.arrayContaining(["io.ts imports node:fs", "public-file.ts uses Buffer"]));
  });

  it("reaches checks.ts and leb128.ts of its folder and no package: the three files date-map.md has a Web wallet copy", () => {
    const { files, packages } = reach("date-map.ts");
    expect(files).toEqual(["checks.ts", "date-map.ts", "leb128.ts"]);
    expect(packages).toEqual([]);
  });
});
