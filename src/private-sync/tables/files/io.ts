/**
 * The file operations the public files use, behind one interface: Node.js's by default ({@link nodeFileIo}), and any
 * other a test gives, to fail an operation at a chosen step and see what a start makes of the files left.
 *
 * Every write the public files make is positional (`write(position, bytes)`), never in append mode, so a write
 * retried after a failure lands where it is meant to.
 */

import { constants } from "node:fs";
import { type FileHandle, mkdir, open, rename, stat } from "node:fs/promises";

/** An open file. */
export interface OpenFile {
  /** Exactly `length` bytes from `position`; throws if the file ends before. */
  read(position: number, length: number): Promise<Uint8Array>;
  /** Writes all of `bytes` at `position`. */
  write(position: number, bytes: Uint8Array): Promise<void>;
  truncate(length: number): Promise<void>;
  /** Makes what was written durable (`fsync`). */
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** How a file is opened. */
export type OpenMode =
  /** An existing file, read only. */
  | "read"
  /** An existing file, or a new empty one, read and written; never emptied. */
  | "update"
  /** A new file, or an existing one emptied, read and written. */
  | "replace";

/** The operations on files and directories the public files make. */
export interface FileIo {
  /** Makes `dir` and its parents, if they are not there. */
  mkdir(dir: string): Promise<void>;
  /** The file's length in bytes; undefined when there is no file at `path`. */
  size(path: string): Promise<number | undefined>;
  open(path: string, mode: OpenMode): Promise<OpenFile>;
  /** Renames `from` to `to`, replacing `to`. */
  rename(from: string, to: string): Promise<void>;
  /** Makes the renames in `dir` durable (`fsync` of the directory). */
  syncDirectory(dir: string): Promise<void>;
}

const FLAGS: Readonly<Record<OpenMode, number>> = Object.freeze({
  read: constants.O_RDONLY,
  update: constants.O_RDWR | constants.O_CREAT,
  replace: constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC,
});

/** `handle` as an {@link OpenFile}. */
function openFile(handle: FileHandle): OpenFile {
  return {
    async read(position, length) {
      const bytes = new Uint8Array(length);
      for (let done = 0; done < length; ) {
        const { bytesRead } = await handle.read(bytes, done, length - done, position + done);
        if (bytesRead === 0) throw new Error(`the file ends at byte ${position + done}, before byte ${position + length}`);
        done += bytesRead;
      }
      return bytes;
    },
    async write(position, bytes) {
      for (let done = 0; done < bytes.byteLength; ) {
        const { bytesWritten } = await handle.write(bytes, done, bytes.byteLength - done, position + done);
        done += bytesWritten;
      }
    },
    truncate: (length) => handle.truncate(length),
    sync: () => handle.sync(),
    close: () => handle.close(),
  };
}

/** Node.js's file operations. */
export const nodeFileIo: FileIo = Object.freeze({
  async mkdir(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true });
  },
  async size(path: string): Promise<number | undefined> {
    try {
      return (await stat(path)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  },
  async open(path: string, mode: OpenMode): Promise<OpenFile> {
    return openFile(await open(path, FLAGS[mode]));
  },
  rename: (from: string, to: string) => rename(from, to),
  async syncDirectory(dir: string): Promise<void> {
    const handle = await open(dir, constants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
});

/** Reads the whole of a small file. */
export async function readWhole(io: FileIo, path: string, size: number): Promise<Uint8Array> {
  const file = await io.open(path, "read");
  try {
    return size === 0 ? new Uint8Array(0) : await file.read(0, size);
  } finally {
    await file.close();
  }
}

/** Writes `bytes` as the whole of the file at `path`, durably: emptied, written, synced, closed. */
export async function writeWhole(io: FileIo, path: string, bytes: Uint8Array): Promise<void> {
  const file = await io.open(path, "replace");
  try {
    if (bytes.byteLength > 0) await file.write(0, bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}
