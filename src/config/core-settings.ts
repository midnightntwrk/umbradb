/**
 * The `core` entry's settings schemas: the core settings table as two zod 4 object schemas.
 * {@link PUBLIC_CORE_SCHEMA} is for the public (core) process, whose entry has the node's URL and the lockstep list.
 * {@link PRIVATE_CORE_SCHEMA} is for a private process, whose entry has instead its instance id, the public database
 * and the core's transport.
 *
 * Each field carries its kind (`data`, `operational` or `secret`) on its outermost schema, read as
 * `schema.shape[field].meta().kind` like a module's settings, and its default, applied to an absent field. The
 * validation (`./validate.ts`) parses a `core` revision of this build with the schema of the process's side.
 *
 * The builders' types (`CoreSettings`, `./entries.ts`) are written by hand, so that a public entry declares a private
 * one's fields `never` (and the reverse) and the compiler's messages name the fields as written.
 * `test/config/core-settings.test.ts` checks that they equal these schemas' input types, so the two cannot drift apart.
 *
 * **`database`**: the database's parts, never a connection string ({@link databaseSetting}, also used for a private
 * process's `publicDatabase`). It is operational, with its `password` part secret. A public process's
 * `transportReader` is required with a PostgreSQL database and `listen.privateLink`, and rejected with PGlite
 * (`transportReaderRule`).
 *
 * Choices the core settings table leaves open:
 * - `genesisHash` is a data field, required with `network: "custom"` and rejected with the four known networks, whose
 *   genesis hashes are built in;
 * - hashes are 32 bytes;
 * - `ledgerSources` names each of the four ledger versions, `vendored` unless given;
 * - `listen.admin` defaults to `0.0.0.0:8081`, also when `listen` is given without it;
 * - addresses are `host:port`: a host name, an IPv4 address or a bracketed IPv6 address, and a port from 0 to 65535;
 * - the integers are the plain data's (0 to 2^53 − 1), and `apiReadTimeoutMs` is from 1 to
 *   {@link MAX_READ_TIMEOUT_MS}, the read option's bounds;
 * - every nested object is strict: a field it does not have is rejected, not dropped;
 * - `apiCorsOrigins` is `"*"` or a non-empty list of origins as a browser sends them in `Origin` ({@link isOrigin}),
 *   with no default: absent, the module API's listener answers no cross-origin request.
 *
 * **`ledgerTable`**: its default is the network's built-in table (`../ledger/networks.json`), and a configured table
 * adds to or replaces parts of it (`../ledger/version-table.ts`). Both schemas check the version table's rules on a
 * configured table, each finding with its path inside `ledgerTable`:
 * - `spec_version`s are `u32`s;
 * - a row's bounds come smaller first, and its ledger is one this build carries;
 * - no `spec_version` is in two configured rows;
 * - one pin per height, and each pin's version is covered by a row;
 * - a `custom` network sets its own rows.
 *
 * Then they give the table in effect as the parsed `ledgerTable` (`.overwrite`, which keeps the object schema, so
 * `shape` and the kinds still read as above). So the history records the table a revision ran with, with every
 * default applied.
 *
 * **Renamed settings** ({@link RENAMED_CORE_SETTINGS}): the private link's two addresses were `listen.transport` and
 * `coreTransport`; they are `listen.privateLink` and `privateLink`. The validation refuses an old key, naming the new
 * one (`renamed-setting`, `./validate.ts`).
 */

import { z } from "zod";
import { MAX_READ_TIMEOUT_MS } from "../db/read-options.js";
import {
  type DatabaseParts,
  type DatabasePartsInput,
  DEFAULT_POSTGRES_PORT,
  defaultSsl,
  SSL_MODES,
  type SslMode,
} from "./database-parts.js";
import { ledgerTableIssuesOf, ledgerTableOf } from "../ledger/networks.js";
import type { ConfiguredLedgerTable } from "../ledger/version-table.js";
import { SEMVER } from "../modules/validation.js";
import { instanceIdSchema } from "../private/instance-id.js";

