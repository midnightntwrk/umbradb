/**
 * A holder's amounts in a confidential token, from the token's state and their scalar. The holder's account is the
 * one whose stored encryption key is s·G.
 */

import {
  CREDIT_MEMO_DOMAIN,
  DEFAULT_SEARCH_BOUND,
  decryptMemo,
  decryptToPoint,
  discreteLog,
  ESCROW_OWNER_MEMO_DOMAIN,
  publicKeyOf,
} from "./decrypt.js";
import { createHash, type Hash } from "node:crypto";
import { equals, GENERATOR, multiply, type Point } from "./jubjub.js";
import type { CftState, Ciphertext, MemoCiphertext } from "./state.js";

/** The most memo sums tried as candidates, so a list grown by spam cannot make a read slow. */
const MAX_MEMO_CANDIDATES = 256;

export interface HoldingsOptions {
  /** The discrete-log search covers [0, searchBound); 2^32 by default. */
  readonly searchBound?: bigint;
  /** Amounts the caller saw before, tried first: a balance often has not changed since. */
  readonly spendableHints?: Iterable<bigint>;
  readonly pendingHints?: Iterable<bigint>;
}

/** An amount, or null when it is past the search's bound. */
export type Amount = bigint | null;

export interface CftHoldings {
  /** The holder's account id, 32 bytes as lowercase hex. */
  readonly account: string;
  /** `_balances`: what the holder can spend. */
  readonly spendable: Amount;
  /** `_pending`: credits not yet swept into the balance. */
  readonly pending: Amount;
  /** The remaining allowances the holder escrowed for spenders, still theirs until spent. */
  readonly escrowed: Amount;
  /** The credit memos that decrypt under the key, newest first. */
  readonly credits: readonly bigint[];
  /** spendable + pending + escrowed, counting an unknown part as 0. */
  readonly total: bigint;
  /** Whether every part is known, so `total` is exact rather than a lower bound. */
  readonly exact: boolean;
}

/** The account whose encryption key is s·G, or null when none registered it. */
export const accountOf = (state: CftState, scalar: bigint): string | null => accountWithKey(state, publicKeyOf(scalar));

function accountWithKey(state: CftState, pk: Point): string | null {
  for (const [account, key] of state.encryptionKeys) if (equals(key, pk)) return account;
  return null;
}

/** Sums of the newest k memos, for k = 0, 1, …: the pending amount when every credit since the last sweep has its memo. */
function newestSums(credits: readonly bigint[]): bigint[] {
  const sums = [0n];
  for (const credit of credits.slice(0, MAX_MEMO_CANDIDATES)) sums.push((sums.at(-1) as bigint) + credit);
  return sums;
}

/** Sums of the oldest memos: the spendable amount of an account that never spent, once swept. */
function oldestSums(credits: readonly bigint[]): bigint[] {
  const sums = [0n];
  for (const credit of [...credits].reverse().slice(0, MAX_MEMO_CANDIDATES)) sums.push((sums.at(-1) as bigint) + credit);
  return sums;
}

/** The holder's amounts, or null when the key is not registered with the token. */
export function holdingsOf(state: CftState, scalar: bigint, options: HoldingsOptions = {}): CftHoldings | null {
  const account = accountOf(state, scalar);
  if (account === null) return null;
  const credits = (state.memos.get(account) ?? [])
    .map((memo) => decryptMemo(memo, scalar, CREDIT_MEMO_DOMAIN))
    .filter((value): value is bigint => value !== null);
  return holdingsWith(state, scalar, account, credits, options);
}

function holdingsWith(state: CftState, scalar: bigint, account: string, credits: bigint[], options: HoldingsOptions): CftHoldings {
  const bound = options.searchBound ?? DEFAULT_SEARCH_BOUND;
  const read = (ct: Ciphertext | undefined, hints: Iterable<bigint>, sums: bigint[]): Amount =>
    ct === undefined ? 0n : discreteLog(decryptToPoint(ct, scalar), { candidates: [...hints, ...sums], bound });
  const pending = read(state.pending.get(account), options.pendingHints ?? [], newestSums(credits));
  const spendable = read(state.balances.get(account), options.spendableHints ?? [], oldestSums(credits));

  let escrowed: Amount = 0n;
  for (const entry of state.escrow.get(account)?.values() ?? []) {
    const remaining = decryptMemo(entry.ownerMemo, scalar, ESCROW_OWNER_MEMO_DOMAIN);
    // The memo is checked against the owner's ciphertext, which the contract proves.
    const proven = remaining !== null && equals(decryptToPoint(entry.ownerCt, scalar), multiply(GENERATOR, remaining));
    if (!proven) {
      escrowed = null;
      break;
    }
    escrowed += remaining;
  }

  const parts = [spendable, pending, escrowed];
  return {
    account,
    spendable,
    pending,
    escrowed,
    credits,
    total: parts.reduce<bigint>((sum, part) => sum + (part ?? 0n), 0n),
    exact: parts.every((part) => part !== null),
  };
}

