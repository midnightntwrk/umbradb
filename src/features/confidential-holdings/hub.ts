/**
 * The hub: the registered sources and the open sessions. A session stays open until it is closed: it keeps, for each
 * credential it opened with, the account its source opened. Each account's cache is kept apart and dropped when it is
 * unused for `cacheIdleSeconds` or more than `maxCachedAccounts` are kept; a client never sees that. Sessions live in
 * memory for now, so a restart closes them. A token is kept by its SHA-256.
 */

import { createHash, randomBytes } from "node:crypto";
import type { ReadHandle } from "../../db/api.js";
import { type AnyHoldingsSource, type Holding, HoldingsRefusal } from "./source.js";

const SOURCE_NAME = /^[a-z0-9][a-z0-9-]*$/;

export interface HubLimits {
  readonly maxSessions: number;
  readonly maxCredentials: number;
  /** An account's cache unused this long is dropped. */
  readonly cacheIdleSeconds: number;
  /** The most accounts whose cache is kept; past it, the least recently used is dropped. */
  readonly maxCachedAccounts: number;
}

/** One credential of a session request. */
export interface CredentialEntry {
  readonly source: string;
  readonly credential: unknown;
}

export interface OpenedSession {
  readonly token: string;
}

/** A holding with the source that read it. */
export type SourcedHolding = Holding & { readonly source: string };

/** An account of a session, with its cache while it is kept. */
interface Entry {
  readonly source: AnyHoldingsSource;
  account: unknown;
  cache: unknown | undefined;
}

const keyOf = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

export class HoldingsHub {
  readonly #sources = new Map<string, AnyHoldingsSource>();
  readonly #sessions = new Map<string, readonly Entry[]>();
  /** The entries whose cache is kept, least recently used first, with when each was last used. */
  readonly #cached = new Map<Entry, number>();
  #closed = false;

  constructor(
    readonly limits: HubLimits,
    readonly now: () => number = Date.now,
  ) {}

  /** Adds a source; only from a module's `on-start-api`, before the first request closes the registry. */
  register(source: AnyHoldingsSource): void {
    if (this.#closed) throw new Error(`the holdings source ${source.name} registers after the first request`);
    if (!SOURCE_NAME.test(source.name)) throw new Error(`a holdings source's name is lowercase letters, digits and hyphens, not ${JSON.stringify(source.name)}`);
    if (this.#sources.has(source.name)) throw new Error(`the holdings source ${source.name} is registered twice`);
    this.#sources.set(source.name, source);
  }

  /** The registered sources' names. */
  sources(): string[] {
    this.#closed = true;
    return [...this.#sources.keys()];
  }

  /** Opens a session for `entries`, each opened by its source at `height`. */
  async open(entries: readonly CredentialEntry[], read: ReadHandle, height: bigint): Promise<OpenedSession> {
    this.#closed = true;
    if (entries.length === 0 || entries.length > this.limits.maxCredentials) {
      throw new HoldingsRefusal("invalid-argument", "credential-count", `a session takes 1 to ${this.limits.maxCredentials} credentials`);
    }
    const opened: Entry[] = [];
    for (const [index, entry] of entries.entries()) {
      const source = this.#sources.get(entry.source);
      if (source === undefined) throw new HoldingsRefusal("invalid-argument", "unknown-source", `credential ${index}: no source ${entry.source}`);
      const credential = source.parseCredential(entry.credential);
      // Names the index and source only: the credential is a secret.
      if (credential === null) throw new HoldingsRefusal("invalid-argument", "invalid-credential", `credential ${index} is not a ${source.name} credential`);
      const { account, cache } = await source.open(credential, read, height);
      opened.push({ source, account, cache });
    }
    if (this.#sessions.size >= this.limits.maxSessions) throw new HoldingsRefusal("resource-exhausted", "sessions-full", "no more sessions are open");
    const token = randomBytes(32).toString("base64url");
    this.#sessions.set(keyOf(token), opened);
    for (const entry of opened) this.#touch(entry);
    this.#evict();
    return { token };
  }

  /** The session's holdings at `height`, of one source or all. */
  async holdings(token: string, read: ReadHandle, height: bigint, source?: string): Promise<SourcedHolding[]> {
    const session = this.#sessions.get(keyOf(token));
    if (session === undefined) throw new HoldingsRefusal("not-found", "unknown-session", "the session is not open: open another");
    const out: SourcedHolding[] = [];
    for (const entry of session) {
      if (source !== undefined && entry.source.name !== source) continue;
      const answer = await entry.source.holdings(entry.account, entry.cache, read, height);
      entry.account = answer.account;
      entry.cache = answer.cache;
      this.#touch(entry);
      for (const holding of answer.holdings) out.push({ ...holding, source: entry.source.name });
    }
    this.#evict();
    return out;
  }

  /** Closes the session; false when it was not open. */
  close(token: string): boolean {
    const key = keyOf(token);
    const session = this.#sessions.get(key);
    if (session === undefined) return false;
    for (const entry of session) this.#cached.delete(entry);
    return this.#sessions.delete(key);
  }

  get size(): number {
    return this.#sessions.size;
  }

  /** How many accounts' caches are kept. */
  get cachedAccounts(): number {
    return this.#cached.size;
  }

  #touch(entry: Entry): void {
    this.#cached.delete(entry);
    this.#cached.set(entry, this.now());
  }

  #evict(): void {
    const idleBefore = this.now() - this.limits.cacheIdleSeconds * 1000;
    for (const [entry, used] of this.#cached) {
      if (this.#cached.size <= this.limits.maxCachedAccounts && used > idleBefore) break;
      entry.cache = undefined;
      this.#cached.delete(entry);
    }
  }
}
