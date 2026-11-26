/**
 * A sync module's follower: the names of one module followed together, one height at a time, and the seams of the
 * query and masks routes (`../routes.ts`) filled from them.
 *
 * - **A start** builds every name's tables at one height (on the main pool before any route opens) and serves it.
 * - **`prepare(height, changes)`** compiles every changed block of every table of every name aside, all dispatched
 *   together, once every name has placed its changes (waiting, if a block does not fit, for the layout it needs);
 *   nothing served changes. It resolves when the last compile ends, with the height's timings. A failure
 *   serves nothing: every block prepared is discarded and the follower stays at the height before, so the same chain
 *   block can be given again.
 * - **`publish(prepared)`** is one synchronous call that serves every table of every name. The sync module replaces
 *   its `Served` state in the same turn of the JavaScript thread: a call that read the state before that turn is
 *   answered with the tables of the height it read, one that read it after with the new ones. A height whose work
 *   takes longer than its budget is published when its work ends; nothing is skipped.
 * - **The seams.** `answer(at, requests)`: table `at.table` of `at.name` answers when `at.height` is the height served,
 *   with the blocks served when the call is made (through the process's gate for a table the CPU answers); a request
 *   the scheme refuses is `BadRequest`; any other height, or an answer the tables changed under, is `HeightLeft`; any
 *   other failure is rethrown, a failure of the server. `masks(at)`: the block's masks from memory, or `HeightLeft`.
 *   This follower answers the height it serves only: a module run on it alone publishes a window of one height.
 * - **A failure while serving** (a table refusing its serve after another was served) stops the follower: every
 *   answer, masks read and preparation is then a failure of the server until the module starts it again.
 * - `close()` releases every table.
 */

import { BadRequest, type BlockAt, HeightLeft, type MasksSource, type TableAnswerer, type TableAt } from "../routes.js";
import { IPIR_SP_1, type Profile } from "../profile.js";
import { isRefused, type EnginePool, type TableEngine } from "./engine.js";
import { now } from "./fill.js";
import { AnswerGate } from "./gate.js";
import { FollowedName, type NameOptions, type NameTiming, type NameView, type PreparedName } from "./name.js";
import type { BlockChanges } from "./source.js";

/** How a sync module's tables are followed. */
export interface FollowerOptions {
  readonly engine: TableEngine;
  /** The names followed, each with its source. */
  readonly names: readonly NameOptions[];
  /** `ipir-sp-1` by default. */
  readonly profile?: Profile;
  /** The process's gate, shared by both sync modules; one of its own when not given. */
  readonly gate?: AnswerGate;
  /** The pool of the start's builds: `main` (the default) before any route opens. */
  readonly pool?: EnginePool;
  /** Hears of a background build that failed (the next publication tries again). */
  readonly onBuildError?: (name: string, error: unknown) => void;
}

/** A height prepared and not published yet. */
export interface PreparedHeight {
  readonly height: number;
  /** When its preparation started (`performance.now()`). */
  readonly startedAt: number;
  /** From the preparation's start to its last compile. */
  readonly prepareMs: number;
  readonly names: readonly NameTiming[];
  /** Internal: each name's prepared block. */
  readonly prepared: readonly PreparedName[];
}

/** What a publication cost. */
export interface PublishedHeight {
  readonly height: number;
  readonly prepareMs: number;
  /** The synchronous serve of every table. */
  readonly serveMs: number;
  /** From the preparation's start to the height served. */
  readonly totalMs: number;
  readonly names: readonly NameTiming[];
}

/** The bytes the tables hold, per name and table, and those of layouts being built. */
export interface FollowerMemory {
  readonly names: Readonly<Record<string, { readonly tables: readonly number[]; readonly building: readonly number[] }>>;
  readonly total: number;
}

export class ModuleFollower implements TableAnswerer, MasksSource {
  readonly profile: Profile;
  readonly gate: AnswerGate;
  readonly #names: Map<string, FollowedName>;
  #height: number;
  #preparing = false;
  #failure: unknown;
  #closed = false;

  private constructor(profile: Profile, gate: AnswerGate, names: Map<string, FollowedName>, height: number) {
    this.profile = profile;
    this.gate = gate;
    this.#names = names;
    this.#height = height;
  }

  /** Builds every name's tables at `height` and serves that height. */
  static async start(options: FollowerOptions, height: number): Promise<ModuleFollower> {
    const profile = options.profile ?? IPIR_SP_1;
    if (!Number.isSafeInteger(height) || height < 0) throw new RangeError(`a height is a whole number, got ${height}`);
    const seen = new Set<string>();
    for (const n of options.names) {
      if (seen.has(n.name)) throw new RangeError(`the name ${n.name} is followed twice`);
      seen.add(n.name);
      FollowedName.check(n);
    }
    const names = new Map<string, FollowedName>();
    try {
      for (const n of options.names) {
        const onBuildError = (error: unknown): void => options.onBuildError?.(n.name, error);
        names.set(n.name, await FollowedName.start(profile, options.engine, n, height, options.pool ?? "main", onBuildError));
      }
    } catch (error) {
      for (const name of names.values()) name.close();
      throw error;
    }
    return new ModuleFollower(profile, options.gate ?? new AnswerGate(), names, height);
  }

  /** The height served. */
  get height(): number {
    return this.#height;
  }

