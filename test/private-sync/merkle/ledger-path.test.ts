import { beforeAll, describe, expect, it } from "vitest";
import { ledgerTreeHash } from "../../../src/ledger/merkle-hash.js";
import { GROUP_SIZE, GroupedTree, type MerklePath, merklePath, TREE_DEPTH } from "../../../src/private-sync/merkle/index.js";
import { RAW } from "../../ledger/adapter-fixtures.js";
import { hex } from "./fake-hash.js";

/**
 * A path the wallet's half builds, from a group's record and the groups' roots, is accepted by the ledger, without a
 * proof server:
 *
 * 1. A `ZswapChainState` takes 600 outputs (two full groups and an open one) and records its root among its past roots
 *    (`postBlockUpdate`). The library's tree of the same commitments has that root.
 * 2. A wallet's one-use `ZswapLocalState` is built from the path alone, as a wallet that holds nothing else builds it:
 *    one collapsed update over the positions left of its coin, whose hashes are the path's left siblings, the coin
 *    inserted at its position, then one single-hash update per non-empty right sibling. Its root, the ledger's own
 *    Merkle code over our siblings, must be the path's root.
 * 3. The spend it makes carries that root, and the chain state accepts it (`tryApply`): a spend whose root is not one
 *    of the chain's past roots is refused. Proof checks are not made here; a spend's proof is checked against the same
 *    root and path by the spend circuit, which needs a proof server.
 *
 * Done for a coin in a full group (its upper siblings from the full groups' roots) and one in the open group (its
 * group's root is `openRoot`). Negative controls: a path with one wrong sibling gives the local state another root,
 * and its spend is refused by the chain.
 */

const ledger = RAW.v9;
const hash = ledgerTreeHash(ledger as never);
const OUTPUTS = 600;
const T = new Date(1_750_000_000_000);

// The ledger's serialized collapsed update: its tag, then the start, the inclusive end, the number of hashes and each
// hash as SCALE compact integers (`ScaleBigInt`; transient-crypto `MerkleTreeCollapsedUpdate`).
const PREFIX = new TextEncoder().encode("midnight:merkle-tree-collapsed-update[v1]:");

function scaleCompact(value: bigint): number[] {
  if (value < 1n << 6n) return [Number(value << 2n)];
  if (value < 1n << 14n) {
    const x = Number((value << 2n) | 1n);
    return [x & 0xff, x >> 8];
  }
  if (value < 1n << 30n) {
    const x = (value << 2n) | 2n;
    return [0, 8, 16, 24].map((s) => Number((x >> BigInt(s)) & 0xffn));
  }
  const bytes: number[] = [];
  for (let v = value; v > 0n; v >>= 8n) bytes.push(Number(v & 0xffn));
  return [((bytes.length - 4) << 2) | 3, ...bytes];
}

const le = (bytes: Uint8Array): bigint => bytes.reduceRight((acc, b) => (acc << 8n) | BigInt(b), 0n);

function collapsedUpdate(start: bigint, end: bigint, hashes: readonly bigint[]): InstanceType<typeof ledger.MerkleTreeCollapsedUpdate> {
  const body = [...scaleCompact(start), ...scaleCompact(end), ...scaleCompact(BigInt(hashes.length)), ...hashes.flatMap(scaleCompact)];
  return ledger.MerkleTreeCollapsedUpdate.deserialize(Uint8Array.from([...PREFIX, ...body]));
}

interface Chain {
  readonly state: InstanceType<typeof ledger.ZswapChainState>;
  readonly keys: ReturnType<typeof ledger.ZswapSecretKeys.fromSeed>;
  readonly token: string;
  /** The coin at each position. */
  readonly coins: ReturnType<typeof ledger.createShieldedCoinInfo>[];
  readonly tree: GroupedTree;
}

let chain: Chain;

beforeAll(() => {
  const keys = ledger.ZswapSecretKeys.fromSeed(new Uint8Array(32).fill(7));
  const token = ledger.shieldedToken().raw;
  const infos = Array.from({ length: OUTPUTS }, (_, i) => ledger.createShieldedCoinInfo(token, 1_000n + BigInt(i)));
  const offer = infos
    .map((info) => ledger.ZswapOffer.fromOutput(ledger.ZswapOutput.new(info, 0, keys.coinPublicKey, keys.encryptionPublicKey), token, info.value))
    .reduce((a, b) => a.merge(b));
  const [applied, indices] = new ledger.ZswapChainState().tryApply(offer);
  const state = applied.postBlockUpdate(T, 3_600n);
  const coins: Chain["coins"] = [];
  const byCommitment = new Map(infos.map((info) => [ledger.coinCommitment(info, keys.coinPublicKey), info]));
  for (const [commitment, index] of indices) coins[Number(index)] = byCommitment.get(commitment)!;
  const tree = new GroupedTree(hash);
  for (const coin of coins) tree.append(Uint8Array.from(Buffer.from(ledger.coinCommitment(coin, keys.coinPublicKey), "hex")));
  chain = { state, keys, token, coins, tree };
}, 120_000);

