import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ReadHandle } from "../../src/db/api.js";
import type { ApiRegistry } from "../../src/modules/declaration.js";
import { defineBinaryRoute, defineRoute, RouteError } from "../../src/modules/route.js";
import { type ApiResponse, ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import { JSON_HEADERS } from "../../src/runner/route-http.js";

/**
 * `RouteError`'s HTTP hint (`src/modules/route.ts`, `routeErrorAnswer` in `src/runner/route-http.ts`): a refusal
 * answered with a status its kind does not give, headers beside the core's and a JSON body in place of the envelope,
 * on a JSON route and a binary route served by the module API without a listener. Binary query routes:
 * `./binary-query-routes.test.ts`.
 */

const HASH = new Uint8Array(32).fill(0xab);
const CHAIN = { "X-Umbra-View": "finalized", "X-Umbra-Height": "7", "X-Umbra-Hash": `0x${"ab".repeat(32)}` };

/** A JSON route `POST /m/json` and a binary route `GET /m/file`, both refusing with `refused`. */
function refusing(refused: RouteError) {
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  const registry: ApiRegistry = registration.registry;
  registry.route(defineRoute({ name: "json", input: z.object({}), output: z.object({}), handle: async () => Promise.reject(refused) }));
  registry.binaryRoute(defineBinaryRoute({ name: "file", input: z.object({}), handle: async () => Promise.reject(refused) }));
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: HASH }] });
  const errors: unknown[] = [];
  const api = new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 1_000, onError: (error) => void errors.push(error) });
  const answers = async (): Promise<ApiResponse[]> => [
    await api.answer({ method: "POST", path: "/m/json", body: "{}" }),
    await api.answer({ method: "GET", path: "/m/file" }),
  ];
  return { answers, errors };
}

const json = (response: ApiResponse): unknown => JSON.parse(response.body as string);

/** The refusals of the private sync modules' kind: a 410 with a body of its own, a 409 and a 503 with `Retry-After`. */
const LATEST = { latest: 1020, manifest: "/m/1020/manifest" };
const HINTED: readonly { error: RouteError; status: number; headers: Record<string, string>; body: unknown }[] = [
  {
    error: new RouteError("out-of-range", "height-gone", "the height is older than the window", {
      http: { status: 410, body: { code: "height-gone", message: "the height is older than the window", ...LATEST } },
    }),
    status: 410,
    headers: {},
    body: { code: "height-gone", message: "the height is older than the window", ...LATEST },
  },
  {
    error: new RouteError("unavailable", "height-ahead", "the height is not served yet", {
      http: { status: 409, headers: { "Retry-After": "2" }, body: { code: "height-ahead", message: "the height is not served yet", ...LATEST } },
    }),
    status: 409,
    headers: { "retry-after": "2" },
    body: { code: "height-ahead", message: "the height is not served yet", ...LATEST },
  },
  {
    error: new RouteError("unavailable", "not-ready", "no height is published yet", { http: { status: 503, headers: { "retry-after": "5" } } }),
    status: 503,
    headers: { "retry-after": "5" },
    body: { error: { code: "not-ready", message: "no height is published yet" } },
  },
];

