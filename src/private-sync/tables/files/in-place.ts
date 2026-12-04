/**
 * A public file changed in place: `generation-paths`, whose group root changes when a leaf of its group is rewritten
 * (a Night spent sets its generation record's `dtime`), and which grows by a root when a group fills. Any range may
 * change at a block, so its content hash is computed again over the whole file at each block that changed it: 32
 * bytes a group, 125 KB at 1 million records. Meant for small files: the whole file is kept in memory, as each block
 * hashes it whole anyway.
 *
 * On disk: the file in one of two slot files, `<name>.0` and `<name>.1`, written whole, and the record `<name>.json`,
 * which names the slot. A block that changed the file writes it to the slot the record does not name, then writes
 * the record; a crash before the record leaves the old slot whole. Each snapshot keeps its own bytes. A block that
 * changes no byte writes nothing to disk: its state joins the window, and the record keeps the height of the last
 * block that changed the file, which a start reports; the module then gives again every block after it.
 */

import { join } from "node:path";
import { type HashMeter, sha256Hex } from "./hash.js";
import { type FileIo, readWhole, writeWhole } from "./io.js";
import {
  checkName,
  checkWhole,
  EMPTY_CONTENT_HASH,
  equalBytes,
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

/** Bytes written at an offset of a file changed in place. */
export interface FileEdit {
  /** Where the bytes go: within the file, or at its end to make it longer. */
  readonly offset: number;
  readonly bytes: Uint8Array;
}

/** The slot files of `name` in `dir`. */
const slotPaths = (dir: string, name: string): readonly [string, string] => [join(dir, `${name}.0`), join(dir, `${name}.1`)];

export class InPlaceFile implements PublicFile {
  readonly name: string;
  readonly kind = "in-place" as const;
  readonly contentType: string;
  /** Bytes `start` to `end` of the current state, taken when it is called; a property, so it may be passed alone. */
  readonly read = (start: number, end: number): Promise<Uint8Array> => this.snapshot().read(start, end);
  readonly #dir: string;
  readonly #io: FileIo;
  readonly #meter: HashMeter | undefined;
  readonly #slots: readonly [string, string];
  readonly #guard: WriteGuard;
  readonly #window: FileWindow;
  #height: number | undefined;
  /** The current state's bytes; never changed, replaced by a block that changes the file. */
  #bytes: Uint8Array;
  #slot: 0 | 1;
  #contentHash: string;

  private constructor(
    dir: string,
    name: string,
    io: FileIo,
    contentType: string,
    meter: HashMeter | undefined,
    window: FileWindow,
    state: { height: number | undefined; bytes: Uint8Array; slot: 0 | 1; contentHash: string },
  ) {
    this.name = name;
    this.contentType = contentType;
    this.#dir = dir;
    this.#io = io;
    this.#meter = meter;
    this.#slots = slotPaths(dir, name);
    this.#guard = new WriteGuard(name);
    this.#window = window;
    this.#height = state.height;
    this.#bytes = state.bytes;
    this.#slot = state.slot;
    this.#contentHash = state.contentHash;
  }

  /**
   * The file `name` in `dir`, created empty when none of its files is there. A slot shorter or longer than the
   * record says, or bytes not hashing to its content hash, are refused.
   */
  static async open(dir: string, name: string, options: PublicFileOptions = {}): Promise<InPlaceFile> {
    checkName(name);
    const { io, contentType, meter, windowHeights } = resolveOptions(options);
    await io.mkdir(dir);
    const slots = slotPaths(dir, name);
    const initial = { format: RECORD_FORMAT, kind: "in-place", height: null, size: 0, contentHash: EMPTY_CONTENT_HASH, slot: 0 } as const;
    const record = await openRecord(io, dir, name, initial, slots);
    const slot = record.slot as 0 | 1;
    const length = await io.size(slots[slot]);
    if ((length ?? 0) < record.size) throw new PublicFileError("short", `the public file ${name} has ${length ?? 0} bytes, fewer than the ${record.size} of its record`);
    if (length !== undefined && length > record.size) throw new PublicFileError("damaged", `the public file ${name}, written whole, has ${length} bytes, not the ${record.size} of its record`);
    const bytes = record.size === 0 ? new Uint8Array(0) : await readWhole(io, slots[slot], record.size);
    if (sha256Hex(bytes, meter) !== record.contentHash) throw new PublicFileError("damaged", `the public file ${name}'s bytes do not hash to its record's content hash`);
    const window = new FileWindow(windowHeights);
    if (record.height !== null) window.push({ height: record.height, size: record.size, contentHash: record.contentHash });
    return new InPlaceFile(dir, name, io, contentType, meter, window, { height: record.height ?? undefined, bytes, slot, contentHash: record.contentHash });
  }

  get height(): number | undefined {
    return this.#height;
  }

  get size(): number {
    return this.#bytes.byteLength;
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
   * Applies `edits` in order and publishes the file at `height`. An edit starts within the file or at its end, never
   * past it. A block whose edits change no byte (or that has none) keeps the content hash, and hashes and writes
   * nothing.
   */
  async write(height: number, edits: readonly FileEdit[]): Promise<FileState> {
    this.#guard.check(height, this.#height);
    if (!Array.isArray(edits)) throw new TypeError("a block's edits are an array");
    let next = this.#bytes;
    for (const edit of edits) {
      const offset = checkWhole(edit?.offset, "an edit's offset");
      const bytes = ownBytes(edit.bytes, "an edit's bytes");
      if (offset > next.byteLength) throw new RangeError(`an edit at ${offset} is past the end of the public file ${this.name}, ${next.byteLength} bytes`);
      if (next === this.#bytes || offset + bytes.byteLength > next.byteLength) {
        const grown = new Uint8Array(Math.max(next.byteLength, offset + bytes.byteLength));
        grown.set(next);
        next = grown;
      }
      next.set(bytes, offset);
    }
    const changed = !equalBytes(next, this.#bytes);
    return this.#guard.run(async () => {
      let { contentHash, slot } = { contentHash: this.#contentHash, slot: this.#slot };
      if (changed) {
        contentHash = sha256Hex(next, this.#meter);
        slot = this.#slot === 0 ? 1 : 0;
        await writeWhole(this.#io, this.#slots[slot], next);
      }
      const state: FileState = Object.freeze({ height, size: next.byteLength, contentHash });
      if (changed) await writeRecord(this.#io, this.#dir, this.name, { format: RECORD_FORMAT, kind: this.kind, ...state, slot });
      if (changed) this.#bytes = next;
      this.#height = height;
      this.#slot = slot;
      this.#contentHash = contentHash;
      this.#window.push(state);
      return state;
    });
  }

  snapshot(): FileSnapshot {
    return this.#snapshotAs(this.#height);
  }

  /** Any height of the window whose bytes are the current ones (its content hash is the current one): older bytes are not kept. */
  snapshotAt(height: number): FileSnapshot | undefined {
    return this.#window.at(height)?.contentHash === this.#contentHash ? this.#snapshotAs(height) : undefined;
  }

  /** The current bytes, as the state of `height`. */
  #snapshotAs(height: number | undefined): FileSnapshot {
    const bytes = this.#bytes;
    return snapshotOf(this.contentType, height, bytes.byteLength, this.#contentHash, this.#guard, async (start, end) => bytes.slice(start, end));
  }

  async close(): Promise<void> {
    await this.#guard.close();
  }
}
