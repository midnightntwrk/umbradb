/**
 * One followed name: the N balanced tables of one name of a sync module (`commitments`, `paths`, …), following the
 * chain a block at a time.
 *
 * - **A start** reads the name's records at a height from its {@link RecordSource}, allocates the shape of its
 *   records plus one chunk (`planBuild`, `planBucketBuild`), and builds each table whole, a unit of blocks at a time.
 * - **A chain block** is prepared: its changes become runs of cells (`./plan.ts`), and every changed block of every
 *   table is compiled aside, off the JavaScript thread. Nothing served changes. A table that received nothing does no
 *   work and keeps its masks.
 * - **Serving** puts the prepared blocks of every table in place, synchronously, and updates the counts, each served
 *   block's masks (kept in memory) and each block's `changed` height (the last height it was compiled again).
 * - **A capacity step or a split, in the background.** When the room left falls under the margin, the next layout
 *   (a new chunk; more tables when no shape holds it; for `nullifiers` a full bucket counts as full) is built on the
 *   build pool from the source at the height just published, while the current tables go on following and
 *   answering. The chain blocks published meanwhile are kept; at the first height prepared after the build is ready,
 *   they are written to the new tables with that height's changes, each block they touch compiled once, and the new
 *   layout is served at that height for every table of the name, every block's `changed` that height; the old
 *   tables are released (an answer in flight keeps one until it ends). If a block does not fit before the build is
 *   ready, its height waits for the build; with none under way, a build sized for the block runs on the main pool
 *   from the height published, and the height waits for it. That layout belongs to the preparation until it is
 *   served: a preparation discarded, or one that fails, releases it and leaves the name as it was.
 * - **A preparation is served only on the state it was planned on**: the height, records and served blocks of the
 *   tables it was placed on, and for a switch the layout built and the chain blocks kept for it. Otherwise it is
 *   `stale` and nothing of it is served.
 */

import { planBucketBuild, planBuild } from "../capacity.js";
import { recordsInTable } from "../placement.js";
import type { Profile } from "../profile.js";
import { bucketCapacity, colsFor, recordGeometry } from "../shape.js";
import type { EnginePool, EnginePrepared, EngineTable, TableEngine } from "./engine.js";
import { FollowError } from "./errors.js";
import { bucketParts, bucketSlots, type BucketSlots, keyedParts, now, prefixesOf } from "./fill.js";
import { type BlockPlan, groupsOfLeaves, type NameLayout, type NameState, planBlock, roomLeft } from "./plan.js";
import { type BlockChanges, joinedChanges, type RecordSource } from "./source.js";

/** How one name is followed. */
export interface NameOptions {
  readonly name: string;
  readonly layout: NameLayout;
  readonly recordBytes: number;
  /** The free room a build adds: records (`records`), groups (`groups`) or nullifiers (`buckets`). */
  readonly chunk: number;
  /**
   * The room left (records, groups, or free places in the fullest bucket) under which the next layout is built in the
   * background: `defaultMargin` when not given.
   */
  readonly margin?: number;
  readonly source: RecordSource;
}

/**
 * The margin when none is given (first values, to be set again from measured fills): a twentieth of the chunk, at least
 * 2,400 records or 10 groups, and 16 free places in the fullest bucket; at most half the chunk, so that a build always
 * leaves more room than the margin.
 */
export function defaultMargin(layout: NameLayout, chunk: number): number {
  if (layout === "buckets") return 16;
  const least = layout === "groups" ? 10 : 2400;
  return Math.max(1, Math.min(Math.max(Math.ceil(chunk / 20), least), Math.floor(chunk / 2)));
}

