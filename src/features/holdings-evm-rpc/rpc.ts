/**
 * The Ethereum JSON-RPC subset MetaMask needs to show ERC-20 balances on a custom network. Midnight heights are the
 * block numbers; each asset a session holds is a pseudo-contract at its token address, and every other address is an
 * empty account. The network is read-only: methods that would send a transaction are refused.
 */

import type { TokenMetadata } from "./tokens.js";

/** A block as `eth_getBlockByNumber` describes it. */
export interface BlockSummary {
  readonly height: bigint;
  readonly hash: Uint8Array;
  readonly parentHash: Uint8Array;
  /** Seconds since 1970. */
  readonly time: bigint;
}

/** One token, as a request reads it. */
export interface RpcToken {
  /** The session's balance at a committed height. */
  balance(height: bigint): Promise<bigint>;
  readonly metadata: TokenMetadata;
}

/** What one request may read, bound to the request's committed height and its session. */
export interface RpcContext {
  readonly chainId: number;
  readonly clientVersion: string;
  /** The session's EVM address: `balanceOf` answers for it alone, and for nobody while it is null. */
  readonly holder: Uint8Array | null;
  /** The committed height, or null before the first block commits. */
  readonly height: bigint | null;
  /** The token at a 20-byte address, or undefined when no token is there. */
  token(address: Uint8Array): Promise<RpcToken | undefined>;
  block(height: bigint): Promise<BlockSummary | null>;
  earliestHeight(): Promise<bigint | null>;
}

export const RPC_ERRORS = Object.freeze({
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  server: -32000,
  /** geth's code for a reverted call, which MetaMask reads as "the contract has no such function". */
  reverted: 3,
});

type Id = string | number | bigint | null;

export interface RpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: string;
}

export type RpcResponse =
  | { readonly jsonrpc: "2.0"; readonly id: Id; readonly result: unknown }
  | { readonly jsonrpc: "2.0"; readonly id: Id; readonly error: RpcError };

/** A request's error answer, as opposed to a failure, which is thrown on. */
export class RpcRefusal extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: string,
  ) {
    super(message);
  }
}

const SELECTORS = Object.freeze({
  balanceOf: "70a08231",
  decimals: "313ce567",
  symbol: "95d89b41",
  name: "06fdde03",
});

/** The most requests one batch may hold: each may read the database. */
export const MAX_BATCH = 100;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;
const DATA = /^0x(?:[0-9a-fA-F]{2})*$/;

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const quantity = (n: bigint | number): string => `0x${n.toString(16)}`;
const word = (n: bigint): string => n.toString(16).padStart(64, "0");

/** ABI encoding of one `string` return value. */
function abiString(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  const padded = Buffer.concat([bytes, Buffer.alloc((32 - (bytes.length % 32)) % 32)]);
  return `0x${word(32n)}${word(BigInt(bytes.length))}${padded.toString("hex")}`;
}

const invalidParams = (message: string) => new RpcRefusal(RPC_ERRORS.invalidParams, message);
const reverted = (message: string) => new RpcRefusal(RPC_ERRORS.reverted, `execution reverted: ${message}`, "0x");

function paramsOf(request: Record<string, unknown>): readonly unknown[] {
  const { params } = request;
  if (params === undefined) return [];
  if (!Array.isArray(params)) throw invalidParams("params must be an array");
  return params;
}

function addressParam(value: unknown, what: string): Uint8Array {
  if (typeof value !== "string" || !ADDRESS.test(value)) throw invalidParams(`${what} must be a 20-byte hex address`);
  return Buffer.from(value.slice(2), "hex");
}

/** The height a block tag or number names, or null for one above the committed height. */
async function heightOf(tag: unknown, context: RpcContext): Promise<bigint | null> {
  if (context.height === null) throw new RpcRefusal(RPC_ERRORS.server, "no block has been committed yet");
  if (tag === undefined || tag === "latest" || tag === "safe" || tag === "finalized" || tag === "pending") {
    return context.height;
  }
  if (tag === "earliest") return context.earliestHeight();
  if (typeof tag !== "string" || !QUANTITY.test(tag)) throw invalidParams("the block must be a tag or a hex number");
  const height = BigInt(tag);
  return height > context.height ? null : height;
}

async function getBlock(params: readonly unknown[], context: RpcContext): Promise<unknown> {
  const height = await heightOf(params[0], context);
  const block = height === null ? null : await context.block(height);
  if (block === null) return null;
  return {
    number: quantity(block.height),
    hash: hex(block.hash),
    parentHash: hex(block.parentHash),
    timestamp: quantity(block.time),
    gasLimit: "0x0",
    gasUsed: "0x0",
    transactions: [],
    uncles: [],
  };
}

