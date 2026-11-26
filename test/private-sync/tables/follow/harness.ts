import { expect } from "vitest";

import {
  AnswerGate,
  bucketParts,
  bucketSlots,
  type EngineTable,
  keyedParts,
  ModuleFollower,
  type NameOptions,
  type NameView,
  type Nullifier,
  type TableEngine,
} from "../../../../src/private-sync/tables/follow/index.js";
import { type Manifest, parseManifest, type Profile, requestBytes, type SyncModule } from "../../../../src/private-sync/tables/index.js";
import { standInRequest } from "../stand-in.js";
import { type NameSpec, type TestChain } from "./chain.js";
import { StandInEngine, type StandInTable } from "./stand-in-engine.js";

/** The names of a `mod-shielded` test chain under `SMALL`. */
export const SHIELDED_NAMES: readonly NameSpec[] = [
  { name: "commitments", layout: "records", recordBytes: 98, initial: 1200, appended: [0, 40] },
  { name: "nullifiers", layout: "buckets", recordBytes: 36, initial: 1100, appended: [0, 30] },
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

/** A follower of a chain's names over `engine`, started at the chain's start. */
export function startFollower(
  chain: TestChain,
  engine: TableEngine,
  profile: Profile,
  options: { readonly sizing?: Readonly<Record<string, { chunk: number; margin?: number }>>; readonly gate?: AnswerGate; readonly onBuildError?: (name: string, error: unknown) => void } = {},
): Promise<ModuleFollower> {
  return ModuleFollower.start(
    { engine, profile, names: namesOf(chain, options.sizing), ...(options.gate === undefined ? {} : { gate: options.gate }), ...(options.onBuildError === undefined ? {} : { onBuildError: options.onBuildError }) },
    chain.start,
  );
}

/** Prepares and publishes the chain block at `height`. */
export async function follow(follower: ModuleFollower, chain: TestChain, height: number) {
  const prepared = await follower.prepare(height, chain.changesAt(height));
  return follower.publish(prepared);
}

/** The tables of `view`'s shape built whole from the chain's items of `name` at `height`, over `engine`. */
export async function wholeTables(engine: TableEngine, profile: Profile, chain: TestChain, name: string, view: NameView, height: number): Promise<EngineTable[]> {
  const spec = chain.specs.get(name)!;
  const blocks = view.cols / profile.ring;
  const tables: EngineTable[] = [];
  const base = { profile, recordBytes: spec.recordBytes, rows: view.rows, tables: view.tables, blocks, count: view.count, source: chain.source(name, 1000), height };
  let prefixes: Uint32Array | undefined;
  if (spec.layout === "buckets") prefixes = Uint32Array.from(chain.items(name, height) as Nullifier[], (n) => n.prefix);
  for (let k = 0; k < view.tables; k++) {
    const fill = { ...base, table: k };
    const parts =
      prefixes === undefined
        ? keyedParts(fill, spec.layout as "records" | "groups")
        : bucketParts({ ...fill, prefixes, placed: bucketSlots(prefixes, view.count, view.tables, Math.log2(view.rows)) });
    tables.push((await engine.build({ rows: view.rows, capacity: view.capacity, blocks: parts })).table);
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
  const names: Record<string, unknown> =
    module === "mod-shielded"
      ? {
          commitments: { fileBytes: 36, tableBytes: 98, entries: v("commitments").count, ...shape(v("commitments")), etag: hex("c1") },
          paths: { fileBytes: 32, tableBytes: 8192, ...shape(v("paths")), root: hex("a1"), openRoot: hex("a2"), etag: hex("c2") },
        }
      : {
          paths: { fileBytes: 32, tableBytes: 8192, leaves: v("paths").count, ...shape(v("paths")), root: hex("b1"), openRoot: hex("b2"), etag: hex("d1") },
          "first-coins": { fileBytes: 4, tableBytes: 64, entries: v("first-coins").count, ...shape(v("first-coins")), changed: v("first-coins").changed, etag: hex("d2") },
          "generation-paths": {
            fileBytes: 32,
            tableBytes: 8192,
            ...shape(v("generation-paths")),
            root: hex("b3"),
            openRoot: hex("b4"),
            changed: v("generation-paths").changed,
            etag: hex("d3"),
          },
        };
  const json = {
    format: 1,
    genesis: hex("9b"),
    height: follower.height,
    blockHash: hex("b5"),
    blockTime: "2026-11-26T12:00:00Z",
    oldestHeight: oldest,
    globalTtl: 3600,
    ...(module === "mod-dust" ? { eraFirstHeight: 1, parameters: { nightDustRatio: "5000000000", generationDecayRate: "8267", dustGracePeriodSeconds: "10800" } } : {}),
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
