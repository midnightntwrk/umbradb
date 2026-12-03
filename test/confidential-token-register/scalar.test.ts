import { describe, expect, it } from "vitest";
import { isDerivedScalar } from "../../src/features/confidential-token-rpc/reader.js";
import { publicKeyOf, scalarOf } from "../../tools/confidential-token-register/scalar.js";

// Computed with the vendored ledger when this was written: a regression pin, not an independent vector.
const EK = Buffer.concat([Buffer.from([7]), Buffer.alloc(31)]);
const SCALAR = "5d7fe26ca095befc04da9b2af687ee17bda0ae1ac1560f31c07dc09e614bba00";
const PK_X = "3700bb4dbf415f183f8802a078de9f8f28ac61dded809ad01a7351074ec0ca3e";
const PK_Y = "14ebe3c3e2fa82e71d24222ae6497ff169c8bd7d0ee0c58d8bc3135eab56ef25";

describe("the holder's scalar and public key", () => {
  it("derives secretToScalar(ek) and its public key", () => {
    const scalar = scalarOf(EK);
    expect(scalar.toString("hex")).toBe(SCALAR);
    const { x, y } = publicKeyOf(scalar);
    expect([x.toString("hex"), y.toString("hex")]).toEqual([PK_X, PK_Y]);
  });

  it("gives scalars the module accepts, distinct for distinct secrets", () => {
    const scalars = [Buffer.alloc(32), Buffer.alloc(32, 0xff), EK].map((ek) => scalarOf(ek));
    for (const scalar of scalars) expect(isDerivedScalar(scalar)).toBe(true);
    expect(new Set(scalars.map((scalar) => scalar.toString("hex"))).size).toBe(3);
  });

  it("refuses a secret that is not 32 bytes", () => {
    expect(() => scalarOf(Buffer.alloc(31))).toThrow("32 bytes");
  });
});
