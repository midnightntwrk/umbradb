import { GROUP_SIZE, NODE_BYTES } from "../../../src/private-sync/merkle/index.js";
import { callLayout, type Manifest, pathOf, treeSize } from "../../../src/private-sync/tables/index.js";
import type { GroupRead } from "../../private-sync/tables/module/paths/path-wallet.js";
import { type Coin, type DustChain, fieldBytes, ledger, PARAMETERS } from "./dust-chain.js";

/**
 * The test wallet's check of its Dust chains through `paths`, as `docs/private-sync/dust/commitment-path.md` describes it.
 * The spend file a real wallet walks is another submodule's; here the chain's stored spend rows up to a height stand for
 * it, matched as the file is: on the first 4 bytes of a coin's nullifier.
 *
 * - **The walk needs no call.** From each chain's start coin (its first coin, or the coin the last sync ended it at),
 *   every spend entry after a coin's position whose 4 bytes are the coin's nullifier's opens a branch: the coin that
 *   spend would have made is derived (`successorDustUtxo` with the entry's declared time, fee and position) and walked
 *   on in turn. Every coin the walk reaches is kept, the start coin with them: each is the last coin of one branch, the
 *   one in which every match after it is another owner's.
 * - **One call settles them.** The groups of every coin kept, of every chain, go in one padded call at the height of the
 *   spend file walked. A coin passes when its group's slot holds the commitment the wallet computed for it (all 32
 *   bytes). A chain ends at the coin reached from its start through coins that passed and from which no coin passed.
 *   A coin derived from another owner's entry fails, its slot holding that owner's coin, and nothing derived from it is
 *   followed.
 * - **What does not fit waits.** A coin at or past the tree's `leaves` is not checkable at that height, and the coins
 *   whose groups do not fit the call's requests are left out of it: the chain ends at the last coin that passed, and the
 *   next sync walks on from there. A coin that failed is dropped; the next sync derives it again from the chain's last
 *   coin and checks it in that sync's own call.
 * - The wallet sends one call at every sync, whatever its chains did.
 */

/** Reads the groups of `positions` at `manifest`'s height, in one padded call. */
export type GroupReader = (manifest: Manifest, positions: readonly number[]) => Promise<readonly GroupRead[]>;

/** A chain walked to a height. */
export interface WalkedChain {
  readonly name: string;
  /** Its last coin found. */
  readonly coin: Coin;
  /** Its position: the start coin's, or the last coin's that passed after it. */
  readonly position: number;
  /**
   * `checked`: its last coin passed, and every coin after it was read and failed; `not-checkable`: a coin after it is at
   * or past `leaves`; `waiting`: a coin after it (or the start coin itself) did not fit the call; `refused`: its start
   * coin was read and failed.
   */
  readonly status: "checked" | "not-checkable" | "waiting" | "refused";
  /** The positions of the coins kept after the start coin. */
  readonly steps: readonly number[];
  /** The positions of the coins read that failed, in the walk's order. */
  readonly dropped: readonly number[];
  /** The read of its last coin's group, which gives the coin's lower siblings to pay a fee; absent when not read. */
  readonly read?: GroupRead;
}

/** What a walk did: each chain, and the positions each call read (one call). */
export interface Walk {
  readonly chains: readonly WalkedChain[];
  readonly calls: readonly (readonly number[])[];
}

/** How a walk is made. */
export interface WalkOptions {
  /** The height of the spend rows walked: the manifest's by default. */
  readonly spendsHeight?: number;
  /** The coin each chain starts from, by name: its first coin by default. */
  readonly from?: ReadonlyMap<string, Coin>;
  /** The most rows of each table the call reads: the call's requests a table by default. */
  readonly requests?: number;
}

/** Whether the record's slot of `position` holds all 32 bytes of `commitment`. */
export function slotHolds(read: GroupRead, commitment: Uint8Array): boolean {
  const slot = read.position % GROUP_SIZE;
  return Buffer.from(read.record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES)).equals(Buffer.from(commitment));
}

/** A coin the walk reached: its position, the commitment the wallet computes for it, and the coins derived from it. */
interface Reached {
  readonly coin: Coin;
  readonly position: number;
  readonly commitment: Uint8Array;
  readonly next: Reached[];
  read?: GroupRead;
}

