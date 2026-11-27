import { GROUP_SIZE, NODE_BYTES } from "../../../src/private-sync/merkle/index.js";
import { type Manifest, treeSize } from "../../../src/private-sync/tables/index.js";
import type { GroupRead } from "../../private-sync/tables/module/paths/path-wallet.js";
import { type Coin, type DustChain, fieldBytes, ledger, PARAMETERS, type StoredCoin } from "./dust-chain.js";

/**
 * The test wallet's check of its Dust chains through `paths`, as `docs/private-sync/dust/commitment-path.md` describes it.
 * The spend file a real wallet walks is another submodule's; here the chain's stored spend rows up to a height stand for
 * it, matched as the file is: on the first 4 bytes of a coin's nullifier.
 *
 * From each chain's first coin, every spend entry after the coin's position whose 4 bytes are the coin's nullifier's is
 * a candidate, never only the first: the coin it would have made is derived from it (`successorDustUtxo` with the
 * entry's declared time, fee and position). The candidates of every chain go in one padded call to `paths`; a candidate
 * whose group's slot holds the commitment the wallet computed is kept and the chain goes on from it; one that does not
 * is read once more at the latest height, then dropped (another owner's entry sharing the 4 bytes). A candidate at or
 * past the tree's `leaves` is not checkable yet. A chain with no candidate left ends at its coin.
 */

/** Reads the groups of `positions` at `manifest`'s height, in one padded call. */
export type GroupReader = (manifest: Manifest, positions: readonly number[]) => Promise<readonly GroupRead[]>;

/** A chain walked to a height. */
export interface WalkedChain {
  readonly name: string;
  /** Its last coin found. */
  readonly coin: Coin;
  /** Its position: the first coin's, or the last candidate's kept. */
  readonly position: number;
  /** `first-coin`: no spend kept; `checked`: its last coin passed the check; `not-checkable`: a candidate past `leaves`. */
  readonly status: "first-coin" | "checked" | "not-checkable";
  /** The positions of the coins kept, after the first. */
  readonly steps: readonly number[];
  /** The positions of the candidates dropped. */
  readonly dropped: readonly number[];
}

/** What a walk did: each chain, and the positions each call read. */
export interface Walk {
  readonly chains: readonly WalkedChain[];
  readonly calls: readonly (readonly number[])[];
}

/** Whether the record's slot of `position` holds all 32 bytes of `commitment`. */
export function slotHolds(read: GroupRead, commitment: Uint8Array): boolean {
  const slot = read.position % GROUP_SIZE;
  return Buffer.from(read.record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES)).equals(Buffer.from(commitment));
}

interface Candidate {
  readonly chain: number;
  readonly coin: Coin;
  readonly position: number;
  readonly commitment: Uint8Array;
}

/**
 * Walks chains `names` of the wallet with the spend rows stored up to `spendsHeight`, checking at `manifest`'s height
 * (`read`), and reading a refused candidate again at `latest`'s height (see the module comment).
 */
export async function walkChains(
  chain: DustChain,
  names: readonly string[],
  manifest: Manifest,
  read: GroupReader,
  options: { readonly spendsHeight?: number; readonly latest?: Manifest } = {},
): Promise<Walk> {
  const spendsHeight = options.spendsHeight ?? manifest.height;
  const leaves = treeSize(manifest, "paths");
  const rows = chain.spendRows.filter((r) => r.height <= spendsHeight);
  const first = names.map((name) => chain.coins[chain.chains.get(name)![0]!]!);
  const state = names.map((name, i) => ({
    name,
    stored: first[i]!,
    coin: first[i]!.coin,
    position: Number(first[i]!.coin.mtIndex),
    status: "first-coin" as WalkedChain["status"],
    steps: [] as number[],
    dropped: [] as number[],
    done: false,
  }));
  const calls: number[][] = [];
  while (state.some((s) => !s.done)) {
    const candidates: Candidate[] = [];
    state.forEach((s, i) => {
      if (s.done) return;
      const key = chain.keyOf(s.stored.owner);
      const prefix = fieldBytes(ledger.dustNullifier(s.coin, key)).subarray(0, 4);
      const matches = rows.filter((r) => r.position > s.position && Buffer.from(r.nullifier.subarray(0, 4)).equals(Buffer.from(prefix)));
      if (matches.length === 0) s.done = true;
      for (const row of matches) {
        const coin = ledger.successorDustUtxo(s.coin, new Date(row.declaredTime * 1000), row.fee, BigInt(row.position), chain.records[s.stored.generation]!, key, PARAMETERS);
        candidates.push({ chain: i, coin, position: row.position, commitment: fieldBytes(ledger.dustCommitment(coin)) });
      }
    });
    if (candidates.length === 0) break;
    const checkable = candidates.filter((c) => c.position < leaves);
    for (const c of candidates.filter((c) => c.position >= leaves)) {
      const s = state[c.chain]!;
      s.status = "not-checkable";
      s.done = true;
    }
    const positions = checkable.map((c) => c.position);
    calls.push(positions);
    const groups = await read(manifest, positions);
    const refused = checkable.filter((c, i) => !slotHolds(groups[i]!, c.commitment));
    let again: readonly GroupRead[] = [];
    if (refused.length > 0 && options.latest !== undefined) {
      calls.push(refused.map((c) => c.position));
      again = await read(options.latest, refused.map((c) => c.position));
    }
    const kept = new Map<number, Candidate>();
    checkable.forEach((c, i) => {
      const r = refused.indexOf(c);
      const passed = r < 0 || (again[r] !== undefined && slotHolds(again[r]!, c.commitment));
      const s = state[c.chain]!;
      if (!passed) {
        s.dropped.push(c.position);
        return;
      }
      if (kept.has(c.chain)) throw new Error(`chain ${s.name}: two candidates passed the check, at ${kept.get(c.chain)!.position} and ${c.position}`);
      kept.set(c.chain, c);
      void i;
    });
    state.forEach((s, i) => {
      if (s.done) return;
      const c = kept.get(i);
      if (c === undefined) {
        s.done = true;
        return;
      }
      s.coin = c.coin;
      s.position = c.position;
      s.status = "checked";
      s.steps.push(c.position);
      s.stored = { ...s.stored, coin: c.coin } as StoredCoin;
    });
  }
  return {
    chains: state.map((s) => ({ name: s.name, coin: s.coin, position: s.position, status: s.status, steps: s.steps, dropped: s.dropped })),
    calls,
  };
}
