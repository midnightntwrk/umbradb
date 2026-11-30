import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { loadLedgerPackage } from "../../src/ledger/load.js";
import { type LedgerEvent, type LedgerPackage, ZSWAP_CIPHERTEXT_BYTES } from "../../src/ledger/types.js";
import {
  block,
  contractFixture,
  contractReceiveTransaction,
  fromHex,
  hex,
  type Ledger,
  NETWORK_ID,
  RAW,
  type RawPackage,
  systemTransaction,
} from "./adapter-fixtures.js";
import {
  decompressPoint,
  decrypt,
  indexOfBytes,
  readCompact,
  serializedCiphertext,
  storedOutputProblems,
  transactionOutputs,
  unstoredOutputProblems,
} from "./evidence-checks.js";

// A zswap output's preimage evidence, as each vendored package exposes it (`vendor/ledger/<version>/patches/*-ledger-
// wasm-zswap-output-evidence.patch`) and the adapter gives it (`LedgerEvent.evidence`, `LedgerEvent.ciphertext`):
// - an output to a user's keys has a ciphertext: 224 bytes equal to the ciphertext the transaction itself holds for
//   that output (read from the package's `Transaction`, never through the adapter: `./evidence-checks.ts`), whose
//   point is a point of the curve, which the event's own serialization holds, and which the recipient's encryption
//   secret decrypts (element 0 to 0, the coin's value among the others);
// - an output a contract owns (claimed by a call of the contract) has none, and its transaction's output no ciphertext;
// - every other event has neither;
// - real events of Preprod and Mainnet (`fixtures/zswap-output-events/events.json`), read by the package that reads
//   their ledger's serialization: each zswap output has its kind, and each ciphertext's point is on the curve and its
//   bytes are the event's.
// No transaction of these ledgers makes `public` evidence (the shielded treasury payment, its one source, is disabled
// in each), so `public` is checked at the adapter (`./adapter-core.test.ts`) and by the table's constraints.

const LEDGERS: readonly Ledger[] = ["v8", "v9-rc3", "v9-rc5", "v9"];
const LONG = 120_000;
/** A test seed, and the coin's value: test values, not a wallet's. */
const SEED = new Uint8Array(32).fill(7);
const VALUE = 1_234_567n;

/** A proof-erased transaction whose guaranteed offer creates one output of `VALUE` to the keys of {@link SEED}. */
function outputToKeys(raw: RawPackage): { readonly bytes: Uint8Array; readonly secret: bigint } {
  const keys = raw.ZswapSecretKeys.fromSeed(SEED);
  const secret = readCompact(keys.encryptionSecretKey.yesIKnowTheSecurityImplicationsOfThis_serialize(), 0).value;
  const token = raw.shieldedToken().raw;
  const output = raw.ZswapOutput.new(raw.createShieldedCoinInfo(token, VALUE), 0, keys.coinPublicKey, keys.encryptionPublicKey);
  const offer = raw.ZswapOffer.fromOutput(output, token, VALUE);
  const bytes = raw.Transaction.fromParts(NETWORK_ID, offer, undefined, undefined).eraseProofs().serialize();
  keys.clear();
  return { bytes, secret };
}

/** An event as the checks read a stored one. */
const storedOf = (event: LedgerEvent) => ({
  height: 1n,
  tx: event.transaction,
  commitment: hex(event.commitment as Uint8Array),
  evidence: event.evidence,
  ciphertext: event.ciphertext,
});

