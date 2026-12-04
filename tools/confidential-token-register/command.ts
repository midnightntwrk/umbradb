/**
 * `confidential-token-register`: registers a holder with `confidential-token-rpc` and prints the MetaMask setup.
 *
 *   derive   --ek-file <file>                       print the scalar and public key an encryption secret gives
 *   register --address <0x…> ((--ek-file | --scalar-file) <contract>=<file>)…
 *            (--attestation-url <url> (--dapp-id <id> [--warden-url <url>] | --skip-warden) | --api-url <url>)
 *
 * It sends keys of the `oz-cft-v0.4` kind: one scalar per contract. Secrets come from files (or `UMBRADB_CFT_EK` for
 * `derive`), never from arguments, which other users of the machine can see.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { CONFIDENTIAL_TOKEN_RPC_ID } from "../../src/features/confidential-token-rpc/confidential-token-rpc.js";
import { type Fetch, openSession, WARDEN_VERIFY_ROUTE, wardenVerifier } from "./attested-channel.js";
import { publicKeyOf, scalarOf } from "./scalar.js";

export interface CommandIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch?: Fetch;
  readonly readFile?: (path: string) => string;
}

export const REGISTRATION_PATH = `/${CONFIDENTIAL_TOKEN_RPC_ID}/v1/registrations`;

const USAGE = [
  "usage: confidential-token-register derive --ek-file <file>",
  "       confidential-token-register register --address <0x…> ((--ek-file | --scalar-file) <contract>=<file>)...",
  "         (--attestation-url <url> (--dapp-id <id> [--warden-url <url>] [--expected-application-id <id>] | --skip-warden)",
  "          | --api-url <url>)",
];

class UsageError extends Error {}

const OPTIONS = {
  "ek-file": { type: "string", multiple: true },
  "scalar-file": { type: "string", multiple: true },
  address: { type: "string" },
  "attestation-url": { type: "string" },
  "api-url": { type: "string" },
  "dapp-id": { type: "string" },
  "warden-url": { type: "string" },
  "expected-application-id": { type: "string" },
  "skip-warden": { type: "boolean" },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** 32 bytes from hex text (`0x` optional), naming `what` and never the text when it is not. */
function secretBytes(text: string, what: string): Buffer {
  const digits = text.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(digits)) throw new UsageError(`${what} is not 32 bytes of hex`);
  return Buffer.from(digits, "hex");
}

const readerOf = (io: CommandIo) => io.readFile ?? ((path: string) => readFileSync(path, "utf8"));

/** The scalar `derive` shows: from one `--ek-file` or `UMBRADB_CFT_EK`. */
function deriveScalar(values: Values, io: CommandIo): Buffer {
  if (values["scalar-file"] !== undefined) throw new UsageError("derive takes an encryption secret, not a scalar");
  const files = values["ek-file"] ?? [];
  const fromEnv = io.env.UMBRADB_CFT_EK;
  if (files.length + (fromEnv ? 1 : 0) !== 1) throw new UsageError("give exactly one of --ek-file and UMBRADB_CFT_EK");
  const text = files.length === 1 ? readerOf(io)(files[0] as string) : (fromEnv as string);
  return scalarOf(secretBytes(text, "the encryption secret"));
}

/** Each contract's scalar, from `--ek-file` (derived) and `--scalar-file` values of the form `<contract>=<file>`. */
function scalarsFrom(values: Values, io: CommandIo): Map<string, Buffer> {
  const read = readerOf(io);
  const scalars = new Map<string, Buffer>();
  const sources = [
    ...(values["ek-file"] ?? []).map((value) => ({ value, ek: true })),
    ...(values["scalar-file"] ?? []).map((value) => ({ value, ek: false })),
  ];
  if (sources.length === 0) throw new UsageError("give a key: --ek-file or --scalar-file <contract>=<file>");
  for (const { value, ek } of sources) {
    const match = /^(0x[0-9a-fA-F]{64})=(.+)$/.exec(value);
    if (match === null) throw new UsageError(`expected <contract>=<file>, with a 32-byte hex contract address: ${value}`);
    const contract = (match[1] as string).toLowerCase();
    if (scalars.has(contract)) throw new UsageError(`contract ${contract} has two keys`);
    const text = read(match[2] as string);
    scalars.set(contract, ek ? scalarOf(secretBytes(text, "the encryption secret")) : secretBytes(text, "the scalar"));
  }
  return scalars;
}

function derive(values: Values, io: CommandIo): number {
  const scalar = deriveScalar(values, io);
  const { x, y } = publicKeyOf(scalar);
  io.out(`scalar:     ${hex(scalar)}`);
  io.out(`public key: x ${hex(x)}`);
  io.out(`            y ${hex(y)}`);
  io.err("The scalar reads this holder's balances: keep it secret.");
  return 0;
}

