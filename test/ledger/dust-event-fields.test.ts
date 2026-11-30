import { describe, expect, it } from "vitest";
import { generationDisagreements } from "../../src/backbone/core-dust-generations/core-dust-generations.js";
import { dustFieldsOf, dustValuesOf, ledgerEventOf, type RawEvent } from "../../src/ledger/adapter.js";
import type { DustEventFields, DustFirstCoin, DustGenerationUpdate, DustSpend, LedgerEventKind } from "../../src/ledger/types.js";
import { fromHex, hex, RAW } from "./adapter-fixtures.js";
import {
  adapterEventOf,
  againstReference,
  brokenDustEvents,
  brokenLedgerEvent,
  contentOfEvent,
  dustOf,
  dustValues,
  FIXTURES,
  type FixtureEvent,
  formBreaks,
  LEDGER_9,
  MAINNET,
  placeOf,
  PREPROD,
  rawEventOf,
  REFERENCE,
  rootsAfter,
} from "./dust-event-checks.js";

// A Dust event's values as the adapter reads them (`LedgerEvent.dust`, `src/ledger/adapter.ts` `dustFieldsOf`), on the
// real events of Preprod and Mainnet across the fork from ledger 8 to 9 (`./fixtures/dust-events/`):
// - every ledger 9 event, read by each ledger 9 package, gives field by field what an independent decoder gave for
//   the same bytes (`reference.json`); the three packages agree;
// - what `core-ledger-state` extracts of the same event (nullifier, commitment, tree index) is what the values hold;
// - the trees: the commitment tree built from the first coins' computed commitments and the spends' new ones, and the
//   generation tree built from the first coins' computed leaves and the updates' carried ones, each at the positions the
//   values give, have the roots the chain's state stored, at every height where the fixture holds the whole era up to
//   it; and at every stored state, positions and indexes run from the first free one before to the one after;
// - ledger 8's Dust events carry no values, and each era's package refuses the other's bytes;
// - a field in another form fails `dustFieldsOf`, naming it; as an apply reads it (`dustValuesOf`) it does not fail:
//   the event carries the reason, for a Dust module to refuse the block with, except a WebAssembly trap, which ends the
//   worker; what the ledger makes agree within an event (a first coin's owner and its record's, an update's path length
//   and leaf, …), broken, does not fail either: both sides are carried, as they are, for `core-dust-generations` to
//   check; every real event agrees;
// - one byte of a stored field changed in the event's bytes: the event fails to decode, or that field reads otherwise.

/** The fixture's ledger 9 events, with their reference values in the same order. */
function withReference(fixture: typeof PREPROD): { readonly event: FixtureEvent; readonly reference: (typeof REFERENCE)[number] }[] {
  const events = fixture.events.filter((event) => event.ledger !== "v8");
  const references = REFERENCE.filter((value) => value.network === fixture.network);
  expect(references.map((value) => placeOf(value.network, value))).toEqual(events.map((event) => placeOf(fixture.network, event)));
  return events.map((event, i) => ({ event, reference: references[i] as (typeof REFERENCE)[number] }));
}

