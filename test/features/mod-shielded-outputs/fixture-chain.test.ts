import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MOD_SHIELDED_COMMITMENTS } from "../../../src/features/mod-shielded-commitments/mod-shielded-commitments.js";
import { MOD_SHIELDED_OUTPUTS } from "../../../src/features/mod-shielded-outputs/mod-shielded-outputs.js";
import { IPIR_SP_1, placeRecord, readRecord, recordOfRow } from "../../../src/private-sync/tables/index.js";
import { StandInEngine, type StandInTable } from "../../private-sync/tables/follow/stand-in-engine.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { standInScheme } from "../../private-sync/tables/stand-in.js";
import { PROCESS_BACKENDS, type ProcessDatabase } from "../../runner/process-backends.js";
import { type ChainRun, manifestAt, startChain } from "../mod-shielded-commitments/chain-harness.js";
import { standInShielded } from "../mod-shielded/harness.js";
import { FIXTURE_COUNTS, FIXTURE_HEAD, type FixtureChain, fixtureChain } from "../mod-shielded/fixture-chain.js";
import { readHeight, sendCalls } from "./sync.js";
import { type SettledCoin, settle } from "./wallet.js";

/**
 * `mod-shielded-outputs` in the process over the fixture chain (`../mod-shielded/fixture-chain.ts`, real v9 transactions
 * applied by `core-ledger-state`), on both backends, with `mod-shielded` over the stand-in engine at `ipir-sp-1` and
 * `mod-shielded-commitments` for the file part. The stand-in engine answers stand-in requests and decodes nothing, so
 * the wallet sends its calls (full and short) through the query route and cuts its records from the cells of the table
 * the engine holds: the records of positions below a height's entries are the same at every later height. At each height
 * of the window each wallet scans the file to that height's entries, reads every candidate's record, decrypts it and
 * recomputes its commitment: its coins are exactly the outputs the chain gave it below the height's entries. Without
 * this submodule `commitments` is absent and its query route answers 404. The same with real requests and answers is
 * `./addon.test.ts`.
 */

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

let chain: FixtureChain;
beforeAll(async () => {
  chain = await fixtureChain();
}, 300_000);

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

/** A stored output, as the wallets' expectations read it. */
export interface FixtureOutput {
  readonly height: number;
  readonly position: number;
  readonly commitment: string;
  readonly ciphertext: Uint8Array | null;
}

/** The stored outputs, in tree order. */
export async function fixtureOutputs(db: ProcessDatabase): Promise<FixtureOutput[]> {
  const rows = await db.query(
    `SELECT height::int AS height, tree_index::int AS position, commitment, ciphertext FROM core_ledger_state.events
     WHERE kind = 'zswap-output' ORDER BY tree_index`,
  );
  return rows.map((row) => ({
    height: Number(row.height),
    position: Number(row.position),
    commitment: hex(row.commitment as Uint8Array),
    ciphertext: row.ciphertext === null ? null : Uint8Array.from(row.ciphertext as Uint8Array),
  }));
}

/** The record of position `key` from the cells of the stand-in table the engine holds. */
function engineRecord(engine: StandInEngine, rows: number, key: number): Uint8Array {
  expect(engine.live.size).toBe(1);
  const table = [...engine.live][0]! as StandInTable;
  const place = placeRecord(IPIR_SP_1, 98, { rows, tables: 1 }, key);
  const cells = new Uint16Array(table.served * IPIR_SP_1.ring);
  for (let b = 0; b < table.served; b++) {
    const block = table.cellsOf(b);
    for (let c = 0; c < IPIR_SP_1.ring; c++) cells[b * IPIR_SP_1.ring + c] = block[c * table.rows + place.row]!;
  }
  return recordOfRow(IPIR_SP_1, 98, { rows, tables: 1 }, key, cells);
}

