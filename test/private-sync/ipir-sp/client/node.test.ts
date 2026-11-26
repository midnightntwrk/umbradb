import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { IpirClientError } from "../../../../src/private-sync/ipir-sp/client/index.js";
import {
  committedIpirClientDigest,
  IPIR_CLIENT_DIGEST_PATH,
  IPIR_CLIENT_WASM_PATH,
  loadIpirClient,
  readIpirClientWasm,
} from "../../../../src/private-sync/ipir-sp/client/node.js";
import { fromHex, rowCells, scriptedRandom, sha256, tableVectors, vectorFile, WASM_PATH, wasmBytes } from "./vectors.js";

/** In Node the committed WebAssembly is read, checked against its committed SHA-256, and loaded. */

const scratch = mkdtempSync(path.join(tmpdir(), "ipir-sp-client-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the committed WebAssembly and its digest", () => {
  it("the committed digest is the file's SHA-256", () => {
    expect(IPIR_CLIENT_WASM_PATH).toBe(WASM_PATH);
    expect(IPIR_CLIENT_DIGEST_PATH).toBe(`${WASM_PATH}.sha256`);
    expect(committedIpirClientDigest()).toBe(sha256(wasmBytes()));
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

  it("refuses a file whose digest is not the expected one, and a digest file without a digest", async () => {
    const changed = path.join(scratch, "changed.wasm");
    const bytes = wasmBytes();
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    writeFileSync(changed, bytes);
    expect(() => readIpirClientWasm({ path: changed })).toThrow(
      new IpirClientError(
        `the IPIR+SP client's WebAssembly ${changed} has SHA-256 ${sha256(bytes)}, not ${committedIpirClientDigest()}`,
      ),
    );
    await expect(loadIpirClient({ path: changed })).rejects.toThrow(IpirClientError);
    // With its own digest it is read (and then refused by the compiler, which is not this check's business).
    expect(readIpirClientWasm({ path: changed, sha256: sha256(bytes) })).toEqual(bytes);
    const empty = path.join(scratch, "empty.sha256");
    writeFileSync(empty, "not a digest\n");
    expect(() => committedIpirClientDigest(empty)).toThrow(new IpirClientError(`${empty} holds no SHA-256`));
    const bare = path.join(scratch, "bare.sha256");
    writeFileSync(bare, sha256(bytes));
    expect(committedIpirClientDigest(bare)).toBe(sha256(bytes));
  });
});
