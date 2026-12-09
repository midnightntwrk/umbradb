import { describe, expect, it } from "vitest";
import { answerRpc, MAX_BATCH, RPC_ERRORS, type RpcContext, RpcRefusal, type RpcToken } from "../../../src/features/holdings-evm-rpc/rpc.js";

const TOKEN = "0x" + "ab".repeat(20);
const SECOND = "0x" + "12".repeat(20);
const HOLDER = "0x" + "cd".repeat(20);
const OTHER = "0x" + "ef".repeat(20);

const bytes = (hex: string): Uint8Array => Buffer.from(hex.slice(2), "hex");
const balanceOf = (address: string): string => `0x70a08231${"0".repeat(24)}${address.slice(2).toLowerCase()}`;

/** A token whose balance at a height is 1000 plus the height. */
const UNIPLAY: RpcToken = { balance: async (height) => 1_000n + height, metadata: { name: "UniPlay", symbol: "UP", decimals: 6 } };

/** A context serving `tokens` by address (by default UNIPLAY at TOKEN). */
function context(overrides: Partial<RpcContext> = {}, tokens: Record<string, RpcToken> = { [TOKEN]: UNIPLAY }): RpcContext {
  return {
    chainId: 4242,
    token: async (address) => tokens[`0x${Buffer.from(address).toString("hex")}`],
    clientVersion: "UmbraDB/test",
    holder: bytes(HOLDER),
    height: 7n,
    block: async (height) =>
      height > 7n ? null : { height, hash: new Uint8Array(32).fill(Number(height)), parentHash: new Uint8Array(32), time: 1_000n + height },
    earliestHeight: async () => 2n,
    ...overrides,
  };
}

const ask = (method: string, params?: unknown[], ctx = context()) =>
  answerRpc({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }, ctx);

const resultOf = async (method: string, params?: unknown[], ctx = context()): Promise<unknown> => {
  const answer = (await ask(method, params, ctx)) as { result?: unknown; error?: unknown };
  expect(answer.error).toBeUndefined();
  return answer.result;
};

const errorOf = async (method: string, params?: unknown[], ctx = context()) =>
  ((await ask(method, params, ctx)) as { error: { code: number; message: string; data?: string } }).error;

describe("the network's identity and chain", () => {
  it("answers the chain id as hex and as net_version's decimal", async () => {
    expect(await resultOf("eth_chainId")).toBe("0x1092");
    expect(await resultOf("net_version")).toBe("4242");
    expect(await resultOf("web3_clientVersion")).toBe("UmbraDB/test");
    expect(await resultOf("net_listening")).toBe(true);
    expect(await resultOf("eth_syncing")).toBe(false);
  });

  it("answers the committed height as the block number, and refuses before any block commits", async () => {
    expect(await resultOf("eth_blockNumber")).toBe("0x7");
    expect((await errorOf("eth_blockNumber", undefined, context({ height: null }))).code).toBe(RPC_ERRORS.server);
  });

  it("describes a block by tag or number, and none above the committed height", async () => {
    const latest = (await resultOf("eth_getBlockByNumber", ["latest", false])) as Record<string, unknown>;
    expect(latest).toMatchObject({ number: "0x7", hash: `0x${"07".repeat(32)}`, timestamp: "0x3ef", transactions: [] });
    expect(await resultOf("eth_getBlockByNumber", ["earliest", false])).toMatchObject({ number: "0x2" });
    expect(await resultOf("eth_getBlockByNumber", ["0x3", false])).toMatchObject({ number: "0x3" });
    expect(await resultOf("eth_getBlockByNumber", ["0x8", false])).toBeNull();
    expect(await resultOf("eth_getBlockByNumber", ["earliest"], context({ earliestHeight: async () => null }))).toBeNull();
    expect((await errorOf("eth_getBlockByNumber", ["0x08"])).code).toBe(RPC_ERRORS.invalidParams);
    expect((await errorOf("eth_getBlockByNumber", [7])).code).toBe(RPC_ERRORS.invalidParams);
  });

  it("gives every account no native balance, no nonce and no gas price, and code only at the token", async () => {
    expect(await resultOf("eth_getBalance", [HOLDER, "latest"])).toBe("0x0");
    expect(await resultOf("eth_getTransactionCount", [HOLDER, "latest"])).toBe("0x0");
    expect(await resultOf("eth_gasPrice")).toBe("0x0");
    expect(await resultOf("eth_getCode", [TOKEN, "latest"])).toBe("0xfe");
    expect(await resultOf("eth_getCode", [OTHER, "latest"])).toBe("0x");
    expect((await errorOf("eth_getBalance", ["0x1234", "latest"])).code).toBe(RPC_ERRORS.invalidParams);
  });

  it("refuses transactions, and methods it does not know", async () => {
    for (const method of ["eth_sendRawTransaction", "eth_sendTransaction", "eth_estimateGas"]) {
      expect((await errorOf(method, [])).code).toBe(RPC_ERRORS.server);
    }
    expect((await errorOf("eth_getLogs", [])).code).toBe(RPC_ERRORS.methodNotFound);
  });
});

