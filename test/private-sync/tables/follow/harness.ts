import { expect } from "vitest";

import {
  type EngineTable,
  ModuleFollower,
  type NameOptions,
  type NameView,
  type TableEngine,
  type WindowOptions,
} from "../../../../src/private-sync/tables/follow/index.js";
import {
  type Manifest,
  parseManifest,
  placeRecord,
  type Profile,
  requestBytes,
  type SyncModule,
} from "../../../../src/private-sync/tables/index.js";
import { labelEtagOf } from "../../file-etag.js";
import { standInRequest } from "../stand-in.js";
import type { NameSpec, TestChain } from "./chain.js";
import { StandInEngine, type StandInTable } from "./stand-in-engine.js";

/** The names of a `mod-shielded` test chain under `SMALL`. */
export const SHIELDED_NAMES: readonly NameSpec[] = [
  { name: "commitments", layout: "records", recordBytes: 98, initial: 1200, appended: [0, 40] },
  { name: "nullifiers", layout: "records", recordBytes: 33, nullifiers: true, initial: 1100, appended: [0, 30] },
  { name: "paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "commitments" },
];

/** The names of a `mod-dust` test chain under `SMALL`: leaves and first coins appended, some rewritten in place. */
export const DUST_NAMES: readonly NameSpec[] = [
  { name: "paths", layout: "groups", recordBytes: 8192, initial: 900, appended: [0, 30] },
  { name: "first-coins", layout: "records", recordBytes: 64, initial: 2000, appended: [0, 20], rewrites: { count: [0, 3], offset: 60, length: 4 } },
  {
    name: "generation-paths",
    layout: "groups",
    recordBytes: 8192,
    initial: 0,
    appended: [0, 0],
    sameAs: "first-coins",
    rewrites: { count: [0, 3], offset: 0, length: 32 },
  },
];

/** The follower's options of a chain's names: each name's source, and its chunk and margin. */
export function namesOf(chain: TestChain, sizing: Readonly<Record<string, { chunk: number; margin?: number }>> = {}): NameOptions[] {
  return [...chain.specs.values()].map((spec) => ({
    name: spec.name,
    layout: spec.layout,
    recordBytes: spec.recordBytes,
    chunk: sizing[spec.name]?.chunk ?? (spec.layout === "groups" ? 8 : 2000),
    margin: sizing[spec.name]?.margin ?? 1,
    source: chain.source(spec.name),
  }));
}

/** A follower of a chain's names over `engine`, started at the chain's start (or at `at`), with a window if given. */
export function startFollower(
  chain: TestChain,
  engine: TableEngine,
  profile: Profile,
  options: {
    readonly sizing?: Readonly<Record<string, { chunk: number; margin?: number }>>;
    readonly onBuildError?: (name: string, error: unknown) => void;
    readonly window?: WindowOptions;
    readonly at?: number;
  } = {},
): Promise<ModuleFollower> {
  return ModuleFollower.start(
    {
      engine,
      profile,
      names: namesOf(chain, options.sizing),
      ...(options.onBuildError === undefined ? {} : { onBuildError: options.onBuildError }),
      ...(options.window === undefined ? {} : { window: options.window }),
    },
    options.at ?? chain.start,
  );
}

/** Prepares and publishes the chain block at `height`. */
export async function follow(follower: ModuleFollower, chain: TestChain, height: number) {
  const prepared = await follower.prepare(height, chain.changesAt(height));
  return follower.publish(prepared);
}

/** The layout a view serves: N, rows, the blocks served. */
type Followed = Pick<NameView, "tables" | "rows" | "cols">;

/**
 * The served blocks of table `table` of a name holding `items`, at the shape `view` serves, built from the layout rules
 * alone (`placeRecord`; a nullifier's record by its entry's position) and a byte-to-cell conversion of its own: nothing
 * of the follower's fill, of its planner, nor of `cells.ts`. A record that lies past the blocks served throws.
 */
export function independentBlocks(profile: Profile, spec: NameSpec, items: readonly Uint8Array[], view: Followed, table: number): Uint16Array[] {
  const ring = profile.ring;
  const served = view.cols / ring;
  const layout = { rows: view.rows, tables: view.tables };
  const blocks = Array.from({ length: served }, () => new Uint16Array(view.rows * ring));
  // Cell j of a record holds its bytes 2j (low) and 2j + 1 (high); a last odd byte has a zero high byte.
  const put = (row: number, column: number, bytes: Uint8Array): void => {
    for (let j = 0; 2 * j < bytes.length; j++) {
      const col = column + j;
      const block = Math.floor(col / ring);
      if (block >= served) throw new RangeError(`${spec.name} table ${table}: a record lies in block ${block}, past the ${served} served`);
      blocks[block]![(col - block * ring) * view.rows + row] = bytes[2 * j]! + (2 * j + 1 < bytes.length ? bytes[2 * j + 1]! : 0) * 256;
    }
  };
  if (spec.layout === "records") {
    // Record i (for the nullifier name, the record of entry i of its file) at the place of key i.
    items.forEach((bytes, key) => {
      const at = placeRecord(profile, spec.recordBytes, layout, key);
      if (at.table === table) put(at.row, at.firstColumn, bytes);
    });
  } else {
    // Leaf p is cells 16 × (p mod 256) onward of its group's record, the group being p / 256.
    items.forEach((leaf, p) => {
      const at = placeRecord(profile, spec.recordBytes, layout, Math.floor(p / 256));
      if (at.table === table) put(at.row, at.firstColumn + (p % 256) * 16, leaf);
    });
  }
  return blocks;
}

/**
 * The tables of `view`'s shape built whole over `engine` from the chain's items of `name` at `height`, their cells
 * placed by {@link independentBlocks}.
 */
export async function wholeTables(engine: TableEngine, profile: Profile, chain: TestChain, name: string, view: NameView, height: number): Promise<EngineTable[]> {
  const spec = chain.specs.get(name)!;
  const items = chain.items(name, height);
  if (items.length !== view.count) throw new RangeError(`${name} at ${height}: the follower counts ${view.count} items, the chain ${items.length}`);
  const tables: EngineTable[] = [];
  for (let k = 0; k < view.tables; k++) {
    const blocks = independentBlocks(profile, spec, items, view, k);
    async function* parts(): AsyncGenerator<Uint16Array> {
      yield* blocks;
    }
    tables.push((await engine.build({ rows: view.rows, capacity: view.capacity, blocks: parts() })).table);
  }
  return tables;
}

/** Stand-in requests for rows: the first two, one past the middle, the last. */
export function requestsFor(profile: Profile, rows: number, extra: readonly number[] = []): Uint8Array {
  const asked = [0, 1, rows / 2 + 1, rows - 1, ...extra];
  const each = requestBytes(profile, rows);
  const call = new Uint8Array(asked.length * each);
  asked.forEach((row, i) => call.set(standInRequest(profile, rows, row), i * each));
  return call;
}

/**
 * Checks that every table of every name the follower serves equals one built whole from the chain at its height, at
 * the followed shape: the served blocks, each block's cells (the stand-in's), its masks (as the follower keeps them
 * and as the engine gives them), and the answers to stand-in requests of a few rows.
 */
export async function expectFollowedEqualsWhole(follower: ModuleFollower, chain: TestChain, profile: Profile): Promise<void> {
  const height = follower.height;
  const reference = new StandInEngine({ profile });
  for (const name of follower.names) {
    const view = follower.view(name);
    // A name that stopped following serves nothing.
    if (view.stopped !== undefined) continue;
    const whole = await wholeTables(reference, profile, chain, name, view, height);
    for (let k = 0; k < view.tables; k++) {
      const followed = follower.name(name).table(k)!.table as StandInTable;
      const built = whole[k] as StandInTable;
      expect(followed.served, `${name} table ${k} at ${height}: blocks served`).toBe(built.served);
      for (let b = 0; b < built.served; b++) {
        const at = `${name} table ${k} block ${b} at ${height}`;
        expect(Buffer.from(followed.cellsOf(b).buffer).equals(Buffer.from(built.cellsOf(b).buffer)), `${at}: cells`).toBe(true);
        expect(follower.name(name).masks(k, b), `${at}: masks kept`).toEqual(built.masks(b).bytes);
        expect(followed.masks(b).bytes, `${at}: masks served`).toEqual(built.masks(b).bytes);
      }
      const call = requestsFor(profile, view.rows);
      const answered = await follower.answer({ name, table: k, height }, call);
      expect(Buffer.from(answered).equals(Buffer.from((await built.answer(call)).answers)), `${name} table ${k} at ${height}: answers`).toBe(true);
    }
    for (const t of whole) t.release();
  }
}

/** A hex of 64 digits from a byte. */
const hex = (byte: string): string => byte.repeat(32);

/** The manifest of `module` a follower's views give at its height (under `profile`), for `changesSince`. */
export function manifestOf(module: SyncModule, profile: Profile, follower: ModuleFollower, oldest: number): Manifest {
  const v = (name: string): NameView => follower.view(name);
  const shape = (view: NameView) => ({ tables: view.tables, rows: view.rows, cols: view.cols });
  const chain = { genesis: hex("9b"), ...(module === "mod-dust" ? { eraFirstHeight: 1 } : {}) };
  // An example file's etag: of a file whose bytes are the label "<module> <name> at <height>", on this chain.
  const tag = (name: string): string => labelEtagOf(module, chain, name, `${module} ${name} at ${follower.height}`);
  const names: Record<string, unknown> =
    module === "mod-shielded"
      ? {
          commitments: { fileBytes: 36, tableBytes: 98, entries: v("commitments").count, ...shape(v("commitments")), etag: tag("commitments") },
          nullifiers: { fileBytes: 7, tableBytes: 33, entries: v("nullifiers").count, ...shape(v("nullifiers")), etag: tag("nullifiers") },
          paths: { fileBytes: 32, tableBytes: 8192, ...shape(v("paths")), root: hex("a1"), openRoot: hex("a2"), etag: tag("paths") },
        }
      : {
          paths: { fileBytes: 32, tableBytes: 8192, leaves: v("paths").count, ...shape(v("paths")), root: hex("b1"), openRoot: hex("b2"), etag: tag("paths") },
          "first-coins": { fileBytes: 4, tableBytes: 64, entries: v("first-coins").count, ...shape(v("first-coins")), changed: v("first-coins").changed, etag: tag("first-coins") },
          "generation-paths": {
            fileBytes: 32,
            tableBytes: 8192,
            ...shape(v("generation-paths")),
            root: hex("b3"),
            openRoot: hex("b4"),
            changed: v("generation-paths").changed,
            etag: tag("generation-paths"),
          },
        };
  const json = {
    format: 1,
    genesis: chain.genesis,
    height: follower.height,
    blockHash: hex("b5"),
    blockTime: "2026-11-26T12:00:00Z",
    oldestHeight: oldest,
    globalTtl: 3600,
    ...(module === "mod-dust" ? { eraFirstHeight: chain.eraFirstHeight, parameters: { nightDustRatio: "5000000000", generationDecayRate: "8267", dustGracePeriodSeconds: "10800" } } : {}),
    profile: { name: profile.name, ring: profile.ring, cellBytes: profile.cellBytes, maxRows: profile.maxRows, maxCells: profile.maxCells, callRequests: profile.callRequests },
    ...names,
  };
  return parseManifest(module, JSON.stringify(json), [profile]);
}

/** A promise and its resolver, for a test that holds a hook until it lets it go. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
