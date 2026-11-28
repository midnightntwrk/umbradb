import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { UMBRADB_VERSION } from "../../src/config/build.js";
import type { ReadHandle } from "../../src/db/api.js";
import { binaryData, defineBinaryRoute } from "../../src/modules/route.js";
import type { CorsOrigins } from "../../src/runner/api-cross-origin.js";
import { listenModuleApi, type ModuleApiServer } from "../../src/runner/api-server.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";
import { listenOnRandomPort } from "../../tools/tape/port.js";
import { type ChromeBrowser, type ChromeTab, chromeVersion, launchChrome } from "../browser/chrome.js";

/**
 * A web page in headless Chrome, served from one origin, calls the module API's listener on another: a file by range
 * with `If-Match` (a preflighted request) and a `POST` of JSON (preflighted for its `Content-Type`). With the page's
 * origin allowed (`apiCorsOrigins`) it reads the answers, the exposed headers among them; with another origin listed,
 * or without the setting, the browser blocks both.
 */

const BYTES = Uint8Array.from({ length: 100 }, (_, index) => index);

/** Module `m`'s module API: `GET /m/blob` (the file `BYTES`, its ETag `v1`) and `POST /q` (its JSON body back). */
function moduleApi(): ModuleApi {
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  registration.registry.binaryRoute(
    defineBinaryRoute({ name: "blob", input: z.object({}), handle: async () => binaryData(BYTES, "application/octet-stream", "v1") }),
  );
  registration.registry.http("POST", "/q", async (req) => ({ status: 200, body: { got: req.body } }));
  registration.close();
  routes.check();
  const read = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] }) as unknown as ReadHandle;
  return new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 1_000 });
}

/** What the page reads from the listener at `origin`, or the browser's refusal. */
type Reading =
  | { readonly file: Record<string, unknown>; readonly posted: Record<string, unknown> }
  | { readonly blocked: string };

/** Has the page in `tab` fetch the file by range with `If-Match`, then `POST` JSON, from the listener at `origin`. */
function read(tab: ChromeTab, origin: string): Promise<Reading> {
  return tab.evaluate<Reading>(`(async () => {
    try {
      const file = await fetch(${JSON.stringify(`${origin}/m/blob`)}, { headers: { Range: "bytes=10-19", "If-Match": '"v1"' } });
      const headers = (names) => Object.fromEntries(names.map((name) => [name, file.headers.get(name)]));
      const bytes = [...new Uint8Array(await file.arrayBuffer())];
      const posted = await fetch(${JSON.stringify(`${origin}/q`)}, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ a: 1 }),
      });
      return {
        file: { status: file.status, bytes, ...headers(["etag", "content-range", "accept-ranges", "x-umbra-height", "x-umbra-version", "x-content-type-options"]) },
        posted: { status: posted.status, body: await posted.json(), version: posted.headers.get("x-umbra-version") },
      };
    } catch (error) {
      return { blocked: String(error) };
    }
  })()`);
}

describe("a web page on another origin, in Chrome", () => {
  let page: Server;
  let pageOrigin: string;
  let browser: ChromeBrowser;
  const servers: ModuleApiServer[] = [];

  beforeAll(async () => {
    expect(chromeVersion()).toMatch(/Chrom/);
    page = createServer((_request, response) => response.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><title>page</title>"));
    pageOrigin = `http://127.0.0.1:${await listenOnRandomPort(page)}`;
    browser = await launchChrome();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    for (const server of servers) await server.close();
    await new Promise<void>((resolve) => (page === undefined ? resolve() : page.close(() => resolve())));
  }, 120_000);

  /** The origin of a listener given `corsOrigins` (none for undefined). */
  const listener = async (corsOrigins: CorsOrigins | undefined): Promise<string> => {
    const server = await listenModuleApi(moduleApi(), "127.0.0.1:0", corsOrigins === undefined ? {} : { corsOrigins });
    servers.push(server);
    return `http://127.0.0.1:${server.port}`;
  };

  it("reads a file by range with If-Match and a POST's answer where its origin is allowed; is blocked otherwise", async () => {
    const tab = await browser.open(`${pageOrigin}/`);
    // The page is loaded once its origin is the page server's.
    for (let tries = 0; ; tries += 1) {
      const origin = await tab.evaluate<string>("location.origin").catch(() => "");
      if (origin === pageOrigin) break;
      if (tries > 200) throw new Error(`the page did not load: ${origin}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const allowed = {
      file: {
        status: 206,
        bytes: [...BYTES.subarray(10, 20)],
        etag: '"v1"',
        "content-range": "bytes 10-19/100",
        "accept-ranges": "bytes",
        "x-umbra-height": "7",
        "x-umbra-version": UMBRADB_VERSION,
        // Not exposed: hidden from the page.
        "x-content-type-options": null,
      },
      posted: { status: 200, body: { got: { a: 1 } }, version: UMBRADB_VERSION },
    };
    expect(await read(tab, await listener([pageOrigin]))).toEqual(allowed);
    expect(await read(tab, await listener("*"))).toEqual(allowed);
    for (const corsOrigins of [["http://wallet.example"], undefined]) {
      const reading = await read(tab, await listener(corsOrigins));
      expect([corsOrigins, reading]).toEqual([corsOrigins, { blocked: "TypeError: Failed to fetch" }]);
    }
    await tab.close();
  }, 120_000);
});
