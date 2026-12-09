import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../../src/db/api.js";
import { UmbraError } from "../../src/db/errors.js";
import { type MigrationPart, startDatabase } from "../../src/db/migrate.js";
import { planSchemas, type SchemaModule } from "../../src/db/roles.js";
import { sqlLiteral, TABLE_INDEX_PREFIX, type TableIndexRequest, withLiterals } from "../../src/db/table-indexes.js";
import { BACKENDS } from "./backends.js";

/**
 * Indexes a module declares on another part's table (`src/db/table-indexes.ts`): built at startup as the table's
 * owner from Postgres's reading of the predicate, shared between identical declarations, dropped once no part declares
 * them, and refused when the predicate is not valid SQL over the table or uses anything outside pg_catalog.
 */

type TestPart = MigrationPart & SchemaModule;

const PROVIDER_SQL =
  "CREATE TABLE p.t (k bigint NOT NULL, b bytea, s text, PRIMARY KEY (k)) PARTITION BY RANGE (k); " +
  "CREATE TABLE p.t_low PARTITION OF p.t FOR VALUES FROM (0) TO (100); " +
  "CREATE TABLE p.t_high PARTITION OF p.t FOR VALUES FROM (100) TO (MAXVALUE)";

const provider: TestPart = {
  id: "p",
  version: "1.0.0",
  requires: [],
  provides: [{ name: "p-rows", table: { schema: "p", tables: ["t"] } }],
  migrations: [{ id: "001", sql: PROVIDER_SQL }],
};

/** A module requiring `p-rows` and indexing `p.t`, with `sql` as its one migration. */
function requester(id: string, indexes: readonly Omit<TableIndexRequest, "schema" | "table">[], sql?: string): TestPart {
  return {
    id,
    version: "1.0.0",
    requires: ["p-rows"],
    provides: [],
    migrations: sql === undefined ? [] : [{ id: "001", sql }],
    tableIndexes: indexes.map((index) => ({ schema: "p", table: "t", ...index })),
  };
}

function startup(db: Database, parts: readonly TestPart[]) {
  return startDatabase(db, { plan: planSchemas(parts), parts, committedVersions: new Map(), handles: { height: null } });
}

async function outcome(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => "resolved",
    (error: unknown) => error,
  );
}

interface IndexRow {
  readonly name: string;
  readonly definition: string;
  readonly owner: string;
  readonly oid: string;
}

/** The indexes this feature built on `p.t`, by name. */
async function ours(db: Database): Promise<IndexRow[]> {
  const rows = await db.read((read) =>
    read.query(
      `SELECT c.relname AS name, pg_get_indexdef(c.oid) AS definition, pg_get_userbyid(c.relowner) AS owner, c.oid::text AS oid
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = 'p.t'::regclass AND starts_with(c.relname, $1) ORDER BY 1`,
      [TABLE_INDEX_PREFIX],
    ),
  );
  return rows as unknown as IndexRow[];
}

async function partitionIndexes(db: Database): Promise<number> {
  const [row] = await db.read((read) =>
    read.query(
      `SELECT count(*)::integer AS n FROM pg_inherits h JOIN pg_index i ON i.indexrelid = h.inhrelid
        WHERE h.inhparent IN (SELECT i.indexrelid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
                               WHERE i.indrelid = 'p.t'::regclass AND starts_with(c.relname, $1))`,
      [TABLE_INDEX_PREFIX],
    ),
  );
  return row?.n as number;
}

function refusal(result: unknown): UmbraError {
  expect(result).toBeInstanceOf(UmbraError);
  const error = result as UmbraError;
  expect(error.code, error.message).toBe("migration-failed");
  expect(error.details).toMatchObject({ reason: "table-index", schema: "p", table: "t" });
  return error;
}

