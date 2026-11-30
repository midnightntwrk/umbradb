/**
 * The window's folder over Node's file system: what a sync module gives its follower as `window.folder`
 * (`ModuleFollower.start({ …, window: { folder: windowFolder(path) } })`). Server code, reached neither from the table
 * layer's index, which a wallet bundles, nor from the follower, which reaches no Node built-in.
 */

import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { PAST_FILE_EXTENSION, type WindowFolder } from "./follow/window.js";

/**
 * The folder at `path` (made when the follower starts, if absent) as a follower's window folder. One folder a
 * follower: the follower removes its `*.past` files when it starts and when it closes, and nothing else.
 */
export function windowFolder(path: string): WindowFolder {
  if (typeof path !== "string" || path.length === 0) throw new RangeError("a window's folder is a path");
  const ours = (name: string): boolean => name.endsWith(PAST_FILE_EXTENSION);
  return Object.freeze({
    path: (name: string) => join(path, name),
    clear: async () => {
      await mkdir(path, { recursive: true });
      await Promise.all((await readdir(path)).filter(ours).map((name) => rm(join(path, name), { force: true })));
    },
    clearNow: () => {
      mkdirSync(path, { recursive: true });
      for (const name of readdirSync(path)) if (ours(name)) rmSync(join(path, name), { force: true });
    },
    remove: async (name: string) => {
      await rm(join(path, name), { force: true });
    },
  });
}