describe.each(PROCESS_BACKENDS)("mod-shielded-outputs over the fixture chain on $name, on the stand-in engine", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("gives each wallet exactly its coins at every height of the window: every candidate read, decrypted and checked", async () => {
    const db = await backend.database();
    const engine = new StandInEngine({ profile: IPIR_SP_1 });
    const run: ChainRun = await startChain(db, chain.scenario.records, [standInShielded(engine), MOD_SHIELDED_COMMITMENTS, MOD_SHIELDED_OUTPUTS], {
      "mod-shielded": { folder: folder(), chunks: { commitments: 2000 } },
    });
    try {
      const head = await manifestAt(run, FIXTURE_HEAD);
      expect(head.commitments).toMatchObject({ fileBytes: 36, tableBytes: 98, entries: FIXTURE_COUNTS.outputs, tables: 1, rows: 2048, cols: 2048 });
      const outputs = await fixtureOutputs(db);
      expect(outputs.map((o) => o.position)).toEqual(Array.from({ length: FIXTURE_COUNTS.outputs }, (_, i) => i));
      const rows = head.commitments.rows as number;
      // The table holds every output's record.
      for (const o of outputs) expect(hex(engineRecord(engine, rows, o.position)), `record ${o.position}`).toBe(hex(readRecord(Buffer.from(o.commitment, "hex"), o.ciphertext)));
      const owned = (name: "A" | "B", below: number): FixtureOutput[] => outputs.filter((o) => o.position < below && chain.received[name].includes(o.commitment));
      let heights = 0;
      for (let h = head.oldestHeight as number; h <= FIXTURE_HEAD; h++) {
        // The full calls' sizes at the height, of both wallets: one size whatever each reads.
        const sizes = new Set<number>();
        for (const name of ["A", "B"] as const) {
          const wallet = chain.wallets[name];
          const keys = { secret: wallet.secret, coinPublicKey: wallet.keys.coinPublicKey };
          const read = await readHeight(run, h, wallet.secret);
          const entries = read.manifest.names.commitments!.entries!;
          const mine = owned(name, entries);
          expect(read.matches, `${name}'s matches at ${h}`).toEqual(mine.map((o) => o.position));
          // The other wallet's entries as candidates too, as if their 4 bytes had matched: read with the wallet's own, and
          // dropped by the check.
          const other = owned(name === "A" ? "B" : "A", entries).map((o) => o.position);
          const candidates = [...read.matches, ...other];
          for (const call of ["full", "short"] as const) {
            const sent = await sendCalls(run, read.manifest, candidates, call, { request: (setup, row) => standInScheme.request(setup as never, row) });
            for (const s of sent) if (call === "full") sizes.add(s.bodyBytes);
            expect(sent.length, `${call} calls at ${h}`).toBe(call === "short" && candidates.length === 0 ? 0 : 1);
            // One request a row: 41 records lie side by side in a row of a column block.
            const rowsRead = new Set(candidates.map((p) => placeRecord(IPIR_SP_1, 98, { rows, tables: 1 }, p).row));
            expect(sent.flatMap((s) => s.answers.filter((a) => a.real)).length).toBe(rowsRead.size);
          }
          const settled = new Map<number, SettledCoin>();
          for (const p of candidates) {
            const result = settle(read.file.subarray(36 * p, 36 * p + 36), engineRecord(engine, rows, p), keys);
            if ("coin" in result) settled.set(p, result);
            else expect(other, `${name}'s candidate ${p} at ${h}: ${result.reason}`).toContain(p);
          }
          expect([...settled.keys()], `${name}'s coins at ${h}`).toEqual(mine.map((o) => o.position));
          for (const o of mine) expect(settled.get(o.position)!.commitment, `${name}'s coin ${o.position}`).toBe(o.commitment);
          // None of the other wallet's candidates is this wallet's.
          for (const p of other) expect(settled.has(p)).toBe(false);
        }
        expect(sizes.size, `full calls at ${h}`).toBe(1);
        heights++;
      }
      expect(heights).toBeGreaterThanOrEqual(2);
      // At the head: the coins' values are those the chain paid each wallet, and each coin a wallet still holds is one.
      for (const name of ["A", "B"] as const) {
        const wallet = chain.wallets[name];
        const read = await readHeight(run, FIXTURE_HEAD, wallet.secret);
        const coins = read.matches.map((p) => settle(read.file.subarray(36 * p, 36 * p + 36), engineRecord(engine, rows, p), { secret: wallet.secret, coinPublicKey: wallet.keys.coinPublicKey }) as SettledCoin);
        const values = coins.map((c) => c.coin.value).sort((a, b) => Number(a - b));
        expect(values, name).toEqual(name === "A" ? [7n, 8n, 9n, 50n, 60n, 70n, 100n, 200n, 300n] : [1n, 40n, 50n, 60n, 200n]);
        for (const held of wallet.local.coins) {
          expect(coins.some((c) => c.coin.nonce === held.nonce && c.coin.type === held.type && c.coin.value === held.value), `${name} holds ${held.value}`).toBe(true);
        }
      }
    } finally {
      await run.close();
    }
  }, 600_000);

  it("leaves commitments out without this submodule: its query route answers 404, its file route too", async () => {
    const db = await backend.database();
    const run = await startChain(db, chain.scenario.records, [standInShielded(), MOD_SHIELDED_COMMITMENTS], { "mod-shielded": { folder: folder() } });
    try {
      const manifest = await manifestAt(run, FIXTURE_HEAD);
      expect(Object.keys(manifest)).not.toContain("commitments");
      const query = await run.get(`/mod-shielded/${FIXTURE_HEAD}/query/commitments?genesis=${manifest.genesis}`, { method: "POST", body: new Uint8Array(8) });
      expect(query.status).toBe(404);
      const masks = await run.get(`/mod-shielded/${FIXTURE_HEAD}/masks/commitments/0/0?genesis=${manifest.genesis}`);
      expect(masks.status).toBe(404);
      expect((await run.get("/mod-shielded/file/commitments")).status).toBe(404);
    } finally {
      await run.close();
    }
  }, 600_000);
});
