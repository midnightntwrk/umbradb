import { describe, expect, it } from "vitest";

import { bucketParts, defaultMargin, ITEMS_BETWEEN_YIELDS, ModuleFollower, prefixesOf, type RecordSource } from "../../../../src/private-sync/tables/follow/index.js";
import { HeightLeft } from "../../../../src/private-sync/tables/index.js";
import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { expectFollowedEqualsWhole, follow, requestsFor, startFollower } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/** The follower's edges: its defaults, sources that give the wrong items, a stale preparation, an answer the tables moved under. */

const p = SMALL;
const records = (initial: number): NameSpec => ({ name: "commitments", layout: "records", recordBytes: 98, initial, appended: [0, 0] });

describe("the margin when none is given", () => {
  it("is a twentieth of the chunk, at least 2,400 records or 10 groups, at most half the chunk; 16 places in a bucket", () => {
    expect(defaultMargin("records", 28_000)).toBe(2400);
    expect(defaultMargin("records", 110_000)).toBe(5500);
    expect(defaultMargin("records", 1000)).toBe(500);
    expect(defaultMargin("groups", 110)).toBe(10);
    expect(defaultMargin("groups", 38_000)).toBe(1900);
    expect(defaultMargin("groups", 8)).toBe(4);
    expect(defaultMargin("groups", 1)).toBe(1);
    expect(defaultMargin("buckets", 28_000)).toBe(16);
  });

  it("is the one a name follows with", async () => {
    const chain = new TestChain("margin", [records(10)], 1);
    const engine = new StandInEngine({ profile: p });
    const follower = await ModuleFollower.start({ engine, profile: p, names: [{ name: "commitments", layout: "records", recordBytes: 98, chunk: 1000, source: chain.source("commitments") }] }, 1);
    expect(follower.name("commitments").margin).toBe(500);
    expect(follower.name("commitments").height).toBe(1);
    follower.close();
    follower.close();
  });
});

describe("a source that gives the wrong items", () => {
  const source = (count: number, give: number, size = 98): RecordSource => ({
    count: () => count,
    read: () => [Array.from({ length: give }, () => new Uint8Array(size))],
  });
  it("refuses more items than asked, fewer, and items of another size", async () => {
    const engine = new StandInEngine({ profile: p });
    const run = (s: RecordSource, layout: "records" | "buckets" | "groups" = "records", recordBytes = 98) =>
      ModuleFollower.start({ engine, profile: p, names: [{ name: "n", layout, recordBytes, chunk: 100, margin: 1, source: s }] }, 1).catch((e: unknown) => e);
    expect(String(await run(source(5, 6)))).toMatch(/gave 6 items of \[0, 5\)/);
    expect(String(await run(source(5, 4)))).toMatch(/gave 4 items/);
    expect(String(await run(source(5, 5, 97)))).toMatch(/a record is 98 bytes/);
    expect(String(await run(source(5, 5, 31), "groups", 8192))).toMatch(/a leaf is 32 bytes/);
    expect(String(await run(source(-1, 0)))).toMatch(/counts -1 items/);
    const nullifiers = (count: number, give: number, shift = 0): RecordSource => ({
      count: () => count,
      read: (_h, first, end) => [Array.from({ length: Math.min(give, end - first) }, (_, i) => ({ prefix: (first + i + shift) * 7919, record: new Uint8Array(36) }))],
    });
    expect(String(await run(nullifiers(5, 4), "buckets", 36))).toMatch(/gave 4 nullifiers/);
    let reads = 0;
    const moving: RecordSource = {
      count: () => 3,
      read: (_h, first, end) => [Array.from({ length: end - first }, (_, i) => ({ prefix: (first + i + (reads++ > 0 ? 1 : 0)) * 7919, record: new Uint8Array(36) }))],
    };
    expect(String(await run(moving, "buckets", 36))).toMatch(/has the prefix/);
    const badRecord: RecordSource = { count: () => 1, read: () => [[{ prefix: 1, record: new Uint8Array(35) }]] };
    expect(String(await run(badRecord, "buckets", 36))).toMatch(/record is 36 bytes/);
    expect(engine.tableCount()).toBe(0);
  });

  it("fills a piece of more items than one turn takes, yielding inside it", async () => {
    // 65,536 leaves in one piece: 256 groups, a full table of the small profile; with its chunk, two tables.
    const leaves: NameSpec = { name: "paths", layout: "groups", recordBytes: 8192, initial: 65_536, appended: [0, 0] };
    const chain = new TestChain("one piece", [leaves], 1);
    const engine = new StandInEngine({ profile: p });
    const one: RecordSource = { count: (h) => chain.count("paths", h), read: (h, first, end) => [chain.items("paths", h).slice(first, end) as Uint8Array[]] };
    const follower = await ModuleFollower.start({ engine, profile: p, names: [{ name: "paths", layout: "groups", recordBytes: 8192, chunk: 8, margin: 1, source: one }] }, 1);
    expect(follower.view("paths").tables).toBe(2);
    await expectFollowedEqualsWhole(follower, chain, p);
    follower.close();
  });
});

