/**
 * A public file's record, `<name>.json` beside its data: the height last written, its size and content hash (the
 * SHA-256 of its bytes), and where the class keeps the rest (the mark, the slot). It is written last at each height, to
 * a temporary file that is synced and renamed over the record, so a crash leaves the old record or the new one. A
 * start trusts the record and checks the data against it.
 *
 * ```json
 * {"format":2,"kind":"rewritten-tail","height":3605000,"size":8412113,"contentHash":"…","mark":8378870,"slot":1}
 * ```
 */

import { join } from "node:path";
import { type FileIo, readWhole, writeWhole } from "./io.js";
import { PublicFileError, type PublicFileKind } from "./public-file.js";

/** The record's format, written in it. */
export const RECORD_FORMAT = 2;

export interface FileRecord {
  readonly format: typeof RECORD_FORMAT;
  readonly kind: PublicFileKind;
  /** The height last written; null for a file created and not written yet. */
  readonly height: number | null;
  readonly size: number;
  readonly contentHash: string;
  /** `rewritten-tail` only: where the stable part ends. */
  readonly mark?: number;
  /** `rewritten-tail` and `in-place`: which of the two slot files holds the tail, or the whole file. */
  readonly slot?: 0 | 1;
}

const SHA256 = /^[0-9a-f]{64}$/;

/** The keys each kind's record has, in the order they are written. */
const KEYS: Readonly<Record<PublicFileKind, readonly string[]>> = Object.freeze({
  "append-only": ["format", "kind", "height", "size", "contentHash"],
  "rewritten-tail": ["format", "kind", "height", "size", "contentHash", "mark", "slot"],
  "in-place": ["format", "kind", "height", "size", "contentHash", "slot"],
});

/** Where the record of `name` is in `dir`. */
export const recordPath = (dir: string, name: string): string => join(dir, `${name}.json`);

const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** `value` as a record of `kind`, or the reason it is not one. */
function recordOf(value: unknown, kind: PublicFileKind): FileRecord | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "it is not a JSON object";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const expected = KEYS[kind];
  if (record.format !== RECORD_FORMAT) return `its format is ${JSON.stringify(record.format)}, not ${RECORD_FORMAT}`;
  if (record.kind !== kind) return `it is not a ${kind} file's record`;
  if (keys.length !== expected.length || !expected.every((key) => keys.includes(key))) return `its keys are not ${expected.join(", ")}`;
  if (record.height !== null && !isWhole(record.height)) return "its height is not a whole number or null";
  if (!isWhole(record.size)) return "its size is not a whole number";
  if (typeof record.contentHash !== "string" || !SHA256.test(record.contentHash)) return "its contentHash is not a SHA-256 in lower-case hex";
  if (kind === "rewritten-tail" && !(isWhole(record.mark) && record.mark <= record.size)) return "its mark is not a whole number up to its size";
  if (kind !== "append-only" && record.slot !== 0 && record.slot !== 1) return "its slot is not 0 or 1";
  return record as unknown as FileRecord;
}

/** The record of `name` in `dir`, checked to be a `kind` file's; undefined when there is none. */
export async function readRecord(io: FileIo, dir: string, name: string, kind: PublicFileKind): Promise<FileRecord | undefined> {
  const path = recordPath(dir, name);
  const size = await io.size(path);
  if (size === undefined) return undefined;
  const text = new TextDecoder().decode(await readWhole(io, path, size));
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const record = recordOf(parsed, kind);
  if (typeof record === "string") throw new PublicFileError("bad-record", `the record of the public file ${name} cannot be read: ${parsed === undefined ? "it is not JSON" : record}`);
  return record;
}

/**
 * The record of `name` in `dir`; when there is none, `initial` written as its record first, unless a data file of
 * `dataPaths` is already there (`unknown-file`: not a file this library wrote, or not one it can trust).
 */
export async function openRecord(io: FileIo, dir: string, name: string, initial: FileRecord, dataPaths: readonly string[]): Promise<FileRecord> {
  const found = await readRecord(io, dir, name, initial.kind);
  if (found !== undefined) return found;
  for (const path of dataPaths) {
    if ((await io.size(path)) !== undefined) throw new PublicFileError("unknown-file", `the public file ${name} has data (${path}) but no record`);
  }
  await writeRecord(io, dir, name, initial);
  return initial;
}

/** Writes `record` as the record of `name` in `dir`: to a temporary file, synced, renamed over the record. */
export async function writeRecord(io: FileIo, dir: string, name: string, record: FileRecord): Promise<void> {
  const path = recordPath(dir, name);
  const ordered = Object.fromEntries(KEYS[record.kind].map((key) => [key, record[key as keyof FileRecord]]));
  await writeWhole(io, `${path}.tmp`, new TextEncoder().encode(`${JSON.stringify(ordered)}\n`));
  await io.rename(`${path}.tmp`, path);
  await io.syncDirectory(dir);
}
