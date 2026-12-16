/**
 * The size of `core-contract-tx-states` in a synced database: a measurement, not a test, and nothing of it is in the
 * required-test manifest. It reads a PostgreSQL database that a sync with the module on left behind (for example
 * `scripts/local-preprod-sync.mjs --contract-tx-states --keep`) and prints:
 *
 * - the (contract, block) pairs that two or more transactions touched, of all the pairs the module has rows for, and
 *   `core_contract_states.states`' rows over the same heights, for comparison;
 * - the module's rows, and those whose key is the end-of-block key of their contract and block;
 * - the bytes of its table and of its primary key;
 * - the nodes that only the module's keys reach, their count and bytes, and their share of `core_ledger_state.nodes`;
 * - with `--windows-on` and `--windows-off`, the sync time over `--from` to `--from` + 10,000 of two runs' records;
 * - with `--load`, whether every row's key at a ledger 9 height loads with a contract state reader.
 *
 * **Usage.**
 *
 *     PGPASSWORD=<password> node --import tsx scripts/contract-tx-states/measure.ts \
 *       --port <port> [--host 127.0.0.1] [--user postgres] [--database umbradb] \
 *       [--windows-on <windows.json> --windows-off <windows.json> --from <height>] [--load] [--json <file>]
 *
 * The password is read from `PGPASSWORD`, never from the command line. Every figure comes from one read, so from one
 * committed state; the database may be the one a run still writes, but its figures are then those of one moment.
 *
 * **Only the module's keys.** A node counts when the module's keys reach it and no other root does. The other roots
 * are the keys of `core_ledger_state.root_counts` whose count exceeds the number of the module's rows naming them: the
 * module persists one root count per row, so a key whose count is exactly that number is held by the module alone,
 * and one with more is also held by another state. The count is a trial deletion over the stored counts: first the
 * nodes no root reaches (the queue of `core_ledger_state.unreferenced`, which a sweep has not yet taken, and what they
 * alone reference) are taken away, uncounted, so a reference from them protects nothing; then each module key gives
 * back its rows' root counts, and every node left with neither a root count nor a reference is freed, and its
 * children lose one reference per occurrence in its child list. The freed nodes of the second step are the count. Only
 * the nodes on that frontier are read, not the whole store. A node's bytes are its key's 32, its data's and its child
 * list's.
 *
 * Exit codes: 0 when every figure was read (and, with `--load`, every key loaded); 1 otherwise; 2 for a usage error.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { ContractStateReader } from "../../src/backbone/core-contract-states/read.js";
import type { ReadHandle } from "../../src/db/api.js";
import { openPostgres } from "../../src/db/postgres.js";
import { childRefKeys } from "../../src/ledger/node-refs.js";

/** One statement's rows; the statement carries its values inline, so both PostgreSQL clients run it as given. */
export type Query = (sql: string) => Promise<Record<string, unknown>[]>;

/** A node of the store, as the trial deletion needs it. */
export interface StoredNodeShape {
  /** Its by-reference children's keys (hex), one per occurrence in its child list. */
  readonly children: readonly string[];
  /** Its stored bytes: the key's 32, the data's and the child list's. */
  readonly bytes: number;
}

/** The counts and nodes the trial deletion reads, for a batch of keys (hex) at a time. */
export interface NodeCounts {
  /** The stored nodes among `keys`. */
  nodes(keys: readonly string[]): Promise<Map<string, StoredNodeShape>>;
  /** The reference count of each of `keys` that has one. */
  refCounts(keys: readonly string[]): Promise<Map<string, number>>;
  /** The root count of each of `keys` that has one. */
  rootCounts(keys: readonly string[]): Promise<Map<string, number>>;
}

/** The nodes only the given roots reach. */
export interface ExclusiveNodes {
  readonly count: number;
  readonly bytes: number;
}

/** Keys read per statement. */
const BATCH = 5_000;

