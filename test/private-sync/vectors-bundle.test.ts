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
 * differ); every folder names the files that read it, each of which reads it, and every file of the list is read in
 * the code of one of them (comments aside), or through a vector or a pattern listed here; every writer is one of the
 * four kinds and names what writes it; and the npm package ships neither the vectors nor the documents.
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

/** A source with its comments blanked (`//` to the end of a line, `/* … *\/`), its line count kept; strings kept. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/**
 * Whether the code of `sources` (readers' texts) reads a file named `name`: a line that names it outside comments, not
 * an expectation that a text names it (`toContain`), and not only a constant that nothing else uses.
 */
function readsFile(sources: readonly string[], name: string): boolean {
  const all = sources.map(code).join("\n");
  return all.split("\n").some((line) => {
    if (!line.includes(name) || line.includes("toContain(")) return false;
    const declared = /\b(?:const|let|static)\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=/.exec(line)?.[1];
    return declared === undefined || (all.match(new RegExp(`\\b${declared}\\b`, "g")) ?? []).length > 1;
  });
}

/**
 * The files no reader names in its code, each with what names it: a vector of the folder that a reader reads, whose
 * names the reads take, or a reader that builds the name from a part.
 */
const READ_THROUGH: readonly { readonly folder: string; readonly files: RegExp; readonly through: string; readonly named: (file: string) => string }[] = [
  { folder: "ipir-sp", files: /\.bin$/, through: `${VECTORS}/ipir-sp/table.json`, named: (f) => f },
  { folder: "ipir-sp-client", files: /\.bin$/, through: `${VECTORS}/ipir-sp-client/round-trips.json`, named: (f) => f },
  { folder: "merkle-path", files: /^(full|open)-group\.json$/, through: "test/private-sync/merkle/vectors.test.ts", named: (f) => f.replace(/\.json$/, "") },
];

/**
 * The files of a set that no reader reads, though listed: neither named in a reader's code nor reached through
 * `READ_THROUGH`, nor the set's own writer script or a recorded set's query (`.sql`). `text` gives a file's text.
 */
function unread(set: (typeof VECTOR_SETS)[number], files: readonly string[], text: (file: string) => string = read): string[] {
  const sources = set.readers.map(text);
  return files.filter((f) => {
    const name = f.split("/").pop()!;
    if (readsFile(sources, name)) return false;
    if (set.writers.some((w) => w.kind === "script" && w.by.includes(`${VECTORS}/${set.folder}/${f}`))) return false;
    if (f.endsWith(".sql") && set.writers.some((w) => w.kind === "recorded")) return false;
    const via = READ_THROUGH.find((r) => r.folder === set.folder && r.files.test(f));
    if (via === undefined) return true;
    const through = via.through.endsWith(".json") ? text(via.through) : code(text(via.through));
    const throughRead = set.readers.includes(via.through) || readsFile(sources, via.through.split("/").pop()!);
    return !(throughRead && through.includes(`"${via.named(f)}"`));
  });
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
    // Every file of the list is read, file by file.
    expect(unread(set, list.folders.find((f) => f.folder === set.folder)!.files.map((f) => f.path))).toEqual([]);
  });

  describe("negative controls", () => {
    it("a folder whose readers do not read it fails", () => {
      expect(names("test/private-sync/binary-routes.test.ts", "date-map")).toBe(false);
      expect(names("test/private-sync/binary-routes.test.ts", "binary-routes")).toBe(true);
    });

    const spends = VECTOR_SETS.find((s) => s.folder === "dust-spends")!;
    const files = list.folders.find((f) => f.folder === "dust-spends")!.files.map((f) => f.path);
    const reader = "test/features/mod-dust-spends/vectors.test.ts";
    /** The set's files unread when `reader`'s text is `edit` of it. */
    const unreadWith = (edit: (source: string) => string): string[] => unread(spends, files, (f) => (f === reader ? edit(read(f)) : read(f)));

    it("a vector its reader no longer reads is found, though its constant, a comment and a document check still name it", () => {
      expect(unreadWith((s) => s)).toEqual([]);
      const entry = /\n\s*\["walk\.json", WALK_VECTOR, [^\n]*\],/;
      expect(read(reader)).toMatch(entry);
      expect(unreadWith((s) => s.replace(entry, ""))).toEqual(["walk.json"]);
    });

    it("a vector named only in a comment is found", () => {
      const only = (s: string): string => `// ${s.split("\n").join("\n// ")}\nconst x = "walk.json";\n`;
      expect(unreadWith(only)).toContain("walk.json");
      expect(readsFile(["/* walk.json */ const a = 1;"], "walk.json")).toBe(false);
      expect(readsFile(['const a = read("walk.json");', "use(a);"], "walk.json")).toBe(true);
    });

    it("a file added to the list that no reader reads is found", () => {
      expect(unread(spends, [...files, "extra.json"])).toEqual(["extra.json"]);
    });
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
        // The query or the source is beside the files: a query file, or a JSON file that names its source (in words,
        // or as the fields of where it was read) or says what it holds.
        const files = list.folders.find((f) => f.folder === set.folder)!.files.map((f) => f.path);
        const named = (source: unknown): boolean =>
          typeof source === "string" || (typeof source === "object" && source !== null && Object.keys(source).length > 0);
        const beside = files.some((f) => f.endsWith(".sql")) ||
          files.filter((f) => f.endsWith(".json")).some((f) => {
            const json = JSON.parse(read(`${VECTORS}/${set.folder}/${f}`)) as Record<string, unknown>;
            return named(json.source) || typeof json.description === "string";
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
