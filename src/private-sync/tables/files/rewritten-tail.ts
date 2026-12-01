/**
 * A public file whose tail is rewritten back to a stable mark: `spends`, whose full chunks never change while the
 * last chunk, still filling, is rewritten as entries arrive. The file is a stable part up to the mark and a tail
 * replaced whole at each block; the mark only moves forward, when the tail's chunk closes.
 *
 * A block gives the bytes from the current mark to the new end, and the new mark: the bytes up to it join the stable
 * part, the rest is the new tail. The hash state is kept at the mark and finished over the tail, so a block costs a
 * hash of the bytes from the old mark only.
 *
 * On disk: the stable part as `<name>` (only ever appended to), the tail in one of two slot files, `<name>.tail-0`
 * and `<name>.tail-1`, and the record `<name>.json`, which names the slot. A block appends to the stable part, writes
 * the tail to the slot the record does not name, then writes the record; a crash before the record leaves the old
 * slot whole. The tail is also kept in memory, with each snapshot, so a snapshot's bytes never change. A block that
 * leaves the mark and the tail as they were writes nothing to disk: its state joins the window, and the record keeps
 * the height of the last block that changed the file, which a start reports; the module then gives again every block
 * after it.
 */

import { join } from "node:path";
import { hashFileRange, Sha256 } from "./hash.js";
import { type FileIo, type OpenFile, readWhole, writeWhole } from "./io.js";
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

/** The slot files of `name` in `dir`. */
const slotPaths = (dir: string, name: string): readonly [string, string] => [join(dir, `${name}.tail-0`), join(dir, `${name}.tail-1`)];

export class RewrittenTailFile implements PublicFile {
  readonly name: string;
  readonly kind = "rewritten-tail" as const;
  readonly contentType: string;
  /** Bytes `start` to `end` of the current state, taken when it is called; a property, so it may be passed alone. */
  readonly read = (start: number, end: number): Promise<Uint8Array> => this.snapshot().read(start, end);
  readonly #dir: string;
  readonly #io: FileIo;
  readonly #stable: OpenFile;
  readonly #slots: readonly [string, string];
  readonly #guard: WriteGuard;
  readonly #window: FileWindow;
  #height: number | undefined;
  #mark: number;
  #tail: Uint8Array;
  #slot: 0 | 1;
  #contentHash: string;
  /** The hash state at the mark. */
  #stableHash: Sha256;

  private constructor(
    dir: string,
    name: string,
    io: FileIo,
    contentType: string,
    stable: OpenFile,
    window: FileWindow,
    state: { height: number | undefined; mark: number; tail: Uint8Array; slot: 0 | 1; contentHash: string; stableHash: Sha256 },
  ) {
    this.name = name;
    this.contentType = contentType;
    this.#dir = dir;
    this.#io = io;
    this.#stable = stable;
    this.#slots = slotPaths(dir, name);
    this.#guard = new WriteGuard(name);
    this.#window = window;
    this.#height = state.height;
    this.#mark = state.mark;
    this.#tail = state.tail;
    this.#slot = state.slot;
    this.#contentHash = state.contentHash;
    this.#stableHash = state.stableHash;
  }

  /**
   * The file `name` in `dir`, created empty when none of its files is there. A stable part longer than the record's
   * mark (a write that failed before its record) is cut back once the bytes hash to its content hash; a stable part or
   * a tail shorter than the record, a tail longer than it, or bytes not hashing to its content hash, are refused, and
   * nothing is cut.
   */
  static async open(dir: string, name: string, options: PublicFileOptions = {}): Promise<RewrittenTailFile> {
    checkName(name);
    const { io, contentType, meter, windowHeights } = resolveOptions(options);
    await io.mkdir(dir);
    const path = join(dir, name);
    const slots = slotPaths(dir, name);
    const initial = { format: RECORD_FORMAT, kind: "rewritten-tail", height: null, size: 0, contentHash: EMPTY_CONTENT_HASH, mark: 0, slot: 0 } as const;
    const record = await openRecord(io, dir, name, initial, [path, ...slots]);
    const mark = record.mark as number;
    const slot = record.slot as 0 | 1;
    const length = (await io.size(path)) ?? 0;
    if (length < mark) throw new PublicFileError("short", `the public file ${name}'s stable part has ${length} bytes, fewer than its record's mark ${mark}`);
    const tailLength = record.size - mark;
    const slotLength = await io.size(slots[slot]);
    if ((slotLength ?? 0) < tailLength) throw new PublicFileError("short", `the public file ${name}'s tail has ${slotLength ?? 0} bytes, fewer than the ${tailLength} of its record`);
    if (slotLength !== undefined && slotLength > tailLength) throw new PublicFileError("damaged", `the public file ${name}'s tail, written whole, has ${slotLength} bytes, not the ${tailLength} of its record`);
    const tail = tailLength === 0 ? new Uint8Array(0) : await readWhole(io, slots[slot], tailLength);
    const stable = await io.open(path, "update");
    try {
      const stableHash = await hashFileRange(Sha256.empty(meter), stable, 0, mark);
      const contentHash = stableHash.copy().update(tail).hex();
      if (contentHash !== record.contentHash) throw new PublicFileError("damaged", `the public file ${name}'s bytes do not hash to its record's content hash`);
      if (length > mark) {
        await stable.truncate(mark);
        await stable.sync();
      }
      const window = new FileWindow(windowHeights);
      if (record.height !== null) window.push({ height: record.height, size: record.size, contentHash });
      return new RewrittenTailFile(dir, name, io, contentType, stable, window, { height: record.height ?? undefined, mark, tail, slot, contentHash, stableHash });
    } catch (error) {
      await stable.close();
      throw error;
    }
  }