describe("the fixtures", () => {
  it("hold every Dust kind of ledger 9 on both networks, a few of ledger 8 before each fork, and their reference values", () => {
    const kinds = (fixture: typeof PREPROD, ledger: string) =>
      Object.fromEntries(
        ["dust-initial-utxo", "dust-spend-processed", "dust-generation-dtime-update"].map((kind) => [
          kind,
          fixture.events.filter((event) => event.ledger === ledger && event.kind === kind).length,
        ]),
      );
    expect(kinds(PREPROD, "v9")).toEqual({ "dust-initial-utxo": 110, "dust-spend-processed": 144, "dust-generation-dtime-update": 5 });
    expect(kinds(PREPROD, "v8")).toEqual({ "dust-initial-utxo": 3, "dust-spend-processed": 3, "dust-generation-dtime-update": 3 });
    expect(kinds(MAINNET, "v9")).toEqual({ "dust-initial-utxo": 153, "dust-spend-processed": 2, "dust-generation-dtime-update": 3 });
    expect(kinds(MAINNET, "v8")).toEqual({ "dust-initial-utxo": 1, "dust-spend-processed": 3, "dust-generation-dtime-update": 1 });
    expect(REFERENCE).toHaveLength(259 + 158);
    for (const fixture of FIXTURES) {
      // Each event's ledger is its block's, and ledger 9 starts at the era's first height.
      for (const event of fixture.events) {
        expect(fixture.blocks[String(event.height)], placeOf(fixture.network, event)).toBe(event.ledger);
        expect(event.ledger === "v9", placeOf(fixture.network, event)).toBe(event.height >= fixture.eraFirstHeight);
      }
    }
  });
});

describe("every ledger 9 Dust event of Preprod and Mainnet, read by each ledger 9 package", () => {
  for (const ledger of LEDGER_9) {
    it(`${ledger}: gives the reference decoder's values, field by field, and what core-ledger-state extracts`, () => {
      for (const fixture of FIXTURES) {
        for (const { event, reference } of withReference(fixture)) {
          const at = placeOf(fixture.network, event);
          const read = adapterEventOf(ledger, fromHex(event.bytes), event.kind, event.txIndex);
          const dust = read.dust as DustEventFields;
          expect(dust, at).not.toBeNull();
          const compared = againstReference(dust, reference, event);
          expect(compared.adapter, at).toEqual(compared.reference);
          // The extracted fields, as this build and the build that stored the fixture extract them.
          const stored = { nullifier: event.nullifier, commitment: event.commitment, treeIndex: event.treeIndex === null ? null : BigInt(event.treeIndex) };
          const extracted = { nullifier: read.nullifier && hex(read.nullifier), commitment: read.commitment && hex(read.commitment), treeIndex: read.treeIndex };
          expect(extracted, at).toEqual(stored);
          if (dust.kind === "spend") {
            expect({ nullifier: hex(dust.nullifier), commitment: hex(dust.commitment), treeIndex: dust.commitmentIndex }, at).toEqual(stored);
          } else if (dust.kind === "first-coin") {
            expect(dust.generationIndex, at).toBe(stored.treeIndex);
            // Every first coin's record is created unspent, and its coin is its Night's first (seq 0, not stored).
            expect([dust.dtime, dust.seq], at).toEqual([null, 0]);
          } else {
            expect(stored, at).toEqual({ nullifier: null, commitment: null, treeIndex: null });
            expect(dust.pathLength, at).toBe(32);
          }
          // Each agrees with itself as the ledger makes it: none would stop core-dust-generations.
          if (dust.kind !== "spend") expect(generationDisagreements(dust), at).toEqual([]);
        }
      }
    });
  }

  it("the three packages read the same values", () => {
    for (const fixture of FIXTURES) {
      for (const event of fixture.events.filter((e) => e.ledger === "v9")) {
        const [first, ...rest] = LEDGER_9.map((ledger) => dustOf(ledger, event));
        for (const other of rest) expect(other, placeOf(fixture.network, event)).toEqual(first);
      }
    }
  });
});

