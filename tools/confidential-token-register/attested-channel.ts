/**
 * A client of Veritee's attested proxy: a port of `cli/veritee/attested_channel.py` (veritee-vm), byte for byte. It
 * checks the enclave's epoch key with Warden, opens an HPKE session (RFC 9180 base mode, DHKEM(X25519, HKDF-SHA256),
 * AES-256-GCM) and tunnels HTTP requests through `POST /proxy`.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  verify,
} from "node:crypto";

const LABEL = Buffer.from("temenos-akx-v1");
const EXPORT_C2S = Buffer.from("temenos-akx-v1 c2s");
const EXPORT_S2C = Buffer.from("temenos-akx-v1 s2c");
const DIR_C2S = 0x01;
const DIR_S2C = 0x02;
/** The nonce Warden checks an epoch key's attestation against. */
export const WARDEN_EPOCH_NONCE = "temenos-akx-v1-epoch";
export const WARDEN_VERIFY_ROUTE = "dapps/verify_attestation";

export class ProtocolError extends Error {
  override readonly name = "ProtocolError";
}

const u64 = (n: number | bigint): Buffer => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(n));
  return out;
};

/** The domain-separated, length-prefixed transcript hash of a session. */
export function transcriptHash(sid: Uint8Array, nonceC: Uint8Array, enclaveSessionPub: Uint8Array): Buffer {
  const hash = createHash("sha256");
  for (const field of [LABEL, sid, nonceC, enclaveSessionPub]) hash.update(u64(field.length)).update(field);
  return hash.digest();
}

/** The 64-byte `report_data` an epoch key's attestation binds: its digest, then 32 zero bytes. */
export function reportDataFor(epoch: number | bigint, epochPublic: Uint8Array): Buffer {
  if (epochPublic.length !== 32) throw new ProtocolError("an epoch public key is 32 bytes");
  const digest = createHash("sha256").update(LABEL).update("epoch").update(u64(epoch)).update(epochPublic).digest();
  return Buffer.concat([digest, Buffer.alloc(32)]);
}

const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const X25519_SPKI = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");

/** Throws a {@link ProtocolError} unless `signature` is the epoch key's Ed25519 signature of `message`. */
export function verifyEpochSignature(epochPublic: Uint8Array, message: Uint8Array, signature: Uint8Array): void {
  let ok = false;
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, epochPublic]), format: "der", type: "spki" });
    ok = verify(null, message, key, signature);
  } catch {
    ok = false;
  }
  if (!ok) throw new ProtocolError("epoch signature verification failed");
}

// HPKE, sender and secret export only.
const SUITE_ID = Buffer.from([...Buffer.from("HPKE"), 0x00, 0x20, 0x00, 0x01, 0x00, 0x02]);
const KEM_SUITE_ID = Buffer.from([...Buffer.from("KEM"), 0x00, 0x20]);
const HPKE_V1 = Buffer.from("HPKE-v1");

const hmac = (key: Uint8Array, data: Uint8Array): Buffer => createHmac("sha256", key).update(data).digest();

function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  const blocks: Buffer[] = [];
  let block: Buffer = Buffer.alloc(0);
  for (let counter = 1; blocks.length * 32 < length; counter++) {
    block = hmac(prk, Buffer.concat([block, info, Buffer.from([counter])]));
    blocks.push(block);
  }
  return Buffer.concat(blocks).subarray(0, length);
}

const labeledExtract = (salt: Uint8Array, suite: Buffer, label: string, ikm: Uint8Array): Buffer =>
  hmac(salt, Buffer.concat([HPKE_V1, suite, Buffer.from(label), ikm]));

function labeledExpand(prk: Uint8Array, suite: Buffer, label: string, info: Uint8Array, length: number): Buffer {
  const lengthBytes = Buffer.alloc(2);
  lengthBytes.writeUInt16BE(length);
  return hkdfExpand(prk, Buffer.concat([lengthBytes, HPKE_V1, suite, Buffer.from(label), info]), length);
}

/** An X25519 key's public half, raw (a private key's JWK carries it as `x`). */
const x25519Public = (key: KeyObject): Buffer => Buffer.from(key.export({ format: "jwk" }).x as string, "base64url");

/** HPKE `SetupBaseS` to `recipientPublic`: `enc` and the exporter secret. `ephemeralPrivate` only for known answers. */
export function hpkeSetupBaseS(
  recipientPublic: Uint8Array,
  info: Uint8Array,
  ephemeralPrivate?: Uint8Array,
): { enc: Buffer; exporterSecret: Buffer } {
  const privateKey =
    ephemeralPrivate === undefined
      ? generateKeyPairSync("x25519").privateKey
      : createPrivateKey({ key: Buffer.concat([X25519_PKCS8, ephemeralPrivate]), format: "der", type: "pkcs8" });
  const enc = x25519Public(privateKey);
  const dh = diffieHellman({ privateKey, publicKey: x25519PublicKey(recipientPublic) });
  return { enc, exporterSecret: exporterSecretOf(dh, enc, recipientPublic, info) };
}

