/**
 * The IPIR+SP client in Node: reads the committed WebAssembly (`native/ipir-sp/wasm/ipir-sp-client.wasm`) and its
 * SHA-256 (`ipir-sp-client.wasm.sha256` beside it), and makes an instance only of bytes with that digest. A browser
 * page fetches the bytes itself and calls `instantiateIpirClient` with the digest; it never imports this file.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { instantiateIpirClient, IpirClientError, type IpirClient, type RandomSource } from "./client.js";

/** The committed WebAssembly. */
export const IPIR_CLIENT_WASM_PATH = fileURLToPath(
  new URL("../../../../native/ipir-sp/wasm/ipir-sp-client.wasm", import.meta.url),
);

/** The committed SHA-256 of the WebAssembly. */
export const IPIR_CLIENT_DIGEST_PATH = `${IPIR_CLIENT_WASM_PATH}.sha256`;

/** The digest recorded in a `.sha256` file (`<hex>  <name>`), as lower-case hex. */
export function committedIpirClientDigest(path: string = IPIR_CLIENT_DIGEST_PATH): string {
  const match = /^([0-9a-f]{64})(?:\s|$)/.exec(readFileSync(path, "utf8"));
  if (match === null) throw new IpirClientError(`${path} holds no SHA-256`);
  return match[1]!;
}

/** Where the WebAssembly is read from and what it must hash to. */
export interface IpirClientFile {
  /** The WebAssembly; by default the committed one. */
  readonly path?: string;
  /** Its SHA-256 in lower-case hex; by default the committed digest. */
  readonly sha256?: string;
}

/** Reads the WebAssembly and returns its bytes, after checking their SHA-256. */
export function readIpirClientWasm(file: IpirClientFile = {}): Uint8Array {
  const path = file.path ?? IPIR_CLIENT_WASM_PATH;
  const expected = file.sha256 ?? committedIpirClientDigest();
  const bytes = new Uint8Array(readFileSync(path));
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== expected) {
    throw new IpirClientError(`the IPIR+SP client's WebAssembly ${path} has SHA-256 ${digest}, not ${expected}`);
  }
  return bytes;
}

/** Reads the WebAssembly, checks its digest and makes an instance of it. */
export async function loadIpirClient(options: IpirClientFile & { readonly random?: RandomSource } = {}): Promise<IpirClient> {
  const bytes = readIpirClientWasm(options);
  return instantiateIpirClient(bytes, options.random === undefined ? {} : { random: options.random });
}
