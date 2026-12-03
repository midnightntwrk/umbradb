import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { coreEntry, defineConfig } from "../../../src/config/entries.js";
import {
  CONFIDENTIAL_TOKEN_RPC,
  CONFIDENTIAL_TOKEN_RPC_ID,
  confidentialTokenRpc,
} from "../../../src/features/confidential-token-rpc/confidential-token-rpc.js";
import { defineTokenKind, isDerivedScalar, OZ_CFT_V0_4 } from "../../../src/features/confidential-token-rpc/reader.js";
import { Registrations, RegistrationsFull } from "../../../src/features/confidential-token-rpc/registrations.js";
import { startUmbraDB, type UmbraDBHandle } from "../../../src/library/start-umbradb.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";

const CONTRACT = `0x${"ab".repeat(32)}`;
const SECOND = `0x${"34".repeat(32)}`;
const SECOND_TOKEN = `0x${"12".repeat(20)}`;
const SCALAR = `0x${"11".repeat(31)}00`;
const OTHER_SCALAR = `0x${"22".repeat(31)}00`;
const HOLDER = `0x${"Cd".repeat(20)}`;
const HEAD = 5n;
const KIND = OZ_CFT_V0_4.name;
const BOTH = [{ contract: CONTRACT, kind: KIND }, { contract: SECOND, kind: KIND, tokenAddress: SECOND_TOKEN }];

interface Running {
  readonly base: string;
  stop(): Promise<void>;
}

/** UmbraDB on an in-memory chain of blocks 0 to {@link HEAD}, running the module with `settings`. */
async function run(settings: Record<string, unknown>, module: ModuleDeclaration = CONFIDENTIAL_TOKEN_RPC as ModuleDeclaration): Promise<Running> {
  const source = new InMemoryBlockSource({ head: HEAD });
  const genesis = await source.block(0n);
  const config = defineConfig({
    entries: [
      coreEntry({
        start: 0,
        stop: Number(HEAD),
        config: {
          network: "custom",
          genesisHash: `0x${Buffer.from(genesis.hash).toString("hex")}`,
          ledgerTable: { rows: [{ specVersionMin: 2_000_000, specVersionMax: 2_999_999, ledger: "v9" }] },
          node: "ws://127.0.0.1:9",
          database: { kind: "pglite", memory: true },
          developmentOptIn: true,
        },
      }),
      { id: module.id, start: 0, version: module.version, config: settings },
    ],
  });
  const handle: UmbraDBHandle = startUmbraDB({ config: { data: config }, modules: [module], source });
  const server: Server = createServer((request, response) => handle.api.http(request, response));
  await handle.started;
  await handle.ended;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async stop() {
      server.close();
      await handle.stop();
      await handle.closed;
    },
  };
}

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const keysFor = (...contracts: string[]) => contracts.map((contract) => ({ contract, key: SCALAR }));

const register = (base: string, body: unknown = { evmAddress: HOLDER, keys: keysFor(CONTRACT, SECOND) }) =>
  post(`${base}/${CONFIDENTIAL_TOKEN_RPC_ID}/v1/registrations`, body);

const balanceCall = (id: number, to: string) => ({
  jsonrpc: "2.0",
  id,
  method: "eth_call",
  params: [{ to, data: `0x70a08231${"0".repeat(24)}${"cd".repeat(20)}` }],
});

describe("the registration store", () => {
  it("issues a distinct token per registration and finds each by it alone", () => {
    const store = new Registrations(3);
    const keys = new Map([[CONTRACT, "key"]]);
    const first = store.add({ evmAddress: Buffer.alloc(20, 2), keys });
    const second = store.add({ evmAddress: Buffer.alloc(20, 3), keys });
    expect(first).not.toBe(second);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(store.get(first)?.evmAddress).toEqual(Uint8Array.from(Buffer.alloc(20, 2)));
    expect(store.get(second)?.evmAddress).toEqual(Uint8Array.from(Buffer.alloc(20, 3)));
    expect(store.get(`${first}x`)).toBeUndefined();
    expect(store.size).toBe(2);
  });

  it("keeps its own copies, and refuses past its capacity", () => {
    const store = new Registrations(1);
    const evmAddress = Buffer.alloc(20, 2);
    const keys = new Map([[CONTRACT, "key"]]);
    const token = store.add({ evmAddress, keys });
    evmAddress.fill(9);
    keys.set(SECOND, "other");
    expect(store.get(token)?.evmAddress).toEqual(Uint8Array.from(Buffer.alloc(20, 2)));
    expect([...(store.get(token)?.keys.keys() ?? [])]).toEqual([CONTRACT]);
    expect(() => store.add({ evmAddress, keys })).toThrow(RegistrationsFull);
  });
});

