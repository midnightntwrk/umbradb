import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CORE_UNSHIELDED,
  coreUnshielded,
  OUTPUTS_TABLE,
  TOTALS_TABLE,
  UNSHIELDED_CHANGES_ITEM,
  UNSHIELDED_MIGRATIONS,
  type UnshieldedBlockChange,
  unshieldedChangesItemOf,
  unshieldedChangesOf,
  writeUnshieldedBlock,
} from "../../src/backbone/core-unshielded/index.js";
import type { Database } from "../../src/db/api.js";
import type { BlockContext } from "../../src/modules/declaration.js";
import { BACKENDS } from "../db/backends.js";
import { hex, type Ledger } from "../ledger/adapter-fixtures.js";
import { NIGHT_HEX, OTHER_TOKEN_HEX, type RecordedBlock, recordedChain, totalsOf } from "../ledger/unshielded-fixtures.js";
import { dustBlock } from "./dust-modules.js";

/**
 * `core-unshielded`: the unshielded outputs of a chain, from the adapter's changes of each transaction
 * (`ParsedTransaction.unshielded`), `segment-results` and `tx-results`. The blocks are a chain built with each vendored
 * package and applied through its adapter (`../ledger/unshielded-fixtures.ts`, `recordedChain`): claims, the outcomes
 * `success`, `partial` and `failure`, a transaction the chain reports failed, and an output created and spent in one
 * block. The oracle is the ledger's own set of unspent outputs after each block.
 * - the applied changes of each block give the ledger's set, for the four vendored builds;
 * - the table on PostgreSQL and PGlite: its unspent rows are the ledger's set after every block and its totals the
 *   ledger's, a spent row says where it was spent;
 * - each refusal: a created output dropped or made up (the totals), a spend that matches no unspent row, a key stored
 *   twice, changes the adapter did not read.
 */

const LEDGERS: readonly Ledger[] = ["v8", "v9-rc3", "v9-rc5", "v9"];
const LONG = 240_000;

const chains = new Map<Ledger, Awaited<ReturnType<typeof recordedChain>>>();
beforeAll(async () => {
  for (const ledger of LEDGERS) chains.set(ledger, await recordedChain(ledger));
}, LONG);
const chainOf = (ledger: Ledger) => chains.get(ledger) as Awaited<ReturnType<typeof recordedChain>>;

/** The block context `core-unshielded` reads of a recorded block: the three items it takes its changes from. */
function contextOf(ledger: Ledger, recorded: RecordedBlock, items: Record<string, unknown> = {}): BlockContext {
  return dustBlock(recorded.height, undefined, ledger === "v8" ? "v8" : "v9", {
    "block-parsed": { ledger, transactions: recorded.transactions },
    "segment-results": recorded.results,
    "tx-results": recorded.outcomes,
    "unshielded-totals": recorded.totals,
    ...items,
  });
}

const textOf = (change: { intentHash: Uint8Array; outputNo: number; owner: Uint8Array; tokenType: Uint8Array; value: bigint }): string =>
  `${hex(change.intentHash)}:${change.outputNo}:${hex(change.owner)}:${hex(change.tokenType)}:${change.value}`;

/** The set after `changes`, applied in order to `set`; throws on a spend of an output it lacks and on one it holds. */
function applyTo(set: Set<string>, changes: readonly UnshieldedBlockChange[]): void {
  for (const change of changes) {
    const text = textOf(change);
    if (change.kind === "spent") {
      if (!set.delete(text)) throw new Error(`a spend of ${text}, which the set does not hold`);
    } else {
      if (set.has(text)) throw new Error(`a second ${text}`);
      set.add(text);
    }
  }
}

