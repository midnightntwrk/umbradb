/**
 * The window of heights a follower answers: every height published since it started, up to the last `heights` (20
 * by default: the latest and the 19 before it). A height older than the window, or newer than the latest, is
 * `HeightLeft`.
 *
 * In memory, whatever the window's length: the current tables, and for each height of the window what a past answer
 * needs of it, per layout of a name:
 *
 * - **the cells each height wrote**, each with its value before (the add-on gives them when a block is prepared): a
 *   cell of a record appended replaced a zero, one rewritten in place its earlier value. For a height g, the cells
 *   written after g are merged, each once with its value after g's publication, the earliest kept;
 * - **the blocks each height replaced** (a serve hands them back): the replaced block's masks and its compiled state,
 *   valid from the height it was compiled at to the height before its replacement. The state is written to a file of
 *   the window's folder after the publication, and stays loaded while a height of the latest `loadedHeights` (3 by
 *   default) needs it. An answer at an older height reads the file, and the state read stays loaded until the next
 *   publication, so the calls made at that height meanwhile read no file. The loaded states never pass a byte budget:
 *   the least recently used (stored or answered with) are unloaded first;
 * - **the blocks served and the records held before each height**, so the shape at g is known.
 *
 * An answer at g < latest: the first pass over the current cells of the blocks served at g, the cells written since
 * taken back, each block that changed since packed with its state of g, the others with the current one: the answer a
 * table built whole at g gives. After a rebuild or a split, the old layout is kept whole, frozen at its last height,
 * until that height leaves the window.
 *
 * At a publication with the window full the oldest height leaves: its cells, the replaced blocks no longer valid at
 * any height of the window (released, their files removed) and an old layout whose last height left (released).
 */

import type { EnginePastBlock } from "./engine.js";

/** The heights a window holds unless told otherwise: the latest and the 19 before it. */
export const DEFAULT_WINDOW_HEIGHTS = 20;

/**
 * The latest heights whose replaced blocks' compiled states stay loaded unless told otherwise: the latest, which needs
 * none, and the 2 before it.
 */
export const DEFAULT_LOADED_HEIGHTS = 3;

/**
 * The most bytes of replaced blocks' compiled states loaded, per follower, unless told otherwise: 512 MiB, about 15
 * blocks of 33.6 MB. It is reached when answers at many older heights read their files between two publications.
 */
export const DEFAULT_LOADED_BYTES = 512 * 2 ** 20;

/** The extension of a replaced block's file. Only files of it are removed from the window's folder. */
export const PAST_FILE_EXTENSION = ".past";

/**
 * The folder of the replaced blocks' files, as the follower uses it. A seam, so that the follower reaches no Node
 * built-in: `windowFolder(path)` (`src/private-sync/tables/window-folder.ts`) is the one over Node's file system.
 */
export interface WindowFolder {
  /** The path of the file `name` of the folder, which the engine writes and reads. */
  path(name: string): string;
  /** Makes the folder if absent, and removes every file of {@link PAST_FILE_EXTENSION} in it; nothing else. */
  clear(): Promise<void>;
  /** As `clear`, now: at the follower's close. */
  clearNow(): void;
  /** Removes the file `name`; an absent file is no failure. */
  remove(name: string): Promise<void>;
}

/** A follower's window. */
export interface WindowOptions {
  /**
   * The folder of the replaced blocks' files, the follower's own: one folder a follower. Its `*.past` files are
   * removed when the follower starts and when it closes, so nothing of an earlier process is read; nothing else in it
   * is touched.
   */
  readonly folder: WindowFolder;
  /** The heights answered: the latest and the ones before it. {@link DEFAULT_WINDOW_HEIGHTS} by default. */
  readonly heights?: number;
  /**
   * The latest heights whose replaced blocks' states stay loaded, the latest one counted: 1 keeps none, and the window's
   * length or more keeps every height's. {@link DEFAULT_LOADED_HEIGHTS} by default. No answer depends on it.
   */
  readonly loadedHeights?: number;
  /** The most bytes of replaced blocks' states loaded. {@link DEFAULT_LOADED_BYTES} by default. */
  readonly loadedBytes?: number;
}

/** The window of a follower that started at `first`, at `latest`: its oldest height, and its latest. */
export function windowOf(first: number, latest: number, heights: number): { readonly oldest: number; readonly latest: number } {
  return { oldest: Math.max(first, latest - heights + 1), latest };
}

