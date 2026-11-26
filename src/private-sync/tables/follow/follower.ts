/**
 * A sync module's follower: the names of one module followed together, one height at a time, and the seams of the
 * query and masks routes (`../routes.ts`) filled from them.
 *
 * - **A start** builds every name's tables at one height (on the main pool before any route opens) and serves it.
 * - **`prepare(height, changes)`** compiles every changed block of every table of every name aside, all dispatched
 *   together, once every name has placed its changes (waiting, if a block does not fit, for the layout it needs);
 *   nothing served changes. It resolves when the last compile ends, with the height's timings. A failure
 *   serves nothing: it is told once every name's placement has ended, every block prepared is discarded, every layout
 *   built for the block released, and the follower stays at the height before, so the same chain block can be given
 *   again. **One height at a time**: a second `prepare` while one runs, or while a height prepared is neither
 *   published nor discarded, is refused (`pending`).
 * - **`publish(prepared)`** is one synchronous call that serves every table of every name. The sync module replaces
 *   its `Served` state in the same turn of the JavaScript thread: a call that read the state before that turn is
 *   answered with the tables of the height it read, one that read it after with the new ones. A height whose work
 *   takes longer than its budget is published when its work ends; nothing is skipped. Every name is checked first: a
 *   preparation that is not the one waiting, or whose names no longer serve the state it was planned on, is refused
 *   (`stale`) and discarded, nothing served, and the follower goes on.
 * - **The seams.** `answer(at, requests)`: table `at.table` of `at.name` answers when `at.height` is the height served,
 *   with the blocks served when the call is made (through the process's gate for a table the CPU answers); a request
 *   the scheme refuses is `BadRequest`; any other height, an answer the tables changed under, or a call still waiting
 *   at the gate past its limit when the height is published, is `HeightLeft`; the engine's bound of answers in flight
 *   is `FollowError` of kind `busy`, which a route answers with 503 and `Retry-After`; any other failure is rethrown, a
 *   failure of the server. `masks(at)`: the block's masks from memory, or `HeightLeft`.
 *   This follower answers the height it serves only: a module run on it alone publishes a window of one height.
 * - **A failure while serving** (a table refusing its serve after another was served) stops the follower: every
 *   answer, masks read and preparation is then a failure of the server until the module starts it again.
 * - **A name no allowed layout holds** (more tables than `maxTables`, the most a call takes, or no shape for its
 *   fullest bucket) stops following at the height its records stop fitting: that is reported through `onBuildError`
 *   once and in `view(name).stopped`, its calls are refused (`not-following`), and the other names go on. Nothing
 *   throws after a height is served: what the publication's end finds is reported, not thrown.
 * - `close()` releases every table.
 */