describe("eth_call to the token", () => {
  it("answers the holder's balance at the call's block, 0 for any other owner, and 0 for all while unbound", async () => {
    expect(BigInt((await resultOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }, "latest"])) as string)).toBe(1_007n);
    expect(BigInt((await resultOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }, "0x3"])) as string)).toBe(1_003n);
    expect(await resultOf("eth_call", [{ to: TOKEN, input: balanceOf(OTHER) }, "latest"])).toBe(`0x${"0".repeat(64)}`);
    expect(await resultOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }], context({ holder: null }))).toBe(`0x${"0".repeat(64)}`);
    expect((await errorOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }, "0x8"])).code).toBe(RPC_ERRORS.server);
  });

  it("ABI-encodes the token's metadata", async () => {
    const ctx = context();
    expect(await resultOf("eth_call", [{ to: TOKEN, data: "0x313ce567" }], ctx)).toBe(`0x${"6".padStart(64, "0")}`);
    const symbol = (await resultOf("eth_call", [{ to: TOKEN, data: "0x95d89b41" }], ctx)) as string;
    expect(symbol).toBe(`0x${"20".padStart(64, "0")}${"2".padStart(64, "0")}${Buffer.from("UP").toString("hex").padEnd(64, "0")}`);
    const name = (await resultOf("eth_call", [{ to: TOKEN, data: "0x06fdde03" }], ctx)) as string;
    expect(Buffer.from(name.slice(2 + 128, 2 + 128 + 14), "hex").toString()).toBe("UniPlay");
  });

  it("asks the token at the call's address", async () => {
    const ctx = context({}, { [TOKEN]: UNIPLAY, [SECOND]: { ...UNIPLAY, balance: async () => 9n } });
    expect(BigInt((await resultOf("eth_call", [{ to: SECOND, data: balanceOf(HOLDER) }], ctx)) as string)).toBe(9n);
    expect(BigInt((await resultOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }], ctx)) as string)).toBe(1_007n);
    expect(await resultOf("eth_getCode", [SECOND, "latest"], ctx)).toBe("0xfe");
  });

  it("reverts an unknown function or a malformed balanceOf, and answers nothing from another address", async () => {
    expect((await errorOf("eth_call", [{ to: TOKEN, data: "0xdeadbeef" }])).code).toBe(RPC_ERRORS.reverted);
    expect((await errorOf("eth_call", [{ to: TOKEN, data: "0x70a08231" }])).code).toBe(RPC_ERRORS.reverted);
    expect((await errorOf("eth_call", [{ to: TOKEN, data: `0x70a08231${"f".repeat(64)}` }])).code).toBe(RPC_ERRORS.reverted);
    expect(await resultOf("eth_call", [{ to: OTHER, data: balanceOf(HOLDER) }])).toBe("0x");
    expect((await errorOf("eth_call", ["0x00"])).code).toBe(RPC_ERRORS.invalidParams);
    expect((await errorOf("eth_call", [{ to: TOKEN, data: "0x1" }])).code).toBe(RPC_ERRORS.invalidParams);
  });
});

describe("JSON-RPC framing", () => {
  it("answers a batch in order, leaving out notifications", async () => {
    const answer = await answerRpc(
      [
        { jsonrpc: "2.0", id: "a", method: "eth_chainId" },
        { jsonrpc: "2.0", method: "eth_chainId" },
        { jsonrpc: "2.0", id: 2, method: "nope" },
      ],
      context(),
    );
    expect(answer).toEqual([
      { jsonrpc: "2.0", id: "a", result: "0x1092" },
      { jsonrpc: "2.0", id: 2, error: { code: RPC_ERRORS.methodNotFound, message: "the method is not supported" } },
    ]);
  });

  it("owes nothing for notifications alone, even failing ones", async () => {
    expect(await answerRpc({ jsonrpc: "2.0", method: "eth_chainId" }, context())).toBeNull();
    expect(await answerRpc([{ jsonrpc: "2.0", method: "nope" }], context())).toBeNull();
  });

  it("refuses what is not a request, an empty batch and an oversized one", async () => {
    expect(await answerRpc(5, context())).toMatchObject({ id: null, error: { code: RPC_ERRORS.invalidRequest } });
    expect(await answerRpc({ jsonrpc: "1.0", id: 3, method: "eth_chainId" }, context())).toMatchObject({ id: 3, error: { code: RPC_ERRORS.invalidRequest } });
    expect(await answerRpc({ jsonrpc: "2.0", id: {}, method: "eth_chainId" }, context())).toMatchObject({ id: null, error: { code: RPC_ERRORS.invalidRequest } });
    expect(await answerRpc({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: {} }, context())).toMatchObject({ error: { code: RPC_ERRORS.invalidParams } });
    expect(await answerRpc([], context())).toMatchObject({ error: { code: RPC_ERRORS.invalidRequest } });
    const tooMany = Array.from({ length: MAX_BATCH + 1 }, (_, id) => ({ jsonrpc: "2.0", id, method: "eth_chainId" }));
    expect(await answerRpc(tooMany, context())).toMatchObject({ error: { code: RPC_ERRORS.invalidRequest } });
    expect(await answerRpc(tooMany.slice(0, MAX_BATCH), context())).toHaveLength(MAX_BATCH);
  });

  it("answers a refusal a token's read throws as its error", async () => {
    const refusing = context({}, { [TOKEN]: { ...UNIPLAY, balance: async () => Promise.reject(new RpcRefusal(RPC_ERRORS.server, "key-rotated")) } });
    expect(await errorOf("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }], refusing)).toEqual({ code: RPC_ERRORS.server, message: "key-rotated" });
  });

  it("lets an unexpected failure through rather than answering it", async () => {
    const failing = context({}, { [TOKEN]: { ...UNIPLAY, balance: async () => Promise.reject(new Error("database gone")) } });
    await expect(ask("eth_call", [{ to: TOKEN, data: balanceOf(HOLDER) }], failing)).rejects.toThrow("database gone");
  });
});
