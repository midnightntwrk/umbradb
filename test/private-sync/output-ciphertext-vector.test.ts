import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ZSWAP_CIPHERTEXT_BYTES } from "../../src/ledger/types.js";
import { fromHex, RAW } from "../ledger/adapter-fixtures.js";
import { decompressPoint, indexOfBytes, littleEndian, P, serializedCiphertext } from "../ledger/evidence-checks.js";

// The client documents' vector of a shielded output's ciphertext (`vectors/output-ciphertext/outputs.json`,
// `docs/private-sync/shielded/output-ciphertext.md`): each output's evidence kind and ciphertext are what the vendored
// v8 package reads from the output's event bytes, each ciphertext is 224 bytes whose point is on the curve and whose six
// elements are below the field's prime, and the split cuts the first one into its point and elements.

interface VectorOutput {
  readonly height: number;
  readonly txIndex: number;
  readonly eventIndex: number;
  readonly ledger: "v8";
  readonly contractAddress: string | null;
  readonly commitment: string;
  readonly evidence: "ciphertext" | "public" | "none";
  readonly ciphertext: string | null;
  readonly eventBytes: string;
}
interface Vector {
  readonly outputs: readonly VectorOutput[];
  readonly split: {
    readonly height: number;
    readonly txIndex: number;
    readonly eventIndex: number;
    readonly commitment: string;
    readonly point: string;
    readonly elements: readonly string[];
  };
}

const OUTPUT_CIPHERTEXT_VECTOR: Vector = JSON.parse(
  readFileSync(new URL("./vectors/output-ciphertext/outputs.json", import.meta.url), "utf8"),
) as Vector;

const EVIDENCE: Readonly<Record<string, VectorOutput["evidence"]>> = { ciphertext: "ciphertext", publicPreimage: "public", none: "none" };

describe("the output ciphertext vector", () => {
  const { outputs, split } = OUTPUT_CIPHERTEXT_VECTOR;

  it("holds outputs with a ciphertext and one a contract owns, without", () => {
    expect(outputs.filter((output) => output.evidence === "ciphertext").length).toBeGreaterThanOrEqual(8);
    expect(outputs.filter((output) => output.evidence === "none").map((output) => output.contractAddress !== null)).toEqual([true]);
  });

  it("each output's evidence and ciphertext are what the v8 package reads from its event", () => {
    for (const output of outputs) {
      const at = `${output.height}/${output.txIndex}/${output.eventIndex}`;
      const bytes = fromHex(output.eventBytes);
      const content = RAW[output.ledger].Event.deserialize(bytes).content as unknown as {
        commitment: string;
        preimageEvidenceKind: string;
        ciphertext?: Uint8Array;
      };
      expect([content.commitment, EVIDENCE[content.preimageEvidenceKind]], at).toEqual([output.commitment, output.evidence]);
      expect(content.ciphertext === undefined ? null : Buffer.from(content.ciphertext).toString("hex"), at).toBe(output.ciphertext);
      if (output.ciphertext === null) continue;
      const ciphertext = fromHex(output.ciphertext);
      expect(ciphertext.length, at).toBe(ZSWAP_CIPHERTEXT_BYTES);
      expect(decompressPoint(ciphertext.subarray(0, 32)), at).not.toBeNull();
      expect(indexOfBytes(bytes, serializedCiphertext(ciphertext)), at).toBeGreaterThan(0);
    }
  });

  it("the split is the first ciphertext cut into its point and six elements, each below the field's prime", () => {
    const first = outputs.find((output) => output.evidence === "ciphertext") as VectorOutput;
    expect([split.height, split.txIndex, split.eventIndex, split.commitment]).toEqual([first.height, first.txIndex, first.eventIndex, first.commitment]);
    expect(split.elements).toHaveLength(6);
    expect(`${split.point}${split.elements.join("")}`).toBe(first.ciphertext);
    expect(decompressPoint(fromHex(split.point))).not.toBeNull();
    for (const element of split.elements) {
      expect(element).toHaveLength(64);
      expect(littleEndian(fromHex(element)) < P).toBe(true);
    }
  });
});
