import { createHash } from "node:crypto";

import type {
  EngineAnswers,
  EngineBuildInput,
  EngineBuilt,
  EngineMasks,
  EnginePool,
  EnginePrepared,
  EngineRun,
  EngineServed,
  EngineTable,
  EngineTableInfo,
  TableEngine,
} from "../../../../src/private-sync/tables/follow/index.js";
import { answerBytes, blockMasksBytes, type Profile, requestBytes } from "../../../../src/private-sync/tables/index.js";
import { filler, isStandInRequest, requestRow } from "../stand-in.js";

/**
 * A stand-in for the server's IPIR+SP add-on behind the follower's `TableEngine`, for the table layer's tests only.
 * It HIDES NOTHING: it keeps each block's cells in JavaScript, "compiles" a block by hashing its cells into masks of
 * the profile's length, and answers a stand-in request (`../stand-in.ts`, its row in the clear) with bytes drawn from
 * the cells of that row across the served blocks. So two tables with the same served cells give the same masks and
 * answers, and a test can compare every cell.
 *
 * It keeps the add-on's rules the follower relies on: arrays copied at the call, a preparation's cells taken at the
 * call, nothing put in place until `serve`, a serve all or none (a prepared block of another table, two of one block,
 * a block whose cells changed since, a block past the served ones that does not continue them), stale prepared blocks
 * dropped, an answer made with the blocks served when it is called and reporting its generation. Hooks let a test
 * slow a compile, a build or an answer down, or fail them.
 */

/** An error of a kind, as the add-on's layer gives them. */
export class StandInError extends Error {
  override readonly name = "StandInError";
  constructor(
    readonly kind: string,
    message: string,
  ) {
    super(`[${kind}] ${message}`);
  }
}

export interface StandInOptions {
  readonly profile: Profile;
  /** The backend every table reports: `cpu` by default. */
  readonly backend?: string;
  /** Awaited inside every compile (a preparation or a build's block); a throw or a rejection fails it. */
  readonly compileHook?: (at: { readonly table: number; readonly block: number }) => Promise<void> | void;
  /** Awaited before a build resolves; a throw or a rejection fails it. */
  readonly buildHook?: (at: { readonly table: number; readonly pool: EnginePool }) => Promise<void> | void;
  /** Awaited inside every answer, after the served blocks are taken. */
  readonly answerHook?: () => Promise<void> | void;
}

const sha = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

const bytesOf = (cells: Uint16Array): Uint8Array => new Uint8Array(cells.buffer, cells.byteOffset, cells.byteLength);

export class StandInEngine implements TableEngine {
  readonly profile: Profile;
  readonly options: StandInOptions;
  /** Every block compiled, in order: by a preparation or a build. */
  readonly compiles: { readonly table: number; readonly block: number; readonly by: "prepare" | "build" }[] = [];
  /** Every build, in order. */
  readonly builds: { readonly table: number; readonly pool: EnginePool; blocks: number }[] = [];
  readonly live = new Set<StandInTable>();
  #tables = 0;
  #prepared = 0;

  constructor(options: StandInOptions) {
    this.profile = options.profile;
    this.options = options;
  }

  /** Tables built and not released. */
  tableCount(): number {
    return this.live.size;
  }

  nextPrepared(): number {
    return ++this.#prepared;
  }

  masksOf(cells: Uint16Array | undefined): Uint8Array {
    return filler(`masks/${cells === undefined ? "zeros" : sha(bytesOf(cells))}`, blockMasksBytes(this.profile));
  }

