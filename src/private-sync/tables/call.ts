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
 */

import { type Manifest } from "./manifest.js";
import { type Range, tablesOf } from "./derive.js";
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
