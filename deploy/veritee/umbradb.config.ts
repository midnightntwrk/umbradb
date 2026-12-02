// The container image's configuration (deploy/veritee/Dockerfile bakes it in as /app/umbradb.config.ts). The modules
// are fixed here, so what the process stores is fixed by the image; where it runs is read from the environment:
//
//   UMBRADB_NETWORK        required: mainnet, preprod, preview, stagenet or undeployed
//   UMBRADB_NODE_URL       required: the node's WebSocket URL (a secret setting: never shown or logged)
//   UMBRADB_DB_HOST        PostgreSQL's host or socket directory (default /var/run/postgresql)
//   UMBRADB_DB_PORT        its port (default 5432)
//   UMBRADB_DB_USER        its login (default umbradb)
//   UMBRADB_DB_PASSWORD    its password (default none: peer or trust authentication)
//   UMBRADB_DB_NAME        the database (default umbradb_<network>)
//   UMBRADB_DB_SSL         disable, require or verify-full (default: disable for a socket or loopback host, else require)
//   UMBRADB_LISTEN_API     the module API's address (default 0.0.0.0:8091)
//   UMBRADB_LISTEN_ADMIN   the admin endpoints' address (default 0.0.0.0:8081)
//   UMBRADB_API_DOCS       off, spec or ui (default off)
//
// An empty variable counts as unset. In a TEE, set these where they are measured (for Veritee, the compose file's
// `environment`), never from a file on an unmeasured disk.
import {
  CORE_BLOCK_PARSED,
  CORE_CHAIN_EVENTS,
  CORE_CONTRACT_LOGS_FULL,
  CORE_CONTRACT_STATES,
  CORE_LEDGER_STATE,
  CORE_TX_RESULTS,
  coreEntry,
  defineConfig,
  TOKEN_METADATA,
  TOKEN_METADATA_API,
} from "umbradb";

function optional(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

function required(name: string): string {
  const value = optional(name);
  if (value === undefined) throw new Error(`${name} is not set`);
  return value;
}

/** The value when it is one of `choices`, undefined when unset; anything else is an error. */
function oneOf<const T extends string>(name: string, choices: readonly T[]): T | undefined {
  const value = optional(name);
  if (value === undefined) return undefined;
  if (!(choices as readonly string[]).includes(value)) throw new Error(`${name} is "${value}", not one of ${choices}`);
  return value as T;
}

function port(name: string): number | undefined {
  const value = optional(name);
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} is "${value}", not a port`);
  return n;
}

/** `{ [key]: value }`, or nothing when the value is undefined, so that an unset variable leaves UmbraDB's default. */
function given<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

const network = oneOf("UMBRADB_NETWORK", ["mainnet", "preprod", "preview", "stagenet", "undeployed"]);
if (network === undefined) throw new Error("UMBRADB_NETWORK is not set");

const core = {
  network,
  node: required("UMBRADB_NODE_URL"),
  database: {
    kind: "postgres" as const,
    host: optional("UMBRADB_DB_HOST") ?? "/var/run/postgresql",
    user: optional("UMBRADB_DB_USER") ?? "umbradb",
    name: optional("UMBRADB_DB_NAME") ?? `umbradb_${network}`,
    ...given("port", port("UMBRADB_DB_PORT")),
    ...given("password", optional("UMBRADB_DB_PASSWORD")),
    ...given("ssl", oneOf("UMBRADB_DB_SSL", ["disable", "require", "verify-full"])),
  },
  listen: {
    api: optional("UMBRADB_LISTEN_API") ?? "0.0.0.0:8091",
    admin: optional("UMBRADB_LISTEN_ADMIN") ?? "0.0.0.0:8081",
  },
  ...given("apiDocs", oneOf("UMBRADB_API_DOCS", ["off", "spec", "ui"])),
};

export const modules = [TOKEN_METADATA, TOKEN_METADATA_API];

export default defineConfig({
  entries: [
    coreEntry({ start: 0, config: core }),
    CORE_CHAIN_EVENTS.entry({ start: 0, config: {} }),
    CORE_BLOCK_PARSED.entry({ start: 0, config: {} }),
    CORE_TX_RESULTS.entry({ start: 0, config: {} }),
    CORE_LEDGER_STATE.entry({ start: 0, config: {} }),
    CORE_CONTRACT_STATES.entry({ start: 0, config: {} }),
    CORE_CONTRACT_LOGS_FULL.entry({ start: 0, config: {} }),
    TOKEN_METADATA.entry({ start: 0, config: {} }),
    TOKEN_METADATA_API.entry({ start: 0, config: {} }),
  ],
});
