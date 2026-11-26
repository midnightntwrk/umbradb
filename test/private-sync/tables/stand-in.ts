import { createHash } from "node:crypto";

import { answerBytes, blockMasksBytes, type Manifest, type Profile, requestBytes } from "../../../src/private-sync/tables/index.js";

/**
 * A stand-in for the IPIR+SP scheme, for the table layer's tests only. It HIDES NOTHING: a request carries its row in
 * the clear. It gives bytes of the lengths the scheme's would have, so the table layer's framing can be checked:
 *
 * - a request: the 4-byte magic `STNQ` and the start of a setup identifier (the profile's `headerBytes` in all), the
 *   row as a u32 little-endian, then zeros;
 * - an answer: the magic `STNA` and the setup identifier's start, the first `answerDigestBytes` of the request's
 *   SHA-256, then filler drawn from (name, table, height, row), so a test can tell which request an answer answers;
 * - one column block's masks: filler drawn from (name, table, block, height).
 */

export const REQUEST_MAGIC = Uint8Array.from(Buffer.from("STNQ", "latin1"));
export const ANSWER_MAGIC = Uint8Array.from(Buffer.from("STNA", "latin1"));

const sha256 = (bytes: Uint8Array | string): Uint8Array => new Uint8Array(createHash("sha256").update(bytes).digest());

/** `length` bytes drawn from `label`: a xorshift stream seeded by the label's SHA-256. */
export function filler(label: string, length: number): Uint8Array {
  const seed = sha256(label);
  let state = (seed[0]! | (seed[1]! << 8) | (seed[2]! << 16) | (seed[3]! << 24)) >>> 0 || 1;
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    out[i] = (state ^ seed[i % 32]!) & 0xff;
  }
  return out;
}

/** The stand-in's setup identifier of a table of `rows` rows under `profile`. */
export const setupId = (profile: Profile, rows: number): Uint8Array => sha256(`stand-in setup/${profile.name}/${rows}`);

function header(profile: Profile, magic: Uint8Array, rows: number): Uint8Array {
  const out = new Uint8Array(profile.headerBytes);
  out.set(magic.subarray(0, Math.min(4, profile.headerBytes)));
  if (profile.headerBytes > 4) out.set(setupId(profile, rows).subarray(0, profile.headerBytes - 4), 4);
  return out;
}

/** A stand-in request for `row` of a table of `rows` rows. */
export function standInRequest(profile: Profile, rows: number, row: number): Uint8Array {
  const out = new Uint8Array(requestBytes(profile, rows));
  out.set(header(profile, REQUEST_MAGIC, rows));
  new DataView(out.buffer).setUint32(profile.headerBytes, row, true);
  return out;
}

/** Whether `request` starts with the stand-in's request magic. */
export const isStandInRequest = (request: Uint8Array): boolean => REQUEST_MAGIC.every((byte, i) => request[i] === byte);

/** The row a stand-in request asks, read in the clear. */
export function requestRow(profile: Profile, request: Uint8Array): number {
  return new DataView(request.buffer, request.byteOffset, request.byteLength).getUint32(profile.headerBytes, true);
}

/** Where an answer is made: the name, the table and the height. */
export interface AnswerAt {
  readonly name: string;
  readonly table: number;
  readonly height: number;
}

/** The stand-in's answer to one request, from a table of `rows` × `cols`. */
export function standInAnswer(profile: Profile, rows: number, cols: number, at: AnswerAt, request: Uint8Array): Uint8Array {
  const out = new Uint8Array(answerBytes(profile, cols));
  out.set(header(profile, ANSWER_MAGIC, rows));
  out.set(sha256(request).subarray(0, profile.answerDigestBytes), profile.headerBytes);
  const row = requestRow(profile, request);
  const start = profile.headerBytes + profile.answerDigestBytes;
  out.set(filler(`answer/${at.name}/${at.table}/${at.height}/${row}`, out.length - start), start);
  return out;
}

/** The stand-in's answers to `count` requests laid end to end, laid end to end in the same order. */
export function standInAnswers(profile: Profile, rows: number, cols: number, at: AnswerAt, requests: Uint8Array): Uint8Array {
  const each = requestBytes(profile, rows);
  const count = requests.byteLength / each;
  const size = answerBytes(profile, cols);
  const out = new Uint8Array(count * size);
  for (let i = 0; i < count; i++) out.set(standInAnswer(profile, rows, cols, at, requests.subarray(i * each, (i + 1) * each)), i * size);
  return out;
}

/** Whether `answer` is the stand-in's answer to `request` at `at`: its digest of the request and its filler of the row. */
export function answers(profile: Profile, rows: number, cols: number, at: AnswerAt, request: Uint8Array, answer: Uint8Array): boolean {
  const want = standInAnswer(profile, rows, cols, at, request);
  return want.length === answer.length && want.every((byte, i) => answer[i] === byte);
}

/** Where a column block's masks are read: the name, the table, the block and the height. */
export interface MasksAt {
  readonly name: string;
  readonly table: number;
  readonly block: number;
  readonly height: number;
}

/** The stand-in's masks of one column block. */
export const standInMasks = (profile: Profile, at: MasksAt): Uint8Array =>
  filler(`masks/${at.name}/${at.table}/${at.block}/${at.height}`, blockMasksBytes(profile));

/** A stand-in request as the scheme's seam builds it: its bytes, and the row it asks (which a real one hides). */
export interface StandInRequest {
  readonly bytes: Uint8Array;
  readonly row: number;
  readonly rows: number;
}

/** The stand-in behind the wallet's seam (`RequestScheme`): a request for any row, real or dummy alike. */
export const standInScheme = {
  request: (setup: { readonly profile: Profile; readonly rows: number }, row: number): StandInRequest => ({
    bytes: standInRequest(setup.profile, setup.rows, row),
    row,
    rows: setup.rows,
  }),
};

/** What the stand-in answerer reads of the module: the manifest of a height, for the table's rows and columns. */
export interface ManifestsAt {
  current(): { manifest(height: number): Manifest | undefined };
}

/** One call of the answerer seam, as a test records it. */
export interface AnswerCall extends AnswerAt {
  readonly requests: number;
}

/**
 * The stand-in behind the server's seam (`TableAnswerer`): answers R requests of a table as `standInAnswers` does,
 * with that height's rows and columns; a request without the stand-in's magic is refused with `refuse()` (the
 * scheme's `BadRequest`). Each call is recorded in `calls`.
 */
export function standInAnswerer(served: ManifestsAt, refuse: () => Error) {
  const calls: AnswerCall[] = [];
  return {
    calls,
    answer: async (at: AnswerAt, requests: Uint8Array): Promise<Uint8Array> => {
      const manifest = served.current().manifest(at.height);
      if (manifest === undefined) throw new Error(`the stand-in has no manifest of height ${at.height}`);
      const entry = manifest.names[at.name]!;
      const each = requestBytes(manifest.profile, entry.rows!);
      calls.push({ ...at, requests: requests.byteLength / each });
      for (let i = 0; i < requests.byteLength; i += each) if (!isStandInRequest(requests.subarray(i))) throw refuse();
      return standInAnswers(manifest.profile, entry.rows!, entry.cols!, at, requests);
    },
  };
}

/** The stand-in behind the masks seam (`MasksSource`): `standInMasks` of the profile. */
export const standInMasksSource = (profile: Profile) => ({ masks: async (at: MasksAt): Promise<Uint8Array> => standInMasks(profile, at) });