/**
 * The nodes that only `moduleRoots` reach (see the module comment): `moduleRoots` maps each module key (hex) to the
 * number of the module's rows naming it, and `unreachable` lists the stored nodes with neither a root count nor a
 * reference. Throws when the counts disagree with the roots (a module key whose root count is below its rows').
 */
export async function exclusiveNodes(
  store: NodeCounts,
  moduleRoots: ReadonlyMap<string, number>,
  unreachable: readonly string[],
): Promise<ExclusiveNodes> {
  const refs = new Map<string, number>();
  const roots = new Map<string, number>();
  const freed = new Set<string>();
  /** Reads the counts of the keys not yet read. */
  const counted = async (keys: Iterable<string>): Promise<void> => {
    const fresh = [...new Set(keys)].filter((key) => !refs.has(key));
    for (let at = 0; at < fresh.length; at += BATCH) {
      const part = fresh.slice(at, at + BATCH);
      const [r, c] = await Promise.all([store.refCounts(part), store.rootCounts(part)]);
      for (const key of part) {
        refs.set(key, r.get(key) ?? 0);
        roots.set(key, c.get(key) ?? 0);
      }
    }
  };
  /** Frees `start` and every node left unheld after it; gives the freed nodes' count and bytes. */
  const cascade = async (start: readonly string[]): Promise<ExclusiveNodes> => {
    let count = 0;
    let bytes = 0;
    let frontier = start.filter((key) => !freed.has(key));
    while (frontier.length > 0) {
      for (const key of frontier) freed.add(key);
      const children: string[] = [];
      for (let at = 0; at < frontier.length; at += BATCH) {
        const nodes = await store.nodes(frontier.slice(at, at + BATCH));
        for (const node of nodes.values()) {
          count += 1;
          bytes += node.bytes;
          children.push(...node.children);
        }
      }
      await counted(children);
      const next = new Set<string>();
      for (const child of children) {
        const left = (refs.get(child) as number) - 1;
        if (left < 0) throw new Error(`the reference count of ${child} would fall below 0: the stored counts disagree with the nodes`);
        refs.set(child, left);
        if (left === 0 && roots.get(child) === 0 && !freed.has(child)) next.add(child);
      }
      frontier = [...next];
    }
    return { count, bytes };
  };

  await counted(unreachable);
  await cascade(unreachable.filter((key) => refs.get(key) === 0 && roots.get(key) === 0));
  await counted(moduleRoots.keys());
  const start: string[] = [];
  for (const [key, rows] of moduleRoots) {
    const left = (roots.get(key) as number) - rows;
    if (left < 0) throw new Error(`the root count of ${key} is below the ${rows} rows of the module naming it`);
    roots.set(key, left);
    if (left === 0 && refs.get(key) === 0) start.push(key);
  }
  return cascade(start);
}

/** `keys` (hex) as a statement's inline text array; each is checked to be hex, so nothing else enters the text. */
function textArray(keys: readonly string[]): string {
  for (const key of keys) if (!/^[0-9a-f]{64}$/.test(key)) throw new RangeError(`not a node key: ${key}`);
  return `'{${keys.join(",")}}'::text[]`;
}

/** {@link NodeCounts} over `core_ledger_state`'s tables, through `query`. */
export function storedNodeCounts(query: Query): NodeCounts {
  const keyed = (table: string, columns: string) => async (keys: readonly string[]) =>
    keys.length === 0
      ? []
      : query(`SELECT encode(t.node_key, 'hex') AS k, ${columns}
          FROM unnest(${textArray(keys)}) AS w (h) JOIN ${table} t ON t.node_key = decode(w.h, 'hex')`);
  const counts = (table: string) => async (keys: readonly string[]) =>
    new Map((await keyed(table, "t.count::text AS c")(keys)).map((row) => [row.k as string, Number(row.c)]));
  return {
    async nodes(keys) {
      const rows = await keyed(
        "core_ledger_state.nodes",
        "encode(t.children, 'hex') AS ch, (32 + octet_length(t.data) + octet_length(t.children))::text AS b",
      )(keys);
      return new Map(
        rows.map((row) => [
          row.k as string,
          {
            children: childRefKeys(Buffer.from(row.ch as string, "hex")).map((key) => Buffer.from(key).toString("hex")),
            bytes: Number(row.b),
          },
        ]),
      );
    },
    refCounts: counts("core_ledger_state.ref_counts"),
    rootCounts: counts("core_ledger_state.root_counts"),
  };
}

