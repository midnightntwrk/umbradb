import { describe, expect, it } from "vitest";
import { generationValue, type LedgerHashFunctions, ledgerTreeHash } from "../../../src/ledger/merkle-hash.js";
import {
  degrade,
  GROUP_SIZE,
  GroupedTree,
  merklePath,
  rootFromPath,
} from "../../../src/private-sync/merkle/index.js";
import { RAW } from "../../ledger/adapter-fixtures.js";
import { hex, naiveRoot, valueAt, ZERO } from "./fake-hash.js";

/**
 * The tree's hash from the vendored ledger packages (`src/ledger/merkle-hash.ts`): `transientHash` over two field
 * atoms for a node, `degradeToTransient` for a leaf, and a generation record's value. Known answers, the same from the
 * `v8` and `v9` packages; the library's trees and paths with it (roots against stored chain data are in
 * `chain-roots.test.ts` and `tape-roots.test.ts`).
 */

const PACKAGES = { v8: RAW.v8, v9: RAW.v9 } as unknown as Record<"v8" | "v9", LedgerHashFunctions>;

const element = (value: bigint): Uint8Array => {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = Number((value >> BigInt(8 * i)) & 0xffn);
  return out;
};

/**
 * A Preprod generation record whose Night was spent at block 3,349,598, and the value the ledger stored for it there
 * (the `dust-generation-dtime-update` event's `leafHash`; public chain data).
 */
const SPENT = {
  record: {
    value: 2025n,
    owner: 19408230868158531355136603193170888678174807921508945014019680654445647395241n,
    nonce: Buffer.from("efdc05636d418ecb61f0b637c202b02914a00498d49ff184f92ff1f718ee59aa", "hex"),
    dtime: 1_794_235_008n,
  },
  leafHash: "a4ed285704bc07b8be59ff5232b4d4124fc0b838e91066f5ea42c755d58aba00",
};

for (const [name, ledger] of Object.entries(PACKAGES)) {
  describe(`the ledger's tree hash from the ${name} package`, () => {
    const hash = ledgerTreeHash(ledger);

    it("a node is Poseidon of two elements: known answers, order matters, zero is an element like any other", () => {
      expect(hex(hash.node(element(1n), element(2n)))).toBe("7751bf901778efbea2394e785bc41d20acb5c41eea5b5c107d56919df318d84a");
      expect(hex(hash.node(ZERO, ZERO))).toBe("6c7fd72427ede22f339cd3b0deb35ae98ce8c0bd9c9423036b30f4eb0adf140f");
      expect(hex(hash.node(element(2n), element(1n)))).not.toBe(hex(hash.node(element(1n), element(2n))));
    });

    it("a leaf is the stored value's bytes 0 to 30: the package's degradeToTransient equals the library's rule", () => {
      // Seeded values with byte 31 set, and the same with byte 31, then bytes 30 and 31, cleared.
      for (let i = 0; i < 64; i++) {
        const value = valueAt(i, 23);
        const cleared31 = Uint8Array.from(value);
        cleared31[31] = 0;
        const cleared30 = Uint8Array.from(cleared31);
        cleared30[30] = 0;
        for (const v of [value, cleared31, cleared30]) expect(hex(hash.leaf(v))).toBe(hex(degrade(v)));
      }
      expect(hex(hash.leaf(ZERO))).toBe(hex(ZERO));
      expect(() => hash.leaf(new Uint8Array(31))).toThrow(/32 bytes/);
    });

    it("a generation record's value is the ledger's own leafHash for it", () => {
      expect(hex(generationValue(ledger, SPENT.record))).toBe(SPENT.leafHash);
      // Unspent (dtime the ledger's maximum) is another value, and byte 31 is always cleared.
      const unspent = generationValue(ledger, { ...SPENT.record, dtime: undefined });
      expect(hex(unspent)).not.toBe(SPENT.leafHash);
      expect(unspent[31]).toBe(0);
      expect(hex(generationValue(ledger, { ...SPENT.record, dtime: 2n ** 64n - 1n }))).toBe(hex(unspent));
    });

    it("refuses a record outside the ledger's types, and a hash that is not one element", () => {
      expect(() => generationValue(ledger, { ...SPENT.record, nonce: new Uint8Array(31) })).toThrow(/nonce/);
      expect(() => generationValue(ledger, { ...SPENT.record, value: -1n })).toThrow(/u128/);
      expect(() => generationValue(ledger, { ...SPENT.record, value: 2n ** 128n })).toThrow(/u128/);
      expect(() => generationValue(ledger, { ...SPENT.record, dtime: 2n ** 64n })).toThrow(/u64/);
      expect(() => generationValue(ledger, { ...SPENT.record, dtime: -1n })).toThrow(/u64/);
      expect(() => generationValue(ledger, { ...SPENT.record, owner: -1n })).toThrow(/field element/);
      // The modulus itself is not an element; the package would reduce it rather than refuse it.
      const modulus = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;
      expect(() => generationValue(ledger, { ...SPENT.record, owner: modulus })).toThrow(/field element/);
      expect(generationValue(ledger, { ...SPENT.record, owner: modulus - 1n })).toHaveLength(32);
      const broken = ledgerTreeHash({ transientHash: () => [], degradeToTransient: () => [new Uint8Array(33)] });
      expect(() => broken.node(ZERO, ZERO)).toThrow(/one field element/);
      expect(() => broken.leaf(ZERO)).toThrow(/one field element/);
    });
  });
}

describe("the library with the ledger's hash", () => {
  const hash = ledgerTreeHash(PACKAGES.v9);

  it("a tree of 600 positions: its root is the plain rules' root, and the paths of a sample of positions lead to it", () => {
    const values = Array.from({ length: 600 }, (_, i) => valueAt(i, 11));
    const tree = new GroupedTree(hash);
    for (const v of values) tree.append(v);
    const root = tree.root();
    expect(hex(root)).toBe(hex(naiveRoot(hash, values)));
    const roots = { size: tree.size, closedRoots: tree.closedRoots(), openRoot: tree.openRoot() };
    for (const position of [0, 1, 254, 255, 256, 257, 511, 512, 513, 598, 599]) {
      const path = merklePath(hash, roots, position, tree.record(Math.floor(position / GROUP_SIZE)), { expectedRoot: root });
      expect(hex(rootFromPath(hash, path.leaf, position, path.siblings))).toBe(hex(root));
    }
  });

  it("an in-place change in a generation tree of ledger values", () => {
    const records = Array.from({ length: 300 }, (_, i) => ({ ...SPENT.record, value: BigInt(i), dtime: undefined }));
    const tree = new GroupedTree(hash, { inPlace: true });
    for (const r of records) tree.append(generationValue(PACKAGES.v9, r));
    const before = tree.root();
    tree.set(7, generationValue(PACKAGES.v9, { ...records[7]!, dtime: 1_794_235_008n }));
    const values = records.map((r, i) => generationValue(PACKAGES.v9, i === 7 ? { ...r, dtime: 1_794_235_008n } : r));
    expect(hex(tree.root())).not.toBe(hex(before));
    expect(hex(tree.root())).toBe(hex(naiveRoot(hash, values)));
  });
});