async function call(params: readonly unknown[], context: RpcContext): Promise<string> {
  const [transaction] = params;
  if (typeof transaction !== "object" || transaction === null) throw invalidParams("the call must be an object");
  const { to, data, input } = transaction as Record<string, unknown>;
  const target = addressParam(to, "to");
  const calldata = data ?? input ?? "0x";
  if (typeof calldata !== "string" || !DATA.test(calldata)) throw invalidParams("data must be hex bytes");
  const height = await heightOf(params[1], context);
  if (height === null) throw new RpcRefusal(RPC_ERRORS.server, "the block is not committed yet");
  // Any other address is an empty account: a call to it returns nothing, as on Ethereum.
  const token = await context.token(target);
  if (token === undefined) return "0x";

  const body = calldata.slice(2).toLowerCase();
  const selector = body.slice(0, 8);
  if (selector === SELECTORS.balanceOf) {
    if (body.length !== 8 + 64 || !/^0{24}/.test(body.slice(8))) throw reverted("balanceOf takes one address");
    const owner = Buffer.from(body.slice(8 + 24), "hex");
    const held = context.holder !== null && owner.equals(Buffer.from(context.holder));
    return `0x${word(held ? await token.balance(height) : 0n)}`;
  }
  const { metadata } = token;
  if (selector === SELECTORS.decimals) return `0x${word(BigInt(metadata.decimals))}`;
  if (selector === SELECTORS.symbol) return abiString(metadata.symbol);
  if (selector === SELECTORS.name) return abiString(metadata.name);
  throw reverted("the token has no such function");
}

async function resultOf(method: string, params: readonly unknown[], context: RpcContext): Promise<unknown> {
  switch (method) {
    case "web3_clientVersion":
      return context.clientVersion;
    case "eth_chainId":
      return quantity(context.chainId);
    case "net_version":
      return String(context.chainId);
    case "net_listening":
      return true;
    case "eth_syncing":
      return false;
    case "eth_blockNumber":
      return quantity((await heightOf("latest", context)) as bigint);
    case "eth_getBlockByNumber":
      return getBlock(params, context);
    case "eth_getBalance":
    case "eth_getTransactionCount":
      addressParam(params[0], "the address");
      await heightOf(params[1], context);
      return "0x0";
    case "eth_getCode": {
      const address = addressParam(params[0], "the address");
      await heightOf(params[1], context);
      // A placeholder byte (INVALID) so wallets see the token address as a contract.
      return (await context.token(address)) === undefined ? "0x" : "0xfe";
    }
    case "eth_gasPrice":
    case "eth_maxPriorityFeePerGas":
      return "0x0";
    case "eth_call":
      return call(params, context);
    case "eth_estimateGas":
    case "eth_sendRawTransaction":
    case "eth_sendTransaction":
      throw new RpcRefusal(RPC_ERRORS.server, "this network is read-only");
    default:
      throw new RpcRefusal(RPC_ERRORS.methodNotFound, "the method is not supported");
  }
}

const isId = (id: unknown): id is Id =>
  id === null || typeof id === "string" || typeof id === "number" || typeof id === "bigint";

/** The response to one request object, or null for a notification (no `id`), which gets none. */
async function answerOne(request: unknown, context: RpcContext): Promise<RpcResponse | null> {
  if (typeof request !== "object" || request === null || Array.isArray(request)) {
    return { jsonrpc: "2.0", id: null, error: { code: RPC_ERRORS.invalidRequest, message: "a request is an object" } };
  }
  const fields = request as Record<string, unknown>;
  const id = isId(fields.id) ? fields.id : null;
  if (fields.jsonrpc !== "2.0" || typeof fields.method !== "string" || (fields.id !== undefined && !isId(fields.id))) {
    return { jsonrpc: "2.0", id, error: { code: RPC_ERRORS.invalidRequest, message: "not a JSON-RPC 2.0 request" } };
  }
  try {
    const result = await resultOf(fields.method, paramsOf(fields), context);
    return fields.id === undefined ? null : { jsonrpc: "2.0", id, result };
  } catch (error) {
    if (!(error instanceof RpcRefusal)) throw error;
    if (fields.id === undefined) return null;
    const rpcError = error.data === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, data: error.data };
    return { jsonrpc: "2.0", id, error: rpcError };
  }
}

/** The answer to a JSON-RPC body: one response, a batch's responses, or null when nothing is owed. */
export async function answerRpc(body: unknown, context: RpcContext): Promise<RpcResponse | RpcResponse[] | null> {
  if (!Array.isArray(body)) return answerOne(body, context);
  if (body.length === 0 || body.length > MAX_BATCH) {
    const message = `a batch holds 1 to ${MAX_BATCH} requests`;
    return { jsonrpc: "2.0", id: null, error: { code: RPC_ERRORS.invalidRequest, message } };
  }
  const responses: RpcResponse[] = [];
  for (const request of body) {
    const response = await answerOne(request, context);
    if (response !== null) responses.push(response);
  }
  return responses.length === 0 ? null : responses;
}
