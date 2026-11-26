import { readFileSync } from "node:fs";

import { type Manifest, type NameEntry, parseManifest, type SyncModule, writeManifest } from "../../../src/private-sync/tables/index.js";

const VECTORS = new URL("../vectors/manifest/", import.meta.url);

/** A vector file of `test/private-sync/vectors/manifest/`, as text. */
export function vectorText(file: string): string {
  return readFileSync(new URL(file, VECTORS), "utf8");
}

/** A vector file of `test/private-sync/vectors/manifest/`, parsed as JSON. */
export function vectorJson(file: string): any {
  return JSON.parse(vectorText(file));
}

/** A vector manifest, parsed. */
export function vectorManifest(module: SyncModule, file: string): Manifest {
  return parseManifest(module, vectorText(file));
}

export const shieldedMainnet = (): Manifest => vectorManifest("mod-shielded", "shielded-mainnet.json");
export const dustMainnet = (): Manifest => vectorManifest("mod-dust", "dust-mainnet.json");
export const shielded50Million = (): Manifest => vectorManifest("mod-shielded", "shielded-50-million.json");

/** What to change in a manifest: top-level fields, and per name a patch, or `null` to remove the name. */
export interface Patch {
  readonly top?: Partial<Omit<Manifest, "names" | "module" | "profile">>;
  readonly names?: Readonly<Record<string, Partial<NameEntry> | null>>;
}

/** `manifest` with `patch` applied, checked by the parser (through the canonical writer), so it is a valid manifest. */
export function patched(manifest: Manifest, patch: Patch): Manifest {
  const names: Record<string, NameEntry> = { ...manifest.names };
  for (const [name, p] of Object.entries(patch.names ?? {})) {
    if (p === null) delete names[name];
    else names[name] = { ...names[name], ...p } as NameEntry;
  }
  const next: Manifest = { ...manifest, ...patch.top, names };
  return parseManifest(manifest.module, writeManifest(next));
}
