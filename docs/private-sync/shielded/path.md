# A shielded coin's Merkle path: `paths`

To spend a shielded coin, a wallet proves that the coin's commitment is a leaf of the ledger's Zswap commitment tree,
under a root the ledger still accepts. `mod-shielded` serves what that proof needs under the name `paths`, given by its
submodule `mod-shielded-paths`, without learning which coin the wallet spends. This page says what the wallet reads,
when, in which order, and what it checks. How the tree is built, how a group's levels are hashed and how the 32 siblings are
assembled is common to the three ledger trees and is in [../common/merkle-path.md](../common/merkle-path.md); this page
uses its terms (group, closed root, open root, lower and upper siblings).

## What a wallet needs, and where each part comes from

| Part of the spend | From |
|---|---|
| The coin's position in the tree | The wallet: it found the coin in `file/commitments` and read its output ([generations-topic.md](generations-topic.md)) |
| The leaf | The wallet: bytes 0 to 30 of the coin's commitment, which it computes itself |
| The lower 8 siblings | The coin's group of 256 commitments, one record of the `paths` table, read by one PIR request |
| The upper 24 siblings | The roots of the full groups (`file/paths`) and the root of the group still filling (the manifest's `paths.openRoot`) |
| The root, and the tree's size | The manifest of the height read: `paths.root`, and `commitments.entries` |

The tree is cut at 256 positions: group g holds positions 256·g to 256·g + 255, and the coin at position p is in group
⌊p / 256⌋, slot p mod 256.

## The manifest

`paths` is in a `mod-shielded` manifest only while `commitments` is: the tree's size is `commitments.entries`, the
first free position after that height's block, and `paths` has no `entries` of its own. A manifest with `paths` and no
`commitments` is refused by the parser.

```jsonc
"commitments": { "fileBytes": 36, "tableBytes": 98, "entries": 38053, "tables": 1, "rows": 2048, "cols": 2048, "etag": "…" },
"paths":       { "fileBytes": 32, "tableBytes": 8192, "tables": 1, "rows": 2048, "cols": 4096,
                 "root": "…", "openRoot": "…", "etag": "…" }
```

- `root`: the tree's root after the height's block, 64 lower-case hex digits of its 32 little-endian bytes. It is the
  root `core-ledger-state` stored for that height (`zswap_root`): the server refuses to publish a `paths` whose tree does
  not reach it.
- `openRoot`: the root of the group still filling, group ⌊`commitments.entries` / 256⌋; 64 zero digits when the size
  is a multiple of 256.
- `tables`, `rows`, `cols`: the group table's shape at the height ([../common/table-layout.md](../common/table-layout.md)).
  A group record is 8,192 bytes, 4,096 cells: two column blocks of `ipir-sp-1`, stored side by side in one row, slots 0
  to 127 in the record's first block and 128 to 255 in its second. A group table is at most 8 column blocks wide.
- `etag`: the SHA-256 of `file/paths` at the height.

## `file/paths`: the closed roots

Entry g of `file/paths` (bytes 32·g to 32·g + 31) is the root of full group g. The file holds ⌊`commitments.entries` /
256⌋ entries at a height, and only grows: a full group's root never changes, so a wallet downloads each entry once.

- **At a first sync**, the whole file: about 1.25 MB at 10 million outputs (148 entries, 4.7 KB, on Mainnet at 38,053).
- **After that**, from the count it holds: `Range: bytes=<32 × held>-<32 × full − 1>`, where `full` comes from the
  newer manifest. The file route answers the current state; a range below a height's size is that height's bytes too.
- The new entries are not in the `generations` topic's message: a wallet reads them by range when it reads a newer
  manifest, as it does every public file (`changesSince` lists them), whether or not it reads the table then.

## When a wallet reads its group

The path is needed only to spend. The server requires no read of `paths`, at a sync or at any other time: a wallet
reads its coins' groups at a time of its own (the library's `readAt` of the name is `spend`, and `syncNames` does not
list it). It keeps the masks of every block of `paths` current at each sync, as for the names it reads then
([../common/masks.md](../common/masks.md)), so a read needs no masks of its own.

- **Recommended: a schedule of the wallet's own.** The wallet refreshes the paths of the coins it may spend about every
  `globalTtl` plus a large random margin, whether or not it is about to spend, and a spend takes the path its last read
  gave. Its reads then follow its schedule rather than its spends, so the server cannot match a read with a spend by
  their times.
