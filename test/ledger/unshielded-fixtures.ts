import type * as v9 from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import type { ParsedTransaction, TransactionResult, UnshieldedChange } from "../../src/ledger/types.js";
import { type ContractFixture, emitCall, FAILING_PROGRAM, hex, type Ledger, NETWORK_ID, type RawPackage, T0 } from "./adapter-fixtures.js";

// Transactions with unshielded offers and claims for the adapter's unshielded tests, built and signed with the
// vendored packages' published API, never through the adapters under test. What each one does to the ledger's set of
// unspent outputs is read from the ledger's own state after it applied (`LedgerState.utxo.utxos`), which is what the
// adapters' extraction is compared with.

/** What the package verifies a signature with. */
type Verifying = v9.SignatureVerifyingKey;

/** A signing key with its verifying key and its address, as the package gives them. */
export interface Wallet {
  /** Each key is a hex string under ledger 8 and `{ tag, value }` under ledger 9: taken and given back as it is. */
  readonly signingKey: v9.SigningKey;
  readonly verifyingKey: Verifying;
  /** The address of the key: 32 bytes as hexadecimal. */
  readonly address: string;
}

/** A new wallet with a random key. */
export function wallet(raw: RawPackage): Wallet {
  const signingKey = raw.sampleSigningKey();
  const verifyingKey = raw.signatureVerifyingKey(signingKey);
  return { signingKey, verifyingKey, address: raw.addressFromKey(verifyingKey) };
}

/** NIGHT's token type as the packages write it. */
export const NIGHT_HEX = "00".repeat(32);

/** Another unshielded token type, which no rule ties to a supply while balancing is off. */
export const OTHER_TOKEN_HEX = "5c".repeat(32);

/** A claim of `value` of the block rewards `owner` is owed, signed by it, as a transaction's bytes. */
export function claimTransaction(raw: RawPackage, owner: Wallet, value: bigint, nonce: string): Uint8Array {
  const claim = raw.ClaimRewardsTransaction.new(NETWORK_ID, value, owner.verifyingKey, nonce, "Reward");
  const signed = claim.addSignature(raw.signData(owner.signingKey, claim.dataToSign));
  return raw.Transaction.fromRewards(signed).serialize();
}

/** An output of the ledger's set that a spend names, with the wallet that signs for it. */
export interface Spend {
  readonly utxo: v9.Utxo;
  readonly by: Wallet;
}

/** What one intent's unshielded offers hold: each a list of spends and a list of outputs. */
export interface IntentOffers {
  readonly guaranteed?: { readonly spends: readonly Spend[]; readonly outputs: readonly v9.UtxoOutput[] };
  readonly fallible?: { readonly spends: readonly Spend[]; readonly outputs: readonly v9.UtxoOutput[] };
  /** A call of `emit` on this contract whose fallible transcript fails, so the intent's segment fails. */
  readonly failingCallOn?: ContractFixture;
}

const spendOf = ({ utxo, by }: Spend): v9.UtxoSpend => ({
  value: utxo.value,
  owner: by.verifyingKey,
  type: utxo.type,
  intentHash: utxo.intentHash,
  outputNo: utxo.outputNo,
});

/**
 * A proof-erased transaction whose intent at each segment of `intents` holds the offers given, each spend signed by
 * its wallet over the intent's signature data for that segment.
 */
