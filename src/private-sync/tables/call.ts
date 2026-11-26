/**
 * A padded call: the body a wallet sends to `POST …/<height>/query/<name>` and the answer it gets, as byte layouts
 * fixed by the manifest of the height asked. The table layer knows a request only by its length,
 * `requestBytes(profile, rows)`, and an answer by its length, `answerBytes(profile, cols)`; building, answering and
 * decoding them are the IPIR+SP library's.
 *
 * - **The body** is N × R requests and nothing else: table 0's R requests, then table 1's, up to table N − 1's, each
 *   `requestBytes(profile, rows)` bytes, N being the name's `tables` and R = ⌈`callRequests` / N⌉. No header and no
 *   count: the route names the height and the name, and that height's manifest fixes N, R and the request's length.
 *   Every request starts with the scheme's own 36 bytes (a magic and the setup identifier), which the scheme checks.
 * - **The answer** is N × R answers of `answerBytes(profile, cols)` bytes, in the order of the requests: answer i of
 *   table k answers request i of table k. `cols` is the columns served at the height asked, so the answer's length
 *   follows the height in the route.
 * - **Every call of a name at a height is the same size**, whatever the wallet reads: its length is a function of the
 *   manifest and the name alone. A body of any other length is refused before any work.
 * - **The wallet's half** plans its reads into calls: each table's R requests are the wallet's rows of that table
 *   (each table and row once), then dummies, each asking a row drawn uniformly from the table's rows by a
 *   cryptographic source and built by the same scheme function as a real request. A wallet with nothing to read
 *   still sends one call; one with more than R rows of a table sends more calls, each the same size.
 * - **The server's half** takes the route's parameters and the body's bytes only: no key, position or row.
 */

import { type Manifest } from "./manifest.js";
import { type Range, type SetupInputs, setupInputs, tablesOf } from "./derive.js";
import { requestsPerTable } from "./placement.js";
import { answerBytes, checkCount, type Profile, requestBytes } from "./profile.js";

/** The most tables of one name a query route's limits are declared for; a sync module publishes no more. */
export const MAX_CALL_TABLES = 8;

/** The byte layout of a padded call to `name` at a manifest's height, and of its answer. */
export interface CallLayout {
  readonly name: string;
  /** The manifest's height: the height the route names. */
  readonly height: number;
  /** N: the name's tables. */
  readonly tables: number;
  /** R: requests to each table, ⌈`callRequests` / N⌉. */
  readonly requestsPerTable: number;
  /** N × R. */
  readonly requests: number;
  /** The rows and the served columns of every table of the name. */
  readonly rows: number;
  readonly cols: number;
  /** Bytes of one request: `requestBytes(profile, rows)`. */
  readonly requestBytes: number;
  /** Bytes of one answer: `answerBytes(profile, cols)`. */
  readonly answerBytes: number;
  /** Bytes of the call's body: N × R × `requestBytes`. */
  readonly bodyBytes: number;
  /** Bytes of the answer's body: N × R × `answerBytes`. */
  readonly answerBodyBytes: number;
}

/** The layout of a padded call to `name` at the manifest's height; throws a `RangeError` for a name with no table. */
export function callLayout(manifest: Manifest, name: string): CallLayout {
  const t = tablesOf(manifest, name);
  const perTable = requestsPerTable(manifest.profile, t.tables);
  const requests = t.tables * perTable;
  const request = requestBytes(manifest.profile, t.rows);
  const answer = answerBytes(manifest.profile, t.cols);
  return Object.freeze({
    name,
    height: manifest.height,
    tables: t.tables,
    requestsPerTable: perTable,
    requests,
    rows: t.rows,
    cols: t.cols,
    requestBytes: request,
    answerBytes: answer,
    bodyBytes: requests * request,
    answerBodyBytes: requests * answer,
  });
}

/** The place of request (or answer) i of table k in the call's order: k × R + i. */
function indexOf(layout: CallLayout, table: number, i: number): number {
  if (!Number.isSafeInteger(table) || table < 0 || table >= layout.tables) throw new RangeError(`${layout.name} has no table ${table} of ${layout.tables}`);
  if (!Number.isSafeInteger(i) || i < 0 || i >= layout.requestsPerTable) {
    throw new RangeError(`a call has ${layout.requestsPerTable} requests to each table of ${layout.name}, no request ${i}`);
  }
  return table * layout.requestsPerTable + i;
}

/** The bytes of request i of table k in the call's body. */
export function requestRange(layout: CallLayout, table: number, i: number): Range {
  const at = indexOf(layout, table, i) * layout.requestBytes;
  return [at, at + layout.requestBytes];
}

/** The bytes of answer i of table k in the answer's body. */
export function answerRange(layout: CallLayout, table: number, i: number): Range {
  const at = indexOf(layout, table, i) * layout.answerBytes;
  return [at, at + layout.answerBytes];
}

