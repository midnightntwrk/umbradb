import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { instantiateIpirClient, type IpirRequest } from "../../../../src/private-sync/ipir-sp/client/index.js";
import type { IpirSpTable } from "../../../../src/private-sync/ipir-sp/index.js";
import { type EngineTable, type ModuleFollower, type Nullifier, type TableEngine } from "../../../../src/private-sync/tables/follow/index.js";
import { IPIR_SP_1, placeNullifier, placeRecord, recordOfRow, requestBytes } from "../../../../src/private-sync/tables/index.js";
import { scriptedRandom, wasmBytes } from "../../ipir-sp/client/vectors.js";
import { addonOrSkip } from "../../ipir-sp/helpers.js";
import { type NameSpec, TestChain } from "./chain.js";
import { deferred, follow, startFollower, wholeTables } from "./harness.js";

/**
 * The follower over the server's add-on, on the design's profile `ipir-sp-1`: a table followed block by block over a
 * test chain equals one built whole at every height, by its served blocks, its masks block by block, and its answers
 * to requests of the wallet's client (which decode to the chain's records) and to requests of pseudo-random words
 * (which read every cell and every block's compiled matrix). Skipped without the add-on unless
 * `UMBRADB_IPIR_SP_REQUIRED=1` (the `ipir-sp` workflow builds it first).
 */

const { addon, skip } = addonOrSkip();
const p = IPIR_SP_1;

