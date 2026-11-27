/**
 * A sync module's date map, `file/date-map` (`../files/date-map.ts` has its format and writer): the sync module's own
 * file, in its folder's `date-map/`, written while both of its columns' names are present.
 *
 * - **Only a day's first block writes.** The writer appends a pair at the first block on or after each day's start
 *   and nothing at the others, so the module gives it those blocks alone: their counters are the entries of each
 *   column's file before the block, which the column's owner gives (`BuilderStarted.entriesBefore`). Every other block
 *   publishes the file's state unchanged.
 * - **At a start** the file is opened (a crash's tail cut back by its record), the writer resumed from its bytes, and
 *   each day's first block after the file's last one up to the start's height found by a search over the stored blocks'
 *   times, then given. A new file starts at the files' first block, whose time is T0: the genesis for `mod-shielded`,
 *   the first block of the ledger era for `mod-dust` (its first pair then 0 and 0).
 * - **A block's time** is whole seconds since 1970, rounded down. Block times never go back, so a day's first block is
 *   found by halving the heights between the last block given and the start.
 */

import { AppendOnlyFile, DateMapWriter, DAY_SECONDS, type DateMapCounters, type FileState, type PublicFileOptions } from "../files/index.js";
import type { RowRead } from "./builder.js";

/** What the date map reads of the chain and of its columns' owners. */
export interface DateMapSources {
  /** Block `height`'s time, whole seconds since 1970, rounded down. */
  time(height: number, read: RowRead): Promise<number>;
  /** The entries of each column's file before block `height`, in the pairs' order. */
  counters(height: number, read: RowRead): Promise<DateMapCounters>;
}

/** The sync module's date map (see the module comment). */
export class ModuleDateMap {
  readonly file: AppendOnlyFile;
  /** The block the map begins at: its time is T0. */
  readonly first: number;
  #writer: DateMapWriter;

  private constructor(file: AppendOnlyFile, writer: DateMapWriter, first: number) {
    this.file = file;
    this.#writer = writer;
    this.first = first;
  }

  /**
   * Opens the date map in `dir`, resuming its writer from the bytes its record covers. A new map begins at block
   * `first` (the genesis by default).
   */
  static async open(dir: string, options: PublicFileOptions = {}, first = 0): Promise<ModuleDateMap> {
    if (!Number.isSafeInteger(first) || first < 0) throw new RangeError(`a date map's first block is a whole number, got ${first}`);
    const file = await AppendOnlyFile.open(dir, "date-map", options);
    try {
      return new ModuleDateMap(file, DateMapWriter.resume(await file.read(0, file.size)), first);
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  /** The days written: the manifest's `entries`. */
  get days(): number {
    return this.#writer.days;
  }

  /**
   * Brings the file to `height`: every day's first block after the file's height, up to `height`, given in order, then
   * the file's state at `height`. A file at `height` already is left as it is.
   */
  async catchUp(height: number, sources: DateMapSources, read: RowRead): Promise<FileState | undefined> {
    let from = this.file.height === undefined ? this.first : this.file.height + 1;
    if (from > height) return this.file.stateAt(height);
    if (this.#writer.t0 === undefined) {
      await this.#give(this.first, await sources.time(this.first, read), sources, read);
      from = this.first + 1;
    }
    for (;;) {
      const t0 = this.#writer.t0!;
      const next = t0 + DAY_SECONDS * this.#writer.days;
      const first = await firstAtOrAfter(from, height, next, (h) => sources.time(h, read));
      if (first === undefined) break;
      await this.#give(first.height, first.time, sources, read);
      from = first.height + 1;
    }
    if (this.file.height === undefined || this.file.height < height) await this.file.append(height, new Uint8Array(0));
    return this.file.stateAt(height);
  }

  /** Block `height`, after every block before it: a pair when it is a day's first block, else the state unchanged. */
  async block(height: number, time: number, sources: DateMapSources, read: RowRead): Promise<FileState> {
    if (this.file.height !== undefined && this.file.height >= height) {
      const state = this.file.stateAt(height);
      if (state === undefined) throw new Error(`the date map holds height ${this.file.height}, past ${height}, and no state of ${height}`);
      return state;
    }
    const t0 = this.#writer.t0;
    if (t0 === undefined || time >= t0 + DAY_SECONDS * this.#writer.days) {
      await this.#give(height, time, sources, read);
    } else {
      await this.file.append(height, new Uint8Array(0));
    }
    return this.file.stateAt(height)!;
  }

  async #give(height: number, time: number, sources: DateMapSources, read: RowRead): Promise<void> {
    const step = this.#writer.block(time, await sources.counters(height, read));
    await this.file.append(height, step.bytes);
    step.commit();
  }

  async close(): Promise<void> {
    await this.file.close();
  }
}

/**
 * The first height in [from, to] whose time is at or after `at`, with its time, or undefined when none is: block
 * times never go back, so the heights are halved.
 */
export async function firstAtOrAfter(
  from: number,
  to: number,
  at: number,
  time: (height: number) => Promise<number>,
): Promise<{ readonly height: number; readonly time: number } | undefined> {
  if (from > to) return undefined;
  const last = await time(to);
  if (last < at) return undefined;
  let low = from;
  let high = to;
  let found = { height: to, time: last };
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const t = await time(middle);
    if (t >= at) {
      found = { height: middle, time: t };
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  // `high` only ever moves to a height found, so the search ends on it.
  return found;
}
