/**
 * The public files of a sync module: the files a wallet reads by byte range (`GET …/file/<name>`), each a
 * {@link PublicFile}. Three classes implement it, one for each way a file is written:
 *
 * | Class | Written | Files |
 * |---|---|---|
 * | `AppendOnlyFile` | Bytes appended at a block; a range already written never changes | `commitments`, `nullifiers`, `paths`, `first-coins`, `first-coins-changes`, `spends-chunks`, `date-map` |
 * | `RewrittenTailFile` | A stable part up to a mark, and a tail replaced whole at each block; the mark only moves forward | `spends` (full chunks stable, the last chunk rewritten) |
 * | `InPlaceFile` | Any range may change at a block | `generation-paths` (a group root changes when a leaf of its group is rewritten) |
 *
 * - **The content hash** is the SHA-256 of the file's bytes at the height, lower-case hex. Each class keeps a hash
 *   state where the bytes never change and finishes it over the rest, so a block costs a hash of its new bytes only;
 *   the file changed in place is hashed again whole. The file's `etag` hashes it with the file's identity
 *   (`./etag.ts`): the sync module computes it where it gives the file out, in its manifest and its file route.
 * - **A state** is the file at one published height: its size and content hash. Each file keeps the states of the last
 *   {@link WINDOW_HEIGHTS} heights published since it was opened, which the manifests of the window name. The bytes
 *   it serves are the current state's; an append-only file also serves an older state, which is a prefix of it.
 * - **A snapshot** is a state as the core's `BinaryFile` takes it, but for the `ETag`: its `size` and content hash
 *   are fixed and its `read` returns that state's bytes whatever is written meanwhile, so a range read never mixes two
 *   states. A sync module's file route answers with a snapshot and the file's `etag`. The file object is itself the
 *   current state, whose `read` takes the state at the moment it is called.
 * - **On disk** each file is one or more files named after it in a directory the sync module gives, with a record
 *   (`<name>.json`) written last, by rename, at each height that changed the file: the record is what a start
 *   trusts. A block that adds nothing writes nothing to disk; its state joins the window in memory. So a start finds
 *   the height of the last block that changed the file (`height`), which can be below the module's own: the module
 *   gives again every block after it, and those it skipped add nothing again. Data written after
 *   the last record (a crash in a write) is cut back at the next start, once the bytes the record covers hash to its
 *   content hash; data shorter than the record, or bytes that do not hash to its content hash, refuse the start and
 *   are left as they are.
 * - **A new ledger era** starts a module's files again from empty: the module opens them in a new directory, one per
 *   era, since no class starts a file again from empty.
 *
 * Imports nothing of UmbraDB: the core's `BinaryFile` is matched by shape.
 */

import { checkWhole } from "./checks.js";
import type { HashMeter } from "./hash.js";
import { type FileIo, nodeFileIo } from "./io.js";

export { checkWhole } from "./checks.js";

/** How many published heights a file keeps the state of: the generation window. */
export const WINDOW_HEIGHTS = 20;

/** The content type every public file is served with, unless its options give another. */
export const DEFAULT_CONTENT_TYPE = "application/octet-stream";

/** The SHA-256 of no bytes: the content hash of an empty file. */
export const EMPTY_CONTENT_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** The three ways a file is written, as its record names them. */
export const PUBLIC_FILE_KINDS = Object.freeze(["append-only", "rewritten-tail", "in-place"] as const);
export type PublicFileKind = (typeof PUBLIC_FILE_KINDS)[number];

/** A file at one published height. */
export interface FileState {
  readonly height: number;
  readonly size: number;
  /** SHA-256 of the bytes, lower-case hex. */
  readonly contentHash: string;
}

/** A state as the core's `BinaryFile` takes it, but for the `ETag`: fixed `size` and content hash, and `read` of its bytes. */
export interface FileSnapshot {
  readonly contentType: string;
  /** The height the state was published at; undefined for a file that no height has been written to yet. */
  readonly height: number | undefined;
  readonly size: number;
  /** SHA-256 of the bytes, lower-case hex. */
  readonly contentHash: string;
  /** Bytes `start` to `end` (exclusive) of this state, `0 <= start <= end <= size`. */
  readonly read: (start: number, end: number) => Promise<Uint8Array>;
}