/** The module's table. */
const TABLE = "core_contract_tx_states.states";

/** Example 3's figures but the sync time. */
export interface TableFigures {
  /** The lowest and highest height the module has rows at; null for none. */
  readonly heights: { readonly from: string; readonly to: string } | null;
  /** (contract, block) pairs the module has rows for: all, and those with two or more rows. */
  readonly pairs: { readonly all: number; readonly repeated: number };
  /** `core_contract_states.states`' rows over the same heights. */
  readonly endOfBlockRows: number;
  readonly rows: number;
  /** Rows whose key is the end-of-block key of their contract and block. */
  readonly rowsWithEndKey: number;
  /** The table's bytes (with its TOAST) and its primary key's. */
  readonly tableBytes: number;
  readonly primaryKeyBytes: number;
  readonly exclusive: ExclusiveNodes;
  /** All of `core_ledger_state.nodes`: its rows and their bytes, counted as {@link StoredNodeShape.bytes}. */
  readonly nodes: ExclusiveNodes;
}

/** Example 3's figures but the sync time, read through `query` (see the module comment). */
export async function tableFigures(query: Query): Promise<TableFigures> {
  const one = async (sql: string): Promise<Record<string, unknown>> => (await query(sql))[0] as Record<string, unknown>;
  const range = await one(`SELECT min(height)::text AS f, max(height)::text AS t FROM ${TABLE}`);
  const heights = range.f === null ? null : { from: range.f as string, to: range.t as string };
  const pairs = await one(`SELECT count(*)::text AS a, count(*) FILTER (WHERE n >= 2)::text AS r
    FROM (SELECT count(*) AS n FROM ${TABLE} GROUP BY contract_address, height) p`);
  const ends = heights === null
    ? { n: "0" }
    : await one(`SELECT count(*)::text AS n FROM core_contract_states.states WHERE height BETWEEN ${BigInt(heights.from)} AND ${BigInt(heights.to)}`);
  const rows = await one(`SELECT count(*)::text AS n,
      count(*) FILTER (WHERE e.state_key = s.state_key)::text AS e
    FROM ${TABLE} s LEFT JOIN core_contract_states.states e USING (contract_address, height)`);
  const sizes = await one(`SELECT pg_table_size('${TABLE}'::regclass)::text AS t,
      pg_relation_size(i.indexrelid)::text AS k
    FROM pg_index i WHERE i.indrelid = '${TABLE}'::regclass AND i.indisprimary`);
  const named = await query(`SELECT encode(state_key, 'hex') AS k, count(*)::text AS n FROM ${TABLE} GROUP BY state_key`);
  const unreachable = await query("SELECT encode(node_key, 'hex') AS k FROM core_ledger_state.unreferenced");
  const exclusive = await exclusiveNodes(
    storedNodeCounts(query),
    new Map(named.map((row) => [row.k as string, Number(row.n)])),
    unreachable.map((row) => row.k as string),
  );
  const nodes = await one(`SELECT count(*)::text AS n, coalesce(sum(32 + octet_length(data) + octet_length(children)), 0)::text AS b
    FROM core_ledger_state.nodes`);
  return {
    heights,
    pairs: { all: Number(pairs.a), repeated: Number(pairs.r) },
    endOfBlockRows: Number(ends.n),
    rows: Number(rows.n),
    rowsWithEndKey: Number(rows.e),
    tableBytes: Number(sizes.t),
    primaryKeyBytes: Number(sizes.k),
    exclusive,
    nodes: { count: Number(nodes.n), bytes: Number(nodes.b) },
  };
}

