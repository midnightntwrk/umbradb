/**
 * The coins a Passport account's inbox describes, for its X25519 secret. Whether each is held is the chain's to say:
 * its commitment was output to the account and its nullifier not yet spent.
 */

import { coinCommitment, coinNullifier, type ShieldedCoin } from "./coin.js";
import { openInboxEntry } from "./inbox.js";
import type { PassportState } from "./state.js";

export interface InboxCoin extends ShieldedCoin {
  /** The first inbox index that describes it. */
  readonly index: bigint;
  readonly commitment: Uint8Array;
  readonly nullifier: Uint8Array;
}

/** What earlier walks opened, by entry: entries never change, so a reader keeps this between reads. */
export type OpenedEntries = Map<string, ShieldedCoin | null>;

/**
 * The distinct coins the entries any of these secrets opens describe, by index; each entry is tried with the secrets
 * in order. `opened` saves opening an entry twice, so keep it only while the secrets stay the same. A coin re-sealed
 * after a key rotation appears once.
 */
export function inboxCoins(state: PassportState, secrets: readonly Uint8Array[], contract: Uint8Array, opened: OpenedEntries = new Map()): InboxCoin[] {
  const out = new Map<string, InboxCoin>();
  for (const [index, entry] of [...state.inbox].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const key = Buffer.from(entry).toString("hex");
    let coin = opened.get(key);
    if (coin === undefined) {
      coin = null;
      for (const secret of secrets) {
        coin = openInboxEntry(secret, entry);
        if (coin !== null) break;
      }
      opened.set(key, coin);
    }
    if (coin === null) continue;
    const commitment = coinCommitment(coin, contract);
    const id = Buffer.from(commitment).toString("hex");
    if (!out.has(id)) out.set(id, { ...coin, index, commitment, nullifier: coinNullifier(coin, contract) });
  }
  return [...out.values()];
}
