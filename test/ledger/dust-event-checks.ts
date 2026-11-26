import { readFileSync } from "node:fs";
import { dustFieldsOf, fieldBytes, ledgerEventOf, type RawEvent } from "../../src/ledger/adapter.js";
import type {
  DustEventFields,
  DustFirstCoin,
  DustGenerationUpdate,
  DustSpend,
  LedgerEvent,
  LedgerEventKind,
} from "../../src/ledger/types.js";
import { fromHex, hex, type Ledger, RAW, type RawPackage } from "./adapter-fixtures.js";

/**
 * Real Dust events and what checks them, for the adapter's Dust values (`./dust-event-fields.test.ts`) and the two
 * modules that store them (`test/backbone/dust-events*.test.ts`).
 *
 * **The fixtures** (`./fixtures/dust-events/`, each with the queries that read it): Preprod's and Mainnet's Dust
 * events across the fork from ledger 8 to 9, as `core_ledger_state.events` stores them, with each height's ledger and
 * the stored Dust tree values (`core_ledger_state.states`) at a few heights; and `reference.json`, an independent
 * decoder's values for every ledger 9 event of both, which `reference.mjs` wrote.
 *
 * **The trees.** A Dust commitment tree and the generation tree are the ledger's Merkle trees of depth 32
 * (`transient-crypto/src/merkle_tree.rs`): a leaf's node is `degrade_to_transient` of the 32 bytes stored at its position
 * (bytes 0 to 30 as a field element), an inner node `transient_hash` of its two children, an empty subtree 0. So the
 * root over positions 0 to n − 1 is computed from the stored values alone ({@link treeRoot}); the stored root is that
 * element's 32 little-endian bytes after the tag byte `0x73`, or `00` for an empty tree.
 *
 * **Broken events** ({@link brokenDustEvents}): a real first coin's or update's content with one of the six things the
 * ledger makes agree within an event broken, what the adapter should carry of it, and what `core-dust-generations`
 * says when it refuses its block.
 */

/** A Dust event of a fixture, as `core_ledger_state.events` stores it, with its block's ledger. */
export interface FixtureEvent {
  readonly height: number;
  readonly txIndex: number;
  readonly eventIndex: number;
  readonly kind: LedgerEventKind;
  readonly treeIndex: number | null;
  readonly nullifier: string | null;
  readonly commitment: string | null;
  readonly ledger: "v8" | "v9";
  readonly bytes: string;
}

/** The stored Dust tree values after a height. */
export interface FixtureState {
  readonly height: number;
  readonly commitmentFirstFree: number;
  readonly commitmentRoot: string;
  readonly generationFirstFree: number;
  readonly generationRoot: string;
}

/** A fixture of `./fixtures/dust-events/`. */
export interface DustFixture {
  readonly network: "preprod" | "mainnet";
  readonly eraFirstHeight: number;
  /** Each height's ledger version, as `core_block_commit.blocks` stores it. */
  readonly blocks: Readonly<Record<string, string>>;
  readonly states: readonly FixtureState[];
  readonly events: readonly FixtureEvent[];
}

/** One value of `reference.json`. */
export interface ReferenceValue {
  readonly network: string;
  readonly height: number;
  readonly txIndex: number;
  readonly eventIndex: number;
  readonly kind: LedgerEventKind;
  readonly poc: Readonly<Record<string, unknown>>;
  readonly package: Readonly<Record<string, unknown>>;
}

const fixture = <T>(name: string): T => JSON.parse(readFileSync(new URL(`./fixtures/dust-events/${name}`, import.meta.url), "utf8")) as T;

export const PREPROD: DustFixture = fixture("preprod.json");
export const MAINNET: DustFixture = fixture("mainnet.json");
export const FIXTURES: readonly DustFixture[] = [PREPROD, MAINNET];
export const REFERENCE: readonly ReferenceValue[] = fixture<{ values: ReferenceValue[] }>("reference.json").values;

/** The ledger 9 packages: each reads ledger 9's events. */
export const LEDGER_9: readonly Ledger[] = ["v9-rc3", "v9-rc5", "v9"];

/** Where an event is: `network height/tx/event`. */
export const placeOf = (network: string, event: Pick<FixtureEvent, "height" | "txIndex" | "eventIndex">): string =>
  `${network} ${event.height}/${event.txIndex}/${event.eventIndex}`;

/**
 * `bytes` read by `ledger`'s package and passed through the adapter's `ledgerEventOf` as the adapter of that ledger
 * calls it: with the package's Dust functions for ledger 9, none for ledger 8. The package's event is freed.
 */
