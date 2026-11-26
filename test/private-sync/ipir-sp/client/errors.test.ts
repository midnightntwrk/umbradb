import { describe, expect, it, vi } from "vitest";
import {
  type IpirClientExports,
  instantiateIpirClient,
  IpirClientError,
  masksBytes,
  requestBytes,
  responseBytes,
} from "../../../../src/private-sync/ipir-sp/client/index.js";
import { fromHex, rowCells, scriptedRandom, tableVectors, vectorFile, wasmBytes } from "./vectors.js";

/**
 * What the client refuses: each a clear error that leaves the instance usable, never a trap. Checked through this
 * layer and, under it, on the module's exports themselves, where a handle that was freed, never made or of another
 * kind is refused by the module and not read as memory. A request's state is freed by its first decode, whatever the
 * outcome, so each refused decode below uses a request of its own.
 */

const narrow = (): ReturnType<typeof tableVectors>[number] => tableVectors().find((t) => t.cols === 2048 && t.rows === 2048)!;
const other = (): ReturnType<typeof tableVectors>[number] => tableVectors().find((t) => t.cols === 2048 && t.rows === 8192)!;

describe("the layer's refusals leave the instance usable", () => {
  it("a shape, masks, a row, an answer and a state that do not fit", async () => {
    const random = scriptedRandom();
    const ipir = await instantiateIpirClient(wasmBytes(), { random: random.source });
    const t = narrow();
    const masks = vectorFile(t.masks);
    expect(() => ipir.client({ rows: 1000, cols: 2048, masks })).toThrow(
      new IpirClientError("a table's rows must be a multiple of 2048 from 2048 to 32768, got 1000"),
    );
    expect(() => ipir.client({ rows: 2048, cols: 2048, masks: masks.subarray(1) })).toThrow(
      new IpirClientError("the masks of a 2048 × 2048 table are 14884 bytes, got 14883"),
    );
    // Masks of the same length from another setup: the module refuses them.
    expect(() => ipir.client({ rows: 2048, cols: 2048, masks: vectorFile(other().masks) })).toThrow(
      /^cannot open the IPIR\+SP table: these masks are not those of a 2048 × 2048 table of this profile/,
    );
    const client = ipir.client({ rows: 2048, cols: 2048, masks });
    // The message gives the table's rows, never the row asked for.
    for (const row of [-1, 2048, 4095, 123_456, 1.5, Number.NaN]) {
      expect(() => client.request(row)).toThrow(new IpirClientError("the row asked for is outside a table of 2048 rows"));
    }
    const read = t.reads[0]!;
    const answer = vectorFile(read.answer);
    const refused = client.request(read.row);
    expect(() => client.decode(refused.state, answer.subarray(1))).toThrow(
      new IpirClientError("an answer from this table is 5700 bytes, got 5699"),
    );
    // A refused decode frees the state too.
    expect(refused.state.freed).toBe(true);
    expect(() => client.decode(refused.state, answer)).toThrow(new IpirClientError("this request state was freed"));
    // The answer of another setup, of the same length (a table of 8,192 rows and 2,048 columns).
    const foreign = vectorFile(other().reads[0]!.answer);
    expect(foreign.length).toBe(answer.length);
    const forForeign = client.request(read.row);
    expect(() => client.decode(forForeign.state, foreign)).toThrow(
      /^cannot decode the IPIR\+SP answer: this answer is not bound to this request/,
    );
    expect(forForeign.state.freed).toBe(true);
    // The answer to another request of this table.
    expect(() => client.decode(client.request(read.row).state, vectorFile(t.reads[1]!.answer))).toThrow(
      /^cannot decode the IPIR\+SP answer: this answer is not bound to this request/,
    );
    // A state made elsewhere.
    expect(() => client.decode({ freed: false, free() {} }, answer)).toThrow(
      new IpirClientError("this request state was not made by this table client"),
    );
    random.next(fromHex(read.randomness));
    const { state } = client.request(read.row);
    expect(client.decode(state, answer)).toEqual(rowCells(2048, 2048, read.row));
    // A decoded state is freed: it does not decode again, and freeing it again does nothing.
    expect(state.freed).toBe(true);
    state.free();
    expect(() => client.decode(state, answer)).toThrow(new IpirClientError("this request state was freed"));
    // After every refusal the instance still makes and decodes requests.
    const again = client.request(read.row);
    expect(again.bytes.length).toBe(requestBytes(2048));
    // Freeing the table frees its states.
    client.free();
    client.free();
    expect(again.state.freed).toBe(true);
    expect(() => client.request(0)).toThrow(new IpirClientError("this IPIR+SP table client was freed"));
    expect(() => client.decode(again.state, answer)).toThrow(new IpirClientError("this IPIR+SP table client was freed"));
    again.state.free();
    const fresh = ipir.client({ rows: 2048, cols: 2048, masks });
    random.next(fromHex(read.randomness));
    const last = fresh.request(read.row);
    expect(fresh.decode(last.state, answer)).toEqual(rowCells(2048, 2048, read.row));
  });

  it("once a table is open, a random source that gives nothing, or the same bytes twice, fails the request and not the instance", async () => {
    let mode: "zero" | "same" | "fresh" = "fresh";
    const stream = scriptedRandom();
    const ipir = await instantiateIpirClient(wasmBytes(), {
      random: (target) => {
        if (mode === "zero") return; // writes nothing: the module zeroed the buffer
        if (mode === "same") target.fill(7);
        else stream.source(target);
      },
    });
    const t = narrow();
    const client = ipir.client({ rows: 2048, cols: 2048, masks: vectorFile(t.masks) });
    mode = "zero";
    expect(() => client.request(1)).toThrow(
      /^cannot make an IPIR\+SP request: IPIR\+SP: invalid parameters: OS entropy unavailable$/,
    );
    mode = "same";
    expect(client.request(1).bytes.length).toBe(requestBytes(2048));
    expect(() => client.request(1)).toThrow(/OS entropy unavailable/);
    mode = "fresh";
    const read = t.reads[2]!;
    stream.next(fromHex(read.randomness));
    const { state } = client.request(read.row);
    expect(client.decode(state, vectorFile(read.answer))).toEqual(rowCells(2048, 2048, read.row));
  });

  it("a random source that gives nothing, or the same bytes twice, from the start: opening a table is refused, the instance stays usable", async () => {
    let mode: "zero" | "same" | "fresh" = "zero";
    const stream = scriptedRandom();
    const ipir = await instantiateIpirClient(wasmBytes(), {
      random: (target) => {
        if (mode === "zero") return; // writes nothing: the module zeroed the buffer
        if (mode === "same") target.fill(7);
        else stream.source(target);
      },
    });
    const t = narrow();
    const masks = vectorFile(t.masks);
    const refusal = new IpirClientError(
      "cannot open the IPIR+SP table: the host's random source (env.fill_random) wrote nothing, or gave the same " +
        "bytes twice: no table was opened",
    );
    expect(() => ipir.client({ rows: 2048, cols: 2048, masks })).toThrow(refusal);
    mode = "same";
    expect(() => ipir.client({ rows: 2048, cols: 2048, masks })).toThrow(refusal);
    // No trap: the same instance opens the table once its source works.
    mode = "fresh";
    const client = ipir.client({ rows: 2048, cols: 2048, masks });
    const read = t.reads[1]!;
    stream.next(fromHex(read.randomness));
    const { state } = client.request(read.row);
    expect(client.decode(state, vectorFile(read.answer))).toEqual(rowCells(2048, 2048, read.row));
  });

  it("a trap while decoding frees the state in the layer and leaves the instance refusing every later call", async () => {
    // The module's decode made to trap, as a panic would: the real exports with decode replaced.
    const real = WebAssembly.instantiate.bind(WebAssembly);
    const spy = vi.spyOn(WebAssembly, "instantiate").mockImplementation((async (
      module: WebAssembly.Module,
      imports?: WebAssembly.Imports,
    ) => {
      const instance = await real(module, imports);
      const exports = {
        ...instance.exports,
        decode: () => {
          throw new WebAssembly.RuntimeError("unreachable");
        },
      };
      return { exports } as unknown as WebAssembly.Instance;
    }) as typeof WebAssembly.instantiate);
    try {
      const random = scriptedRandom();
      const ipir = await instantiateIpirClient(wasmBytes(), { random: random.source });
      const t = narrow();
      const client = ipir.client({ rows: 2048, cols: 2048, masks: vectorFile(t.masks) });
      const { state } = client.request(0);
      expect(() => client.decode(state, vectorFile(t.reads[0]!.answer))).toThrow(
        "the IPIR+SP client's WebAssembly failed (unreachable); make a new instance",
      );
      expect(state.freed).toBe(true);
      expect(() => client.request(0)).toThrow(/can no longer be used: an earlier call failed \(unreachable\)/);
    } finally {
      spy.mockRestore();
    }
  });

  it("a random source that throws leaves the instance refusing every later call", async () => {
    let fail = false;
    const stream = scriptedRandom();
    const ipir = await instantiateIpirClient(wasmBytes(), {
      random: (target) => {
        if (fail) throw new Error("no entropy here");
        stream.source(target);
      },
    });
    const client = ipir.client({ rows: 2048, cols: 2048, masks: vectorFile(narrow().masks) });
    fail = true;
    expect(() => client.request(0)).toThrow(
      "the IPIR+SP client's WebAssembly failed (no entropy here); make a new instance",
    );
    fail = false;
    expect(() => client.request(0)).toThrow(
      "this IPIR+SP client can no longer be used: an earlier call failed (no entropy here)",
    );
    expect(() => ipir.sizes(2048, 2048)).toThrow(/can no longer be used/);
    // Something thrown that is not an Error is named as it is.
    const other = await instantiateIpirClient(wasmBytes(), {
      random: (target) => {
        if (fail) throw "no entropy either";
        stream.source(target);
      },
    });
    const otherClient = other.client({ rows: 2048, cols: 2048, masks: vectorFile(narrow().masks) });
    fail = true;
    expect(() => otherClient.request(0)).toThrow(
      "the IPIR+SP client's WebAssembly failed (no entropy either); make a new instance",
    );
    fail = false;
    // A new instance works.
    const next = await instantiateIpirClient(wasmBytes(), { random: stream.source });
    expect(next.client({ rows: 2048, cols: 2048, masks: vectorFile(narrow().masks) }).request(0).bytes.length).toBe(
      requestBytes(2048),
    );
  });
});