/** The limits a query route declares once for every shape a profile admits. */
export interface CallLimits {
  /** The most requests one call holds for up to `maxTables` tables: the largest N × ⌈`callRequests` / N⌉. */
  readonly requests: number;
  /** That many requests to a table of `maxRows` rows: the route's `maxRequestBytes`. */
  readonly maxRequestBytes: number;
  /** That many answers from the widest table (`ring` rows, every other cell in columns): the route's `maxAnswerBytes`. */
  readonly maxAnswerBytes: number;
}

/**
 * The body and answer limits of a query route of `profile`, for names of at most `maxTables` tables. The handler
 * still checks the exact length at the height asked; the limits only bound what the core reads before it.
 */
export function callLimits(profile: Profile, maxTables = MAX_CALL_TABLES): CallLimits {
  checkCount(maxTables, "the most tables", 1);
  let requests = 0;
  for (let n = 1; n <= maxTables; n++) requests = Math.max(requests, n * requestsPerTable(profile, n));
  const widest = Math.floor(profile.maxCells / profile.ring / profile.ring) * profile.ring;
  return Object.freeze({
    requests,
    maxRequestBytes: requests * requestBytes(profile, profile.maxRows),
    maxAnswerBytes: requests * answerBytes(profile, widest),
  });
}

/** A body that is not one padded call of its name at its height: the route's `bad-call`. */
export class CallLengthError extends RangeError {
  override readonly name = "CallLengthError";
  /** The length a call to that name at that height has. */
  readonly expected: number;
  constructor(layout: CallLayout) {
    super(`a call to ${layout.name} at height ${layout.height} is ${layout.bodyBytes} bytes: ${layout.requests} requests of ${layout.requestBytes}`);
    this.expected = layout.bodyBytes;
  }
}

/** A call's body split by table: each table's R requests, one view of the body. */
export interface SplitCall {
  readonly layout: CallLayout;
  /** Per table k, its R requests laid end to end: a view of the body, not a copy. */
  readonly tables: readonly Uint8Array[];
}

/**
 * The server's half: checks `body` is one padded call to `name` at the manifest's height (a `CallLengthError`
 * otherwise, before any work) and gives each table its R requests as one view of the body. It reads the body's length
 * and the manifest, nothing of a request.
 */
export function splitCall(manifest: Manifest, name: string, body: Uint8Array): SplitCall {
  const layout = callLayout(manifest, name);
  if (body.byteLength !== layout.bodyBytes) throw new CallLengthError(layout);
  const share = layout.requestsPerTable * layout.requestBytes;
  const tables = Array.from({ length: layout.tables }, (_, k) => body.subarray(k * share, (k + 1) * share));
  return Object.freeze({ layout, tables: Object.freeze(tables) });
}

/**
 * The server's half: the answer's body from each table's R answers, in table order. An answer buffer of another
 * length, or another count of tables, is a failure of the server (a plain `Error`), never sent.
 */
export function joinAnswers(layout: CallLayout, answers: readonly Uint8Array[]): Uint8Array {
  if (answers.length !== layout.tables) {
    throw new Error(`a call to ${layout.name} is answered by ${layout.tables} tables, got ${answers.length} answers`);
  }
  const share = layout.requestsPerTable * layout.answerBytes;
  const out = new Uint8Array(layout.answerBodyBytes);
  answers.forEach((answer, k) => {
    if (!(answer instanceof Uint8Array) || answer.byteLength !== share) {
      const got = answer instanceof Uint8Array ? `${answer.byteLength} bytes` : "no bytes";
      throw new Error(`table ${k} of ${layout.name} answered ${got}, not ${layout.requestsPerTable} answers of ${layout.answerBytes} bytes`);
    }
    out.set(answer, k * share);
  });
  return out;
}

/** A row a wallet reads: its table k and its row, from `placeKey` or `placeNullifierIn`. */
export interface RowRead {
  readonly table: number;
  readonly row: number;
}

/** One request of a planned call: its table, the row it asks, and whether it is one of the wallet's reads. */
export interface PlannedRequest {
  readonly table: number;
  readonly row: number;
  /** A row the wallet reads; a dummy otherwise. */
  readonly real: boolean;
}

/** One padded call a wallet sends: its layout, each table's setup inputs, and its N × R requests in the body's order. */
export interface PlannedCall {
  readonly layout: CallLayout;
  /** Table k's setup inputs, `setupInputs(manifest, name, k)`. */
  readonly setups: readonly SetupInputs[];
  /** Table 0's R requests, then table 1's, up to table N − 1's. */
  readonly requests: readonly PlannedRequest[];
}

/** A uniform integer in [0, `bound`). */
export type RandomSource = (bound: number) => number;

const U32 = 2 ** 32;

/**
 * Uniform integers from the platform's cryptographic source (`crypto.getRandomValues`, in Node.js and in browsers),
 * by rejection: a draw at or above the largest multiple of `bound` below 2^32 is drawn again.
 */
export const cryptoRandom: RandomSource = (bound) => {
  if (!Number.isSafeInteger(bound) || bound < 1 || bound > U32) throw new RangeError(`a bound is an integer from 1 to 2^32, got ${bound}`);
  const limit = U32 - (U32 % bound);
  const word = new Uint32Array(1);
  for (;;) {
    globalThis.crypto.getRandomValues(word);
    if (word[0]! < limit) return word[0]! % bound;
  }
};

