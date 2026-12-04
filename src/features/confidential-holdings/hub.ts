/**
 * The hub: the registered sources and the open sessions. A session holds an account of some source for each
 * credential it opened with, in memory only, so a restart closes every session. Its token is kept by its SHA-256.
 */

import { createHash, randomBytes } from "node:crypto";
import type { ReadHandle } from "../../db/api.js";
import { type AnyHoldingsSource, type Holding, HoldingsRefusal } from "./source.js";

const SOURCE_NAME = /^[a-z0-9][a-z0-9-]*$/;

export interface HubLimits {
  readonly maxSessions: number;
  /** A session unused this long closes. */
  readonly idleSeconds: number;
  readonly maxCredentials: number;
}

/** One credential of a session request. */
export interface CredentialEntry {
  readonly source: string;
  readonly credential: unknown;
}

export interface OpenedSession {
  readonly token: string;
  readonly expiresAt: Date;
}

/** A holding with the source that read it. */
export type SourcedHolding = Holding & { readonly source: string };

interface Session {
  readonly accounts: readonly { readonly source: AnyHoldingsSource; readonly account: unknown }[];
  expiresAt: number;
}

const keyOf = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

export class HoldingsHub {
  readonly #sources = new Map<string, AnyHoldingsSource>();
  readonly #sessions = new Map<string, Session>();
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
    const accounts: Session["accounts"][number][] = [];
    for (const [index, entry] of entries.entries()) {
      const source = this.#sources.get(entry.source);
      if (source === undefined) throw new HoldingsRefusal("invalid-argument", "unknown-source", `credential ${index}: no source ${entry.source}`);
      const credential = source.parseCredential(entry.credential);
      // Names the index and source only: the credential is a secret.
      if (credential === null) throw new HoldingsRefusal("invalid-argument", "invalid-credential", `credential ${index} is not a ${source.name} credential`);
      accounts.push({ source, account: await source.open(credential, read, height) });
    }
    this.#sweep();
    if (this.#sessions.size >= this.limits.maxSessions) throw new HoldingsRefusal("resource-exhausted", "sessions-full", "no more sessions are open");
    const token = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + this.limits.idleSeconds * 1000;
    this.#sessions.set(keyOf(token), { accounts, expiresAt });
    return { token, expiresAt: new Date(expiresAt) };
  }

  /** The session's holdings at `height`, of one source or all; using a session keeps it open. */
  async holdings(token: string, read: ReadHandle, height: bigint, source?: string): Promise<SourcedHolding[]> {
    const session = this.#live(token);
    session.expiresAt = this.now() + this.limits.idleSeconds * 1000;
    const out: SourcedHolding[] = [];
    for (const { source: s, account } of session.accounts) {
      if (source !== undefined && s.name !== source) continue;
      for (const holding of await s.holdings(account, read, height)) out.push({ ...holding, source: s.name });
    }
    return out;
  }

  /** Closes the session; false when it was not open. */
  close(token: string): boolean {
    this.#sweep();
    return this.#sessions.delete(keyOf(token));
  }

  get size(): number {
    return this.#sessions.size;
  }

  #live(token: string): Session {
    const key = keyOf(token);
    const session = this.#sessions.get(key);
    if (session === undefined || session.expiresAt <= this.now()) {
      this.#sessions.delete(key);
      throw new HoldingsRefusal("not-found", "unknown-session", "the session is not open: open another");
    }
    return session;
  }

  #sweep(): void {
    const now = this.now();
    for (const [key, session] of this.#sessions) if (session.expiresAt <= now) this.#sessions.delete(key);
  }
}
