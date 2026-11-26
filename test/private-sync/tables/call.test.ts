import { describe, expect, it } from "vitest";

import {
  answerBytes,
  answerRange,
  CallCountsError,
  CallLengthError,
  callLayout,
  callLimits,
  callOf,
  IPIR_SP_1,
  joinAnswers,
  type Manifest,
  MAX_CALL_TABLES,
  masksToDownload,
  queryNames,
  requestBytes,
  requestRange,
  splitCall,
} from "../../../src/private-sync/tables/index.js";
import { patched, shielded50Million, shieldedMainnet, dustMainnet } from "./manifests.js";
import { seeded, TINY } from "./random.js";
import { answers, standInAnswers, standInRequest } from "./stand-in.js";

const VECTOR_MANIFESTS: readonly (readonly [string, () => Manifest])[] = [
  ["shielded Mainnet", shieldedMainnet],
  ["Dust Mainnet", dustMainnet],
  ["shielded 50 million", shielded50Million],
];

/** `manifest` with `name` split into `tables` tables of `rows` × `cols` (the parser checks the records still fit). */
const split = (manifest: Manifest, name: string, tables: number, rows = 2048, cols = 2048, height = manifest.height): Manifest =>
  patched(manifest, { top: { height, oldestHeight: Math.min(manifest.oldestHeight, height) }, names: { [name]: { tables, rows, cols } } });

/** A body of `layout`'s length whose requests are the stand-in's for the rows `rowOf(k, i)`. */
function standInBody(manifest: Manifest, name: string, rowOf: (k: number, i: number) => number): Uint8Array {
  const layout = callLayout(manifest, name);
  const body = new Uint8Array(layout.bodyBytes);
  for (let k = 0; k < layout.tables; k++) {
    for (let i = 0; i < layout.requestsPerTable; i++) body.set(standInRequest(manifest.profile, layout.rows, rowOf(k, i)), requestRange(layout, k, i)[0]);
  }
  return body;
}

describe("a call's layout", () => {
  it("gives the figures worked by hand: Mainnet commitments, and the 50-million commitments and paths", () => {
    const pick = (m: Manifest, name: string) => {
      const l = callLayout(m, name);
      return [l.tables, l.requestsPerTable, l.requests, l.requestBytes, l.bodyBytes, l.answerBytes, l.answerBodyBytes];
    };
    expect(pick(shieldedMainnet(), "commitments")).toEqual([1, 32, 32, 40_228, 1_287_296, 5_700, 182_400]);
    expect(pick(shielded50Million(), "commitments")).toEqual([3, 11, 33, 153_124, 5_053_092, 112_708, 3_719_364]);
    expect(pick(shielded50Million(), "paths")).toEqual([2, 16, 32, 178_212, 5_702_784, 45_124, 1_443_968]);
  });

  it.each(VECTOR_MANIFESTS)("%s: for each name with a table, N, R and both lengths follow from the manifest", (_, manifest) => {
    const m = manifest();
    for (const name of queryNames(m)) {
      const l = callLayout(m, name);
      const call = callOf(m, name);
      expect([l.name, l.height, l.tables, l.requestsPerTable, l.requests]).toEqual([name, m.height, call.tables, call.requestsPerTable, call.requests]);
      expect(l.requestBytes).toBe(requestBytes(m.profile, l.rows));
      expect(l.answerBytes).toBe(answerBytes(m.profile, l.cols));
      expect([l.bodyBytes, l.answerBodyBytes]).toEqual([l.requests * l.requestBytes, l.requests * l.answerBytes]);
      expect(Object.isFrozen(l)).toBe(true);
    }
  });

  it("lays out the requests and the answers table by table, end to end, covering the body exactly", () => {
    for (const [, manifest] of VECTOR_MANIFESTS) {
      const m = manifest();
      for (const name of queryNames(m)) {
        const l = callLayout(m, name);
        let request = 0;
        let answer = 0;
        for (let k = 0; k < l.tables; k++) {
          for (let i = 0; i < l.requestsPerTable; i++) {
            expect(requestRange(l, k, i)).toEqual([request, request + l.requestBytes]);
            expect(answerRange(l, k, i)).toEqual([answer, answer + l.answerBytes]);
            request += l.requestBytes;
            answer += l.answerBytes;
          }
        }
        expect([request, answer]).toEqual([l.bodyBytes, l.answerBodyBytes]);
      }
    }
  });

  it("refuses a table or a request the layout does not have", () => {
    const l = callLayout(shielded50Million(), "commitments");
    expect(() => requestRange(l, 3, 0)).toThrow(/commitments has no table 3 of 3/);
    expect(() => requestRange(l, -1, 0)).toThrow(RangeError);
    expect(() => answerRange(l, 0, 11)).toThrow(/11 requests to each table of commitments, no request 11/);
    expect(() => answerRange(l, 0, 0.5)).toThrow(RangeError);
  });

  it("refuses a name with no table, or absent from the manifest", () => {
    expect(() => callLayout(shieldedMainnet(), "date-map")).toThrow(/date-map has no table/);
    expect(() => callLayout(patched(shieldedMainnet(), { names: { nullifiers: null, "nullifiers-next": null } }), "nullifiers")).toThrow(/has no name nullifiers/);
  });

  it("sends 32 requests at N = 1, 16 each at N = 2, 11 each at N = 3 (33), 7 each at N = 5 (35)", () => {
    const m = shieldedMainnet();
    const got = [1, 2, 3, 4, 5].map((n) => {
      const l = callLayout(split(m, "commitments", n), "commitments");
      return [l.tables, l.requestsPerTable, l.requests];
    });
    expect(got).toEqual([
      [1, 32, 32],
      [2, 16, 32],
      [3, 11, 33],
      [4, 8, 32],
      [5, 7, 35],
    ]);
  });

  it("is a function of N, the rows and the columns alone, over generated manifests (fixed seed)", () => {
    const random = seeded(2026_11_26);
    const base = shieldedMainnet();
    for (let run = 0; run < 60; run++) {
      const tables = random.int(1, 5);
      const rows = 2048 * random.int(1, 4);
      const cols = 2048 * random.int(1, Math.min(16, Math.floor(2 ** 30 / rows / 2048)));
      const l = callLayout(split(base, "commitments", tables, rows, cols), "commitments");
      const r = Math.ceil(32 / tables);
      expect([l.tables, l.requestsPerTable, l.requests]).toEqual([tables, r, tables * r]);
      expect(l.bodyBytes).toBe(tables * r * (36 + 27_648 + Math.ceil((49 * rows) / 8)));
      expect(l.answerBodyBytes).toBe(tables * r * (36 + 32 + Math.ceil((22 * cols) / 8)));
    }
  });
});