interface Registered {
  rpcUrl: string | null;
  rpcPath: string;
  chainId: number;
  tokens: { contract: string; kind: string; tokenAddress: string }[];
}

/** POSTs the registration through the attested proxy, or directly with `--api-url`: its status and body text. */
async function send(values: Values, io: CommandIo, body: string): Promise<{ status: number; text: string }> {
  const doFetch = io.fetch ?? fetch;
  const apiUrl = values["api-url"];
  if (apiUrl !== undefined) {
    io.err("warning: --api-url sends the keys without the attested proxy: for a local test server only");
    const response = await doFetch(`${apiUrl.replace(/\/+$/, "")}${REGISTRATION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    return { status: response.status, text: await response.text() };
  }
  const attestationUrl = values["attestation-url"] as string;
  let verifier = null;
  if (values["skip-warden"] === true) {
    io.err("warning: --skip-warden does not check the attestation: anyone could be on the other end");
  } else {
    const dappId = values["dapp-id"];
    const wardenBase = values["warden-url"] ?? io.env.VERITEE_WARDEN_URL;
    if (dappId === undefined || wardenBase === undefined || wardenBase === "") {
      throw new UsageError("checking the attestation needs --dapp-id and --warden-url (or VERITEE_WARDEN_URL)");
    }
    const expected = values["expected-application-id"];
    verifier = wardenVerifier({
      endpoint: `${wardenBase.replace(/\/+$/, "")}/${WARDEN_VERIFY_ROUTE}`,
      dappId,
      ...(expected === undefined ? {} : { expectedApplicationId: expected }),
      fetch: doFetch,
    });
  }
  const session = await openSession({ baseUrl: attestationUrl, verifier, fetch: doFetch });
  const response = await session.request("POST", REGISTRATION_PATH, Buffer.from(body), { "content-type": "application/json" });
  return { status: response.status, text: response.body.toString("utf8") };
}

async function register(values: Values, io: CommandIo): Promise<number> {
  const address = values.address;
  if (address === undefined || !/^0x[0-9a-fA-F]{40}$/.test(address)) throw new UsageError("--address must be a 20-byte hex address");
  if ((values["attestation-url"] === undefined) === (values["api-url"] === undefined)) {
    throw new UsageError("give exactly one of --attestation-url and --api-url");
  }
  const scalars = scalarsFrom(values, io);
  const keys = [...scalars].map(([contract, scalar]) => ({ contract, key: hex(scalar) }));
  const { status, text } = await send(values, io, JSON.stringify({ evmAddress: address, keys }));
  if (status !== 200) {
    let reason = `HTTP ${status}`;
    try {
      const error = (JSON.parse(text) as { error?: { code?: string; message?: string } }).error;
      if (error !== undefined) reason += `: ${error.code ?? "?"}: ${error.message ?? ""}`;
    } catch {
      // Not UmbraDB's error envelope: the status says enough.
    }
    io.err(`registration refused: ${reason}`);
    return 1;
  }
  const registered = JSON.parse(text) as Registered;
  io.out(`Registered ${address}. Each contract should hold its public key in _encryptionKeys:`);
  for (const [contract, scalar] of scalars) {
    const { x, y } = publicKeyOf(scalar);
    io.out(`  ${contract}: x ${hex(x)}, y ${hex(y)}`);
  }
  io.out("");
  io.out("In MetaMask, add a network manually:");
  io.out(`  RPC URL:          ${registered.rpcUrl ?? `<the module API's public URL>${registered.rpcPath}`}`);
  io.out(`  Chain ID:         ${registered.chainId}`);
  io.out("  Currency symbol:  any (the native balance is always 0)");
  io.out("Then import each token as a custom token (enter its symbol and decimals by hand if MetaMask cannot read them):");
  for (const token of registered.tokens) io.out(`  Token address:    ${token.tokenAddress}  (contract ${token.contract}, ${token.kind})`);
  io.out("");
  io.out("Keep the RPC URL private: whoever has it can read these balances. A server restart forgets it: register again.");
  return 0;
}

/** Runs the command with `argv` (no node or script path); answers its exit code. */
export async function runRegisterCommand(argv: readonly string[], io: CommandIo): Promise<number> {
  try {
    const { values, positionals } = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
    const [command, ...rest] = positionals;
    if (rest.length > 0) throw new UsageError(`unexpected arguments: ${rest.join(" ")}`);
    if (command === "derive") return derive(values, io);
    if (command === "register") return await register(values, io);
    throw new UsageError(command === undefined ? "no command given" : `unknown command: ${command}`);
  } catch (error) {
    if (error instanceof UsageError || (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      io.err((error as Error).message);
      for (const line of USAGE) io.err(line);
      return 2;
    }
    io.err(`failed: ${(error as Error).message}`);
    return 1;
  }
}