describe.each(BACKENDS)("table indexes on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop());

  async function fresh(): Promise<Database> {
    return (await backend.database("SELECT 1")).db;
  }

  it("builds a declared partial index on the provider's partitioned table, owned by the provider's role", async () => {
    const db = await fresh();
    await startup(db, [provider, requester("r", [{ columns: ["s", "k"], where: "s IS NOT NULL" }])]);
    const [index, ...more] = await ours(db);
    expect(more).toEqual([]);
    expect(index?.owner).toBe(planSchemas([provider]).writeRole("p"));
    expect(index?.definition).toContain("(s, k) WHERE (s IS NOT NULL)");
    expect(await partitionIndexes(db)).toBe(2);
  });

  it("shares one index between modules whose declarations Postgres reads the same", async () => {
    const db = await fresh();
    await startup(db, [
      provider,
      requester("r", [{ columns: ["k"], where: "s IS NOT NULL" }]),
      requester("q", [{ columns: ["k"], where: "  s is not null" }]),
    ]);
    expect((await ours(db)).length).toBe(1);
  });

  it("writes params as literals of their kinds", async () => {
    const db = await fresh();
    const where = "b = $1 AND s = $2 AND k > $3 AND $4";
    await startup(db, [provider, requester("r", [{ columns: ["k"], where, params: [new Uint8Array([0xab]), "it's", 5n, true] }])]);
    const [index] = await ours(db);
    expect(index?.definition).toContain("'\\xab'::bytea");
    expect(index?.definition).toContain("'it''s'::text");
    expect(index?.definition).toContain("k > 5");
  });

  it("keeps the index across restarts, and drops it once no part declares it", async () => {
    const db = await fresh();
    const declaring = [provider, requester("r", [{ columns: ["k"], where: "s IS NOT NULL" }])];
    await startup(db, declaring);
    const [first] = await ours(db);
    await startup(db, declaring);
    expect((await ours(db)).map((row) => row.oid)).toEqual([first?.oid]);
    await startup(db, [provider, requester("r", [])]);
    expect(await ours(db)).toEqual([]);
    expect(await partitionIndexes(db)).toBe(0);
  });

  it("refuses a predicate using the module's own function, and builds nothing", async () => {
    const db = await fresh();
    const sql = "CREATE TABLE r.own (k bigint PRIMARY KEY); " +
      "CREATE FUNCTION r.small(bigint) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 < 10'";
    const error = refusal(await outcome(startup(db, [provider, { ...requester("r", [{ columns: ["k"], where: "r.small(k)" }], sql), provides: [{ name: "r-rows", table: { schema: "r", tables: ["own"] } }] }])));
    expect(error.message).toContain("outside pg_catalog");
    expect(await ours(db)).toEqual([]);
  });

  it("refuses a predicate that is not SQL over the table, or holds a second statement, and leaves the table", async () => {
    for (const where of ["missing IS NOT NULL", "s IS NOT NULL; DROP TABLE p.t"]) {
      const db = await fresh();
      const error = refusal(await outcome(startup(db, [provider, requester("r", [{ columns: ["k"], where }])])));
      expect(error.message).toContain("failed on a copy of the table");
      const [row] = await db.read((read) => read.query("SELECT to_regclass('p.t') IS NOT NULL AS found"));
      expect(row?.found).toBe(true);
      expect(await ours(db)).toEqual([]);
    }
  });
});

describe("literals for table index params", () => {
  it("writes each kind of value, and doubles quotes", () => {
    expect(withLiterals("a = $1 AND b = $2 AND c = $3 AND d = $4 AND e IS $5 AND f = $6", ["o'k", 2, -3n, false, null, new Uint8Array([1, 255])])).toBe(
      "a = 'o''k' AND b = (2) AND c = (-3) AND d = FALSE AND e IS NULL AND f = '\\x01ff'::bytea",
    );
  });

  it("refuses a $n with no param, a number with no literal, and a string holding NUL", () => {
    expect(() => withLiterals("a = $2", [1])).toThrow("$2 has no parameter");
    expect(() => sqlLiteral(Number.POSITIVE_INFINITY)).toThrow("no SQL literal");
    expect(() => sqlLiteral("a\0b")).toThrow("NUL");
  });
});
