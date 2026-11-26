import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReadHandle } from "../../src/db/api.js";
import { RouteError } from "../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import {
  answerRange,
  assembleCall,
  BadRequest,
  blockMasksBytes,
  callLayout,
  type Manifest,
  masksRoute,
  masksToDownload,
  nullifierReadMasks,
  planCalls,
  type PlannedCall,
  queryNames,
  queryRoute,
  type RouteRefusal,
  requestRange,
  type RowRead,
  type Served,
  type ServedState,
  type SyncModule,
} from "../../src/private-sync/tables/index.js";
import { readVector, type Side, send, writeVector } from "./http-vectors.js";
import { dustMainnet, shielded50Million, shieldedMainnet, vectorManifest } from "./tables/manifests.js";
import { seeded, TINY } from "./tables/random.js";
import { standInAnswerer, standInMasksSource, standInScheme } from "./tables/stand-in.js";
import { tinyDust, tinyShielded } from "./tables/tiny.js";
import { stateOf, windowOf } from "./tables/windows.js";

/**
 * The vectors of the padded calls, the masks route and the refusals, `./vectors/calls/`: the JSON files a client runs
 * its own code against, and HTTP/1.1 exchanges (`*.txt`, the format of `./http-vectors.ts`) sent byte for byte to
 * UmbraDB's listener. Each JSON vector is computed here from the table layer's code and compared with the committed
 * file; each exchange is sent and its answer compared. `UMBRADB_WRITE_VECTORS=1` writes them instead (for a change
 * of the layer, reviewed in the diff).
 *
 * The exchanges use the small test profile `tiny` (ring 16, 8 requests a call), named so in each: a real call is
 * 1.3 MB at the smallest shape. The scheme is the stand-in of `./tables/stand-in.ts`, which hides nothing.
 */

const VECTORS = path.join(path.dirname(fileURLToPath(import.meta.url)), "vectors", "calls");
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";

/** JSON as the vectors write it: two spaces, an array of numbers on one line. */
export function vectorText(value: unknown): string {
  return `${JSON.stringify(value, null, 2).replace(/\[\s*([-\d.,\s]*?)\s*\]/g, (_, inner: string) => `[${inner.replace(/\s+/g, " ").replace(/ ,/g, ",")}]`)}\n`;
}

/** The committed vector `file`, or the computed one written in its place. */
function vector(file: string, computed: unknown): unknown {
  if (WRITE) writeFileSync(path.join(VECTORS, file), vectorText(computed));
  return JSON.parse(readFileSync(path.join(VECTORS, file), "utf8"));
}

const MANIFESTS: readonly (readonly [string, SyncModule, () => Manifest])[] = [
  ["shielded-mainnet.json", "mod-shielded", shieldedMainnet],
  ["dust-mainnet.json", "mod-dust", dustMainnet],
  ["shielded-50-million.json", "mod-shielded", shielded50Million],
];

/** A seeded source in the planner's form: mulberry32, a row ⌊next() × rows⌋. */
const seededSource = (seed: number) => {
  const random = seeded(seed);
  return (bound: number) => random.int(0, bound - 1);
};

/** A planned call as the vector writes it: per table its R rows, and how many of them (the first) are the wallet's. */
const planned = (plan: PlannedCall) => {
  const { tables, requestsPerTable: r } = plan.layout;
  const share = (k: number) => plan.requests.slice(k * r, (k + 1) * r);
  return {
    rows: Array.from({ length: tables }, (_, k) => share(k).map((q) => q.row)),
    real: Array.from({ length: tables }, (_, k) => share(k).filter((q) => q.real).length),
  };
};