/** HPKE `SetupBaseR`, the enclave's side: the exporter secret `enc` gives with the recipient's private key. */
export function hpkeSetupBaseR(recipientPrivate: Uint8Array, enc: Uint8Array, info: Uint8Array): Buffer {
  const privateKey = createPrivateKey({ key: Buffer.concat([X25519_PKCS8, recipientPrivate]), format: "der", type: "pkcs8" });
  const dh = diffieHellman({ privateKey, publicKey: x25519PublicKey(enc) });
  return exporterSecretOf(dh, enc, x25519Public(privateKey), info);
}

const x25519PublicKey = (raw: Uint8Array): KeyObject =>
  createPublicKey({ key: Buffer.concat([X25519_SPKI, raw]), format: "der", type: "spki" });

/** DHKEM's shared secret from `dh`, then the base-mode key schedule's exporter secret. */
function exporterSecretOf(dh: Uint8Array, enc: Uint8Array, recipientPublic: Uint8Array, info: Uint8Array): Buffer {
  const eaePrk = labeledExtract(Buffer.alloc(0), KEM_SUITE_ID, "eae_prk", dh);
  const sharedSecret = labeledExpand(eaePrk, KEM_SUITE_ID, "shared_secret", Buffer.concat([enc, recipientPublic]), 32);
  const pskIdHash = labeledExtract(Buffer.alloc(0), SUITE_ID, "psk_id_hash", Buffer.alloc(0));
  const infoHash = labeledExtract(Buffer.alloc(0), SUITE_ID, "info_hash", info);
  const context = Buffer.concat([Buffer.from([0x00]), pskIdHash, infoHash]);
  const secret = labeledExtract(sharedSecret, SUITE_ID, "secret", Buffer.alloc(0));
  return labeledExpand(secret, SUITE_ID, "exp", context, 32);
}

/** HPKE secret export. */
export const hpkeExport = (exporterSecret: Uint8Array, context: Uint8Array, length: number): Buffer =>
  labeledExpand(exporterSecret, SUITE_ID, "sec", context, length);

/** One direction of a session: AES-256-GCM, nonce `dir ‖ 0x000000 ‖ seq`, the sequence strictly increasing. */
export class RecordKey {
  #seq = 0n;

  constructor(
    private readonly key: Uint8Array,
    private readonly direction: number,
  ) {
    if (key.length !== 32) throw new Error("a record key is 32 bytes");
  }

  #nextNonce(): Buffer {
    const nonce = Buffer.concat([Buffer.from([this.direction, 0, 0, 0]), u64(this.#seq)]);
    this.#seq += 1n;
    return nonce;
  }

  seal(aad: Uint8Array, plaintext: Uint8Array): Buffer {
    const cipher = createCipheriv("aes-256-gcm", this.key, this.#nextNonce(), { authTagLength: 16 }).setAAD(aad);
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  }

  open(aad: Uint8Array, ciphertext: Uint8Array): Buffer {
    const nonce = this.#nextNonce();
    if (ciphertext.length < 16) throw new ProtocolError("record authentication failed");
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, nonce, { authTagLength: 16 }).setAAD(aad);
      decipher.setAuthTag(ciphertext.subarray(-16));
      return Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
    } catch {
      throw new ProtocolError("record authentication failed");
    }
  }
}

/** The enclave's attested epoch key, as `GET /enclave-key` gives it. */
export interface EnclaveKey {
  readonly epoch: number;
  readonly epochPublic: Buffer;
  /** The attestation server's JSON evidence, as bytes. */
  readonly attestation: Buffer;
}

/** Throws unless the epoch key's attestation is approved. */
export type AttestationVerifier = (key: EnclaveKey) => Promise<void>;

export type Fetch = typeof fetch;

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const unb64 = (text: unknown, what: string): Buffer => {
  if (typeof text !== "string") throw new ProtocolError(`the server's ${what} is missing`);
  return Buffer.from(text, "base64");
};

async function jsonOf(response: Response, what: string): Promise<Record<string, unknown>> {
  if (!response.ok) throw new ProtocolError(`${what} failed: HTTP ${response.status}`);
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null) throw new ProtocolError(`${what} answered no JSON object`);
  return body as Record<string, unknown>;
}

