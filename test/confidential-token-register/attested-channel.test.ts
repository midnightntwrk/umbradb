import { describe, expect, it } from "vitest";
import {
  CHANNEL_CONSTANTS,
  type EnclaveKey,
  type Fetch,
  hpkeExport,
  hpkeSetupBaseR,
  hpkeSetupBaseS,
  openSession,
  ProtocolError,
  RecordKey,
  reportDataFor,
  transcriptHash,
  verifyEpochSignature,
  WARDEN_EPOCH_NONCE,
  wardenVerifier,
} from "../../tools/confidential-token-register/attested-channel.js";
import { fakeEnclave } from "./fake-enclave.js";

const hex = (text: string): Buffer => Buffer.from(text, "hex");

// From veritee-vm's Python reference client (cli/veritee/attested_channel.py) with these fixed keys; its transcript
// and report_data vectors are the Rust akx crate's (cli/tests/test_attested_channel.py).
const PYTHON = {
  recipientPrivate: hex("0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"),
  recipientPublic: hex("07a37cbc142093c8b755dc1b10e86cb426374ad16aa853ed0bdfc0b2b86d1c7c"),
  ephemeralPrivate: hex("2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f40"),
  info: hex("a21fc3ab75bd3ec8879575a2d5ad35de4df5294981ce4f59abf5f3b9c83dd05f"),
  enc: hex("5869aff450549732cbaaed5e5df9b30a6da31cb0e5742bad5ad4a1a768f1a67b"),
  exporterSecret: hex("d99b0af531910ebd17fe619dd08fb2debfd58c30cd7d0d7b1fbd00a83e082960"),
  c2s: hex("b74502565655c9e7f73f116583dda6c8f23a544dbc215700ed05a07861851b81"),
  s2c: hex("2d9e59ef2314ce5c740e394ada3aefaa5991e7c3ce35a2e89d777d7f3376e456"),
  record0: hex("6295fdbfe3c46ddb131e8da4506b9d2085cf7f017c"),
  record1: hex("7292e45e015ddd42bc909682f7aef23ca58e8303f3"),
  epochPublic: hex("fd1724385aa0c75b64fb78cd602fa1d991fdebf76b13c58ed702eac835e9f618"),
  signature: hex(
    "bf8cb4841ca48cf346e81708245295ae9cf44c96d44932fcdcd0ef4bf4ac34ac46a433324f57d90f0131d86b9662b004264ab95ae07f14ac769768cd0a1b9006",
  ),
};
const RUST_TRANSCRIPT = "wO9wanpkZolFsJlOcTGiXy5htcNs5ND02mU+9gEB5ig=";
const RUST_REPORT_DATA = "DMhoVbav/EIG1PRdT2Ga9HHtO4UsBwvrN2+E4xdduysAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";