/** The module's exports, on an instance of the test's own, with a random source the test steers. */
async function rawModule(): Promise<{
  w: IpirClientExports;
  random: ReturnType<typeof scriptedRandom>;
  error: () => string;
  put: (bytes: Uint8Array) => number;
}> {
  const random = scriptedRandom("raw");
  let w: IpirClientExports | undefined;
  const { instance } = await WebAssembly.instantiate(Uint8Array.from(wasmBytes()), {
    env: { fill_random: (ptr: number, len: number) => random.source(new Uint8Array(w!.memory.buffer, ptr, len)) },
  });
  w = instance.exports as unknown as IpirClientExports;
  const exports = w;
  return {
    w: exports,
    random,
    error: () => new TextDecoder().decode(new Uint8Array(exports.memory.buffer, exports.error_ptr(), exports.error_len())),
    put: (bytes) => {
      const at = exports.alloc(bytes.length) >>> 0;
      new Uint8Array(exports.memory.buffer).set(bytes, at);
      return at;
    },
  };
}

describe("the module's exports refuse what does not fit, with a message and without a trap", () => {
  it("lengths, buffers, rows, handles, answers", async () => {
    const { w, random, error, put } = await rawModule();
    const t = narrow();
    const masks = vectorFile(t.masks);
    const read = t.reads[0]!;

    expect(w.request_bytes(1000)).toBe(0);
    expect(error()).toBe("a table's rows must be a multiple of 2048 from 2048 to 32768, got 1000");
    expect(w.masks_bytes(0)).toBe(0);
    expect(error()).toBe("a table's columns must be a multiple of 2048 from 2048 to 524288, got 0");
    expect(w.response_bytes(3000)).toBe(0);
    expect(error()).toBe("a table's columns must be a multiple of 2048 from 2048 to 524288, got 3000");

    const m = put(masks);
    expect(w.client_new(2048, 2048, m, masks.length - 1)).toBe(0);
    expect(error()).toBe("the masks of a 2048 × 2048 table are 14884 bytes, got 14883");
    const outside = w.memory.buffer.byteLength - 10;
    expect(w.client_new(2048, 2048, outside, masks.length)).toBe(0);
    expect(error()).toBe(`the masks: 14884 bytes at ${outside} are not inside the module's memory`);
    expect(w.client_new(2048, 2048, 0, masks.length)).toBe(0);
    expect(error()).toBe("the masks: 14884 bytes at 0 are not inside the module's memory");
    expect(w.client_new(2048, 1000, m, masks.length)).toBe(0);
    expect(error()).toBe("a table's columns must be a multiple of 2048 from 2048 to 524288, got 1000");
    const client = w.client_new(2048, 2048, m, masks.length);
    expect(client).not.toBe(0);

    const len = requestBytes(2048);
    const out = w.alloc(len) >>> 0;
    expect(w.request_new(999, 0, out, len)).toBe(0);
    expect(error()).toBe("no client 999: it was freed, or never made");
    for (const outsideRow of [2048, 4095, 2 ** 32 - 1]) {
      expect(w.request_new(client, outsideRow, out, len)).toBe(0);
      expect(error()).toBe("the row asked for is outside a table of 2048 rows");
    }
    expect(w.request_new(client, 0, out, len - 1)).toBe(0);
    expect(error()).toBe(`a request to a table of 2048 rows is ${len} bytes, the buffer is ${len - 1}`);
    expect(w.request_new(client, 0, w.memory.buffer.byteLength - 4, len)).toBe(0);
    expect(error()).toMatch(/^the request's buffer: 40228 bytes at \d+ are not inside the module's memory$/);
    random.next(fromHex(read.randomness));
    const state = w.request_new(client, read.row, out, len);
    expect(state).not.toBe(0);
    expect(state).not.toBe(client);

    const answer = vectorFile(read.answer);
    const a = put(answer);
    const rowLen = 2 * 2048;
    const row = w.alloc(rowLen) >>> 0;
    const cells = () => new Uint16Array(w.memory.buffer.slice(row, row + rowLen));

    // Each refusal leaves the state as it was: the answer to another request, an answer of another length, a buffer
    // of another length or outside the memory, handles of the wrong kind or of another client.
    const otherAnswer = vectorFile(t.reads[1]!.answer);
    const o = put(otherAnswer);
    expect(w.decode(client, state, o, otherAnswer.length, row, rowLen)).toBe(-1);
    expect(error()).toMatch(/^this answer is not bound to this request/);
    expect(w.decode(client, state, a, answer.length - 1, row, rowLen)).toBe(-1);
    expect(error()).toBe(`an answer from a table of 2048 columns is ${responseBytes(2048)} bytes, got ${answer.length - 1}`);
    expect(w.decode(client, state, a, answer.length, row, rowLen - 2)).toBe(-1);
    expect(error()).toBe(`a row of a table of 2048 columns is ${rowLen} bytes, the buffer is ${rowLen - 2}`);
    expect(w.decode(client, state, a, answer.length, w.memory.buffer.byteLength - 2, rowLen)).toBe(-1);
    expect(error()).toMatch(/^the row's buffer: 4096 bytes at \d+ are not inside the module's memory$/);
    expect(w.decode(client, client, a, answer.length, row, rowLen)).toBe(-1);
    expect(error()).toBe(`no request state ${client}: it was freed, or never made`);
    expect(w.decode(state, state, a, answer.length, row, rowLen)).toBe(-1);
    expect(error()).toBe(`no client ${state}: it was freed, or never made`);
    const second = w.client_new(2048, 2048, m, masks.length);
    expect(w.decode(second, state, a, answer.length, row, rowLen)).toBe(-1);
    expect(error()).toBe(`request state ${state} was made by client ${client}, not client ${second}`);

    // The state still decodes its own answer, and that decode frees it.
    expect(w.decode(client, state, a, answer.length, row, rowLen)).toBe(0);
    expect(cells()).toEqual(rowCells(2048, 2048, read.row));
    expect(w.decode(client, state, a, answer.length, row, rowLen)).toBe(-1);
    expect(error()).toBe(`no request state ${state}: it was freed, or never made`);
    // Freeing a handle that is gone is ignored.
    w.request_free(state);
    w.request_free(state);

    // The same randomness twice in a row is refused (the module's freshness check), without a trap.
    const other = t.reads[2]!;
    random.next(fromHex(other.randomness));
    const first = w.request_new(second, other.row, out, len);
    expect(first).not.toBe(0);
    random.next(fromHex(other.randomness));
    expect(w.request_new(second, other.row, out, len)).toBe(0);
    expect(error()).toBe("IPIR+SP: invalid parameters: OS entropy unavailable");
    // After every refusal the instance still makes a request and decodes its answer.
    const otherAnswerBytes = vectorFile(other.answer);
    const oa = put(otherAnswerBytes);
    expect(w.decode(second, first, oa, otherAnswerBytes.length, row, rowLen)).toBe(0);
    expect(cells()).toEqual(rowCells(2048, 2048, other.row));
    // Freeing a client frees its request states; unknown handles are ignored when freed.
    const pending = w.request_new(second, 5, out, len);
    expect(pending).toBeGreaterThan(first);
    w.client_free(second);
    expect(w.decode(second, pending, a, answer.length, row, rowLen)).toBe(-1);
    expect(error()).toBe(`no client ${second}: it was freed, or never made`);
    w.client_free(second);
    w.request_free(pending);
    expect(w.alloc(2 ** 32 - 1)).toBe(0);
    expect(error()).toBe(`cannot reserve ${2 ** 32 - 1} bytes`);
    w.dealloc(0, 10);
    for (const [ptr, size] of [
      [out, len],
      [row, rowLen],
      [a, answer.length],
      [o, otherAnswer.length],
      [oa, otherAnswerBytes.length],
      [m, masks.length],
    ] as const) {
      w.dealloc(ptr, size);
    }
    w.client_free(client);
    expect(masks.length).toBe(masksBytes(2048));
  });
});

