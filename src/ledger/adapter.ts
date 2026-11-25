/**
 * What the v8 and v9 adapters share: one implementation of {@link LedgerPackage} over a vendored ledger package's
 * published API and the node-store exports its patches add (`vendor/ledger/README.md`). It is refactored from 0.9.5's
 * replay decoder (`chain-archive-sync/tx-replay-decoder.ts`): a transaction's kind from its self-tag, the
 * deserialization with its markers, and the walk over its intents by segment.
 *
 * `./v8.ts` and `./v9.ts` give it their package and what differs between them: contract logs and the v8 → v9
 * conversion.
 *
 * **Parsing.** A transaction is parsed at most once per `Uint8Array`: the native object is kept in a `WeakMap`
 * under the very array it came from, and `parseTransaction`, `nativeTransaction` and `apply` all take it from there.
 * The markers `Transaction.deserialize` needs are read from the transaction's own tag
 * (`midnight:transaction[vN](S,P,B):`), so a proven chain transaction and a proof-erased test transaction parse alike;
 * the package checks the tag's version.
 *
 * A transaction's hash is SHA-256 over the package's own serialization of it, the ledger's definition for both kinds
 * (`midnight-ledger` `ledger/src/structure.rs` `Transaction::transaction_hash`, `SystemTransaction::transaction_hash`).
 * It is taken over the bytes the transaction was parsed from: the package's deserialization is canonical, so those
 * bytes are that serialization. This holds on every fixture and on the 290 transactions of preview's blocks 0 to
 * 10,000, and `core-block-parsed` checks each hash against the one its chain event carries. Serializing the
 * transaction again would read each of its nodes from the package's storage; a node it shares with a stored state
 * would come from the node store, which a parse at `on-parse`, with no database read open, cannot reach. The package's
 * `transactionHash()` exists only for proven, bound transactions, and agrees (`test/ledger/adapter-suite.ts`).
 *
 * **Applying a block, as the official indexer does** (`midnight-indexer`
 * `chain-indexer/src/domain/ledger_state.rs` `apply_transactions`, `failed_regular_transaction`;
 * `indexer-common/src/domain/ledger/ledger_state.rs` `apply_regular_transaction`, `apply_system_transaction`,
 * `finalize_apply_transactions`) and the node (`midnight-node` 2.1.0-rc.4 `ledger/src/ledger_8/api/ledger.rs` and
 * `ledger_9/api/ledger.rs` `apply_verified_transaction`, `apply_system_tx`, `apply_post_block_update`).
 * - a transaction the chain reports failed (its {@link ApplyInput.outcomes} entry is `failure`) failed at dispatch
 *   and left the node's state as it was: it is skipped — no well-formedness check, no cost, a `failure` whose segments
 *   all failed — and is not the first regular transaction to apply;
 * - a system transaction is applied at the block time and adds its cost, taken with the parameters before it applies
 *   (the patches' `systemTransactionCost`), to the block's fullness; one that fails cannot be replayed, so `apply`
 *   throws;
 * - a regular transaction must be well formed at the block time, or, while no regular transaction of the block has
 *   applied and `firstRegularAtParentTime` is set, at the parent block's timestamp + 12,000 ms; well-formedness checks
 *   no proof and does not enforce balancing (as the official indexer), but checks signatures and limits;
 * - a malformed transaction, one whose cost cannot be computed, and one the ledger fails are a `failure` whose
 *   segments all failed: the node's extrinsic fails and the state stays as it was, so nothing of it is kept and its
 *   cost is not counted;
 * - every other one is applied at the block time with the block's context (`tblock_err` 30 s, the parent's hash and
 *   time) and adds its stateless cost to the block's fullness;
 * - the costs add up as the ledger adds them, each dimension saturating at 2^64 − 1 (`SyntheticCost`'s `Add`);
 * - after the last, the node's post-block update runs (the patches' `postBlockUpdateExact`): that fullness — zero
 *   for a block that applied nothing — clamped to the block limits and normalized to them as `FixedPoint`s in the
 *   package, with no JavaScript number in between, so a block above its limits is clamped, not refused.
 *
 * **Results and events.**
 * - A success lists segment 0 and every fallible segment (the intents' and fallible offers' segments,
 *   `ledger/src/structure.rs` `fallible_segments`) as successful.
 * - A partial success gives the ledger's per-segment outcome. The package's `successfulSegments` maps a segment to
 *   `true` when it **failed** (`ledger-wasm/src/tx.rs`: `v.is_err()`), which this adapter inverts.
 * - A system transaction has no segments.
 * - Each ledger event other than a contract log becomes a {@link LedgerEvent}.
 * - Contract logs become {@link VmLog}s, numbered in emission order, where the version decodes them (v9); they are
 *   dropped where it does not (v8).
 */