- **A read for a spend.** A wallet may read the group when it is about to spend: when it holds no path for the coin,
  or holds one older than `shieldedRootTtl` (below). A read made right before a spend shows the server a `paths` call
  at height h from one connection and, a block or two later, a shielded transaction whose root is h's, so the server
  can tie that connection to that transaction.

## Reading the coin's group

At the height h of a manifest the wallet holds, when it reads (above):

1. **Its place.** `pathOf(manifest, "paths", position)` (`src/private-sync/tables/derive.ts`) gives the group, its table
   k = group mod N, its row, its two column blocks and its first column. On Mainnet's figures, position 30,000 is group
   117, row 117 of table 0, blocks 0 and 1.
2. **The masks.** The masks of every block of `paths` the route serves, blocks 0 to `cols` / `ring` − 1 of every
   table, at height h (`masksToDownload(manifest, ["paths"])`, `GET /mod-shielded/<h>/masks/paths/<k>/<b>`): never
   only the two blocks of its group, which would tell the server where its coin is. A wallet keeps them current at
   each sync, downloading only the blocks that changed and those served since
   ([../common/masks.md](../common/masks.md)), so at a read it holds them already. The client's masks
   file of a table is put together from its blocks' masks as
   [../ipir-sp/request-and-answer.md](../ipir-sp/request-and-answer.md) gives it: the header, every block's first mask
   in block order, then every block's second mask. A group table is two blocks wide at least, so the blocks' masks
   laid one after another do not decode.
