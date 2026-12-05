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
//   UMBRADB_PUBLIC_URL     the module API's public base URL, which confidential-token-rpc puts in the URLs it hands out
//   UMBRADB_CFT_CONTRACTS  the confidential token contracts, comma-separated, each 0x… for an oz-cft-v0.4 contract
//                          or <kind>=0x… (default: the preview contract on preview, else none)
//   UMBRADB_CFT_CHAIN_ID   the chain id MetaMask sees for them (default 1296978006, "MNPV")
//   UMBRADB_CFT_START      the height confidential-token-rpc starts at (default 0); on a database already past 0,
//                          a height above its cursor, kept the same from then on
//   UMBRADB_HOLDINGS_CONTRACTS  the oz-cft contracts the holdings modules serve, comma-separated 0x… (default: the
//                          test token on preview and preprod, else none, which leaves the holdings modules out)
//   UMBRADB_HISTORY_FILE   where start.sh exports the database's history before each run (default
//                          /tmp/umbradb.history.json)
//
// An empty variable counts as unset. In a TEE, set these where they are measured (for Veritee, the compose file's
// `environment`), never from a file on an unmeasured disk.
import {
  CONFIDENTIAL_HOLDINGS,
  CONFIDENTIAL_TOKEN_RPC,
  CORE_BLOCK_PARSED,
  CORE_CHAIN_EVENTS,
  CORE_CONTRACT_LOGS_FULL,
  CORE_CONTRACT_STATES,
  CORE_LEDGER_STATE,
  CORE_TX_RESULTS,
  coreEntry,
  defineConfig,
  HOLDINGS_OZ_CFT,
  HOLDINGS_REST_API,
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

// The ConfidentialFungibleToken deployment on preview.
const PREVIEW_CFT_CONTRACT = "0xaa546c28ecc2005161fb7fcd1b7acff072a44b94fd9d0d22758f91b7bbdf0985";
const cftContracts = (optional("UMBRADB_CFT_CONTRACTS") ?? (network === "preview" ? PREVIEW_CFT_CONTRACT : ""))
  .split(",")
  .map((item) => item.trim())
  .filter((item) => item !== "")
  .map((item) => {
    const [kind, contract] = item.includes("=") ? item.split("=", 2) : ["oz-cft-v0.4", item];
    return { kind: kind as string, contract: contract as string };
  });

/** The variable as a safe integer from `min`, or undefined when unset. */
function integerFrom(name: string, min: number): number | undefined {
  const value = optional(name);
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min) {
    throw new Error(`${name} is "${value}", not an integer from ${min}`);
  }
  return n;
}

// The cft-client test token on each network.
const TEST_HOLDINGS_CONTRACTS: Partial<Record<string, string>> = {
  preview: "0x3f476e8df0d4b89e9b62704e0a124e9d98b993f212fbcbd432f1aadd51c659c1",
  preprod: "0xd1456661ce2d9c8dacc8b9e37cad92118b8083e8ef2a7340cdc8ef50f5378c96",
};
const holdingsContracts = (optional("UMBRADB_HOLDINGS_CONTRACTS") ?? TEST_HOLDINGS_CONTRACTS[network] ?? "")
  .split(",")
  .map((item) => item.trim())
  .filter((item) => item !== "");
// start 0 resolves to the height after the history file's, so the modules join an existing database at its cursor.
const holdingsEntries =
  holdingsContracts.length === 0
    ? []
    : [
        CONFIDENTIAL_HOLDINGS.entry({ start: 0, config: {} }),
        HOLDINGS_OZ_CFT.entry({
          start: 0,
          config: { contracts: holdingsContracts.map((contract) => ({ contract, fieldOffset: null })) },
        }),
        HOLDINGS_REST_API.entry({ start: 0, config: {} }),
      ];

export const modules = [
  TOKEN_METADATA,
  TOKEN_METADATA_API,
  CONFIDENTIAL_TOKEN_RPC,
  ...(holdingsEntries.length === 0 ? [] : [CONFIDENTIAL_HOLDINGS, HOLDINGS_OZ_CFT, HOLDINGS_REST_API]),
];

export default defineConfig({
  // The database's own history, which start.sh exports before each run, so a new build continues it.
  history: optional("UMBRADB_HISTORY_FILE") ?? "/tmp/umbradb.history.json",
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
    ...(cftContracts.length === 0
      ? []
      : [
          CONFIDENTIAL_TOKEN_RPC.entry({
            start: integerFrom("UMBRADB_CFT_START", 0) ?? 0,
            config: {
              contracts: cftContracts,
              chainId: integerFrom("UMBRADB_CFT_CHAIN_ID", 1) ?? 1_296_978_006,
              publicUrl: optional("UMBRADB_PUBLIC_URL") ?? null,
            },
          }),
        ]),
    ...holdingsEntries,
  ],
});