  /** The names followed, in their order. */
  get names(): readonly string[] {
    return [...this.#names.keys()];
  }

  /** What a name serves now: for the manifest of the height served. */
  view(name: string): NameView {
    return this.#name(name).view();
  }

  /** A followed name, for its state in tests and reports. */
  name(name: string): FollowedName {
    return this.#name(name);
  }

  #name(name: string): FollowedName {
    const found = this.#names.get(name);
    if (found === undefined) throw new RangeError(`no name ${name} is followed`);
    return found;
  }

  #usable(): void {
    if (this.#closed) throw new Error("the follower is closed");
    if (this.#failure !== undefined) throw new Error("the follower stopped after a failure while serving a height", { cause: this.#failure });
  }

  /**
   * Prepares chain block `height`: `changes` by name (a name absent changed nothing). One preparation at a time,
   * for a height above the one served.
   */
  async prepare(height: number, changes: Readonly<Record<string, BlockChanges>> = {}): Promise<PreparedHeight> {
    this.#usable();
    if (this.#preparing) throw new Error("a height is already being prepared");
    if (!Number.isSafeInteger(height) || height <= this.#height) throw new RangeError(`height ${height} is not after the ${this.#height} served`);
    for (const name of Object.keys(changes)) this.#name(name);
    this.#preparing = true;
    const startedAt = now();
    const names = [...this.#names.values()];
    let settled: PromiseSettledResult<PreparedName>[];
    try {
      // Placing may wait for a build a block needs; the gate holds new calls only while the blocks compile.
      const placed = await Promise.all(names.map((n) => n.place(height, changes[n.name] ?? {})));
      this.gate.blockStarted();
      try {
        settled = await Promise.allSettled(placed.map((p, i) => names[i]!.compile(p)));
      } finally {
        this.gate.blockEnded();
      }
    } finally {
      this.#preparing = false;
    }
    const failed = settled.find((s) => s.status === "rejected");
    const prepared = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
    if (failed !== undefined) {
      for (const p of prepared) this.#name(p.name).discard(p);
      throw failed.reason;
    }
    return { height, startedAt, prepareMs: now() - startedAt, names: prepared.map((p) => p.timing), prepared };
  }

  /** Drops a prepared height: nothing of it is served. */
  discard(prepared: PreparedHeight): void {
    for (const p of prepared.prepared) this.#names.get(p.name)?.discard(p);
  }

  /**
   * Serves a prepared height, synchronously: the calls still waiting at the gate for this module go in first (they read
   * the height before), then every table of every name is served. A background build may start after.
   */
  publish(prepared: PreparedHeight): PublishedHeight {
    this.#usable();
    if (prepared.height <= this.#height) throw new RangeError(`height ${prepared.height} is not after the ${this.#height} served`);
    const started = now();
    this.gate.admitAll(this);
    try {
      for (const p of prepared.prepared) this.#name(p.name).serve(p);
    } catch (error) {
      this.#failure = error;
      throw error;
    }
    this.#height = prepared.height;
    const serveMs = now() - started;
    for (const name of this.#names.values()) name.afterPublish();
    return { height: prepared.height, prepareMs: prepared.prepareMs, serveMs, totalMs: now() - prepared.startedAt, names: prepared.names };
  }

  /** `TableAnswerer`: R requests to table `at.table` of `at.name`, answered at `at.height` (the height served). */
  answer(at: TableAt, requests: Uint8Array): Promise<Uint8Array> {
    try {
      this.#usable();
    } catch (error) {
      return Promise.reject(error);
    }
    if (at.height !== this.#height) return Promise.reject(new HeightLeft(`height ${at.height} is not served; ${this.#height} is`));
    const name = this.#names.get(at.name);
    const table = name?.table(at.table);
    if (table === undefined) return Promise.reject(new Error(`${at.name} has no table ${at.table} followed`));
    const call = async (): Promise<Uint8Array> => {
      let answered;
      try {
        answered = await table.table.answer(requests);
      } catch (error) {
        if (isRefused(error)) throw new BadRequest("the scheme refused a request of the call", { cause: error });
        throw error;
      }
      if (answered.generation !== table.generation) throw new HeightLeft(`the tables of ${at.name} changed while the call waited`);
      return answered.answers;
    };
    return table.backend === "cpu" ? this.gate.run(this, call) : call();
  }

  /** `MasksSource`: a served block's masks at `at.height` (the height served), from memory. */
  async masks(at: BlockAt): Promise<Uint8Array> {
    this.#usable();
    if (at.height !== this.#height) throw new HeightLeft(`height ${at.height} is not served; ${this.#height} is`);
    const masks = this.#names.get(at.name)?.masks(at.table, at.block);
    if (masks === undefined) throw new Error(`${at.name} serves no block ${at.block} of table ${at.table}`);
    return masks;
  }

  /** The bytes the tables hold now, per name and table, and those of a layout built in the background. */
  memory(): FollowerMemory {
    const names: Record<string, { tables: readonly number[]; building: readonly number[] }> = {};
    let total = 0;
    for (const [name, followed] of this.#names) {
      const m = followed.memory();
      names[name] = m;
      for (const bytes of [...m.tables, ...m.building]) total += bytes;
    }
    return { names, total };
  }

  /** Waits for every background build under way to be built or to fail. */
  async settled(): Promise<void> {
    await Promise.all([...this.#names.values()].map((n) => n.settled()));
  }

  /** Releases every table. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const name of this.#names.values()) name.close();
  }
}
