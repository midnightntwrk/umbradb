import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { IPIR_CLIENT_WASM_SHA256, IpirClientError } from "../../../../src/private-sync/ipir-sp/client/index.js";
import {
  IPIR_CLIENT_WASM_PATH,
  loadIpirClient,
  readIpirClientWasm,
} from "../../../../src/private-sync/ipir-sp/client/node.js";
import { fromHex, rowCells, scriptedRandom, sha256, tableVectors, vectorFile, WASM_PATH, wasmBytes } from "./vectors.js";

/**
 * In Node the committed WebAssembly is read and checked against the SHA-256 compiled into the layer, which is the
 * file's and the committed `.sha256`'s; the check cannot be skipped.
 */

const scratch = mkdtempSync(path.join(tmpdir(), "ipir-sp-client-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the committed WebAssembly and its digest", () => {
  it("the digest compiled into the layer is the file's SHA-256 and the committed .sha256's", () => {
    expect(IPIR_CLIENT_WASM_PATH).toBe(WASM_PATH);
    expect(IPIR_CLIENT_WASM_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256(wasmBytes())).toBe(IPIR_CLIENT_WASM_SHA256);
    expect(readFileSync(`${WASM_PATH}.sha256`, "utf8")).toBe(`${IPIR_CLIENT_WASM_SHA256}  ipir-sp-client.wasm\n`);
    expect(readIpirClientWasm()).toEqual(wasmBytes());
  });

  it("loads, makes a request and decodes its answer", async () => {
    const random = scriptedRandom();
    const ipir = await loadIpirClient({ random: random.source });
    const table = tableVectors()[2]!;
    const read = table.reads[0]!;
    const client = ipir.client({ rows: table.rows, cols: table.cols, masks: vectorFile(table.masks) });
    random.next(fromHex(read.randomness));
    const { state } = client.request(read.row);
    expect(client.decode(state, vectorFile(read.answer))).toEqual(rowCells(table.rows, table.cols, read.row));
    expect((await loadIpirClient()).sizes(2048, 2048).requestBytes).toBe(40_228);
  });

  it("refuses a file without the compiled-in digest, a .sha256 beside it changing nothing", async () => {
    const changed = path.join(scratch, "changed.wasm");
    const bytes = wasmBytes();
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    writeFileSync(changed, bytes);
    // A digest file beside the changed file, naming its digest: not read.
    writeFileSync(`${changed}.sha256`, `${sha256(bytes)}  changed.wasm\n`);
    expect(() => readIpirClientWasm({ path: changed })).toThrow(
      new IpirClientError(
        `the IPIR+SP client's WebAssembly ${changed} has SHA-256 ${sha256(bytes)}, not ${IPIR_CLIENT_WASM_SHA256}`,
      ),
    );
    await expect(loadIpirClient({ path: changed })).rejects.toThrow(IpirClientError);
    // With its own digest, given in code, it is read (and then refused by the compiler, which is not this check's
    // business).
    expect(readIpirClientWasm({ path: changed, sha256: sha256(bytes) })).toEqual(bytes);
  });
});
