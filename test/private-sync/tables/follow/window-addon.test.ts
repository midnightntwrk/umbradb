import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { instantiateIpirClient, type IpirRequest } from "../../../../src/private-sync/ipir-sp/client/index.js";
import type { IpirSpTable } from "../../../../src/private-sync/ipir-sp/index.js";
import { type ModuleFollower, PAST_FILE_EXTENSION, type TableEngine } from "../../../../src/private-sync/tables/follow/index.js";
import { HeightLeft, IPIR_SP_1, placeRecord, recordOfRow, requestBytes } from "../../../../src/private-sync/tables/index.js";
import { windowFolder } from "../../../../src/private-sync/tables/window-folder.js";
import { scriptedRandom, wasmBytes } from "../../ipir-sp/client/vectors.js";
import { addonOrSkip } from "../../ipir-sp/helpers.js";
import { type NameSpec, TestChain } from "./chain.js";
import { follow, startFollower, wholeTables } from "./harness.js";

/**
 * The window over the server's add-on, on `ipir-sp-1`: at every height of a short chain, every height of the window is
 * answered as tables built whole at that height answer, to a wallet's requests (which decode to the records then) and
 * to pseudo-random ones, and the masks of every block are that height's; the replaced blocks' states are stored to
 * files, and with a budget of one block most are read back from them. Skipped without the add-on unless
 * `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const p = IPIR_SP_1;
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** `mod-dust`'s names: the open block of `first-coins` fills; first coins and generation leaves rewritten in place. */
const DUST: readonly NameSpec[] = [
  { name: "paths", layout: "groups", recordBytes: 8192, initial: 3000, appended: [5, 15] },
  { name: "first-coins", layout: "records", recordBytes: 64, initial: 131_072 - 25, appended: [5, 15], rewrites: { count: [1, 3], offset: 60, length: 4 } },
  { name: "generation-paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "first-coins", rewrites: { count: [1, 3], offset: 0, length: 32 } },
];
const SIZING = { paths: { chunk: 110 }, "first-coins": { chunk: 110_000 }, "generation-paths": { chunk: 420 } };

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

/** One call to one table at one height, and what tables built whole at that height answered it with. */
interface Expected {
  readonly name: string;
  readonly table: number;
  readonly call: Uint8Array;
  readonly answers: Uint8Array;
  /** A wallet's call: its requests' states and the records they read, to decode the answers (once). */
  readonly reads?: { readonly decode: (answers: Uint8Array) => void };
  /** Each served block's masks. */
  readonly masks: readonly Uint8Array[];
}

/** The calls and their expected answers at the follower's height, from tables built whole there. */
async function expectedAt(follower: ModuleFollower, chain: TestChain, engine: TableEngine): Promise<Expected[]> {
  const height = follower.height;
  const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom(`window ${height}`).source });
  const out: Expected[] = [];
  for (const name of follower.names) {
    const view = follower.view(name);
    const spec = chain.specs.get(name)!;
    const whole = await wholeTables(engine, p, chain, name, view, height);
    for (let k = 0; k < view.tables; k++) {
      const built = whole[k] as IpirSpTable;
      const masks = Array.from({ length: built.info().blocks }, (_, b) => built.masks(b).bytes);
      const random = pseudoRandomCall(view.rows, built.info().setupId, `${name}/${k}/${height}`);
      out.push({ name, table: k, call: random, answers: await built.respond(random), masks });
      // A wallet reads the last record (or group) of the name and record 0 (group 0).
      const count = chain.count(name, height);
      const keys = spec.layout === "groups" ? [0, Math.floor((count - 1) / 256)] : [0, count - 1];
      const reads = keys
        .map((key) => ({ key, place: placeRecord(p, spec.recordBytes, { rows: view.rows, tables: view.tables }, key) }))
        .filter((r) => r.place.table === k);
      if (reads.length === 0) continue;
      const client = ipir.client({ rows: view.rows, cols: view.cols, masks: built.publishedMasks().bytes });
      const requests: IpirRequest[] = reads.map((r) => client.request(r.place.row));
      const call = new Uint8Array(requests.length * client.requestBytes);
      requests.forEach((r, i) => call.set(r.bytes, i * client.requestBytes));
      const items = chain.items(name, height);
      const decode = (answers: Uint8Array): void => {
        reads.forEach((read, i) => {
          const row = client.decode(requests[i]!.state, answers.subarray(i * client.responseBytes, (i + 1) * client.responseBytes));
          const record = recordOfRow(p, spec.recordBytes, { rows: view.rows, tables: view.tables }, read.key, row);
          if (spec.layout === "records") {
            expect(Buffer.from(record).equals(Buffer.from(items[read.key]!)), `${name} record ${read.key} at ${height}`).toBe(true);
          } else {
            for (let leaf = read.key * 256; leaf < Math.min(items.length, read.key * 256 + 256); leaf++) {
              const at = (leaf - read.key * 256) * 32;
              expect(Buffer.from(record.subarray(at, at + 32)).equals(Buffer.from(items[leaf]!)), `${name} leaf ${leaf} at ${height}`).toBe(true);
            }
          }
        });
      };
      out.push({ name, table: k, call, answers: await built.respond(call), reads: { decode }, masks });
    }
    for (const t of whole) t.release();
  }
  return out;
}