/** What a name serves at its height: what the manifest of that height says of it. */
export interface NameView {
  readonly name: string;
  readonly height: number;
  /** N. */
  readonly tables: number;
  readonly rows: number;
  /** The columns served (every table serves the same). */
  readonly cols: number;
  /** Records (`records`), leaves (`groups`) or nullifiers (`buckets`). */
  readonly count: number;
  /** Column blocks allocated in each table. */
  readonly capacity: number;
  /** Per table and served block, the last height it was compiled again (the start's height after a start). */
  readonly changed: readonly (readonly number[])[];
  /** `buckets`: the fullest bucket's records. */
  readonly fullest?: number;
}

/** A full build's times. */
export interface BuildTiming {
  readonly height: number;
  readonly pool: EnginePool;
  /** Per table, the build's time on its pool. */
  readonly buildMs: readonly number[];
  /** The time the fill held the JavaScript thread, all tables. */
  readonly fillMs: number;
  /** From the build's start to its tables, all tables. */
  readonly wallMs: number;
}

/** One block's compile. */
export interface BlockTiming {
  readonly table: number;
  readonly block: number;
  readonly hintsMs: number;
  readonly packingMs: number;
  readonly compileMs: number;
}

/** What preparing a chain block cost a name. */
export interface NameTiming {
  readonly name: string;
  /** The runs computed, on the JavaScript thread. */
  readonly placeMs: number;
  /** Waiting for a build the height needed. */
  readonly waitMs: number;
  /** From the preparation's start to its last compile. */
  readonly prepareMs: number;
  readonly blocks: readonly BlockTiming[];
  /** Whether the height switches the name to a new layout. */
  readonly switched: boolean;
  /** The build the height waited for, when one ran for it on the main pool. */
  readonly build?: BuildTiming;
}

/** The tables of a name at one layout, and what they serve. */
interface TableSet {
  readonly tables: number;
  readonly rows: number;
  /** Column blocks allocated in each table. */
  readonly capacity: number;
  readonly engineTables: EngineTable[];
  height: number;
  count: number;
  served: number;
  fullest: number;
  /** `buckets`: the records of bucket j of table k at `k × rows + j`. */
  loads: Uint32Array | undefined;
  readonly masks: Uint8Array[][];
  readonly changed: number[][];
  readonly generations: number[];
  readonly backends: string[];
  readonly build: BuildTiming;
}

/** A chain block of a name placed on its tables and not compiled yet. */
export interface PlacedName {
  readonly name: string;
  readonly height: number;
  /** Internal: the tables, the plan and what the block waited for. */
  readonly set: unknown;
}

/**
 * What a chain block was planned on: the tables served then, their height, records and served blocks, and for a switch
 * to the layout built in the background, that build and the chain blocks kept for it.
 */
interface PlannedOn {
  readonly current: TableSet;
  readonly height: number;
  readonly count: number;
  readonly served: number;
  readonly pending: Pending | undefined;
  readonly kept: number;
}

interface Placed extends PlacedName {
  readonly started: number;
  readonly set: TableSet;
  readonly plan: BlockPlan;
  readonly changes: BlockChanges;
  readonly replaces: TableSet | undefined;
  readonly placeMs: number;
  readonly waitMs: number;
  readonly build: BuildTiming | undefined;
  readonly on: PlannedOn;
  /** A layout built for this block on the main pool: the preparation's until it is served, released otherwise. */
  readonly owned: TableSet | undefined;
}

/** A chain block of a name prepared and not served yet. */
export interface PreparedName {
  readonly name: string;
  readonly height: number;
  readonly timing: NameTiming;
  /** Internal: the tables it is for, its plan, its prepared blocks, and the old tables a switch replaces. */
  readonly set: unknown;
}

interface Prepared extends PreparedName {
  readonly set: TableSet;
  readonly plan: BlockPlan;
  readonly blocks: readonly (readonly EnginePrepared[])[];
  readonly changes: BlockChanges;
  readonly replaces: TableSet | undefined;
  readonly on: PlannedOn;
  readonly owned: TableSet | undefined;
  /** Whether it was served or discarded: either happens once. */
  done: boolean;
}

