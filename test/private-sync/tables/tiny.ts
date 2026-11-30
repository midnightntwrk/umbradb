import { type Manifest, parseManifest, type SyncModule } from "../../../src/private-sync/tables/index.js";
import { TINY } from "./random.js";

/**
 * Manifests of the small test profile `tiny` (ring 16, 8 requests a call), whose requests, answers and masks are a few
 * bytes, so an HTTP exchange of a whole call can be written out. Not a profile of the design: named so wherever used.
 */

const HEX = (byte: string): string => byte.repeat(32);
const PROFILE = { name: TINY.name, ring: TINY.ring, cellBytes: TINY.cellBytes, maxRows: TINY.maxRows, maxCells: TINY.maxCells, callRequests: TINY.callRequests };

/** The genesis of the tiny manifests. */
export const TINY_GENESIS = HEX("9a");

/** A `tiny` manifest of `module` at `height`, its window from `oldest`, with `names` as given. */
export function tinyManifest(module: SyncModule, height: number, oldest: number, names: Record<string, unknown>, top: Record<string, unknown> = {}): Manifest {
  const json = {
    format: 1,
    genesis: TINY_GENESIS,
    height,
    blockHash: HEX("b1"),
    blockTime: "2026-11-24T12:00:00Z",
    oldestHeight: oldest,
    globalTtl: 3600,
    ...(module === "mod-dust" ? { eraFirstHeight: 50, parameters: { nightDustRatio: "5000000000", generationDecayRate: "8267", dustGracePeriodSeconds: "10800" } } : {}),
    ...top,
    profile: PROFILE,
    ...names,
  };
  return parseManifest(module, JSON.stringify(json), [TINY]);
}

/** A `tiny` `mod-shielded` manifest with only `commitments`: `entries` records in `tables` tables of 16 × 64 cells. */
export const tinyShielded = (height = 100, oldest = 81, entries = 10, tables = 1): Manifest =>
  tinyManifest("mod-shielded", height, oldest, {
    commitments: { fileBytes: 36, tableBytes: 98, entries, tables, rows: 16, cols: 64, etag: HEX("c0") },
  });

/** A `tiny` `mod-dust` manifest with only `first-coins`: 10 records in one table of 16 × 32 cells. */
export const tinyDust = (height = 100, oldest = 81): Manifest =>
  tinyManifest("mod-dust", height, oldest, {
    "first-coins": { fileBytes: 4, tableBytes: 64, entries: 10, tables: 1, rows: 16, cols: 32, changed: [[height, height]], etag: HEX("d0") },
  });