import { createHash } from "node:crypto";
import { timed } from "../trace/worker-trace.js";
import type { LedgerRelease } from "./releases.js";
import type {
  AppliedBlock,
  ApplyInput,
  LedgerEvent,
  LedgerEventKind,
  LedgerName,
  LedgerPackage,
  LogEventType,
  LogItem,
  NodeBatch,
  NodeStore,
  ParsedTransaction,
  StateHandle,
  StateSummary,
  TransactionResult,
  VmLog,
  ZswapEvidence,
} from "./types.js";
import { ZSWAP_CIPHERTEXT_BYTES } from "./types.js";

/** A resource cost in the ledger's dimensions (`SyntheticCost`). */
export interface SyntheticCost {
  readTime: bigint;
  computeTime: bigint;
  blockUsage: bigint;
  bytesWritten: bigint;
  bytesChurned: bigint;
}

export interface RawParameters {
  serialize(): Uint8Array;
}

export interface RawEvent {
  readonly source: { readonly logicalSegment: number; readonly physicalSegment: number };
  readonly content: { readonly tag: string };
  serialize(): Uint8Array;
  toString(compact?: boolean): string;
}

export interface RawTransactionResult {
  readonly type: "success" | "partialSuccess" | "failure";
  readonly successfulSegments?: Map<number, boolean>;
  readonly events: RawEvent[];
}

export interface RawState {
  apply(transaction: object, context: object): [RawState, RawTransactionResult];
  applySystemTx(transaction: object, tblock: Date): [RawState, RawEvent[]];
  readonly parameters: RawParameters;
  toString(compact?: boolean): string;
}

export interface RawIntent {
  readonly actions: object[];
}

export interface RawTransaction {
  wellFormed(state: RawState, strictness: object, tblock: Date): object;
  cost(params: RawParameters, enforceTimeToDismiss?: boolean): SyntheticCost;
  serialize(): Uint8Array;
  readonly intents: Map<number, RawIntent> | undefined;
  readonly fallibleOffer: Map<number, unknown> | undefined;
}

export interface RawSystemTransaction {
  serialize(): Uint8Array;
}

export interface RawStrictness {
  enforceBalancing: boolean;
  verifyNativeProofs: boolean;
  verifyContractProofs: boolean;
}

export interface RawBlockContext {
  secondsSinceEpoch: bigint;
  secondsSinceEpochErr: number;
  parentBlockHash: string;
  lastBlockTime: bigint;
}

