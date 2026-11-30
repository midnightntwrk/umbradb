import { createHash } from "node:crypto";

import { firstCoinRecordParts } from "../../../src/private-sync/tables/index.js";
import { FirstCoinChain } from "./chain.js";
import { coinCommitment, elementBytes, elementOf, publicKeyOf } from "./ledger.js";

/**
 * The first-coins fixture world: a Dust era whose first coins belong to two test wallets (each a Dust key from a fixed
 * test seed, never a real wallet's) among other owners' coins, with one coin of another owner whose key shares wallet
 * A's 4 bytes (a false match of the map) and Nights spent over its heights; each coin's commitment computed with the
 * vendored ledger package and its real owner, as the Dust commitment tree holds it at the coin's position. A wallet
 * settles a match of the map by computing the commitment from the record with its own key and comparing it with the
 * world's at the record's position.
 *
 * Heights (the era begins at 2):
 * - 2: other, A's first, other (then `filler` more coins of others, to make the table wider); 3: the false match (A's
 *   4 bytes), other; 4: B's; 5 to 9: others drawn, one Night of
 *   another owner spent at 6; 8 also A's second; 10: A's third and B's second; 11: others;
 * - 12: the wallet's last sync; 13: A's first Night spent, and two others'; 14: A's third Night spent, and one other's;
 *   15: nothing; 16: a coin of A's created and its Night spent in the same block.
 */

const sha = (label: string): Uint8Array => Uint8Array.from(createHash("sha256").update(`first-coins fixture world/${label}`).digest());

/** A test wallet: its Dust public key, from a fixed test seed. */
export interface TestWallet {
  readonly name: string;
  readonly key: bigint;
  readonly keyBytes: Uint8Array;
}

export class FirstCoinWorld {
  readonly chain: FirstCoinChain;
  readonly a: TestWallet;
  readonly b: TestWallet;
  /** The key that shares A's 4 bytes and is not A's. */
  readonly falseKey: Uint8Array;
  /** The indexes of each wallet's first coins, and of the false match. */
  readonly indexes: { readonly a: number[]; readonly b: number[]; readonly falseMatch: number[] } = { a: [], b: [], falseMatch: [] };
  /** The wallet's last sync before it goes away, and the height it returns at. */
  readonly away = { from: 12, to: 15 } as const;
  /** Each first coin's index by its position in the Dust commitment tree. */
  readonly #byPosition = new Map<bigint, number>();
  readonly #commitments = new Map<number, Uint8Array>();

  /** `filler`: coins of other owners added to the first block after its three, to make the table wider. */
  constructor(options: { readonly filler?: number } = {}) {
    const wallet = (name: string): TestWallet => {
      const key = publicKeyOf(sha(`wallet ${name} seed`));
      return { name, key, keyBytes: elementBytes(key) };
    };
    this.a = wallet("A");
    this.b = wallet("B");
    const falseKey = sha("false match");
    falseKey.set(this.a.keyBytes.subarray(0, 4), 0);
    falseKey[31] = 0x11;
    this.falseKey = falseKey;
    const chain = new FirstCoinChain("first-coins fixture world", 2);
    this.chain = chain;
    const other = (label: string): Uint8Array => {
      const key = sha(`other ${label}`);
      key[31] = key[31]! % 0x70;
      return key;
    };
    const block = (owners: readonly ("a" | "b" | "false" | "other")[], spends: readonly number[] = []): void => {
      const start = chain.coins.length;
      const keys = owners.map((o, k) => {
        if (o === "a") this.indexes.a.push(start + k);
        if (o === "b") this.indexes.b.push(start + k);
        if (o === "false") this.indexes.falseMatch.push(start + k);
        return o === "a" ? this.a.keyBytes : o === "b" ? this.b.keyBytes : o === "false" ? this.falseKey : other(`${start + k}`);
      });
      chain.add({ coins: owners.length, owners: keys, spends: [...spends] });
    };
    block(["other", "a", "other", ...Array.from({ length: options.filler ?? 0 }, () => "other" as const)]); // 2
    block(["false", "other"]); // 3
    block(["b"]); // 4
    block(["other", "other"]); // 5
    block(["other"], [0]); // 6
    block([]); // 7
    block(["a", "other"]); // 8
    block(["other", "other", "other"]); // 9
    block(["a", "b"]); // 10
    block(["other"]); // 11
    block([]); // 12
    block([], [this.indexes.a[0]!, 2, 6]); // 13
    block(["other"], [this.indexes.a[2]!, 7]); // 14
    block([]); // 15
    block(["a"], [chain.coins.length]); // 16
    for (const coin of chain.coins) this.#byPosition.set(coin.position, coin.index);
  }

  /** The commitment the Dust commitment tree holds at `position`, if a first coin is there: its real owner's. */
  commitmentAt(position: bigint): Uint8Array | undefined {
    const index = this.#byPosition.get(position);
    if (index === undefined) return undefined;
    const known = this.#commitments.get(index);
    if (known !== undefined) return known;
    const coin = this.chain.coins[index]!;
    const commitment = coinCommitment(elementOf(coin.owner), firstCoinRecordParts(this.chain.recordAt(index, coin.height)));
    this.#commitments.set(index, commitment);
    return commitment;
  }

  /** The indexes of `wallet`'s first coins at `height`. */
  own(wallet: TestWallet, height: number): number[] {
    const list = wallet === this.a ? this.indexes.a : this.indexes.b;
    return list.filter((i) => i < this.chain.count(height));
  }
}
