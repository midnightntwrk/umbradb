import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  accountOf,
  CftHolder,
  CREDIT_MEMO_DOMAIN,
  CftStateError,
  cftOffsets,
  decryptMemo,
  discreteLog,
  holdingsOf,
  publicKeyOf,
  readCftState,
  type EscrowEntry,
  type StateValueLike,
  scalarFromBytes,
  secretToScalar,
} from "../../../src/standards/oz-cft/index.js";
import { degradeToTransient, hashPoint, pad32, sha256 } from "../../../src/standards/oz-cft/hash.js";
import {
  add,
  equals,
  fieldFromBytes,
  fieldToBytes,
  GENERATOR,
  IDENTITY,
  multiply,
  type Point,
  pointOf,
  SUBGROUP_ORDER,
  toAffine,
  toAffineAll,
} from "../../../src/standards/oz-cft/jubjub.js";
import * as ledger from "../../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { scalarOf } from "./scalar.js";
import { memo, stateOf } from "./synthetic.js";

const B32 = { tag: "atom", value: { tag: "bytes", length: 32 } } as const;
const FIELD = { tag: "atom", value: { tag: "field" } } as const;

const trimmed = (bytes: Uint8Array): Uint8Array => {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return Uint8Array.from(bytes.subarray(0, end));
};
const scalarValue = (k: bigint) => [trimmed(fieldToBytes(k))];
const encoded = (p: Point) => {
  const { x, y } = toAffine(p);
  return [trimmed(fieldToBytes(x)), trimmed(fieldToBytes(y))];
};
const decoded = (value: Uint8Array[]): Point => pointOf({ x: fieldFromBytes(value[0] as Uint8Array), y: fieldFromBytes(value[1] as Uint8Array) });

const SCALARS = [0n, 1n, 2n, 12345n, (1n << 64n) + 3n, SUBGROUP_ORDER - 1n];

describe("Jubjub against the ledger", () => {
  it("multiplies the generator as ecMulGenerator does", () => {
    for (const k of SCALARS) expect(equals(decoded(ledger.ecMulGenerator(scalarValue(k))), multiply(GENERATOR, k))).toBe(true);
  });

  it("multiplies and adds points as ecMul and ecAdd do", () => {
    const p = multiply(GENERATOR, 99n);
    for (const k of SCALARS) {
      expect(equals(decoded(ledger.ecMul(encoded(p), scalarValue(k))), multiply(p, k))).toBe(true);
      const q = multiply(GENERATOR, k + 5n);
      expect(equals(decoded(ledger.ecAdd(encoded(p), encoded(q))), add(p, q))).toBe(true);
    }
  });

  it("converts many points to affine coordinates as one at a time does", () => {
    const points = [IDENTITY, GENERATOR, multiply(GENERATOR, 7n), add(GENERATOR, GENERATOR)];
    expect(toAffineAll(points)).toEqual(points.map(toAffine));
  });

  it("refuses a point off the curve and a field element past the modulus", () => {
    expect(() => pointOf({ x: 1n, y: 1n })).toThrow("not on Jubjub");
    expect(() => fieldFromBytes(new Uint8Array(32).fill(0xff))).toThrow("modulus");
    expect(() => fieldFromBytes(new Uint8Array(33))).toThrow("at most 32 bytes");
    expect(() => multiply(GENERATOR, -1n)).toThrow("not negative");
  });
});

