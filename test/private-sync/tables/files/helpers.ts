import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FileIo, type HashMeter, nodeFileIo, type OpenFile } from "../../../../src/private-sync/tables/files/index.js";

/** SHA-256 of `bytes`, computed apart from the library. */
export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** A seeded generator (mulberry32), so a property's inputs are the same at every run. */
export function seeded(seed: number): { next(): number; int(min: number, max: number): number; bytes(length: number): Uint8Array } {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  return { next, int, bytes: (length) => Uint8Array.from({ length }, () => int(0, 255)) };
}

/** A fresh directory under the system's temporary one; `remove` deletes it. */
export async function tempDir(): Promise<{ dir: string; remove(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "public-files-"));
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
}

/** Counts the bytes the library hashes. */
export function countingMeter(): HashMeter & { bytes: number } {
  const meter = {
    bytes: 0,
    hashed(bytes: number) {
      meter.bytes += bytes;
    },
  };
  return meter;
}

/** The bytes `a` then `b`. */
export function join2(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/**
 * Node.js's file operations, with change number `failAt` on disk failing: a write, a truncate, a sync, a rename, a
 * directory sync or an open for writing. A failing write first writes half its bytes, as a write cut by a crash may.
 * `steps` counts the changes made so far, so a run with no failure tells how many steps a write takes.
 */
export function failingIo(): FileIo & { steps: number; failAt: number | undefined; failed: string | undefined } {
  const io = {
    steps: 0,
    failAt: undefined as number | undefined,
    failed: undefined as string | undefined,
    step(what: string): boolean {
      io.steps += 1;
      if (io.steps !== io.failAt) return false;
      io.failed = what;
      return true;
    },
    fail(what: string): never {
      throw new Error(`injected failure at step ${io.steps}: ${what}`);
    },
    mkdir: (dir: string) => nodeFileIo.mkdir(dir),
    size: (path: string) => nodeFileIo.size(path),
    async open(path: string, mode: "read" | "update" | "replace"): Promise<OpenFile> {
      if (mode !== "read" && io.step(`open ${mode}`)) io.fail(`open ${mode}`);
      const file = await nodeFileIo.open(path, mode);
      return {
        read: (position, length) => file.read(position, length),
        async write(position, bytes) {
          if (io.step("write")) {
            await file.write(position, bytes.subarray(0, bytes.byteLength >> 1));
            io.fail("write");
          }
          await file.write(position, bytes);
        },
        async truncate(length) {
          if (io.step("truncate")) io.fail("truncate");
          await file.truncate(length);
        },
        async sync() {
          if (io.step("sync")) io.fail("sync");
          await file.sync();
        },
        close: () => file.close(),
      };
    },
    async rename(from: string, to: string) {
      if (io.step("rename")) io.fail("rename");
      await nodeFileIo.rename(from, to);
    },
    async syncDirectory(dir: string) {
      if (io.step("directory sync")) io.fail("directory sync");
      await nodeFileIo.syncDirectory(dir);
    },
  };
  return io;
}

/**
 * Node.js's file operations whose reads wait while `hold` is set, until `release`: a read started before a write
 * lands, finishing after it.
 */
export function heldIo(): FileIo & { hold(): void; release(): void; waiting: number } {
  let resolve: () => void = () => {};
  let gate: Promise<void> | undefined;
  const io = {
    waiting: 0,
    hold() {
      gate = new Promise<void>((done) => (resolve = done));
    },
    release() {
      gate = undefined;
      resolve();
    },
    mkdir: (dir: string) => nodeFileIo.mkdir(dir),
    size: (path: string) => nodeFileIo.size(path),
    async open(path: string, mode: "read" | "update" | "replace"): Promise<OpenFile> {
      const file = await nodeFileIo.open(path, mode);
      return {
        async read(position, length) {
          if (gate !== undefined) {
            io.waiting += 1;
            await gate;
            io.waiting -= 1;
          }
          return file.read(position, length);
        },
        write: (position, bytes) => file.write(position, bytes),
        truncate: (length) => file.truncate(length),
        sync: () => file.sync(),
        close: () => file.close(),
      };
    },
    rename: (from: string, to: string) => nodeFileIo.rename(from, to),
    syncDirectory: (dir: string) => nodeFileIo.syncDirectory(dir),
  };
  return io;
}
