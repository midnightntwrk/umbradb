import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { IpirSpAddon, IpirSpTable } from "../../../../src/private-sync/ipir-sp/index.js";
import type { EngineTable, TableEngine } from "../../../../src/private-sync/tables/follow/index.js";

/**
 * Where the follower stands: the server's add-on fits its engine seam as it is, and the table layer's own index, which
 * a wallet bundles, reaches no Node built-in and neither the follower nor the add-on.
 */

const TABLES = fileURLToPath(new URL("../../../../src/private-sync/tables/", import.meta.url));
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;

/** Every file `entry` reaches by relative imports, and every other specifier those files import. */
function reached(entry: string): { files: string[]; others: string[] } {
  const files = new Set<string>();
  const others = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
      const specifier = match[1]!;
      if (specifier.startsWith(".")) visit(path.resolve(path.dirname(file), specifier.replace(/\.js$/, ".ts")));
      else others.add(specifier);
    }
  };
  visit(entry);
  return { files: [...files].map((f) => path.relative(TABLES, f)), others: [...others] };
}

/** The add-on's layer fits the follower's seam: a type check, made by the typecheck of this file. */
export const engineOf = (addon: IpirSpAddon): TableEngine => addon;
export const tableOf = (table: IpirSpTable): EngineTable => table;

describe("where the follower stands", () => {
  it("lets the add-on's layer be given as the follower's engine", () => {
    expect(typeof engineOf).toBe("function");
    expect(typeof tableOf).toBe("function");
  });

  it("keeps the table layer's index free of Node built-ins, of the follower and of the add-on", () => {
    const { files, others } = reached(path.join(TABLES, "index.ts"));
    expect(files).toContain("cells.ts");
    expect(files.filter((f) => f.startsWith("follow") || f.startsWith("..")), "files reached").toEqual([]);
    const builtins = others.filter((s) => s.startsWith("node:") || builtinModules.includes(s));
    expect(builtins).toEqual([]);
    expect(others).toEqual(["zod"]);
  });

  it("reaches the add-on from the follower only through the engine it is given", () => {
    const { files, others } = reached(path.join(TABLES, "follow", "index.ts"));
    expect(files.filter((f) => f.startsWith(".."))).toEqual([]);
    expect(others.filter((s) => s.startsWith("node:") || builtinModules.includes(s))).toEqual([]);
  });
});
