import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { multiplyPoint } from "../features/mod-shielded-commitments/scan.js";
import { RAW } from "../ledger/adapter-fixtures.js";
import { decompressPoint, hash2, littleEndian, littleEndianBytes, P } from "../ledger/evidence-checks.js";

/**
 * The Poseidon vectors of `docs/private-sync/shielded/scan.md` ("Poseidon"), `vectors/poseidon/`:
 * - `parameters.json`: the field's prime, the permutation's shape (width 3, rate 2, 8 full and 60 partial rounds, the
 *   S-box x^5 and the cell a partial round applies it to), its MDS matrix and its 68 rows of round constants, as
 *   `midnight-circuits` 7.3.0 gives them (the version the vendored ledger pins; its `source` says where they were read);
 * - `hashes.json`: hashes of two elements, whole permutations of states `[a, b, 2]`, and the scan's: wallet A of
 *   `commitments-file/scan.json` at its first match, the point × its secret, the key k and the six pads.
 *
 * Every element is 32 bytes, little-endian. A plain `bigint` permutation built from `parameters.json` alone gives the
 * vendored package's `transientHash` on every input of `hashes.json`, and both give its outputs; the scan's pad 0 is
 * `scan.json`'s. `UMBRADB_WRITE_VECTORS=1` writes `hashes.json` again, from the vendored package (the cells after the
 * first of a permutation, which `transientHash` does not give, from the plain permutation); `parameters.json` is the
 * crate's and is not written here.
 */

const DIR = new URL("./vectors/poseidon/", import.meta.url);
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
const element = (text: string): bigint => littleEndian(fromHex(text));
const text = (value: bigint): string => Buffer.from(littleEndianBytes(value)).toString("hex");

interface Parameters {
  readonly about: string;
  readonly source: Readonly<Record<string, string>>;
  readonly prime: string;
  readonly width: number;
  readonly rate: number;
  readonly fullRounds: number;
  readonly partialRounds: number;
  readonly sboxExponent: number;
  readonly partialSboxCell: number;
  readonly mds: readonly (readonly string[])[];
  readonly roundConstants: readonly (readonly string[])[];
}

interface Hashes {
  readonly about: string;
  readonly hashes: readonly { readonly a: string; readonly b: string; readonly hash: string }[];
  readonly permutations: readonly { readonly input: readonly string[]; readonly output: readonly string[] }[];
  readonly scan: {
    readonly wallet: string;
    readonly position: number;
    readonly point: string;
    readonly secret: string;
    readonly shared: readonly [string, string];
    readonly k: string;
    readonly pads: readonly string[];
  };
}

/** The permutation `parameters` describes, in plain `bigint`: nothing of the ledger's code. */
function permutation(p: Parameters): (state: readonly bigint[]) => bigint[] {
  const prime = element(p.prime);
  const mds = p.mds.map((row) => row.map(element));
  const constants = p.roundConstants.map((row) => row.map(element));
  const rounds = p.fullRounds + p.partialRounds;
  const half = p.fullRounds / 2;
  const sbox = (x: bigint): bigint => {
    let result = 1n;
    for (let i = 0; i < p.sboxExponent; i++) result = (result * x) % prime;
    return result;
  };
  return (input) => {
    // The round constants of round 0 are added before it; each round's linear layer adds those of the next round.
    let state = input.map((x, i) => (x + constants[0]![i]!) % prime);
    for (let r = 0; r < rounds; r++) {
      const full = r < half || r >= half + p.partialRounds;
      state = state.map((x, i) => (full || i === p.partialSboxCell ? sbox(x) : x));
      const added = r + 1 < rounds ? constants[r + 1]! : state.map(() => 0n);
      const before = state;
      state = mds.map((row, i) => row.reduce((sum, m, j) => (sum + m * before[j]!) % prime, added[i]!));
    }
    return state;
  };
}

const ledgerHash = (a: bigint, b: bigint): bigint => hash2(RAW.v9, a, b);

/** Field elements drawn from SHA-256 of a label, reduced: inputs no one chose. */
const drawn = (label: string): bigint => littleEndian(createHash("sha256").update(label).digest()) % P;