/** The coins of `root` in the walk's order: by depth, then by the spend entries' order. */
function inOrder(root: Reached): Reached[] {
  const out: Reached[] = [];
  for (let queue = [root]; queue.length > 0; ) {
    const coin = queue.shift()!;
    out.push(coin);
    queue.push(...coin.next);
  }
  return out;
}

/** Walks chains `names` of the wallet with the spend rows stored up to a height, and checks them at `manifest`'s height (see the module comment). */
export async function walkChains(chain: DustChain, names: readonly string[], manifest: Manifest, read: GroupReader, options: WalkOptions = {}): Promise<Walk> {
  const spendsHeight = options.spendsHeight ?? manifest.height;
  const leaves = treeSize(manifest, "paths");
  const rows = chain.spendRows.filter((r) => r.height <= spendsHeight);

  // The walk, from the spend rows alone: every match opens a branch.
  const roots = names.map((name) => {
    const first = chain.coins[chain.chains.get(name)![0]!]!;
    const key = chain.keyOf(first.owner);
    const generation = chain.records[first.generation]!;
    const reach = (coin: Coin): Reached => {
      const position = Number(coin.mtIndex);
      const prefix = Buffer.from(fieldBytes(ledger.dustNullifier(coin, key)).subarray(0, 4));
      const next = rows
        .filter((r) => r.position > position && prefix.equals(Buffer.from(r.nullifier.subarray(0, 4))))
        .map((r) => reach(ledger.successorDustUtxo(coin, new Date(r.declaredTime * 1000), r.fee, BigInt(r.position), generation, key, PARAMETERS)));
      return { coin, position, commitment: fieldBytes(ledger.dustCommitment(coin)), next };
    };
    return reach(options.from?.get(name) ?? first.coin);
  });

  // The call: every coin reached, in each chain's walk order, while its group fits the call's requests.
  const room = options.requests ?? callLayout(manifest, "paths").requestsPerTable;
  const chosen = new Map<number, Set<number>>();
  const inCall: Reached[] = [];
  for (const root of roots) {
    for (const coin of inOrder(root)) {
      if (coin.position >= leaves) continue;
      const { table, row } = pathOf(manifest, "paths", coin.position).place;
      const taken = chosen.get(table) ?? new Set<number>();
      if (!taken.has(row) && taken.size >= room) continue;
      taken.add(row);
      chosen.set(table, taken);
      inCall.push(coin);
    }
  }
  const positions = inCall.map((c) => c.position);
  const groups = await read(manifest, positions);
  inCall.forEach((coin, i) => (coin.read = groups[i]));

  // Each chain's end: from its start, through the coins that passed.
  const passed = (coin: Reached): boolean => coin.read !== undefined && slotHolds(coin.read, coin.commitment);
  const chains = roots.map((root, i): WalkedChain => {
    const name = names[i]!;
    const dropped = inOrder(root)
      .filter((c) => c.read !== undefined && !passed(c))
      .map((c) => c.position);
    const end = (at: Reached, status: WalkedChain["status"], steps: number[]): WalkedChain => ({
      name,
      coin: at.coin,
      position: at.position,
      status,
      steps,
      dropped,
      ...(at.read === undefined ? {} : { read: at.read }),
    });
    if (root.read === undefined) return end(root, root.position >= leaves ? "not-checkable" : "waiting", []);
    if (!passed(root)) return end(root, "refused", []);
    const steps: number[] = [];
    let at = root;
    for (;;) {
      const next = at.next.filter(passed);
      if (new Set(next.map((c) => c.position)).size > 1) {
        throw new Error(`chain ${name}: two coins after ${at.position} passed the check, at ${next.map((c) => c.position).join(" and ")}`);
      }
      if (next.length === 0) break;
      at = next[0]!;
      steps.push(at.position);
    }
    const unread = at.next.filter((c) => c.read === undefined);
    const status = unread.length === 0 ? "checked" : unread.some((c) => c.position >= leaves) ? "not-checkable" : "waiting";
    return end(at, status, steps);
  });
  return { chains, calls: [positions] };
}