describe("the Dust trees the values make are the chain's", () => {
  it("Preprod: both roots at 3,348,434, 3,349,459 and 3,349,867; positions and indexes restart at the fork", () => {
    const values = dustValues(PREPROD, "v9");
    const states = PREPROD.states.filter((state) => state.height >= PREPROD.eraFirstHeight);
    expect(states.map((state) => state.height)).toEqual([3_348_434, 3_349_459, 3_349_867]);
    for (const state of states) {
      expect(rootsAfter(RAW.v9, values, state.height), `${state.height}`).toEqual({ commitment: state.commitmentRoot, generation: state.generationRoot });
    }
    // Ledger 8's trees ended far from 0; ledger 9's fork block sets both first free positions to 100.
    expect(PREPROD.states[0]).toMatchObject({ height: 3_348_433, commitmentFirstFree: 1_338_975, generationFirstFree: 430_957 });
    expect(states[0]).toMatchObject({ commitmentFirstFree: 100, generationFirstFree: 100 });
    expect(values.firstCoins.slice(0, 100).map(({ dust }) => [dust.commitmentIndex, dust.generationIndex])).toEqual(
      Array.from({ length: 100 }, (_, i) => [BigInt(i), BigInt(i)]),
    );
    expect(positionProblems(PREPROD)).toEqual([]);
  });

  it("Mainnet: an empty tree at the fork, both roots after its first 150 first coins; positions at every stored state", () => {
    const values = dustValues(MAINNET, "v9");
    for (const height of [3_346_139, 3_346_148]) {
      const state = MAINNET.states.find((s) => s.height === height);
      expect(rootsAfter(RAW.v9, values, height), `${height}`).toEqual({ commitment: state?.commitmentRoot, generation: state?.generationRoot });
    }
    expect(MAINNET.states.find((s) => s.height === 3_346_139)).toMatchObject({ commitmentFirstFree: 0, commitmentRoot: "00", generationFirstFree: 0 });
    expect(positionProblems(MAINNET)).toEqual([]);
  });

  it("negative control: a first coin's commitment or leaf, or an update's leaf, changed: the root is not the chain's", () => {
    const values = dustValues(PREPROD, "v9");
    const state = PREPROD.states.at(-1) as (typeof PREPROD.states)[number];
    const flip = (bytes: Uint8Array): Uint8Array => Uint8Array.from(bytes, (byte, i) => (i === 3 ? byte ^ 1 : byte));
    const firstCoins = values.firstCoins.map((value, i) => (i === 7 ? { ...value, dust: { ...value.dust, commitment: flip(value.dust.commitment) } } : value));
    expect(rootsAfter(RAW.v9, { ...values, firstCoins }, state.height).commitment).not.toBe(state.commitmentRoot);
    const leaves = values.firstCoins.map((value, i) => (i === 7 ? { ...value, dust: { ...value.dust, generationLeaf: flip(value.dust.generationLeaf) } } : value));
    expect(rootsAfter(RAW.v9, { ...values, firstCoins: leaves }, state.height).generation).not.toBe(state.generationRoot);
    const updates = values.updates.map((value, i) => (i === 0 ? { ...value, dust: { ...value.dust, generationLeaf: flip(value.dust.generationLeaf) } } : value));
    expect(rootsAfter(RAW.v9, { ...values, updates }, state.height).generation).not.toBe(state.generationRoot);
  });
});

/**
 * Where positions and indexes do not follow the stored states: between two stored states s < t of the era with every
 * Dust event of the heights in (s, t] in the fixture, the commitment positions of first coins and spends, in chain
 * order, are s's first free one, then each the next, up to t's; the first coins' generation indexes likewise; an
 * update's index is below the generation tree's first free index. An update whose record's first coin is in the
 * fixture has that coin's index.
 */