/** What every public file gives a sync module: its current state, its window and its snapshots. */
export interface PublicFile {
  readonly name: string;
  readonly kind: PublicFileKind;
  readonly contentType: string;
  /**
   * The height of the current state; undefined before the first block. After a start, the height of the last block
   * that changed the file (undefined if none did): the module gives again every block after it.
   */
  readonly height: number | undefined;
  readonly size: number;
  /** SHA-256 of the current state's bytes, lower-case hex. */
  readonly contentHash: string;
  /** Bytes `start` to `end` of the current state, taken when `read` is called. */
  readonly read: (start: number, end: number) => Promise<Uint8Array>;
  /** The current state, served whatever is written after. */
  snapshot(): FileSnapshot;
  /**
   * The state of `height` if this file can still serve its bytes: any height of the window whose bytes are the current
   * ones, and every height of the window of an append-only file (a prefix of it).
   */
  snapshotAt(height: number): FileSnapshot | undefined;
  /** The size and content hash published at `height`, if it is in the window. */
  stateAt(height: number): FileState | undefined;
  /** The window's states, oldest first. */
  readonly states: readonly FileState[];
  /** Closes the file's handles, after the write in progress ends (a write asked meanwhile is refused); reads and writes then fail. */
  close(): Promise<void>;
}

/** How a public file is opened; every field has a default. */
export interface PublicFileOptions {
  /** The file operations; Node.js's by default. */
  readonly io?: FileIo;
  /** {@link DEFAULT_CONTENT_TYPE} by default. */
  readonly contentType?: string;
  /** Told of every byte hashed. */
  readonly meter?: HashMeter;
  /** {@link WINDOW_HEIGHTS} by default. */
  readonly windowHeights?: number;
}

/** `options` with their defaults, checked. */
export function resolveOptions(options: PublicFileOptions): { io: FileIo; contentType: string; meter: HashMeter | undefined; windowHeights: number } {
  const contentType = options.contentType ?? DEFAULT_CONTENT_TYPE;
  if (typeof contentType !== "string" || contentType === "") throw new TypeError("a public file's content type is a non-empty string");
  return {
    io: options.io ?? nodeFileIo,
    contentType,
    meter: options.meter,
    windowHeights: checkWhole(options.windowHeights ?? WINDOW_HEIGHTS, "a window's length", 1),
  };
}

/** Whether `a` and `b` hold the same bytes. */
export const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(b);

/** `bytes`, checked to be a `Uint8Array`, as a copy the caller cannot change. */
export function ownBytes(bytes: Uint8Array, what: string): Uint8Array {
  if (!(bytes instanceof Uint8Array)) throw new TypeError(`${what} is a Uint8Array`);
  return bytes.slice();
}

/** The reasons a public file refuses to open or to be written. */
export const PUBLIC_FILE_ERROR_CODES = Object.freeze([
  /** A data file is there without a record: not a file this library wrote. */
  "unknown-file",
  /** The record cannot be read, or is another kind's. */
  "bad-record",
  /** The data is shorter than the record says. */
  "short",
  /** The data does not hash to the record's content hash, or is longer than a file written whole can be. */
  "damaged",
  /** A write failed earlier: the file serves its last state and takes no write until it is opened again. */
  "broken",
  "closed",
  /** A write was asked while another runs. */
  "busy",
  /** A height not above the current one. */
  "height-order",
  /** A mark before the current one. */
  "mark-backwards",
] as const);
export type PublicFileErrorCode = (typeof PUBLIC_FILE_ERROR_CODES)[number];

/** A refusal of a public file: its code and a message naming the file. */
export class PublicFileError extends Error {
  override readonly name = "PublicFileError";
  readonly code: PublicFileErrorCode;

