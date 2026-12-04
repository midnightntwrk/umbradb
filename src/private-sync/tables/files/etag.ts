/**
 * The `etag` of a public file: what the manifest names for the file and the file route sends as `ETag`. It hashes the
 * file's identity with its content hash (the SHA-256 of its bytes, which the file classes keep), so a wallet holding
 * the file from its first byte computes it again over its own copy, and a copy of another chain, another ledger era,
 * another module or another file gives another value.
 *
 * ```
 * etag = hex( SHA-256( "umbradb-file-etag-1"      19 ASCII bytes
 *                    ‖ 0x00
 *                    ‖ genesis                    32 bytes
 *                    ‖ era                        8 bytes, unsigned, little-endian
 *                    ‖ length(module) ‖ module    unsigned LEB128, then ASCII
 *                    ‖ length(name)   ‖ name      unsigned LEB128, then ASCII
 *                    ‖ content hash ) )           32 bytes
 * ```
 *
 * `era` is the manifest's `eraFirstHeight`, and 0 for a module whose manifest has none (`mod-shielded`). A length is
 * unsigned LEB128 (`./leb128.ts`), so the format bounds no name. A name is at most 64 characters, and a length under
 * 128 is one byte holding it, so each length is one byte; from 128 on a length takes more.
 */

import { createHash } from "node:crypto";
import { encodeLeb128 } from "./leb128.js";

/** The bytes the hash begins with, before a zero byte. */
export const FILE_ETAG_DOMAIN = "umbradb-file-etag-1";

/** Who a file is: what its `etag` hashes beside its content hash. */
export interface FileEtagContext {
  /** The chain's genesis hash, 64 lower-case hex digits: the manifest's `genesis`. */
  readonly genesis: string;
  /** The manifest's `eraFirstHeight`; 0 for a module whose manifest has none. */
  readonly era: number;
  /** The module's name: `mod-shielded`, `mod-dust`. */
  readonly module: string;
  /** The file's name, as the file route names it: `commitments`, `spends-chunks`, … */
  readonly name: string;
}

const HEX = /^[0-9a-f]{64}$/;
/** A module's or a file's name: lower-case letters, digits and dashes, at most 64. */
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The `etag` of a file of `context` whose bytes hash to `contentHash` (SHA-256, lower-case hex), lower-case hex. */
export function fileEtag(context: FileEtagContext, contentHash: string): string {
  const { genesis, era, module, name } = context;
  if (typeof genesis !== "string" || !HEX.test(genesis)) throw new RangeError("a file etag's genesis is 64 lower-case hex digits");
  if (typeof era !== "number" || !Number.isSafeInteger(era) || era < 0) throw new RangeError(`a file etag's era is a whole number, not ${String(era)}`);
  if (typeof module !== "string" || !NAME.test(module)) throw new RangeError(`a file etag's module is lower-case letters, digits and dashes, not ${JSON.stringify(module)}`);
  if (typeof name !== "string" || !NAME.test(name)) throw new RangeError(`a file etag's name is lower-case letters, digits and dashes, not ${JSON.stringify(name)}`);
  if (typeof contentHash !== "string" || !HEX.test(contentHash)) throw new RangeError("a file's content hash is 64 lower-case hex digits");
  const eraBytes = Buffer.alloc(8);
  eraBytes.writeBigUInt64LE(BigInt(era));
  return createHash("sha256")
    .update(FILE_ETAG_DOMAIN, "ascii")
    .update(Uint8Array.of(0))
    .update(Buffer.from(genesis, "hex"))
    .update(eraBytes)
    .update(encodeLeb128(module.length))
    .update(module, "ascii")
    .update(encodeLeb128(name.length))
    .update(name, "ascii")
    .update(Buffer.from(contentHash, "hex"))
    .digest("hex");
}