function positionProblems(fixture: typeof PREPROD): string[] {
  const problems: string[] = [];
  const values = dustValues(fixture, "v9");
  const states = fixture.states.filter((state) => state.height >= fixture.eraFirstHeight - 1);
  // The heights whose every Dust event the fixture holds: the era's first run, and the single blocks after it.
  const covered = (from: number, to: number): boolean =>
    fixture.network === "preprod" || to <= 3_346_148 || to - from === 1;
  for (let i = 1; i < states.length; i++) {
    const [s, t] = [states[i - 1], states[i]] as [(typeof states)[number], (typeof states)[number]];
    if (!covered(s.height, t.height)) continue;
    const between = <T extends { event: FixtureEvent }>(list: readonly T[]) => list.filter(({ event }) => event.height > s.height && event.height <= t.height);
    // Before the era, the first free positions are ledger 8's; the era starts both trees from empty.
    const [commitmentFrom, generationFrom] = s.height < fixture.eraFirstHeight ? [0, 0] : [s.commitmentFirstFree, s.generationFirstFree];
    const commitments = [...between(values.firstCoins), ...between(values.spends)]
      .sort((a, b) => a.event.height - b.event.height || a.event.txIndex - b.event.txIndex || a.event.eventIndex - b.event.eventIndex)
      .map(({ dust }) => Number((dust as DustFirstCoin | DustSpend).commitmentIndex));
    const expected = Array.from({ length: t.commitmentFirstFree - commitmentFrom }, (_, k) => commitmentFrom + k);
    if (JSON.stringify(commitments) !== JSON.stringify(expected)) problems.push(`commitments in (${s.height}, ${t.height}]: ${commitments.join(",")}`);
    const generations = between(values.firstCoins).map(({ dust }) => Number(dust.generationIndex));
    const expectedGenerations = Array.from({ length: t.generationFirstFree - generationFrom }, (_, k) => generationFrom + k);
    if (JSON.stringify(generations) !== JSON.stringify(expectedGenerations)) problems.push(`generation indexes in (${s.height}, ${t.height}]: ${generations.join(",")}`);
    for (const { event, dust } of between(values.updates)) {
      if (dust.generationIndex >= BigInt(t.generationFirstFree)) problems.push(`${placeOf(fixture.network, event)}: an update past the tree`);
    }
  }
  const byNonce = new Map(values.firstCoins.map(({ dust }) => [hex(dust.initialNonce), dust.generationIndex]));
  for (const { event, dust } of values.updates) {
    const index = byNonce.get(hex(dust.initialNonce));
    if (index !== undefined && index !== dust.generationIndex) problems.push(`${placeOf(fixture.network, event)}: index ${dust.generationIndex}, its first coin's ${index}`);
  }
  return problems;
}

describe("ledger 8's Dust events, and the other era's package", () => {
  it("each ledger 8 Dust event, read by the v8 package, carries no values; the extracted fields stay", () => {
    for (const fixture of FIXTURES) {
      for (const event of fixture.events.filter((e) => e.ledger === "v8")) {
        const read = adapterEventOf("v8", fromHex(event.bytes), event.kind, event.txIndex);
        expect(read.dust, placeOf(fixture.network, event)).toBeNull();
        expect(read.treeIndex === null ? null : Number(read.treeIndex), placeOf(fixture.network, event)).toBe(event.treeIndex);
      }
    }
  });

  it("negative control: a ledger 9 package refuses ledger 8's bytes, and the v8 package ledger 9's, so no era's event is read by the other's", () => {
    for (const fixture of FIXTURES) {
      for (const event of fixture.events) {
        const others = event.ledger === "v8" ? LEDGER_9 : (["v8"] as const);
        for (const ledger of others) {
          expect(() => RAW[ledger].Event.deserialize(fromHex(event.bytes)), `${ledger} ${placeOf(fixture.network, event)}`).toThrow(/header tag/);
        }
      }
    }
  });
});