describe("the JSON vectors of padded calls and masks", () => {
  it("layouts.json: per vector manifest and name with a table, N, R, both lengths, both totals and each request's and answer's bytes", () => {
    const computed = {
      description:
        "A padded call's layout per manifest of test/private-sync/vectors/manifest/ and per name with a table: N tables, R requests to each, the length of one request and one answer, the call's body and the answer's body, and the bytes [start, end) of request and answer i of table k, in the call's order (table 0's R requests, then table 1's).",
      layouts: MANIFESTS.map(([file, module, manifest]) => {
        const m = manifest();
        return {
          module,
          manifest: file,
          height: m.height,
          names: queryNames(m).map((name) => {
            const l = callLayout(m, name);
            const each = (range: typeof requestRange) =>
              Array.from({ length: l.tables }, (_, k) => Array.from({ length: l.requestsPerTable }, (_, i) => range(l, k, i))).flat();
            return {
              name,
              tables: l.tables,
              requestsPerTable: l.requestsPerTable,
              requests: l.requests,
              rows: l.rows,
              cols: l.cols,
              requestBytes: l.requestBytes,
              answerBytes: l.answerBytes,
              bodyBytes: l.bodyBytes,
              answerBodyBytes: l.answerBodyBytes,
              requestRanges: each(requestRange),
              answerRanges: each(answerRange),
            };
          }),
        };
      }),
    };
    const committed = vector("layouts.json", computed) as typeof computed;
    expect(committed).toEqual(computed);
    // Read as a client: every name of every manifest has its layout.
    for (const entry of committed.layouts) {
      const m = vectorManifest(entry.module as SyncModule, entry.manifest);
      expect(entry.names.map((n) => n.name)).toEqual(queryNames(m));
    }
  });

  it("plans.json: read sets and the calls they give under a seeded random source", () => {
    const cases: { module: SyncModule; manifest: string; name: string; seed: number; reads: [number, number][]; calls: ReturnType<typeof planned>[] }[] = [];
    let seed = 1;
    for (const [file, module, manifest] of MANIFESTS) {
      const m = manifest();
      for (const name of queryNames(m)) {
        const l = callLayout(m, name);
        const readSets: RowRead[][] = [
          [],
          [{ table: l.tables - 1, row: l.rows - 1 }],
          Array.from({ length: l.requestsPerTable + 1 }, (_, i) => ({ table: 0, row: 2 * i })),
          Array.from({ length: 2 * l.tables }, (_, i) => ({ table: i % l.tables, row: 100 + i })),
        ];
        for (const reads of readSets) {
          cases.push({
            module,
            manifest: file,
            name,
            seed,
            reads: reads.map((q) => [q.table, q.row]),
            calls: planCalls(m, name, reads, seededSource(seed)).map(planned),
          });
          seed++;
        }
      }
    }
    const computed = {
      description:
        "Read sets (each [table, row]) and the padded calls they give. Per call and per table: its R rows, in the call's order, and how many of them, the first, are the wallet's; the others are dummies. Each table and row is read once, the wallet's rows first in each table's share, and a table with more than R rows read gives another call. The dummies here come from a seeded source so the vector can be checked: mulberry32 seeded with `seed` (a = seed; next: a += 0x6d2b79f5, t = imul(a ^ a >>> 15, a | 1), t ^= t + imul(t ^ t >>> 7, t | 61), ((t ^ t >>> 14) >>> 0) / 2^32), a dummy's row being floor(next() × rows), drawn in the call's order. A wallet draws them from a cryptographic source instead.",
      cases,
    };
    const committed = vector("plans.json", computed) as typeof computed;
    expect(committed).toEqual(computed);
    for (const c of committed.cases) {
      const m = vectorManifest(c.module, c.manifest);
      const l = callLayout(m, c.name);
      for (const call of c.calls) {
        expect(call.rows.map((rows) => rows.length)).toEqual(Array(l.tables).fill(l.requestsPerTable));
        expect(call.rows.flat().every((row) => row >= 0 && row < l.rows)).toBe(true);
      }
      const real = c.calls.flatMap((call) => call.rows.flatMap((rows, k) => rows.slice(0, call.real[k]).map((row) => `${k}/${row}`)));
      expect(real.sort()).toEqual(c.reads.map(([k, row]) => `${k}/${row}`).sort());
    }
  });

  it("masks.json: per manifest, the route of every block of masks a wallet downloads at a sync and to read where a coin was spent", () => {
    const computed = {
      description:
        "Per manifest: the length of one column block's masks, and the route parts (after the module's prefix) of every block a wallet downloads at a sync (`sync`) and of every block it downloads to read where a coin was spent (`history`, the nullifier table's; none for Dust). The list depends on the manifest alone.",
      masks: MANIFESTS.map(([file, module, manifest]) => {
        const m = manifest();
        return {
          module,
          manifest: file,
          height: m.height,
          blockBytes: blockMasksBytes(m.profile),
          sync: masksToDownload(m).map((p) => p.route),
          history: m.names.nullifiers === undefined ? [] : nullifierReadMasks(m).map((p) => p.route),
        };
      }),
    };
    const committed = vector("masks.json", computed) as typeof computed;
    expect(committed).toEqual(computed);
    expect(committed.masks.map((v) => [v.sync.length, v.history.length])).toEqual([
      [3, 1],
      [5, 0],
      [76, 42],
    ]);
  });
});