/** A window of `scripts/local-preprod-sync.mjs`' `windows.json`: heights `fromHeight` + 1 to `toHeight`. */
export interface SyncWindow {
  readonly fromHeight: number;
  readonly toHeight: number;
  readonly ms: number;
  readonly partial: boolean;
  readonly probe?: { readonly slow: boolean };
}

/** One run's time over heights `from` to `from` + 9,999: the ten whole windows' sum, or why it has none. */
export interface SyncTime {
  readonly ms: number | null;
  /** The windows of the span the run lacks, holds only in part, or whose probe was slow. */
  readonly problems: readonly string[];
}

/** One run's time over the 10,000 heights from `from` (a multiple of 1,000), from its windows. */
export function syncTime(windows: readonly SyncWindow[], from: number): SyncTime {
  if (!Number.isSafeInteger(from) || from < 0 || from % 1000 !== 0) throw new RangeError(`--from takes a multiple of 1,000, not ${from}`);
  const problems: string[] = [];
  let ms = 0;
  for (let first = from; first < from + 10_000; first += 1000) {
    const window = windows.find((w) => w.toHeight === first + 999);
    if (window === undefined) problems.push(`no window ends at ${first + 999}`);
    else if (window.partial || window.fromHeight + 1 !== first) problems.push(`the window ending at ${first + 999} holds only part of it`);
    else {
      if (window.probe?.slow === true) problems.push(`the window ending at ${first + 999} had a slow node call`);
      ms += window.ms;
    }
  }
  return { ms: problems.some((p) => !p.includes("slow")) ? null : ms, problems };
}

/**
 * The module's rows at ledger 9 heights, each loaded with a reader that takes any size; those that fail, with why. A
 * failure can end the reader's thread, so the next row gets a new reader.
 */
export async function unloadable(read: ReadHandle): Promise<{ checked: number; failed: string[] }> {
  const fresh = () => new ContractStateReader({ maxBytes: Number.MAX_SAFE_INTEGER });
  let reader = fresh();
  const rows = await read.query(`SELECT encode(s.contract_address, 'hex') AS a, s.height::text AS h, s.tx_index AS t,
      encode(s.state_key, 'hex') AS k,
      (SELECT r.ledger_version FROM core_block_commit.runtimes r WHERE r.height <= s.height ORDER BY r.height DESC LIMIT 1) AS l
    FROM ${TABLE} s ORDER BY s.height, s.contract_address, s.tx_index`);
  const failed: string[] = [];
  let checked = 0;
  for (const row of rows) {
    if (row.l !== "v9") continue;
    checked += 1;
    try {
      await reader.load(read, { height: BigInt(row.h as string), ledger: "v9", key: Buffer.from(row.k as string, "hex") });
    } catch (error) {
      failed.push(`0x${row.a as string} at ${row.h as string}, transaction ${String(row.t)}: ${error instanceof Error ? error.message : String(error)}`);
      await reader.close();
      reader = fresh();
    }
  }
  await reader.close();
  return { checked, failed };
}

const USAGE =
  "usage: PGPASSWORD=<password> node --import tsx scripts/contract-tx-states/measure.ts --port <port> [--host <host>] " +
  "[--user <user>] [--database <name>] [--windows-on <file> --windows-off <file> --from <height>] [--load] [--json <file>]";

function usage(message: string): never {
  process.stderr.write(`${message}\n${USAGE}\n`);
  process.exit(2);
}

const share = (part: number, all: number): string => (all === 0 ? "-" : `${((100 * part) / all).toFixed(3)} %`);

