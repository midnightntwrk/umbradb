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