/** A block a publication replaced, kept while a height of the window was served by it. */
export interface ReplacedBlock {
  readonly name: string;
  /** The number of the layout (in its name) whose table served it. */
  readonly layout: number;
  readonly table: number;
  readonly block: number;
  /** The heights it was served at: from the height it was compiled at to the height before its replacement. */
  readonly from: number;
  readonly to: number;
  readonly masks: Uint8Array;
  readonly state: EnginePastBlock;
  /** Its file's name in the window's folder, once its store started. */
  file?: string;
  /** Bytes of its file, once written. */
  fileBytes: number;
  /** Whether its state is counted among the loaded ones. */
  counted: boolean;
  /** Whether its store is running. */
  storing: boolean;
  /** Set when it left the window: released, its file removed (or removed when its store ends). */
  left: boolean;
}

/** The cells a height wrote into one table, each with its value before: three columns. */
interface WrittenCells {
  readonly rows: number[];
  readonly cols: number[];
  readonly before: number[];
}

/** What one height changed in a layout. */
interface HeightRecord {
  readonly height: number;
  /** Blocks each table served before it, at the height before. */
  readonly servedBefore: number;
  /** Records or leaves held before it. */
  readonly countBefore: number;
  /** Per table, the cells written into blocks served before it, each with its value before. */
  readonly cells: Map<number, WrittenCells>;
  readonly replaced: ReplacedBlock[];
}

/** What an answer at a past height of a table needs. */
export interface PastPlan {
  /** Blocks served then. */
  readonly blocks: number;
  /** For each of them that changed since, the replaced block valid then, by block. */
  readonly states: ReadonlyMap<number, ReplacedBlock>;
  /** The cells written since into those blocks, each once, with its value then. */
  readonly rows: Uint32Array;
  readonly cols: Uint32Array;
  readonly before: Uint16Array;
}

/** The heights of one layout of a name and what each changed, from its first height to the latest or its last. */
export class LayoutHistory {
  /** The first height the layout served (its start, or the height it was switched to). */
  readonly first: number;
  /** Set once another layout replaced it: the last height it served. */
  last: number | undefined;
  readonly #ring: number;
  readonly #records: HeightRecord[] = [];

  constructor(first: number, ring: number) {
    this.first = first;
    this.#ring = ring;
  }

  /** Starts the record of height `height`, published on the layout's blocks of `servedBefore` and `countBefore` items. */
  begin(height: number, servedBefore: number, countBefore: number): HeightRecord {
    const last = this.#records.at(-1);
    if (height <= this.first || (last !== undefined && height <= last.height)) throw new RangeError(`height ${height} is not after the layout's last`);
    const record: HeightRecord = { height, servedBefore, countBefore, cells: new Map(), replaced: [] };
    this.#records.push(record);
    return record;
  }

  /** Adds the cells a run wrote into table `table` from column `col` along `row`, with the values they replaced. */
  static written(record: HeightRecord, table: number, row: number, col: number, before: Uint16Array): void {
    let cells = record.cells.get(table);
    if (cells === undefined) record.cells.set(table, (cells = { rows: [], cols: [], before: [] }));
    for (let i = 0; i < before.length; i++) {
      cells.rows.push(row);
      cells.cols.push(col + i);
      cells.before.push(before[i]!);
    }
  }