/** What the adapters use of a vendored ledger package: the members both versions have, structurally. */
export interface RawLedgerPackage {
  readonly LedgerState: { blank(networkId: string): RawState; deserialize(bytes: Uint8Array): RawState };
  readonly Transaction: {
    deserialize(markerS: Signature, markerP: Proof, markerB: Binding, bytes: Uint8Array): RawTransaction;
  };
  readonly SystemTransaction: { deserialize(bytes: Uint8Array): RawSystemTransaction };
  /** Its state parameter is the package's own class, which a construct signature cannot take structurally. */
  readonly TransactionContext: new (state: never, block: RawBlockContext) => object;
  readonly WellFormedStrictness: new () => RawStrictness;
  readonly ContractCall: Function;
  readonly ContractDeploy: Function;
  loadState(stateKey: Uint8Array, store: NodeStore): RawState;
  stateRoot(state: RawState): Uint8Array;
  stateKey(state: RawState): Uint8Array;
  flushNodes(): NodeBatch;
  persistKey(key: Uint8Array): void;
  releaseKey(key: Uint8Array): void;
  childRefs(children: Uint8Array): Uint8Array[];
  evictKeys(keys: Uint8Array[]): void;
  contractStateKey(state: RawState, address: Uint8Array): Uint8Array | null;
  contractZswapStateKey(state: RawState, address: Uint8Array): Uint8Array | null;
  /** The node's post-block update for a block whose transactions cost `fullness` in all. */
  postBlockUpdateExact(state: RawState, tblock: Date, fullness: SyntheticCost): RawState;
  /** A system transaction's cost, which the node adds to the block's fullness. */
  systemTransactionCost(transaction: RawSystemTransaction, params: RawParameters): SyntheticCost;
  /**
   * The six commitment-tree values of a state that `core_ledger_state.states` stores, as the official indexer reads
   * them.
   */
  stateTrees(state: RawState): StateSummary;
}

/** A contract log event's logged item as the package gives it (`loggedItem`), ledger v9. */
export interface RawLoggedItem {
  readonly version: number;
  readonly eventType: string;
  readonly data: unknown;
}

/** What a ledger version adds to the shared implementation. */
export interface AdapterSpec {
  readonly ledger: LedgerName;
  readonly release: LedgerRelease;
  readonly raw: RawLedgerPackage;
  readonly networkId: string;
  readonly decodeLogItem: (value: Uint8Array) => LogItem | null;
  /** The tagged serialization of a logged item's value; null where contract logs are not reported (v8). */
  readonly loggedValue: ((data: unknown) => Uint8Array) | null;
  readonly convertFromV8?: (v8StateKey: Uint8Array, store: NodeStore) => RawState;
}

type Signature = "signature" | "signature-erased";
type Proof = "proof" | "pre-proof" | "no-proof";
type Binding = "binding" | "pre-binding" | "no-binding";

type Native =
  | { readonly kind: "regular"; readonly transaction: RawTransaction }
  | { readonly kind: "system"; readonly transaction: RawSystemTransaction };

/** The parent block's timestamp + this: the second time a skewed first regular transaction is checked at. */
export const PARENT_TIME_BUMP_MS = 12_000n;

/** `tblock_err`, the error on the block time a transaction context allows, in seconds (the official indexer's). */
export const BLOCK_TIME_ERROR_SECONDS = 30;

const NO_COST: SyntheticCost = { readTime: 0n, computeTime: 0n, blockUsage: 0n, bytesWritten: 0n, bytesChurned: 0n };

/** The largest value of a cost's dimension (`u64`), where the ledger's sum of costs saturates. */
export const COST_MAX = 2n ** 64n - 1n;

const LOG_EVENT_TYPES: Readonly<Record<string, LogEventType>> = {
  "shielded-spend": "ShieldedSpend",
  "shielded-receive": "ShieldedReceive",
  "shielded-mint": "ShieldedMint",
  "shielded-burn": "ShieldedBurn",
  "unshielded-spend": "UnshieldedSpend",
  "unshielded-receive": "UnshieldedReceive",
  "unshielded-mint": "UnshieldedMint",
  "unshielded-burn": "UnshieldedBurn",
  paused: "Paused",
  unpaused: "Unpaused",
  misc: "Misc",
};

export type EventKind = LedgerEventKind | "contract-log";

/** The kinds of the events the package's JavaScript API describes, by the tag of their `content`. */
const KIND_BY_TAG: Readonly<Record<string, EventKind>> = {
  zswapInput: "zswap-input",
  zswapOutput: "zswap-output",
  contractLog: "contract-log",
  dustInitialUtxo: "dust-initial-utxo",
  dustGenerationDtimeUpdate: "dust-generation-dtime-update",
  dustSpendProcessed: "dust-spend-processed",
};

/**
 * The kinds of the others (`notYetSupportedEventType`), by the variant of `EventDetails` the event's own `Debug`
 * rendering names (`ledger/src/events.rs`).
 */
