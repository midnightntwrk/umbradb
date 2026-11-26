import { describe, expect, it } from "vitest";
import { parameterLayoutOf, parameterValuesOf, type RawParameters } from "../../src/ledger/adapter.js";
import { loadLedgerPackage } from "../../src/ledger/load.js";
import { FEE_PRICES_BYTES, fixedPointNumber } from "../../src/ledger/types.js";
import { block, type Ledger, NETWORK_ID, RAW } from "./adapter-fixtures.js";
import {
  CHAINS,
  expectPackageValues,
  fromHex,
  initialParameters,
  overwriteParameters,
  packageReading,
  rawParameters,
  READERS,
  read,
  renderedGlobalTtl,
  withChange,
} from "./parameter-checks.js";

// What the ledger adapter reads of the ledger parameters after a block (`parameterValuesOf`, `src/ledger/adapter.ts`):
// - on the initial parameters of the four packages and on real parameters of Mainnet, Preprod and Preview, ledger 8
//   and 9 (`./fixtures/ledger-parameters/chains.json`), each read by every package of its ledger: `global_ttl` is what
//   the package's own `toString()` shows, the Dust parameters its accessors', each fee price its number;
// - the layout is refused, with the reason carried and nothing thrown, where it does not fit: an unknown tag, bytes
//   missing or left over, a cost model or Dust parameters not at their place, a fee price that is not the package's, a
//   value out of its form, parameters without the package's accessors, and an accessor that throws; a WebAssembly trap
//   in an accessor is passed on, for the worker to end its thread;
// - the adapter's apply carries the values beside the bytes, and a parameter change made with the package (an
//   `OverwriteParameters` system transaction) is read.

const LEDGERS: readonly Ledger[] = ["v8", "v9-rc3", "v9-rc5", "v9"];
const TAG: Readonly<Record<Ledger, string>> = {
  v8: "ledger-parameters[v5]",
  "v9-rc3": "ledger-parameters[v8]",
  "v9-rc5": "ledger-parameters[v8]",
  v9: "ledger-parameters[v8]",
};

/** `parameterValuesOf` on `bytes` deserialized with `ledger`'s package. */
function valuesOf(ledger: Ledger, bytes: Uint8Array, given: Uint8Array = bytes) {
  const raw = rawParameters(ledger, bytes);
  try {
    return parameterValuesOf(raw, given);
  } finally {
    raw.free();
  }
}

describe("the initial parameters of each package", () => {
  for (const ledger of LEDGERS) {
    it(`${ledger}: global_ttl 3,600, the Dust parameters and fee prices as the package gives them`, () => {
      const bytes = initialParameters(ledger);
      const values = read(valuesOf(ledger, bytes));
      expectPackageValues(values, packageReading(ledger, bytes), ledger);
      expect(values.tag).toBe(TAG[ledger]);
      expect(values.globalTtl).toBe(3600n);
      expect(values.dust).toEqual({ nightDustRatio: 5_000_000_000n, generationDecayRate: 8267n, dustGracePeriodSeconds: 10_800n });
      // 10 and 1, as FixedPoint integers.
      expect(values.feePrices).toEqual({
        overallPrice: 10n * 2n ** 64n,
        readFactor: 2n ** 64n,
        computeFactor: 2n ** 64n,
        blockUsageFactor: 2n ** 64n,
        writeFactor: 2n ** 64n,
      });
      expect(values.feePricesOffset).toBe(ledger === "v8" ? 575 : 626);
    });
  }
});

