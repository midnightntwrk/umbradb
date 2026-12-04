/**
 * The `confidential-token-rpc` module: shows a holder's balances in confidential token contracts to MetaMask, as
 * ERC-20 tokens on one custom network.
 *
 * - `POST /confidential-token-rpc/v1/registrations` takes a holder's EVM address and their key for each of the
 *   contracts they hold, and answers the custom network's URL, which carries a new access token. In a TEE, clients
 *   reach it only through the attested proxy, so that the keys are readable only inside it.
 * - `POST /confidential-token-rpc/v1/rpc/:token` answers MetaMask's JSON-RPC (`./rpc.ts`) for that registration.
 *
 * Each configured contract names its kind (`./reader.ts`), which parses its keys and reads its balances. Registrations
 * live in memory (`./registrations.ts`).
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { ReadHandle } from "../../db/api.js";
import { defineModule, type ProcessContext } from "../../modules/declaration.js";
import { defineRoute, RouteError } from "../../modules/route.js";
import { type AnyTokenKind, OZ_CFT_V0_4 } from "./reader.js";
import { type Registration, Registrations, RegistrationsFull } from "./registrations.js";
import { answerRpc, type BlockSummary, RPC_ERRORS, type RpcContext, type RpcToken } from "./rpc.js";

/** The module's id. */
export const CONFIDENTIAL_TOKEN_RPC_ID = "confidential-token-rpc";

/** The most contracts the module serves, and so the most keys one registration carries. */
export const MAX_CONTRACTS = 64;

const OPERATIONAL = { kind: "operational" } as const;
const BYTES32 = /^0x[0-9a-f]{64}$/;
const BYTES20 = /^0x[0-9a-f]{40}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const KIND_NAME = /^[a-z0-9][a-z0-9.-]*$/;

const contractAddress = z.string().regex(BYTES32, { error: "expected a 32-byte contract address as 0x-prefixed lowercase hex" });

/** A contract's token address on the custom network: its own setting, or the contract address's first 20 bytes. */
const tokenAddressOf = (contract: { contract: string; tokenAddress: string | null }): string =>
  contract.tokenAddress ?? contract.contract.slice(0, 42);