describe("the channel's crypto, against veritee's reference", () => {
  it("hashes the transcript and the epoch binding as the Rust crate does", () => {
    const transcript = transcriptHash(Buffer.from("vec-sid"), Buffer.from("vec-nonce"), Buffer.from("vec-enclave-session-public-key!!"));
    expect(transcript.toString("base64")).toBe(RUST_TRANSCRIPT);
    expect(reportDataFor(42, Buffer.alloc(32, 7)).toString("base64")).toBe(RUST_REPORT_DATA);
    expect(() => reportDataFor(42, Buffer.alloc(31))).toThrow(ProtocolError);
  });

  it("derives HPKE's enc, exporter secret and record keys as the Python client does", () => {
    expect(transcriptHash(Buffer.from("vec-sid"), Buffer.from("vec-nonce"), PYTHON.recipientPublic)).toEqual(PYTHON.info);
    const { enc, exporterSecret } = hpkeSetupBaseS(PYTHON.recipientPublic, PYTHON.info, PYTHON.ephemeralPrivate);
    expect(enc).toEqual(PYTHON.enc);
    expect(exporterSecret).toEqual(PYTHON.exporterSecret);
    expect(hpkeSetupBaseR(PYTHON.recipientPrivate, enc, PYTHON.info)).toEqual(PYTHON.exporterSecret);
    expect(hpkeExport(exporterSecret, CHANNEL_CONSTANTS.EXPORT_C2S, 32)).toEqual(PYTHON.c2s);
    expect(hpkeExport(exporterSecret, CHANNEL_CONSTANTS.EXPORT_S2C, 32)).toEqual(PYTHON.s2c);
  });

  it("seals records with the sequence in the nonce, and opens only them, in order", () => {
    const sealer = new RecordKey(PYTHON.c2s, CHANNEL_CONSTANTS.DIR_C2S);
    expect(sealer.seal(Buffer.from("vec-sid"), Buffer.from("hello"))).toEqual(PYTHON.record0);
    expect(sealer.seal(Buffer.from("vec-sid"), Buffer.from("again"))).toEqual(PYTHON.record1);

    const opener = () => new RecordKey(PYTHON.c2s, CHANNEL_CONSTANTS.DIR_C2S);
    expect(opener().open(Buffer.from("vec-sid"), PYTHON.record0).toString()).toBe("hello");
    expect(() => opener().open(Buffer.from("vec-sid"), PYTHON.record1)).toThrow(ProtocolError);
    expect(() => opener().open(Buffer.from("other"), PYTHON.record0)).toThrow(ProtocolError);
    const tampered = Buffer.from(PYTHON.record0);
    tampered[0] = (tampered[0] as number) ^ 1;
    expect(() => opener().open(Buffer.from("vec-sid"), tampered)).toThrow(ProtocolError);
    expect(() => opener().open(Buffer.from("vec-sid"), Buffer.alloc(8))).toThrow(ProtocolError);
    expect(() => new RecordKey(Buffer.alloc(16), 1)).toThrow();
  });

  it("verifies the epoch signature, and refuses another message or key", () => {
    expect(() => verifyEpochSignature(PYTHON.epochPublic, PYTHON.info, PYTHON.signature)).not.toThrow();
    expect(() => verifyEpochSignature(PYTHON.epochPublic, PYTHON.enc, PYTHON.signature)).toThrow(ProtocolError);
    expect(() => verifyEpochSignature(Buffer.alloc(32, 1), PYTHON.info, PYTHON.signature)).toThrow(ProtocolError);
    expect(() => verifyEpochSignature(Buffer.alloc(3), PYTHON.info, PYTHON.signature)).toThrow(ProtocolError);
  });
});

