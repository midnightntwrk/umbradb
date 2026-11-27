import { createHash } from "node:crypto";

import { PathsBuilder, type PathsBuilderOptions } from "../../../src/features/mod-shielded-paths/builder.js";
import type { ZswapRows } from "../../../src/features/mod-shielded-paths/rows.js";
import type { TreeHash } from "../../../src/private-sync/merkle/index.js";
import type { TableEngine } from "../../../src/private-sync/tables/follow/index.js";
import { placeRecord, type Profile, recordOfRow } from "../../../src/private-sync/tables/index.js";
import { type ChainFacts, type ReadSource, SubmoduleRegistry, SyncModuleCore } from "../../../src/private-sync/tables/module/index.js";
import { StandInEngine, type StandInTable } from "../../private-sync/tables/follow/stand-in-engine.js";
import { CommitmentsStandIn } from "./commitments-stand-in.js";

/**
 * `mod-shielded`'s core (22's library) with this submodule's builder and the stand-in of `commitments` over the same rows,
 * on the stand-in engine: what the acceptance tests run, a wallet reading through it.
 */

export const GENESIS = createHash("sha256").update("paths genesis").digest("hex");

/** Block h's time: 6 seconds a block from 2026-01-01. */
export const blockSeconds = (height: number): number => Date.UTC(2026, 0, 1) / 1000 + 6 * height;

/** The chain's facts of the tests: a hash per height, a time 6 s a block, `globalTtl` 14 days. */
export const CHAIN: ChainFacts = Object.freeze({
  block: async (height: number) => ({ hash: createHash("sha256").update(`block ${height}`).digest("hex"), time: blockSeconds(height) }),
  globalTtl: async () => 1_209_600,
});

export interface PathsCoreSetup {
  readonly rows: ZswapRows;
  readonly hash: TreeHash;
  readonly folder: string;
  readonly reads: ReadSource;
  readonly profile: Profile;
  readonly engine?: TableEngine;
  /** Without the stand-in of `commitments`. */
  readonly withoutCommitments?: boolean;
  /** Without this submodule. */
  readonly withoutPaths?: boolean;
  readonly startWithin?: number;
  readonly windowHeights?: number;
  readonly chunks?: Readonly<Record<string, number>>;
  readonly builder?: Partial<PathsBuilderOptions>;
}

export interface PathsCore {
  readonly core: SyncModuleCore;
  readonly paths: PathsBuilder;
  readonly commitments: CommitmentsStandIn;
  readonly engine: TableEngine;
  readonly logs: string[];
}

export function pathsCore(setup: PathsCoreSetup): PathsCore {
  const registry = new SubmoduleRegistry("mod-shielded");
  const commitments = new CommitmentsStandIn(setup.rows);
  const paths = new PathsBuilder({ hash: () => setup.hash, rows: setup.rows, ...setup.builder });
  if (setup.withoutCommitments !== true) registry.register(commitments.registration);
  if (setup.withoutPaths !== true) registry.register({ id: "mod-shielded-paths", names: { paths: ["file", "table"] }, builder: paths });
  const engine = setup.engine ?? new StandInEngine({ profile: setup.profile });
  const logs: string[] = [];
  const core = new SyncModuleCore({
    module: "mod-shielded",
    genesis: GENESIS,
    folder: setup.folder,
    engine,
    registry,
    reads: setup.reads,
    chain: CHAIN,
    profile: setup.profile,
    chunks: setup.chunks ?? { commitments: 2000, paths: 8 },
    log: (line) => logs.push(line),
    ...(setup.startWithin === undefined ? {} : { startWithin: setup.startWithin }),
    ...(setup.windowHeights === undefined ? {} : { windowHeights: setup.windowHeights }),
  });
  return { core, paths, commitments, engine, logs };
}

/** Tells the core each height from `from` to `to`, waiting for its work after each. */
export async function follow(core: SyncModuleCore, from: number, to: number, each?: (height: number) => void | Promise<void>): Promise<void> {
  for (let h = from; h <= to; h++) {
    core.tell(h);
    await core.idle();
    await each?.(h);
  }
}

/**
 * The cells of `row` across a stand-in table's served blocks, as a decoded answer gives them: what a wallet's decoding
 * yields, read from the engine (the stand-in's answer is drawn from the same cells and carries none of them).
 */
export function rowCells(table: StandInTable, profile: Profile, row: number): Uint16Array {
  const out = new Uint16Array(table.served * profile.ring);
  for (let b = 0; b < table.served; b++) {
    const cells = table.cellsOf(b);
    for (let c = 0; c < profile.ring; c++) out[b * profile.ring + c] = cells[c * table.rows + row]!;
  }
  return out;
}

/** Group `group`'s record from the `paths` table the core's follower serves now. */
export function groupRecord(core: SyncModuleCore, profile: Profile, group: number): Uint8Array {
  const view = core.follower!.view("paths");
  const place = placeRecord(profile, 8192, { rows: view.rows, tables: view.tables }, group);
  const table = core.follower!.name("paths").table(place.table)!.table as StandInTable;
  return recordOfRow(profile, 8192, { rows: view.rows, tables: view.tables }, group, rowCells(table, profile, place.row));
}