describe("real parameters of Mainnet, Preprod and Preview (chains.json)", () => {
  it("hold every network, both ledgers, and Preprod on both sides of its fork", () => {
    const sets = CHAINS.parameters.map((set) => `${set.network} ${set.ledger}`);
    expect(new Set(sets)).toEqual(new Set(["mainnet v9", "preprod v8", "preprod v9", "preview v9"]));
    expect(CHAINS.parameters).toHaveLength(14);
  });

  for (const set of CHAINS.parameters) {
    for (const reader of READERS[set.ledger] as readonly Ledger[]) {
      it(`${set.network} ${set.height} (${set.ledger}), read by ${reader}: the package's values; global_ttl 1,209,600`, () => {
        const bytes = fromHex(set.parameters);
        const values = read(valuesOf(reader, bytes));
        expectPackageValues(values, packageReading(reader, bytes), `${set.network} ${set.height}`);
        expect(values.tag).toBe(TAG[set.ledger]);
        expect(values.globalTtl).toBe(1_209_600n);
        expect(values.dust).toEqual({ nightDustRatio: 5_000_000_000n, generationDecayRate: 8267n, dustGracePeriodSeconds: 10_800n });
        expect(values.feePricesOffset).toBe(set.ledger === "v8" ? 592 : 643);
      });
    }
  }

  it("each era's package refuses the other's parameters", () => {
    const v8 = CHAINS.parameters.find((set) => set.ledger === "v8")!;
    const v9 = CHAINS.parameters.find((set) => set.ledger === "v9")!;
    expect(() => RAW.v9.LedgerParameters.deserialize(fromHex(v8.parameters))).toThrow();
    expect(() => RAW.v8.LedgerParameters.deserialize(fromHex(v9.parameters))).toThrow();
  });

  it("Preprod's two param-change events of block 0 set global_ttl 1,209,600 (ledger 8)", () => {
    expect(CHAINS.paramChanges.map((event) => [event.height, event.txIndex])).toEqual([
      ["0", 2],
      ["0", 24],
    ]);
    for (const event of CHAINS.paramChanges) {
      const decoded = RAW.v8.Event.deserialize(fromHex(event.bytes));
      expect(decoded.toString(true)).toMatch(/content: ParamChange\(LedgerParameters/);
      expect(renderedGlobalTtl(decoded)).toBe(1_209_600n);
      (decoded as unknown as { free(): void }).free();
    }
  });
});

describe("what the layout refuses: the reason carried, nothing thrown", () => {
  const ledger: Ledger = "v9";
  const set = CHAINS.parameters.find((entry) => entry.network === "mainnet")!;
  const bytes = fromHex(set.parameters);
  const layout = (() => {
    const raw = rawParameters(ledger, bytes);
    const found = parameterLayoutOf(bytes, raw.transactionCostModel.serialize(), raw.dust.serialize());
    raw.free();
    return found;
  })();
  const flipped = (at: number): Uint8Array => {
    const changed = Uint8Array.from(bytes);
    changed[at] = (changed[at] as number) ^ 0x01;
    return changed;
  };
  const unread = (given: Uint8Array): string => {
    const values = valuesOf(ledger, bytes, given);
    if (!("unread" in values)) throw new Error("read where it should not be");
    return values.unread;
  };

  it("a tag it does not know", () => {
    const changed = Uint8Array.from(Buffer.from(Buffer.from(bytes).toString("latin1").replace("ledger-parameters[v8]", "ledger-parameters[v9]"), "latin1"));
    expect(unread(changed)).toBe("parameters of a layout this adapter does not read: ledger-parameters[v9]");
    expect(unread(Uint8Array.of(1, 2, 3))).toBe("parameters without a ledger tag");
  });

  it("a byte missing, or one left over", () => {
    expect(unread(bytes.subarray(0, bytes.length - 1))).toBe("the parameters end inside the minimum block price, at byte 775");
    expect(unread(Uint8Array.from([...bytes, 0]))).toBe("the parameters hold 1 bytes after their last field");
  });

  it("the cost model or the Dust parameters not at their place", () => {
    expect(unread(flipped(40))).toBe("the parameters do not hold the cost model at byte 31");
    expect(unread(flipped(layout.feePricesOffset - 1))).toMatch(/^the parameters do not hold the Dust parameters at byte \d+$/);
  });

  it("a fee price that is not the package's number", () => {
    // The overall price's highest byte: a number the package's object does not hold.
    expect(unread(flipped(layout.feePricesOffset + 9))).toMatch(/^the fee price overallPrice read as .*, the package's is 10$/);
  });

  it("a global_ttl out of its form, while the package reads it", () => {
    const negative = withChange(ledger, bytes, { globalTtl: -1n });
    expect(valuesOf(ledger, negative)).toEqual({ unread: "global_ttl is not an integer from 0 below 2^63: -1" });
    const large = withChange(ledger, bytes, { globalTtl: 2n ** 63n });
    expect(valuesOf(ledger, large)).toEqual({ unread: `global_ttl is not an integer from 0 below 2^63: ${2n ** 63n}` });
  });

  it("parameters without the package's accessors", () => {
    const bare = { serialize: () => bytes } as unknown as RawParameters;
    expect(parameterValuesOf(bare, bytes)).toEqual({ unread: expect.stringMatching(/serialize/) });
  });

  it("a package whose accessors throw: an error becomes the reason; a WebAssembly trap is passed on", () => {
    const raw = rawParameters(ledger, bytes);
    try {
      /** `raw` with the accessor or method at `where` throwing `error`, every other one the package's. */
      const throwing = (where: "transactionCostModel" | "dust" | "feePrices" | "costModel.serialize" | "dust.serialize", error: unknown): RawParameters => {
        const fail = () => {
          throw error;
        };
        const costModel = raw.transactionCostModel;
        const dust = raw.dust;
        return {
          get transactionCostModel() {
            if (where === "transactionCostModel") fail();
            return where === "costModel.serialize" ? { serialize: fail } : costModel;
          },
          get dust() {
            if (where === "dust") fail();
            return where === "dust.serialize" ? { ...dust, serialize: fail } : dust;
          },
          get feePrices() {
            if (where === "feePrices") fail();
            return raw.feePrices;
          },
        } as unknown as RawParameters;
      };
      for (const where of ["transactionCostModel", "dust", "feePrices", "costModel.serialize", "dust.serialize"] as const) {
        expect(parameterValuesOf(throwing(where, new Error(`${where} failed`)), bytes), where).toEqual({ unread: `${where} failed` });
        expect(parameterValuesOf(throwing(where, "a thrown text"), bytes), where).toEqual({ unread: "a thrown text" });
        const trap = new WebAssembly.RuntimeError("unreachable");
        expect(() => parameterValuesOf(throwing(where, trap), bytes), where).toThrow(trap);
      }
    } finally {
      raw.free();
    }
  });

  it("negative control: a changed global_ttl or grace period is read as the package reads it", () => {
    const changed = withChange(ledger, bytes, { globalTtl: 7200n, dustGracePeriodSeconds: 3600n });
    const values = read(valuesOf(ledger, changed));
    expect([values.globalTtl, values.dust.dustGracePeriodSeconds]).toEqual([7200n, 3600n]);
    expectPackageValues(values, packageReading(ledger, changed), "changed");
    // Everything outside the fee prices is what changed; the fee prices are the same bytes.
    expect(changed.subarray(layout.feePricesOffset, layout.feePricesOffset + FEE_PRICES_BYTES)).toEqual(
      bytes.subarray(layout.feePricesOffset, layout.feePricesOffset + FEE_PRICES_BYTES),
    );
  });
});

describe("fixedPointNumber", () => {
  it("is the package's number: the integer over 2^64, rounded to the nearest double", () => {
    expect(fixedPointNumber(10n * 2n ** 64n)).toBe(10);
    expect(fixedPointNumber(100n)).toBe(100 / 2 ** 64);
    // Above 2^53 the integer is rounded first, as `i128 as f64` rounds it.
    expect(fixedPointNumber(2n ** 64n + 1n)).toBe(1);
    expect(fixedPointNumber(-(2n ** 63n))).toBe(-0.5);
  });
});

describe("the adapter's apply carries the parameters' values", () => {
  for (const ledger of LEDGERS) {
    it(`${ledger}: an empty block, then a block of OverwriteParameters with global_ttl 7,200 and a grace period of 3,600`, async () => {
      const adapter = await loadLedgerPackage(ledger, { networkId: NETWORK_ID });
      const empty = adapter.emptyState();
      const first = adapter.apply(empty, block([]));
      const before = read(first.output.parameterValues);
      expectPackageValues(before, packageReading(ledger, first.output.parameters), `${ledger} empty block`);
      expect(before.globalTtl).toBe(3600n);
      const changed = withChange(ledger, first.output.parameters, { globalTtl: 7200n, dustGracePeriodSeconds: 3600n });
      const second = adapter.apply(first.state, block([overwriteParameters(ledger, changed)], { height: 2n }));
      expect(second.output.results).toEqual([{ outcome: "success", segments: [] }]);
      expect(second.output.events.map((event) => event.kind)).toEqual(["param-change"]);
      const after = read(second.output.parameterValues);
      expectPackageValues(after, packageReading(ledger, second.output.parameters), `${ledger} after the change`);
      expect([after.globalTtl, after.dust.dustGracePeriodSeconds]).toEqual([7200n, 3600n]);
      expect(after.feePricesOffset).toBe(before.feePricesOffset);
      for (const state of [empty, first.state, second.state]) adapter.dispose(state);
    });
  }
});