/**
 * Where the module lets its memory be read, a request's secret can be found in it: 2,048 coefficients, each stored as
 * a 64-bit word, from the profile's Gaussian (at most 65 in absolute value) modulo 2^54, so each word is at most 65
 * or at least 2^54 − 65, about half of them the latter and few of them zero. The search counts windows of 2,048 such
 * words with at least 1,536 non-zero and 512 of the latter, a window apart from the last one found; nothing else in
 * the module's memory has had that shape, and memory erased to zeros beside a secret does not hide it. It finds the
 * secret while its state lives and nothing once the state is decoded or freed.
 */
function secretsInMemory(memory: WebAssembly.Memory): number {
  const words = new BigUint64Array(memory.buffer);
  const q = 1n << 54n;
  const n = words.length;
  const window = 2048;
  // Running counts: words in the range, non-zero words in it, and words of the negative half.
  const inRange = new Int32Array(n + 1);
  const nonZero = new Int32Array(n + 1);
  const negative = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const word = words[i]!;
    const isNegative = word >= q - 65n && word < q;
    const isSmall = word <= 65n;
    inRange[i + 1] = inRange[i]! + (isNegative || isSmall ? 1 : 0);
    nonZero[i + 1] = nonZero[i]! + (isNegative || (isSmall && word !== 0n) ? 1 : 0);
    negative[i + 1] = negative[i]! + (isNegative ? 1 : 0);
  }
  let found = 0;
  for (let i = 0; i + window <= n; ) {
    const count = (sums: Int32Array): number => sums[i + window]! - sums[i]!;
    if (count(inRange) === window && count(nonZero) >= 1536 && count(negative) >= 512) {
      found++;
      i += window;
    } else i++;
  }
  return found;
}

