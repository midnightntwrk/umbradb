import { describe, expect, it } from "vitest";
import type { Fetch } from "../../tools/confidential-token-register/attested-channel.js";
import { type CommandIo, REGISTRATION_PATH, runRegisterCommand } from "../../tools/confidential-token-register/command.js";
import { scalarOf } from "../../tools/confidential-token-register/scalar.js";
import { fakeEnclave } from "./fake-enclave.js";

const EK = `0x07${"00".repeat(31)}`;
const SCALAR = scalarOf(Buffer.from(EK.slice(2), "hex")).toString("hex");
const ADDRESS = `0x${"Cd".repeat(20)}`;
const CONTRACT = `0x${"ab".repeat(32)}`;
const SECOND = `0x${"34".repeat(32)}`;
const REGISTERED = {
  rpcUrl: "https://api.example/confidential-token-rpc/v1/rpc/TOKEN",
  rpcPath: "/confidential-token-rpc/v1/rpc/TOKEN",
  chainId: 4242,
  tokens: [
    { contract: CONTRACT, kind: "oz-cft-v0.4", tokenAddress: CONTRACT.slice(0, 42) },
    { contract: SECOND, kind: "oz-cft-v0.4", tokenAddress: SECOND.slice(0, 42) },
  ],
};
const EK_KEY = ["--ek-file", `${CONTRACT}=ek`];

function io(options: { env?: Record<string, string>; files?: Record<string, string>; fetch?: Fetch } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const commandIo: CommandIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    env: options.env ?? {},
    readFile: (path) => {
      const text = options.files?.[path];
      if (text === undefined) throw new Error(`no file ${path}`);
      return text;
    },
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  };
  return { io: commandIo, out, err, text: () => [...out, ...err].join("\n") };
}

describe("derive", () => {
  it("prints the scalar and public key of the encryption secret in a file", async () => {
    const run = io({ files: { ek: `${EK}\n` } });
    expect(await runRegisterCommand(["derive", "--ek-file", "ek"], run.io)).toBe(0);
    expect(run.out[0]).toBe(`scalar:     0x${SCALAR}`);
    expect(run.out[1]).toMatch(/^public key: x 0x[0-9a-f]{64}$/);
    expect(run.err.join("\n")).toContain("keep it secret");
  });

  it("takes the secret from UMBRADB_CFT_EK, without 0x, and refuses two sources or none", async () => {
    const fromEnv = io({ env: { UMBRADB_CFT_EK: EK.slice(2) } });
    expect(await runRegisterCommand(["derive"], fromEnv.io)).toBe(0);
    expect(fromEnv.out[0]).toBe(`scalar:     0x${SCALAR}`);
    const both = io({ env: { UMBRADB_CFT_EK: EK }, files: { ek: EK } });
    expect(await runRegisterCommand(["derive", "--ek-file", "ek"], both.io)).toBe(2);
    expect(await runRegisterCommand(["derive"], io().io)).toBe(2);
    const scalarOnly = io({ files: { s: SCALAR } });
    expect(await runRegisterCommand(["derive", "--scalar-file", "s"], scalarOnly.io)).toBe(2);
    expect(await runRegisterCommand(["derive", "--ek-file", "ek", "--ek-file", "ek"], io({ files: { ek: EK } }).io)).toBe(2);
  });

  it("refuses a secret that is not 32 bytes of hex, without printing it", async () => {
    const run = io({ files: { ek: "0xdeadbeef" } });
    expect(await runRegisterCommand(["derive", "--ek-file", "ek"], run.io)).toBe(2);
    expect(run.err[0]).toBe("the encryption secret is not 32 bytes of hex");
    expect(run.text()).not.toContain("deadbeef");
  });
});

describe("register --api-url", () => {
  it("posts each contract's scalar and the address, then prints the MetaMask setup without the scalars", async () => {
    const posted: { url: string; body: unknown }[] = [];
    const api: Fetch = async (input, init) => {
      posted.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(REGISTERED), { status: 200 });
    };
    const otherScalar = `${"22".repeat(31)}00`;
    const run = io({ files: { ek: EK, s: otherScalar }, fetch: api });
    const argv = ["register", "--address", ADDRESS, ...EK_KEY, "--scalar-file", `${SECOND}=s`, "--api-url", "http://127.0.0.1:8091/"];
    expect(await runRegisterCommand(argv, run.io)).toBe(0);
    const keys = [{ contract: CONTRACT, key: `0x${SCALAR}` }, { contract: SECOND, key: `0x${otherScalar}` }];
    expect(posted).toEqual([{ url: `http://127.0.0.1:8091${REGISTRATION_PATH}`, body: { evmAddress: ADDRESS, keys } }]);
    const out = run.out.join("\n");
    expect(out).toContain(`RPC URL:          ${REGISTERED.rpcUrl}`);
    for (const token of REGISTERED.tokens) expect(out).toContain(`Token address:    ${token.tokenAddress}`);
    expect(out).toContain("Chain ID:         4242");
    expect(run.err.join("\n")).toContain("without the attested proxy");
    expect(run.text()).not.toContain(SCALAR);
    expect(run.text()).not.toContain(otherScalar);
  });

  it("shows rpcPath when the server has no public URL", async () => {
    const api: Fetch = async () => new Response(JSON.stringify({ ...REGISTERED, rpcUrl: null }), { status: 200 });
    const run = io({ files: { s: SCALAR }, fetch: api });
    expect(await runRegisterCommand(["register", "--address", ADDRESS, "--scalar-file", `${CONTRACT}=s`, "--api-url", "http://x"], run.io)).toBe(0);
    expect(run.out.join("\n")).toContain(`<the module API's public URL>${REGISTERED.rpcPath}`);
  });

  it("refuses a key without its contract, a contract given twice, and no key", async () => {
    const cases = [
      ["--ek-file", "ek"],
      ["--ek-file", "0x12=ek"],
      [...EK_KEY, ...EK_KEY],
      [],
    ];
    for (const keys of cases) {
      expect(await runRegisterCommand(["register", "--address", ADDRESS, ...keys, "--api-url", "http://x"], io({ files: { ek: EK } }).io)).toBe(2);
    }
  });

  it("reports a refusal's code and message, or only the status when the body is not UmbraDB's", async () => {
    const refusing = (status: number, body: string): Fetch => async () => new Response(body, { status });
    const coded = io({ files: { ek: EK }, fetch: refusing(429, JSON.stringify({ error: { code: "registrations-full", message: "full" } })) });
    expect(await runRegisterCommand(["register", "--address", ADDRESS, ...EK_KEY, "--api-url", "http://x"], coded.io)).toBe(1);
    expect(coded.err).toContain("registration refused: HTTP 429: registrations-full: full");
    const plain = io({ files: { ek: EK }, fetch: refusing(502, "<html>") });
    expect(await runRegisterCommand(["register", "--address", ADDRESS, ...EK_KEY, "--api-url", "http://x"], plain.io)).toBe(1);
    expect(plain.err).toContain("registration refused: HTTP 502");
  });
});

