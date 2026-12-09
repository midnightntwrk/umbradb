/**
 * Passport accounts (`account.compact`, spec_version 3), read from a contract's state: the account's fields
 * ({@link readPassportState}), the coins its inbox describes for its X25519 secret ({@link inboxCoins}), and the
 * commitment and nullifier that say on chain whether each is held. Plain TypeScript with no ledger package and nothing
 * of UmbraDB's.
 */

export { COMMITMENT_DOMAIN, coinCommitment, coinNullifier, NULLIFIER_DOMAIN, type ShieldedCoin } from "./coin.js";
export { type InboxCoin, inboxCoins, type OpenedEntries } from "./holdings.js";
export { ENTRY_SIZE, ENTRY_SUITE, ENTRY_VERSION, encKeyOf, INBOX_INFO, openInboxEntry, sealInboxEntry } from "./inbox.js";
export { PASSPORT_SPEC_VERSIONS, type PassportState, PassportStateError, readPassportState } from "./state.js";