/** Which process a configuration is for: the public (core) process, or a private one. */
export type ProcessSide = "public" | "private";

/** Byte values: `0x`, then two lowercase hex digits a byte. */
export const HEX_BYTES = /^0x(?:[0-9a-f]{2})*$/;

/** A 32-byte hash, as a byte value: `0x` and 64 lowercase hex digits. */
export const HASH_HEX = /^0x[0-9a-f]{64}$/;

/** The admin listener's default address. */
export const DEFAULT_ADMIN_ADDRESS = "0.0.0.0:8081";

/** A byte value, for the `core` entry and for any module that takes bytes. */
export const hexBytes = () =>
  z.string().regex(HEX_BYTES, { error: "expected bytes as 0x-prefixed lowercase hex, two digits a byte" });

/** A 32-byte hash as a byte value. */
export const hashHex = () =>
  z.string().regex(HASH_HEX, { error: "expected a 32-byte hash as 0x-prefixed lowercase hex, 64 digits" });

const DATA = { kind: "data" } as const;
const OPERATIONAL = { kind: "operational" } as const;
const SECRET = { kind: "secret" } as const;

/** A height, count, duration or size: an integer from 0, as plain data's integers are. */
const count = () => z.number().int().min(0);

/** Text that is not empty. */
const text = () => z.string().min(1);

/** `host:port`: a host name or IPv4 address without spaces, or a bracketed IPv6 address; then the port. */
const ADDRESS = /^(?:\[[0-9A-Fa-f:.]+\]|[^\s:/[\]@]+):(\d{1,5})$/;

/** True for an address `host:port` whose port is from 0 to 65535. */
function isAddress(value: string): boolean {
  const match = ADDRESS.exec(value);
  return match !== null && Number(match[1]) <= 65_535;
}

const address = () =>
  z.string().refine(isAddress, { error: "expected an address host:port, its port from 0 to 65535" });

/** An origin's form: a scheme, `://`, then a host and an optional port, in lowercase, with no path, query or user. */
const ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^\s/?#@A-Z]+$/;

/**
 * True for an origin as a browser sends it in `Origin`: {@link ORIGIN}'s form, and for `http` and `https` exactly the URL
 * standard's serialization (no default port, the host in its ASCII form). Another scheme (an extension's, a web view's)
 * has no origin of its own in the URL standard, so its form is all that is checked. `null`, an opaque origin's, is not
 * one.
 */