/** A verifier that asks Warden's `/dapps/verify_attestation`, as the Python client's `make_warden_verifier` does. */
export function wardenVerifier(options: {
  endpoint: string;
  dappId: string;
  expectedApplicationId?: string;
  fetch?: Fetch;
}): AttestationVerifier {
  const doFetch = options.fetch ?? fetch;
  return async (key) => {
    const request: Record<string, unknown> = {
      dapp_id: options.dappId,
      tee_attestation: JSON.parse(key.attestation.toString("utf8")),
      nonce: WARDEN_EPOCH_NONCE,
      payload: b64(reportDataFor(key.epoch, key.epochPublic)),
    };
    if (options.expectedApplicationId !== undefined) request.expected_application_id = options.expectedApplicationId;
    const response = await doFetch(options.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    if (!response.ok) throw new ProtocolError(`Warden rejected the attestation: HTTP ${response.status}`);
    const body = (await response.json().catch(() => null)) as { verified?: unknown } | null;
    if (body?.verified !== true) throw new ProtocolError("Warden returned no attestation approval");
  };
}

/** An HTTP response that came back through the tunnel. */
export interface TunnelResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}

/** A session with the enclave: send requests through it in order, one at a time. */
export class AttestedSession {
  constructor(
    private readonly baseUrl: string,
    private readonly doFetch: Fetch,
    readonly sid: Buffer,
    private readonly c2s: RecordKey,
    private readonly s2c: RecordKey,
  ) {}

  /** Sends one HTTP request to the application through `POST /proxy`. */
  async request(method: string, path: string, body: Uint8Array, headers: Record<string, string> = {}): Promise<TunnelResponse> {
    const envelope = {
      version: 1,
      request: {
        method: method.toUpperCase(),
        path,
        query: [],
        headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])),
        body: b64(body),
      },
    };
    const ciphertext = this.c2s.seal(this.sid, Buffer.from(JSON.stringify(envelope)));
    const answer = await jsonOf(
      await this.doFetch(`${this.baseUrl}/proxy`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sid: b64(this.sid), ciphertext: b64(ciphertext) }),
      }),
      "POST /proxy",
    );
    const plaintext = this.s2c.open(this.sid, unb64(answer.ciphertext, "proxy ciphertext"));
    try {
      const parsed = JSON.parse(plaintext.toString("utf8")) as { version?: unknown; response?: Record<string, unknown> };
      if (parsed.version !== 1 || typeof parsed.response !== "object") throw new Error("unsupported tunnel response");
      const { status, headers: responseHeaders, body: responseBody } = parsed.response;
      if (typeof status !== "number") throw new Error("no status");
      return {
        status,
        headers: Object.fromEntries(
          Object.entries((responseHeaders ?? {}) as Record<string, unknown>).map(([k, v]) => [k.toLowerCase(), String(v)]),
        ),
        body: Buffer.from(typeof responseBody === "string" ? responseBody : "", "base64"),
      };
    } catch (error) {
      throw new ProtocolError("malformed tunnel response", { cause: error });
    }
  }
}

/**
 * Opens a session with the attestation server at `baseUrl` (its `/enclave-key`, `/session`, `/session/complete` and
 * `/proxy`). `verifier` null skips the attestation check, for local testing only.
 */
export async function openSession(options: {
  baseUrl: string;
  verifier: AttestationVerifier | null;
  fetch?: Fetch;
}): Promise<AttestedSession> {
  const doFetch = options.fetch ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const keyBody = await jsonOf(await doFetch(`${baseUrl}/enclave-key`), "GET /enclave-key");
  const key: EnclaveKey = {
    epoch: Number(keyBody.epoch),
    epochPublic: unb64(keyBody.epochPublic, "epochPublic"),
    attestation: unb64(keyBody.attestation, "attestation"),
  };
  if (!Number.isSafeInteger(key.epoch) || key.epoch < 0) throw new ProtocolError("the server's epoch is not a number");
  if (options.verifier !== null) await options.verifier(key);

  const sid = randomBytes(16);
  const nonceC = randomBytes(32);
  const post = (path: string, body: object) =>
    doFetch(`${baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const hello = await jsonOf(await post("/session", { sid: b64(sid), nonceC: b64(nonceC) }), "POST /session");
  const enclaveSessionPub = unb64(hello.enclaveSessionPub, "enclaveSessionPub");
  const transcript = transcriptHash(sid, nonceC, enclaveSessionPub);
  verifyEpochSignature(key.epochPublic, transcript, unb64(hello.signature, "signature"));

  const { enc, exporterSecret } = hpkeSetupBaseS(enclaveSessionPub, transcript);
  const complete = await post("/session/complete", { sid: b64(sid), enc: b64(enc) });
  if (!complete.ok) throw new ProtocolError(`POST /session/complete failed: HTTP ${complete.status}`);
  return new AttestedSession(
    baseUrl,
    doFetch,
    sid,
    new RecordKey(hpkeExport(exporterSecret, EXPORT_C2S, 32), DIR_C2S),
    new RecordKey(hpkeExport(exporterSecret, EXPORT_S2C, 32), DIR_S2C),
  );
}

/** The record keys' export contexts and direction tags, for a test's enclave side. */
export const CHANNEL_CONSTANTS = Object.freeze({ EXPORT_C2S, EXPORT_S2C, DIR_C2S, DIR_S2C });