/** A layout being built in the background, from the height it started at. */
interface Pending {
  readonly height: number;
  /** The changes of the chain blocks published on the old tables since. */
  readonly kept: BlockChanges[];
  readonly promise: Promise<void>;
  result?: TableSet;
  error?: unknown;
}

/** The allocation of a build: N, the rows, the blocks of each table and, for buckets, the bits. */
interface Allocation {
  readonly tables: number;
  readonly rows: number;
  readonly capacity: number;
}

/** The items a chain block adds. */
const added = (layout: NameLayout, changes: BlockChanges): number =>
  layout === "buckets" ? (changes.nullifiers ?? []).length : (changes.appended ?? []).length;

/** The most bucket bits a histogram keeps: the profile's most rows. */
const histogramBits = (profile: Profile): number => Math.floor(Math.log2(profile.maxRows));

export class FollowedName {
  readonly name: string;
  readonly layout: NameLayout;
  readonly recordBytes: number;
  readonly chunk: number;
  readonly margin: number;
  readonly #profile: Profile;
  readonly #engine: TableEngine;
  readonly #source: RecordSource;
  #current: TableSet;
  #pending: Pending | undefined;
  /** `buckets`: every nullifier's prefix in chain order, the first `#prefixCount` of it. */
  #prefixes: Uint32Array;
  #prefixCount: number;
  #closed = false;
  /** Called with a background build's failure; the next publication tries again. */
  readonly #onBuildError: (error: unknown) => void;

  private constructor(
    profile: Profile,
    engine: TableEngine,
    options: NameOptions,
    current: TableSet,
    prefixes: Uint32Array,
    onBuildError: (error: unknown) => void,
  ) {
    this.name = options.name;
    this.layout = options.layout;
    this.recordBytes = options.recordBytes;
    this.chunk = options.chunk;
    this.margin = options.margin ?? defaultMargin(options.layout, options.chunk);
    this.#profile = profile;
    this.#engine = engine;
    this.#source = options.source;
    this.#current = current;
    this.#prefixes = prefixes;
    this.#prefixCount = current.count;
    this.#onBuildError = onBuildError;
  }