function isOrigin(value: string): boolean {
  if (!ORIGIN.test(value)) return false;
  if (!/^https?:/.test(value)) return true;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

const NOT_AN_ORIGIN =
  "expected an origin as a browser sends it in Origin: scheme://host or scheme://host:port, in lowercase, with no path, " +
  'no trailing slash and no default port (https://wallet.example); "*" alone, not in a list, allows any origin';

/** `apiCorsOrigins`: `"*"`, any origin, or the origins allowed, at least one. */
const corsOrigins = () =>
  z.union(
    [
      z.literal("*"),
      z
        .array(z.string().refine(isOrigin, { error: NOT_AN_ORIGIN }))
        .min(1, { error: "an empty list allows no origin: leave apiCorsOrigins out for none" }),
    ],
    { error: 'expected "*" (any origin) or a list of origins, such as ["https://wallet.example"]' },
  );

/** A port: 1 to 65535. */
const port = () => z.number().int().min(1).max(65_535);

/** PostgreSQL's parts: once parsed, `ssl` is filled with its default for the host. */
const POSTGRES_PARTS = z
  .strictObject({
    kind: z.literal("postgres"),
    host: text(),
    port: port().default(DEFAULT_POSTGRES_PORT),
    user: text(),
    password: z.string().optional(),
    name: text(),
    ssl: z.enum(SSL_MODES as [SslMode, ...SslMode[]]).optional(),
  })
  .overwrite((parts) => ({ ...parts, ssl: parts.ssl ?? defaultSsl(parts.host) }));

/** PGlite's parts: exactly one of `path` and `memory: true`. */
const PGLITE_PARTS = z
  .strictObject({ kind: z.literal("pglite"), path: text().optional(), memory: z.literal(true).optional() })
  .superRefine((parts, context) => {
    if ((parts.path === undefined) === (parts.memory === undefined)) {
      context.addIssue({
        code: "custom",
        message: 'a PGlite database is { kind: "pglite", path } or { kind: "pglite", memory: true }, one of the two',
      });
    }
  });

/** The rejection of a connection string: the message never repeats the value, which may hold a password. */
const CONNECTION_STRING =
  'a connection string is refused: give the database\'s parts, { kind: "postgres", host, port, user, password, name, ' +
  'ssl }, { kind: "pglite", path } or { kind: "pglite", memory: true }';

/**
 * The `database` setting, and a private process's `publicDatabase`: the database's parts (`./database-parts.ts`),
 * never a connection string. It is typed by hand as the parts' union, so that the builders' types and these schemas'
 * input types stay equal (`test/config/core-settings.test.ts`). (zod infers PGlite's two forms as one object with both
 * parts optional; its refinement takes exactly one.)
 */
export const databaseSetting = (): z.ZodType<DatabaseParts, DatabasePartsInput> =>
  z.discriminatedUnion("kind", [POSTGRES_PARTS, PGLITE_PARTS], {
    error: (issue) => (typeof issue.input === "string" ? CONNECTION_STRING : undefined),
  }) as unknown as z.ZodType<DatabaseParts, DatabasePartsInput>;

/** `core.transportReader`: a login; its other parts are `database`'s. */
const transportReader = () => z.strictObject({ user: text(), password: z.string().optional() });

/** The node's WebSocket URL. */
const NODE = /^wss?:\/\/\S+$/;

/** A ledger version: `../config/build.ts`'s `LedgerName`, including `v9-rc3` and `v9-rc5`. */
const LEDGER = z.enum(["v8", "v9-rc3", "v9-rc5", "v9", "v10"]);

/** Where a ledger version's packages come from. */
const SOURCE = z.enum(["vendored", "released"]).default("vendored");

/** The fields every process's `core` entry has, in the core settings table's order. */
const BASE = {
  network: z.enum(["mainnet", "preprod", "preview", "stagenet", "undeployed", "custom"]).meta(DATA),
  genesisHash: hashHex().optional().meta(DATA),
  ledgerTable: z
    .strictObject({
      rows: z
        .array(z.strictObject({ specVersionMin: count(), specVersionMax: count(), ledger: LEDGER }))
        .optional(),
      pins: z.array(z.strictObject({ height: count(), hash: hashHex(), specVersion: count() })).optional(),
    })
    .optional()
    .meta(DATA),
  ledgerSources: z
    .strictObject({ v8: SOURCE, "v9-rc3": SOURCE, "v9-rc5": SOURCE, v9: SOURCE, v10: SOURCE })
    .prefault({})
    .meta(DATA),
  sweep: z.enum(["on", "off"]).default("on").meta(DATA),
  retainStates: count().default(0).meta(DATA),
  // Operational, its `password` part secret: `./redact.ts` hides a `password` part of an operational field.
  database: databaseSetting().meta(OPERATIONAL),
  listen: z
    .strictObject({
      api: address().optional(),
      admin: address().default(DEFAULT_ADMIN_ADDRESS),
      privateLink: address().optional(),
    })
    .prefault({})
    .meta(OPERATIONAL),
  tipCap: count().default(600).meta(OPERATIONAL),
  prefetchWindow: count().default(64).meta(OPERATIONAL),
  // `core-ledger-state` compares its root with the node's at block 0, at every multiple of this, and at the heights
  // `src/backbone/core-ledger-state/root-checks.ts` adds; 1 compares every height.
  ledgerRootInterval: z.number().int().min(1).default(600).meta(OPERATIONAL),
  // How many prefetched blocks' node calls go in one JSON-RPC batch frame (`src/node/client.ts`, **Batches**); 1 sends
  // every call in a frame of its own.
  nodeBatchBlocks: z.number().int().min(1).default(8).meta(OPERATIONAL),
  backoffCeilingMs: count().default(30_000).meta(OPERATIONAL),
  backupAtStop: text().optional().meta(OPERATIONAL),
  // SIGUSR2 writes a backup there at the loop's next pause.
  backupOnSignal: text().optional().meta(OPERATIONAL),
  tls: z
    .strictObject({ certificate: text(), key: text(), trustedRoots: z.array(text()) })
    .optional()
    .meta(SECRET),
  livenessTimeoutMs: count().default(30_000).meta(OPERATIONAL),
  apiReadTimeoutMs: z.number().int().min(1).max(MAX_READ_TIMEOUT_MS).default(30_000).meta(OPERATIONAL),
  // `spec` serves /openapi.json and /asyncapi.json on the module API; `ui` also their UIs at /docs and /docs/events.
  apiDocs: z.enum(["off", "spec", "ui"]).default("off").meta(OPERATIONAL),
  // The origins whose pages the module API's listener answers cross-origin (`../runner/api-cross-origin.ts`).
  apiCorsOrigins: corsOrigins().optional().meta(OPERATIONAL),
  slowBlockMs: count().default(60_000).meta(OPERATIONAL),
  followingThreshold: count().default(3).meta(OPERATIONAL),
  readinessLag: count().optional().meta(OPERATIONAL),
  fullPageWritesOffAllowed: z.boolean().default(false).meta(OPERATIONAL),
  developmentOptIn: z.boolean().default(false).meta(OPERATIONAL),
  // `core-ledger-state`'s copy of the counts and child lists its reclamation reads: at most how many keys of each (0: no
  // copy), and whether every key it answers is also read from the database. Operational: what is stored does not
  // depend on it.
  reclamationCache: z
    .strictObject({ keys: count().default(100_000), verify: z.boolean().default(false) })
    .prefault({})
    .meta(OPERATIONAL),
};

/** `genesisHash` is required with the network `custom`, and only then. */
function genesisHashRule(settings: { network: string; genesisHash?: string | undefined }, context: z.RefinementCtx) {
  if (settings.network === "custom" && settings.genesisHash === undefined) {
    context.addIssue({
      code: "custom",
      path: ["genesisHash"],
      message: "a custom network needs genesisHash, its genesis block's hash as 0x-prefixed lowercase hex",
    });
  }
  if (settings.network !== "custom" && settings.genesisHash !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["genesisHash"],
      message:
        "genesisHash is given only with network custom: the genesis hashes of mainnet, preprod, preview and stagenet " +
        "are built in, and undeployed takes its local node's",
    });
  }
}

