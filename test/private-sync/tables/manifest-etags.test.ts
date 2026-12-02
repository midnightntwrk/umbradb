import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { labelEtag, type ManifestEtags, staleManifestEtags } from "../vectors/manifest/write-etags.js";
import { fileEtag } from "../../../src/private-sync/tables/files/index.js";
import type { SyncModule } from "../../../src/private-sync/tables/manifest.js";

/**
 * The `etag`s of the example manifests of `test/private-sync/vectors/manifest/`: each is the file etag of a file whose
 * bytes are the label `etags.json` gives it, with the genesis, `eraFirstHeight` (0 when absent) and module of the
 * manifest it is in, and its name. Every one is computed again here from what the vectors hold, apart from the script
 * that writes them, and the script must write what is committed.
 */

const VECTORS = new URL("../vectors/manifest/", import.meta.url);
const read = (file: string): string => readFileSync(new URL(file, VECTORS), "utf8");
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Every example manifest of the folder: where it is, its module and its text. */
function manifests(): { file: string; case?: string; side?: "copy" | "now"; module: SyncModule; text: string }[] {
  const found: { file: string; case?: string; side?: "copy" | "now"; module: SyncModule; text: string }[] = [
    { file: "shielded-mainnet.json", module: "mod-shielded", text: read("shielded-mainnet.json") },
    { file: "dust-mainnet.json", module: "mod-dust", text: read("dust-mainnet.json") },
    { file: "shielded-50-million.json", module: "mod-shielded", text: read("shielded-50-million.json") },
    { file: "shielded-table-0-ahead.json", module: "mod-shielded", text: read("shielded-table-0-ahead.json") },
  ];
  const changes = JSON.parse(read("changes.json")) as { cases: { name: string; module: SyncModule; copy: string; now: string }[] };
  for (const c of changes.cases) for (const side of ["copy", "now"] as const) found.push({ file: "changes.json", case: c.name, side, module: c.module, text: c[side] });
  const refusals = JSON.parse(read("refusals.json")) as { cases: { why: string; module: SyncModule; manifest: string }[] };
  for (const c of refusals.cases) found.push({ file: "refusals.json", case: c.why, module: c.module, text: c.manifest });
  return found;
}

/** A manifest's names that hold an `etag`, with it: from its JSON, whatever else in it a client refuses. */
function etagsOf(text: string): Map<string, string> {
  const value = JSON.parse(text) as Record<string, unknown>;
  return new Map(
    Object.entries(value).flatMap(([name, entry]) =>
      typeof entry === "object" && entry !== null && typeof (entry as { etag?: unknown }).etag === "string" ? [[name, (entry as { etag: string }).etag] as const] : [],
    ),
  );
}

const given = (): ManifestEtags[] => (JSON.parse(read("etags.json")) as { manifests: ManifestEtags[] }).manifests;
const where = (m: { file: string; case?: string; side?: string }): string => [m.file, m.case, m.side].filter((p) => p !== undefined).join(", ");

describe("the example manifests' etags", () => {
  it("are what test/private-sync/vectors/manifest/write-etags.ts writes", () => {
    expect(staleManifestEtags()).toEqual([]);
  });

  it("each is the file etag of its label's bytes, with its manifest's genesis, era and module, and its name", () => {
    const rows = new Map(given().map((r) => [where(r), r]));
    let checked = 0;
    for (const m of manifests()) {
      const row = rows.get(where(m));
      expect(row, where(m)).toBeDefined();
      const value = JSON.parse(m.text) as { genesis: string; eraFirstHeight?: number };
      expect([row!.module, row!.genesis, row!.era], where(m)).toEqual([m.module, value.genesis, value.eraFirstHeight ?? 0]);
      const etags = etagsOf(m.text);
      expect(Object.keys(row!.etags).sort(), where(m)).toEqual([...etags.keys()].sort());
      for (const [name, etag] of etags) {
        const { label, contentHash } = row!.etags[name]!;
        const context = { genesis: value.genesis, era: value.eraFirstHeight ?? 0, module: m.module, name };
        expect([contentHash, row!.etags[name]!.etag, etag], `${where(m)}: ${name}`).toEqual([sha256(label), fileEtag(context, sha256(label)), fileEtag(context, sha256(label))]);
        checked++;
      }
      rows.delete(where(m));
    }
    expect([...rows.keys()], "entries of etags.json for no manifest").toEqual([]);
    expect(checked).toBe(357);
  });

  it("a label stands for one content: one label never gives two etags in one context, and two labels never one", () => {
    const byLabel = new Map<string, string>();
    for (const row of given()) {
      for (const [name, e] of Object.entries(row.etags)) {
        const key = JSON.stringify([e.label, row.module, row.genesis, row.era, name]);
        expect(byLabel.get(key) ?? e.etag, key).toBe(e.etag);
        byLabel.set(key, e.etag);
      }
    }
    const labelsOfEtag = new Map<string, Set<string>>();
    for (const row of given()) for (const e of Object.values(row.etags)) labelsOfEtag.set(e.etag, new Set([...(labelsOfEtag.get(e.etag) ?? []), e.label]));
    expect([...labelsOfEtag].filter(([, labels]) => labels.size > 1)).toEqual([]);
  });

  it("a changes.json case's recorded ifMatch is its new manifest's etag of the name", () => {
    const changes = JSON.parse(read("changes.json")) as { cases: { name: string; now: string; expect: { names: { name: string; file?: { ifMatch?: string } }[] } }[] };
    let checked = 0;
    for (const c of changes.cases) {
      const now = etagsOf(c.now);
      for (const n of c.expect.names) {
        if (n.file?.ifMatch === undefined) continue;
        expect(n.file.ifMatch, `${c.name}: ${n.name}`).toBe(now.get(n.name));
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it("a label one byte other, or the manifest's genesis or era, gives another etag (negative controls)", () => {
    const row = given().find((r) => r.file === "dust-mainnet.json")!;
    const { label, etag } = row.etags.spends!;
    const other = (text: string): string => `${text.slice(0, -1)}${text.endsWith("0") ? "1" : "0"}`;
    expect(labelEtag("mod-dust", row.genesis, row.era, "spends", label).etag).toBe(etag);
    expect(labelEtag("mod-dust", row.genesis, row.era, "spends", other(label)).etag).not.toBe(etag);
    expect(labelEtag("mod-dust", other(row.genesis), row.era, "spends", label).etag).not.toBe(etag);
    expect(labelEtag("mod-dust", row.genesis, row.era + 1, "spends", label).etag).not.toBe(etag);
    expect(labelEtag("mod-shielded", row.genesis, row.era, "spends", label).etag).not.toBe(etag);
  });
});