describe("the oz-cft-v0.4 kind", () => {
  it("takes a scalar ElGamal.secretToScalar can give: 32 bytes below 2^248, not zero", () => {
    expect(isDerivedScalar(Buffer.from(SCALAR.slice(2), "hex"))).toBe(true);
    expect(isDerivedScalar(Buffer.alloc(32))).toBe(false);
    expect(isDerivedScalar(Buffer.alloc(32, 1))).toBe(false);
    expect(isDerivedScalar(Buffer.alloc(31, 1))).toBe(false);
    expect(OZ_CFT_V0_4.parseKey(SCALAR)).toEqual(Buffer.from(SCALAR.slice(2), "hex"));
    for (const key of [`0x${"11".repeat(32)}`, SCALAR.toUpperCase(), SCALAR.slice(2), 5, undefined, { scalar: SCALAR }]) {
      expect(OZ_CFT_V0_4.parseKey(key)).toBeNull();
    }
  });
});

describe("confidential-token-rpc served by UmbraDB", () => {
  let running: Running;
  beforeAll(async () => {
    running = await run({ contracts: BOTH, chainId: 4242, publicUrl: "https://rpc.example/base/" });
  }, 120_000);
  afterAll(() => running.stop(), 60_000);

  it("answers a registration with the network URL under publicUrl, the chain id and each contract's token", async () => {
    const answer = await register(running.base);
    expect(answer.status).toBe(200);
    const body = (await answer.json()) as Record<string, string>;
    expect(body.rpcPath).toMatch(/^\/confidential-token-rpc\/v1\/rpc\/[A-Za-z0-9_-]{43}$/);
    expect(body).toEqual({
      rpcUrl: `https://rpc.example/base${body.rpcPath}`,
      rpcPath: body.rpcPath,
      chainId: 4242,
      tokens: [
        { contract: CONTRACT, kind: KIND, tokenAddress: CONTRACT.slice(0, 42) },
        { contract: SECOND, kind: KIND, tokenAddress: SECOND_TOKEN },
      ],
    });
  });

  it("refuses a key its contract's kind does not take, without echoing it", async () => {
    const tooLarge = `0x${"11".repeat(32)}`;
    const answer = await register(running.base, { evmAddress: HOLDER, keys: [{ contract: CONTRACT, key: SCALAR }, { contract: SECOND, key: tooLarge }] });
    expect(answer.status).toBe(400);
    const text = await answer.text();
    expect(JSON.parse(text)).toMatchObject({ error: { code: "invalid-key" } });
    expect(text).toContain(SECOND);
    expect(text).not.toContain("1111");
  });

  it("refuses a contract it does not serve, a contract given twice, no keys and a malformed address", async () => {
    const unknown = await register(running.base, { evmAddress: HOLDER, keys: keysFor(`0x${"99".repeat(32)}`) });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: { code: "unknown-contract" } });
    const twice = await register(running.base, { evmAddress: HOLDER, keys: keysFor(CONTRACT, CONTRACT) });
    expect(twice.status).toBe(400);
    expect(await twice.json()).toMatchObject({ error: { code: "duplicate-contract" } });
    expect((await register(running.base, { evmAddress: HOLDER, keys: [] })).status).toBe(400);
    const badAddress = await register(running.base, { evmAddress: "0x12", keys: keysFor(CONTRACT) });
    expect(badAddress.status).toBe(400);
    expect(await badAddress.text()).not.toContain(SCALAR);
  });

  it("serves JSON-RPC at the registered path: the chain, the block and the holder's balances", async () => {
    const { rpcPath } = (await (await register(running.base)).json()) as Record<string, string>;
    const answer = await post(`${running.base}${rpcPath}`, [
      { jsonrpc: "2.0", id: 1, method: "eth_chainId" },
      { jsonrpc: "2.0", id: 2, method: "eth_blockNumber" },
      { jsonrpc: "2.0", id: 3, method: "eth_getBlockByNumber", params: ["latest", false] },
      { jsonrpc: "2.0", id: 4, method: "eth_getBlockByNumber", params: ["earliest", false] },
      balanceCall(5, CONTRACT.slice(0, 42)),
      balanceCall(6, SECOND_TOKEN),
      { jsonrpc: "2.0", id: 7, method: "eth_getCode", params: [SECOND_TOKEN, "latest"] },
    ]);
    expect(answer.status).toBe(200);
    const [chainId, blockNumber, latest, earliest, first, second, code] = (await answer.json()) as { result: unknown }[];
    expect(chainId?.result).toBe("0x1092");
    expect(blockNumber?.result).toBe(`0x${HEAD.toString(16)}`);
    expect(latest?.result).toMatchObject({ number: `0x${HEAD.toString(16)}`, hash: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    expect((earliest?.result as { number: string }).number).toBe("0x0");
    expect(first?.result).toBe(`0x${"0".repeat(64)}`);
    expect(second?.result).toBe(`0x${"0".repeat(64)}`);
    expect(code?.result).toBe("0xfe");
  });

  it("answers 204 to notifications alone, and 404 to a token it never issued", async () => {
    const { rpcPath } = (await (await register(running.base)).json()) as Record<string, string>;
    expect((await post(`${running.base}${rpcPath}`, { jsonrpc: "2.0", method: "eth_chainId" })).status).toBe(204);
    const unknown = await post(`${running.base}/${CONFIDENTIAL_TOKEN_RPC_ID}/v1/rpc/not-a-token`, { jsonrpc: "2.0", id: 1, method: "eth_chainId" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32000 } });
  });
});