describe("the hashes against the ledger", () => {
  it("hashes Bytes<32> values, a point, and degrades a hash as the ledger does", () => {
    const a = new Uint8Array(32).fill(7);
    const b = pad32("hello");
    const theirs = ledger.persistentHash([B32, B32], [trimmed(a), trimmed(b)])[0] as Uint8Array;
    expect(Buffer.from(theirs).equals(Buffer.from(sha256(a, b)))).toBe(true);
    const p = multiply(GENERATOR, 4242n);
    const pointHash = ledger.persistentHash([FIELD, FIELD], encoded(p))[0] as Uint8Array;
    expect(Buffer.from(pointHash).equals(Buffer.from(hashPoint(p)))).toBe(true);
    expect(fieldFromBytes(ledger.degradeToTransient([theirs])[0] as Uint8Array)).toBe(degradeToTransient(theirs));
  });

  it("derives a holder's scalar as the register tool does", () => {
    for (const ek of [Buffer.alloc(32), Buffer.alloc(32, 0xff), Buffer.alloc(32, 7)]) {
      expect(secretToScalar(ek)).toBe(scalarFromBytes(scalarOf(ek)));
    }
    expect(() => secretToScalar(new Uint8Array(31))).toThrow("32 bytes");
    expect(() => pad32("x".repeat(33))).toThrow("longer than 32 bytes");
  });

  it("refuses a scalar that is not 32 bytes, zero or past the subgroup order", () => {
    expect(() => scalarFromBytes(new Uint8Array(31))).toThrow("32 bytes");
    expect(() => scalarFromBytes(new Uint8Array(32))).toThrow("subgroup order");
    expect(() => scalarFromBytes(fieldToBytes(SUBGROUP_ORDER))).toThrow("subgroup order");
  });
});

describe("decryption", () => {
  const scalar = 0x1234567n;
  const pk = publicKeyOf(scalar);

  it("reads a memo the circuit's way, masked with the ledger's hashes", () => {
    const e = 777n;
    const shared = multiply(pk, e);
    const pointHash = ledger.persistentHash([FIELD, FIELD], encoded(shared))[0] as Uint8Array;
    const kdf = ledger.persistentHash([B32, B32], [trimmed(pointHash), trimmed(CREDIT_MEMO_DOMAIN)]);
    const mask = fieldFromBytes(ledger.degradeToTransient(kdf)[0] as Uint8Array);
    const ephemeralPk = multiply(GENERATOR, e);
    expect(decryptMemo({ ephemeralPk, ct: 500n + mask }, scalar, CREDIT_MEMO_DOMAIN)).toBe(500n);
    expect(decryptMemo(memo(pk, 500n, e), scalar + 1n, CREDIT_MEMO_DOMAIN)).toBeNull();
  });

  it("finds a discrete log from a candidate, by search, from either side of a baby step, or not past the bound", () => {
    expect(discreteLog(multiply(GENERATOR, 1n << 40n), { candidates: [5n, 1n << 40n] })).toBe(1n << 40n);
    for (const v of [0n, 1n, 255n, 256n, 1000n, 65_535n]) expect(discreteLog(multiply(GENERATOR, v), { bound: 1n << 16n })).toBe(v);
    expect(discreteLog(multiply(GENERATOR, 1n << 16n), { bound: 1n << 16n })).toBeNull();
    expect(discreteLog(multiply(GENERATOR, 3n), { bound: 0n })).toBeNull();
    expect(discreteLog(multiply(GENERATOR, 1n), { bound: 1n })).toBeNull();
    expect(discreteLog(IDENTITY, { bound: 1n })).toBe(0n);
  });
});

