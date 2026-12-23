/**
 * A column block a serve replaced (`IpirSpServed.previous`), kept for the answers at the heights it served
 * (`IpirSpTable.answerPast`). It starts whole: its cells and its compiled state as they were served.
 * {@link IpirSpPastBlock.store} writes its compiled state to a file and keeps only that state in memory;
 * {@link IpirSpPastBlock.unload} lets the state go too: the next answer starts a read of the file, the answers that need
 * the state meanwhile share it, and the state read stays in memory (`info().loaded`). {@link IpirSpPastBlock.load}
 * reads a stored state back; {@link IpirSpPastBlock.release} frees it. The add-on knows nothing of heights or files'
 * names: the caller chooses the path and the label, and removes the file.
 */

import { addonError, IpirSpError } from "./errors.js";
import { plain } from "./table.js";

/** What a past block holds now. */
export interface IpirSpPastInfo {
  readonly block: number;
  readonly rows: number;
  /** Its cells and compiled state are in memory: it was not stored yet. */
  readonly whole: boolean;
  /** Its compiled state is in memory. */
  readonly loaded: boolean;
  /** It has a file: stored, or loaded from one. */
  readonly stored: boolean;
  /** Bytes it holds in memory: its cells and state while whole, its state once stored, none once unloaded. */
  readonly bytes: number;
  /** Times its file was read for answers: the answers that need it at once share one read. */
  readonly reads: number;
}

/** What a store or a load moved. */
export interface IpirSpPastFile {
  /** Bytes written or read: 33,587,488 a block of 2,048 columns under `ipir-sp-1`. */
  readonly bytes: number;
  readonly ms: number;
}

/** The add-on's functions of past blocks (`native/ipir-sp/node/src/lib.rs`). Internal. */
export interface PastModule {
  storePast(handle: number, path: string, label: string): Promise<IpirSpPastFile>;
  loadPast(handle: number, path: string, label: string): Promise<IpirSpPastFile>;
  unloadPast(handle: number): boolean;
  releasePast(handle: number): boolean;
  pastInfo(handle: number): IpirSpPastInfo | null;
  pastCount(): number;
}

/** Releases past blocks that were garbage-collected without `release()`. */
const unreleased = new FinalizationRegistry<{ module: PastModule; handle: number }>(({ module, handle }) => {
  try {
    module.releasePast(handle);
  } catch {
    // The block stays in the add-on until the process ends.
  }
});

/** A column block a serve replaced. */
export class IpirSpPastBlock {
  /** The block's index in its table. */
  readonly block: number;
  /** Its masks as they were served (no header). */
  readonly masks: Uint8Array;
  readonly #module: PastModule;
  #handle: number | undefined;

  /** Made by `IpirSpTable.serve`. */
  constructor(module: PastModule, handle: number, block: number, masks: Uint8Array) {
    this.#module = module;
    this.#handle = handle;
    this.block = block;
    this.masks = plain(masks);
    unreleased.register(this, { module, handle }, this);
  }

  /** Whether `release()` was called. */
  get released(): boolean {
    return this.#handle === undefined;
  }

  /** The add-on's handle; for `IpirSpTable.answerPast` only. */
  handle(): number {
    if (this.#handle === undefined) throw new IpirSpError("released", `the past block of block ${this.block} was released`);
    return this.#handle;
  }

  /**
   * Writes the block's compiled state to `path` (created or replaced) under `label`, off the JavaScript thread, and
   * keeps only that state in memory, the cells let go. The label names the table, the block and the heights the state
   * belongs to; {@link IpirSpPastBlock.load} reads it back only under the same label. Answers meanwhile use the block
   * as it is.
   */
  async store(path: string, label: string): Promise<IpirSpPastFile> {
    return this.#file(path, label, (handle) => this.#module.storePast(handle, path, label));
  }

  /**
   * Reads a state stored under `label` from `path`, off the JavaScript thread, and keeps it in memory as this block's.
   * Refused (kind `invalid`) when it is not a state of this block's rows and setup, was written under another label,
   * or is cut short or damaged; kind `failed` when the file cannot be read.
   */
  async load(path: string, label: string): Promise<IpirSpPastFile> {
    return this.#file(path, label, (handle) => this.#module.loadPast(handle, path, label));
  }

  async #file(path: string, label: string, body: (handle: number) => Promise<IpirSpPastFile>): Promise<IpirSpPastFile> {
    if (typeof path !== "string" || path.length === 0) throw new IpirSpError("invalid", "a past block's file is a path");
    if (typeof label !== "string" || label.length === 0) throw new IpirSpError("invalid", "a past block's label is a string, not empty");
    const handle = this.handle();
    try {
      return await body(handle);
    } catch (error) {
      throw addonError(error);
    }
  }

  /**
   * Lets the block's compiled state go from memory; the next answer reads its file and keeps the state read in memory
   * until it is unloaded again. Refused (kind `invalid`) for a block never stored. Returns whether anything was let go.
   */
  unload(): boolean {
    const handle = this.handle();
    try {
      return this.#module.unloadPast(handle);
    } catch (error) {
      throw addonError(error);
    }
  }

  info(): IpirSpPastInfo {
    const info = this.#module.pastInfo(this.handle());
    if (info === null) throw new IpirSpError("released", "the add-on holds this past block no more");
    return info;
  }

  /** Frees the block; an answer that took its state keeps it until it ends. Idempotent. Its file is the caller's. */
  release(): void {
    if (this.#handle === undefined) return;
    unreleased.unregister(this);
    this.#module.releasePast(this.#handle);
    this.#handle = undefined;
  }
}

/** For `IpirSpServed.previous`: the add-on's past blocks as objects. */
export function pastBlocks(module: PastModule, previous: readonly { handle: number; block: number; masks: Uint8Array }[]): IpirSpPastBlock[] {
  return previous.map((p) => new IpirSpPastBlock(module, p.handle, p.block, p.masks));
}

/** What `IpirSpTable.answerPast` answers with, beside the call. */
export interface IpirSpPastCall {
  /** The column blocks answered: those the table served at the height answered for. */
  readonly blocks: number;
  /** For each answered block that changed since, the past block it was served as then. */
  readonly states: readonly IpirSpPastBlock[];
  /** The cells written since, each once: their rows, their columns (the table's) and their values then. */
  readonly rows: Uint32Array;
  readonly cols: Uint32Array;
  readonly before: Uint16Array;
}