describe("confidential-token-rpc's settings and kinds", () => {
  it("answers no rpcUrl without publicUrl, and refuses past maxRegistrations", async () => {
    const running = await run({ contracts: BOTH, chainId: 1, maxRegistrations: 1 });
    try {
      const first = (await (await register(running.base)).json()) as Record<string, unknown>;
      expect(first).toMatchObject({ rpcUrl: null });
      const second = await register(running.base);
      expect(second.status).toBe(429);
      expect(await second.json()).toMatchObject({ error: { code: "registrations-full" } });
    } finally {
      await running.stop();
    }
  }, 120_000);

  it("asks each contract's kind with the holder's key for it, and answers 0 where they gave none", async () => {
    const asked: { kind: string; key: unknown; contract: string; height: bigint }[] = [];
    const kind = (name: string, balance: bigint) =>
      defineTokenKind<string>({
        name,
        parseKey: (key) => (typeof key === "string" ? `parsed ${key}` : null),
        async balanceOf(key, contract, _read, height) {
          asked.push({ kind: name, key, contract, height });
          return balance;
        },
        metadata: async () => ({ name: "UniPlay", symbol: "UP", decimals: 0 }),
      });
    const third = `0x${"56".repeat(32)}`;
    const module = confidentialTokenRpc([kind("first", 77n), kind("second", 88n)]) as ModuleDeclaration;
    const contracts = [{ contract: CONTRACT, kind: "first" }, { contract: SECOND, kind: "second" }, { contract: third, kind: "second" }];
    const running = await run({ contracts, chainId: 1 }, module);
    try {
      const keys = [{ contract: CONTRACT, key: SCALAR }, { contract: SECOND, key: OTHER_SCALAR }];
      const { rpcPath } = (await (await register(running.base, { evmAddress: HOLDER, keys })).json()) as Record<string, string>;
      const answer = await post(`${running.base}${rpcPath}`, [
        balanceCall(1, CONTRACT.slice(0, 42)),
        balanceCall(2, SECOND.slice(0, 42)),
        balanceCall(3, third.slice(0, 42)),
        { jsonrpc: "2.0", id: 4, method: "eth_call", params: [{ to: third.slice(0, 42), data: "0x313ce567" }] },
      ]);
      const [first, second, none, decimals] = (await answer.json()) as { result: string }[];
      expect([first, second, none, decimals].map((response) => BigInt(response?.result ?? ""))).toEqual([77n, 88n, 0n, 0n]);
      expect(asked).toEqual([
        { kind: "first", key: `parsed ${SCALAR}`, contract: CONTRACT, height: HEAD },
        { kind: "second", key: `parsed ${OTHER_SCALAR}`, contract: SECOND, height: HEAD },
      ]);
    } finally {
      await running.stop();
    }
  }, 120_000);

  it("refuses settings without contracts or a chain id, with an unknown kind, or with a contract or token twice", () => {
    const schema = CONFIDENTIAL_TOKEN_RPC.configSchema;
    const valid = (settings: Record<string, unknown>) => schema.safeParse(settings).success;
    expect(valid({ contracts: BOTH, chainId: 1 })).toBe(true);
    expect(valid({ chainId: 1 })).toBe(false);
    expect(valid({ contracts: [], chainId: 1 })).toBe(false);
    expect(valid({ contracts: BOTH })).toBe(false);
    expect(valid({ contracts: [{ contract: CONTRACT, kind: "erc20" }], chainId: 1 })).toBe(false);
    expect(valid({ contracts: [{ contract: CONTRACT.toUpperCase(), kind: KIND }], chainId: 1 })).toBe(false);
    expect(valid({ contracts: [BOTH[0], BOTH[0]], chainId: 1 })).toBe(false);
    expect(valid({ contracts: [BOTH[0], { contract: SECOND, kind: KIND, tokenAddress: CONTRACT.slice(0, 42) }], chainId: 1 })).toBe(false);
    expect(valid({ contracts: BOTH, chainId: 1, publicUrl: "ftp://x" })).toBe(false);
    expect(valid({ contracts: BOTH, chainId: 1, publicUrl: "https://x/?q" })).toBe(false);
  });

  it("refuses to build without kinds, with two of one name, or with a name settings cannot hold", () => {
    expect(() => confidentialTokenRpc([])).toThrow("token kinds");
    expect(() => confidentialTokenRpc([OZ_CFT_V0_4, OZ_CFT_V0_4])).toThrow("token kinds");
    expect(() => confidentialTokenRpc([{ ...OZ_CFT_V0_4, name: "Bad Name" }])).toThrow("token kinds");
  });
});