  async build(input: EngineBuildInput): Promise<EngineBuilt> {
    const number = ++this.#tables;
    const blockCells = input.rows * this.profile.ring;
    const blocks: Uint16Array[] = [];
    const pool = input.pool ?? "build";
    const build = { table: number, pool, blocks: 0 };
    this.builds.push(build);
    for await (const part of input.blocks) {
      if (part.length === 0 || part.length % blockCells !== 0) throw new StandInError("invalid", `a part of ${part.length} cells is not whole blocks`);
      for (let at = 0; at < part.length; at += blockCells) blocks.push(part.slice(at, at + blockCells));
      build.blocks = blocks.length;
    }
    if (blocks.length > input.capacity) throw new StandInError("invalid", `${blocks.length} blocks for a capacity of ${input.capacity}`);
    for (let b = 0; b < blocks.length; b++) {
      await this.options.compileHook?.({ table: number, block: b });
      this.compiles.push({ table: number, block: b, by: "build" });
    }
    await this.options.buildHook?.({ table: number, pool });
    const table = new StandInTable(this, number, input.rows, input.capacity, blocks);
    this.live.add(table);
    return { table, blockMasks: blocks.map((c) => this.masksOf(c)), generation: 1, buildMs: 0 };
  }
}

interface Prepared {
  readonly block: number;
  readonly cells: Uint16Array;
  readonly base: number;
  readonly masks: Uint8Array;
}

export class StandInTable implements EngineTable {
  readonly rows: number;
  readonly capacity: number;
  readonly number: number;
  readonly #engine: StandInEngine;
  /** The served blocks' cells, and every block's version. */
  readonly #cells: (Uint16Array | undefined)[];
  readonly #masks: Uint8Array[];
  readonly #versions: number[];
  #served: number;
  #generation = 1;
  #released = false;
  readonly #prepared = new Map<number, Prepared>();
  #preparing = 0;

  constructor(engine: StandInEngine, number: number, rows: number, capacity: number, blocks: Uint16Array[]) {
    this.#engine = engine;
    this.number = number;
    this.rows = rows;
    this.capacity = capacity;
    this.#cells = Array.from({ length: capacity }, (_, b) => blocks[b]);
    this.#masks = blocks.map((c) => engine.masksOf(c));
    this.#versions = new Array<number>(capacity).fill(0);
    this.#served = blocks.length;
  }

  #live(): void {
    if (this.#released) throw new StandInError("released", "this stand-in table was released");
  }

  /** A served block's cells (zeros for one never written), for the tests' comparisons. */
  cellsOf(block: number): Uint16Array {
    return this.#cells[block] ?? new Uint16Array(this.rows * this.#engine.profile.ring);
  }

  get served(): number {
    return this.#served;
  }

  /** Prepared blocks not served or discarded yet. */
  get prepared(): number {
    return this.#prepared.size;
  }

