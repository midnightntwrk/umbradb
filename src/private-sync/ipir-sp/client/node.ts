/**
 * The IPIR+SP client in Node: reads the committed WebAssembly (`native/ipir-sp/wasm/ipir-sp-client.wasm`) and makes an
 * instance only of bytes with the expected SHA-256: by default the one compiled into the layer
 * ({@link IPIR_CLIENT_WASM_SHA256}), never one read from beside the file; another file is read only with its own
 * digest. A browser page fetches the bytes itself and calls `instantiateIpirClient`, which checks the same digest; it
 * never imports this file.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  instantiateIpirClient,
  IPIR_CLIENT_WASM_SHA256,
  IpirClientError,
  type IpirClient,
  type RandomSource,
} from "./client.js";

/** The committed WebAssembly. */
export const IPIR_CLIENT_WASM_PATH = fileURLToPath(
  new URL("../../../../native/ipir-sp/wasm/ipir-sp-client.wasm", import.meta.url),
);

/** Where the WebAssembly is read from and what it must hash to. */
export interface IpirClientFile {
  /** The WebAssembly; by default the committed one. */
  readonly path?: string;
  /** Its SHA-256 in lower-case hex; by default {@link IPIR_CLIENT_WASM_SHA256}. The check cannot be skipped. */
  readonly sha256?: string;
}

/** Reads the WebAssembly and returns its bytes, after checking their SHA-256. */
export function readIpirClientWasm(file: IpirClientFile = {}): Uint8Array {
  const path = file.path ?? IPIR_CLIENT_WASM_PATH;
  const expected = file.sha256 ?? IPIR_CLIENT_WASM_SHA256;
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
  const sha256 = options.sha256 ?? IPIR_CLIENT_WASM_SHA256;
  return instantiateIpirClient(bytes, options.random === undefined ? { sha256 } : { sha256, random: options.random });
}