describe.skipIf(addon === undefined)(`the window over the server's add-on${skip}`, () => {
  it("answers every height of the window as tables built whole, its wallet's calls decoding to the records then", async () => {
    const chain = new TestChain("addon/window", DUST, 1000).grow(6);
    const dir = mkdtempSync(path.join(tmpdir(), "window-addon-"));
    dirs.push(dir);
    const files = (): string[] => readdirSync(dir).filter((n) => n.endsWith(PAST_FILE_EXTENSION));
    const pasts = addon!.pastCount();
    const tables = addon!.tableCount();
    // A budget of one block's state: the others are read from their files.
    const follower = await startFollower(chain, addon!, p, { sizing: SIZING, window: { folder: windowFolder(dir), heights: 4, loadedBytes: 40_000_000 } });
    const expected = new Map<number, Expected[]>([[1000, await expectedAt(follower, chain, addon!)]]);
    let fromFiles = 0;
    for (let h = 1001; h <= chain.height; h++) {
      const published = await follow(follower, chain, h);
      for (const g of published.left) expected.delete(g);
      expected.set(h, await expectedAt(follower, chain, addon!));
      await follower.settled();
      const report = follower.window();
      expect(report.loadedBytes).toBeLessThanOrEqual(40_000_000);
      expect(files()).toHaveLength(report.files);
      if (report.files > 1) fromFiles++;
      for (let g = follower.oldest; g <= h; g++) {
        for (const e of expected.get(g)!) {
          const at = `${e.name} table ${e.table} at ${g}, seen at ${h}`;
          const answers = await follower.answer({ name: e.name, table: e.table, height: g }, e.call);
          expect(Buffer.from(answers).equals(Buffer.from(e.answers)), `${at}: answers`).toBe(true);
          // A request's state is freed by its decode: decoded once, at its own height; later, the same bytes.
          if (g === h) e.reads?.decode(answers);
          for (let b = 0; b < e.masks.length; b++) {
            expect(Buffer.from(await follower.masks({ name: e.name, table: e.table, block: b, height: g })).equals(Buffer.from(e.masks[b]!)), `${at} block ${b}: masks`).toBe(true);
          }
        }
      }
      if (follower.oldest > 1000) {
        const e = expected.get(follower.oldest)![0]!;
        await expect(follower.answer({ name: e.name, table: 0, height: follower.oldest - 1 }, e.call)).rejects.toBeInstanceOf(HeightLeft);
      }
    }
    expect(fromFiles).toBeGreaterThan(0);
    expect(addon!.pastCount()).toBeGreaterThan(pasts);
    follower.close();
    expect(addon!.pastCount()).toBe(pasts);
    expect(addon!.tableCount()).toBe(tables);
    expect(files()).toEqual([]);
  }, 600_000);
});
