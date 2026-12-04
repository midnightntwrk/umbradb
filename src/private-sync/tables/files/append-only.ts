/**
 * A public file written by appending only: `commitments`, `nullifiers`, the group roots of
 * `paths`, `first-coins`, `first-coins-changes`, `spends-chunks`, `date-map`. A range already written never changes, so an older state is a
 * prefix of the file and is served from it, and a cache in front of the server can keep any range.
 *
 * On disk: the data as `<name>`, and the record `<name>.json`. A block writes its bytes at the end, syncs them, then
 * writes the record. The hash state is kept at the file's end, so a block costs a hash of its new bytes only. A block
 * that adds no byte writes nothing to disk: its state joins the window, and the record keeps the height of the last
 * block that added bytes, which a start reports; the module then gives again every block after it.
 */

import { join } from "node:path";
import { hashFileRange, Sha256 } from "./hash.js";
import type { FileIo, OpenFile } from "./io.js";
import {
  checkName,
  EMPTY_CONTENT_HASH,
  FileWindow,
  type FileSnapshot,
  type FileState,
  ownBytes,
  type PublicFile,
  PublicFileError,
  type PublicFileOptions,
  resolveOptions,
  snapshotOf,
  WriteGuard,
} from "./public-file.js";
import { openRecord, RECORD_FORMAT, writeRecord } from "./record.js";

export class AppendOnlyFile implements PublicFile {
  readonly name: string;
  readonly kind = "append-only" as const;
  readonly contentType: string;
  /** Bytes `start` to `end` of the current state, taken when it is called; a property, so it may be passed alone. */
  readonly read = (start: number, end: number): Promise<Uint8Array> => this.snapshot().read(start, end);
  readonly #dir: string;
  readonly #io: FileIo;
  readonly #data: OpenFile;
  readonly #guard: WriteGuard;
  readonly #window: FileWindow;
  #height: number | undefined;
  #size: number;
  #contentHash: string;
  /** The hash state at the file's end. */
  #hash: Sha256;

  private constructor(
    dir: string,
    name: string,
    io: FileIo,
    contentType: string,
    data: OpenFile,
    window: FileWindow,
    state: { height: number | undefined; size: number; contentHash: string; hash: Sha256 },
  ) {
    this.name = name;
    this.contentType = contentType;
    this.#dir = dir;
    this.#io = io;
    this.#data = data;
    this.#guard = new WriteGuard(name);
    this.#window = window;
    this.#height = state.height;
    this.#size = state.size;
    this.#contentHash = state.contentHash;
    this.#hash = state.hash;
  }

  /**
   * The file `name` in `dir`, created empty when neither it nor its record is there. Data past the record's size (a
   * write that failed before its record) is cut back once the bytes up to it hash to its content hash; data shorter
   * than the record, or not hashing to its content hash, is refused, and nothing is cut.
   */
  static async open(dir: string, name: string, options: PublicFileOptions = {}): Promise<AppendOnlyFile> {
    checkName(name);
    const { io, contentType, meter, windowHeights } = resolveOptions(options);
    await io.mkdir(dir);
    const path = join(dir, name);
    const record = await openRecord(io, dir, name, { format: RECORD_FORMAT, kind: "append-only", height: null, size: 0, contentHash: EMPTY_CONTENT_HASH }, [path]);
    const length = (await io.size(path)) ?? 0;
    if (length < record.size) throw new PublicFileError("short", `the public file ${name} has ${length} bytes, fewer than the ${record.size} of its record`);
    const data = await io.open(path, "update");
    try {
      const hash = await hashFileRange(Sha256.empty(meter), data, 0, record.size);
      if (hash.hex() !== record.contentHash) throw new PublicFileError("damaged", `the public file ${name}'s bytes do not hash to its record's content hash`);
      if (length > record.size) {
        await data.truncate(record.size);
        await data.sync();
      }
      const window = new FileWindow(windowHeights);
      if (record.height !== null) window.push({ height: record.height, size: record.size, contentHash: record.contentHash });
      return new AppendOnlyFile(dir, name, io, contentType, data, window, { height: record.height ?? undefined, size: record.size, contentHash: record.contentHash, hash });
    } catch (error) {
      await data.close();
      throw error;
    }
  }

  get height(): number | undefined {
    return this.#height;
  }

  get size(): number {
    return this.#size;
  }

  get contentHash(): string {
    return this.#contentHash;
  }

  get states(): readonly FileState[] {
    return this.#window.states;
  }

  stateAt(height: number): FileState | undefined {
    return this.#window.at(height);
  }

  /**
   * Appends `bytes` and publishes the file at `height`. A block that adds nothing (no bytes) publishes the same size
   * and content hash at `height` and writes nothing to disk.
   */
  async append(height: number, bytes: Uint8Array): Promise<FileState> {
    this.#guard.check(height, this.#height);
    const added = ownBytes(bytes, "an append");
    return this.#guard.run(async () => {
      let hash = this.#hash;
      let contentHash = this.#contentHash;
      if (added.byteLength > 0) {
        hash = hash.copy().update(added);
        contentHash = hash.hex();
      }
      const state: FileState = Object.freeze({ height, size: this.#size + added.byteLength, contentHash });
      if (added.byteLength > 0) {
        await this.#data.write(this.#size, added);
        await this.#data.sync();
        await writeRecord(this.#io, this.#dir, this.name, { format: RECORD_FORMAT, kind: this.kind, ...state });
      }
      this.#hash = hash;
      this.#height = height;
      this.#size = state.size;
      this.#contentHash = state.contentHash;
      this.#window.push(state);
      return state;
    });
  }

  snapshot(): FileSnapshot {
    return this.#snapshotOf(this.#height, this.#size, this.#contentHash);
  }

  /** Any height of the window: its state is a prefix of the file. */
  snapshotAt(height: number): FileSnapshot | undefined {
    const state = this.#window.at(height);
    return state === undefined ? undefined : this.#snapshotOf(state.height, state.size, state.contentHash);
  }

  async close(): Promise<void> {
    if (await this.#guard.close()) await this.#data.close();
  }

  #snapshotOf(height: number | undefined, size: number, contentHash: string): FileSnapshot {
    return snapshotOf(this.contentType, height, size, contentHash, this.#guard, (start, end) => this.#data.read(start, end - start));
  }
}