/** `mod-shielded`'s names near the edges at 2,048 rows: the open block of `commitments` fills, and a group starts. */
const SHIELDED: readonly NameSpec[] = [
  { name: "commitments", layout: "records", recordBytes: 98, initial: 83_968 - 30, appended: [5, 15] },
  { name: "nullifiers", layout: "buckets", recordBytes: 36, initial: 2000, appended: [5, 15] },
  { name: "paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "commitments" },
];

/** `mod-dust`'s names: the open block of `first-coins` fills; first coins and generation leaves rewritten in place. */
const DUST: readonly NameSpec[] = [
  { name: "paths", layout: "groups", recordBytes: 8192, initial: 3000, appended: [5, 15] },
  { name: "first-coins", layout: "records", recordBytes: 64, initial: 131_072 - 25, appended: [5, 15], rewrites: { count: [1, 3], offset: 60, length: 4 } },
  { name: "generation-paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "first-coins", rewrites: { count: [1, 3], offset: 0, length: 32 } },
];

const SIZING = { commitments: { chunk: 28_000 }, nullifiers: { chunk: 28_000 }, paths: { chunk: 110 }, "first-coins": { chunk: 110_000 }, "generation-paths": { chunk: 420 } };

/** `count` requests of the profile's magic, `setupId` and words drawn from `label`: canonical, so answered. */
function pseudoRandomCall(rows: number, setupId: Uint8Array, label: string, count = 2): Uint8Array {
  const each = requestBytes(p, rows);
  const call = new Uint8Array(count * each);
  for (let i = 0; i < count; i++) {
    call.set(new TextEncoder().encode("RNQ3"), i * each);
    call.set(setupId, i * each + 4);
    for (let at = i * each + 36, n = 0; at < (i + 1) * each; at += 32, n++) {
      const words = createHash("sha256").update(`${label}/${i}/${n}`).digest();
      call.set(words.subarray(0, Math.min(32, (i + 1) * each - at)), at);
    }
  }
  return call;
}

/** The rows a wallet reads to check a name: the rows of its last records (of the last group), and of key 0. */
function rowsToRead(chain: TestChain, name: string, height: number, rows: number, tables: number): { table: number; row: number; key?: number }[] {
  const spec = chain.specs.get(name)!;
  const layout = { rows, tables };
  if (spec.layout === "buckets") {
    return (chain.items(name, height) as Nullifier[]).slice(-2).map((n) => placeNullifier(p, layout, n.prefix));
  }
  const count = chain.count(name, height);
  const keys = spec.layout === "groups" ? [Math.floor((count - 1) / 256)] : [count - 1, count - 2, 0];
  return keys.map((key) => {
    const place = placeRecord(p, spec.recordBytes, layout, key);
    return { table: place.table, row: place.row, key };
  });
}

/**
 * Every table of every name equals one built whole at the followed shape: blocks served, each block's masks (kept by
 * the follower and served by the add-on), the answers to a wallet's requests (decoded to the chain's records) and to
 * pseudo-random requests.
 */
async function expectEqualsWhole(follower: ModuleFollower, chain: TestChain, engine: TableEngine): Promise<void> {
  const height = follower.height;
  const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom(`follow ${height}`).source });
  for (const name of follower.names) {
    const view = follower.view(name);
    const whole = await wholeTables(engine, p, chain, name, view, height);
    const spec = chain.specs.get(name)!;
    for (let k = 0; k < view.tables; k++) {
      const at = `${name} table ${k} at ${height}`;
      const followed = follower.name(name).table(k)!.table as IpirSpTable;
      const built = whole[k] as IpirSpTable;
      expect(followed.info().blocks, `${at}: blocks`).toBe(built.info().blocks);
      for (let b = 0; b < built.info().blocks; b++) {
        expect(Buffer.from(follower.name(name).masks(k, b)!).equals(Buffer.from(built.masks(b).bytes)), `${at} block ${b}: masks`).toBe(true);
        expect(Buffer.from(followed.masks(b).bytes).equals(Buffer.from(built.masks(b).bytes)), `${at} block ${b}: masks served`).toBe(true);
      }
      const random = pseudoRandomCall(view.rows, followed.info().setupId, `${name}/${k}/${height}`);
      expect(Buffer.from(await follower.answer({ name, table: k, height }, random)).equals(Buffer.from(await built.respond(random))), `${at}: pseudo-random answers`).toBe(true);
      const client = ipir.client({ rows: view.rows, cols: view.cols, masks: followed.publishedMasks().bytes });
      const reads = rowsToRead(chain, name, height, view.rows, view.tables).filter((r) => r.table === k);
      if (reads.length > 0) {
        const requests: IpirRequest[] = reads.map((r) => client.request(r.row));
        const call = new Uint8Array(requests.length * client.requestBytes);
        requests.forEach((r, i) => call.set(r.bytes, i * client.requestBytes));
        const answers = await follower.answer({ name, table: k, height }, call);
        expect(Buffer.from(answers).equals(Buffer.from(await built.respond(call))), `${at}: a wallet's answers`).toBe(true);
        reads.forEach((read, i) => {
          const row = client.decode(requests[i]!.state, answers.subarray(i * client.responseBytes, (i + 1) * client.responseBytes));
          if (spec.layout === "records") {
            const record = recordOfRow(p, spec.recordBytes, { rows: view.rows, tables: view.tables }, read.key!, row);
            expect(Buffer.from(record).equals(Buffer.from(chain.items(name, height)[read.key!] as Uint8Array)), `${at}: record ${read.key}`).toBe(true);
          } else if (spec.layout === "groups") {
            const leaves = chain.items(name, height) as Uint8Array[];
            const group = read.key!;
            const record = recordOfRow(p, 8192, { rows: view.rows, tables: view.tables }, group, row);
            for (let leaf = group * 256; leaf < Math.min(leaves.length, group * 256 + 256); leaf++) {
              const at32 = (leaf - group * 256) * 32;
              expect(Buffer.from(record.subarray(at32, at32 + 32)).equals(Buffer.from(leaves[leaf]!)), `${at}: leaf ${leaf}`).toBe(true);
            }
          }
        });
        client.free();
      }
    }
    for (const t of whole) t.release();
  }
}