  async prepareBlock(block: number, edits: { readonly runs?: readonly EngineRun[] } = {}): Promise<EnginePrepared> {
    this.#live();
    const ring = this.#engine.profile.ring;
    if (!Number.isSafeInteger(block) || block < 0 || block >= this.capacity) throw new StandInError("invalid", `no block ${block} of ${this.capacity}`);
    if (this.#prepared.size + this.#preparing >= this.capacity) throw new StandInError("invalid", "serve or discard one first");
    const runs = (edits.runs ?? []).map((r) => {
      if (r.row >= this.rows || r.col < block * ring || r.col + r.cells.length > (block + 1) * ring || r.cells.length === 0) {
        throw new StandInError("invalid", `a run at row ${r.row} from column ${r.col} is not inside block ${block}`);
      }
      return { row: r.row, col: r.col - block * ring, cells: r.cells.slice() };
    });
    const base = this.#versions[block]!;
    const from = this.#cells[block];
    this.#preparing++;
    try {
      await this.#engine.options.compileHook?.({ table: this.number, block });
      const cells = from === undefined ? new Uint16Array(this.rows * ring) : from.slice();
      for (const r of runs) for (let i = 0; i < r.cells.length; i++) cells[(r.col + i) * this.rows + r.row] = r.cells[i]!;
      this.#engine.compiles.push({ table: this.number, block, by: "prepare" });
      const id = this.#engine.nextPrepared();
      const masks = this.#engine.masksOf(cells);
      this.#prepared.set(id, { block, cells, base, masks });
      return { id, table: this.number, block, masks, hintsMs: 0, packingMs: 0, compileMs: 0 };
    } finally {
      this.#preparing--;
    }
  }

  serve(prepared: readonly EnginePrepared[]): EngineServed {
    this.#live();
    if (prepared.length === 0) throw new StandInError("invalid", "serve takes at least one prepared block");
    const chosen: [number, Prepared][] = [];
    for (const p of prepared) {
      const kept = this.#prepared.get(p.id);
      if (kept === undefined || p.table !== this.number) throw new StandInError("invalid", `this table has no prepared block ${p.id}`);
      if (chosen.some(([, c]) => c.block === kept.block)) throw new StandInError("invalid", `two prepared blocks of block ${kept.block}`);
      if (this.#versions[kept.block] !== kept.base) throw new StandInError("invalid", `block ${kept.block} changed since it was prepared`);
      chosen.push([p.id, kept]);
    }
    let served = this.#served;
    for (const [, c] of [...chosen].sort(([, a], [, b]) => a.block - b.block)) {
      if (c.block === served) served++;
      else if (c.block > served) throw new StandInError("invalid", `block ${c.block} cannot be served before block ${served}`);
    }
    for (const [id, c] of chosen) {
      this.#prepared.delete(id);
      this.#cells[c.block] = c.cells;
      this.#masks[c.block] = c.masks;
      this.#versions[c.block]!++;
    }
    for (const [id, c] of [...this.#prepared]) if (chosen.some(([, k]) => k.block === c.block)) this.#prepared.delete(id);
    this.#served = served;
    this.#generation++;
    return { blocks: served, generation: this.#generation };
  }

  discard(prepared: EnginePrepared): boolean {
    this.#live();
    return this.#prepared.delete(prepared.id);
  }

  async answer(call: Uint8Array): Promise<EngineAnswers> {
    this.#live();
    const profile = this.#engine.profile;
    const each = requestBytes(profile, this.rows);
    if (call.length === 0 || call.length % each !== 0 || call.length / each > profile.callRequests) {
      throw new StandInError("refused", `a call of ${call.length} bytes is not whole requests of ${each}`);
    }
    const requests = Array.from({ length: call.length / each }, (_, i) => call.slice(i * each, (i + 1) * each));
    if (!requests.every(isStandInRequest)) throw new StandInError("refused", "a request of another setup");
    const blocks = this.#cells.slice(0, this.#served);
    const generation = this.#generation;
    await this.#engine.options.answerHook?.();
    const size = answerBytes(profile, blocks.length * profile.ring);
    const out = new Uint8Array(requests.length * size);
    requests.forEach((request, i) => {
      const row = requestRow(profile, request);
      const cells = new Uint16Array(blocks.length * profile.ring);
      blocks.forEach((block, b) => {
        if (block === undefined) return;
        for (let c = 0; c < profile.ring; c++) cells[b * profile.ring + c] = block[c * this.rows + row]!;
      });
      out.set(filler(`answer/${sha(bytesOf(cells))}/${sha(request)}`, size), i * size);
    });
    return { answers: out, generation };
  }

  masks(block: number): EngineMasks {
    this.#live();
    if (block >= this.#served) throw new StandInError("invalid", `block ${block} is not served`);
    return { bytes: this.#masks[block]!, generation: this.#generation };
  }

  info(): EngineTableInfo {
    this.#live();
    const ring = this.#engine.profile.ring;
    return {
      blocks: this.#served,
      generation: this.#generation,
      backend: this.#engine.options.backend ?? "cpu",
      cellsBytes: this.rows * ring * this.capacity * 2,
      packingBytes: this.#served * this.#engine.profile.packingBytes,
    };
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    this.#engine.live.delete(this);
  }
}
