import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  instantiateIpirClient,
  IpirClientError,
  responseBytes,
} from "../../../../src/private-sync/ipir-sp/client/index.js";
import { fromHex, rowCells, scriptedRandom, sha256, tableVectors, vectorFile, wasmBytes } from "./vectors.js";

/**
 * The layer's shared part runs on web APIs alone: it compiles and instantiates the bytes it is given
 * (`WebAssembly.compile`, `WebAssembly.instantiate`), checks their digest with `crypto.subtle`, draws randomness from
 * `crypto.getRandomValues`, and reads nothing from a file system. Only `node.ts` reads the file.
 */

const SHARED = ["client.ts", "sizes.ts", "index.ts"].map((name) => ({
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
    // An ArrayBuffer, as `fetch(...).arrayBuffer()` gives it, and the digest a page would carry.
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const ipir = await instantiateIpirClient(buffer, { sha256: digest.toUpperCase(), random: random.source });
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

  it("uses crypto.getRandomValues by default", async () => {
    const ipir = await instantiateIpirClient(wasmBytes());
    const table = tableVectors()[0]!;
    const client = ipir.client({ rows: table.rows, cols: table.cols, masks: vectorFile(table.masks) });
    expect(client.request(0).bytes.length).toBe(client.requestBytes);
  });

  it("refuses bytes of another digest, a digest on a compiled module, and a module of other imports or exports", async () => {
    const bytes = wasmBytes();
    await expect(instantiateIpirClient(bytes, { sha256: "00".repeat(32) })).rejects.toThrow(
      new IpirClientError(`the IPIR+SP client's WebAssembly has SHA-256 ${sha256(bytes)}, not ${"00".repeat(32)}`),
    );
    const module = await WebAssembly.compile(Uint8Array.from(bytes));
    await expect(instantiateIpirClient(module, { sha256: sha256(bytes) })).rejects.toThrow(
      new IpirClientError("a digest is checked on the WebAssembly's bytes, not on a compiled module"),
    );
    // A compiled module whose digest the caller checked is taken as it is.
    expect((await instantiateIpirClient(module)).sizes(2048, 2048).responseBytes).toBe(5700);
    // The smallest modules: one importing another function, one exporting nothing.
    const importing = Uint8Array.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x02, 0x0b, 0x01, 0x03, 0x65,
      0x6e, 0x76, 0x03, 0x6e, 0x6f, 0x77, 0x00, 0x00,
    ]);
    await expect(instantiateIpirClient(importing)).rejects.toThrow(
      new IpirClientError("the IPIR+SP client's WebAssembly must import only env.fill_random; it imports: env.now (function)"),
    );
    const empty = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    await expect(instantiateIpirClient(empty)).rejects.toThrow(
      new IpirClientError("the IPIR+SP client's WebAssembly must import only env.fill_random; it imports: "),
    );
    const fillOnly = Uint8Array.from([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x06, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x00, 0x02, 0x13, 0x01,
      0x03, 0x65, 0x6e, 0x76, 0x0b, 0x66, 0x69, 0x6c, 0x6c, 0x5f, 0x72, 0x61, 0x6e, 0x64, 0x6f, 0x6d, 0x00, 0x00,
    ]);
    await expect(instantiateIpirClient(fillOnly.buffer)).rejects.toThrow(
      /^the IPIR\+SP client's WebAssembly does not export memory, alloc, dealloc, /,
    );
  });
});