describe.each(LEDGERS)("core-unshielded's changes of a %s chain", (ledger) => {
  it("each block's applied changes give the ledger's own set of unspent outputs after it", () => {
    const set = new Set<string>();
    for (const recorded of chainOf(ledger).blocks) {
      applyTo(set, unshieldedChangesOf(contextOf(ledger, recorded)));
      expect([...set].sort(), `after block ${recorded.height} (${recorded.what})`).toEqual(recorded.set);
      expect(totalsOf([...set]), `after block ${recorded.height}`).toEqual(recorded.totals);
    }
  });

  it("an applied claim is one NIGHT output numbered 0; a claim that failed, a deploy and a system transaction are none", () => {
    const { a, blocks } = chainOf(ledger);
    const changes = unshieldedChangesOf(contextOf(ledger, blocks[0] as RecordedBlock));
    expect(changes.map((change) => [change.kind, change.txIndex, change.seq, change.outputNo, hex(change.owner), hex(change.tokenType), change.value])).toEqual([
      ["created", 0, 0, 0, a.address, NIGHT_HEX, 5_000_000n],
      ["created", 1, 0, 0, a.address, NIGHT_HEX, 4_000_000n],
    ]);
    for (const change of changes) expect(Object.isFrozen(change)).toBe(true);
    // Block 5: a transaction the chain reports failed, and a system transaction.
    expect(unshieldedChangesOf(contextOf(ledger, blocks[4] as RecordedBlock))).toEqual([]);
  });

  it("success takes every offer; partial takes each guaranteed offer and the fallible offers of the segments that succeeded; failure takes none", () => {
    const { a, b, blocks } = chainOf(ledger);
    const shown = (recorded: RecordedBlock) =>
      unshieldedChangesOf(contextOf(ledger, recorded)).map((change) => [change.kind, change.seq, change.outputNo, hex(change.owner), hex(change.tokenType), change.value]);
    expect(shown(blocks[1] as RecordedBlock)).toEqual([
      ["spent", null, 0, a.address, NIGHT_HEX, 5_000_000n],
      ["created", 0, 0, b.address, NIGHT_HEX, 2_000_000n],
      ["created", 1, 1, a.address, NIGHT_HEX, 3_000_000n],
      ["created", 2, 0, b.address, OTHER_TOKEN_HEX, 7n],
    ]);
    // Segment 2 failed: its fallible output (9 of the other token) is absent, and the sequence numbers have no gap.
    expect((blocks[2] as RecordedBlock).results[0]).toMatchObject({ outcome: "partial" });
    expect(shown(blocks[2] as RecordedBlock)).toEqual([
      ["spent", null, 0, a.address, NIGHT_HEX, 4_000_000n],
      ["created", 0, 0, b.address, NIGHT_HEX, 4_000_000n],
      ["created", 1, 0, a.address, OTHER_TOKEN_HEX, 5n],
      ["spent", null, 1, a.address, NIGHT_HEX, 3_000_000n],
      ["created", 2, 0, b.address, NIGHT_HEX, 3_000_000n],
    ]);
    expect((blocks[3] as RecordedBlock).results[0]).toMatchObject({ outcome: "failure" });
    expect(shown(blocks[3] as RecordedBlock)).toEqual([]);
    // Block 6: created by transaction 0, spent by transaction 1, in that order.
    expect(unshieldedChangesOf(contextOf(ledger, blocks[5] as RecordedBlock)).map((change) => [change.kind, change.txIndex, change.value])).toEqual([
      ["created", 0, 11n],
      ["spent", 1, 11n],
      ["created", 1, 11n],
    ]);
  });
});

