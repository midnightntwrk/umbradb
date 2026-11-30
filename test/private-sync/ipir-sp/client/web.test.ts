import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  instantiateIpirClient,
  IPIR_CLIENT_FUNCTIONS,
  IPIR_CLIENT_TOOLCHAIN_EXPORTS,
  IPIR_CLIENT_WASM_SHA256,
  IpirClientError,
  responseBytes,
} from "../../../../src/private-sync/ipir-sp/client/index.js";
import { fromHex, rowCells, scriptedRandom, sha256, tableVectors, vectorFile, wasmBytes } from "./vectors.js";

/**
 * The layer's shared part runs on web APIs alone: it compiles and instantiates the bytes it is given
 * (`WebAssembly.compile`, `WebAssembly.instantiate`), checks their digest with `crypto.subtle`, draws randomness from
 * `crypto.getRandomValues`, and reads nothing from a file system. Only `node.ts` reads the file.
 */

const SHARED = ["client.ts", "sizes.ts", "index.ts", "wasm-digest.ts"].map((name) => ({
  name,
  text: readFileSync(new URL(`../../../../src/private-sync/ipir-sp/client/${name}`, import.meta.url), "utf8"),
}));

/** What only Node (or another server runtime) has. */
const NODE_ONLY = [
  /\bfrom\s+["']node:/,
  /\bimport\s*\(\s*["']node:/,
  /\brequire\s*\(/,
  /\bprocess\./,
  /\bBuffer\b/,
  /\b__dirname\b/,
  /\b__filename\b/,
  /\bfrom\s+["'](?:fs|path|crypto|url|os|worker_threads)["']/,
];

describe("the client's shared part uses web APIs only", () => {
  it("imports nothing of Node and touches no Node global", () => {
    for (const { name, text } of SHARED) {
      for (const pattern of NODE_ONLY) expect(text, `${name} matches ${pattern}`).not.toMatch(pattern);
    }
    // The entry does not export the Node part.
    expect(SHARED.find((f) => f.name === "index.ts")!.text).not.toMatch(/["']\.\/node\.js["']/);
  });

  it("the check sees what it looks for (negative control)", () => {
    const flagged = [
      'import { readFileSync } from "node:fs";',
      'const fs = await import("node:fs");',
      "const x = require('fs');",
      "process.env.X",
      "Buffer.from(bytes)",
      'import { join } from "path";',
    ];
    for (const line of flagged) expect(NODE_ONLY.some((p) => p.test(line)), line).toBe(true);
  });

  it("instantiates the bytes with WebAssembly.instantiate and decodes an answer", async () => {
    const bytes = wasmBytes();
    const digest = sha256(bytes);
    const random = scriptedRandom();
    // An ArrayBuffer, as `fetch(...).arrayBuffer()` gives it, checked against the digest compiled into the layer.
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    expect(digest).toBe(IPIR_CLIENT_WASM_SHA256);
    const ipir = await instantiateIpirClient(buffer, { random: random.source });
    const table = tableVectors()[0]!;
    const read = table.reads[2]!;
    const client = ipir.client({ rows: table.rows, cols: table.cols, masks: vectorFile(table.masks) });
    random.next(fromHex(read.randomness));
    const { bytes: request, state } = client.request(read.row);
    expect(sha256(request)).toBe(read.requestSha256);
    expect(client.responseBytes).toBe(responseBytes(table.cols));
    expect(client.decode(state, vectorFile(read.answer))).toEqual(rowCells(table.rows, table.cols, read.row));
  });

  it("refuses to start without crypto.getRandomValues when no source is given", async () => {
    vi.stubGlobal("crypto", {});
    try {
      await expect(instantiateIpirClient(wasmBytes())).rejects.toThrow(
        new IpirClientError("the IPIR+SP client needs crypto.getRandomValues, which this platform does not provide"),
      );
    } finally {
      vi.unstubAllGlobals();
    }
    expect(typeof globalThis.crypto.getRandomValues).toBe("function");
  });

  it("refuses to check the digest without crypto.subtle, and says how to load without it", async () => {
    vi.stubGlobal("crypto", { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });
    try {
      await expect(instantiateIpirClient(wasmBytes())).rejects.toThrow(
        new IpirClientError(
          "the IPIR+SP client checks its WebAssembly's SHA-256 with crypto.subtle, which this platform does not " +
            "provide (a page not served over HTTPS); check the bytes another way and pass sha256: false",
        ),
      );
      expect((await instantiateIpirClient(wasmBytes(), { sha256: false })).sizes(2048, 2048).requestBytes).toBe(40_228);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // The platform's source cannot be seeded: this checks that it is used and gives a request, not its bytes.
  it("uses crypto.getRandomValues by default", async () => {
    const ipir = await instantiateIpirClient(wasmBytes());
    const table = tableVectors()[0]!;
    const client = ipir.client({ rows: table.rows, cols: table.cols, masks: vectorFile(table.masks) });
    expect(client.request(0).bytes.length).toBe(client.requestBytes);
  });

  it("checks the compiled-in digest by default, and a digest given in upper case", async () => {
    const bytes = wasmBytes();
    const changed = Uint8Array.from(bytes);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
    await expect(instantiateIpirClient(changed)).rejects.toThrow(
      new IpirClientError(`the IPIR+SP client's WebAssembly has SHA-256 ${sha256(changed)}, not ${IPIR_CLIENT_WASM_SHA256}`),
    );
    const upper = await instantiateIpirClient(bytes, { sha256: sha256(bytes).toUpperCase() });
    expect(upper.sizes(2048, 2048).responseBytes).toBe(5700);
  });

  it("refuses bytes of another digest, a compiled module without sha256: false, and a module of other imports or exports", async () => {
    const bytes = wasmBytes();
    await expect(instantiateIpirClient(bytes, { sha256: "00".repeat(32) })).rejects.toThrow(
      new IpirClientError(`the IPIR+SP client's WebAssembly has SHA-256 ${sha256(bytes)}, not ${"00".repeat(32)}`),
    );
    const module = await WebAssembly.compile(Uint8Array.from(bytes));
    const onModule = new IpirClientError(
      "a digest is checked on the WebAssembly's bytes, not on a compiled module: check its bytes and pass sha256: false",
    );
    await expect(instantiateIpirClient(module)).rejects.toThrow(onModule);
    await expect(instantiateIpirClient(module, { sha256: sha256(bytes) })).rejects.toThrow(onModule);
    // A compiled module whose bytes the caller checked is taken as it is, with sha256: false.
    expect((await instantiateIpirClient(module, { sha256: false })).sizes(2048, 2048).responseBytes).toBe(5700);
    // The smallest modules: one importing another function, one exporting nothing.
    const importing = Uint8Array.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x02, 0x0b, 0x01, 0x03, 0x65,
      0x6e, 0x76, 0x03, 0x6e, 0x6f, 0x77, 0x00, 0x00,
    ]);
    await expect(instantiateIpirClient(importing, { sha256: false })).rejects.toThrow(
      new IpirClientError("the IPIR+SP client's WebAssembly must import only env.fill_random; it imports: env.now (function)"),
    );
    const empty = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    await expect(instantiateIpirClient(empty, { sha256: false })).rejects.toThrow(
      new IpirClientError("the IPIR+SP client's WebAssembly must import only env.fill_random; it imports: "),
    );
    const fillOnly = Uint8Array.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x06, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x00, 0x02, 0x13, 0x01,
      0x03, 0x65, 0x6e, 0x76, 0x0b, 0x66, 0x69, 0x6c, 0x6c, 0x5f, 0x72, 0x61, 0x6e, 0x64, 0x6f, 0x6d, 0x00, 0x00,
    ]);
    await expect(instantiateIpirClient(fillOnly.buffer, { sha256: false })).rejects.toThrow(
      /^the IPIR\+SP client's WebAssembly does not export memory, alloc, dealloc, /,
    );
  });

  it("knows every export of the committed module, and refuses a module that exports anything else", async () => {
    const module = await WebAssembly.compile(Uint8Array.from(wasmBytes()));
    const names = WebAssembly.Module.exports(module).map((e) => e.name).sort();
    expect(names).toEqual(
      ["memory", ...IPIR_CLIENT_FUNCTIONS, ...IPIR_CLIENT_TOOLCHAIN_EXPORTS].sort(),
    );
    const real = WebAssembly.Module.exports.bind(WebAssembly.Module);
    const spy = vi
      .spyOn(WebAssembly.Module, "exports")
      .mockImplementation((m) => [...real(m), { name: "secret_of", kind: "function" }]);
    try {
      await expect(instantiateIpirClient(wasmBytes())).rejects.toThrow(
        new IpirClientError("the IPIR+SP client's WebAssembly exports what this client does not know: secret_of"),
      );
    } finally {
      spy.mockRestore();
    }
    expect((await instantiateIpirClient(wasmBytes())).sizes(2048, 2048).masksBytes).toBe(14_884);
  });
});
