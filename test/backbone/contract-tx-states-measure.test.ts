import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  exclusiveNodes,
  type NodeCounts,
  type StoredNodeShape,
  syncTime,
  type SyncWindow,
  tableFigures,
} from "../../scripts/contract-tx-states/measure.js";
import { CORE_CONTRACT_TX_STATES } from "../../src/backbone/core-contract-tx-states/core-contract-tx-states.js";
import { childRefKeys } from "../../src/ledger/node-refs.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { contractScenario, contractsFor, FULL_CORE, runRange, setState, txStateRows } from "./contract-data-checks.js";
import { PATIENCE_MS } from "./ingest-harness.js";

/**
 * The measurement script of `core-contract-tx-states` (`scripts/contract-tx-states/measure.ts`): its count of the nodes
 * only the module's keys reach, on stores built by hand, and its figures over a database the real process wrote,
 * held to a count by plain reachability.
 */

/** A store built by hand: each node's children and size, and its counts. */
function storeOf(
  nodes: Record<string, { children?: string[]; bytes?: number }>,
  roots: Record<string, number>,
): { store: NodeCounts; reads: string[][] } {
  const key = (name: string): string => name.padEnd(64, "0");
  const shaped = new Map<string, StoredNodeShape>(
    Object.entries(nodes).map(([name, node]) => [key(name), { children: (node.children ?? []).map(key), bytes: node.bytes ?? 100 }]),
  );
  const refs = new Map<string, number>();
  for (const node of shaped.values()) for (const child of node.children) refs.set(child, (refs.get(child) ?? 0) + 1);
  const rootCounts = new Map(Object.entries(roots).map(([name, count]) => [key(name), count]));
  const reads: string[][] = [];
  const pick = <T>(map: Map<string, T>, keys: readonly string[]) => new Map(keys.flatMap((k) => (map.has(k) ? [[k, map.get(k) as T] as const] : [])));
  return {
    reads,
    store: {
      async nodes(keys) {
        reads.push([...keys]);
        return pick(shaped, keys);
      },
      async refCounts(keys) {
        return pick(refs, keys);
      },
      async rootCounts(keys) {
        return pick(rootCounts, keys);
      },
    },
  };
}

const k = (name: string): string => name.padEnd(64, "0");
const named = (entries: Record<string, number>) => new Map(Object.entries(entries).map(([name, n]) => [k(name), n]));

describe("FR-030: the nodes only the module's keys reach", () => {
  it("an exclusive root: the module's key, held by its rows alone, and everything below it that nothing else reaches", async () => {
    // 1a → 2a, 1a → 3a → 4a; another root 5a shares nothing.
    const { store } = storeOf(
      { "1a": { children: ["2a", "3a"], bytes: 10 }, "2a": { bytes: 20 }, "3a": { children: ["4a"], bytes: 30 }, "4a": { bytes: 40 }, "5a": { bytes: 7 } },
      { "1a": 1, "5a": 1 },
    );
    expect(await exclusiveNodes(store, named({ "1a": 1 }), [])).toEqual({ count: 4, bytes: 100 });
  });

  it("a shared root: a key another state also holds (a root count above the module's rows) counts nothing, nor anything below it", async () => {
    const { store } = storeOf({ "1b": { children: ["2b"] }, "2b": {} }, { "1b": 2 });
    expect(await exclusiveNodes(store, named({ "1b": 1 }), [])).toEqual({ count: 0, bytes: 0 });
  });

  it("a key named by two of the module's rows (a call that changed nothing) is exclusive when its count is those two", async () => {
    const { store } = storeOf({ "1c": { children: ["2c"] }, "2c": {} }, { "1c": 2 });
    expect(await exclusiveNodes(store, named({ "1c": 2 }), [])).toEqual({ count: 2, bytes: 200 });
  });

  it("a shared descendant: a node also below another root is not counted, nor its own children; the exclusive part above it is", async () => {
    // m → 5 → 6 and m → e; another root 0 → 5. Only m and e are the module's alone.
    const { store } = storeOf(
      { m: { children: ["5", "e"] }, e: {}, "5": { children: ["6"] }, "6": {}, "0": { children: ["5"] } },
      { m: 1, "0": 1 },
    );
    expect(await exclusiveNodes(store, named({ m: 1 }), [])).toEqual({ count: 2, bytes: 200 });
  });

  it("a child referenced twice by one exclusive node, and once more by another, is freed after its last reference", async () => {
    const { store } = storeOf({ d1: { children: ["c1", "c1", "d2"] }, d2: { children: ["c1"] }, c1: {} }, { d1: 1 });
    expect(await exclusiveNodes(store, named({ d1: 1 }), [])).toEqual({ count: 3, bytes: 300 });
  });

  it("a reference from a node no root reaches protects nothing, and that node is not counted", async () => {
    // g (no root, no reference: queued for a sweep) → f; m → f.
    const { store } = storeOf({ g: { children: ["f"] }, f: {}, m: { children: ["f"] } }, { m: 1 });
    expect(await exclusiveNodes(store, named({ m: 1 }), [k("g")])).toEqual({ count: 2, bytes: 200 });
  });

  it("reads only the freed nodes, a batch of keys per statement, not the whole store", async () => {
    const nodes: Record<string, { children?: string[] }> = { "1d": { children: ["2d"] }, "2d": {} };
    for (let i = 0; i < 50; i++) nodes[`9${i.toString(16).padStart(2, "0")}`] = {};
    const { store, reads } = storeOf(nodes, { "1d": 1 });
    await exclusiveNodes(store, named({ "1d": 1 }), []);
    expect(reads.flat().sort()).toEqual([k("1d"), k("2d")].sort());
  });

  it("refuses counts that disagree with the rows: a root count below the module's rows", async () => {
    const { store } = storeOf({ "1e": {} }, { "1e": 1 });
    await expect(exclusiveNodes(store, named({ "1e": 2 }), [])).rejects.toThrow(/root count of 1e0* is below the 2 rows/);
  });
});