describe("RouteError's HTTP hint", () => {
  it("answers each refusal with the hint's status, its headers beside the core's, and its body or the envelope", async () => {
    for (const { error, status, headers, body } of HINTED) {
      const { answers, errors } = refusing(error);
      for (const response of await answers()) {
        expect([response.status, json(response)]).toEqual([status, body]);
        expect(response.headers).toEqual({ ...JSON_HEADERS, ...headers, ...CHAIN });
      }
      expect(errors).toEqual([]);
    }
  });

  it("leaves a RouteError without a hint as it was: its kind's status in the envelope", async () => {
    const plain = new RouteError("not-found", "no-row", "no row");
    expect(plain.http).toBeUndefined();
    for (const response of await refusing(plain).answers()) {
      expect([response.status, json(response)]).toEqual([404, { error: { code: "no-row", message: "no row" } }]);
    }
  });

  it("keeps the hint checked and frozen, its header names in lowercase", () => {
    const { http } = HINTED[1]?.error as RouteError;
    expect(http).toEqual({ status: 409, headers: { "retry-after": "2" }, body: expect.anything() });
    expect([Object.isFrozen(http), Object.isFrozen(http?.headers)]).toEqual([true, true]);
  });

  it("refuses a hint whose status is not 400 to 599, whose headers HTTP cannot carry or the core writes, or that is no object", () => {
    const hint = (http: unknown) => () => new RouteError("unavailable", "c", "m", { http } as never);
    expect(hint({ status: 410, headers: { "Retry-After": "1" }, body: null })).not.toThrow();
    for (const status of [200, 399, 600, 410.5, "410", undefined]) {
      expect(hint({ status })).toThrow(/^a RouteError's http status is an integer from 400 to 599$/);
    }
    for (const headers of [{ "bad name": "1" }, { "retry-after": "a\nb" }, { "retry-after": 1 }, [], "Retry-After: 1"]) {
      expect(hint({ status: 503, headers })).toThrow(/^a RouteError's http headers are names and text values HTTP carries$/);
    }
    for (const name of ["Content-Type", "content-length", "Cache-Control", "x-umbra-height", "X-Umbra-Version", "ETag", "Connection"]) {
      expect(hint({ status: 503, headers: { [name]: "x" } })).toThrow(`a RouteError's http headers may not set ${name.toLowerCase()}, which the core writes`);
    }
    expect(hint({ status: 503, headers: { "Retry-After": "1", "retry-after": "2" } })).toThrow(/^a RouteError's http headers names retry-after twice$/);
    for (const http of [null, [], "410"]) expect(hint(http)).toThrow(/^a RouteError's http is \{ status, headers\?, body\? \}$/);
    for (const options of [null, [], "x"]) {
      expect(() => new RouteError("unavailable", "c", "m", options as never)).toThrow(/^a RouteError's options are \{ http\? \}$/);
    }
    // The kind and the code are checked as before, hint or not.
    expect(() => new RouteError("teapot" as never, "c", "m", { http: { status: 418 } })).toThrow(/a RouteError's kind is one of/);
  });

  it("refuses a hint header Node.js writes or that changes how the answer is carried, and refuses __proto__ rather than dropping it", () => {
    const hint = (http: unknown) => () => new RouteError("unavailable", "c", "m", { http } as never);
    for (const name of ["Date", "Keep-Alive"]) {
      expect(hint({ status: 503, headers: { [name]: "x" } })).toThrow(`a RouteError's http headers may not set ${name.toLowerCase()}, which the core writes`);
    }
    for (const name of ["Content-Encoding", "TE", "Trailer", "Upgrade"]) {
      expect(hint({ status: 503, headers: { [name]: "x" } })).toThrow(
        `a RouteError's http headers may not set ${name.toLowerCase()}, which changes how the answer is carried`,
      );
    }
    // Headers parsed from JSON may hold an own __proto__, which an assignment would drop without a word.
    for (const text of ['{"__proto__":"z"}', '{"Retry-After":"1","__PROTO__":"z"}']) {
      expect(hint({ status: 503, headers: JSON.parse(text) })).toThrow(/^a RouteError's http headers may not name __proto__$/);
    }
  });

  it("answers 500 for a hint whose body JSON cannot carry, telling onError, as for any bug of a module", async () => {
    const { answers, errors } = refusing(new RouteError("unavailable", "c", "m", { http: { status: 503, body: { n: Number.NaN } } }));
    for (const response of await answers()) {
      expect([response.status, (json(response) as { error: { code: string } }).error.code]).toEqual([500, "internal-error"]);
    }
    expect(errors).toHaveLength(2);
  });
});
