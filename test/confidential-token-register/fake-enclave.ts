import { createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import {
  CHANNEL_CONSTANTS,
  type Fetch,
  hpkeExport,
  hpkeSetupBaseR,
  RecordKey,
  transcriptHash,
} from "../../tools/confidential-token-register/attested-channel.js";

/** A request the application behind the proxy received. */
export interface AppRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}

export type App = (request: AppRequest) => { status: number; headers?: Record<string, string>; body: string };

interface Session {
  readonly recipientPrivate: Buffer;
  readonly transcript: Buffer;
  open?: RecordKey;
  seal?: RecordKey;
}

const X25519_PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const rawPublic = (key: { export(options: { format: "jwk" }): { x?: string } }) => Buffer.from(key.export({ format: "jwk" }).x as string, "base64url");

/**
 * The attestation server's four routes, as a `fetch` for `baseUrl`: the enclave side of the Python client's protocol
 * (`veritee-vm` `server/akx`), with `app` behind its proxy. `badSignature` signs sessions with another epoch key.
 */
export function fakeEnclave(baseUrl: string, app: App, options: { badSignature?: boolean } = {}) {
  const epochKey = generateKeyPairSync("ed25519");
  const signingKey = options.badSignature === true ? generateKeyPairSync("ed25519").privateKey : epochKey.privateKey;
  const epochPublic = rawPublic(epochKey.publicKey);
  const attestation = Buffer.from(JSON.stringify({ fixture: "epoch-3" }));
  const sessions = new Map<string, Session>();
  const received: AppRequest[] = [];

  const doFetch: Fetch = async (input, init) => {
    const url = String(input);
    if (!url.startsWith(baseUrl)) throw new Error(`unexpected URL ${url}`);
    const path = url.slice(baseUrl.length);
    const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, string>);
    switch (path) {
      case "/enclave-key":
        return json({ epoch: 3, epochPublic: epochPublic.toString("base64"), attestation: attestation.toString("base64") });
      case "/session": {
        const recipientPrivate = randomBytes(32);
        const key = createPrivateKey({ key: Buffer.concat([X25519_PKCS8, recipientPrivate]), format: "der", type: "pkcs8" });
        const enclaveSessionPub = rawPublic(key);
        const transcript = transcriptHash(Buffer.from(body.sid as string, "base64"), Buffer.from(body.nonceC as string, "base64"), enclaveSessionPub);
        sessions.set(body.sid as string, { recipientPrivate, transcript });
        return json({ enclaveSessionPub: enclaveSessionPub.toString("base64"), signature: sign(null, transcript, signingKey).toString("base64") });
      }
      case "/session/complete": {
        const session = sessions.get(body.sid as string);
        if (session === undefined) return json({}, 404);
        const exporter = hpkeSetupBaseR(session.recipientPrivate, Buffer.from(body.enc as string, "base64"), session.transcript);
        session.open = new RecordKey(hpkeExport(exporter, CHANNEL_CONSTANTS.EXPORT_C2S, 32), CHANNEL_CONSTANTS.DIR_C2S);
        session.seal = new RecordKey(hpkeExport(exporter, CHANNEL_CONSTANTS.EXPORT_S2C, 32), CHANNEL_CONSTANTS.DIR_S2C);
        return new Response(null, { status: 204 });
      }
      case "/proxy": {
        const session = sessions.get(body.sid as string);
        if (session?.open === undefined || session.seal === undefined) return json({}, 404);
        const sid = Buffer.from(body.sid as string, "base64");
        const envelope = JSON.parse(session.open.open(sid, Buffer.from(body.ciphertext as string, "base64")).toString()) as {
          request: { method: string; path: string; headers: Record<string, string>; body: string };
        };
        const request = { ...envelope.request, body: Buffer.from(envelope.request.body, "base64") };
        received.push(request);
        const answer = app(request);
        const response = { version: 1, response: { status: answer.status, headers: answer.headers ?? {}, body: Buffer.from(answer.body).toString("base64") } };
        return json({ ciphertext: session.seal.seal(sid, Buffer.from(JSON.stringify(response))).toString("base64") });
      }
      default:
        return json({}, 404);
    }
  };
  return { fetch: doFetch, received, attestation, epochPublic };
}