for (const ledger of LEDGERS) {
  describe(`${ledger}: a zswap output's preimage evidence`, () => {
    let adapter: LedgerPackage;
    const raw = RAW[ledger];
    beforeAll(async () => {
      adapter = await loadLedgerPackage(ledger, { networkId: NETWORK_ID });
    }, LONG);

    it("an output to a user's keys: the ciphertext its transaction holds, 224 bytes the event holds, which the recipient's secret decrypts", { timeout: LONG }, () => {
      const { bytes, secret } = outputToKeys(raw);
      const { output } = adapter.apply(adapter.emptyState(), block([bytes]));
      expect(output.results.map((result) => result.outcome)).toEqual(["success"]);
      const outputs = output.events.filter((event) => event.kind === "zswap-output");
      expect(outputs).toHaveLength(1);
      const event = outputs[0] as LedgerEvent;
      expect(event.evidence).toBe("ciphertext");
      const ciphertext = event.ciphertext as Uint8Array;
      expect(ciphertext).toBeInstanceOf(Uint8Array);
      expect(ciphertext.length).toBe(ZSWAP_CIPHERTEXT_BYTES);
      // The ciphertext the transaction holds for that output, read from the package's Transaction.
      const theirs = transactionOutputs(raw, bytes);
      expect(theirs.map((o) => [o.segment, o.commitment, o.ciphertexts.map(hex)])).toEqual([[0, hex(event.commitment as Uint8Array), [hex(ciphertext)]]]);
      expect(storedOutputProblems(storedOf(event), theirs)).toEqual([]);
      // The point is a point of the curve, and the point and the six elements are what the event's serialization holds.
      expect(decompressPoint(ciphertext.subarray(0, 32))).not.toBeNull();
      expect(indexOfBytes(event.bytes, serializedCiphertext(ciphertext))).toBeGreaterThan(0);
      // The recipient's ownership test: element 0 decrypts to 0, and the coin's value is among the others.
      const plain = decrypt(raw, ciphertext, secret);
      expect(plain[0]).toBe(0n);
      expect(plain.slice(1)).toContain(VALUE);
      // Another key's test fails.
      expect(decrypt(raw, ciphertext, secret + 1n)[0]).not.toBe(0n);
      // The event, read again by the package, says the same.
      const again = raw.Event.deserialize(event.bytes);
      const content = again.content as unknown as { preimageEvidenceKind: string; ciphertext?: Uint8Array };
      expect([content.preimageEvidenceKind, hex(content.ciphertext as Uint8Array)]).toEqual(["ciphertext", hex(ciphertext)]);
    });

    it("negative control: a ciphertext with one byte flipped, or another evidence, is not the transaction's", { timeout: LONG }, () => {
      const { bytes } = outputToKeys(raw);
      const { output } = adapter.apply(adapter.emptyState(), block([bytes]));
      const event = output.events.find((candidate) => candidate.kind === "zswap-output") as LedgerEvent;
      const theirs = transactionOutputs(raw, bytes);
      for (const at of [0, 31, 32, 100, 223]) {
        const flipped = Uint8Array.from(event.ciphertext as Uint8Array);
        flipped[at] = (flipped[at] as number) ^ 1;
        expect(storedOutputProblems({ ...storedOf(event), ciphertext: flipped }, theirs), `${at}`).toEqual([
          expect.stringMatching(/the stored ciphertext is not the transaction's/),
        ]);
      }
      expect(storedOutputProblems({ ...storedOf(event), evidence: "none", ciphertext: null }, theirs)).toEqual([
        expect.stringMatching(/stored as none, the transaction's has a ciphertext/),
      ]);
      expect(storedOutputProblems({ ...storedOf(event), commitment: "00".repeat(32) }, theirs)).toEqual([
        expect.stringMatching(/the transaction has 0 outputs of that commitment/),
      ]);
    });

    it("the other way round: each output of an applied offer has one stored row; one missing, one twice, or one of a failed segment is found", { timeout: LONG }, () => {
      const { bytes } = outputToKeys(raw);
      const { output } = adapter.apply(adapter.emptyState(), block([bytes]));
      const event = output.events.find((candidate) => candidate.kind === "zswap-output") as LedgerEvent;
      const theirs = transactionOutputs(raw, bytes);
      const at = { height: 1n, tx: event.transaction };
      const applied = () => true;
      expect(unstoredOutputProblems(at, theirs, applied, [storedOf(event)])).toEqual([]);
      expect(unstoredOutputProblems(at, theirs, applied, [])).toEqual([
        expect.stringMatching(/of segment 0 at 1\/0: 0 stored rows/),
        expect.stringMatching(/0 outputs stored at 1\/0, where the transaction's applied offers have 1/),
      ]);
      expect(unstoredOutputProblems(at, theirs, applied, [storedOf(event), storedOf(event)])).toEqual([
        expect.stringMatching(/: 2 stored rows/),
        expect.stringMatching(/2 outputs stored at 1\/0, where the transaction's applied offers have 1/),
      ]);
      // Segment 0 failed: its output is not stored, and a row for it is one too many.
      expect(unstoredOutputProblems(at, theirs, () => false, [])).toEqual([]);
      expect(unstoredOutputProblems(at, theirs, () => false, [storedOf(event)])).toEqual([
        expect.stringMatching(/1 outputs stored at 1\/0, where the transaction's applied offers have 0/),
      ]);
    });

    it("an output a contract owns: no evidence (none), no ciphertext, as its transaction's output", { timeout: LONG }, async () => {
      const contract = await contractFixture(raw);
      const receive = contractReceiveTransaction(raw, contract);
      const { output } = adapter.apply(adapter.emptyState(), block([contract.deploy, receive]));
      expect(output.results.map((result) => result.outcome)).toEqual(["success", "success"]);
      const outputs = output.events.filter((event) => event.kind === "zswap-output");
      expect(outputs.map((event) => [hex(event.contractAddress as Uint8Array), event.evidence, event.ciphertext])).toEqual([
        [hex(contract.address), "none", null],
      ]);
      const event = outputs[0] as LedgerEvent;
      const theirs = transactionOutputs(raw, receive);
      expect(theirs.map((o) => o.ciphertexts.length)).toEqual([0]);
      expect(storedOutputProblems(storedOf(event), theirs)).toEqual([]);
      // Negative control: stored with a ciphertext, it is not the transaction's.
      expect(storedOutputProblems({ ...storedOf(event), evidence: "ciphertext", ciphertext: new Uint8Array(224) }, theirs)).toEqual([
        expect.stringMatching(/stored as ciphertext, the transaction's has no ciphertext/),
      ]);
      const content = raw.Event.deserialize(event.bytes).content as unknown as { preimageEvidenceKind: string; ciphertext?: unknown };
      expect([content.preimageEvidenceKind, "ciphertext" in content]).toEqual(["none", false]);
    });

    it("every event that is no zswap output has neither evidence nor ciphertext", { timeout: LONG }, async () => {
      const contract = await contractFixture(raw);
      const { output } = adapter.apply(adapter.emptyState(), block([systemTransaction(ledger), contract.deploy]));
      expect(output.events.length).toBeGreaterThan(0);
      for (const event of output.events) {
        expect(event.kind).not.toBe("zswap-output");
        expect([event.kind, event.evidence, event.ciphertext]).toEqual([event.kind, null, null]);
      }
    });
  });
}

/** The real events of `fixtures/zswap-output-events/events.json`. */
interface RealEvent {
  readonly network: string;
  readonly height: number;
  readonly txIndex: number;
  readonly eventIndex: number;
  readonly ledger: "v8" | "v9";
  readonly commitment: string;
  readonly contractAddress: string | null;
  readonly bytes: string;
}
const REAL: readonly RealEvent[] = (
  JSON.parse(readFileSync(new URL("./fixtures/zswap-output-events/events.json", import.meta.url), "utf8")) as { events: RealEvent[] }
).events;

/** The packages that read each ledger's event serialization: v8's, and the three v9 builds. */
const READERS: Readonly<Record<RealEvent["ledger"], readonly Ledger[]>> = { v8: ["v8"], v9: ["v9", "v9-rc5", "v9-rc3"] };

describe("real zswap output events of Preprod and Mainnet, read by each package of their ledger", () => {
  it("the fixture holds outputs to users and outputs contracts own, of both ledgers", () => {
    const kinds = new Set(REAL.map((event) => `${event.ledger} ${event.contractAddress === null ? "user" : "contract"}`));
    expect([...kinds].sort()).toEqual(["v8 contract", "v8 user", "v9 contract", "v9 user"]);
  });

  for (const ledger of ["v8", "v9-rc3", "v9-rc5", "v9"] as const) {
    it(`${ledger}: each event's kind; an output to a user has a ciphertext on the curve, which the event's bytes hold; a contract's has none`, () => {
      const raw = RAW[ledger];
      const read = REAL.filter((event) => READERS[event.ledger].includes(ledger));
      expect(read.length).toBeGreaterThan(0);
      for (const event of read) {
        const at = `${event.network} ${event.height}/${event.txIndex}/${event.eventIndex}`;
        const bytes = fromHex(event.bytes);
        const content = raw.Event.deserialize(bytes).content as unknown as {
          tag: string;
          commitment: string;
          preimageEvidenceKind: string;
          ciphertext?: Uint8Array;
        };
        expect([content.tag, content.commitment], at).toEqual(["zswapOutput", event.commitment]);
        if (event.contractAddress !== null) {
          expect([content.preimageEvidenceKind, "ciphertext" in content], at).toEqual(["none", false]);
          continue;
        }
        expect(content.preimageEvidenceKind, at).toBe("ciphertext");
        const ciphertext = content.ciphertext as Uint8Array;
        expect(ciphertext.length, at).toBe(ZSWAP_CIPHERTEXT_BYTES);
        expect(decompressPoint(ciphertext.subarray(0, 32)), at).not.toBeNull();
        expect(indexOfBytes(bytes, serializedCiphertext(ciphertext)), at).toBeGreaterThan(0);
        // Negative control: a flipped byte of an element is not what the event holds.
        const flipped = Uint8Array.from(ciphertext);
        flipped[40] = (flipped[40] as number) ^ 1;
        expect(indexOfBytes(bytes, serializedCiphertext(flipped)), at).toBe(-1);
      }
    });
  }
});