  constructor(code: PublicFileErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

/** A file's name: lower-case letters, digits and dashes, as the routes name them. */
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** `name`, checked: it names files in a directory, so nothing that could leave it. */
export function checkName(name: string): string {
  if (typeof name !== "string" || !NAME.test(name)) throw new TypeError(`a public file's name is lower-case letters, digits and dashes, not ${JSON.stringify(name)}`);
  return name;
}

/** Checks `start` and `end` against a state of `size` bytes. */
export function checkRange(start: number, end: number, size: number): void {
  checkWhole(start, "a read's start");
  checkWhole(end, "a read's end");
  if (start > end || end > size) throw new RangeError(`a read of bytes ${start} to ${end} is outside a file of ${size} bytes`);
}

/** The states of the last `length` heights, oldest first. */
export class FileWindow {
  readonly #length: number;
  #states: FileState[] = [];

  constructor(length: number) {
    this.#length = checkWhole(length, "a window's length", 1);
  }

  get states(): readonly FileState[] {
    return this.#states;
  }

  /** The newest state; undefined before the first. */
  get current(): FileState | undefined {
    return this.#states.at(-1);
  }

  /** Adds the state of a height above the current one, dropping the oldest past the window's length. */
  push(state: FileState): void {
    this.#states = [...this.#states, Object.freeze({ ...state })].slice(-this.#length);
  }

  at(height: number): FileState | undefined {
    return this.#states.find((state) => state.height === height);
  }
}

/**
 * The rules of a write, which every class follows: one at a time, at a height above the current one, never on a
 * closed file (nor one being closed), nor after a failed write (the file keeps serving its last state and is opened
 * again to be written).
 */
export class WriteGuard {
  readonly #name: string;
  #busy = false;
  #broken: unknown;
  #closed = false;
  /** The write in progress, or the last one. */
  #running: Promise<unknown> | undefined;
  /** The close asked, once it is. */
  #closing: Promise<boolean> | undefined;

  constructor(name: string) {
    this.#name = name;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Throws unless the file is open. */
  checkOpen(): void {
    if (this.#closed) throw new PublicFileError("closed", `the public file ${this.#name} is closed`);
  }

  /**
   * Throws unless a write at `height` may start now. Called before a class checks its own arguments against the
   * current state, which no other write can change before {@link run} starts (both run in one synchronous stretch).
   */
  check(height: number, current: number | undefined): void {
    checkWhole(height, "a height");
    if (this.#closing !== undefined) throw new PublicFileError("closed", `the public file ${this.#name} is closed`);
    if (this.#broken !== undefined) throw new PublicFileError("broken", `a write of the public file ${this.#name} failed: open it again`, { cause: this.#broken });
    if (this.#busy) throw new PublicFileError("busy", `the public file ${this.#name} is being written`);
    if (current !== undefined && height <= current) throw new PublicFileError("height-order", `the public file ${this.#name} is at height ${current}: ${height} is not above it`);
  }

  /** Runs `write`, checked by {@link check} just before; any failure in it leaves the file broken. */
  run<T>(write: () => Promise<T>): Promise<T> {
    this.#busy = true;
    const running = (async () => {
      try {
        return await write();
      } catch (error) {
        this.#broken = error;
        throw error;
      } finally {
        this.#busy = false;
      }
    })();
    this.#running = running;
    return running;
  }

  /**
   * Marks the file closed once the write in progress, if any, has ended, whether it succeeded or failed; a write asked
   * after the close is refused at once. Resolves false when the file was closed, or being closed, already.
   */
  close(): Promise<boolean> {
    if (this.#closing !== undefined) return this.#closing.then(() => false);
    const running = this.#running;
    this.#closing = (async () => {
      await running?.catch(() => undefined);
      this.#closed = true;
      return true;
    })();
    return this.#closing;
  }
}

/** A frozen snapshot of a state; `read` checks the range and that the file is still open. */
export function snapshotOf(
  contentType: string,
  height: number | undefined,
  size: number,
  contentHash: string,
  guard: WriteGuard,
  read: (start: number, end: number) => Promise<Uint8Array>,
): FileSnapshot {
  return Object.freeze({
    contentType,
    height,
    size,
    contentHash,
    read: async (start: number, end: number): Promise<Uint8Array> => {
      checkRange(start, end, size);
      guard.checkOpen();
      return start === end ? new Uint8Array(0) : read(start, end);
    },
  });
}
