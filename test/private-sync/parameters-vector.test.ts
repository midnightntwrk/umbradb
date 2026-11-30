import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LEDGER_8_ROOT_WINDOW_SECONDS, parametersJson, parametersOf, ParametersResponse } from "../../src/backbone/core-ledger-parameters/index.js";
import { LEDGER_STATE_ITEM } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import { parameterValuesOf } from "../../src/ledger/adapter.js";
import type { BlockContext } from "../../src/modules/declaration.js";
import { fromHex, type Ledger } from "../ledger/adapter-fixtures.js";
import { CHAINS, packageReading, rawParameters, READERS } from "../ledger/parameter-checks.js";

// The client documents' vector of the parameters route (`vectors/parameters/parameters.json`,
// `docs/private-sync/common/parameters.md`): each answer is what the module answers for its parameters, which are real
// ones (`test/ledger/fixtures/ledger-parameters/chains.json`); its values are the ledger package's reading of its
// `parameters`, by every package of its ledger: `globalTtl` the parameter at every height, `shieldedRootTtl` 3,600 at a
// ledger 8 height and the parameter from ledger 9 on; it holds Mainnet, Preview and Preprod, and both ledgers.

interface VectorAnswer {
  readonly network: string;
  readonly ledger: Ledger;
  /** The route's answer as JSON. */
  readonly answer: {
    readonly height: string;
    readonly globalTtl: string;
    readonly shieldedRootTtl: string;
    readonly dust: Readonly<Record<"nightDustRatio" | "generationDecayRate" | "dustGracePeriodSeconds", string>>;
    readonly feePrices: Readonly<Record<string, number>>;
    readonly parameters: string;
  };
}

const VECTOR: { readonly answers: readonly VectorAnswer[] } = JSON.parse(
  readFileSync(new URL("./vectors/parameters/parameters.json", import.meta.url), "utf8"),
);

/** The module's answer, on the wire, for `ledger`'s parameters `bytes` after block `height`. */
function moduleAnswer(ledger: Ledger, height: bigint, bytes: Uint8Array): unknown {
  const raw = rawParameters(ledger, bytes);
  const parameterValues = parameterValuesOf(raw, bytes);
  raw.free();
  const item = { ledger, height, parameters: bytes, parameterValues };
  const block = { height, items: new Map([[LEDGER_STATE_ITEM, item]]) } as unknown as BlockContext;
  return z.encode(ParametersResponse, parametersJson(parametersOf(block).answer));
}

describe("the parameters vector", () => {
  it("holds Mainnet, Preview and Preprod, ledger 9 and ledger 8, each from the fixture of real parameters", () => {
    expect(VECTOR.answers.map((entry) => `${entry.network} ${entry.ledger}`)).toEqual([
      "mainnet v9",
      "preview v9",
      "preprod v9",
      "preprod v9",
      "preprod v8",
    ]);
    for (const entry of VECTOR.answers) {
      const set = CHAINS.parameters.find((candidate) => candidate.network === entry.network && candidate.height === entry.answer.height);
      expect(set?.parameters, `${entry.network} ${entry.answer.height}`).toBe(entry.answer.parameters.slice(2));
    }
  });

  for (const entry of VECTOR.answers) {
    it(`${entry.network} ${entry.answer.height} (${entry.ledger}): the module's answer, and the package's values`, () => {
      const bytes = fromHex(entry.answer.parameters.slice(2));
      expect(moduleAnswer(entry.ledger, BigInt(entry.answer.height), bytes)).toEqual(entry.answer);
      for (const reader of READERS[entry.ledger] as readonly Ledger[]) {
        const reading = packageReading(reader, bytes);
        expect(entry.answer.globalTtl, reader).toBe(String(reading.globalTtl));
        expect(entry.answer.shieldedRootTtl, reader).toBe(String(entry.ledger === "v8" ? LEDGER_8_ROOT_WINDOW_SECONDS : reading.globalTtl));
        expect(entry.answer.dust, reader).toEqual({
          nightDustRatio: String(reading.dust.nightDustRatio),
          generationDecayRate: String(reading.dust.generationDecayRate),
          dustGracePeriodSeconds: String(reading.dust.dustGracePeriodSeconds),
        });
        expect(entry.answer.feePrices, reader).toEqual(reading.feePrices);
      }
    });
  }

  it("a ledger 8 height answers globalTtl 1,209,600, as its parameters hold, and shieldedRootTtl 3,600", () => {
    const v8 = VECTOR.answers.find((entry) => entry.ledger === "v8")!;
    expect([v8.answer.globalTtl, v8.answer.shieldedRootTtl]).toEqual(["1209600", "3600"]);
    expect(packageReading("v8", fromHex(v8.answer.parameters.slice(2))).globalTtl).toBe(1_209_600n);
  });
});
