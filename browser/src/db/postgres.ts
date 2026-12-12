/**
 * The PostgreSQL backend in the browser build, in place of `src/db/postgres.ts`: a page cannot open a connection to a
 * PostgreSQL server, so the browser runs PGlite only (`./database.ts`), and a PostgreSQL database refuses here.
 */

import type { SslMode } from "../../../src/config/database-parts.js";
import type { Database } from "../../../src/db/api.js";
import { UmbraError } from "../../../src/db/errors.js";

/** The options `src/db/postgres.ts` takes, for the same types. */
export interface PostgresOptions {
  readonly connection: PostgresConnection;
}

/** The connection `src/db/postgres.ts` takes, for the same types. */
export type PostgresConnection = {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password?: string;
  readonly name: string;
  readonly ssl: SslMode;
};

/** Refuses: there is no PostgreSQL in the browser. */
export function openPostgres(_options: PostgresOptions): Database {
  throw new UmbraError(
    "invalid-configuration",
    "the browser build has no PostgreSQL backend: it keeps its database in PGlite",
    { parameter: "database" },
  );
}