/** The one-use local state built from `path` alone (see the module comment), and its root. */
function localState(path: MerklePath, siblings: readonly Uint8Array[] = path.siblings): InstanceType<typeof ledger.ZswapLocalState> {
  const p = BigInt(path.position);
  let local = new ledger.ZswapLocalState();
  const left: bigint[] = [];
  for (let l = TREE_DEPTH - 1; l >= 0; l--) if (!path.goesLeft[l]) left.push(le(siblings[l]!));
  if (p > 0n) local = local.applyCollapsedUpdate(collapsedUpdate(0n, p - 1n, left));
  expect(local.firstFree).toBe(p);
  local = local.insertCoin(chain.keys, chain.coins[path.position]!);
  for (let l = 0; l < TREE_DEPTH; l++) {
    const sibling = le(siblings[l]!);
    if (path.goesLeft[l] && sibling !== 0n) {
      const start = ((p >> BigInt(l)) ^ 1n) << BigInt(l);
      local = local.applyCollapsedUpdate(collapsedUpdate(start, start + (1n << BigInt(l)) - 1n, [sibling]));
    }
  }
  return local;
}

/** Spends the coin at `path.position` from `local`, its value sent back to the same keys, and has the chain take it. */
function spend(local: InstanceType<typeof ledger.ZswapLocalState>, position: number): void {
  const coin = chain.coins[position]!;
  const [, input] = local.spend(chain.keys, { ...coin, mt_index: BigInt(position) }, 0);
  const back = ledger.createShieldedCoinInfo(chain.token, coin.value);
  const offer = ledger.ZswapOffer.fromInput(input).merge(
    ledger.ZswapOffer.fromOutput(ledger.ZswapOutput.new(back, 0, chain.keys.coinPublicKey, chain.keys.encryptionPublicKey), chain.token, back.value),
  );
  chain.state.tryApply(offer);
}

const roots = () => ({ size: chain.tree.size, closedRoots: chain.tree.closedRoots(), openRoot: chain.tree.openRoot() });
const pathAt = (position: number): MerklePath =>
  merklePath(hash, roots(), position, chain.tree.record(Math.floor(position / GROUP_SIZE)), { expectedRoot: chain.tree.root() });

describe("a path from a group's record and the groups' roots is accepted by the ledger", () => {
  it("the library's tree of the chain state's commitments has the chain's root", () => {
    expect(chain.tree.size).toBe(OUTPUTS);
    expect(chain.state.firstFree).toBe(BigInt(OUTPUTS));
    const fromChain = new ledger.ZswapLocalState().applyCollapsedUpdate(new ledger.MerkleTreeCollapsedUpdate(chain.state, 0n, BigInt(OUTPUTS - 1)));
    expect(fromChain.merkleTreeRoot).toBe(le(chain.tree.root()));
  });

  for (const [where, position] of [
    ["in a full group", 300],
    ["in the open group", 590],
    ["at position 0", 0],
  ] as const) {
    it(`a coin ${where} (position ${position}): the ledger's local state built from its path has its root, and the chain takes the spend`, () => {
      const path = pathAt(position);
      const local = localState(path);
      expect(local.merkleTreeRoot).toBe(le(path.root));
      expect(() => spend(local, position)).not.toThrow();
    });
  }

  it("control: one wrong sibling gives the local state another root, and the chain refuses its spend", () => {
    const path = pathAt(300);
    for (const level of [0, 7, 8, 9]) {
      const siblings = path.siblings.map((s, l) => (l === level ? Uint8Array.from(s, (b, i) => (i === 0 ? b ^ 1 : b)) : s));
      const local = localState(path, siblings);
      expect(local.merkleTreeRoot, `level ${level}`).not.toBe(le(path.root));
      expect(() => spend(local, 300), `level ${level}`).toThrow(/unknown coin tree root/);
    }
    expect(hex(path.root)).toBe(hex(chain.tree.root()));
  });
});