/** A module whose state a vector sets. */
class Module implements Served {
  constructor(public state: ServedState) {}
  current(): ServedState {
    return this.state;
  }
}

const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

/** A module API serving `mod-shielded` and `mod-dust` at committed height `height`, their seams the stand-in. */
function serving(height: bigint, profile = shieldedMainnet().profile) {
  const modules = { "mod-shielded": new Module(stateOf("mod-shielded", "0".repeat(64), [])), "mod-dust": new Module(stateOf("mod-dust", "0".repeat(64), [])) };
  const routes = new ApiRoutes();
  for (const id of ["mod-shielded", "mod-dust"] as const) {
    const registration = routes.open(id);
    const answerer = standInAnswerer(modules[id], () => new BadRequest("a request of another setup"));
    registration.registry.binaryQueryRoute(queryRoute(modules[id], answerer, toError, { profile }));
    registration.registry.binaryRoute(masksRoute(modules[id], standInMasksSource(profile), toError, { profile }));
    registration.close();
  }
  routes.check();
  const read: ReadHandle = Object.freeze({ height, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  return { api: new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000 }), modules };
}

describe("refusals.json", () => {
  it("each case's state and request give the status, the headers and the exact body", async () => {
    const { api, modules } = serving(7n);
    const genesis = shieldedMainnet().genesis;
    const window = (module: SyncModule, era?: number) =>
      stateOf(module, genesis, windowOf(module === "mod-shielded" ? shieldedMainnet() : dustMainnet(), 3_604_981, 3_605_000), era);
    type Case = { why: string; module: SyncModule; window: { oldest: number; latest: number } | null; eraFirstHeight?: number; request: { method: "GET" | "POST"; path: string; bodyBytes: number } };
    const own = `?genesis=${genesis}`;
    const q = (height: number, name: string, bodyBytes: number, search = own): Case["request"] => ({ method: "POST", path: `/mod-shielded/${height}/query/${name}${search}`, bodyBytes });
    const k = (module: SyncModule, height: number, name: string, table: number, block: number, search = own): Case["request"] => ({
      method: "GET",
      path: `/${module}/${height}/masks/${name}/${table}/${block}${search}`,
      bodyBytes: 0,
    });
    const open = { oldest: 3_604_981, latest: 3_605_000 };
    const cases: Case[] = [
      { why: "No height published since the server started: a call", module: "mod-shielded", window: null, request: q(3_605_000, "commitments", 1_287_296) },
      { why: "No height published since the server started: masks", module: "mod-shielded", window: null, request: k("mod-shielded", 3_605_000, "commitments", 0, 0) },
      { why: "The request names another genesis", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 1_287_296, `?genesis=${"f".repeat(64)}`) },
      { why: "A call that names no genesis: refused by the core before the route runs", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 1_287_296, "") },
      { why: "A Dust height below the era's first (here 3,604,995)", module: "mod-dust", window: open, eraFirstHeight: 3_604_995, request: k("mod-dust", 3_604_990, "first-coins", 0, 0) },
      { why: "The height a window of 20 has just left: a call", module: "mod-shielded", window: open, request: q(3_604_980, "commitments", 1_287_296) },
      { why: "The height a window of 20 has just left: masks", module: "mod-shielded", window: open, request: k("mod-shielded", 3_604_980, "paths", 0, 1) },
      { why: "One height above the latest", module: "mod-shielded", window: open, request: q(3_605_001, "commitments", 1_287_296) },
      { why: "A body one byte short of the call", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 1_287_295) },
      { why: "A body one byte longer than the call", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 1_287_297) },
      { why: "An empty body", module: "mod-shielded", window: open, request: q(3_605_000, "paths", 0) },
      { why: "A body of the call's length whose requests the scheme refuses (all zeros)", module: "mod-shielded", window: open, request: q(3_605_000, "commitments", 1_287_296) },
      { why: "A name with no table", module: "mod-shielded", window: open, request: q(3_605_000, "date-map", 0) },
      { why: "A table past the name's tables", module: "mod-shielded", window: open, request: k("mod-shielded", 3_605_000, "commitments", 1, 0) },
      { why: "A column block past the served ones", module: "mod-shielded", window: open, request: k("mod-shielded", 3_605_000, "paths", 0, 2) },
    ];
    const answered = [];
    for (const c of cases) {
      modules[c.module].state = c.window === null ? stateOf(c.module, genesis, []) : window(c.module, c.eraFirstHeight);
      const [pathname, search] = c.request.path.split("?");
      const answer = await api.answer({
        method: c.request.method,
        path: pathname!,
        query: new URLSearchParams(search ?? ""),
        ...(c.request.method === "POST" ? { body: new Uint8Array(c.request.bodyBytes) } : {}),
      });
      const headers: Record<string, string> = { "content-type": answer.headers["content-type"]! };
      if (answer.headers["retry-after"] !== undefined) headers["retry-after"] = answer.headers["retry-after"];
      answered.push({ ...c, status: answer.status, headers, body: JSON.parse(answer.body as string) });
    }
    const computed = {
      description:
        "Each refusal of the query and masks routes, served from the vector manifests: the module's state (its window of heights, null before the first height is published; for Dust the era's first height when not the manifest's), the request (its method, its path after the host, and its body's length, all zero bytes), and the answer's status, two of its headers (`Content-Type`, and `Retry-After` when it has one) and its exact JSON body. A body is the refusals' { code, message, latest, manifest }, or for 404 the core's envelope.",
      cases: answered,
    };
    const committed = vector("refusals.json", computed) as typeof computed;
    expect(committed).toEqual(computed);
    expect(committed.cases.map((c) => [c.status, (c.body as { code?: string }).code ?? (c.body as { error: { code: string } }).error.code])).toEqual([
      [503, "not-ready"],
      [503, "not-ready"],
      [410, "chain-changed"],
      [400, "invalid-request"],
      [410, "era-changed"],
      [410, "height-gone"],
      [410, "height-gone"],
      [409, "height-ahead"],
      [400, "bad-call"],
      [400, "bad-call"],
      [400, "bad-call"],
      [400, "bad-call"],
      [404, "not-found"],
      [404, "not-found"],
      [404, "not-found"],
    ]);
  });
});