describe("a request's secret is erased from the module's memory once its state is decoded or freed", () => {
  it("found while the state lives, gone after a decode, after request_free and after client_free", async () => {
    const { w, random, put } = await rawModule();
    const t = narrow();
    const masks = vectorFile(t.masks);
    const m = put(masks);
    const client = w.client_new(2048, 2048, m, masks.length);
    expect(secretsInMemory(w.memory)).toBe(0);
    const len = requestBytes(2048);
    const out = w.alloc(len) >>> 0;
    const rowLen = 2 * 2048;
    const row = w.alloc(rowLen) >>> 0;

    const read = t.reads[0]!;
    random.next(fromHex(read.randomness));
    const decoded = w.request_new(client, read.row, out, len);
    expect(secretsInMemory(w.memory)).toBe(1);
    const answer = vectorFile(read.answer);
    const a = put(answer);
    expect(w.decode(client, decoded, a, answer.length, row, rowLen)).toBe(0);
    expect(secretsInMemory(w.memory)).toBe(0);

    const freed = w.request_new(client, 1, out, len);
    const kept = w.request_new(client, 2, out, len);
    const third = w.request_new(client, 3, out, len);
    expect(secretsInMemory(w.memory)).toBe(3);
    w.request_free(freed);
    expect(secretsInMemory(w.memory)).toBe(2);
    w.client_free(client);
    expect(secretsInMemory(w.memory)).toBe(0);
    expect(third).toBeGreaterThan(kept);
  });
});
