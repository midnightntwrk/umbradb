# Merkle paths: groups of 256 and their roots

A wallet that spends a shielded coin, or pays a fee in Dust, proves that its coin is a leaf of one of the ledger's
Merkle trees. This page says how those trees are built, what the server publishes of them, and how a wallet assembles
and checks a coin's path from it. The same rules hold for the three trees:

| Tree | Served by | A position holds |
|---|---|---|
| Zswap commitment tree | `mod-shielded-paths` | A shielded coin's commitment |
| Dust commitment tree | `mod-dust-paths` | A Dust coin's commitment, a field element |
| Dust generation tree | `mod-dust-generation-paths` | The hash of a Night output's generation record, rewritten when that Night is spent |

The server's code is [`src/private-sync/merkle/`](../../../src/private-sync/merkle/); the wallet's half of it, in plain
TypeScript with the hash passed in, is [`path.ts`](../../../src/private-sync/merkle/path.ts).

## The tree

- Every tree has height 32: 2^32 positions, filled in order from position 0. Its size is its first free position.
- Every value below is a field element of BLS12-381's scalar field, written as 32 bytes, little-endian.
- **Inner nodes.** A node is Poseidon of its two children, the ledger's `transient_hash(&[left, right])`.
- **Empty subtrees.** A subtree that holds no filled position is 0 at every height and is never hashed. A node with one
  empty child is hashed with 0 in that child's place. A blank tree's root is 0. Note that `hash(0, 0)` is not 0: an
  empty subtree must be recognised from the tree's size, not computed.
- **Leaves.** A position stores a 32-byte value, and its leaf is that value's bytes 0 to 30 read as a field element:
  the value with its byte 31 set to 0 (the ledger's `degrade_to_transient`).

What each tree stores at a position, and so what its leaf is made from:

| Tree | Stored value | Its leaf |
|---|---|---|
| Zswap | The coin commitment, as the ledger's events give it | Bytes 0 to 30 of the commitment |
| Dust commitments | The Dust commitment, 32 bytes little-endian | Bytes 0 to 30: byte 31 of a Dust commitment is usually not 0, and the ledger drops it (it stores `upgrade_from_transient` of the commitment) |
| Dust generation | `transient_hash` over the record's five field elements, its byte 31 set to 0 | The stored value itself |

A generation record's five field elements, in order: the Night's value, the owner's Dust public key, byte 31 of the
Night's initial nonce, bytes 0 to 30 of that nonce (little-endian), and the time the Night was spent in seconds
(2^64 − 1 while it is unspent). When the Night is spent, the ledger rewrites that position's value in place.

## Groups of 256

The tree is cut into groups of 256 positions: group g holds positions 256·g to 256·g + 255. A group's root is the
node 8 levels above its leaves.

- **The group record** (8,192 bytes): the group's 256 stored values in slot order, 32 bytes each, zero for a position
  not filled yet. A wallet reads it by PIR, in one request, from the group table of the tree's module.
- **Closed roots**: the roots of the full groups, 32 bytes each, entry g for group g, in the module's public file
  `paths` (`generation-paths` for the generation tree), read by byte range. A full group's root never changes in the
  two commitment trees, so a wallet downloads each entry once. In the generation tree a rewrite changes its group's
  record and root: the manifest's `changed` says which column blocks changed, and the wallet downloads those groups'
  entries again.
- **The open root**: the root of group ⌊size / 256⌋, the group still filling, in the height's manifest (`openRoot`).
  It is 0 when the size is a multiple of 256.
- **The size and the root** of the tree at that height are in the same manifest.

## Assembling a path

For the coin at position p, at a height whose manifest gives the size, the open root and the root:

1. Its group g = ⌊p / 256⌋ and slot s = p mod 256. The group holds f = min(256, size − 256·g) filled positions.
2. Read group g's record by PIR. Take the leaves of slots 0 to f − 1 from it; the leaves of slots f to 255 are empty.
   Hash the group's levels with the empty-subtree rule: a node is 0 when its first slot is at or past f.
3. Check the group's root: it must be closed root g when f = 256, or the open root otherwise. A record that does not
   hash to it is refused.
4. **Lower siblings**, levels 0 to 7: at level l, the node (s >> l) xor 1 of the group's level l. Level 0's is the
   neighbouring leaf.
5. **Upper siblings**, levels 8 to 31: the groups' roots form the tree's top 24 levels. Group i's root is closed root i
   for a full group, the open root for group ⌊size / 256⌋, and 0 past it. At upper level u (tree level 8 + u) the
   sibling is the root of the groups (k·2^u to (k + 1)·2^u − 1) with k = (g >> u) xor 1, hashed with the same rule:
   0 when its first group starts at or past the size.
6. **Directions**: at level l the path's node is the left child when bit l of p is 0 (`goes_left`).
7. Hash the leaf up: `node = goes_left ? H(node, sibling) : H(sibling, node)` at each of the 32 levels. The result must
   be the manifest's root; a path that does not lead to it is refused.

The ledger's spend takes the path as the leaf and 32 entries of a sibling and its `goes_left` bit, from the leaf up.
A wallet that builds its spend with the ledger's own local state can give it the path as collapsed updates: one update
over positions 0 to p − 1 whose hashes are the left siblings (those whose `goes_left` is false), from the highest level
down, then the coin itself at p, then one single-hash update for each right sibling that is not 0. The local state's
root is then the path's root ([`ledger-path.test.ts`](../../../test/private-sync/merkle/ledger-path.test.ts) does this,
and the chain state takes the spend).