describe("dustFieldsOf: a field in an unexpected form fails, naming it", () => {
  /** The content of the fixture's first ledger 9 event of `kind`, as the v9 package gives it. */
  const contentOf = (kind: string): Record<string, unknown> => {
    const event = PREPROD.events.find((e) => e.ledger === "v9" && e.kind === kind) as FixtureEvent;
    return RAW.v9.Event.deserialize(fromHex(event.bytes)).content as unknown as Record<string, unknown>;
  };
  const read = (content: Record<string, unknown>, kind: LedgerEventKind) => dustFieldsOf(content, kind, RAW.v9 as never);

  it("reads each kind, and nothing of another kind", () => {
    expect(read(contentOf("dust-spend-processed"), "dust-spend-processed")?.kind).toBe("spend");
    expect(read(contentOf("dust-initial-utxo"), "dust-initial-utxo")?.kind).toBe("first-coin");
    expect(read(contentOf("dust-generation-dtime-update"), "dust-generation-dtime-update")?.kind).toBe("generation-update");
    for (const kind of ["zswap-input", "zswap-output", "contract-deploy", "param-change"] as const) expect(read({ tag: "x" }, kind)).toBeNull();
    // Without the package's functions (ledger 8), ledgerEventOf reads no Dust values.
    const spend = PREPROD.events.find((e) => e.ledger === "v9" && e.kind === "dust-spend-processed") as FixtureEvent;
    const event = RAW.v9.Event.deserialize(fromHex(spend.bytes));
    expect(ledgerEventOf(event as unknown as RawEvent, "dust-spend-processed", 0).dust).toBeNull();
  });

  /** Each of {@link formBreaks} of `kind`, applied to the fixture's first event of that kind, fails, naming it. */
  const failsOnEachBreak = (kind: LedgerEventKind) => {
    const content = contentOf(kind);
    const breaks = formBreaks().filter((b) => b.kind === kind);
    expect(breaks.length).toBeGreaterThan(0);
    for (const b of breaks) expect(() => read(b.change(content), kind), b.name).toThrow(b.reason);
  };

  it("a spend: its fee, times, elements and position", () => {
    failsOnEachBreak("dust-spend-processed");
  });

  it("a first coin: its output, its record, its seq, its nonce's text", () => {
    failsOnEachBreak("dust-initial-utxo");
    const coin = contentOf("dust-initial-utxo");
    const generation = coin.generation as Record<string, unknown>;
    // A record spent at creation would be read, its leaf with that dtime.
    const spent = read({ ...coin, generation: { ...generation, dtime: new Date(1_800_000_000_000) } }, "dust-initial-utxo") as DustFirstCoin;
    expect(spent.dtime).toBe(1_800_000_000n);
    expect(hex(spent.generationLeaf)).not.toBe(hex((read(coin, "dust-initial-utxo") as DustFirstCoin).generationLeaf));
  });

  it("an update: its record, its path's form, its leaf's text", () => {
    failsOnEachBreak("dust-generation-dtime-update");
    const content = contentOf("dust-generation-dtime-update");
    const update = content.update as Record<string, unknown>;
    const path = update.path as Record<string, unknown>[];
    const annotation = update.annotation as Record<string, unknown>;
    // Its index is the path's: entry k going right sets bit k.
    const flipped = path.map((entry, k) => (k === 31 ? { ...entry, goesLeft: !entry.goesLeft } : entry));
    const [before, after] = [update, { ...update, path: flipped }].map(
      (u) => (read({ ...content, update: u }, "dust-generation-dtime-update") as DustEventFields & { generationIndex: bigint }).generationIndex,
    );
    expect((before as bigint) ^ (after as bigint)).toBe(2n ** 31n);
    // A record changed in any field has another computed leaf; the carried one stays as the event has it.
    const changed = read({ ...content, update: { ...update, annotation: { ...annotation, value: (annotation.value as bigint) + 1n } } }, "dust-generation-dtime-update") as DustGenerationUpdate;
    const unchanged = read(content, "dust-generation-dtime-update") as DustGenerationUpdate;
    expect(hex(changed.generationLeaf)).toBe(hex(unchanged.generationLeaf));
    expect(hex(changed.computedLeaf)).not.toBe(hex(unchanged.computedLeaf));
    expect(hex(unchanged.computedLeaf)).toBe(hex(unchanged.generationLeaf));
  });
});