/**
 * The calls a wallet sends to `name` at the manifest's height to read `reads`: each table and row once, R to a table a
 * call, the wallet's rows first in each table's share and dummies after them, each dummy a row drawn from
 * [0, `rows`) by `random`. As many calls as the largest ⌈rows of table k / R⌉, at least one: a wallet with nothing to
 * read still sends one. Every call has the layout's N × R requests, whatever the reads.
 */
export function planCalls(manifest: Manifest, name: string, reads: readonly RowRead[], random: RandomSource = cryptoRandom): PlannedCall[] {
  const layout = callLayout(manifest, name);
  const { tables, requestsPerTable: r, rows } = layout;
  const wanted: number[][] = Array.from({ length: tables }, () => []);
  const seen = new Set<number>();
  for (const { table, row } of reads) {
    if (!Number.isSafeInteger(table) || table < 0 || table >= tables) throw new RangeError(`${name} has ${tables} tables at height ${manifest.height}, no table ${table}`);
    if (!Number.isSafeInteger(row) || row < 0 || row >= rows) throw new RangeError(`${name}'s tables have ${rows} rows at height ${manifest.height}, no row ${row}`);
    const key = table * rows + row;
    if (seen.has(key)) continue;
    seen.add(key);
    wanted[table]!.push(row);
  }
  const setups = Object.freeze(Array.from({ length: tables }, (_, k) => setupInputs(manifest, name, k)));
  const calls = Math.max(1, ...wanted.map((own) => Math.ceil(own.length / r)));
  const planned: PlannedCall[] = [];
  for (let c = 0; c < calls; c++) {
    const requests: PlannedRequest[] = [];
    for (let k = 0; k < tables; k++) {
      const own = wanted[k]!.slice(c * r, (c + 1) * r);
      for (const row of own) requests.push(Object.freeze({ table: k, row, real: true }));
      for (let i = own.length; i < r; i++) {
        const row = random(rows);
        if (!Number.isSafeInteger(row) || row < 0 || row >= rows) throw new RangeError(`the random source gave ${row}, not an integer in [0, ${rows})`);
        requests.push(Object.freeze({ table: k, row, real: false }));
      }
    }
    planned.push(Object.freeze({ layout, setups, requests: Object.freeze(requests) }));
  }
  return planned;
}

/** A request the scheme built: its bytes, and whatever the scheme keeps to decode its answer. */
export interface BuiltRequest {
  readonly bytes: Uint8Array;
}

/**
 * The wallet's seam to the IPIR+SP scheme: one request for `row` of a table whose setup inputs are `setup`. The same
 * function builds a wallet's request and a dummy, so the two differ in nothing the table layer writes.
 */
export interface RequestScheme<R extends BuiltRequest = BuiltRequest> {
  request(setup: SetupInputs, row: number): R | Promise<R>;
}

/** A call ready to send: its body, and the scheme's request for each planned request, in the same order. */
export interface AssembledCall<R extends BuiltRequest = BuiltRequest> {
  readonly plan: PlannedCall;
  readonly body: Uint8Array;
  readonly requests: readonly R[];
}

/**
 * The body of `plan`: each planned request built by `scheme`, laid out in the body's order. A request of another
 * length than the layout's is a failure of the scheme (a plain `Error`).
 */
export async function assembleCall<R extends BuiltRequest>(plan: PlannedCall, scheme: RequestScheme<R>): Promise<AssembledCall<R>> {
  const { layout } = plan;
  const body = new Uint8Array(layout.bodyBytes);
  const built: R[] = [];
  for (const [i, { table, row }] of plan.requests.entries()) {
    const request = await scheme.request(plan.setups[table]!, row);
    const bytes: unknown = request?.bytes;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== layout.requestBytes) {
      const got = bytes instanceof Uint8Array ? `${bytes.byteLength} bytes` : "no bytes";
      throw new Error(`the scheme built a request of ${got} for ${layout.name}, not ${layout.requestBytes}`);
    }
    body.set(bytes, i * layout.requestBytes);
    built.push(request);
  }
  return Object.freeze({ plan, body, requests: Object.freeze(built) });
}

/** The answer to one planned request. */
export interface PlannedAnswer extends PlannedRequest {
  /** Its answer's bytes: a view of the answer's body. */
  readonly answer: Uint8Array;
}

/**
 * The answer of each planned request of `plan`, in the plan's order, from the answer's body; a wallet keeps those
 * whose `real` is set. Throws a `RangeError` for an answer of another length than the layout's.
 */
export function splitAnswers(plan: PlannedCall, answer: Uint8Array): PlannedAnswer[] {
  const { layout } = plan;
  if (answer.byteLength !== layout.answerBodyBytes) {
    throw new RangeError(`an answer to a call to ${layout.name} at height ${layout.height} is ${layout.answerBodyBytes} bytes, got ${answer.byteLength}`);
  }
  return plan.requests.map((request, i) =>
    Object.freeze({ ...request, answer: answer.subarray(i * layout.answerBytes, (i + 1) * layout.answerBytes) }),
  );
}