  get height(): number | undefined {
    return this.#height;
  }

  get size(): number {
    return this.#mark + this.#tail.byteLength;
  }

  get contentHash(): string {
    return this.#contentHash;
  }

  /** Where the stable part ends: the bytes before it never change. */
  get mark(): number {
    return this.#mark;
  }

  get states(): readonly FileState[] {
    return this.#window.states;
  }

  stateAt(height: number): FileState | undefined {
    return this.#window.at(height);
  }

  /**
   * Publishes the file at `height` as the stable part up to the current mark followed by `bytes`. `mark`, the new
   * mark, is between the current one and the new end (the current one by default): `bytes` up to it join the stable
   * part and never change again, the rest is the new tail. A mark before the current one is refused
   * (`mark-backwards`). A block that leaves the mark and the tail as they were hashes and writes nothing.
   */
  async rewriteTail(height: number, bytes: Uint8Array, mark: number = this.#mark): Promise<FileState> {
    this.#guard.check(height, this.#height);
    const written = ownBytes(bytes, "a tail");
    checkWhole(mark, "a mark");
    if (mark < this.#mark) throw new PublicFileError("mark-backwards", `the public file ${this.name}'s mark is ${this.#mark}: it does not move back to ${mark}`);
    const moved = mark - this.#mark;
    if (moved > written.byteLength) throw new RangeError(`the public file ${this.name}'s new mark ${mark} is past its new end ${this.#mark + written.byteLength}`);
    const closed = written.subarray(0, moved);
    const tail = written.slice(moved);
    return this.#guard.run(async () => {
      let { stableHash, contentHash, slot } = { stableHash: this.#stableHash, contentHash: this.#contentHash, slot: this.#slot };
      const changed = moved > 0 || !equalBytes(tail, this.#tail);
      if (changed) {
        if (moved > 0) stableHash = stableHash.copy().update(closed);
        contentHash = stableHash.copy().update(tail).hex();
        if (moved > 0) {
          await this.#stable.write(this.#mark, closed);
          await this.#stable.sync();
        }
        slot = this.#slot === 0 ? 1 : 0;
        await writeWhole(this.#io, this.#slots[slot], tail);
      }
      const state: FileState = Object.freeze({ height, size: mark + tail.byteLength, contentHash });
      if (changed) await writeRecord(this.#io, this.#dir, this.name, { format: RECORD_FORMAT, kind: this.kind, ...state, mark, slot });
      this.#stableHash = stableHash;
      this.#height = height;
      this.#mark = mark;
      this.#tail = tail;
      this.#slot = slot;
      this.#contentHash = contentHash;
      this.#window.push(state);
      return state;
    });
  }

  snapshot(): FileSnapshot {
    return this.#snapshotAs(this.#height);
  }

  /** Any height of the window whose bytes are the current ones (its content hash is the current one). */
  snapshotAt(height: number): FileSnapshot | undefined {
    return this.#window.at(height)?.contentHash === this.#contentHash ? this.#snapshotAs(height) : undefined;
  }

  async close(): Promise<void> {
    if (await this.#guard.close()) await this.#stable.close();
  }

  /** The current bytes, as the state of `height`. */
  #snapshotAs(height: number | undefined): FileSnapshot {
    const mark = this.#mark;
    const tail = this.#tail;
    return snapshotOf(this.contentType, height, mark + tail.byteLength, this.#contentHash, this.#guard, async (start, end) => {
      if (start >= mark) return tail.slice(start - mark, end - mark);
      const stable = await this.#stable.read(start, Math.min(end, mark) - start);
      if (end <= mark) return stable;
      const bytes = new Uint8Array(end - start);
      bytes.set(stable, 0);
      bytes.set(tail.subarray(0, end - mark), mark - start);
      return bytes;
    });
  }
}