describe("core-unshielded's parts", () => {
  it("refuses a block whose changes the adapter did not read, with its reason, and one whose items disagree in length", () => {
    const recorded = chainOf("v9").blocks[1] as RecordedBlock;
    const unread = recorded.transactions.map((transaction) => ({ ...transaction, unshielded: { unread: "the owner of output 0 is not an address" } }));
    expect(() => unshieldedChangesOf(contextOf("v9", recorded, { "block-parsed": { ledger: "v9", transactions: unread } }))).toThrow(
      /core-unshielded: block 2, transaction 0: the ledger adapter did not read its unshielded changes: the owner of output 0 is not an address/,
    );
    expect(() => unshieldedChangesOf(contextOf("v9", recorded, { "segment-results": [] }))).toThrow(/block 2 has 1 transactions, 0 segment results and 1 outcomes/);
    expect(() => unshieldedChangesOf(contextOf("v9", recorded, { "segment-results": undefined }))).toThrow(/no segment-results item core-unshielded can read/);
  });

  it("puts its item at on-compute and writes it at on-db-write, comparing with unshielded-totals", async () => {
    const recorded = chainOf("v9").blocks[0] as RecordedBlock;
    const points = CORE_UNSHIELDED.points;
    const put = new Map<string, unknown>();
    await points["on-compute"]?.({} as never, contextOf("v9", recorded), {} as never, { put: (name, value) => put.set(name, value) });
    expect([...put.keys()]).toEqual([UNSHIELDED_CHANGES_ITEM]);
    const item = put.get(UNSHIELDED_CHANGES_ITEM) as readonly UnshieldedBlockChange[];
    expect(item).toEqual(unshieldedChangesOf(contextOf("v9", recorded)));
    expect(Object.isFrozen(item)).toBe(true);
    const written = contextOf("v9", recorded, { [UNSHIELDED_CHANGES_ITEM]: item });
    expect(unshieldedChangesItemOf(written)).toBe(item);
    expect(() => unshieldedChangesItemOf(contextOf("v9", recorded))).toThrow(/no unshielded-changes item: core-unshielded puts it at on-compute/);

    const statements: string[] = [];
    const writer = {
      execute: async (sql: string, params: unknown[] = []) => {
        statements.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
        return sql.startsWith("INSERT") ? (params[1] as unknown[]).length : 1;
      },
      query: async () => [{ unspent_count: "2", unspent_night: "9000000" }],
    };
    await points["on-db-write"]?.({} as never, written, writer as never, {} as never);
    expect(statements).toEqual([`INSERT INTO ${OUTPUTS_TABLE}`, `UPDATE ${TOTALS_TABLE} SET`]);
    // Without the ledger's totals the write does not start.
    await expect(points["on-db-write"]?.({} as never, contextOf("v9", recorded, { [UNSHIELDED_CHANGES_ITEM]: item, "unshielded-totals": undefined }), writer as never, {} as never)).rejects.toThrow(
      /no unshielded-totals item core-unshielded can read/,
    );
  });

  it("is a public core module that requires the parsed block, both results and the totals, provides a mutable table and a block item, and cannot start mid-chain", () => {
    expect(CORE_UNSHIELDED).toMatchObject({
      id: "core-unshielded",
      side: "public",
      requires: ["block-parsed", "tx-results", "segment-results", "unshielded-totals"],
      provides: [
        { name: "unshielded-outputs", lifetimes: ["table"], table: { schema: "core_unshielded", tables: ["outputs"], kind: "mutable" } },
        { name: "unshielded-changes", lifetimes: ["block"] },
      ],
      startsMidChain: false,
    });
    expect(CORE_UNSHIELDED.needsLockstep).toBeUndefined();
    expect(CORE_UNSHIELDED.migrations.map((migration) => migration.id)).toEqual(["001"]);
    expect(CORE_UNSHIELDED.entry({ start: 0, config: {} }).id).toBe("core-unshielded");
    // The table is not partitioned by height, and its points are the two a block runs: nothing depends on the mode.
    expect((UNSHIELDED_MIGRATIONS[0] as { sql: string }).sql).not.toMatch(/PARTITION/);
    expect(Object.keys(CORE_UNSHIELDED.points).sort()).toEqual(["on-compute", "on-db-write"]);
  });
});

const SCHEMA = `CREATE SCHEMA core_unshielded;\n${(UNSHIELDED_MIGRATIONS[0] as { sql: string }).sql}`;
const ROWS_SQL = `SELECT encode(intent_hash, 'hex') AS intent_hash, output_no, encode(owner, 'hex') AS owner, encode(token_type, 'hex') AS token_type,
  value::text AS value, height::text AS height, tx_index::text AS tx_index, seq, spent_height::text AS spent_height, spent_tx_index::text AS spent_tx_index
  FROM ${OUTPUTS_TABLE} o ORDER BY o.height, o.tx_index, o.seq`;
const TOTALS_SQL = `SELECT unspent_count::text AS count, unspent_night::text AS night FROM ${TOTALS_TABLE}`;

type Row = Record<string, string | number | null>;
const rowText = (row: Row): string => `${row.intent_hash}:${row.output_no}:${row.owner}:${row.token_type}:${row.value}`;

