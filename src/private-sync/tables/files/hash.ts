/**
 * The content hash of a public file: SHA-256 of its bytes, lower-case hex. A state of the hash is kept where a file's
 * bytes never change and copied to be finished over the rest (`Hash.copy()`), so a block costs a hash of its new bytes
 * only. Node.js cannot write a hash state out, so after a start the state is rebuilt by hashing the file from disk
 * once, which also checks it against its record. The file's `etag` hashes the content hash with the file's identity
 * (`./etag.ts`).
 */

import { createHash, type Hash } from "node:crypto";
import type { OpenFile } from "./io.js";

/** Counts the bytes hashed, so a test or a measurement sees what a block costs. */
export interface HashMeter {
  hashed(bytes: number): void;
}

/** The most bytes read from disk at once to hash a file. */
const HASH_READ_BYTES = 4 * 1024 * 1024;

/** An incremental SHA-256 that can be copied, and finished on a copy so it can still be continued. */
export class Sha256 {
  readonly #hash: Hash;
  readonly #meter: HashMeter | undefined;

  private constructor(hash: Hash, meter: HashMeter | undefined) {
    this.#hash = hash;
    this.#meter = meter;
  }

  /** The state of no bytes. */
  static empty(meter?: HashMeter): Sha256 {
    return new Sha256(createHash("sha256"), meter);
  }

  /** Adds `bytes`; returns this state. */
  update(bytes: Uint8Array): this {
    this.#hash.update(bytes);
    this.#meter?.hashed(bytes.byteLength);
    return this;
  }

  /** An independent state equal to this one. */
  copy(): Sha256 {
    return new Sha256(this.#hash.copy(), this.#meter);
  }

  /** The digest of the bytes so far, lower-case hex; this state can still be continued. */
  hex(): string {
    return this.#hash.copy().digest("hex");
  }
}

/** SHA-256 of `bytes`, lower-case hex. */
export const sha256Hex = (bytes: Uint8Array, meter?: HashMeter): string => Sha256.empty(meter).update(bytes).hex();

/** `state` continued over bytes `start` to `end` of `file`, read from disk in parts. */
export async function hashFileRange(state: Sha256, file: OpenFile, start: number, end: number): Promise<Sha256> {
  for (let at = start; at < end; ) {
    const length = Math.min(HASH_READ_BYTES, end - at);
    state.update(await file.read(at, length));
    at += length;
  }
  return state;
}