describe.skipIf(addon === undefined)(`the follower over the server's add-on${skip}`, () => {
  for (const [module, names, heights] of [
    ["mod-shielded", SHIELDED, 5],
    ["mod-dust", DUST, 4],
  ] as const) {
    it(`equals tables built whole at every height: ${module}`, async () => {
      const chain = new TestChain(`addon/${module}`, names, 1000).grow(heights);
      const engine: TableEngine = addon!;
      const follower = await startFollower(chain, engine, p, { sizing: SIZING });
      const tables = addon!.tableCount();
      let opened = false;
      await expectEqualsWhole(follower, chain, engine);
      for (let h = 1001; h <= chain.height; h++) {
        const published = await follow(follower, chain, h);
        if (published.names.some((n) => n.blocks.some((b) => b.block > 0 && n.name !== "paths" && n.name !== "generation-paths"))) opened = true;
        await expectEqualsWhole(follower, chain, engine);
      }
      expect(opened).toBe(true);
      follower.close();
      expect(addon!.tableCount()).toBe(tables - follower.names.length);
    }, 300_000);
  }

  it("switches to a layout built in the background, the first coins appended and rewritten meanwhile caught up", async () => {
    // 900 records short of a block at 2,048 rows, a chunk of 600 and a margin of 500: the next layout starts building
    // a few heights in, and is held while three more heights, with first coins rewritten in place, are published.
    const spec: NameSpec = {
      name: "first-coins",
      layout: "records",
      recordBytes: 64,
      initial: 131_072 - 900,
      appended: [80, 120],
      rewrites: { count: [1, 4], offset: 60, length: 4 },
    };
    const chain = new TestChain("addon/switch", [spec], 1000).grow(12);
    const hold = deferred();
    let holding = true;
    const engine: TableEngine = {
      build: async (input) => {
        const built = await addon!.build(input);
        if (input.pool === "build" && holding) await hold.promise;
        return built;
      },
    };
    const follower = await startFollower(chain, engine, p, { sizing: { "first-coins": { chunk: 600, margin: 500 } } });
    const name = follower.name("first-coins");
    const before = follower.view("first-coins");
    let held = 0;
    let rewritten = 0;
    let switchedAt = 0;
    await expectEqualsWhole(follower, chain, addon!);
    for (let h = 1001; h <= chain.height; h++) {
      if (held === 3 && holding) {
        holding = false;
        hold.resolve();
        await follower.settled();
        expect(name.building).toBe("ready");
      }
      // A height published while the build is held is kept for the switch to catch up with.
      const kept = holding && name.building === "running";
      const published = await follow(follower, chain, h);
      if (kept) {
        held++;
        rewritten += (chain.changesAt(h)["first-coins"]!.rewritten ?? []).length;
      }
      if (published.names[0]!.switched) switchedAt = h;
      await expectEqualsWhole(follower, chain, addon!);
    }
    expect(held).toBe(3);
    expect(rewritten).toBeGreaterThanOrEqual(3);
    expect(switchedAt).toBeGreaterThan(0);
    const after = follower.view("first-coins");
    expect(after.rows * after.capacity).toBeGreaterThan(before.rows * before.capacity);
    follower.close();
  }, 600_000);

  it("leaves a table that received nothing as it was, and the engine prepared nothing for it", async () => {
    const chain = new TestChain("addon/nothing", SHIELDED, 10);
    chain.push({ commitments: { appended: [new Uint8Array(98).fill(4)] }, paths: { appended: [new Uint8Array(32).fill(5)] } });
    const follower = await startFollower(chain, addon!, p, { sizing: SIZING });
    const nullifiers = follower.name("nullifiers").table(0)!.table as EngineTable & IpirSpTable;
    const generation = nullifiers.info().generation;
    const published = await follow(follower, chain, 11);
    expect(published.names.find((n) => n.name === "nullifiers")!.blocks).toEqual([]);
    expect(nullifiers.info().generation).toBe(generation);
    expect(published.names.find((n) => n.name === "commitments")!.blocks.map((b) => b.compileMs > 0)).toEqual([true]);
    follower.close();
  }, 120_000);
});
