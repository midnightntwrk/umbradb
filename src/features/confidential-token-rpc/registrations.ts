/**
 * The registrations `confidential-token-rpc` holds: one per access token, in memory only, so a restart drops them all
 * and every holder registers again.
 */

import { createHash, randomBytes } from "node:crypto";

/** One registered holder: the EVM address MetaMask asks about, and their key for each contract they registered. */
export interface Registration {
  /** The EVM address, 20 bytes. */
  readonly evmAddress: Uint8Array;
  /** Contract address (0x-prefixed lowercase hex) to the key its kind parsed. Secrets: never in a log, an error or an answer. */
  readonly keys: ReadonlyMap<string, unknown>;
}

/** The store is full: `maxRegistrations` holders are registered. */
export class RegistrationsFull extends Error {
  override readonly name = "RegistrationsFull";
}

/** The SHA-256 of an access token: the store's key, so the tokens themselves are never kept. */
const keyOf = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

/** In-memory registrations, keyed by the hash of their access token. */
export class Registrations {
  readonly #byKey = new Map<string, Registration>();

  constructor(readonly maxRegistrations: number) {}

  get size(): number {
    return this.#byKey.size;
  }

  /** Stores `registration` and returns its new access token: 32 random bytes, base64url. */
  add(registration: Registration): string {
    if (this.#byKey.size >= this.maxRegistrations) throw new RegistrationsFull("the registration store is full");
    const token = randomBytes(32).toString("base64url");
    this.#byKey.set(keyOf(token), {
      evmAddress: Uint8Array.from(registration.evmAddress),
      keys: new Map(registration.keys),
    });
    return token;
  }

  /** The registration `token` was issued for, or undefined for a token this process did not issue. */
  get(token: string): Registration | undefined {
    return this.#byKey.get(keyOf(token));
  }
}