export function offersTransaction(raw: RawPackage, ledger: Ledger, intents: ReadonlyMap<number, IntentOffers>): Uint8Array {
  const built = new Map<number, v9.Intent<v9.SignatureEnabled, v9.PreProof, v9.PreBinding>>();
  for (const [segment, offers] of intents) {
    let intent = raw.Intent.new(new Date(T0 + 600_000));
    if (offers.failingCallOn !== undefined) intent = intent.addCall(emitCall(raw, offers.failingCallOn, undefined, FAILING_PROGRAM));
    for (const which of ["guaranteed", "fallible"] as const) {
      const offer = offers[which];
      if (offer === undefined) continue;
      const unsigned = raw.UnshieldedOffer.new(offer.spends.map(spendOf), [...offer.outputs], []);
      if (which === "guaranteed") intent.guaranteedUnshieldedOffer = unsigned;
      else intent.fallibleUnshieldedOffer = unsigned;
    }
    // Every signature is over the intent with all its offers set, for the intent's own segment.
    const data = intent.signatureData(segment);
    for (const which of ["guaranteed", "fallible"] as const) {
      const offer = offers[which];
      if (offer === undefined || offer.spends.length === 0) continue;
      const signatures = offer.spends.map(({ by }) => {
        const signature = raw.signData(by.signingKey, data);
        // Ledger 8 takes the bare signature, ledger 9 its `SignatureEnabled`.
        return (ledger === "v8" ? signature : new raw.SignatureEnabled(signature)) as v9.SignatureEnabled;
      });
      if (which === "guaranteed") intent.guaranteedUnshieldedOffer = intent.guaranteedUnshieldedOffer!.addSignatures(signatures);
      else intent.fallibleUnshieldedOffer = intent.fallibleUnshieldedOffer!.addSignatures(signatures);
    }
    built.set(segment, intent);
  }
  const first = [...built.values()][0]!;
  const unproven = raw.Transaction.fromParts(NETWORK_ID, undefined, undefined, first);
  unproven.intents = built;
  return unproven.eraseProofs().serialize();
}

/** An output as one text: its intent hash, output number, owner, token type and value. */
export const utxoText = (utxo: { intentHash: string; outputNo: number; owner: string; type: string; value: bigint }): string =>
  `${utxo.intentHash}:${utxo.outputNo}:${utxo.owner}:${utxo.type}:${utxo.value}`;

/** A change's output as {@link utxoText} writes the ledger's. */
export const changeText = (change: UnshieldedChange): string =>
  `${hex(change.intentHash)}:${change.outputNo}:${hex(change.owner)}:${hex(change.tokenType)}:${change.value}`;

/** The ledger's set of unspent outputs in `state`, each as {@link utxoText}, sorted. */
export function ledgerSet(state: v9.LedgerState): string[] {
  const utxo = state.utxo;
  try {
    return [...utxo.utxos].map(utxoText).sort();
  } finally {
    (utxo as unknown as { free(): void }).free();
  }
}

/**
 * The set after a block, from the set before it and what the adapter gave of the block: each transaction's changes in
 * order, taken when the part that holds it applied (an offer's change when its segment succeeded, a claim's when the
 * transaction's outcome is `success`). A spend of an output the set does not hold, and an output it holds already,
 * throw: the ledger accepted the block, so the changes would be wrong.
 */
export function setAfter(before: readonly string[], parsed: readonly ParsedTransaction[], results: readonly TransactionResult[]): string[] {
  const set = new Set(before);
  parsed.forEach((transaction, index) => {
    const result = results[index]!;
    if (!Array.isArray(transaction.unshielded)) throw new Error(`transaction ${index}'s changes were not read`);
    for (const change of transaction.unshielded as readonly UnshieldedChange[]) {
      const applies =
        change.source === "claim"
          ? result.outcome === "success"
          : result.segments.some((segment) => segment.segment === change.segment && segment.success);
      if (!applies) continue;
      const text = changeText(change);
      if (change.kind === "spent") {
        if (!set.delete(text)) throw new Error(`transaction ${index} spends ${text}, which the set does not hold`);
      } else {
        if (set.has(text)) throw new Error(`transaction ${index} creates ${text}, which the set holds already`);
        set.add(text);
      }
    }
  });
  return [...set].sort();
}

/** The totals of a set as the ledger keeps them: its size and the sum of its NIGHT values. */
export function totalsOf(set: readonly string[]): { count: bigint; night: bigint } {
  let night = 0n;
  for (const text of set) {
    const [, , , type, value] = text.split(":") as [string, string, string, string, string];
    if (type === NIGHT_HEX) night += BigInt(value);
  }
  return { count: BigInt(set.length), night };
}