async function main(): Promise<number> {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      options: {
        host: { type: "string" },
        port: { type: "string" },
        user: { type: "string" },
        database: { type: "string" },
        "windows-on": { type: "string" },
        "windows-off": { type: "string" },
        from: { type: "string" },
        load: { type: "boolean" },
        json: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    usage(error instanceof Error ? error.message : String(error));
  }
  const port = Number(values.port ?? usage("--port is required"));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) usage("--port takes a TCP port");
  const host = (values.host as string | undefined) ?? "127.0.0.1";
  const user = (values.user as string | undefined) ?? "postgres";
  const database = (values.database as string | undefined) ?? "umbradb";
  const timing = [values["windows-on"], values["windows-off"], values.from];
  if (timing.some((v) => v !== undefined) && timing.some((v) => v === undefined)) {
    usage("--windows-on, --windows-off and --from go together");
  }

  // One read, so every figure is of one committed state; no height is needed, as nothing here reads at one.
  const db = openPostgres({
    connection: { host, port, user, name: database, ssl: "disable" },
    committedHeight: async () => null,
    readConnections: 1,
    preparedStatements: false,
  });
  let figures: TableFigures;
  let loads: { checked: number; failed: string[] } | null = null;
  try {
    ({ figures, loads } = await db.read(async (read) => ({
      figures: await tableFigures((text) => read.query(text)),
      loads: values.load === true ? await unloadable(read) : null,
    })));
  } finally {
    await db.close();
  }
  const times = values.from === undefined
    ? null
    : {
        from: Number(values.from),
        on: syncTime(JSON.parse(readFileSync(values["windows-on"] as string, "utf8")), Number(values.from)),
        off: syncTime(JSON.parse(readFileSync(values["windows-off"] as string, "utf8")), Number(values.from)),
      };

  const f = figures;
  const lines = [
    `${database} on ${host}:${port}, core-contract-tx-states rows at ${f.heights === null ? "no height" : `${f.heights.from} to ${f.heights.to}`}`,
    `  (contract, block) pairs touched by two or more transactions   ${f.pairs.repeated} of ${f.pairs.all} (core_contract_states rows over the same heights: ${f.endOfBlockRows})`,
    `  rows in core_contract_tx_states.states                        ${f.rows}`,
    `  rows whose key is the end-of-block key                         ${f.rowsWithEndKey}`,
    `  table and primary key                                         ${f.tableBytes} + ${f.primaryKeyBytes} bytes`,
    `  nodes reachable only from this module's keys                  ${f.exclusive.count}, ${f.exclusive.bytes} bytes ` +
      `(${share(f.exclusive.count, f.nodes.count)} of ${f.nodes.count} nodes, ${share(f.exclusive.bytes, f.nodes.bytes)} of ${f.nodes.bytes} bytes)`,
  ];
  if (times !== null) {
    const shown = (t: SyncTime) => (t.ms === null ? "-" : `${(t.ms / 1000).toFixed(1)} s`);
    lines.push(`  sync time over ${times.from}–${times.from + 10_000}, on / off             ${shown(times.on)} / ${shown(times.off)}`);
    for (const [run, t] of [["on", times.on], ["off", times.off]] as const) for (const p of t.problems) lines.push(`    ${run}: ${p}`);
  }
  if (loads !== null) {
    lines.push(`  ledger 9 rows whose key loads                                 ${loads.checked - loads.failed.length} of ${loads.checked}`);
    for (const failure of loads.failed.slice(0, 20)) lines.push(`    ${failure}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  if (values.json !== undefined) {
    writeFileSync(values.json as string, `${JSON.stringify({ host, port, database, ...figures, times, loads }, null, 2)}\n`);
  }
  const timesWhole = times === null || (times.on.ms !== null && times.off.ms !== null);
  return timesWhole && (loads === null || loads.failed.length === 0) ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
      process.exit(1);
    },
  );
}