describe.each(BACKENDS)("core-unshielded's tables on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  async function withDatabase<T>(body: (db: Database, exec: (sql: string) => Promise<void>) => Promise<T>): Promise<T> {
    const { db, exec } = await backend.database(SCHEMA);
    try {
      return await body(db, exec);
    } finally {
      await db.close();
    }
  }
  const rowsOf = (db: Database): Promise<Row[]> => db.read((read) => read.query(ROWS_SQL)) as Promise<Row[]>;
  const totalsIn = async (db: Database) => (await db.read((read) => read.query(TOTALS_SQL)))[0];
  /** Writes the chain's blocks up to `through` (1-based), each in its own transaction. */
  async function replay(db: Database, ledger: Ledger, through: number): Promise<void> {
    for (const recorded of chainOf(ledger).blocks.slice(0, through)) {
      await db.transaction((tx) => writeUnshieldedBlock(tx, recorded.height, unshieldedChangesOf(contextOf(ledger, recorded)), recorded.totals));
    }
  }

  it.each(LEDGERS)("after every block of the %s chain the unspent rows are the ledger's set and the totals the ledger's", async (ledger) => {
    await withDatabase(async (db) => {
      expect(await totalsIn(db)).toEqual({ count: "0", night: "0" });
      for (const recorded of chainOf(ledger).blocks) {
        await db.transaction((tx) => writeUnshieldedBlock(tx, recorded.height, unshieldedChangesOf(contextOf(ledger, recorded)), recorded.totals));
        const rows = await rowsOf(db);
        expect(rows.filter((row) => row.spent_height === null).map(rowText).sort(), `after block ${recorded.height} (${recorded.what})`).toEqual(recorded.set);
        expect(await totalsIn(db), `after block ${recorded.height}`).toEqual({ count: String(recorded.totals.count), night: String(recorded.totals.night) });
      }
      const rows = await rowsOf(db);
      // Ten outputs in creation order: 2 claims, 3 of block 2, 3 of block 3, 2 of block 6. Four are spent.
      expect(rows.map((row) => [row.height, row.tx_index, row.seq, row.value, row.spent_height, row.spent_tx_index])).toEqual([
        ["1", "0", 0, "5000000", "2", "0"],
        ["1", "1", 0, "4000000", "3", "0"],
        ["2", "0", 0, "2000000", null, null],
        ["2", "0", 1, "3000000", "3", "0"],
        ["2", "0", 2, "7", null, null],
        ["3", "0", 0, "4000000", null, null],
        ["3", "0", 1, "5", null, null],
        ["3", "0", 2, "3000000", null, null],
        ["6", "0", 0, "11", "6", "1"],
        ["6", "1", 0, "11", null, null],
      ]);
    });
  });

  it("refuses the block whose extraction lost a created output, and one with an output the ledger does not hold: the totals differ", async () => {
    await withDatabase(async (db) => {
      await replay(db, "v9", 1);
      const second = chainOf("v9").blocks[1] as RecordedBlock;
      const changes = unshieldedChangesOf(contextOf("v9", second));
      const lost = changes.filter((change) => !(change.kind === "created" && change.seq === 1));
      await expect(db.transaction((tx) => writeUnshieldedBlock(tx, 2n, lost, second.totals))).rejects.toThrow(
        /core-unshielded: block 2 is refused: after it the table holds 3 unspent outputs with 6000000 of NIGHT, and the ledger's unspent set holds 4 with 9000000 \(the block created 2 outputs and spent 1\)/,
      );
      // The same through the module with the rule replaced, as a negative control's build runs it.
      const control = coreUnshielded({ changesOf: (b) => unshieldedChangesOf(b).filter((change) => !(change.kind === "created" && change.seq === 1)) });
      const put = new Map<string, unknown>();
      await control.points["on-compute"]?.({} as never, contextOf("v9", second), {} as never, { put: (name, value) => put.set(name, value) });
      const dropped = contextOf("v9", second, { [UNSHIELDED_CHANGES_ITEM]: put.get(UNSHIELDED_CHANGES_ITEM) });
      await expect(db.transaction((tx) => control.points["on-db-write"]?.({} as never, dropped, tx as never, {} as never) as Promise<void>)).rejects.toThrow(/block 2 is refused: after it the table holds 3 unspent outputs/);

      const extra: UnshieldedBlockChange = { ...(changes[1] as UnshieldedBlockChange), intentHash: new Uint8Array(32).fill(0xee), seq: 3, tokenType: new Uint8Array(32).fill(0x5c) };
      await expect(db.transaction((tx) => writeUnshieldedBlock(tx, 2n, [...changes, extra], second.totals))).rejects.toThrow(
        /the table holds 5 unspent outputs with 9000000 of NIGHT, and the ledger's unspent set holds 4 with 9000000/,
      );
      // Nothing of a refused block is stored: the block itself still writes.
      expect((await rowsOf(db)).map((row) => row.height)).toEqual(["1", "1"]);
      await db.transaction((tx) => writeUnshieldedBlock(tx, 2n, changes, second.totals));
      expect(await totalsIn(db)).toEqual({ count: "4", night: "9000000" });
    });
  });

  it("refuses a spend that matches no unspent row: no row, another value, another owner, a row spent already, the same output twice", async () => {
    await withDatabase(async (db) => {
      await replay(db, "v9", 2);
      const third = chainOf("v9").blocks[2] as RecordedBlock;
      const changes = unshieldedChangesOf(contextOf("v9", third));
      const spend = changes[0] as UnshieldedBlockChange;
      const withSpend = (other: Partial<UnshieldedBlockChange>) => changes.map((change, i) => (i === 0 ? { ...change, ...other } : change));
      const refused = (given: readonly UnshieldedBlockChange[]) => db.transaction((tx) => writeUnshieldedBlock(tx, 3n, given, third.totals));
      await expect(refused(withSpend({ intentHash: new Uint8Array(32).fill(0xdd) }))).rejects.toThrow(
        /block 3 is refused: it has 2 spends and 1 unspent rows matched: transaction 0 spends the output 0xdddd.*:0 \(owner 0x.*, value 4000000\), and the table has no row with that key/,
      );
      await expect(refused(withSpend({ value: spend.value + 1n }))).rejects.toThrow(/value 4000001\), and the row with that key, created at block 1, has another owner, token type or value/);
      await expect(refused(withSpend({ owner: new Uint8Array(32).fill(0x01) }))).rejects.toThrow(/created at block 1, has another owner, token type or value/);
      // The first claim's output was spent at block 2.
      const first = unshieldedChangesOf(contextOf("v9", chainOf("v9").blocks[1] as RecordedBlock))[0] as UnshieldedBlockChange;
      await expect(refused(withSpend({ intentHash: first.intentHash, value: first.value }))).rejects.toThrow(/and the row with that key was spent at block 2/);
      await expect(refused([...changes, { ...spend, txIndex: 4 }])).rejects.toThrow(/block 3 is refused: it spends the output 0x[0-9a-f]{64}:0 twice \(the second in transaction 4\)/);
      // Every refusal rolled back: block 3 then writes, and its two spends are marked.
      await refused(changes);
      expect((await rowsOf(db)).filter((row) => row.spent_height === "3")).toHaveLength(2);
    });
  });

  it("refuses a created output whose key is stored already, and one the block creates twice", async () => {
    await withDatabase(async (db) => {
      await replay(db, "v9", 2);
      const third = chainOf("v9").blocks[2] as RecordedBlock;
      const changes = unshieldedChangesOf(contextOf("v9", third));
      const stored = unshieldedChangesOf(contextOf("v9", chainOf("v9").blocks[0] as RecordedBlock))[0] as UnshieldedBlockChange;
      const again: UnshieldedBlockChange = { ...stored, txIndex: 0, seq: 3 };
      await expect(db.transaction((tx) => writeUnshieldedBlock(tx, 3n, [...changes, again], third.totals))).rejects.toThrow(
        /block 3 is refused: it creates 4 outputs and 3 were inserted: the output 0x[0-9a-f]{64}:0 is stored already, created at block 1/,
      );
      const created = changes[1] as UnshieldedBlockChange;
      await expect(db.transaction((tx) => writeUnshieldedBlock(tx, 3n, [...changes, { ...created, txIndex: 2, seq: 0 }], third.totals))).rejects.toThrow(
        /block 3 is refused: it creates the output 0x[0-9a-f]{64}:0 twice \(the second in transaction 2\)/,
      );
      expect(await totalsIn(db)).toEqual({ count: "4", night: "9000000" });
    });
  });

  it("the tables refuse a value out of its range or length, a spent height without its transaction, and a second totals row", async () => {
    await withDatabase(async (_db, exec) => {
      const b = (n: number) => `'\\x${"ab".repeat(n)}'`;
      const output = (over: Record<string, string>) => {
        const values: Record<string, string> = {
          intent_hash: b(32), output_no: "0", owner: b(32), token_type: b(32), value: "1", height: "5", tx_index: "0", seq: "0", ...over,
        };
        return `INSERT INTO ${OUTPUTS_TABLE} (${Object.keys(values).join(", ")}) VALUES (${Object.values(values).join(", ")})`;
      };
      const refused = [
        output({ intent_hash: b(31) }), output({ owner: b(33) }), output({ token_type: b(31) }), output({ value: "-1" }),
        output({ value: "340282366920938463463374607431768211456" }), output({ output_no: "-1" }), output({ seq: "-1" }), output({ height: "-1" }),
        output({ spent_height: "6" }), output({ spent_tx_index: "0" }), output({ spent_height: "4", spent_tx_index: "0" }), output({ value: "NULL" }),
        `INSERT INTO ${TOTALS_TABLE} (unspent_count, unspent_night) VALUES (0, 0)`,
        `INSERT INTO ${TOTALS_TABLE} (only_row, unspent_count, unspent_night) VALUES (false, 0, 0)`,
        `UPDATE ${TOTALS_TABLE} SET unspent_count = -1`,
      ];
      for (const sql of refused) await expect(exec(sql), sql).rejects.toThrow(/violates|null value|duplicate key/);
      await exec(output({ value: "340282366920938463463374607431768211455", spent_height: "5", spent_tx_index: "1" }));
      await expect(exec(output({}))).rejects.toThrow(/duplicate key/);
    });
  });
});
