import { describe, expect, it } from "vitest";

import {
  changesSince,
  type Manifest,
  ManifestError,
  masksToDownload,
  type NameEntry,
  parseManifest,
  queryNames,
  servesTable,
  TABLE_FIELDS,
  tablesOf,
  writeManifest,
} from "../../../src/private-sync/tables/index.js";
import { dustMainnet, shieldedMainnet } from "./manifests.js";

/**
 * A name whose table the server stopped serving keeps its file in the manifest: its entry holds its file's fields
 * alone, the table's absent together, and no query, masks or table derivation names it.
 */

/** `manifest` with `name`'s table fields removed, written and parsed again. */
function withoutTable(manifest: Manifest, name: string): Manifest {
  const entry = { ...manifest.names[name] } as Record<string, unknown>;
  for (const field of TABLE_FIELDS) delete entry[field];
  const next: Manifest = { ...manifest, names: { ...manifest.names, [name]: entry as unknown as NameEntry } };
  return parseManifest(manifest.module, writeManifest(next));
}

/** The manifest's JSON text with `name`'s entry changed by `change`. */
function editedText(manifest: Manifest, name: string, change: (entry: Record<string, unknown>) => void): string {
  const json = JSON.parse(writeManifest(manifest)) as Record<string, Record<string, unknown>>;
  change(json[name]!);
  return JSON.stringify(json);
}

describe("a name whose table is not served", () => {
  it("keeps its file's fields, writes back byte for byte, and is left out of the names a wallet queries", () => {
    const m = withoutTable(shieldedMainnet(), "commitments");
    expect(Object.keys(m.names.commitments!)).toEqual(["fileBytes", "entries", "etag"]);
    expect(writeManifest(parseManifest("mod-shielded", writeManifest(m)))).toBe(writeManifest(m));
    expect(servesTable(m, "commitments")).toBe(false);
    expect(servesTable(m, "paths")).toBe(true);
    expect(queryNames(m)).not.toContain("commitments");
    expect(masksToDownload(m).some((p) => p.name === "commitments")).toBe(false);
    expect(() => tablesOf(m, "commitments")).toThrow(/not served at height/);
    // The group table behind it still has its tree's size.
    expect(tablesOf(m, "paths").records).toBe(tablesOf(shieldedMainnet(), "paths").records);
  });

  it("holds for a group table and for a table carrying changed", () => {
    const paths = withoutTable(shieldedMainnet(), "paths");
    expect(Object.keys(paths.names.paths!)).toEqual(["fileBytes", "root", "openRoot", "etag"]);
    const coins = withoutTable(dustMainnet(), "first-coins");
    expect(Object.keys(coins.names["first-coins"]!)).toEqual(["fileBytes", "entries", "etag"]);
    expect(queryNames(coins)).not.toContain("first-coins");
    // generation-paths takes its tree's size from first-coins' entries, which stay.
    expect(servesTable(coins, "generation-paths")).toBe(true);
  });

  it("refuses a table's fields present in part", () => {
    for (const drop of [["tables"], ["rows", "cols"], ["tableBytes"]]) {
      const text = editedText(shieldedMainnet(), "nullifiers", (e) => drop.forEach((f) => delete e[f]));
      expect(() => parseManifest("mod-shielded", text)).toThrow(ManifestError);
      expect(() => parseManifest("mod-shielded", text)).toThrow(/present together or absent together/);
    }
    const changedLeft = editedText(dustMainnet(), "first-coins", (e) => ["tableBytes", "tables", "rows", "cols"].forEach((f) => delete e[f]));
    expect(() => parseManifest("mod-dust", changedLeft)).toThrow(/first-coins\.tableBytes: missing/);
  });

  it("never drops a file's field: a name without its etag or entries is still refused", () => {
    const text = editedText(withoutTable(shieldedMainnet(), "commitments"), "commitments", (e) => delete e.entries);
    expect(() => parseManifest("mod-shielded", text)).toThrow(/commitments\.entries/);
  });

  it("lists no mask of it to a returning wallet, and every mask once it is served again", () => {
    const served = shieldedMainnet();
    const stopped = withoutTable({ ...served, height: served.height + 1, oldestHeight: served.height + 1 - 19 }, "commitments");
    const gone = changesSince(served, stopped);
    const commitments = gone.names.find((n) => n.name === "commitments");
    expect(commitments?.masks ?? []).toEqual([]);
    expect(gone.dropped).toEqual([]);
    const back = { ...served, height: served.height + 2, oldestHeight: served.height + 2 - 19 };
    const again = changesSince(stopped, parseManifest("mod-shielded", writeManifest(back)));
    const returned = again.names.find((n) => n.name === "commitments")!;
    expect(returned.why).toBe("rebuilt");
    expect(returned.masks.map((p) => p.route)).toEqual(masksToDownload(back, ["commitments"]).map((p) => p.route));
  });
});
