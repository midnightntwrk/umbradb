import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ReadHandle } from "../../src/db/api.js";
import { binaryData, defineBinaryQueryRoute, defineBinaryRoute } from "../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../src/runner/module-api.js";

/**
 * The client document `docs/private-sync/common/binary-routes.md` and its vectors, `./vectors/binary-routes/*.txt`:
 * each vector is one HTTP/1.1 exchange as a client sees it. The test sends each vector's request, byte for byte, to
 * UmbraDB's listener serving the test module `demo`, and checks that the answer is the vector's: its status line,
 * every header in order (but `Date` and `X-Umbra-Version`, which change with the time and the build) and its body.
 *
 * The module `demo`, at committed height 7:
 * - `GET /demo/file/:name`: a file route; `commitments` is 72 bytes (two entries of 36 bytes: 0x00 to 0x47), its ETag
 *   the SHA-256 of those bytes in hex;
 * - `POST /demo/:height/query/:name`: a query route with a limit of 4,300,000 bytes, answering the SHA-256 of the body
 *   it was sent.
 *
 * Vector format (also in the document): a `#` line saying what it shows; `REQUEST`, the request's head as sent
 * (lines end with CRLF on the wire), an empty line, `BODY <n>` and the body in hex, 36 bytes a line, or `BODY <n> text`
 * and the body on one line for a JSON body; `RESPONSE`, the same for the answer, its body after any chunked coding is
 * undone. `UMBRADB_WRITE_VECTORS=1` writes the vectors from
 * the answers instead of reading them (for a change of the routes' answers, reviewed in the diff).
 */

const VECTORS = path.join(path.dirname(fileURLToPath(import.meta.url)), "vectors", "binary-routes");
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
/** The headers a vector leaves out: they change with the time and the build. */
const VARYING = new Set(["date", "x-umbra-version"]);

const FILE = Uint8Array.from({ length: 72 }, (_, index) => index);
const ETAG = createHash("sha256").update(FILE).digest("hex");
const sha256 = (bytes: Uint8Array): Uint8Array => new Uint8Array(createHash("sha256").update(bytes).digest());

function demoApi(): ModuleApi {
  const routes = new ApiRoutes();
  const registration = routes.open("demo");
  registration.registry.binaryRoute(
    defineBinaryRoute({
      name: "file",
      input: z.object({ name: z.enum(["commitments"]) }),
      http: { method: "GET", path: "/file/:name" },
      handle: async () => binaryData(FILE, "application/octet-stream", ETAG),
    }),
  );
  registration.registry.binaryQueryRoute(
    defineBinaryQueryRoute({
      name: "query",
      input: z.object({ height: z.int().min(0), name: z.enum(["commitments"]) }),
      http: { method: "POST", path: "/:height/query/:name" },
      maxRequestBytes: 4_300_000,
      handle: async (_input, body) => binaryData(sha256(body), "application/octet-stream"),
    }),
  );
  registration.registry.binaryQueryRoute(
    defineBinaryQueryRoute({
      name: "short",
      input: z.object({ height: z.int().min(0) }),
      http: { method: "POST", path: "/:height/short-query" },
      maxRequestBytes: 16,
      handle: async (_input, body) => binaryData(sha256(body), "application/octet-stream"),
    }),
  );
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  return new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000 });
}

/** One side of an exchange: its head's lines (request or status line first) and its body. */
interface Side {
  readonly head: readonly string[];
  readonly body: Uint8Array;
}

interface Vector {
  readonly about: string;
  readonly request: Side;
  readonly response: Side;
}

const hexLines = (bytes: Uint8Array): string[] =>
  Array.from({ length: Math.ceil(bytes.byteLength / 36) }, (_, index) => Buffer.from(bytes.subarray(index * 36, (index + 1) * 36)).toString("hex"));

/** Whether `side`'s body is JSON in printable ASCII on one line, which a vector writes as text. */
const isJsonText = ({ head, body }: Side): boolean =>
  head.some((line) => /^content-type:\s*application\/json/i.test(line)) && body.every((byte) => byte >= 0x20 && byte < 0x7f);