describe("the sync time over 10,000 heights, from two runs' windows", () => {
  const windows = (from: number, count: number, ms = 1000): SyncWindow[] =>
    Array.from({ length: count }, (_, i) => ({ fromHeight: from + 1000 * i - 1, toHeight: from + 1000 * i + 999, ms, partial: false }));

  it("sums the ten whole windows of the span", () => {
    expect(syncTime(windows(5000, 12, 1500), 6000)).toEqual({ ms: 15_000, problems: [] });
  });

  it("gives no time when a window is missing or partial, and names a slow one without dropping it", () => {
    const some = windows(0, 10);
    expect(syncTime(some.slice(0, 9), 0)).toEqual({ ms: null, problems: ["no window ends at 9999"] });
    expect(syncTime([...some.slice(0, 9), { ...some[9]!, partial: true }], 0).ms).toBeNull();
    const slow = syncTime([{ ...some[0]!, probe: { slow: true } }, ...some.slice(1)], 0);
    expect(slow).toEqual({ ms: 10_000, problems: ["the window ending at 999 had a slow node call"] });
    expect(() => syncTime(some, 500)).toThrow(RangeError);
  });
});

describe.each(PROCESS_BACKENDS)("the figures over a database the process wrote on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("FR-030: the pairs, rows and end-of-block rows are the scenario's, and the exclusive nodes equal plain reachability's", async () => {
    const [g, t] = await contractsFor("v9", 2);
    const expected = await contractScenario({
      ledger: "v9",
      perTransaction: true,
      blocks: [
        [{ kind: "deploy", contract: g! }, { kind: "deploy", contract: t! }],
        [{ kind: "call", contract: g!, tail: setState(1) }, { kind: "call", contract: t!, tail: setState(9) }, { kind: "call", contract: g!, tail: setState(2) }],
        [{ kind: "call", contract: g!, tail: setState(3) }],
      ],
    });
    const db = await backend.database();
    const ran = await runRange(db, expected.scenario.records, expected.scenario.head, { core: [...FULL_CORE, CORE_CONTRACT_TX_STATES] });
    expect(ran.status.cursor).toBe(expected.scenario.head);
    const figures = await tableFigures((sql) => db.query(sql));

    const rows = [...(await txStateRows(db)).values()].flat();
    expect(figures.heights).toEqual({ from: "1", to: "3" });
    // (g, 2) has two rows; (g, 1), (t, 1), (t, 2) and (g, 3) one each.
    expect(figures.pairs).toEqual({ all: 5, repeated: 1 });
    expect(figures.rows).toBe(rows.length);
    expect(figures.rows).toBe(6);
    // Every row but g's first at block 2 has its block's end key.
    expect(figures.rowsWithEndKey).toBe(5);
    expect(figures.endOfBlockRows).toBe(5);
    expect(figures.tableBytes).toBeGreaterThan(0);
    expect(figures.primaryKeyBytes).toBeGreaterThan(0);

    // Plain reachability over every stored node: the module's keys' closure less the other roots'.
    const all = await db.query("SELECT encode(node_key, 'hex') AS k, encode(children, 'hex') AS c, 32 + octet_length(data) + octet_length(children) AS b FROM core_ledger_state.nodes");
    const nodes = new Map(all.map((row) => [row.k as string, { children: childRefKeys(Buffer.from(row.c as string, "hex")).map((key) => Buffer.from(key).toString("hex")), bytes: Number(row.b) }]));
    const rootCounts = new Map((await db.query("SELECT encode(node_key, 'hex') AS k, count::text AS c FROM core_ledger_state.root_counts")).map((row) => [row.k as string, Number(row.c)]));
    const moduleRows = new Map<string, number>();
    for (const row of rows) moduleRows.set(row.stateKey, (moduleRows.get(row.stateKey) ?? 0) + 1);
    const closure = (starts: Iterable<string>): Set<string> => {
      const seen = new Set<string>();
      const stack = [...starts];
      while (stack.length > 0) {
        const key = stack.pop() as string;
        if (seen.has(key) || !nodes.has(key)) continue;
        seen.add(key);
        stack.push(...(nodes.get(key) as { children: string[] }).children);
      }
      return seen;
    };
    const others = closure([...rootCounts].filter(([key, count]) => count > (moduleRows.get(key) ?? 0)).map(([key]) => key));
    const only = [...closure(moduleRows.keys())].filter((key) => !others.has(key));
    expect(only.length).toBeGreaterThan(0);
    expect(figures.exclusive).toEqual({ count: only.length, bytes: only.reduce((sum, key) => sum + (nodes.get(key) as { bytes: number }).bytes, 0) });
    expect(figures.nodes).toEqual({ count: nodes.size, bytes: [...nodes.values()].reduce((sum, node) => sum + node.bytes, 0) });
  }, PATIENCE_MS * 3);
});