export function adapterEventOf(ledger: Ledger, bytes: Uint8Array, kind: LedgerEventKind, transaction = 0): LedgerEvent {
  const raw = RAW[ledger];
  const event = raw.Event.deserialize(bytes);
  try {
    return ledgerEventOf(event as unknown as RawEvent, kind, transaction, ledger === "v8" ? null : (raw as never));
  } finally {
    (event as unknown as { free(): void }).free();
  }
}

/** The Dust values of a fixture event read by `ledger`'s package (see {@link adapterEventOf}). */
export const dustOf = (ledger: Ledger, event: FixtureEvent): DustEventFields | null =>
  adapterEventOf(ledger, fromHex(event.bytes), event.kind, event.txIndex).dust;

const FIELD = { tag: "atom", value: { tag: "field" } } as const;

/** 32 bytes: `bytes` padded with zeros. */
function padded(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(32);
  out.set(bytes);
  return out;
}

/** `bytes` without their trailing zero bytes (a field atom). */
function trimmed(bytes: Uint8Array): Uint8Array {
  let n = bytes.length;
  while (n > 0 && bytes[n - 1] === 0) n--;
  return bytes.subarray(0, n);
}

/**
 * The root of a Dust tree whose positions 0 to `values.length` − 1 store `values` (32 bytes each; no hole), as the
 * ledger computes it with `raw`'s hash, in the stored form (see the module comment).
 */
export function treeRoot(raw: RawPackage, values: readonly (Uint8Array | undefined)[]): string {
  if (values.length === 0) return "00";
  const holes = values.flatMap((value, i) => (value === undefined ? [i] : []));
  if (holes.length > 0) throw new Error(`a tree with no value at positions ${holes.join(", ")}`);
  let level = values.map((value) => padded(raw.degradeToTransient([value as Uint8Array])[0] as Uint8Array));
  const empty = new Uint8Array(32);
  for (let depth = 0; depth < 32; depth++) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const [left, right] = [level[i] as Uint8Array, level[i + 1] ?? empty];
      next.push(padded(raw.transientHash([FIELD, FIELD], [trimmed(left), trimmed(right)])[0] as Uint8Array));
    }
    level = next;
  }
  return `73${hex(level[0] as Uint8Array)}`;
}

/** Each Dust value of a fixture, by kind, in chain order, with where it is. */
export interface PlacedDust<T extends DustEventFields> {
  readonly event: FixtureEvent;
  readonly dust: T;
}

/** The Dust values of `fixture`'s ledger 9 events, read by `ledger`'s package, by kind, in chain order. */
export function dustValues(fixture: DustFixture, ledger: Ledger): {
  readonly spends: PlacedDust<DustSpend>[];
  readonly firstCoins: PlacedDust<DustFirstCoin>[];
  readonly updates: PlacedDust<DustGenerationUpdate>[];
} {
  const spends: PlacedDust<DustSpend>[] = [];
  const firstCoins: PlacedDust<DustFirstCoin>[] = [];
  const updates: PlacedDust<DustGenerationUpdate>[] = [];
  for (const event of fixture.events.filter((e) => e.ledger !== "v8")) {
    const dust = dustOf(ledger, event);
    if (dust === null) throw new Error(`${placeOf(fixture.network, event)}: no Dust values`);
    if (dust.kind === "spend") spends.push({ event, dust });
    else if (dust.kind === "first-coin") firstCoins.push({ event, dust });
    else updates.push({ event, dust });
  }
  return { spends, firstCoins, updates };
}

/**
 * The Dust trees' roots after `height`, from `values` alone: the commitment tree's positions hold the first coins' and
 * the spends' commitments, the generation tree's the first coins' leaves, each rewritten by the updates in chain order.
 * Exact only when `values` holds every Dust event of the era up to `height`.
 */
export function rootsAfter(
  raw: RawPackage,
  values: ReturnType<typeof dustValues>,
  height: number,
): { readonly commitment: string; readonly generation: string } {
  const commitments: Uint8Array[] = [];
  for (const { event, dust } of [...values.firstCoins, ...values.spends]) {
    if (event.height <= height) commitments[Number(dust.commitmentIndex)] = dust.commitment;
  }
  const leaves: Uint8Array[] = [];
  const ordered = [...values.firstCoins, ...values.updates].sort(
    (a, b) => a.event.height - b.event.height || a.event.txIndex - b.event.txIndex || a.event.eventIndex - b.event.eventIndex,
  );
  for (const { event, dust } of ordered) {
    if (event.height <= height) leaves[Number(dust.generationIndex)] = dust.generationLeaf;
  }
  return { commitment: treeRoot(raw, commitments), generation: treeRoot(raw, leaves) };
}

