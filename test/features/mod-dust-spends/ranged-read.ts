import { FILE_READ_BYTES } from "../../../src/private-sync/tables/module/index.js";

/**
 * A wallet's read of a file from a byte to its end, as `docs/private-sync/dust/spend-file.md` ("In ranges of at most
 * 8 MiB") gives it for `file/spends`: ranges of at most the route's limit, each with the same `If-Match`, the file's
 * length taken from the first answer's `Content-Range`, until the bytes reach it. A wider range would be answered with
 * its first 8 MiB only; the read asks none.
 */

/** One request of the wallet: a path and its headers, answered with the status, the bytes and the headers. */
export type WalletGet = (
  path: string,
  headers: Readonly<Record<string, string>>,
) => Promise<{ readonly status: number; readonly bytes: Uint8Array; readonly headers: Headers }>;

/** An answer other than `206` ends the read: a `412` sends the wallet back to the manifest. */
export class RangedReadStopped extends Error {
  override readonly name = "RangedReadStopped";
  constructor(
    readonly status: number,
    readonly at: number,
    readonly body: Uint8Array,
  ) {
    super(`the range from byte ${at} was answered ${status}`);
  }
}

/** What a ranged read gives: the bytes from its start to the file's end, the ranges it asked, the file's length. */
export interface RangedRead {
  readonly bytes: Uint8Array;
  /** Each range as `Content-Range` gave it: first and last byte, both included. */
  readonly ranges: readonly (readonly [number, number])[];
  readonly size: number;
}

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;

/** Reads `path` from byte `start` to its end with `If-Match: "<etag>"` on every range (see the module comment). */
export async function readToEnd(get: WalletGet, path: string, start: number, etag: string, limit = FILE_READ_BYTES): Promise<RangedRead> {
  const parts: Uint8Array[] = [];
  const ranges: (readonly [number, number])[] = [];
  let size: number | undefined;
  let next = start;
  do {
    const last = next + limit - 1;
    const got = await get(path, { range: `bytes=${next}-${last}`, "if-match": `"${etag}"` });
    if (got.status !== 206) throw new RangedReadStopped(got.status, next, got.bytes);
    const read = CONTENT_RANGE.exec(got.headers.get("content-range") ?? "");
    if (read === null) throw new Error(`the range from byte ${next} came with Content-Range ${got.headers.get("content-range")}`);
    const [first, end, total] = [Number(read[1]), Number(read[2]), Number(read[3])];
    size ??= total;
    if (total !== size) throw new Error(`the range from byte ${next} gives the file ${total} bytes, the first gave ${size}`);
    if (first !== next || end > last || got.bytes.byteLength !== end - first + 1) {
      throw new Error(`the range bytes=${next}-${last} was answered bytes ${first}-${end} with ${got.bytes.byteLength} bytes`);
    }
    parts.push(got.bytes);
    ranges.push([first, end]);
    next = end + 1;
  } while (next < size);
  const bytes = new Uint8Array(next - start);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.byteLength;
  }
  return { bytes, ranges, size };
}