  /** Checks a name's options. */
  static check(options: NameOptions): void {
    if (!["records", "groups", "buckets"].includes(options.layout)) throw new RangeError(`${options.name}: no layout ${String(options.layout)}`);
    for (const [what, value] of [["chunk", options.chunk], ["margin", options.margin ?? 1]] as const) {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${options.name}: the ${what} is a whole number of 1 or more, got ${value}`);
    }
  }

  /**
   * Builds the name's tables from its source at `height`, on `pool`: `main` for a start before any route opens.
   * `onBuildError` hears of a background build that failed.
   */
  static async start(
    profile: Profile,
    engine: TableEngine,
    options: NameOptions,
    height: number,
    pool: EnginePool,
    onBuildError: (error: unknown) => void = () => {},
  ): Promise<FollowedName> {
    FollowedName.check(options);
    const count = await options.source.count(height);
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError(`${options.name}: the source counts ${count} items at height ${height}`);
    let prefixes: Uint32Array = new Uint32Array(0);
    if (options.layout === "buckets") prefixes = grown(await prefixesOf(options.source, height, count), count);
    const probe = { profile, engine, layout: options.layout, recordBytes: options.recordBytes, chunk: options.chunk, source: options.source, name: options.name };
    const allocation = allocate(probe, count, 1, prefixes.subarray(0, count), []);
    const set = await buildSet(probe, allocation, height, count, prefixes, pool);
    return new FollowedName(profile, engine, options, set, prefixes, onBuildError);
  }

  /** The height the name serves. */
  get height(): number {
    return this.#current.height;
  }

  /** What the name serves now. */
  view(): NameView {
    const set = this.#current;
    return {
      name: this.name,
      height: set.height,
      tables: set.tables,
      rows: set.rows,
      cols: set.served * this.#profile.ring,
      count: set.count,
      capacity: set.capacity,
      changed: set.changed.map((heights) => [...heights]),
      ...(this.layout === "buckets" ? { fullest: set.fullest } : {}),
    };
  }

  /** The table that answers table k now, its generation, and its backend; `undefined` past the tables. */
  table(k: number): { readonly table: EngineTable; readonly generation: number; readonly backend: string } | undefined {
    const set = this.#current;
    const table = set.engineTables[k];
    return table === undefined ? undefined : { table, generation: set.generations[k]!, backend: set.backends[k]! };
  }

  /** A served block's masks now, from memory; `undefined` past the tables or the served blocks. */
  masks(k: number, block: number): Uint8Array | undefined {
    return this.#current.masks[k]?.[block];
  }

  /** Bytes the name's tables hold, per table, now; and those of a layout being built, once built. */
  memory(): { readonly tables: readonly number[]; readonly building: readonly number[] } {
    const bytes = (set: TableSet | undefined): number[] =>
      (set?.engineTables ?? []).map((t) => {
        const info = t.info();
        return info.cellsBytes + info.packingBytes;
      });
    return { tables: bytes(this.#current), building: bytes(this.#pending?.result) };
  }

  /** Whether a layout is being built, or built and waiting for its switch. */
  get building(): "no" | "running" | "ready" {
    return this.#pending === undefined ? "no" : this.#pending.result === undefined ? "running" : "ready";
  }

  /** The state the planner reads of a set of tables. */
  #state(set: TableSet): NameState {
    const loads = set.loads;
    return {
      layout: this.layout,
      recordBytes: this.recordBytes,
      tables: set.tables,
      rows: set.rows,
      capacity: set.capacity,
      count: set.count,
      served: set.served,
      ...(loads === undefined ? {} : { load: (k: number, j: number) => loads[k * set.rows + j]!, fullest: set.fullest }),
    };
  }

  #probe(): BuildProbe {
    return { profile: this.#profile, engine: this.#engine, layout: this.layout, recordBytes: this.recordBytes, chunk: this.chunk, source: this.#source, name: this.name };
  }

  /**
   * Prepares chain block `height`'s changes: every changed block compiled aside. Rejects, with nothing prepared left
   * behind, when a compile or a build fails; the name stays at its height.
   */
  async prepare(height: number, changes: BlockChanges): Promise<PreparedName> {
    return this.compile(await this.place(height, changes));
  }

  /**
   * The first half of {@link FollowedName.prepare}: the runs of chain block `height`'s changes on the tables that will
   * serve it, after waiting for a layout the block needs (a build under way, or one sized for it on the main pool).
   * Nothing is compiled yet, and nothing of the name changes: a layout built for the block is the placement's, given
   * back by {@link FollowedName.drop} or a failed compile.
   */
  async place(height: number, changes: BlockChanges): Promise<PlacedName> {
    if (this.#closed) throw new FollowError("closed", `${this.name} is closed`);
    if (!(height > this.#current.height)) throw new RangeError(`${this.name}: height ${height} is not after ${this.#current.height}`);
    const started = now();
    const base = this.#current;
    let on: PlannedOn = { current: base, height: base.height, count: base.count, served: base.served, pending: undefined, kept: 0 };
    let set = base;
    let planned = changes;
    let replaces: TableSet | undefined;
    let owned: TableSet | undefined;
    let waitMs = 0;
    let build: BuildTiming | undefined;
    const pending = this.#pending;
    const fromPending = (): boolean => {
      if (pending?.result === undefined || this.#pending !== pending) return false;
      set = pending.result;
      planned = joinedChanges([...pending.kept, changes]);
      replaces = base;
      on = { ...on, pending, kept: pending.kept.length };
      return true;
    };
    fromPending();
    let placed = now();
    let plan = planBlock(this.#profile, this.#state(set), planned);
    let placeMs = now() - placed;
    if (plan.kind === "full") {
      const waited = now();
      if (pending !== undefined && pending.result === undefined) {
        await pending.promise;
        this.#stillOn(on, height);
        if (fromPending()) plan = planBlock(this.#profile, this.#state(set), planned);
      }
      if (plan.kind === "full") {
        // No layout under way holds the block: one sized for it, from the height served, on the main pool.
        const extra = changes.nullifiers ?? [];
        const allocation = allocate(this.#probe(), base.count + added(this.layout, changes), base.tables, this.#prefixes.subarray(0, base.count), extra.map((n) => n.prefix));
        const fresh = await buildSet(this.#probe(), allocation, base.height, base.count, this.#prefixes, "main");
        try {
          this.#stillOn(on, height);
        } catch (error) {
          releaseSet(fresh);
          throw error;
        }
        owned = fresh;
        build = fresh.build;
        set = fresh;
        planned = changes;
        replaces = base;
        on = { ...on, pending: undefined, kept: 0 };
        placed = now();
        plan = planBlock(this.#profile, this.#state(set), planned);
        placeMs += now() - placed;
        if (plan.kind === "full") {
          releaseSet(fresh);
          throw new Error(`${this.name}: chain block ${height} does not fit a layout built for it`);
        }
      }
      waitMs = now() - waited;
    }
    const placedName: Placed = { name: this.name, height, started, set, plan, changes, replaces, placeMs, waitMs, build, on, owned };
    return placedName;
  }

  /** After a wait: throws when the name was closed or serves another state than the one a block is being placed on. */
  #stillOn(on: PlannedOn, height: number): void {
    if (this.#closed) throw new FollowError("closed", `${this.name} was closed while chain block ${height} waited for a layout`);
    const c = this.#current;
    if (c !== on.current || c.height !== on.height || c.count !== on.count) {
      throw new FollowError("stale", `${this.name}: its tables changed while chain block ${height} waited for a layout`);
    }
  }

  /** Gives back what a placement holds (a layout built for its block) when it will not be compiled. */
  drop(placedName: PlacedName): void {
    const owned = (placedName as Placed).owned;
    if (owned !== undefined) releaseSet(owned);
  }

  /** The second half of {@link FollowedName.prepare}: every changed block compiled aside, all dispatched together. */
  async compile(placedName: PlacedName): Promise<PreparedName> {
    const { height, started, set, plan: fits, changes, replaces, placeMs, waitMs, build, on, owned } = placedName as Placed;
    const settled = await Promise.allSettled(
      fits.tables.map((work) =>
        Promise.allSettled(work.blocks.map((b) => set.engineTables[work.table]!.prepareBlock(b.block, { runs: b.runs }))),
      ),
    );
    const blocks: EnginePrepared[][] = [];
    let failure: unknown;
    for (const outcome of settled) {
      const mine: EnginePrepared[] = [];
      for (const one of outcome.status === "fulfilled" ? outcome.value : []) {
        if (one.status === "fulfilled") mine.push(one.value);
        else failure ??= one.reason;
      }
      if (outcome.status === "rejected") failure ??= outcome.reason;
      blocks.push(mine);
    }
    if (failure === undefined && this.#closed) failure = new FollowError("closed", `${this.name} was closed while chain block ${height} compiled`);
    if (failure !== undefined) {
      fits.tables.forEach((work, i) => blocks[i]!.forEach((p) => discardQuietly(set.engineTables[work.table]!, p)));
      if (owned !== undefined) releaseSet(owned);
      throw failure;
    }
    const timing: NameTiming = {
      name: this.name,
      placeMs,
      waitMs,
      prepareMs: now() - started,
      blocks: blocks.flatMap((list, i) =>
        list.map((p) => ({ table: fits.tables[i]!.table, block: p.block, hintsMs: p.hintsMs, packingMs: p.packingMs, compileMs: p.compileMs })),
      ),
      switched: replaces !== undefined,
      ...(build === undefined ? {} : { build }),
    };
    const prepared: Prepared = { name: this.name, height, timing, set, plan: fits, blocks, changes, replaces, on, owned, done: false };
    return prepared;
  }

  /**
   * Drops a prepared chain block: nothing of it is served, and a layout built for it is released. Once served or
   * discarded, nothing more happens.
   */
  discard(prepared: PreparedName): void {
    const p = prepared as Prepared;
    if (p.done) return;
    p.done = true;
    p.plan.tables.forEach((work, i) => p.blocks[i]!.forEach((b) => discardQuietly(p.set.engineTables[work.table]!, b)));
    if (p.owned !== undefined) releaseSet(p.owned);
  }

  /**
   * Throws `stale` unless the name still serves the state `prepared` was planned on (the height, records and served
   * blocks of its tables; for a switch to the layout built in the background, that layout and the chain blocks kept
   * for it), and it was neither served nor discarded. Changes nothing.
   */
  check(prepared: PreparedName): void {
    const p = prepared as Prepared;
    const stale = (why: string): FollowError => new FollowError("stale", `${this.name}: chain block ${p.height} was prepared for tables that changed since (${why})`);
    if (p.done) throw stale("it was served or discarded already");
    if (this.#closed) throw new FollowError("closed", `${this.name} is closed`);
    const c = this.#current;
    if (c !== p.on.current || c.height !== p.on.height || c.count !== p.on.count || c.served !== p.on.served) {
      throw stale(`planned at height ${p.on.height}, the name serves ${c.height}`);
    }
    if (p.replaces !== undefined && p.owned === undefined) {
      const pending = this.#pending;
      if (pending === undefined || pending !== p.on.pending || pending.result !== p.set || pending.kept.length !== p.on.kept) {
        throw stale("the layout it switches to, or the chain blocks kept for it, changed");
      }
    }
  }

  /**
   * Serves a prepared chain block, synchronously: every table's prepared blocks put in place, the counts, masks and
   * `changed` heights updated, and on a switch the new layout put in place of the old, which is released. Throws
   * `stale`, changing nothing, when the name no longer serves the state it was planned on ({@link FollowedName.check}).
   * Throws when a table refuses its serve; the tables served before it stay served, and the follower stops.
   */
  serve(prepared: PreparedName): void {
    this.check(prepared);
    const p = prepared as Prepared;
    p.done = true;
    const set = p.set;
    p.plan.tables.forEach((work, i) => {
      const list = p.blocks[i]!;
      if (list.length === 0) return;
      const table = set.engineTables[work.table]!;
      const served = table.serve(list);
      set.generations[work.table] = served.generation;
      for (const b of list) {
        set.masks[work.table]![b.block] = b.masks;
        set.changed[work.table]![b.block] = p.height;
      }
      set.backends[work.table] = table.info().backend;
    });
    set.count = p.plan.count;
    set.served = p.plan.served;
    if (set.loads !== undefined) {
      for (const [at, load] of p.plan.loads ?? []) set.loads[at] = load;
      set.fullest = p.plan.fullest ?? set.fullest;
    }
    set.height = p.height;
    for (const n of p.changes.nullifiers ?? []) this.#pushPrefix(n.prefix);
    if (p.replaces !== undefined) {
      for (const heights of set.changed) heights.fill(p.height);
      this.#current = set;
      // A layout built for the block replaces a layout built in the background, which is released (or, still running,
      // released when it ends).
      this.#replacePending(undefined, set);
      releaseSet(p.replaces);
    } else if (this.#pending !== undefined) {
      this.#pending.kept.push(p.changes);
    }
  }

  #pushPrefix(prefix: number): void {
    if (this.#prefixCount === this.#prefixes.length) {
      const bigger = new Uint32Array(Math.max(1024, this.#prefixes.length * 2));
      bigger.set(this.#prefixes);
      this.#prefixes = bigger;
    }
    this.#prefixes[this.#prefixCount++] = prefix;
  }

  /** Puts `next` in place of the layout being built; the old one's tables are released unless `keep` is them. */
  #replacePending(next: Pending | undefined, keep?: TableSet): void {
    const old = this.#pending;
    if (old?.result !== undefined && old.result !== next?.result && old.result !== keep) releaseSet(old.result);
    this.#pending = next;
  }

  /**
   * After a height is published: when the room left is under the margin and no layout is under way, the next layout
   * starts building on the build pool from the source at that height, if it gives more room than there is now.
   */
  afterPublish(): void {
    if (this.#closed || this.#pending !== undefined) return;
    const set = this.#current;
    const room = roomLeft(this.#profile, this.#state(set));
    if (room >= this.margin) return;
    const prefixes = this.#prefixes.subarray(0, set.count);
    const allocation = allocate(this.#probe(), set.count, set.tables, prefixes, []);
    if (roomOf(this.#probe(), allocation, set.count, prefixes) <= room) return;
    const height = set.height;
    const count = set.count;
    const pending: Pending = {
      height,
      kept: [],
      promise: buildSet(this.#probe(), allocation, height, count, this.#prefixes, "build").then(
        (result) => {
          if (this.#pending === pending && !this.#closed) pending.result = result;
          else releaseSet(result);
        },
        (error: unknown) => {
          pending.error = error;
          if (this.#pending === pending) this.#pending = undefined;
          if (!this.#closed) this.#onBuildError(error);
        },
      ),
    };
    this.#pending = pending;
  }

  /** Waits for a layout under way, if any, to be built (or to fail). */
  async settled(): Promise<void> {
    await this.#pending?.promise;
  }

  /** Releases every table, a layout being built included. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    releaseSet(this.#current);
    this.#replacePending(undefined);
  }
}

/** What a build needs of a name. */
interface BuildProbe {
  readonly name: string;
  readonly profile: Profile;
  readonly engine: TableEngine;
  readonly layout: NameLayout;
  readonly recordBytes: number;
  readonly chunk: number;
  readonly source: RecordSource;
}

/** A copy of the first `count` prefixes with room to grow. */
function grown(prefixes: Uint32Array, count: number): Uint32Array {
  const out = new Uint32Array(Math.max(1024, count * 2));
  out.set(prefixes.subarray(0, count));
  return out;
}

/**
 * The fullest bucket of a table when the prefixes (and `extra`) are cut into `tables` tables of 2^`bits` buckets,
 * from one histogram a table count, at the profile's most bucket bits.
 */
function fullestCounter(profile: Profile, prefixes: Uint32Array, extra: readonly number[]): (tables: number, bits: number) => number {
  const top = histogramBits(profile);
  const histograms = new Map<number, Uint32Array>();
  const shift = 2 ** (32 - top);
  return (tables, bits) => {
    let h = histograms.get(tables);
    if (h === undefined) {
      h = new Uint32Array(tables * 2 ** top);
      for (const prefix of prefixes) h[(prefix % tables) * 2 ** top + Math.floor(prefix / shift)]!++;
      for (const prefix of extra) h[(prefix % tables) * 2 ** top + Math.floor(prefix / shift)]!++;
      histograms.set(tables, h);
    }
    const width = 2 ** (top - bits);
    let most = 0;
    for (let start = 0; start < h.length; start += width) {
      let sum = 0;
      for (let i = start; i < start + width; i++) sum += h[i]!;
      if (sum > most) most = sum;
    }
    return most;
  };
}

/** The allocation of a build holding `count` items plus one chunk, with at least `tables` tables. */
function allocate(probe: BuildProbe, count: number, tables: number, prefixes: Uint32Array, extra: readonly number[]): Allocation {
  const { profile, recordBytes, chunk } = probe;
  if (probe.layout === "buckets") {
    const fullest = fullestCounter(profile, prefixes, extra);
    const b = planBucketBuild(profile, recordBytes, { entries: count, chunk, tables, fullest });
    return { tables: b.tables, rows: b.rows, capacity: b.cols / profile.ring };
  }
  const entries = probe.layout === "groups" ? groupsOfLeaves(count) : count;
  const b = planBuild(profile, recordBytes, { entries, chunk, tables });
  return { tables: b.tables, rows: b.rows, capacity: b.cols / profile.ring };
}

/** The room a layout of `allocation` leaves for `count` items, as `roomLeft` counts it. */
function roomOf(probe: BuildProbe, allocation: Allocation, count: number, prefixes: Uint32Array): number {
  const { profile, recordBytes } = probe;
  if (probe.layout === "buckets") {
    const fullest = bucketSlots(prefixes, count, allocation.tables, Math.log2(allocation.rows)).fullest;
    return bucketCapacity(profile, recordGeometry(profile, recordBytes), allocation.capacity * profile.ring) - fullest;
  }
  return roomLeft(profile, { layout: probe.layout, recordBytes, tables: allocation.tables, rows: allocation.rows, capacity: allocation.capacity, count, served: 0 });
}

/** Builds the tables of `allocation` from the source at `height`, holding `count` items, one table after another. */
async function buildSet(probe: BuildProbe, allocation: Allocation, height: number, count: number, prefixes: Uint32Array, pool: EnginePool): Promise<TableSet> {
  const { profile, recordBytes, layout } = probe;
  const started = now();
  let fillMs = 0;
  const onBusy = (ms: number): void => {
    fillMs += ms;
  };
  const { tables, rows, capacity } = allocation;
  let placed: BucketSlots | undefined;
  let served: number;
  let fullest = 0;
  const g = recordGeometry(profile, recordBytes);
  if (layout === "buckets") {
    const t0 = now();
    placed = bucketSlots(prefixes, count, tables, Math.log2(rows));
    fillMs += now() - t0;
    fullest = placed.fullest;
    served = Math.max(1, Math.ceil(fullest / g.recordsPerRow)) * g.blocksPerRecord;
  } else {
    const records = layout === "groups" ? groupsOfLeaves(count) : count;
    served = colsFor(profile, g, rows, recordsInTable(records, tables, 0)) / profile.ring;
  }
  if (served > capacity) throw new RangeError(`${probe.name}: ${count} items need ${served} blocks, more than the ${capacity} allocated`);
  const built: { table: EngineTable; masks: Uint8Array[]; generation: number; buildMs: number }[] = [];
  try {
    for (let k = 0; k < tables; k++) {
      const fill = { profile, recordBytes, rows, tables, table: k, blocks: served, count, source: probe.source, height, onBusy };
      const blocks = placed === undefined ? keyedParts(fill, layout as "records" | "groups") : bucketParts({ ...fill, prefixes, placed });
      const result = await probe.engine.build({ rows, capacity, blocks, pool });
      built.push({ table: result.table, masks: [...result.blockMasks], generation: result.generation, buildMs: result.buildMs });
      if (result.blockMasks.length !== served) throw new Error(`${probe.name}: table ${k} was built with ${result.blockMasks.length} blocks served, not ${served}`);
    }
  } catch (error) {
    for (const b of built) b.table.release();
    throw error;
  }
  return {
    tables,
    rows,
    capacity,
    engineTables: built.map((b) => b.table),
    height,
    count,
    served,
    fullest,
    loads: placed?.loads,
    masks: built.map((b) => b.masks),
    changed: built.map(() => new Array<number>(served).fill(height)),
    generations: built.map((b) => b.generation),
    backends: built.map((b) => b.table.info().backend),
    build: { height, pool, buildMs: built.map((b) => b.buildMs), fillMs, wallMs: now() - started },
  };
}

/** Releases every table of a set. */
function releaseSet(set: TableSet): void {
  for (const table of set.engineTables) table.release();
}

/** Discards a prepared block, ignoring a table already released. */
function discardQuietly(table: EngineTable, prepared: EnginePrepared): void {
  try {
    table.discard(prepared);
  } catch {
    // A released table holds nothing prepared.
  }
}
