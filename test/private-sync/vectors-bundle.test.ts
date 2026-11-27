import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import {
  BUNDLE_LIST,
  BUNDLE_PAGE,
  bundleFolders,
  bundleIsCurrent,
  bundleJson,
  bundlePage,
  ITEMS,
  VECTOR_SETS,
  VECTORS,
} from "../../scripts/private-sync/vectors-bundle.js";

/**
 * The vectors bundle (`test/private-sync/vectors/`, its list `bundle.json` and its page `README.md`, written by
 * `scripts/private-sync/vectors-bundle.ts`): every item of the specification's list of vectors has a folder that holds
 * files, but the one item still pending; the list and the page are what the script writes from the folders, so every
 * file is listed with its length and SHA-256 (one byte changed, or a file added, in a copy of the folder makes them
 * differ); every folder names the files that read it, each of which reads it; every writer is one of the four kinds
 * and names what writes it; and the npm package ships neither the vectors nor the documents.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string): string => readFileSync(path.join(ROOT, file), "utf8");

/** The specification's list of vectors, in its words. */
const SPECIFICATION_ITEMS = [
  "Manifests with their derived values (the worked examples, the 50-million splits among them)",
  "A date map and the pointers it gives",
  "Spend-file chunks and their entries",
  "A change-log range",
  "Scan inputs and the entries that match",
  "A Dust chain's walk",
  "A group with its roots and the path it gives",
  "IPIR+SP answers for a known table and the rows they decode to",
  "A known Preprod wallet and its coins",
];

/** The items still pending: a known Preprod wallet, until one is chosen and funded. */
const PENDING = [9];

const list = JSON.parse(read(BUNDLE_LIST)) as {
  items: { item: number; words: string; folders?: string[]; pending?: string }[];
  folders: { folder: string; items: number[]; files: { path: string; bytes: number; sha256: string }[] }[];
};

describe("every vector of the specification's list is present", () => {
  it("the list's nine items are the specification's, in its words", () => {
    expect(ITEMS.map((i) => i.words)).toEqual(SPECIFICATION_ITEMS);
    expect(list.items.map((i) => i.words)).toEqual(SPECIFICATION_ITEMS);
  });

  it("each item has a folder that exists and holds files, but the pending ones", () => {
    expect(list.items.filter((i) => i.pending !== undefined).map((i) => i.item)).toEqual(PENDING);
    for (const item of list.items.filter((i) => i.pending === undefined)) {
      expect(item.folders?.length ?? 0, `item ${item.item}`).toBeGreaterThan(0);
      for (const folder of item.folders!) {
        const set = list.folders.find((f) => f.folder === folder);
        expect(set?.files.length ?? 0, `item ${item.item}: ${folder}`).toBeGreaterThan(0);
        expect(set!.items).toContain(item.item);
      }
    }
  });
});

describe("the list is the folder", () => {
  it("bundle.json and README.md are what the script writes", () => {
    expect(read(BUNDLE_LIST)).toBe(bundleJson());
    expect(read(BUNDLE_PAGE)).toBe(bundlePage());
    expect(bundleIsCurrent()).toBe(true);
  });

  it("every folder has its set, and every set its folder", () => {
    expect(VECTOR_SETS.map((s) => s.folder)).toEqual(bundleFolders());
    expect(list.folders.map((f) => f.folder)).toEqual(bundleFolders());
  });

  describe("negative controls, on a copy of the folder", () => {
    const copies: string[] = [];
    afterAll(() => {
      for (const dir of copies.splice(0)) rmSync(dir, { recursive: true, force: true });
    });
    /** A copy of the vectors folder at the same path under a new root. */
    const copy = (): string => {
      const root = `${mkdtempSync(path.join(tmpdir(), "vectors-bundle-"))}/`;
      copies.push(root);
      mkdirSync(path.join(root, VECTORS), { recursive: true });
      cpSync(path.join(ROOT, VECTORS), path.join(root, VECTORS), { recursive: true });
      return root;
    };

    it("an unchanged copy gives the committed list", () => {
      expect(bundleJson(copy())).toBe(read(BUNDLE_LIST));
    });

    it("one byte changed in a vector changes the list", () => {
      const root = copy();
      const file = path.join(root, VECTORS, "date-map/small.json");
      const bytes = readFileSync(file);
      bytes[10] = bytes[10]! ^ 1;
      writeFileSync(file, bytes);
      expect(bundleJson(root)).not.toBe(read(BUNDLE_LIST));
    });

    it("a file added to a folder changes the list", () => {
      const root = copy();
      writeFileSync(path.join(root, VECTORS, "calls/extra.json"), "{}\n");
      expect(bundleJson(root)).not.toBe(read(BUNDLE_LIST));
      expect(bundlePage(root)).not.toBe(read(BUNDLE_PAGE));
    });

    it("a folder no set describes is refused", () => {
      const root = copy();
      mkdirSync(path.join(root, VECTORS, "new-set"));
      writeFileSync(path.join(root, VECTORS, "new-set/a.json"), "{}\n");
      expect(() => bundleJson(root)).toThrow(/no set describes the vectors folder\(s\) new-set/);
    });
  });
});

