import { readFileSync } from "node:fs";
import { describe, expect } from "vitest";
import { evidenceTapeTest } from "./ledger-events-evidence-tapes.js";

// The stored zswap outputs' evidence on the recorded Preprod tape from genesis (`./ledger-events-evidence-tapes.ts`):
// ledger v8 throughout, the outputs of block 0's transactions and of the tape's three later blocks with transactions.
// The client documents' vector (`../private-sync/vectors/output-ciphertext/outputs.json`) takes its outputs of these
// heights from this chain: each is stored as the vector gives it.

interface VectorOutput {
  readonly height: number;
  readonly txIndex: number;
  readonly commitment: string;
  readonly evidence: string;
  readonly ciphertext: string | null;
}
const VECTOR: readonly VectorOutput[] = (
  JSON.parse(readFileSync(new URL("../private-sync/vectors/output-ciphertext/outputs.json", import.meta.url), "utf8")) as {
    outputs: VectorOutput[];
  }
).outputs;

describe("zswap output evidence on preprod-0-10000 (UMBRADB_TAPES)", () => {
  evidenceTapeTest("preprod-0-10000", (replay) => {
    const onTape = VECTOR.filter((output) => output.height <= 10_000);
    expect(onTape.length).toBeGreaterThan(0);
    const stored = (output: VectorOutput) =>
      replay.outputs
        .filter((row) => row.height === BigInt(output.height) && row.tx === output.txIndex && row.commitment === output.commitment)
        .map((row) => [row.evidence, row.ciphertext === null ? null : Buffer.from(row.ciphertext).toString("hex")]);
    for (const output of onTape) expect(stored(output), `${output.height}/${output.txIndex}`).toEqual([[output.evidence, output.ciphertext]]);
  });
});