  /** The first record after `g`, or `undefined` when g is the layout's latest height. */
  #after(g: number): HeightRecord | undefined {
    return this.#records.find((r) => r.height > g);
  }

  /** Blocks each table served at `g`; `current` when g is the layout's latest height. */
  servedAt(g: number, current: number): number {
    return this.#after(g)?.servedBefore ?? current;
  }

  /** Items held at `g`; `current` when g is the layout's latest height. */
  countAt(g: number, current: number): number {
    return this.#after(g)?.countBefore ?? current;
  }

  /** The replaced block of table `table`'s block `block` valid at `g`, if the block changed since. */
  replacedAt(table: number, block: number, g: number): ReplacedBlock | undefined {
    for (const r of this.#records) {
      if (r.height <= g) continue;
      const found = r.replaced.find((p) => p.table === table && p.block === block);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /** What an answer of table `table` at `g` needs, the layout serving `current` blocks now. */
  planAt(table: number, g: number, current: number): PastPlan {
    const blocks = this.servedAt(g, current);
    const limit = blocks * this.#ring;
    const seen = new Set<number>();
    const rows: number[] = [];
    const cols: number[] = [];
    const before: number[] = [];
    const states = new Map<number, ReplacedBlock>();
    for (const r of this.#records) {
      if (r.height <= g) continue;
      const cells = r.cells.get(table);
      if (cells !== undefined) {
        for (let i = 0; i < cells.cols.length; i++) {
          const col = cells.cols[i]!;
          if (col >= limit) continue;
          // Rows are below 2^16 and columns below 2^30: the key is exact.
          const key = col * 65_536 + cells.rows[i]!;
          if (seen.has(key)) continue;
          seen.add(key);
          rows.push(cells.rows[i]!);
          cols.push(col);
          before.push(cells.before[i]!);
        }
      }
      for (const p of r.replaced) if (p.table === table && p.block < blocks && !states.has(p.block)) states.set(p.block, p);
    }
    return { blocks, states, rows: Uint32Array.from(rows), cols: Uint32Array.from(cols), before: Uint16Array.from(before) };
  }

  /** Drops the records of heights up to `oldest` (no height of the window needs them) and returns their replaced blocks. */
  leave(oldest: number): ReplacedBlock[] {
    const left: ReplacedBlock[] = [];
    while (this.#records.length > 0 && this.#records[0]!.height <= oldest) left.push(...this.#records.shift()!.replaced);
    return left;
  }

  /** The replaced blocks of the latest record, if it is of `height`. */
  replacedAtHeight(height: number): readonly ReplacedBlock[] {
    const last = this.#records.at(-1);
    return last?.height === height ? last.replaced : [];
  }

  /** The heights kept: those after the oldest of the window that this layout served. */
  get heights(): number {
    return this.#records.length;
  }

  /** Every replaced block kept. */
  replaced(): ReplacedBlock[] {
    return this.#records.flatMap((r) => r.replaced);
  }

  /** Cells kept for the take-back, per table. */
  cellsKept(tables: number): number[] {
    const counts = new Array<number>(tables).fill(0);
    for (const r of this.#records) for (const [t, c] of r.cells) counts[t] = (counts[t] ?? 0) + c.cols.length;
    return counts;
  }
}

/**
 * The replaced blocks' files and the loaded states of one follower. A replaced block's state is written to the folder
 * after its publication; it stays loaded until a publication after which none of the latest `loadedHeights` needs it.
 * A state an answer read from its file, which the engine keeps loaded, is counted again and stays until the next
 * publication. Past the budget, the least recently used states (stored or answered with) are unloaded. A block that
 * left is released and its file removed (once its store has ended, if it was running).
 */
export class PastFiles {
  readonly folder: WindowFolder;
  readonly loadedHeights: number;
  readonly budget: number;
  readonly #tell: (error: unknown) => void;
  /** The oldest height whose states stay loaded: {@link PastFiles.published} moves it. */
  #loadedFrom = 0;
  /** Blocks whose state is loaded and counted, the least recently stored or answered with first. */
  readonly #loaded: ReplacedBlock[] = [];
  #loadedBytes = 0;
  /** Blocks with a file, by its name. */
  readonly #files = new Map<string, ReplacedBlock>();
  #closed = false;

  constructor(folder: WindowFolder, loadedHeights: number, budget: number, tell: (error: unknown) => void) {
    this.folder = folder;
    this.loadedHeights = loadedHeights;
    this.budget = budget;
    this.#tell = tell;
  }

  /** Makes the folder, and removes the files an earlier process left in it. */
  async open(): Promise<void> {
    await this.folder.clear();
  }

  /** Stores and removals running. */
  readonly #running = new Set<Promise<unknown>>();

  /** Waits for the stores and the removals of files running to end. */
  async settled(): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled([...this.#running]);
  }

  #track(work: Promise<unknown>): void {
    this.#running.add(work);
    void work.finally(() => this.#running.delete(work));
  }

  /**
   * After `height` is published: unloads every stored state that none of the latest `loadedHeights` needs, counted or
   * not. An answer that is still running, or that failed while a file was being read, leaves a state loaded that
   * {@link PastFiles.used} did not count. A block still being stored is looked at when its store ends. Never throws.
   */
  published(height: number): void {
    this.#loadedFrom = height - this.loadedHeights + 1;
    for (const block of this.#files.values()) if (!block.storing && block.to < this.#loadedFrom) this.#unload(block);
  }

  /**
   * Writes a replaced block's state to its file, off the JavaScript thread. It stays loaded while one of the latest
   * `loadedHeights` needs it, within the budget.
   */
  keep(block: ReplacedBlock): void {
    if (this.#closed || block.left || block.file !== undefined) return;
    const file = `${block.name}.${block.layout}.${block.table}.${block.block}.${block.from}-${block.to}${PAST_FILE_EXTENSION}`;
    block.file = file;
    block.storing = true;
    this.#files.set(file, block);
    const storing = block.state.store(this.folder.path(file), labelOf(block)).then(
      (written) => {
        block.storing = false;
        if (block.left || this.#closed) {
          // Ended after the close too: the file it wrote is removed, which the close's clearing could not see.
          this.#remove(block, true);
          return;
        }
        try {
          block.fileBytes = Number((written as { bytes?: unknown } | null)?.bytes ?? 0);
          const bytes = block.state.info().bytes;
          block.counted = true;
          this.#loaded.push(block);
          this.#loadedBytes += bytes;
          // A publication may have passed its heights while it was stored.
          if (block.to < this.#loadedFrom) this.#unload(block);
          this.#fit();
        } catch (error) {
          this.#tell(error);
        }
      },
      (error: unknown) => {
        // Not stored: the block stays whole in memory and answers from there; a file begun is removed.
        block.storing = false;
        this.#remove(block, true);
        if (!block.left && !this.#closed) this.#tell(error);
      },
    );
    this.#track(storing);
  }

  /**
   * After an answer with `blocks`' states, ended or failed: each stored one becomes the most recently used, and one
   * the answer read from its file, which the engine keeps loaded, is counted again, until the next publication; then the
   * loaded ones are fitted to the budget. Never throws.
   */
  used(blocks: Iterable<ReplacedBlock>): void {
    if (this.#closed) return;
    for (const block of blocks) {
      if (block.left || block.storing || block.file === undefined) continue;
      try {
        if (block.counted) {
          const at = this.#loaded.indexOf(block);
          if (at >= 0) this.#loaded.splice(at, 1);
          this.#loaded.push(block);
          continue;
        }
        const info = block.state.info();
        if (!info.loaded) continue;
        block.counted = true;
        this.#loaded.push(block);
        this.#loadedBytes += info.bytes;
      } catch (error) {
        this.#tell(error);
      }
    }
    this.#fit();
  }

  /** Unloads the least recently used states until the loaded ones fit the budget. */
  #fit(): void {
    while (this.#loadedBytes > this.budget && this.#loaded.length > 0) this.#unload(this.#loaded[0]!);
  }

  /** Unloads a stored state, if it is loaded, counted or not. An answer that took it keeps it until it ends. */
  #unload(block: ReplacedBlock): void {
    const at = this.#loaded.indexOf(block);
    if (at >= 0) this.#loaded.splice(at, 1);
    block.counted = false;
    try {
      const bytes = at >= 0 ? block.state.info().bytes : 0;
      block.state.unload();
      this.#loadedBytes -= bytes;
    } catch (error) {
      this.#tell(error);
    }
  }

  /** A replaced block that left the window: released, and its file removed. */
  leave(block: ReplacedBlock): void {
    if (block.left) return;
    block.left = true;
    if (block.counted) {
      block.counted = false;
      const at = this.#loaded.indexOf(block);
      if (at >= 0) this.#loaded.splice(at, 1);
      try {
        this.#loadedBytes = Math.max(0, this.#loadedBytes - block.state.info().bytes);
      } catch {
        // Released already.
      }
    }
    block.state.release();
    // A store still running removes its file when it ends.
    if (!block.storing) this.#remove(block);
  }

  /**
   * Removes a block's file, if it has one. After the close, which removed the files written by then, only a file a
   * store wrote after it (`late`) is removed; a failure to remove it is not told.
   */
  #remove(block: ReplacedBlock, late = false): void {
    const file = block.file;
    if (file === undefined) return;
    this.#files.delete(file);
    block.file = undefined;
    block.fileBytes = 0;
    if (this.#closed && !late) return;
    this.#track(
      this.folder.remove(file).catch((error: unknown) => {
        if (!this.#closed) this.#tell(error);
      }),
    );
  }

  /** The loaded states' bytes, and the files' count and bytes. */
  report(): { readonly loadedBytes: number; readonly files: number; readonly fileBytes: number } {
    let fileBytes = 0;
    for (const b of this.#files.values()) fileBytes += b.fileBytes;
    return { loadedBytes: this.#loadedBytes, files: this.#files.size, fileBytes };
  }

  /**
   * Removes every file of the folder, now; a store still running removes its file when it ends (`settled()` waits for
   * that), so no file of this follower outlives it, even when a follower started in the same folder meanwhile.
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.folder.clearNow();
    } catch (error) {
      this.#tell(error);
    }
    this.#files.clear();
    this.#loaded.length = 0;
    this.#loadedBytes = 0;
  }
}

/** The label a replaced block's state is stored under: its name, layout, table, block and heights. */
export function labelOf(block: Pick<ReplacedBlock, "name" | "layout" | "table" | "block" | "from" | "to">): string {
  return `${block.name}/${block.layout}/${block.table}/${block.block}/${block.from}-${block.to}`;
}