describe("the HTTP exchanges of the calls and refusals", () => {
  const HEIGHT = 101n;
  const { api, modules } = serving(HEIGHT, TINY);
  const shieldedWindow = (): ServedState => stateOf("mod-shielded", tinyShielded().genesis, Array.from({ length: 20 }, (_, i) => tinyShielded(81 + i, 81)));
  const dustWindow = (): ServedState => stateOf("mod-dust", tinyDust().genesis, Array.from({ length: 20 }, (_, i) => tinyDust(81 + i, 81)), 95);
  let server: ModuleApiServer;
  beforeAll(async () => {
    server = await listenModuleApi(api, "127.0.0.1:0");
  });
  afterAll(async () => {
    await server?.close();
  });

  const head = (line: string, ...more: string[]) => [line, "Host: umbradb.example", ...more];
  /** The genesis parameter of the tiny manifests, which every query and masks request carries. */
  const own = `?genesis=${tinyShielded().genesis}`;
  const post = (target: string, body: Uint8Array): Side => ({
    head: head(`POST ${target} HTTP/1.1`, "Content-Type: application/octet-stream", `Content-Length: ${body.byteLength}`),
    body,
  });
  const get = (target: string, ...more: string[]): Side => ({ head: head(`GET ${target} HTTP/1.1`, ...more), body: new Uint8Array(0) });

  /** The whole call of the `call` exchange: row 3 of the one table, then 7 dummies drawn with mulberry32 seed 1. */
  const wholeCall = async (): Promise<Uint8Array> => (await assembleCall(planCalls(tinyShielded(), "commitments", [{ table: 0, row: 3 }], seededSource(1))[0]!, standInScheme)).body;

  const EXCHANGES: Readonly<Record<string, { about: string; request: () => Promise<Side>; state: () => void }>> = {
    "call.txt": {
      about:
        "TEST PROFILE tiny (ring 16, 8 requests a call), the stand-in scheme: a whole call to commitments at height 100 (8 requests of 86 bytes, row 3 then 7 dummies) answered with its 8 answers of 48 bytes (200).",
      request: async () => post(`/mod-shielded/100/query/commitments${own}`, await wholeCall()),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "masks.txt": {
      about: "TEST PROFILE tiny: one column block's masks (20 bytes under tiny; 14,848 under ipir-sp-1), whole (200), with no ETag.",
      request: async () => get(`/mod-shielded/100/masks/commitments/0/2${own}`),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "masks-range.txt": {
      about: "TEST PROFILE tiny: bytes 4 to 11 of the same block's masks, by Range (206).",
      request: async () => get(`/mod-shielded/100/masks/commitments/0/2${own}`, "Range: bytes=4-11"),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "not-ready.txt": {
      about: "TEST PROFILE tiny: no height published since the server started (503, Retry-After); the body is not read.",
      request: async () => post(`/mod-shielded/100/query/commitments${own}`, new Uint8Array(0)),
      state: () => void (modules["mod-shielded"].state = stateOf("mod-shielded", tinyShielded().genesis, [])),
    },
    "height-gone.txt": {
      about: "TEST PROFILE tiny: masks at height 80, which the window (81 to 100) has left (410).",
      request: async () => get(`/mod-shielded/80/masks/commitments/0/0${own}`),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "height-ahead.txt": {
      about: "TEST PROFILE tiny: a call at height 101, above the latest, 100 (409, Retry-After); the body is not read.",
      request: async () => post(`/mod-shielded/101/query/commitments${own}`, new Uint8Array(0)),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "era-changed.txt": {
      about: "TEST PROFILE tiny: Dust masks at height 90, before the era served, which starts at 95 (410).",
      request: async () => get(`/mod-dust/90/masks/first-coins/0/0${own}`),
      state: () => void (modules["mod-dust"].state = dustWindow()),
    },
    "chain-changed.txt": {
      about: "TEST PROFILE tiny: masks asked with the genesis of another chain (410).",
      request: async () => get(`/mod-shielded/100/masks/commitments/0/0?genesis=${"f".repeat(64)}`),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "bad-call.txt": {
      about: "TEST PROFILE tiny: a body one byte short of a call to commitments at height 100 (400).",
      request: async () => post(`/mod-shielded/100/query/commitments${own}`, (await wholeCall()).subarray(1)),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
    "not-found.txt": {
      about: "TEST PROFILE tiny: a call to nullifiers, a name the manifest of height 100 does not have (404, the core's envelope).",
      request: async () => post(`/mod-shielded/100/query/nullifiers${own}`, new Uint8Array(0)),
      state: () => void (modules["mod-shielded"].state = shieldedWindow()),
    },
  };
  const JSON_FILES = ["layouts.json", "masks.json", "plans.json", "refusals.json"];

  it("has the JSON vectors and an exchange for each case, and no other file", () => {
    if (WRITE) return;
    expect(readdirSync(VECTORS).sort()).toEqual([...JSON_FILES, ...Object.keys(EXCHANGES)].sort());
  });

  it.each(Object.keys(EXCHANGES))("%s: the listener answers the vector's request with the vector's answer", async (name) => {
    const { about, request, state } = EXCHANGES[name]!;
    state();
    const sent = await request();
    if (WRITE) writeFileSync(path.join(VECTORS, name), writeVector({ about, request: sent, response: await send(server.port, sent) }));
    const vector = readVector(readFileSync(path.join(VECTORS, name), "utf8"));
    expect([vector.about, vector.request.head, Buffer.from(vector.request.body).toString("hex")]).toEqual([about, sent.head, Buffer.from(sent.body).toString("hex")]);
    const answer = await send(server.port, vector.request);
    expect(answer.head).toEqual(vector.response.head);
    expect(Buffer.from(answer.body).toString("hex")).toBe(Buffer.from(vector.response.body).toString("hex"));
  });

  it("states what the call's exchange shows: 8 requests of 86 bytes, 8 answers of 48, answer i to request i", async () => {
    const vector = readVector(readFileSync(path.join(VECTORS, "call.txt"), "utf8"));
    const l = callLayout(tinyShielded(), "commitments");
    expect([l.requests, l.requestBytes, l.answerBytes, vector.request.body.byteLength, vector.response.body.byteLength]).toEqual([8, 86, 48, 688, 384]);
    for (let i = 0; i < 8; i++) {
      const request = vector.request.body.subarray(...requestRange(l, 0, i));
      const answer = vector.response.body.subarray(...answerRange(l, 0, i));
      // The stand-in's answer: its magic, the first 4 bytes of the request's SHA-256, then filler.
      expect(Buffer.from(answer.subarray(0, 4)).toString("latin1")).toBe("STNA");
      expect(Buffer.from(answer.subarray(4, 8)).toString("hex")).toBe((await import("node:crypto")).createHash("sha256").update(request).digest("hex").slice(0, 8));
    }
  });
});
