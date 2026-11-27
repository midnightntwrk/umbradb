/**
 * A sync module's record in its folder, `module.json`: the chain its files are of and the height they were last
 * published at, with that block's hash. Written after each publication, to a temporary file renamed over it, so a
 * crash leaves the old record or the new one.
 *
 * ```json
 * {"format":1,"module":"mod-shielded","genesis":"…","height":3605000,"hash":"…"}
 * ```
 *
 * At a start at height c, the folder is emptied when its record is of another module or genesis, names a height above
 * c (a database restored from an earlier backup), or a hash that is not the stored block's at its height (another
 * chain). A folder with no record (never published) is emptied too: nothing in it can be trusted. The public files'
 * own records then decide how far each file is from c.
 */

import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SyncModule } from "../manifest.js";

/** The record's file name in the module's folder. */
export const MODULE_RECORD = "module.json";

/** The folder of the follower's window (its past blocks' files) in the module's folder. */
export const WINDOW_FOLDER = "window";

/** The record's format, written in it. */
export const MODULE_RECORD_FORMAT = 1;

/** What the record holds. */
export interface ModuleRecord {
  readonly format: typeof MODULE_RECORD_FORMAT;
  readonly module: SyncModule;
  /** 64 lower-case hex digits. */
  readonly genesis: string;
  readonly height: number;
  /** The block's hash at `height`, 64 lower-case hex digits. */
  readonly hash: string;
}

const HEX = /^[0-9a-f]{64}$/;

/** The record in `folder`, or undefined when there is none or it cannot be read as one. */
export async function readModuleRecord(folder: string): Promise<ModuleRecord | undefined> {
  let text: string;
  try {
    text = await readFile(join(folder, MODULE_RECORD), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const fine =
      value.format === MODULE_RECORD_FORMAT &&
      (value.module === "mod-shielded" || value.module === "mod-dust") &&
      typeof value.genesis === "string" &&
      HEX.test(value.genesis) &&
      Number.isSafeInteger(value.height) &&
      (value.height as number) >= 0 &&
      typeof value.hash === "string" &&
      HEX.test(value.hash);
    return fine ? (value as unknown as ModuleRecord) : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the record, durably enough for a start to trust: a temporary file renamed over it. */
export async function writeModuleRecord(folder: string, record: Omit<ModuleRecord, "format">): Promise<void> {
  const full: ModuleRecord = { format: MODULE_RECORD_FORMAT, module: record.module, genesis: record.genesis, height: record.height, hash: record.hash };
  const path = join(folder, MODULE_RECORD);
  await writeFile(`${path}.tmp`, JSON.stringify(full));
  await rename(`${path}.tmp`, path);
}

/** Removes everything in `folder` (created when missing), the folder itself kept. */
export async function emptyFolder(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  for (const name of await readdir(folder)) await rm(join(folder, name), { recursive: true, force: true });
}

/**
 * Why the folder's content cannot be trusted at a start at `height` on the chain `genesis`, or undefined when it can.
 * `hashAt` gives the stored block's hash at a height at or below `height`.
 */
export async function untrustedFolder(
  folder: string,
  module: SyncModule,
  genesis: string,
  height: number,
  hashAt: (height: number) => Promise<string>,
): Promise<string | undefined> {
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (names.length === 0) return undefined;
  const record = await readModuleRecord(folder);
  if (record === undefined) return `the folder holds no record of ${module} that can be read`;
  if (record.module !== module) return `the folder is ${record.module}'s`;
  if (record.genesis !== genesis) return "the folder's files are of another genesis";
  if (record.height > height) return `the folder's files were published at height ${record.height}, above the start at ${height}`;
  if ((await hashAt(record.height)) !== record.hash) return `the folder's files were published at height ${record.height} of another chain`;
  return undefined;
}
