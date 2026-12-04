import { createHash } from "node:crypto";

import { fileEtag } from "../../src/private-sync/tables/files/index.js";

/**
 * The `etag` of the file `name` of `module` whose bytes are `bytes`, at a height of `manifest` (a manifest as parsed,
 * or its JSON): of the manifest's `genesis` and `eraFirstHeight` (0 when it has none). What the manifest names and the
 * file route sends.
 */
export function etagOf(module: string, manifest: object, name: string, bytes: Uint8Array): string {
  const { genesis, eraFirstHeight } = manifest as { readonly genesis: string; readonly eraFirstHeight?: number };
  const contentHash = createHash("sha256").update(bytes).digest("hex");
  return fileEtag({ genesis, era: eraFirstHeight ?? 0, module, name }, contentHash);
}

/**
 * The `etag` of an example file of `module` named `name` whose bytes are `label`'s ASCII bytes, at a height of
 * `manifest`: what a test's or a vector's example manifest names for a file that does not exist.
 */
export const labelEtagOf = (module: string, manifest: object, name: string, label: string): string => etagOf(module, manifest, name, Buffer.from(label, "ascii"));