describe("a holder's amounts", () => {
  const holder = { scalar: 0xabcdefn, account: "aa".repeat(32) };
  const other = { scalar: 0x5555n, account: "bb".repeat(32) };

  it("reads spendable, pending and escrowed amounts, and the credits", () => {
    const state = stateOf([
      { ...holder, spendable: 1234n, pending: 30n, credits: [20n, 10n, 1234n], escrow: { [other.account]: 5n, ["cc".repeat(32)]: 6n } },
      { ...other, spendable: 9n, pending: 0n },
    ]);
    expect(accountOf(state, holder.scalar)).toBe(holder.account);
    expect(holdingsOf(state, holder.scalar)).toEqual({
      account: holder.account,
      spendable: 1234n,
      pending: 30n,
      escrowed: 11n,
      credits: [20n, 10n, 1234n],
      total: 1275n,
      exact: true,
    });
    expect(holdingsOf(state, other.scalar)).toMatchObject({ spendable: 9n, pending: 0n, escrowed: 0n, total: 9n, exact: true });
    expect(holdingsOf(state, 0x77n)).toBeNull();
  });

  it("gives a lower bound when a balance is past the search and no hint has it", () => {
    const state = stateOf([{ ...holder, spendable: 1n << 20n, pending: 3n, credits: [3n] }]);
    expect(holdingsOf(state, holder.scalar, { searchBound: 1n << 16n })).toMatchObject({ spendable: null, pending: 3n, total: 3n, exact: false });
    expect(holdingsOf(state, holder.scalar, { searchBound: 1n << 16n, spendableHints: [1n << 20n] })).toMatchObject({ spendable: 1n << 20n, exact: true });
    const pendingPast = stateOf([{ ...holder, spendable: 0n, pending: 1n << 20n }]);
    expect(holdingsOf(pendingPast, holder.scalar, { searchBound: 1n << 16n, pendingHints: [1n << 20n] })).toMatchObject({ pending: 1n << 20n, exact: true });
  });

  it("counts no escrow whose memo the owner's ciphertext does not prove", () => {
    const state = stateOf([{ ...holder, spendable: 0n, pending: 0n, escrow: { [other.account]: 5n } }]);
    const entry = state.escrow.get(holder.account)?.get(other.account) as EscrowEntry;
    const forged = new Map([[other.account, { ...entry, ownerMemo: memo(publicKeyOf(holder.scalar), 50n, 99n, pad32("OZ_CFT_escrow_owner_v1")) }]]);
    const tampered = { ...state, escrow: new Map([[holder.account, forged]]) };
    expect(holdingsOf(tampered, holder.scalar)).toMatchObject({ escrowed: null, exact: false, total: 0n });
  });
});

describe("a holder read across states", () => {
  const holder = { scalar: 0xabcdefn, account: "aa".repeat(32) };
  const other = { scalar: 0x5555n, account: "bb".repeat(32) };

  it("reads what holdingsOf reads, and the same holdings again while its account's ciphertexts are unchanged", () => {
    const mine = { ...holder, spendable: 50n, pending: 7n, credits: [7n, 50n], escrow: { [other.account]: 3n } };
    const first = stateOf([mine, { ...other, spendable: 1n, pending: 0n }]);
    const reader = new CftHolder(holder.scalar);
    const read = reader.read(first);
    expect(read).toEqual(holdingsOf(first, holder.scalar));
    // Only the other account changed: the same ciphertexts are built for the holder, who comes first.
    expect(reader.read(stateOf([mine, { ...other, spendable: 2n, pending: 0n }]))).toBe(read);
    const changed = stateOf([{ ...mine, pending: 12n, credits: [5n, 7n, 50n] }, { ...other, spendable: 2n, pending: 0n }]);
    expect(reader.read(changed)).toEqual(holdingsOf(changed, holder.scalar));
  });

  it("keeps the amounts last read as hints past a read beyond the search", () => {
    const reader = new CftHolder(holder.scalar, { searchBound: 1n << 16n });
    const big = 1n << 20n;
    expect(reader.read(stateOf([{ ...holder, spendable: big, pending: 0n, credits: [big] }]))).toMatchObject({ spendable: big, exact: true });
    expect(reader.read(stateOf([{ ...holder, spendable: big + 1n, pending: 0n }]))).toMatchObject({ spendable: null, exact: false });
    expect(reader.read(stateOf([{ ...holder, spendable: big, pending: 3n }]))).toMatchObject({ spendable: big, pending: 3n, exact: true });
  });

  it("follows the key to another account, and reads nothing once no account has it", () => {
    const reader = new CftHolder(holder.scalar);
    expect(reader.read(stateOf([{ ...holder, spendable: 4n, pending: 0n }]))).toMatchObject({ account: holder.account });
    const moved = "cc".repeat(32);
    expect(reader.read(stateOf([{ ...holder, account: moved, spendable: 4n, pending: 0n }]))).toMatchObject({ account: moved, spendable: 4n });
    expect(reader.read(stateOf([other].map((o) => ({ ...o, spendable: 0n, pending: 0n }))))).toBeNull();
  });
});