describe("a short call's layout", () => {
  it("names its requests to each table: they follow one another in table order, each table's after the one before", () => {
    const m = shielded50Million();
    const full = callLayout(m, "commitments");
    expect([full.counts, full.full, full.requests]).toEqual([[11, 11, 11], true, 33]);
    const l = callLayout(m, "commitments", [2, 0, 1]);
    expect([l.tables, l.requestsPerTable, l.counts, l.full, l.requests]).toEqual([3, 11, [2, 0, 1], false, 3]);
    expect([l.requestBytes, l.bodyBytes, l.answerBytes, l.answerBodyBytes]).toEqual([153_124, 3 * 153_124, 112_708, 3 * 112_708]);
    expect([requestRange(l, 0, 0), requestRange(l, 0, 1), requestRange(l, 2, 0)]).toEqual([
      [0, 153_124],
      [153_124, 306_248],
      [306_248, 459_372],
    ]);
    expect(answerRange(l, 2, 0)).toEqual([225_416, 338_124]);
    expect(() => requestRange(l, 1, 0)).toThrow("this call has 0 requests to table 1 of commitments, no request 0");
    expect(() => answerRange(l, 0, 2)).toThrow("this call has 2 requests to table 0 of commitments, no request 2");
    expect(Object.isFrozen(l) && Object.isFrozen(l.counts)).toBe(true);
  });

  it("is as few as one request: at N = 1 one request of the table, at N = 3 one request of any one table", () => {
    const one = callLayout(shieldedMainnet(), "commitments", [1]);
    expect([one.requests, one.bodyBytes, one.answerBodyBytes]).toEqual([1, 40_228, 5_700]);
    for (const k of [0, 1, 2]) {
      const counts = [0, 0, 0];
      counts[k] = 1;
      const l = callLayout(shielded50Million(), "commitments", counts);
      expect([l.requests, l.bodyBytes, l.answerBodyBytes, requestRange(l, k, 0)]).toEqual([1, 153_124, 112_708, [0, 153_124]]);
    }
  });

  it("is never larger than the full call: R to every table is the full call itself", () => {
    const random = seeded(2026_11_27);
    for (let run = 0; run < 60; run++) {
      const tables = random.int(1, 8);
      const m = split(shieldedMainnet(), "commitments", tables, 2048 * random.int(1, 4), 2048 * random.int(1, 4));
      const full = callLayout(m, "commitments");
      const counts = Array.from({ length: tables }, () => random.int(0, full.requestsPerTable));
      if (!counts.some((c) => c > 0)) counts[random.int(0, tables - 1)] = 1;
      const l = callLayout(m, "commitments", counts);
      expect(l.bodyBytes).toBeLessThanOrEqual(full.bodyBytes);
      expect(l.answerBodyBytes).toBeLessThanOrEqual(full.answerBodyBytes);
      expect([l.bodyBytes, l.answerBodyBytes]).toEqual([l.requests * full.requestBytes, l.requests * full.answerBytes]);
      expect(l.full).toBe(counts.every((c) => c === full.requestsPerTable));
    }
    const all = callLayout(shielded50Million(), "commitments", [11, 11, 11]);
    expect({ ...all }).toEqual({ ...callLayout(shielded50Million(), "commitments") });
  });

  it("refuses counts of another number of tables, a count above R or no count, and a call of no request", () => {
    const m = shielded50Million();
    for (const counts of [[1], [1, 1, 1, 1], [12, 0, 0], [-1, 1, 1], [0.5, 1, 1], [Number.NaN, 1, 1], [0, 0, 0], []]) {
      let thrown: unknown;
      try {
        callLayout(m, "commitments", counts);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(CallCountsError);
      expect(thrown).toBeInstanceOf(RangeError);
    }
    expect(() => callLayout(m, "commitments", [1, 1])).toThrow("a short call to commitments at height 8861000 names the requests of its 3 tables, from 0 to 11 each and one at least");
  });
});

describe("the query route's limits", () => {
  it("bound every call of up to 8 tables: 36 requests (N = 6) at the longest request and at the widest answer", () => {
    expect(MAX_CALL_TABLES).toBe(8);
    expect(callLimits(IPIR_SP_1)).toEqual({ requests: 36, maxRequestBytes: 36 * 228_388, maxAnswerBytes: 36 * 1_441_860 });
    expect(callLimits(IPIR_SP_1)).toEqual({ requests: 36, maxRequestBytes: 8_221_968, maxAnswerBytes: 51_906_960 });
    expect(requestBytes(IPIR_SP_1, 32_768)).toBe(228_388);
    expect(answerBytes(IPIR_SP_1, 524_288)).toBe(1_441_860);
  });

  it("hold every vector call, and every call of a generated manifest of up to 8 tables", () => {
    const limits = callLimits(IPIR_SP_1);
    for (const [, manifest] of VECTOR_MANIFESTS) {
      const m = manifest();
      for (const name of queryNames(m)) {
        const l = callLayout(m, name);
        expect(l.bodyBytes).toBeLessThanOrEqual(limits.maxRequestBytes);
        expect(l.answerBodyBytes).toBeLessThanOrEqual(limits.maxAnswerBytes);
      }
    }
    for (let n = 1; n <= MAX_CALL_TABLES; n++) {
      const l = callLayout(split(shieldedMainnet(), "commitments", n, 32_768, 32_768), "commitments");
      expect(l.bodyBytes).toBeLessThanOrEqual(limits.maxRequestBytes);
      expect(l.answerBodyBytes).toBeLessThanOrEqual(limits.maxAnswerBytes);
    }
  });

  it("follow the table count and the profile given", () => {
    expect(callLimits(IPIR_SP_1, 1).requests).toBe(32);
    expect(callLimits(IPIR_SP_1, 31).requests).toBe(62);
    expect(callLimits(TINY)).toEqual({ requests: 14, maxRequestBytes: 14 * requestBytes(TINY, 64), maxAnswerBytes: 14 * answerBytes(TINY, 256) });
    expect(() => callLimits(IPIR_SP_1, 0)).toThrow(RangeError);
  });
});

describe("the server's half: splitting a call and joining its answers", () => {
  it("gives each table its R requests as one view of the body, in table order, without copying", () => {
    const m = shielded50Million();
    const body = standInBody(m, "commitments", (k, i) => 100 * k + i);
    const { layout, tables } = splitCall(m, "commitments", body);
    expect(tables).toHaveLength(3);
    tables.forEach((share, k) => {
      expect(share.buffer).toBe(body.buffer);
      expect(share.byteOffset).toBe(k * 11 * layout.requestBytes);
      expect(share.byteLength).toBe(11 * 153_124);
      expect(share[36]).toBe(100 * k);
    });
  });

  it("refuses a body one byte short, one byte long, or empty, before any work, naming only the call's length", () => {
    const m = shieldedMainnet();
    const l = callLayout(m, "commitments");
    for (const length of [l.bodyBytes - 1, l.bodyBytes + 1, 0, l.requestBytes]) {
      let thrown: unknown;
      try {
        splitCall(m, "commitments", new Uint8Array(length));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(CallLengthError);
      expect(thrown).toBeInstanceOf(RangeError);
      expect((thrown as CallLengthError).expected).toBe(1_287_296);
      expect((thrown as Error).message).toBe("a call to commitments at height 3605000 is 1287296 bytes: 32 requests of 40228");
    }
    // The message is the same whatever length was sent: nothing of the body is in it.
  });

  it("joins each table's answers in table order: answer i answers request i, for every table", () => {
    for (const [, manifest] of VECTOR_MANIFESTS) {
      const m = manifest();
      for (const name of queryNames(m)) {
        const body = standInBody(m, name, (k, i) => (7 * k + 3 * i) % 2048);
        const { layout, tables } = splitCall(m, name, body);
        const at = (k: number) => ({ name, table: k, height: m.height });
        const joined = joinAnswers(layout, tables.map((share, k) => standInAnswers(m.profile, layout.rows, layout.cols, at(k), share)));
        expect(joined.byteLength).toBe(layout.answerBodyBytes);
        for (let k = 0; k < layout.tables; k++) {
          for (let i = 0; i < layout.requestsPerTable; i++) {
            const request = body.subarray(...requestRange(layout, k, i));
            expect(answers(m.profile, layout.rows, layout.cols, at(k), request, joined.subarray(...answerRange(layout, k, i)))).toBe(true);
          }
        }
      }
    }
  });

  it("refuses, as a failure of the server, an answer buffer of another length or another count of tables", () => {
    const l = callLayout(shielded50Million(), "commitments");
    const good = () => Array.from({ length: 3 }, () => new Uint8Array(11 * l.answerBytes));
    expect(joinAnswers(l, good()).byteLength).toBe(3_719_364);
    const short = good();
    short[1] = new Uint8Array(11 * l.answerBytes - 1);
    const fail = (answers: readonly Uint8Array[]) => {
      try {
        joinAnswers(l, answers);
      } catch (error) {
        return error;
      }
      return undefined;
    };
    for (const wrong of [short, good().slice(0, 2), [...good(), new Uint8Array(0)], [good()[0]!, "x" as never, good()[2]!]]) {
      const error = fail(wrong);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(RangeError);
    }
    expect((fail(short) as Error).message).toBe("table 1 of commitments answered 1239787 bytes, not 11 answers of 112708 bytes");
  });
});

describe("the server's half: a short call", () => {
  it("gives each table only its own requests, an empty view for a table the call does not ask, and refuses another length", () => {
    const m = shielded50Million();
    const counts = [2, 0, 1];
    const l = callLayout(m, "commitments", counts);
    const body = new Uint8Array(l.bodyBytes);
    for (const [k, i, row] of [
      [0, 0, 5],
      [0, 1, 6],
      [2, 0, 7],
    ] as const) body.set(standInRequest(m.profile, l.rows, row), requestRange(l, k, i)[0]);
    const { layout, tables } = splitCall(m, "commitments", body, counts);
    expect(layout.counts).toEqual(counts);
    expect(tables.map((share) => [share.byteOffset, share.byteLength])).toEqual([
      [0, 2 * 153_124],
      [2 * 153_124, 0],
      [2 * 153_124, 153_124],
    ]);
    expect(tables.every((share) => share.buffer === body.buffer)).toBe(true);
    expect([tables[0]![36], tables[0]![153_124 + 36], tables[2]![36]]).toEqual([5, 6, 7]);
    const joined = joinAnswers(
      layout,
      tables.map((share, k) => standInAnswers(m.profile, layout.rows, layout.cols, { name: "commitments", table: k, height: m.height }, share)),
    );
    expect(joined.byteLength).toBe(3 * 112_708);
    for (const [k, i] of [
      [0, 0],
      [0, 1],
      [2, 0],
    ] as const) {
      const request = body.subarray(...requestRange(layout, k, i));
      const at = { name: "commitments", table: k, height: m.height };
      expect(answers(m.profile, layout.rows, layout.cols, at, request, joined.subarray(...answerRange(layout, k, i)))).toBe(true);
    }
    for (const length of [l.bodyBytes - 1, l.bodyBytes + 153_124, 0, callLayout(m, "commitments").bodyBytes]) {
      expect(() => splitCall(m, "commitments", new Uint8Array(length), counts)).toThrow(CallLengthError);
    }
    expect(() => splitCall(m, "commitments", body, [3, 0])).toThrow(CallCountsError);
    // A full call's body is not a short call's, nor the other way.
    expect(() => splitCall(m, "commitments", body)).toThrow(CallLengthError);
  });

  it("refuses, as a failure of the server, answers of another length than each table's requests", () => {
    const l = callLayout(shielded50Million(), "commitments", [2, 0, 1]);
    const good = () => [new Uint8Array(2 * l.answerBytes), new Uint8Array(0), new Uint8Array(l.answerBytes)];
    expect(joinAnswers(l, good()).byteLength).toBe(3 * 112_708);
    const wrong = good();
    wrong[1] = new Uint8Array(l.answerBytes);
    expect(() => joinAnswers(l, wrong)).toThrow("table 1 of commitments answered 112708 bytes, not 0 answers of 112708 bytes");
    expect(() => joinAnswers(l, good().slice(0, 2))).toThrow("a call to commitments is answered by 3 tables, got 2 answers");
  });
});

describe("a call across two heights of one window", () => {
  it("a split (N = 1 at h − 1, N = 2 at h): 32 requests to the one table, 16 to each; each call is bad-call at the other height", () => {
    const m = shieldedMainnet();
    const before = split(m, "commitments", 1, 4096, 2048, m.height - 1);
    const after = split(m, "commitments", 2, 2048, 2048, m.height);
    const lb = callLayout(before, "commitments");
    const la = callLayout(after, "commitments");
    expect([lb.tables, lb.requestsPerTable, la.tables, la.requestsPerTable]).toEqual([1, 32, 2, 16]);
    expect(() => splitCall(after, "commitments", new Uint8Array(lb.bodyBytes))).toThrow(CallLengthError);
    expect(() => splitCall(before, "commitments", new Uint8Array(la.bodyBytes))).toThrow(CallLengthError);
    expect(splitCall(before, "commitments", new Uint8Array(lb.bodyBytes)).tables).toHaveLength(1);
    expect(splitCall(after, "commitments", new Uint8Array(la.bodyBytes)).tables).toHaveLength(2);
  });

  it("a split that keeps the rows gives calls of one length: the route's height, not the length, tells them apart", () => {
    const m = shieldedMainnet();
    const before = callLayout(split(m, "commitments", 1, 2048, 2048, m.height - 1), "commitments");
    const after = callLayout(split(m, "commitments", 2, 2048, 2048), "commitments");
    expect(before.bodyBytes).toBe(after.bodyBytes);
    expect([before.requestsPerTable, after.requestsPerTable]).toEqual([32, 16]);
  });

  it("a new column block (the same rows, one more block at h): the request is unchanged, the answer 32 × 5,632 bytes longer", () => {
    const m = shieldedMainnet();
    const before = callLayout(split(m, "commitments", 1, 2048, 2048, m.height - 1), "commitments");
    const after = callLayout(split(m, "commitments", 1, 2048, 4096), "commitments");
    expect(after.requestBytes).toBe(before.requestBytes);
    expect(after.bodyBytes).toBe(before.bodyBytes);
    expect(after.answerBodyBytes - before.answerBodyBytes).toBe(32 * 5_632);
  });
});

describe("an empty table", () => {
  it("is called as any other at its smallest shape, and lists no block of masks to download", () => {
    const m = patched(shieldedMainnet(), { names: { commitments: { entries: 0 }, nullifiers: { entries: 0 } } });
    const l = callLayout(m, "commitments");
    expect([l.tables, l.requests, l.bodyBytes, l.answerBodyBytes]).toEqual([1, 32, 1_287_296, 182_400]);
    const body = standInBody(m, "commitments", (_, i) => i);
    const { tables } = splitCall(m, "commitments", body);
    const joined = joinAnswers(l, [standInAnswers(m.profile, l.rows, l.cols, { name: "commitments", table: 0, height: m.height }, tables[0]!)]);
    expect(joined.byteLength).toBe(182_400);
    expect(masksToDownload(m, ["commitments"])).toEqual([]);
  });
});