/** `hashes.json` from the vendored package; `permute` gives the cells of a permutation after the first. */
function made(permute: (state: readonly bigint[]) => bigint[]): Hashes {
  const pairs: (readonly [bigint, bigint])[] = [
    [0n, 0n],
    [1n, 2n],
    [2n, 1n],
    [P - 1n, P - 1n],
    ...Array.from({ length: 4 }, (_, i) => [drawn(`poseidon vector a${i}`), drawn(`poseidon vector b${i}`)] as const),
  ];
  const scanned = JSON.parse(readFileSync(new URL("../commitments-file/scan.json", DIR), "utf8")) as {
    readonly wallets: readonly { readonly name: string; readonly secret: string; readonly matches: readonly number[] }[];
  };
  const fixture = JSON.parse(readFileSync(new URL("../commitments-file/fixture-chain.json", DIR), "utf8")) as {
    readonly heights: readonly { readonly file: string }[];
  };
  const wallet = scanned.wallets.find((w) => w.name === "A")!;
  const position = wallet.matches[0]!;
  const point = fromHex(fixture.heights.at(-1)!.file).subarray(36 * position, 36 * position + 32);
  const [u, v] = multiplyPoint(decompressPoint(point)!, element(wallet.secret));
  const k = ledgerHash(u, v);
  return {
    about:
      "Poseidon as docs/private-sync/shielded/scan.md gives it, every element 32 bytes little-endian. hashes: H(a, b), the ledger's transient_hash of two elements, the first cell of [a, b, 2] permuted once. permutations: whole states [a, b, 2] and their permutation, for checking each cell. scan: wallet A of commitments-file/scan.json at its first matching position of the last file of fixture-chain.json: the entry's point (its 32 bytes as the entry holds them), A's secret, shared = point x secret (u, v), k = H(u, v), and pads[i] = H(k, i) for i = 0 to 5; pads[0] is scan.json's pad of that position.",
    hashes: pairs.map(([a, b]) => ({ a: text(a), b: text(b), hash: text(ledgerHash(a, b)) })),
    permutations: pairs.slice(0, 2).map(([a, b]) => {
      const output = permute([a, b, 2n]);
      return { input: [a, b, 2n].map(text), output: [ledgerHash(a, b), ...output.slice(1)].map(text) };
    }),
    scan: {
      wallet: "A",
      position,
      point: Buffer.from(point).toString("hex"),
      secret: wallet.secret,
      shared: [text(u), text(v)],
      k: text(k),
      pads: Array.from({ length: 6 }, (_, i) => text(ledgerHash(k, BigInt(i)))),
    },
  };
}

describe("the Poseidon vectors", () => {
  const parameters = JSON.parse(readFileSync(new URL("parameters.json", DIR), "utf8")) as Parameters;
  const permute = permutation(parameters);
  const plainHash = (a: bigint, b: bigint): bigint => permute([a, b, 2n])[0]!;

  it("give the shape the page states, every element below the prime", () => {
    expect(element(parameters.prime)).toBe(P);
    expect([parameters.width, parameters.rate, parameters.fullRounds, parameters.partialRounds, parameters.sboxExponent, parameters.partialSboxCell]).toEqual([
      3, 2, 8, 60, 5, 2,
    ]);
    expect(parameters.mds.map((row) => row.length)).toEqual([3, 3, 3]);
    expect(parameters.roundConstants.map((row) => row.length)).toEqual(Array.from({ length: 68 }, () => 3));
    for (const value of [...parameters.mds.flat(), ...parameters.roundConstants.flat()]) {
      expect(value).toMatch(/^[0-9a-f]{64}$/);
      expect(element(value) < P).toBe(true);
    }
    // The page writes M as integers: the same matrix.
    const page = readFileSync(new URL("../../docs/private-sync/shielded/scan.md", import.meta.url), "utf8");
    const written = [...page.matchAll(/M\[(\d)\]\[(\d)\] = 0x([0-9a-f]{64})/g)].map(([, i, j, value]) => [Number(i), Number(j), BigInt(`0x${value}`)] as const);
    expect(written).toHaveLength(9);
    for (const [i, j, value] of written) expect(value, `M[${i}][${j}]`).toBe(element(parameters.mds[i]![j]!));
  });

  it(WRITE ? "writes the hashes" : "a plain permutation from the parameters alone gives the vendored package's transientHash on every input", () => {
    const path = new URL("hashes.json", DIR);
    if (WRITE || !existsSync(path)) {
      if (!WRITE) throw new Error("no vectors: run with UMBRADB_WRITE_VECTORS=1");
      writeFileSync(path, `${JSON.stringify(made(permute), null, 2)}\n`);
    }
    const vector = JSON.parse(readFileSync(path, "utf8")) as Hashes;
    expect(vector.hashes.length).toBeGreaterThanOrEqual(8);
    for (const { a, b, hash } of vector.hashes) {
      const [x, y] = [element(a), element(b)];
      expect([text(plainHash(x, y)), text(ledgerHash(x, y))], `H(${a}, ${b})`).toEqual([hash, hash]);
    }
    for (const { input, output } of vector.permutations) {
      const state = input.map(element);
      expect(state[2]).toBe(2n);
      expect(permute(state).map(text)).toEqual([...output]);
      expect(text(ledgerHash(state[0]!, state[1]!))).toBe(output[0]);
    }
    // The scan's: the point × the secret, then k and the six pads, by both; pad 0 is scan.json's for that position.
    const s = vector.scan;
    const [u, v] = multiplyPoint(decompressPoint(fromHex(s.point))!, element(s.secret));
    expect([text(u), text(v)]).toEqual([...s.shared]);
    expect([text(plainHash(u, v)), text(ledgerHash(u, v))]).toEqual([s.k, s.k]);
    const k = element(s.k);
    for (let i = 0; i < 6; i++) expect([text(plainHash(k, BigInt(i))), text(ledgerHash(k, BigInt(i)))], `pad ${i}`).toEqual([s.pads[i], s.pads[i]]);
    const scanned = JSON.parse(readFileSync(new URL("../commitments-file/scan.json", DIR), "utf8")) as {
      readonly wallets: readonly { readonly name: string; readonly secret: string; readonly pads: readonly (string | null)[]; readonly matches: readonly number[] }[];
    };
    const wallet = scanned.wallets.find((w) => w.name === s.wallet)!;
    expect([wallet.secret, wallet.matches[0], wallet.pads[s.position]]).toEqual([s.secret, s.position, s.pads[0]]);
  });
});