/** A reference value's integer text as a bigint, and its field element (decimal text) as 32 bytes. */
export const big = (text: unknown): bigint => BigInt(text as string);
export const element = (text: unknown): string => hex(fieldBytesOf(big(text)));

function fieldBytesOf(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let rest = value;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

/**
 * The adapter's Dust values of an event as plain text (bytes as hexadecimal, integers as decimal), and what the
 * reference gives for the same fields: two equal objects when every stored field agrees.
 */
export function againstReference(dust: DustEventFields, reference: ReferenceValue, stored: FixtureEvent): {
  readonly adapter: Record<string, string | null>;
  readonly reference: Record<string, string | null>;
} {
  const text = (value: bigint | null): string | null => (value === null ? null : String(value));
  const { poc, package: pkg } = reference;
  switch (dust.kind) {
    case "spend":
      return {
        adapter: {
          nullifier: hex(dust.nullifier),
          declaredTime: text(dust.declaredTime),
          fee: text(dust.fee),
          commitment: hex(dust.commitment),
          commitmentIndex: text(dust.commitmentIndex),
        },
        reference: {
          // The decoder takes these three from the stored columns, which it reads beside the bytes.
          nullifier: stored.nullifier,
          declaredTime: String(poc.time),
          fee: String(poc.fee),
          commitment: stored.commitment,
          commitmentIndex: String(poc.position),
        },
      };
    case "first-coin": {
      const generation = poc.generation as Record<string, unknown>;
      return {
        adapter: {
          initialValue: text(dust.initialValue),
          owner: hex(dust.owner),
          recordOwner: hex(dust.recordOwner),
          nonce: hex(dust.nonce),
          initialNonce: hex(dust.initialNonce),
          recordInitialNonce: hex(dust.recordInitialNonce),
          seq: String(dust.seq),
          creationTime: text(dust.creationTime),
          commitmentIndex: text(dust.commitmentIndex),
          commitment: hex(dust.commitment),
          generationIndex: text(dust.generationIndex),
          nightValue: text(dust.nightValue),
          dtime: text(dust.dtime),
        },
        reference: {
          initialValue: String(pkg.initialValue),
          owner: element(poc.owner),
          recordOwner: element(generation.owner),
          nonce: element(pkg.nonce),
          initialNonce: String(pkg.backingNight),
          recordInitialNonce: String(generation.nonce),
          seq: String(pkg.seq),
          creationTime: String(pkg.ctime),
          commitmentIndex: String(poc.position),
          commitment: String(poc.commitment),
          generationIndex: String(poc.generationIndex),
          nightValue: String(generation.value),
          dtime: generation.dtime === null ? null : String(generation.dtime),
        },
      };
    }
    case "generation-update":
      return {
        adapter: {
          owner: hex(dust.owner),
          initialNonce: hex(dust.initialNonce),
          dtime: text(dust.dtime),
          nightValue: text(dust.nightValue),
          generationLeaf: hex(dust.generationLeaf),
          computedLeaf: hex(dust.computedLeaf),
          pathLength: String(dust.pathLength),
        },
        reference: {
          owner: element(poc.owner),
          initialNonce: String(poc.nonce),
          dtime: poc.dtime === null ? null : String(poc.dtime),
          nightValue: String(pkg.value),
          generationLeaf: String(pkg.leafHash),
          // The ledger's leaf is its record's hash.
          computedLeaf: String(pkg.leafHash),
          pathLength: String(pkg.pathLength),
        },
      };
  }
}

/** A package event with `content`, as the adapter is handed one: its bytes `bytes`, freed by the adapter. */
export function rawEventOf(content: Record<string, unknown>, bytes: Uint8Array): RawEvent & { free(): void } {
  return {
    source: { logicalSegment: 0, physicalSegment: 0 },
    content: content as RawEvent["content"],
    serialize: () => bytes,
    toString: () => "",
    free() {},
  };
}

/** The Preprod block whose events {@link brokenDustEvents} breaks: two updates, a first coin and two spends. */
export const BROKEN_AT = 3_349_598;

/**
 * One of the six things a ledger 9 Dust event gives that the ledger always makes agree, broken in a real event's
 * content (Preprod {@link BROKEN_AT}'s first coin or first update, as the v9 package gives it), and nothing else broken.
 */
export interface BrokenDustEvent {
  /** What is broken, for a test's title. */
  readonly name: string;
  /** The fixture event it is made from. */
  readonly source: FixtureEvent;
  /** The package's content of that event, broken. */
  readonly content: Record<string, unknown>;
  /** What the adapter's values carry of it (a part of `LedgerEvent.dust`). */
  readonly carried: Readonly<Record<string, unknown>>;
  /** What `core-dust-generations` says when it refuses the block. */
  readonly message: RegExp;
}

/** The package's content of a fixture event, read with the v9 package (the package's event freed). */
export function contentOfEvent(event: FixtureEvent): Record<string, unknown> {
  const raw = RAW.v9.Event.deserialize(fromHex(event.bytes));
  try {
    return raw.content as unknown as Record<string, unknown>;
  } finally {
    (raw as unknown as { free(): void }).free();
  }
}

/** The Dust values the adapter reads from `content` with the v9 package. */
const valuesOf = (content: Record<string, unknown>, kind: LedgerEventKind): DustEventFields =>
  dustFieldsOf(content, kind, RAW.v9 as never) as DustEventFields;

/** The six broken events (see {@link BrokenDustEvent}). */
export function brokenDustEvents(): BrokenDustEvent[] {
  const at = PREPROD.events.filter((event) => event.height === BROKEN_AT);
  const coinEvent = at.find((event) => event.kind === "dust-initial-utxo") as FixtureEvent;
  const updateEvent = at.find((event) => event.kind === "dust-generation-dtime-update") as FixtureEvent;
  const coin = contentOfEvent(coinEvent);
  const output = coin.output as Record<string, unknown>;
  const generation = coin.generation as Record<string, unknown>;
  const original = valuesOf(coin, "dust-initial-utxo") as DustFirstCoin;
  const content = contentOfEvent(updateEvent);
  const update = content.update as Record<string, unknown>;
  const annotation = update.annotation as Record<string, unknown>;
  const changed = valuesOf(content, "dust-generation-dtime-update") as DustGenerationUpdate;
  const withUpdate = (change: Record<string, unknown>) => ({ ...content, update: { ...update, ...change } });
  // A record without its dtime, with the leaf of that record carried, so that only the dtime disagrees.
  const unspent = { ...annotation, dtime: undefined };
  const unspentLeaf = (valuesOf(withUpdate({ annotation: unspent }), "dust-generation-dtime-update") as DustGenerationUpdate).computedLeaf;
  const otherOwner = (generation.owner as bigint) + 1n;
  return [
    {
      name: "a first coin whose record has another owner",
      source: coinEvent,
      content: { ...coin, generation: { ...generation, owner: otherOwner } },
      carried: { owner: original.owner, recordOwner: fieldBytes(otherOwner) },
      message: /\(dust-initial-utxo\): .*generation\.owner is not its output's owner/,
    },
    {
      name: "a first coin whose record has another initial nonce",
      source: coinEvent,
      content: { ...coin, generation: { ...generation, nonce: "00".repeat(32) } },
      carried: { initialNonce: original.initialNonce, recordInitialNonce: new Uint8Array(32) },
      message: /\(dust-initial-utxo\): .*generation\.nonce is not its output's backingNight/,
    },
    {
      name: "a first coin whose seq is not 0",
      source: coinEvent,
      content: { ...coin, output: { ...output, seq: 1 } },
      carried: { seq: 1 },
      message: /\(dust-initial-utxo\): .*output\.seq is not 0: 1/,
    },
    {
      name: "an update whose record has no dtime",
      source: updateEvent,
      content: withUpdate({ annotation: unspent, leafHash: hex(unspentLeaf) }),
      carried: { dtime: null, generationLeaf: unspentLeaf, computedLeaf: unspentLeaf },
      message: /\(dust-generation-dtime-update\): .*update\.annotation\.dtime is the unspent Night's/,
    },
    {
      name: "an update whose path is not the generation tree's depth",
      source: updateEvent,
      // Without the leaf's own entry: entry k is the old entry k + 1, so the index read is the old one shifted down.
      content: withUpdate({ path: (update.path as unknown[]).slice(1) }),
      carried: { pathLength: 31, generationIndex: changed.generationIndex >> 1n },
      message: /\(dust-generation-dtime-update\): .*update\.path does not have the generation tree's 32 entries: 31/,
    },
    {
      name: "an update whose carried leaf is not its record's hash",
      source: updateEvent,
      content: withUpdate({ leafHash: `${"00".repeat(31)}01` }),
      carried: { generationLeaf: fromHex(`${"00".repeat(31)}01`), computedLeaf: changed.generationLeaf },
      message: /\(dust-generation-dtime-update\): .*update\.leafHash is not its record's hash/,
    },
  ];
}

/** `broken` read by the adapter with the v9 package, as its block's apply reads it. */
export function brokenLedgerEvent(broken: BrokenDustEvent): LedgerEvent {
  const kind = broken.source.kind;
  return ledgerEventOf(rawEventOf(broken.content, fromHex(broken.source.bytes)), kind, broken.source.txIndex, RAW.v9 as never);
}