const updatePoint = (hash: Hash, p: Point): Hash => hash.update(`${p.X.toString(16)}:${p.Y.toString(16)}:${p.Z.toString(16)};`);
const updateCiphertext = (hash: Hash, ct: Ciphertext | undefined): Hash =>
  ct === undefined ? hash.update("-;") : updatePoint(updatePoint(hash, ct.c1), ct.c2);
const updateMemo = (hash: Hash, memo: MemoCiphertext): Hash => updatePoint(hash, memo.ephemeralPk).update(`${memo.ct.toString(16)};`);
const memoKey = (memo: MemoCiphertext): string => updateMemo(createHash("sha256"), memo).digest("base64");

/** A hash of everything {@link holdingsOf} reads for the account: equal hashes give equal holdings. */
function fingerprintOf(state: CftState, account: string): string {
  const hash = createHash("sha256").update(`${account};`);
  updatePoint(hash, state.encryptionKeys.get(account) as Point);
  updateCiphertext(hash, state.balances.get(account));
  updateCiphertext(hash, state.pending.get(account));
  for (const memo of state.memos.get(account) ?? []) updateMemo(hash, memo);
  hash.update("|");
  for (const [spender, entry] of state.escrow.get(account) ?? []) {
    updateCiphertext(hash.update(`${spender};`), entry.ownerCt);
    updateMemo(hash, entry.ownerMemo);
  }
  return hash.digest("base64");
}

/**
 * One holder read across states, redoing only what changed: the account is looked up once, an account whose
 * ciphertexts are unchanged is not decrypted again, and only memos not seen before are. It keeps hashes, not states.
 */
export class CftHolder {
  readonly #scalar: bigint;
  readonly #publicKey: Point;
  readonly #searchBound: bigint | undefined;
  #account: string | null = null;
  #last: { readonly fingerprint: string; readonly holdings: CftHoldings } | null = null;
  #spendable: bigint | null;
  #pending: bigint | null;
  /** The last read's credit memos, by {@link memoKey}, with what each decrypted to. */
  #memos = new Map<string, bigint | null>();

  /** `spendable` and `pending` are amounts known from before, such as a dropped holder's, tried first. */
  constructor(scalar: bigint, options: Pick<HoldingsOptions, "searchBound"> & { spendable?: bigint | null; pending?: bigint | null } = {}) {
    this.#scalar = scalar;
    this.#publicKey = publicKeyOf(scalar);
    this.#searchBound = options.searchBound;
    this.#spendable = options.spendable ?? null;
    this.#pending = options.pending ?? null;
  }

  /** The spendable amount last found, kept when a later read is past the search; tried first at the next read. */
  get spendable(): bigint | null {
    return this.#spendable;
  }

  /** The pending amount last found, as {@link spendable}. */
  get pending(): bigint | null {
    return this.#pending;
  }

  /** As {@link holdingsOf}, with the amounts last read as hints. */
  read(state: CftState): CftHoldings | null {
    const account = this.#accountIn(state);
    if (account === null) return null;
    const fingerprint = fingerprintOf(state, account);
    if (this.#last?.fingerprint === fingerprint) return this.#last.holdings;

    const memos = new Map<string, bigint | null>();
    const credits: bigint[] = [];
    for (const memo of state.memos.get(account) ?? []) {
      const key = memoKey(memo);
      const value = this.#memos.has(key) ? (this.#memos.get(key) as bigint | null) : decryptMemo(memo, this.#scalar, CREDIT_MEMO_DOMAIN);
      memos.set(key, value);
      if (value !== null) credits.push(value);
    }
    this.#memos = memos;
    const hint = (value: bigint | null) => (value === null ? [] : [value]);
    const holdings = holdingsWith(state, this.#scalar, account, credits, {
      searchBound: this.#searchBound,
      spendableHints: hint(this.#spendable),
      pendingHints: hint(this.#pending),
    });
    this.#spendable = holdings.spendable ?? this.#spendable;
    this.#pending = holdings.pending ?? this.#pending;
    this.#last = { fingerprint, holdings };
    return holdings;
  }

  #accountIn(state: CftState): string | null {
    const known = this.#account === null ? undefined : state.encryptionKeys.get(this.#account);
    if (known !== undefined && equals(known, this.#publicKey)) return this.#account;
    this.#account = accountWithKey(state, this.#publicKey);
    return this.#account;
  }
}