/** The `core` settings `transportReader`'s rule reads. */
type TransportReaderSettings = {
  database: DatabaseParts;
  listen: { privateLink?: string | undefined };
  transportReader?: unknown;
};

/**
 * `transportReader` is required where the database is PostgreSQL and `listen.privateLink` is set, since the transport's
 * reads run as that login. It is rejected on PGlite, whose database has one session, the writer's.
 */
function transportReaderRule(settings: TransportReaderSettings, context: z.RefinementCtx) {
  const given = settings.transportReader !== undefined;
  if (settings.database.kind === "postgres" && settings.listen.privateLink !== undefined && !given) {
    context.addIssue({
      code: "custom",
      path: ["transportReader"],
      message:
        "a PostgreSQL database with listen.privateLink needs transportReader { user, password }, a login that may " +
        "only read, which the transport's reads run as",
    });
  }
  if (settings.database.kind === "pglite" && given) {
    context.addIssue({
      code: "custom",
      path: ["transportReader"],
      message:
        "transportReader is refused on PGlite: its database has one session, the writer's, which the transport's reads " +
        "share",
    });
  }
}

/** The `core` settings `ledgerTable` reads: the network, and the table as configured. */
type LedgerTableSettings = { network: string; ledgerTable?: ConfiguredLedgerTable | undefined };

/**
 * The version table's rules on a configured `ledgerTable`, for its network (`../ledger/version-table.ts`).
 */