function writeVector(vector: Vector): string {
  const side = (name: string, given: Side) => {
    const { head, body } = given;
    const written = isJsonText(given) ? [`BODY ${body.byteLength} text`, Buffer.from(body).toString("latin1")] : [`BODY ${body.byteLength}`, ...hexLines(body)];
    return [name, ...head, "", ...written];
  };
  return `${[`# ${vector.about}`, ...side("REQUEST", vector.request), ...side("RESPONSE", vector.response)].join("\n")}\n`;
}

function readVector(text: string): Vector {
  const lines = text.replace(/\n$/, "").split("\n");
  const about = (lines.shift() ?? "").replace(/^# /, "");
  const side = (name: string): Side => {
    if (lines.shift() !== name) throw new Error(`a vector's ${name} section is missing`);
    const head: string[] = [];
    for (let line = lines.shift(); line !== ""; line = lines.shift()) {
      if (line === undefined) throw new Error(`a vector's ${name} head does not end`);
      head.push(line);
    }
    const [, digits, text] = /^BODY (\d+)( text)?$/.exec(lines.shift() ?? "") ?? [];
    const length = Number(digits);
    const written: string[] = [];
    while (lines.length > 0 && lines[0] !== "RESPONSE") written.push(lines.shift() as string);
    const body = new Uint8Array(text === undefined ? Buffer.from(written.join(""), "hex") : Buffer.from(written.join("\n"), "latin1"));
    if (body.byteLength !== length) throw new Error(`a vector's ${name} body is ${body.byteLength} bytes, not ${length}`);
    return { head, body };
  };
  return { about, request: side("REQUEST"), response: side("RESPONSE") };
}

/** The first answer in `bytes` once whole: its head's lines and its body (by `Content-Length`, chunked, or to the end). */
function parseResponse(bytes: Buffer, ended: boolean): Side | undefined {
  const end = bytes.indexOf("\r\n\r\n");
  if (end < 0) return undefined;
  const head = bytes.subarray(0, end).toString("latin1").split("\r\n");
  const header = (name: string) => head.find((line) => line.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim();
  const rest = bytes.subarray(end + 4);
  const length = header("content-length");
  if (length !== undefined) return rest.length >= Number(length) ? { head, body: new Uint8Array(rest.subarray(0, Number(length))) } : undefined;
  if (header("transfer-encoding") === "chunked") {
    const parts: Buffer[] = [];
    for (let at = 0; ; ) {
      const lineEnd = rest.indexOf("\r\n", at);
      if (lineEnd < 0) return undefined;
      const size = Number.parseInt(rest.subarray(at, lineEnd).toString("latin1"), 16);
      if (size === 0) return { head, body: new Uint8Array(Buffer.concat(parts)) };
      if (rest.length < lineEnd + 2 + size + 2) return undefined;
      parts.push(rest.subarray(lineEnd + 2, lineEnd + 2 + size));
      at = lineEnd + 2 + size + 2;
    }
  }
  return ended ? { head, body: new Uint8Array(rest) } : undefined;
}

/** Sends `request` as it is written to the listener on `port`; the answer, its varying headers left out. */
async function send(port: number, request: Side): Promise<Side> {
  const socket = connect({ port, host: "127.0.0.1" });
  socket.on("error", () => undefined);
  await new Promise((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  let received = Buffer.alloc(0);
  const answer = await new Promise<Side>((resolve, reject) => {
    let ended = false;
    const look = () => {
      const parsed = parseResponse(received, ended);
      if (parsed !== undefined) resolve(parsed);
      else if (ended) reject(new Error("the connection ended before a whole answer"));
    };
    socket.on("data", (data: Buffer) => {
      received = Buffer.concat([received, data]);
      look();
    });
    socket.on("end", () => {
      ended = true;
      look();
    });
    socket.write(Buffer.concat([Buffer.from(`${request.head.join("\r\n")}\r\n\r\n`, "latin1"), request.body]));
    setTimeout(() => reject(new Error("no answer within 10 s")), 10_000).unref();
  });
  socket.destroy();
  return { head: answer.head.filter((line) => !VARYING.has(line.slice(0, line.indexOf(":")).toLowerCase())), body: answer.body };
}

/** The exchanges the vectors hold, by file name: what each shows and its request. */
const REQUESTS: Readonly<Record<string, { about: string; request: Side }>> = {
  "file-range.txt": {
    about: "A file route: the second 36-byte entry, by Range, only while the file is the one If-Match names (206).",
    request: { head: ["GET /demo/file/commitments HTTP/1.1", "Host: umbradb.example", "Range: bytes=36-71", `If-Match: "${ETAG}"`], body: new Uint8Array(0) },
  },
  "file-range-parameters.txt": {
    about: "The same read with the range and ifMatch parameters in place of the headers: bytes= and the quotes may be left out (206).",
    request: { head: [`GET /demo/file/commitments?range=36-&ifMatch=${ETAG} HTTP/1.1`, "Host: umbradb.example"], body: new Uint8Array(0) },
  },
  "file-whole.txt": {
    about: "A file route without a range: the whole file (200), sent chunked, with its ETag.",
    request: { head: ["GET /demo/file/commitments HTTP/1.1", "Host: umbradb.example"], body: new Uint8Array(0) },
  },
  "file-moved-on.txt": {
    about: "A read whose If-Match names a version the file no longer is: 412, nothing of the file, the current ETag.",
    request: { head: ["GET /demo/file/commitments HTTP/1.1", "Host: umbradb.example", "Range: bytes=36-71", `If-Match: "${"0".repeat(64)}"`], body: new Uint8Array(0) },
  },
  "file-past-end.txt": {
    about: "A range none of whose bytes exist: 416, Content-Range giving the file's size.",
    request: { head: ["GET /demo/file/commitments HTTP/1.1", "Host: umbradb.example", "Range: bytes=72-"], body: new Uint8Array(0) },
  },
  "query.txt": {
    about: "A query route: a POST of bytes, answered with bytes (here the SHA-256 of the body) and their length (200).",
    request: {
      head: ["POST /demo/7/query/commitments HTTP/1.1", "Host: umbradb.example", "Content-Type: application/octet-stream", "Content-Length: 8"],
      body: Uint8Array.of(0x00, 0x01, 0x02, 0x03, 0xfc, 0xfd, 0xfe, 0xff),
    },
  },
  "query-too-large.txt": {
    about: "A query one byte over its route's limit (16 bytes here): 413, the route never called, then the connection closes.",
    request: {
      head: ["POST /demo/7/short-query HTTP/1.1", "Host: umbradb.example", "Content-Type: application/octet-stream", "Content-Length: 17"],
      body: Uint8Array.from({ length: 17 }, (_, index) => index),
    },
  },
};

let server: ModuleApiServer;
beforeAll(async () => {
  server = await listenModuleApi(demoApi(), "127.0.0.1:0");
});
afterAll(async () => {
  await server?.close();
});

describe("the binary routes' client document and its vectors", () => {
  it("has a vector for each exchange, and no other file", () => {
    if (WRITE) return;
    expect(readdirSync(VECTORS).sort()).toEqual(Object.keys(REQUESTS).sort());
  });

  it.each(Object.keys(REQUESTS))("%s: the listener answers the vector's request with the vector's answer", async (name) => {
    const { about, request } = REQUESTS[name] as (typeof REQUESTS)[string];
    if (WRITE) writeFileSync(path.join(VECTORS, name), writeVector({ about, request, response: await send(server.port, request) }));
    const vector = readVector(readFileSync(path.join(VECTORS, name), "utf8"));
    expect([vector.about, vector.request.head, [...vector.request.body]]).toEqual([about, request.head, [...request.body]]);
    const answer = await send(server.port, vector.request);
    expect(answer.head).toEqual(vector.response.head);
    expect(Buffer.from(answer.body).toString("hex")).toBe(Buffer.from(vector.response.body).toString("hex"));
  });

  it("states what the vectors show: the 36-byte entry, the file's ETag, the query's SHA-256", () => {
    if (WRITE) return;
    const range = readVector(readFileSync(path.join(VECTORS, "file-range.txt"), "utf8"));
    expect([...range.response.body]).toEqual([...FILE.subarray(36, 72)]);
    expect(range.response.head).toContain(`etag: "${ETAG}"`);
    const query = readVector(readFileSync(path.join(VECTORS, "query.txt"), "utf8"));
    expect([...query.response.body]).toEqual([...sha256(query.request.body)]);
  });

  it("is what the document shows: each vector file is linked from it", () => {
    const document = readFileSync(path.join(VECTORS, "..", "..", "..", "..", "docs", "private-sync", "common", "binary-routes.md"), "utf8");
    for (const name of Object.keys(REQUESTS)) expect(document).toContain(`vectors/binary-routes/${name}`);
  });
});