describe("a piece of nullifiers longer than one turn takes", () => {
  const count = 2 * ITEMS_BETWEEN_YIELDS + 6_000;
  const nullifiers = Array.from({ length: count }, (_, i) => ({ prefix: Math.imul(i + 1, 2654435761) >>> 0, record: new Uint8Array(36) }));
  const onePiece: RecordSource = { count: () => count, read: (_h, first, end) => [nullifiers.slice(first, end)] };

  it("is read for its prefixes with the event loop let in inside it", async () => {
    let turns = 0;
    let spinning = true;
    const spin = (): void => {
      turns++;
      if (spinning) setImmediate(spin);
    };
    setImmediate(spin);
    const prefixes = await prefixesOf(onePiece, 1, count);
    spinning = false;
    // At 65,536 and 131,072 items, and after the piece.
    expect(turns).toBeGreaterThanOrEqual(3);
    expect(prefixes[count - 1]).toBe(nullifiers[count - 1]!.prefix);
  });

  it("is filled into a block with the event loop let in inside it", async () => {
    let busy = 0;
    const prefixes = Uint32Array.from(nullifiers, (n) => n.prefix);
    // Every nullifier at slot 0 of its bucket: block 0's chain range is the whole piece.
    const placed = { slots: new Uint32Array(count), loads: new Uint32Array(256), fullest: 1 };
    const parts = bucketParts({ profile: p, recordBytes: 36, rows: 256, tables: 1, table: 0, blocks: 1, count, source: onePiece, height: 1, onBusy: () => void busy++, prefixes, placed });
    let blocks = 0;
    for await (const part of parts) blocks += part.length / (256 * p.ring);
    expect(blocks).toBe(1);
    expect(busy).toBe(3);
  });
});

describe("a preparation and an answer the tables moved under", () => {
  it("refuses to serve a chain block prepared for tables a switch replaced", async () => {
    const chain = new TestChain("stale", [records(3000)], 1);
    chain.push({ commitments: { appended: Array.from({ length: 1700 }, () => new Uint8Array(98).fill(1)) } });
    chain.push({ commitments: { appended: [new Uint8Array(98).fill(2)] } });
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p, { sizing: { commitments: { chunk: 2000, margin: 1000 } } });
    await follow(follower, chain, 2);
    await follower.settled();
    const name = follower.name("commitments");
    expect(name.building).toBe("ready");
    const first = await name.prepare(3, chain.changesAt(3));
    const second = await name.prepare(3, chain.changesAt(3));
    name.serve(first);
    expect(() => name.serve(second)).toThrow(expect.objectContaining({ kind: "stale" }));
    name.discard(second);
    follower.close();
  });

  it("answers HeightLeft when the table's generation moved after the follower recorded it", async () => {
    const chain = new TestChain("generation", [records(10)], 1);
    const follower = await startFollower(chain, new StandInEngine({ profile: p }), p);
    const table = follower.name("commitments").table(0)!.table;
    table.serve([await table.prepareBlock(0)]);
    const error = await follower.answer({ name: "commitments", table: 0, height: 1 }, requestsFor(p, 256)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HeightLeft);
    follower.close();
  });
});