3. **The call.** One request for its group's row, in a call to `POST /mod-shielded/<h>/query/paths`
   ([../common/calls.md](../common/calls.md)): a full call of 32 requests (⌈32 / N⌉ to each table), the wallet's
   groups padded with dummies, or a short call of its groups alone. Recommended: a full call when the wallet reads the
   groups of many coins (a scheduled refresh), a short call when it needs one group (a coin received since). A short
   call shows the server how many groups the wallet reads in each table; a second call to `paths` at one height shows
   that it reads more groups in one table than a call holds, ⌈32 / N⌉
   ([../common/calls.md](../common/calls.md#full-or-short-what-the-server-learns)).
4. **The record.** The decoded row's cells, from the record's first column, 4,096 cells, give its 8,192 bytes
   (`recordOfRow`): slot s is bytes 32·s to 32·s + 31, the commitment stored at position 256·g + s, and zeros past the
   tree's size.
5. **The path.** Check that slot p mod 256 holds the coin's own commitment, all 32 bytes; then assemble the path with
   the closed roots held, the manifest's `openRoot` and the tree's size, requiring it to lead to the manifest's `root`
   (`merklePath(hash, { size, closedRoots, openRoot }, position, record, { expectedRoot: root })`,
   `src/private-sync/merkle/path.ts`, the steps of [../common/merkle-path.md](../common/merkle-path.md)).

A coin received in the last block of h is in the group still filling: its record holds the commitments up to the
tree's size and zeros after them, its group's root is `openRoot`, and its path is accepted by a spend that reaches the
chain after h, from the next block on.

## What authenticates a path

- **The decoded record is not authenticated by its decoding.** A forged or stale answer, or masks of another height,
  decode with no error to other cells. What authenticates it is the path: the slot must hold the wallet's own
  commitment, the record must hash to its group's closed root (or to `openRoot`), and the 32 siblings must lead to the
  manifest's `root`. A wrong record, wrong closed roots, masks of another height or a stale answer fail one of these.
- **The manifest's `root` is the server's word.** The ledger takes a spend only against a root among its own past
  roots, so a wrong root cannot spend anything: it makes the spend fail. A wallet with another view of the chain (a
  node, a second server) can compare the root before it proves.
- **A memo of upper nodes** (`UpperMemo`, made for this tree of this chain) keeps only nodes from a path that led to the
  expected root.
- **A wallet cannot make a server give it a right path.** A server that answers wrong denies the spend: the wallet's
  check fails and it holds no path for the coin. It sends no call because the check failed (a call made after a
  failure would show the server that it failed): its next read of `paths`, made when it reads anyway, reads the
  coin's group again.

## How long a path stays valid, and refreshing it

The ledger accepts a shielded spend whose root is among the roots of the last `shieldedRootTtl` seconds: 3,600 under
ledger 8, `global_ttl` from ledger 9 on (1,209,600 s, 14 days, on Mainnet, Preprod and Preview). The manifest gives
`globalTtl` at its height; the core's parameters route gives `shieldedRootTtl`
([../common/parameters.md](../common/parameters.md)). A path from a height whose block time is older than that does
not spend. On the recommended schedule, about every `globalTtl` plus a margin, the path a wallet holds is older than
`shieldedRootTtl` during each margin (under ledger 8, an hour after its read): a spend then needs a refresh first, a
read for a spend ([above](#when-a-wallet-reads-its-group)).

A refresh brings a path to a newer height, at the wallet's scheduled refresh or for a spend:

1. Read the newest manifest.
2. Read the new entries of `file/paths` from the count held; a wallet that keeps the file and the masks of `paths`
   current at each sync holds them already.
3. Read the coin's group again in a padded call at the newer height, whether it was full or still filling at the older
   height (recommended): a read made only for a group still filling shows the server that group, group
   ⌊`commitments.entries` / 256⌋ of the older height, and so places the coin among its 256 positions and dates it to
   the blocks that filled it. A group still filling at the older height has a new record and root; a full one has the
   same record, and the new read of a full group must give the record held.
4. Assemble the path again against the newer `root`. The siblings to the left of the path are full groups' roots and
   never change (a memo keeps them); those to the right change only in the subtree holding the open group.

## What a read shows the server

A group read shows its height and that a wallet read `paths` then; never which group: the call's size is the same for
any group, and the masks are every block's, kept current at each sync. A refresh sends the same requests whatever the
wallet holds: the manifest, the file's new entries, and one padded call. What a read's time shows is in
[When a wallet reads its group](#when-a-wallet-reads-its-group): on a schedule of the wallet's own, nothing of when it
spends; right before a spend, the spend that follows.

A spend shows a height too. A shielded input carries the root its path leads to (the ledger's `merkle_tree_root`),
which is the root of the heights at which the tree had that size; a server that kept which connections read `paths`
at those heights can tie the spend to them, whenever the spend comes.

## On the server

`mod-shielded-paths` (`src/features/mod-shielded-paths/`) holds the tree in memory with the ledger's own hash (the
vendored `v9` package, loaded once on the main thread) and reads the shielded outputs `core-ledger-state` stored. It
keeps no table in the database. What follows is the module library's path builder
(`src/private-sync/tables/module/paths/`), given the Zswap tree's rows.

- **A block**: its outputs are appended at the tree's next positions, the tree's size and root must equal those stored
  for the height, the roots of the groups it closed are appended to `file/paths`, and its commitments go to the group
  table. A root that differs drops the submodule: `paths` leaves the manifest and its routes answer 404, and a wrong
  path is never published. A block of 3 outputs costs about 33 node hashes, one of 1,200 about 1,230 (some 46 µs a
  hash on an Apple M4 Max).
- **A start** opens `file/paths` and checks it against the chain. A restart restores the tree from the file's roots and
  the open group's commitments (one hash a full group, under 2 s at 10 million outputs). A first start, or a file
  behind, hashes each missing full group once from the stored commitments, about 12 ms a group, and writes their roots
  in pieces that end at a block's end, so a stop continues from the file: about 2 s on Mainnet today, about 8 minutes
  at 10 million outputs, during which the module answers `503 not-ready`. The tree's root must then be the stored
  root, or the start fails and `paths` is absent.

## Vectors

[`test/private-sync/vectors/shielded-path/groups.json`](../../../test/private-sync/vectors/shielded-path/groups.json):
from a ledger chain with two full groups and an open one, at two heights, the manifest, `file/paths`, and for a
position in a full group and one in the open group its place, the record cut from the decoded row, the 32 siblings
with their directions and the root; both positions again at the later height, as a refresh reads them: the full
group's record unchanged, the open one's group closed since. Read by
[`vectors.test.ts`](../../../test/features/mod-shielded-paths/vectors.test.ts). The Mainnet cases of the tree itself
are [`test/private-sync/vectors/merkle-path/`](../../../test/private-sync/vectors/merkle-path/).