const KIND_BY_VARIANT: Readonly<Record<string, EventKind>> = {
  ZswapInput: "zswap-input",
  ZswapOutput: "zswap-output",
  ContractDeploy: "contract-deploy",
  ContractLog: "contract-log",
  ParamChange: "param-change",
  DustInitialUtxo: "dust-initial-utxo",
  DustGenerationDtimeUpdate: "dust-generation-dtime-update",
  DustSpendProcessed: "dust-spend-processed",
};

/** A zswap output's evidence kind, by the name the packages' patched event details give it (`preimageEvidenceKind`). */
const EVIDENCE_BY_KIND: Readonly<Record<string, ZswapEvidence>> = {
  ciphertext: "ciphertext",
  publicPreimage: "public",
  none: "none",
};

const hexText = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const bytesOf = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));
const sha256 = (bytes: Uint8Array): Uint8Array => Uint8Array.from(createHash("sha256").update(bytes).digest());

/** A name, or bytes the package gives as a string when they are UTF-8 (`maybe_string`), as bytes. */
function nameBytes(name: Uint8Array | string): Uint8Array {
  return typeof name === "string" ? Uint8Array.from(Buffer.from(name, "utf8")) : Uint8Array.from(name);
}

/** A field element as the ledger serializes it: 32 bytes, little-endian. */
export function fieldBytes(value: bigint): Uint8Array {
  const bytes = new Uint8Array(32);
  let rest = value;
  for (let i = 0; i < 32; i++) {
    bytes[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  // A negative value never shifts down to 0, so this refuses it too.
  if (rest !== 0n) throw new RangeError(`not a field element: ${value}`);
  return bytes;
}

/** Frees a package object's WebAssembly memory now (wasm-bindgen's `free`, which the packages' declarations omit). */
function free(object: unknown): void {
  (object as { free(): void }).free();
}

/** Frees an object a getter gave, if it is a package object (a plain value has no `free`). */
function freeGot(object: unknown): void {
  (object as { free?: () => void } | null)?.free?.();
}

/**
 * The tag a ledger serialization starts with (`midnight:<tag>:`), or null. Refactored from 0.9.5's
 * `isSystemTransaction` / `isStandardTransaction`, which compared the same prefix.
 */
function tagOf(bytes: Uint8Array): string | null {
  const head = Buffer.from(bytes.subarray(0, 192)).toString("latin1");
  if (!head.startsWith("midnight:")) return null;
  const end = head.indexOf(":", "midnight:".length);
  return end < 0 ? null : head.slice("midnight:".length, end);
}

/**
 * The deserialization markers a transaction's tag names, e.g.
 * `transaction[v9](signature[v1],proof,pedersen-schnorr[v1])` for a proven, bound transaction, `(…,(),pedersen[v1])`
 * for a proof-erased one.
 */
function markersOf(tag: string): [Signature, Proof, Binding] | null {
  const match = /^transaction\[v[0-9]+\]\(([^,]*),([^,]*),([^,]*)\)$/.exec(tag);
  if (match === null) return null;
  const [, s, p, b] = match as unknown as [string, string, string, string];
  const signature: Signature | null = s.startsWith("signature[") ? "signature" : s === "()" ? "signature-erased" : null;
  const proof: Proof | null =
    p === "proof" ? "proof" : p === "proof-preimage" ? "pre-proof" : p === "()" ? "no-proof" : null;
  const binding: Binding | null = b.startsWith("pedersen-schnorr[")
    ? "binding"
    : b.startsWith("embedded-fr[")
      ? "pre-binding"
      : b.startsWith("pedersen[")
        ? "no-binding"
        : null;
  return signature === null || proof === null || binding === null ? null : [signature, proof, binding];
}

/** The fallible segments of a regular transaction, ascending: its intents' and fallible offers' segments but 0. */
function fallibleSegments(transaction: RawTransaction): number[] {
  const intents = transaction.intents;
  const offers = transaction.fallibleOffer;
  const segments = new Set<number>([...(intents?.keys() ?? []), ...(offers?.keys() ?? [])]);
  // The getters give new objects, which hold the transaction's values until freed. They are freed at once, so that no
  // object the garbage collector has not reached yet keeps alive a node that reclamation deletes.
  for (const value of [...(intents?.values() ?? []), ...(offers?.values() ?? [])]) freeGot(value);
  segments.delete(0);
  return [...segments].sort((a, b) => a - b);
}

/** An event's kind: by its content's tag where the package describes it, else by its `Debug` variant. */
export function eventKindOf(event: RawEvent): EventKind {
  const byTag = KIND_BY_TAG[event.content.tag];
  if (byTag !== undefined) return byTag;
  const variant = /content: ([A-Za-z]+)/.exec(event.toString(true))?.[1];
  const byVariant = variant === undefined ? undefined : KIND_BY_VARIANT[variant];
  if (byVariant === undefined) {
    throw new Error(`a ledger event of a kind this adapter does not know: ${variant ?? event.content.tag}`);
  }
  return byVariant;
}

/** A ledger event other than a contract log, with the fields `core-ledger-state` extracts from it. */
export function ledgerEventOf(event: RawEvent, kind: LedgerEventKind, transaction: number): LedgerEvent {
  const content = event.content as Record<string, unknown>;
  const optionalAddress = (value: unknown): Uint8Array | null => (typeof value === "string" ? bytesOf(value) : null);
  const extracted: Pick<
    LedgerEvent,
    "nullifier" | "commitment" | "treeIndex" | "contractAddress" | "evidence" | "ciphertext"
  > = {
    nullifier: null,
    commitment: null,
    treeIndex: null,
    contractAddress: null,
    evidence: null,
    ciphertext: null,
  };
  switch (kind) {
    case "zswap-input":
      extracted.nullifier = bytesOf(content.nullifier as string);
      extracted.contractAddress = optionalAddress(content.contract);
      break;
    case "zswap-output": {
      extracted.commitment = bytesOf(content.commitment as string);
      extracted.treeIndex = BigInt(content.mtIndex as bigint);
      extracted.contractAddress = optionalAddress(content.contract);
      // The output's preimage evidence, as the packages' patched event conversion gives it (`vendor/ledger/README.md`).
      const evidence = EVIDENCE_BY_KIND[String(content.preimageEvidenceKind)];
      if (evidence === undefined) {
        throw new Error(`a zswap output event whose preimage evidence kind is ${String(content.preimageEvidenceKind)}`);
      }
      extracted.evidence = evidence;
      const ciphertext = content.ciphertext;
      if (evidence === "ciphertext") {
        if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== ZSWAP_CIPHERTEXT_BYTES) {
          throw new Error(`a zswap output event whose ciphertext is not ${ZSWAP_CIPHERTEXT_BYTES} bytes`);
        }
        extracted.ciphertext = Uint8Array.from(ciphertext);
      } else if (ciphertext !== undefined) {
        throw new Error(`a zswap output event with ${evidence} evidence and a ciphertext`);
      }
      break;
    }
    case "dust-initial-utxo":
      extracted.treeIndex = BigInt(content.generationIndex as bigint);
      break;
    case "dust-spend-processed":
      extracted.nullifier = fieldBytes(BigInt(content.nullifier as bigint));
      extracted.commitment = fieldBytes(BigInt(content.commitment as bigint));
      extracted.treeIndex = BigInt(content.commitmentIndex as bigint);
      break;
    case "contract-deploy": {
      const rendered = event.toString(true);
      const address = /content: ContractDeploy \{ address: ContractAddress\(([0-9a-f]{64})\)/.exec(rendered)?.[1];
      if (address === undefined) throw new Error("a contract deploy event without its address");
      extracted.contractAddress = bytesOf(address);
      break;
    }
    case "param-change":
    case "dust-generation-dtime-update":
      break;
  }
  return {
    transaction,
    kind,
    logicalSegment: event.source.logicalSegment,
    physicalSegment: event.source.physicalSegment,
    bytes: event.serialize(),
    ...extracted,
  };
}

/** A contract log event as a {@link VmLog}; `loggedValue` serializes its value. */
export function vmLogOf(
  event: RawEvent,
  transaction: number,
  index: number,
  loggedValue: (data: unknown) => Uint8Array,
): VmLog {
  const content = event.content as unknown as {
    address: string;
    entryPoint: Uint8Array | string;
    loggedItem: RawLoggedItem;
  };
  const eventType = LOG_EVENT_TYPES[content.loggedItem.eventType];
  if (eventType === undefined) {
    throw new Error(`a contract log of an event type this adapter does not know: ${content.loggedItem.eventType}`);
  }
  return {
    version: content.loggedItem.version,
    eventType,
    data: loggedValue(content.loggedItem.data),
    transaction,
    index,
    address: bytesOf(content.address),
    entryPoint: nameBytes(content.entryPoint),
    logicalSegment: event.source.logicalSegment,
    physicalSegment: event.source.physicalSegment,
  };
}

/** The sum of two costs as the ledger adds them: each dimension saturating at {@link COST_MAX}. */
export function addCosts(a: SyntheticCost, b: SyntheticCost): SyntheticCost {
  const sum = (x: bigint, y: bigint): bigint => (x + y > COST_MAX ? COST_MAX : x + y);
  return {
    readTime: sum(a.readTime, b.readTime),
    computeTime: sum(a.computeTime, b.computeTime),
    blockUsage: sum(a.blockUsage, b.blockUsage),
    bytesWritten: sum(a.bytesWritten, b.bytesWritten),
    bytesChurned: sum(a.bytesChurned, b.bytesChurned),
  };
}

/**
 * The network id a state carries, from its `Debug` rendering (`LedgerState { network_id: "…", …`, `ledger/src/
 * structure.rs`): the one field the packages' JavaScript API does not give. A rendering without it throws.
 */
export function networkIdOf(state: Pick<RawState, "toString">): string {
  const rendered = /^LedgerState \{ network_id: ("(?:[^"\\]|\\.)*")/.exec(state.toString(true))?.[1];
  if (rendered === undefined) throw new Error("a ledger state whose rendering names no network id");
  return JSON.parse(rendered) as string;
}

const asRaw = (state: StateHandle): RawState => state as unknown as RawState;
const asHandle = (state: RawState): StateHandle => state as unknown as StateHandle;

/** The adapter of one ledger version (see the header). */
export function createLedgerAdapter(spec: AdapterSpec): LedgerPackage {
  const { raw } = spec;
  const natives = new WeakMap<Uint8Array, Native>();
  const packages = Object.freeze({ [spec.release.packages[0]!.name]: raw as unknown });

  function nativeOf(bytes: Uint8Array): Native {
    const known = natives.get(bytes);
    if (known !== undefined) return known;
    const tag = tagOf(bytes);
    let native: Native;
    if (tag !== null && /^system-transaction\[v[0-9]+\]$/.test(tag)) {
      native = { kind: "system", transaction: raw.SystemTransaction.deserialize(bytes) };
    } else {
      const markers = tag === null ? null : markersOf(tag);
      if (markers === null) {
        throw new Error(`ledger ${spec.ledger}: not a transaction this adapter reads (tag ${JSON.stringify(tag)})`);
      }
      native = { kind: "regular", transaction: raw.Transaction.deserialize(...markers, bytes) };
    }
    natives.set(bytes, native);
    return native;
  }

  function segmentsOf(transaction: RawTransaction): ParsedTransaction["segments"] {
    const intents = [...(transaction.intents ?? new Map<number, RawIntent>())].sort(([a], [b]) => a - b);
    const segments = intents.map(([segment, intent]) => {
      const actions = intent.actions;
      const result = {
        segment,
        calls: actions
          .filter((action) => action instanceof raw.ContractCall)
          .map((action) => {
            const call = action as { address: string; entryPoint: Uint8Array | string };
            return { address: bytesOf(call.address), entryPoint: nameBytes(call.entryPoint) };
          }),
        deploys: actions
          .filter((action) => action instanceof raw.ContractDeploy)
          .map((action) => ({ address: bytesOf((action as { address: string }).address) })),
      };
      // New objects of the getters, freed at once (see `fallibleSegments`).
      for (const action of actions) freeGot(action);
      freeGot(intent);
      return result;
    });
    return segments;
  }

  function apply(handle: StateHandle, input: ApplyInput): AppliedBlock {
    const outcomes = input.outcomes;
    if (outcomes !== undefined && outcomes.length !== input.transactions.length) {
      throw new RangeError(
        `block ${input.height}: ${outcomes.length} chain outcomes for ${input.transactions.length} transactions`,
      );
    }
    const strictness = new raw.WellFormedStrictness();
    strictness.enforceBalancing = false;
    strictness.verifyNativeProofs = false;
    strictness.verifyContractProofs = false;
    const blockTime = new Date(Number(input.timestampMs));
    const parentTime = new Date(Number(input.parentTimestampMs + PARENT_TIME_BUMP_MS));
    const context: RawBlockContext = {
      secondsSinceEpoch: input.timestampMs / 1000n,
      secondsSinceEpochErr: BLOCK_TIME_ERROR_SECONDS,
      parentBlockHash: hexText(input.parentHash),
      lastBlockTime: input.parentTimestampMs / 1000n,
    };
    const results: TransactionResult[] = [];
    const events: LedgerEvent[] = [];
    const logs: VmLog[] = [];
    // The states this call makes; all but the one it returns are freed.
    const made: RawState[] = [];
    let state = asRaw(handle);
    let fullness = NO_COST;
    let regularApplied = false;

    const collect = (emitted: RawEvent[], transaction: number): void => {
      for (const event of emitted) {
        const kind = eventKindOf(event);
        if (kind !== "contract-log") events.push(ledgerEventOf(event, kind, transaction));
        else if (spec.loggedValue !== null) logs.push(vmLogOf(event, transaction, logs.length, spec.loggedValue));
        free(event);
      }
    };
    const wellFormedAt = (transaction: RawTransaction, time: Date): object | null => {
      try {
        return transaction.wellFormed(state, strictness, time);
      } catch {
        return null;
      }
    };

    try {
      input.transactions.forEach((bytes, index) => {
        const native = timed("deserialize", () => nativeOf(bytes));
        const failedOnChain = outcomes?.[index] === "failure";
        if (native.kind === "system") {
          if (failedOnChain) {
            results.push({ outcome: "failure", segments: [] });
            return;
          }
          const parameters = state.parameters;
          const cost = raw.systemTransactionCost(native.transaction, parameters);
          free(parameters);
          let applied: [RawState, RawEvent[]];
          try {
            applied = timed("applySystem", () => state.applySystemTx(native.transaction, blockTime));
          } catch (error) {
            throw new Error(`ledger ${spec.ledger}: system transaction ${index} of block ${input.height} failed`, {
              cause: error,
            });
          }
          made.push(applied[0]);
          state = applied[0];
          fullness = addCosts(fullness, cost);
          results.push({ outcome: "success", segments: [] });
          collect(applied[1], index);
          return;
        }
        const transaction = native.transaction;
        const segments = timed("segments", () => [0, ...fallibleSegments(transaction)]);
        const failure: TransactionResult = {
          outcome: "failure",
          segments: segments.map((segment) => ({ segment, success: false })),
        };
        if (failedOnChain) {
          results.push(failure);
          return;
        }
        const verified = timed(
          "wellFormed",
          () =>
            wellFormedAt(transaction, blockTime) ??
            (input.firstRegularAtParentTime && !regularApplied ? wellFormedAt(transaction, parentTime) : null),
        );
        if (verified === null) {
          results.push(failure);
          return;
        }
        const parameters = state.parameters;
        let cost: SyntheticCost;
        try {
          cost = timed("cost", () => transaction.cost(parameters, true));
        } catch {
          free(parameters);
          free(verified);
          results.push(failure);
          return;
        }
        free(parameters);
        const transactionContext = new raw.TransactionContext(state as never, context);
        const [next, result] = timed("stateApply", () => state.apply(verified, transactionContext));
        free(verified);
        free(transactionContext);
        if (result.type === "failure") {
          free(next);
          free(result);
          results.push(failure);
          return;
        }
        made.push(next);
        state = next;
        regularApplied = true;
        fullness = addCosts(fullness, cost);
        if (result.type === "success") {
          results.push({ outcome: "success", segments: segments.map((segment) => ({ segment, success: true })) });
        } else {
          // `successfulSegments` is true for the segments that failed (`ledger-wasm/src/tx.rs`: `v.is_err()`; issue
          // 00018-wasm-successful-segments-are-failed-segments).
          const failed = [...result.successfulSegments!].sort(([a], [b]) => a - b);
          results.push({
            outcome: "partial",
            segments: failed.map(([segment, isFailed]) => ({ segment, success: !isFailed })),
          });
        }
        timed("events", () => collect(result.events, index));
        free(result);
      });

      const after = timed("postBlockUpdate", () => raw.postBlockUpdateExact(state, blockTime, fullness));
      const afterParameters = after.parameters;
      const serialized = afterParameters.serialize();
      free(afterParameters);
      return { state: asHandle(after), output: { results, events, logs, parameters: serialized } };
    } finally {
      for (const intermediate of made) free(intermediate);
      free(strictness);
    }
  }

  const adapter: LedgerPackage = {
    ledger: spec.ledger,
    versionName: spec.release.versionName,
    rawPackages: () => packages,
    parseTransaction(bytes, index) {
      if (!Number.isSafeInteger(index) || index < 0) throw new RangeError(`not a transaction index: ${index}`);
      const native = nativeOf(bytes);
      return {
        index,
        hash: sha256(bytes),
        kind: native.kind,
        size: bytes.length,
        bytes,
        segments: native.kind === "system" ? [] : segmentsOf(native.transaction),
      };
    },
    nativeTransaction: (bytes) => nativeOf(bytes).transaction,
    forgetTransactions(transactions) {
      for (const bytes of transactions) {
        const native = natives.get(bytes);
        if (native === undefined) continue;
        natives.delete(bytes);
        free(native.transaction);
      }
    },
    emptyState: (networkId = spec.networkId) => asHandle(raw.LedgerState.blank(networkId)),
    genesisState: (bytes) => asHandle(raw.LedgerState.deserialize(bytes)),
    networkIdOf: (state) => networkIdOf(asRaw(state)),
    stateSummary(state) {
      const trees = raw.stateTrees(asRaw(state));
      return {
        zswapFirstFree: trees.zswapFirstFree,
        zswapRoot: trees.zswapRoot,
        dustCommitmentFirstFree: trees.dustCommitmentFirstFree,
        dustCommitmentRoot: trees.dustCommitmentRoot,
        dustGenerationFirstFree: trees.dustGenerationFirstFree,
        dustGenerationRoot: trees.dustGenerationRoot,
      };
    },
    dispose: (state) => free(state),
    load: (stateKey, store) => asHandle(raw.loadState(stateKey, store)),
    apply,
    stateRoot: (state) => raw.stateRoot(asRaw(state)),
    stateKey: (state) => raw.stateKey(asRaw(state)),
    flush: () => raw.flushNodes(),
    persist: (key) => raw.persistKey(key),
    release: (key) => raw.releaseKey(key),
    childRefs: (children) => raw.childRefs(children),
    evict: (keys) => raw.evictKeys(keys),
    contractStateKey: (state, address) => raw.contractStateKey(asRaw(state), address),
    contractZswapStateKey: (state, address) => raw.contractZswapStateKey(asRaw(state), address),
    decodeLogItem: spec.decodeLogItem,
  };
  const convert = spec.convertFromV8;
  if (convert !== undefined) adapter.convertFromV8 = (v8StateKey, store) => asHandle(convert(v8StateKey, store));
  return Object.freeze(adapter);
}