describe("register --attestation-url", () => {
  const BASE = "https://attestation.example/tee_attestation";
  const app = () => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(REGISTERED) });

  it("checks the attestation with Warden, then sends the registration through the attested proxy", async () => {
    const enclave = fakeEnclave(BASE, app);
    const wardenCalls: string[] = [];
    const routed: Fetch = async (input, init) => {
      if (String(input).startsWith("https://warden.example/")) {
        wardenCalls.push(String(input));
        return new Response(JSON.stringify({ verified: true }), { status: 200 });
      }
      return enclave.fetch(input, init);
    };
    const run = io({ files: { ek: EK }, env: { VERITEE_WARDEN_URL: "https://warden.example/" }, fetch: routed });
    const argv = ["register", "--address", ADDRESS, ...EK_KEY, "--attestation-url", BASE, "--dapp-id", "umbradb", "--expected-application-id", "ab"];
    expect(await runRegisterCommand(argv, run.io)).toBe(0);
    expect(wardenCalls).toEqual(["https://warden.example/dapps/verify_attestation"]);
    expect(enclave.received).toHaveLength(1);
    expect(enclave.received[0]).toMatchObject({ method: "POST", path: REGISTRATION_PATH, headers: { "content-type": "application/json" } });
    expect(JSON.parse(enclave.received[0]?.body.toString() ?? "")).toEqual({ evmAddress: ADDRESS, keys: [{ contract: CONTRACT, key: `0x${SCALAR}` }] });
    expect(run.out.join("\n")).toContain(REGISTERED.rpcUrl);
  });

  it("warns when told to skip Warden, and needs a DApp id and a Warden URL otherwise", async () => {
    const enclave = fakeEnclave(BASE, app);
    const skipped = io({ files: { ek: EK }, fetch: enclave.fetch });
    expect(await runRegisterCommand(["register", "--address", ADDRESS, ...EK_KEY, "--attestation-url", BASE, "--skip-warden"], skipped.io)).toBe(0);
    expect(skipped.err.join("\n")).toContain("does not check the attestation");
    const noWarden = io({ files: { ek: EK }, fetch: enclave.fetch });
    expect(await runRegisterCommand(["register", "--address", ADDRESS, ...EK_KEY, "--attestation-url", BASE, "--dapp-id", "x"], noWarden.io)).toBe(2);
    expect(noWarden.err[0]).toContain("--warden-url");
  });

  it("fails, naming why, when the enclave's handshake does not verify", async () => {
    const forged = fakeEnclave(BASE, app, { badSignature: true });
    const run = io({ files: { ek: EK }, fetch: forged.fetch });
    expect(await runRegisterCommand(["register", "--address", ADDRESS, ...EK_KEY, "--attestation-url", BASE, "--skip-warden"], run.io)).toBe(1);
    expect(run.err).toContain("failed: epoch signature verification failed");
  });
});

describe("usage", () => {
  const cases: [string, string[]][] = [
    ["no command", []],
    ["an unknown command", ["frobnicate"]],
    ["extra arguments", ["derive", "extra"]],
    ["an unknown option", ["derive", "--nope"]],
    ["a malformed address", ["register", "--address", "0x12", ...EK_KEY, "--api-url", "http://x"]],
    ["both targets", ["register", "--address", ADDRESS, ...EK_KEY, "--api-url", "http://x", "--attestation-url", "http://y"]],
    ["no target", ["register", "--address", ADDRESS, ...EK_KEY]],
  ];
  for (const [what, argv] of cases) {
    it(`refuses ${what} with exit code 2 and the usage`, async () => {
      const run = io({ files: { ek: EK } });
      expect(await runRegisterCommand(argv, run.io)).toBe(2);
      expect(run.err.some((line) => line.startsWith("usage: confidential-token-register"))).toBe(true);
    });
  }

  it("reports a file it cannot read as a failure", async () => {
    const run = io();
    expect(await runRegisterCommand(["derive", "--ek-file", "missing"], run.io)).toBe(1);
    expect(run.err).toContain("failed: no file missing");
  });
});