How long a path stays valid depends on its tree:

- **Zswap.** A spend must reach the chain while its root is still among the ledger's past roots, which it keeps for
  `global_ttl`, a ledger parameter, since the ledger 9 fork (under ledger 8 it kept them 3,600 seconds, whatever the
  parameter held: the core's parameters route gives the window in force as `shieldedRootTtl`). The `mod-shielded`
  manifest gives `global_ttl` in force at its height as `globalTtl` (1,209,600 seconds, 14 days, on Mainnet, Preprod
  and Preview). A spend's path leads to the root of a height younger than that: any such height whose manifest the
  wallet holds, not necessarily the one at which it read the coin's group ([Refreshing a path](#refreshing-a-path)).
- **The two Dust trees.** A Dust spend's commitment path and generation path must lead to the roots in force at the
  time the spend declares: the ledger looks up each tree's root at that time, not any root of a window. A wallet takes
  both paths from one height of `mod-dust` whose roots are those in force at the time it declares, itself no older
  than the Dust grace period (`dustGracePeriodSeconds` in the manifest's `parameters`).

## Refreshing a path

A path taken at an older height is refreshed at a newer one without starting over.

In the two commitment trees:

- The siblings to the left of the path are roots of full groups only, which never change: keep them. They belong to
  that tree of that chain and ledger era only (a new era's Dust commitment tree starts again from empty).
- The siblings to the right change only in the subtree that holds the open group: recompute them from the closed roots
  appended since (the file's entries from the count held) and the newer manifest's open root.
- A full group's record never changes either. A coin whose group was full when the wallet read its record has its path
  assembled against the root of any newer height from the record held, that height's closed roots and its open root,
  with no read: every part but the record is public. Only a group still open at the older height has a new record.

In the generation tree a rewrite changes its group's root, and so every node above that group. Any upper sibling, left
or right, changes when a group under it is marked changed: keep none of them, and recompute the upper siblings from the
closed roots downloaded again (the groups the manifest's `changed` marks) and the newer manifest's open root. For a
position in the open group this hashes its group (at most 255 nodes), about one node per full group of the tree, and
the 32 of the check: 224 node hashes at 10,392 positions (Mainnet's generation tree on 2026-11-23), 3,997 at a million.

In every tree:

- The lower siblings change only when the coin's group was still open at the older height, or, in the generation tree,
  when its group is marked changed. When a wallet reads a group's record is each tree's page's: a shielded coin's group
  once it is full, at a time of the wallet's own ([../shielded/path.md](../shielded/path.md#when-a-wallet-reads-its-group));
  the two Dust trees' groups in every sync's call ([../dust/commitment-path.md](../dust/commitment-path.md#refreshing),
  [../dust/generation-path.md](../dust/generation-path.md#reading-a-group-and-checking-the-wallets-slot)). A read made
  only when the record changed shows the server which group was open at the older height (or which changed group is
  the coin's), and so places the coin. A full group's record read again in a commitment tree must equal the one held.
- The new path must lead to the newer manifest's root. Keep a node only once the path it was hashed for led to that
  root: a node hashed from a damaged closed root would make every later path fail.

The library's [`UpperMemo`](../../../src/private-sync/merkle/path.ts) keeps the left siblings this way: it is made
for one named tree and refused by a call for another, cannot be made for the generation tree, and keeps a node only
from a call given the expected root that led to it.

## Vectors

[`test/private-sync/vectors/merkle-path/`](../../../test/private-sync/vectors/merkle-path/) holds two cases from
Mainnet's Zswap tree after block 3,499,992 (34,682 commitments): [`full-group.json`](../../../test/private-sync/vectors/merkle-path/full-group.json),
position 33,000 in full group 128, and [`open-group.json`](../../../test/private-sync/vectors/merkle-path/open-group.json),
position 34,600 in the open group 135 (122 positions filled). Each gives what a wallet is given (the size, the closed
roots, the open root, the position, the group record and the root, also as the node stored it) and what it computes
(the group's root, the leaf, the 32 siblings, the direction bits and the root). They are checked by
[`vectors.test.ts`](../../../test/private-sync/merkle/vectors.test.ts) with the ledger's hash.