import { BadRequest, type BlockAt, HeightLeft, type MasksSource, type TableAnswerer, type TableAt } from "../routes.js";
import { MAX_CALL_TABLES } from "../call.js";
import { IPIR_SP_1, type Profile } from "../profile.js";
import { isBusy, isRefused, type EnginePool, type TableEngine } from "./engine.js";
import { FollowError } from "./errors.js";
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
  /**
   * The pool of the start's builds. `main` (the default) uses every core, for the first sync module of a process
   * before any route answers. Pass `build` for a start beside other answers (the second sync module of a process, or
   * a follower started again after it stopped), so that its full builds do not slow them.
   */
  readonly pool?: EnginePool;
  /**
   * Hears of a background build that failed (a later publication tries again, after a backoff by height), of a next
   * layout that cannot be planned, and of a name that stopped following. A handler that throws loses that report only.
   * Without one, the first failure of a run and a stop are written with `console.warn`.
   */
  readonly onBuildError?: (name: string, error: unknown) => void;
  /** The most tables a name has: `MAX_CALL_TABLES` by default, the most its query route takes. */
  readonly maxTables?: number;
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
  /** The height prepared and neither published nor discarded yet. */
  #waiting: PreparedHeight | undefined;
  #failure: unknown;
  #closed = false;
  readonly #onBuildError: ((name: string, error: unknown) => void) | undefined;

  private constructor(
    profile: Profile,
    gate: AnswerGate,
    names: Map<string, FollowedName>,
    height: number,
    onBuildError: ((name: string, error: unknown) => void) | undefined,
  ) {
    this.profile = profile;
    this.gate = gate;
    this.#names = names;
    this.#height = height;
    this.#onBuildError = onBuildError;
  }

  /** Builds every name's tables at `height` and serves that height. */
  static async start(options: FollowerOptions, height: number): Promise<ModuleFollower> {
    const profile = options.profile ?? IPIR_SP_1;
    if (!Number.isSafeInteger(height) || height < 0) throw new RangeError(`a height is a whole number, got ${height}`);
    const maxTables = options.maxTables ?? MAX_CALL_TABLES;
    if (!Number.isSafeInteger(maxTables) || maxTables < 1) throw new RangeError(`the most tables is a whole number of 1 or more, got ${maxTables}`);
    const seen = new Set<string>();
    for (const n of options.names) {
      if (seen.has(n.name)) throw new RangeError(`the name ${n.name} is followed twice`);
      seen.add(n.name);
      FollowedName.check(n);
    }
    const names = new Map<string, FollowedName>();
    try {
      for (const n of options.names) {
        const handler = options.onBuildError;
        const onBuildError = handler === undefined ? undefined : (error: unknown): void => handler(n.name, error);
        names.set(n.name, await FollowedName.start(profile, options.engine, n, height, options.pool ?? "main", onBuildError, maxTables));
      }
    } catch (error) {
      for (const name of names.values()) name.close();
      throw error;
    }
    return new ModuleFollower(profile, options.gate ?? new AnswerGate(), names, height, options.onBuildError);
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
    if (this.#closed) throw new FollowError("closed", "the follower is closed");
    if (this.#failure !== undefined) throw new FollowError("stopped", "the follower stopped after a failure while serving a height", { cause: this.#failure });
  }

  /**
   * Prepares chain block `height`: `changes` by name (a name absent changed nothing). One height at a time, for a
   * height above the one served: refused (`pending`) while another is being prepared, or is prepared and neither
   * published nor discarded.
   */
  async prepare(height: number, changes: Readonly<Record<string, BlockChanges>> = {}): Promise<PreparedHeight> {
    this.#usable();
    if (this.#preparing) throw new FollowError("pending", `height ${height} cannot be prepared: a height is already being prepared`);
    if (this.#waiting !== undefined) {
      throw new FollowError("pending", `height ${height} cannot be prepared: height ${this.#waiting.height} is prepared and neither published nor discarded`);
    }
    if (!Number.isSafeInteger(height) || height <= this.#height) throw new RangeError(`height ${height} is not after the ${this.#height} served`);
    for (const name of Object.keys(changes)) this.#name(name);
    this.#preparing = true;
    const startedAt = now();
    // A name that stopped following takes no more changes.
    const names = [...this.#names.values()].filter((n) => n.stopped === undefined);
    let prepared: PreparedName[];
    try {
      // Placing may wait for a build a block needs; every name's placement ends before the preparation goes on or
      // fails, so a build a placement waits for is never left behind. The gate holds new calls only while the blocks
      // compile.
      const placings = await Promise.allSettled(names.map((n) => n.place(height, changes[n.name] ?? {})));
      const placed = placings.flatMap((s, i) => (s.status === "fulfilled" ? [{ name: names[i]!, placed: s.value }] : []));
      const refused = placings.find((s) => s.status === "rejected");
      if (refused !== undefined || this.#closed) {
        for (const p of placed) p.name.drop(p.placed);
        throw refused?.reason ?? new FollowError("closed", `the follower was closed while height ${height} was prepared`);
      }
      let settled: PromiseSettledResult<PreparedName>[];
      this.gate.blockStarted();
      try {
        settled = await Promise.allSettled(placed.map((p) => p.name.compile(p.placed)));
      } finally {
        this.gate.blockEnded();
      }
      const failed = settled.find((s) => s.status === "rejected");
      prepared = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
      if (failed !== undefined || this.#closed) {
        for (const p of prepared) this.#name(p.name).discard(p);
        throw failed?.reason ?? new FollowError("closed", `the follower was closed while height ${height} was prepared`);
      }
    } finally {
      this.#preparing = false;
    }
    const waiting: PreparedHeight = { height, startedAt, prepareMs: now() - startedAt, names: prepared.map((p) => p.timing), prepared };
    this.#waiting = waiting;
    return waiting;
  }

  /** Drops a prepared height: nothing of it is served, and the next height may be prepared. */
  discard(prepared: PreparedHeight): void {
    for (const p of prepared.prepared) this.#names.get(p.name)?.discard(p);
    if (this.#waiting === prepared) this.#waiting = undefined;
  }

  /**
   * Serves a prepared height, synchronously: the calls still waiting at the gate for this module go in first, up to the
   * gate's limit (they read the height before; the others are refused as `HeightLeft`), then every table of every name
   * is served. A background build may start after. Refused
   * (`stale`), with nothing served and the preparation discarded, when it is not the height prepared and waiting, or a
   * name no longer serves the state it was planned on.
   */
  publish(prepared: PreparedHeight): PublishedHeight {
    this.#usable();
    if (prepared.height <= this.#height) throw new RangeError(`height ${prepared.height} is not after the ${this.#height} served`);
    if (prepared !== this.#waiting) {
      throw new FollowError("stale", `height ${prepared.height} is not the height prepared and waiting: it was published or discarded already, or prepared elsewhere`);
    }
    try {
      for (const p of prepared.prepared) this.#name(p.name).check(p);
    } catch (error) {
      this.discard(prepared);
      throw error;
    }
    this.#waiting = undefined;
    const started = now();
    const before = this.#height;
    this.gate.published(this, () => new HeightLeft(`height ${before} was replaced by ${prepared.height} while the call waited at the gate`));
    try {
      for (const p of prepared.prepared) this.#name(p.name).serve(p);
    } catch (error) {
      this.#failure = error;
      throw error;
    }
    this.#height = prepared.height;
    const serveMs = now() - started;
    // The height is served: what follows is reported, never thrown.
    for (const name of this.#names.values()) {
      try {
        name.afterPublish();
      } catch (error) {
        if (this.#onBuildError === undefined) {
          console.warn(`private sync tables: ${name.name}: after height ${prepared.height} was published: ${error instanceof Error ? error.message : String(error)}`);
        } else {
          try {
            this.#onBuildError(name.name, error);
          } catch {
            // A handler that throws loses that report only.
          }
        }
      }
    }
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
    if (name?.stopped !== undefined) return Promise.reject(notFollowing(name));
    const table = name?.table(at.table);
    if (table === undefined) return Promise.reject(new Error(`${at.name} has no table ${at.table} followed`));
    const call = async (): Promise<Uint8Array> => {
      let answered;
      try {
        answered = await table.table.answer(requests);
      } catch (error) {
        if (isRefused(error)) throw new BadRequest("the scheme refused a request of the call", { cause: error });
        if (isBusy(error)) {
          throw new FollowError("busy", `${at.name} table ${at.table}: the engine has as many answers in flight as it takes; ask again later`, { cause: error });
        }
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
    const name = this.#names.get(at.name);
    if (name?.stopped !== undefined) throw notFollowing(name);
    const masks = name?.masks(at.table, at.block);
    if (masks === undefined) throw new Error(`${at.name} serves no block ${at.block} of table ${at.table}`);
    return masks;
  }

  /** The bytes the tables hold now, per name and table, and those of a layout built in the background; none once closed. */
  memory(): FollowerMemory {
    const names: Record<string, { tables: readonly number[]; building: readonly number[] }> = {};
    let total = 0;
    for (const [name, followed] of this.#names) {
      const m = this.#closed ? { tables: [], building: [] } : followed.memory();
      names[name] = m;
      for (const bytes of [...m.tables, ...m.building]) total += bytes;
    }
    return { names, total };
  }

  /** Waits for every background build under way to be built or to fail. */
  async settled(): Promise<void> {
    await Promise.all([...this.#names.values()].map((n) => n.settled()));
  }

  /** Releases every table, those of a height prepared and not published included. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#waiting !== undefined) this.discard(this.#waiting);
    for (const name of this.#names.values()) name.close();
  }
}

/** The refusal of a call to a name that stopped following. */
function notFollowing(name: FollowedName): FollowError {
  return new FollowError("not-following", `${name.name} stopped following at height ${name.stopped!.height}`, { cause: name.stopped!.error });
}
