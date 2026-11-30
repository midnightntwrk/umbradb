import { connect } from "node:net";

/**
 * HTTP/1.1 exchanges written as text, for the client documents' vectors: one request as a client sends it and the
 * answer UmbraDB's listener gives. Read and written by the vector tests of `./binary-routes.test.ts` and
 * `./call-vectors.test.ts`.
 *
 * Vector format: a `#` line saying what it shows; `REQUEST`, the request's head as sent (lines end with CRLF on the
 * wire), an empty line, `BODY <n>` and the body in hex, 36 bytes a line, or `BODY <n> text` and the body on one line
 * for a JSON body; `RESPONSE`, the same for the answer, its body after any chunked coding is undone.
 */

/** The headers a vector leaves out: they change with the time and the build. */
export const VARYING = new Set(["date", "x-umbra-version"]);

/** One side of an exchange: its head's lines (request or status line first) and its body. */
export interface Side {
  readonly head: readonly string[];
  readonly body: Uint8Array;
}

export interface Vector {
  readonly about: string;
  readonly request: Side;
  readonly response: Side;
}

const hexLines = (bytes: Uint8Array): string[] =>
  Array.from({ length: Math.ceil(bytes.byteLength / 36) }, (_, index) => Buffer.from(bytes.subarray(index * 36, (index + 1) * 36)).toString("hex"));

/** Whether `side`'s body is JSON in printable ASCII on one line, which a vector writes as text. */
const isJsonText = ({ head, body }: Side): boolean =>
  head.some((line) => /^content-type:\s*application\/json/i.test(line)) && body.every((byte) => byte >= 0x20 && byte < 0x7f);

/** `vector` as the text of a vector file. */
export function writeVector(vector: Vector): string {
  const side = (name: string, given: Side) => {
    const { head, body } = given;
    const written = isJsonText(given) ? [`BODY ${body.byteLength} text`, Buffer.from(body).toString("latin1")] : [`BODY ${body.byteLength}`, ...hexLines(body)];
    return [name, ...head, "", ...written];
  };
  return `${[`# ${vector.about}`, ...side("REQUEST", vector.request), ...side("RESPONSE", vector.response)].join("\n")}\n`;
}

/** The exchange of a vector file's text. */
export function readVector(text: string): Vector {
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
export async function send(port: number, request: Side): Promise<Side> {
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