describe("the token's fields", () => {
  const fixture = readFileSync(new URL("./fixtures/preview-cft-384197.hex", import.meta.url), "utf8").trim();
  const root = (): StateValueLike => ledger.ContractState.deserialize(Buffer.from(fixture, "hex")).data.state;

  it("reads the preview deployment's fields where their shape fits", () => {
    expect(cftOffsets(root().asArray() ?? [])).toEqual([2]);
    const state = readCftState(root());
    expect([state.name, state.symbol, state.decimals, state.initialized]).toEqual(["UniPlay", "UP", 0, true]);
    expect([state.balances.size, state.pending.size, state.encryptionKeys.size, state.memos.size, state.escrow.size]).toEqual([15, 15, 15, 13, 0]);
    expect([...state.memos.values()].reduce((sum, list) => sum + list.length, 0)).toBe(43);
    expect(readCftState(root(), 2).encryptionKeys).toEqual(state.encryptionKeys);
  });

  it("refuses an offset that does not fit, and a state the fields fit nowhere in", () => {
    expect(() => readCftState(root(), 5)).toThrow(CftStateError);
    expect(() => readCftState(root(), 10)).toThrow("leaves no room");
    expect(() => readCftState(fake.array([fake.cell([])]))).toThrow("fit nowhere");
    expect(() => readCftState(fake.cell([]))).toThrow("not an array");
    const twice = fake.array([...SHAPE_FIELDS(), ...SHAPE_FIELDS()]);
    expect(() => readCftState(twice)).toThrow("offsets 0, 11");
  });

  it("refuses a field of the wrong kind or size", () => {
    const fields = SHAPE_FIELDS();
    fields[0] = fake.map([[new Uint8Array(32), fake.cell([new Uint8Array()])]]);
    expect(() => readCftState(fake.array(fields))).toThrow("a balance has 1 values, not 4");
    fields[0] = fake.map([[new Uint8Array(33), fake.cell([])]]);
    expect(() => readCftState(fake.array(fields))).toThrow("not 32 bytes");
    fields[0] = fake.map([]);
    fields[2] = fake.map([[new Uint8Array(32), fake.array([])]]);
    expect(() => readCftState(fake.array(fields))).toThrow("is a array, not a cell");
  });
});

/** A StateValueLike of plain values. */
const fake = {
  cell: (value: Uint8Array[]): StateValueLike => ({ type: () => "cell", asCell: () => ({ value }), asMap: () => undefined, asArray: () => undefined }),
  array: (items: StateValueLike[]): StateValueLike => ({
    type: () => "array",
    asCell: () => ({ value: [] }),
    asMap: () => undefined,
    asArray: () => items,
  }),
  map: (entries: [Uint8Array, StateValueLike][]): StateValueLike => ({
    type: () => "map",
    asCell: () => ({ value: [] }),
    asMap: () => ({ keys: () => entries.map(([key]) => ({ value: [key] })), get: (key: { value: Uint8Array[] }) => entries.find(([k]) => k === key.value[0])?.[1] }),
    asArray: () => undefined,
  }),
};

/** The module's 11 fields, empty, with "N"/"S" for name and symbol. */
const SHAPE_FIELDS = (): StateValueLike[] => [
  ...Array.from({ length: 7 }, () => fake.map([])),
  fake.cell([Uint8Array.of(1)]),
  fake.cell([new TextEncoder().encode("N")]),
  fake.cell([new TextEncoder().encode("S")]),
  fake.cell([new Uint8Array()]),
];
