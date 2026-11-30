import type { Profile } from "../../../src/private-sync/tables/index.js";

/** A seeded generator (mulberry32), so a property's inputs are the same at every run. */
export function seeded(seed: number): { next(): number; int(min: number, max: number): number } {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return { next, int: (min, max) => min + Math.floor(next() * (max - min + 1)) };
}

/** A profile of a small ring, so every cell of a table can be checked. */
export const TINY: Profile = Object.freeze({
  name: "tiny",
  ring: 16,
  cellBytes: 2,
  maxRows: 64,
  maxCells: 2 ** 12,
  callRequests: 8,
  headerBytes: 4,
  keyBytes: 64,
  queryBits: 9,
  answerBits: 5,
  answerDigestBytes: 4,
  maskBits: 10,
  packingBytes: 1000,
});