describe("a session through the proxy", () => {
  const BASE = "https://attestation.example/tee_attestation";

  it("checks the epoch key, then tunnels requests in order and reads the application's answers", async () => {
    const enclave = fakeEnclave(BASE, (request) => ({ status: 201, headers: { "Content-Type": "text/plain" }, body: `got ${request.body.toString()}` }));
    const verified: EnclaveKey[] = [];
    const session = await openSession({ baseUrl: `${BASE}/`, verifier: async (key) => void verified.push(key), fetch: enclave.fetch });
    expect(verified).toHaveLength(1);
    expect(verified[0]).toMatchObject({ epoch: 3, epochPublic: enclave.epochPublic, attestation: enclave.attestation });

    const first = await session.request("post", "/a", Buffer.from("one"), { "Content-Type": "application/json" });
    const second = await session.request("GET", "/b", Buffer.alloc(0));
    expect(first).toEqual({ status: 201, headers: { "content-type": "text/plain" }, body: Buffer.from("got one") });
    expect(second.body.toString()).toBe("got ");
    expect(enclave.received.map(({ method, path, headers }) => ({ method, path, headers }))).toEqual([
      { method: "POST", path: "/a", headers: { "content-type": "application/json" } },
      { method: "GET", path: "/b", headers: {} },
    ]);
  });

  it("refuses a session the epoch key did not sign, and a verifier's rejection", async () => {
    const forged = fakeEnclave(BASE, () => ({ status: 200, body: "" }), { badSignature: true });
    await expect(openSession({ baseUrl: BASE, verifier: null, fetch: forged.fetch })).rejects.toThrow("epoch signature verification failed");
    const enclave = fakeEnclave(BASE, () => ({ status: 200, body: "" }));
    const reject = async () => Promise.reject(new ProtocolError("not approved"));
    await expect(openSession({ baseUrl: BASE, verifier: reject, fetch: enclave.fetch })).rejects.toThrow("not approved");
  });

  it("refuses a server whose endpoints fail or answer nonsense", async () => {
    const failing: Fetch = async () => new Response("no", { status: 503 });
    await expect(openSession({ baseUrl: BASE, verifier: null, fetch: failing })).rejects.toThrow("GET /enclave-key failed: HTTP 503");
    const noKey: Fetch = async () => new Response(JSON.stringify({ epoch: 1 }), { status: 200 });
    await expect(openSession({ baseUrl: BASE, verifier: null, fetch: noKey })).rejects.toThrow("epochPublic is missing");
    const badEpoch: Fetch = async () => new Response(JSON.stringify({ epoch: -1, epochPublic: "", attestation: "" }), { status: 200 });
    await expect(openSession({ baseUrl: BASE, verifier: null, fetch: badEpoch })).rejects.toThrow("epoch is not a number");
    const notObject: Fetch = async () => new Response("5", { status: 200 });
    await expect(openSession({ baseUrl: BASE, verifier: null, fetch: notObject })).rejects.toThrow("no JSON object");
  });

  it("refuses a completion the server fails, and a proxy answer that is not a tunnel response", async () => {
    const enclave = fakeEnclave(BASE, () => ({ status: 200, body: "" }));
    const failComplete: Fetch = async (input, init) =>
      String(input).endsWith("/session/complete") ? new Response(null, { status: 500 }) : enclave.fetch(input, init);
    await expect(openSession({ baseUrl: BASE, verifier: null, fetch: failComplete })).rejects.toThrow("POST /session/complete failed: HTTP 500");

    let garbleProxy = false;
    const garbled: Fetch = async (input, init) => {
      const answer = await enclave.fetch(input, init);
      if (!garbleProxy || !String(input).endsWith("/proxy")) return answer;
      return new Response(JSON.stringify({ ciphertext: Buffer.alloc(32).toString("base64") }), { status: 200 });
    };
    const session = await openSession({ baseUrl: BASE, verifier: null, fetch: garbled });
    garbleProxy = true;
    await expect(session.request("GET", "/x", Buffer.alloc(0))).rejects.toThrow("record authentication failed");
  });
});

describe("the Warden verifier", () => {
  const key: EnclaveKey = { epoch: 42, epochPublic: Buffer.alloc(32, 7), attestation: Buffer.from('{"fixture":"signed-epoch-42"}') };

  it("sends the attestation with the epoch binding Warden checks, and accepts its approval", async () => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    const warden: Fetch = async (input, init) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ verified: true }), { status: 200 });
    };
    await wardenVerifier({ endpoint: "https://warden.example/dapps/verify_attestation", dappId: "app", fetch: warden })(key);
    await wardenVerifier({ endpoint: "https://warden.example/x", dappId: "app", expectedApplicationId: "ab", fetch: warden })(key);
    expect(sent[0]).toEqual({
      url: "https://warden.example/dapps/verify_attestation",
      body: { dapp_id: "app", tee_attestation: { fixture: "signed-epoch-42" }, nonce: WARDEN_EPOCH_NONCE, payload: RUST_REPORT_DATA },
    });
    expect(sent[1]?.body).toMatchObject({ expected_application_id: "ab" });
  });

  it("refuses an error status and an answer without explicit approval", async () => {
    const answering = (status: number, body: string): Fetch => async () => new Response(body, { status });
    const verify = (fetch: Fetch) => wardenVerifier({ endpoint: "https://warden.example/v", dappId: "app", fetch })(key);
    await expect(verify(answering(400, "mismatch"))).rejects.toThrow("HTTP 400");
    await expect(verify(answering(200, JSON.stringify({ verified: "yes" })))).rejects.toThrow("no attestation approval");
    await expect(verify(answering(200, "not json"))).rejects.toThrow("no attestation approval");
  });
});