/** The settings, with `kind` one of `kindNames`. */
function settingsSchemaFor(kindNames: readonly [string, ...string[]]) {
  const contractSettings = z.object({
    contract: contractAddress,
    /** Which kind of contract it is: how its keys and balances are read. */
    kind: z.enum(kindNames),
    /** The token's pseudo-contract address on the network; by default the contract address's first 20 bytes. */
    tokenAddress: z.string().regex(BYTES20, { error: "expected a 20-byte address as 0x-prefixed lowercase hex" }).nullable().default(null),
  });
  return z.object({
    /** The token contracts, each shown as one ERC-20 token. */
    contracts: z
      .array(contractSettings)
      .min(1)
      .max(MAX_CONTRACTS)
      .superRefine((contracts, ctx) => {
        const contractsSeen = new Set<string>();
        const tokensSeen = new Set<string>();
        for (const [index, contract] of contracts.entries()) {
          if (contractsSeen.has(contract.contract)) ctx.addIssue({ code: "custom", path: [index, "contract"], message: "listed twice" });
          const token = tokenAddressOf(contract);
          if (tokensSeen.has(token)) ctx.addIssue({ code: "custom", path: [index, "tokenAddress"], message: `token address ${token} is taken` });
          contractsSeen.add(contract.contract);
          tokensSeen.add(token);
        }
      })
      .meta(OPERATIONAL),
    /** The custom network's EIP-155 chain id. */
    chainId: z.number().int().min(1).meta(OPERATIONAL),
    /** The public base URL of the module API (`https://host`), for the network URL a registration answers. */
    publicUrl: z
      .string()
      .regex(/^https?:\/\/[^\s/?#]+(?:\/[^\s?#]*)?$/, { error: "expected an http or https URL without query or fragment" })
      .nullable()
      .default(null)
      .meta(OPERATIONAL),
    /** How many registrations the process holds at most. */
    maxRegistrations: z.number().int().min(1).max(1_000_000).default(10_000).meta(OPERATIONAL),
  });
}

type Settings = z.output<ReturnType<typeof settingsSchemaFor>>;

/** A configured contract, with its kind resolved. */
interface Served {
  readonly contract: string;
  readonly kind: AnyTokenKind;
  readonly tokenAddress: string;
}

const registrationInput = z.object({
  /** The MetaMask account that should show the balances. */
  evmAddress: z.string().regex(EVM_ADDRESS, { error: "expected a 20-byte hex address" }),
  /** The holder's key for each contract to show, in the form the contract's kind takes. */
  keys: z.array(z.object({ contract: contractAddress, key: z.unknown() })).min(1).max(MAX_CONTRACTS),
});

const registrationOutput = z.strictObject({
  /** The custom network's RPC URL, or null when the module has no `publicUrl`: then prefix `rpcPath` yourself. */
  rpcUrl: z.string().nullable(),
  rpcPath: z.string(),
  chainId: z.int(),
  /** The registered contracts' tokens, in the order of the keys. */
  tokens: z.array(z.strictObject({ contract: z.string(), kind: z.string(), tokenAddress: z.string() })),
});

const rpcPathOf = (token: string): string => `/${CONFIDENTIAL_TOKEN_RPC_ID}/v1/rpc/${token}`;

const refused = (code: string, message: string) => new RouteError("invalid-argument", code, message);

function registrationRoute(settings: Settings, served: ReadonlyMap<string, Served>, store: Registrations) {
  return defineRoute({
    name: "register",
    description: "Registers a holder's keys for the contracts they hold and answers their MetaMask network URL.",
    input: registrationInput,
    output: registrationOutput,
    http: { method: "POST", path: "/v1/registrations" },
    async handle({ evmAddress, keys }) {
      const parsed = new Map<string, unknown>();
      for (const { contract, key } of keys) {
        const entry = served.get(contract);
        if (entry === undefined) throw refused("unknown-contract", `contract ${contract} is not served here`);
        if (parsed.has(contract)) throw refused("duplicate-contract", `contract ${contract} has two keys`);
        const value = entry.kind.parseKey(key);
        // Names the contract only: the key is a secret.
        if (value === null) throw refused("invalid-key", `the key for contract ${contract} is not a ${entry.kind.name} key`);
        parsed.set(contract, value);
      }
      let token: string;
      try {
        token = store.add({ evmAddress: Buffer.from(evmAddress.slice(2), "hex"), keys: parsed });
      } catch (error) {
        if (error instanceof RegistrationsFull) {
          throw new RouteError("resource-exhausted", "registrations-full", "no more registrations are accepted");
        }
        throw error;
      }
      const rpcPath = rpcPathOf(token);
      return {
        rpcUrl: settings.publicUrl === null ? null : `${settings.publicUrl.replace(/\/+$/, "")}${rpcPath}`,
        rpcPath,
        chainId: settings.chainId,
        tokens: [...parsed.keys()].map((contract) => {
          const entry = served.get(contract) as Served;
          return { contract, kind: entry.kind.name, tokenAddress: entry.tokenAddress };
        }),
      };
    },
  });
}

const BLOCK_SQL = `SELECT height, hash, parent_hash, floor(extract(epoch FROM block_time))::bigint AS time
  FROM core_block_commit.blocks WHERE height = $1`;
const EARLIEST_SQL = "SELECT min(height) AS height FROM core_block_commit.blocks";

async function blockAt(read: ReadHandle, height: bigint): Promise<BlockSummary | null> {
  const [row] = await read.query(BLOCK_SQL, [height]);
  if (row === undefined) return null;
  return {
    height: row.height as bigint,
    hash: row.hash as Uint8Array,
    parentHash: row.parent_hash as Uint8Array,
    time: row.time as bigint,
  };
}

/** The token at `entry` for one request: the holder's balance is 0 in a contract they registered no key for. */
function rpcToken(entry: Served, registration: Registration, read: ReadHandle, height: bigint): RpcToken {
  return {
    balance: async () => {
      if (!registration.keys.has(entry.contract)) return 0n;
      return entry.kind.balanceOf(registration.keys.get(entry.contract), entry.contract, read, height);
    },
    metadata: () => entry.kind.metadata(entry.contract, read, height),
  };
}

/** The module serving contracts of `kinds` (by default only OpenZeppelin's ConfidentialFungibleToken v0.4). */
export function confidentialTokenRpc(kinds: readonly AnyTokenKind[] = [OZ_CFT_V0_4]) {
  const byName = new Map(kinds.map((kind) => [kind.name, kind]));
  if (byName.size !== kinds.length || kinds.length === 0 || kinds.some((kind) => !KIND_NAME.test(kind.name))) {
    throw new Error("confidential-token-rpc needs one or more token kinds with distinct names of lowercase letters, digits, dots and hyphens");
  }
  const settingsSchema = settingsSchemaFor([...byName.keys()] as [string, ...string[]]);
  return defineModule({
    id: CONFIDENTIAL_TOKEN_RPC_ID,
    version: UMBRADB_VERSION,
    side: "public",
    requires: ["blocks"],
    provides: [],
    startsMidChain: true,
    configSchema: settingsSchema,
    migrations: [],
    points: {
      async "on-start-api"(p: ProcessContext, api) {
        const settings = settingsSchema.parse(p.revisions.at(-1)?.settings);
        const served = new Map<string, Served>(
          settings.contracts.map((contract) => [
            contract.contract,
            { contract: contract.contract, kind: byName.get(contract.kind) as AnyTokenKind, tokenAddress: tokenAddressOf(contract) },
          ]),
        );
        const byTokenAddress = new Map([...served.values()].map((entry) => [entry.tokenAddress.slice(2), entry]));
        const store = new Registrations(settings.maxRegistrations);
        api.route(registrationRoute(settings, served, store));
        api.http("POST", rpcPathOf(":token"), async ({ params, body }, read) => {
          const registration = store.get(params.token ?? "");
          if (registration === undefined) {
            const error = { code: RPC_ERRORS.server, message: "unknown access token: register again" };
            return { status: 404, body: { jsonrpc: "2.0", id: null, error } };
          }
          const { height } = read;
          const context: RpcContext = {
            chainId: settings.chainId,
            clientVersion: `UmbraDB/${UMBRADB_VERSION}`,
            holder: registration.evmAddress,
            height,
            // The RPC layer reads tokens only after checking a block is committed, so height is set by then.
            token: (address) => {
              const entry = byTokenAddress.get(Buffer.from(address).toString("hex"));
              return entry === undefined ? undefined : rpcToken(entry, registration, read, height as bigint);
            },
            block: (at) => blockAt(read, at),
            earliestHeight: async () => ((await read.query(EARLIEST_SQL))[0]?.height as bigint | null | undefined) ?? null,
          };
          const answer = await answerRpc(body, context);
          return answer === null ? { status: 204, body: undefined } : { status: 200, body: answer };
        });
      },
    },
  });
}

/** `confidential-token-rpc` with the kinds UmbraDB ships. */
export const CONFIDENTIAL_TOKEN_RPC = confidentialTokenRpc();