describe("a field in another form, as an apply reads it: the event carries the reason, the apply does not fail", () => {
  /** The fixture's first ledger 9 event of `kind`, its content as the v9 package gives it. */
  const sourceOf = (kind: LedgerEventKind): FixtureEvent => PREPROD.events.find((e) => e.ledger === "v9" && e.kind === kind) as FixtureEvent;
  const applyRead = (source: FixtureEvent, content: Record<string, unknown>, functions: unknown = RAW.v9) =>
    ledgerEventOf(rawEventOf(content, fromHex(source.bytes)), source.kind, source.txIndex, functions as never);

  for (const b of formBreaks()) {
    it(`${b.kind}, ${b.name}: ${b.extractionRefuses ? "the values carry the reason; core-ledger-state's own extraction refuses the field, as before" : "the event carries the reason, naming the field"}`, () => {
      const source = sourceOf(b.kind);
      const content = b.change(contentOfEvent(source));
      expect(dustValuesOf(content, b.kind, RAW.v9 as never)).toEqual({ unread: expect.stringMatching(b.reason) });
      if (b.extractionRefuses) {
        expect(() => applyRead(source, content)).toThrow(TypeError);
        return;
      }
      const event = applyRead(source, content);
      expect(event.dust).toEqual({ unread: expect.stringMatching(b.reason) });
      expect([event.kind, event.transaction, hex(event.bytes)]).toEqual([b.kind, source.txIndex, source.bytes]);
    });
  }

  it("a package function that fails, or gives another form, is carried as the reason; a WebAssembly trap is not caught", () => {
    const source = sourceOf("dust-initial-utxo");
    const content = contentOfEvent(source);
    const oneElement = applyRead(source, content, { dustCommitment: RAW.v9.dustCommitment, transientHash: () => [] });
    expect(oneElement.dust).toEqual({ unread: expect.stringMatching(/transientHash gave something other than one field element/) });
    const failing = applyRead(source, content, {
      dustCommitment: () => {
        throw new Error("the package refused the output");
      },
      transientHash: RAW.v9.transientHash,
    });
    expect(failing.dust).toEqual({ unread: "the package refused the output" });
    const thrownText = applyRead(source, content, {
      dustCommitment: () => {
        throw "not an Error";
      },
      transientHash: RAW.v9.transientHash,
    });
    expect(thrownText.dust).toEqual({ unread: "not an Error" });
    const trap = new WebAssembly.RuntimeError("unreachable");
    const trapping = {
      dustCommitment: RAW.v9.dustCommitment,
      transientHash: () => {
        throw trap;
      },
    };
    expect(() => applyRead(source, content, trapping)).toThrow(trap);
  });

  it("every real event of both fixtures, read by the three ledger 9 packages, is read: none carries a reason", () => {
    for (const fixture of FIXTURES) {
      for (const event of fixture.events.filter((e) => e.ledger === "v9")) {
        for (const ledger of LEDGER_9) {
          const dust = adapterEventOf(ledger, fromHex(event.bytes), event.kind, event.txIndex).dust;
          expect(dust !== null && "unread" in dust, `${ledger} ${placeOf(fixture.network, event)}`).toBe(false);
        }
      }
    }
  });
});