/** Whether `file`'s source names the vectors folder `folder`. */
function names(file: string, folder: string): boolean {
  const source = read(file);
  return source.includes(`vectors/${folder}/`) || source.includes(`vectors/${folder}"`) || source.includes(`vectors/${folder}\``);
}

/** Whether `file` imports `other` (by its path without extension, relative to `file`). */
function imports(file: string, other: string): boolean {
  const relative = path.relative(path.dirname(file), other).replace(/\.ts$/, "");
  const specifier = relative.startsWith(".") ? relative : `./${relative}`;
  return read(file).includes(`"${specifier}.js"`);
}

describe("every vector is checked by a test", () => {
  it.each(VECTOR_SETS.map((s) => [s.folder, s] as const))("%s: its readers exist, and each reads it", (_folder, set) => {
    expect(set.readers.length).toBeGreaterThan(0);
    for (const reader of set.readers) {
      expect(existsSync(path.join(ROOT, reader)), reader).toBe(true);
      const direct = names(reader, set.folder);
      const through = set.readers.some((other) => other !== reader && names(other, set.folder) && imports(reader, other));
      expect(direct || through, `${reader} reads ${set.folder}`).toBe(true);
    }
    // At least one reader is a test run by vitest or by cargo.
    expect(set.readers.some((r) => r.endsWith(".test.ts") || /\/tests\/[^/]+\.rs$/.test(r))).toBe(true);
  });

  it("a folder whose readers do not read it fails (negative control)", () => {
    expect(names("test/private-sync/binary-routes.test.ts", "date-map")).toBe(false);
    expect(names("test/private-sync/binary-routes.test.ts", "binary-routes")).toBe(true);
  });
});

describe("every vector names what writes it", () => {
  it.each(VECTOR_SETS.map((s) => [s.folder, s] as const))("%s", (_folder, set) => {
    expect(set.writers.length).toBeGreaterThan(0);
    for (const writer of set.writers) {
      if (writer.kind === "write-mode") {
        const test = /npx vitest run (\S+)/.exec(writer.by)?.[1];
        expect(test, writer.by).toBeDefined();
        expect(set.readers).toContain(test);
        // The test writes the set with the variable set, and compares it without.
        expect(read(test!)).toContain("UMBRADB_WRITE_VECTORS");
      } else if (writer.kind === "rust-example") {
        const [, crate, example] = /-p (\S+) --example (\S+)/.exec(writer.by) ?? [];
        const folder = { "ipir-sp-core": "core", "ipir-sp-client": "client", "ipir-sp-checks": "checks" }[crate!];
        expect(folder, writer.by).toBeDefined();
        expect(existsSync(path.join(ROOT, "native/ipir-sp", folder!, "examples", `${example}.rs`)), writer.by).toBe(true);
        expect(set.readers.some((r) => r.endsWith(".rs"))).toBe(true);
      } else if (writer.kind === "script") {
        const script = /npx tsx (\S+)/.exec(writer.by)?.[1];
        expect(script, writer.by).toBeDefined();
        expect(script!.startsWith(`${VECTORS}/${set.folder}/`)).toBe(true);
        expect(existsSync(path.join(ROOT, script!))).toBe(true);
      } else {
        expect(writer.kind).toBe("recorded");
        // The query or the source is beside the files: a query file, or a JSON file that names its source or says
        // what it holds.
        const files = list.folders.find((f) => f.folder === set.folder)!.files.map((f) => f.path);
        const beside = files.some((f) => f.endsWith(".sql")) ||
          files.filter((f) => f.endsWith(".json")).some((f) => {
            const json = JSON.parse(read(`${VECTORS}/${set.folder}/${f}`)) as Record<string, unknown>;
            return typeof json.source === "string" || typeof json.description === "string";
          });
        expect(beside, set.folder).toBe(true);
      }
    }
  });
});

describe("the npm package", () => {
  it("ships neither the vectors nor the documents", () => {
    const files = (JSON.parse(read("package.json")) as { files: string[] }).files;
    expect(files.length).toBeGreaterThan(0);
    for (const entry of files) {
      const pattern = entry.replace(/^!/, "");
      expect(pattern.startsWith("test") || pattern.startsWith("docs"), entry).toBe(false);
    }
  });
});