function ledgerTableRule(settings: LedgerTableSettings, context: z.RefinementCtx) {
  for (const issue of ledgerTableIssuesOf(settings.network, settings.ledgerTable)) {
    context.addIssue({ code: "custom", path: ["ledgerTable", ...issue.path], message: issue.message });
  }
}

/**
 * The settings with the table in effect as `ledgerTable`: the configured one over the network's built-in one.
 */
function withLedgerTable<S extends LedgerTableSettings>(settings: S): S {
  return { ...settings, ledgerTable: ledgerTableOf(settings.network, settings.ledgerTable) };
}

/** The public (core) process's `core` entry: the node's URL and the lockstep list. */
export const PUBLIC_CORE_SCHEMA = z
  .strictObject({
    ...BASE,
    node: z.string().regex(NODE, { error: "expected the node's WebSocket URL, ws or wss://" }).meta(SECRET),
    // Each one an instance id as a `hello` carries it (`../private/instance-id.ts`).
    lockstepInstances: z.array(instanceIdSchema()).default([]).meta(OPERATIONAL),
    transportReader: transportReader().optional().meta(OPERATIONAL),
  })
  .superRefine(genesisHashRule)
  .superRefine(transportReaderRule)
  .superRefine(ledgerTableRule)
  .overwrite(withLedgerTable);

/** A private process's `core` entry: instead of the node and the lockstep list, its own three fields. */
export const PRIVATE_CORE_SCHEMA = z
  .strictObject({
    ...BASE,
    // The id this process gives in its `hello` (`../private/instance-id.ts`).
    instanceId: instanceIdSchema().meta(OPERATIONAL),
    publicDatabase: databaseSetting().optional().meta(OPERATIONAL),
    privateLink: address().optional().meta(OPERATIONAL),
  })
  .superRefine(genesisHashRule)
  .superRefine(ledgerTableRule)
  .overwrite(withLedgerTable);

/** A renamed setting of the `core` entry: its old key and the key that replaced it, as paths in its `config`. */
export interface RenamedSetting {
  readonly from: SettingPath;
  readonly to: SettingPath;
}

/** A setting's path in the `core` entry's `config`: a field, or a field of an object field (`listen.privateLink`). */
export type SettingPath = readonly [string] | readonly [string, string];

/**
 * The `core` entry's renamed settings: the private link's listen address (`listen.transport`, now `listen.privateLink`)
 * and the address a private process connects to (`coreTransport`, now `privateLink`). An old key is refused on either
 * side, naming the new one (`renamed-setting`, `./validate.ts`).
 */
export const RENAMED_CORE_SETTINGS: readonly RenamedSetting[] = Object.freeze([
  Object.freeze({ from: ["listen", "transport"], to: ["listen", "privateLink"] } as const),
  Object.freeze({ from: ["coreTransport"], to: ["privateLink"] } as const),
]);

/** The `core` entry's schema for a process of `side`. */
export function coreSettingsSchema(side: ProcessSide): typeof PUBLIC_CORE_SCHEMA | typeof PRIVATE_CORE_SCHEMA {
  return side === "public" ? PUBLIC_CORE_SCHEMA : PRIVATE_CORE_SCHEMA;
}

/** A semver 2.0.0 version, by the grammar a module declaration's version is checked with (`../modules/validation.ts`). */
const SEMVER_TEXT = z.string().regex(SEMVER, { error: 'expected a semver version such as "1.0.0"' });

/**
 * The core version (`./build.ts`'s `CoreVersion`): the UmbraDB version and, per ledger version, its release name and
 * packages, each package's `sha256` a 32-byte hash as a byte value. A `core` entry's `version` must have this shape.
 */
export const CORE_VERSION_SCHEMA = z.strictObject({
  umbradb: SEMVER_TEXT,
  ledgers: z.array(
    z.strictObject({
      ledger: LEDGER,
      versionName: text(),
      packages: z.array(z.strictObject({ name: text(), version: SEMVER_TEXT, sha256: hashHex() })),
    }),
  ),
});