describe("what the ledger makes agree within an event, broken: read, both sides carried, the apply not failed", () => {
  for (const broken of brokenDustEvents()) {
    it(`${broken.name}: the adapter reads it and carries what core-dust-generations compares`, () => {
      const event = brokenLedgerEvent(broken);
      expect(event.dust, broken.name).toMatchObject(broken.carried);
      // One disagreement, and the one the module names; the event's other values are the unbroken event's.
      const dust = event.dust as DustFirstCoin | DustGenerationUpdate;
      const found = generationDisagreements(dust);
      expect(found, broken.name).toHaveLength(1);
      expect(`(${broken.source.kind}): ${found[0]}`).toMatch(broken.message);
      const unbroken = dustOf("v9", broken.source) as DustFirstCoin | DustGenerationUpdate;
      const others = (values: object) =>
        Object.fromEntries(Object.entries(values).filter(([name]) => !(name in broken.carried) && name !== "commitment" && name !== "generationLeaf" && name !== "computedLeaf"));
      expect(others(dust), broken.name).toEqual(others(unbroken));
      // What core-ledger-state extracts is the unbroken event's.
      const extracted = adapterEventOf("v9", fromHex(broken.source.bytes), broken.source.kind, broken.source.txIndex);
      expect([event.nullifier, event.commitment, event.treeIndex]).toEqual([extracted.nullifier, extracted.commitment, extracted.treeIndex]);
    });
  }

  it("an update whose path is longer than the tree's depth, or empty: its index read from every entry, its length carried", () => {
    const source = brokenDustEvents().find((b) => b.source.kind === "dust-generation-dtime-update")?.source as FixtureEvent;
    const content = contentOfEvent(source);
    const update = content.update as Record<string, unknown>;
    const path = update.path as Record<string, unknown>[];
    const read = (change: Record<string, unknown>) =>
      dustFieldsOf({ ...content, update: { ...update, ...change } }, "dust-generation-dtime-update", RAW.v9 as never) as DustGenerationUpdate;
    const unbroken = read({});
    const longer = read({ path: [...path, { ...path[0], goesLeft: false }] });
    expect([longer.pathLength, longer.generationIndex]).toEqual([33, unbroken.generationIndex | 2n ** 32n]);
    expect(generationDisagreements(longer)).toEqual(["update.path does not have the generation tree's 32 entries: 33"]);
    const empty = read({ path: [] });
    expect([empty.pathLength, empty.generationIndex]).toEqual([0, 0n]);
    expect(generationDisagreements(empty)).toEqual(["update.path does not have the generation tree's 32 entries: 0"]);
  });
});

describe("negative control: one byte of a stored field changed in an event's bytes", () => {
  /** The 32-byte fields of each kind whose bytes the event holds as they are stored, by name. */
  const FIELDS: Readonly<Record<string, readonly string[]>> = {
    spend: ["nullifier", "commitment"],
    "first-coin": ["owner", "nonce", "initialNonce"],
    "generation-update": ["owner", "initialNonce", "generationLeaf"],
  };

  it("fails to decode, or reads that field otherwise; a changed header fails to decode", () => {
    const outcomes: string[] = [];
    for (const kind of ["dust-spend-processed", "dust-initial-utxo", "dust-generation-dtime-update"]) {
      const event = PREPROD.events.find((e) => e.ledger === "v9" && e.kind === kind) as FixtureEvent;
      const bytes = fromHex(event.bytes);
      const dust = dustOf("v9", event) as DustEventFields;
      const fields = dust as unknown as Record<string, Uint8Array>;
      for (const field of FIELDS[dust.kind] as readonly string[]) {
        const at = Buffer.from(bytes).indexOf(Buffer.from(fields[field] as Uint8Array));
        expect(at, `${kind} ${field}`).toBeGreaterThan(0);
        for (const offset of [0, 13, 30]) {
          const changed = Uint8Array.from(bytes);
          changed[at + offset] = (changed[at + offset] as number) ^ 0x01;
          let outcome: string;
          try {
            const read = adapterEventOf("v9", changed, event.kind).dust as unknown as Record<string, Uint8Array>;
            outcome = hex(read[field] as Uint8Array) === hex(fields[field] as Uint8Array) ? "the same value" : "another value";
          } catch {
            outcome = "fails to decode";
          }
          outcomes.push(`${kind} ${field}+${offset}: ${outcome}`);
        }
      }
      const header = Uint8Array.from(bytes);
      header[9] = (header[9] as number) ^ 0x01;
      expect(() => adapterEventOf("v9", header, event.kind), kind).toThrow();
    }
    expect(outcomes.filter((outcome) => outcome.endsWith("the same value"))).toEqual([]);
    // Both outcomes occur: a changed byte that leaves a valid encoding reads as another value.
    expect(outcomes.some((outcome) => outcome.endsWith("another value"))).toBe(true);
    console.info(`one byte changed: ${outcomes.join("; ")}`);
  });
});
