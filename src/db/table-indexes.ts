/**
 * Indexes a module declares on a table of an item it requires (`tableIndexes`, `src/modules/declaration.ts`). Only
 * the table's owner may index it, so UmbraDB builds them at startup, after the module's migrations:
 *
 * 1. **Trial**, under the module's role: the index on an empty temporary copy of the table, its `$n` written as
 *    literals. Postgres's own reading of the predicate (`pg_get_expr`) is kept, and the trial index must depend on
 *    nothing outside the built-in catalog, so a core index never ties core to a module's function or type.
 * 2. **Build**, under the owner's role: `CREATE INDEX IF NOT EXISTS` from that reading. The name hashes the table, the
 *    columns and the predicate, so modules declaring the same index share one.
 *
 * The last startup transaction drops every `umbradb_ix_*` index no part declared. Modules are trusted (as in
 * `./multi-statement.ts`): the trial guards against mistakes, not a module that means harm.
 */

import { createHash } from "node:crypto";
import { quoteIdentifier } from "../deterministic-postgresql/index.js";
import type { Transaction } from "./api.js";
import { UmbraError } from "./errors.js";
import type { SchemaPlan } from "./roles.js";

/** A value of a `where`'s `$1`, `$2`, …; written into the index's SQL as a literal, since DDL takes no parameters. */
export type TableIndexParam = string | number | bigint | boolean | Uint8Array | null;

/** A declared index with its item resolved to the table's schema. */
export interface TableIndexRequest {
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly where?: string;
  readonly params?: readonly TableIndexParam[];
}

/** The prefix of every index this file builds, and so of every index it may drop. */
export const TABLE_INDEX_PREFIX = "umbradb_ix_";

const TRIAL = "umbradb_index_trial";

/** The trial index's predicate as Postgres reads it, and how many objects it depends on besides its table. */
const TRIAL_FACTS = `SELECT pg_get_expr(i.indpred, i.indrelid) AS predicate,
    (SELECT count(*) FROM pg_depend d
      WHERE d.classid = 'pg_class'::regclass AND d.objid = i.indexrelid
        AND NOT (d.refclassid = 'pg_class'::regclass AND d.refobjid = i.indrelid))::integer AS outside
  FROM pg_index i WHERE i.indrelid = 'pg_temp.${TRIAL}'::regclass`;

const OURS = `SELECT n.nspname AS schema, c.relname AS name FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('i', 'I') AND NOT c.relispartition AND starts_with(c.relname, '${TABLE_INDEX_PREFIX}')
    AND n.nspname = ANY($1::text[])`;

/** `value` as an SQL literal (standard-conforming strings, as every UmbraDB session has). */
export function sqlLiteral(value: TableIndexParam): string {
  if (value === null) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "bigint") return `(${value})`;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${value} has no SQL literal`);
    return `(${value})`;
  }
  if (value instanceof Uint8Array) return `'\\x${Buffer.from(value).toString("hex")}'::bytea`;
  if (value.includes("\0")) throw new Error("a string holding NUL has no SQL literal");
  return `'${value.replaceAll("'", "''")}'`;
}

/** `where` with each `$n` replaced by the literal of `params[n - 1]`. */
export function withLiterals(where: string, params: readonly TableIndexParam[]): string {
  return where.replace(/\$(\d+)/g, (_, digits: string) => {
    const index = Number(digits) - 1;
    if (index < 0 || index >= params.length) throw new Error(`$${digits} has no parameter (${params.length} given)`);
    return sqlLiteral(params[index] as TableIndexParam);
  });
}

/** The index's name: the prefix and a hash of what it indexes, so identical declarations meet. */
export function tableIndexName(
  schema: string,
  table: string,
  columns: readonly string[],
  predicate: string | null,
): string {
  const hash = createHash("sha256").update(JSON.stringify([schema, table, columns, predicate])).digest("hex");
  return `${TABLE_INDEX_PREFIX}${hash.slice(0, 32)}`;
}

function refused(label: string, request: TableIndexRequest, why: string, cause?: unknown): UmbraError {
  return new UmbraError(
    "migration-failed",
    `${label}: its index on ${request.schema}.${request.table} (${request.columns.join(", ")}) ${why}`,
    { reason: "table-index", schema: request.schema, table: request.table },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Builds `requests` in `tx` (see the module comment): the trial under `trialRole` (null for UmbraDB's own parts, which
 * run as the login), the index under the table schema's role. Resolves with the indexes' names.
 */
export async function buildTableIndexes(
  tx: Transaction,
  plan: SchemaPlan,
  label: string,
  trialRole: string | null,
  requests: readonly TableIndexRequest[],
): Promise<string[]> {
  const names: string[] = [];
  await tx.execute("SET LOCAL search_path = pg_catalog, pg_temp");
  for (const request of requests) {
    const target = `${quoteIdentifier(request.schema)}.${quoteIdentifier(request.table)}`;
    const columns = request.columns.map(quoteIdentifier).join(", ");
    let where: string | null = null;
    try {
      if (request.where !== undefined) where = withLiterals(request.where, request.params ?? []);
    } catch (error) {
      throw refused(label, request, `has a where it cannot write: ${(error as Error).message}`);
    }

    let facts: Record<string, unknown> | undefined;
    try {
      if (trialRole !== null) await tx.execute(`SET LOCAL ROLE ${quoteIdentifier(trialRole)}`);
      await tx.execute(`CREATE TEMPORARY TABLE ${TRIAL} (LIKE ${target}) ON COMMIT DROP`);
      await tx.execute(`CREATE INDEX ON pg_temp.${TRIAL} (${columns})${where === null ? "" : ` WHERE ${where}`}`);
      [facts] = await tx.query(TRIAL_FACTS);
      await tx.execute(`DROP TABLE pg_temp.${TRIAL}`);
      await tx.execute("RESET ROLE");
    } catch (error) {
      if (!(error instanceof UmbraError) || error.code !== "database-error") throw error;
      throw refused(label, request, `failed on a copy of the table: ${error.message}`, error);
    }
    if ((facts?.outside as number) > 0) {
      throw refused(
        label,
        request,
        "uses a function, operator, type or collation outside pg_catalog: a core index may depend on built-ins only",
      );
    }

    const predicate = (facts?.predicate as string | null) ?? null;
    const name = tableIndexName(request.schema, request.table, request.columns, predicate);
    const owner = plan.schemas.find((schema) => schema.name === request.schema)?.role;
    if (owner !== undefined) await tx.execute(`SET LOCAL ROLE ${quoteIdentifier(owner)}`);
    const condition = predicate === null ? "" : ` WHERE ${predicate}`;
    await tx.execute(`CREATE INDEX IF NOT EXISTS ${quoteIdentifier(name)} ON ${target} (${columns})${condition}`);
    await tx.execute("RESET ROLE");
    names.push(name);
  }
  return names;
}

/** Drops every index of this file in the plan's schemas and UmbraDB's own that is not in `kept`. */
export async function dropUnusedTableIndexes(
  tx: Transaction,
  plan: SchemaPlan,
  kept: ReadonlySet<string>,
): Promise<void> {
  const schemas = [...plan.schemas.map((schema) => schema.name), "core_chain", "core_digest"];
  for (const row of await tx.query(OURS, [schemas])) {
    if (kept.has(row.name as string)) continue;
    await tx.execute(`DROP INDEX ${quoteIdentifier(row.schema as string)}.${quoteIdentifier(row.name as string)}`);
  }
}
