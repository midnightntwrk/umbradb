# A shielded coin's Merkle path: `paths`

To spend a shielded coin, a wallet proves that the coin's commitment is a leaf of the ledger's Zswap commitment tree,
under a root the ledger still accepts. `mod-shielded` serves what that proof needs under the name `paths`, given by its
submodule `mod-shielded-paths`, without learning which coin the wallet spends. This page says what the wallet reads,
in which order, and what it checks. How the tree is built, how a group's levels are hashed and how the 32 siblings are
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
- The new entries are not in the `generations` topic's message: a connected wallet reads them when it spends.

## Reading the coin's group

At the height h of a manifest the wallet holds:

1. **Its place.** `pathOf(manifest, "paths", position)` (`src/private-sync/tables/derive.ts`) gives the group, its table
   k = group mod N, its row, its two column blocks and its first column. On Mainnet's figures, position 30,000 is group
   117, row 117 of table 0, blocks 0 and 1.
2. **The masks.** The masks of every block of `paths` the route serves, blocks 0 to `cols` / `ring` − 1 of every
   table, at height h (`masksToDownload(manifest, ["paths"])`, `GET /mod-shielded/<h>/masks/paths/<k>/<b>`): never
   only the two blocks of its group, which would tell the server where its coin is. A returning wallet downloads again
   only the blocks that changed and those served since ([../common/masks.md](../common/masks.md)). The client's masks
   file of a table is put together from its blocks' masks as
   [../ipir-sp/request-and-answer.md](../ipir-sp/request-and-answer.md) gives it: the header, every block's first mask
   in block order, then every block's second mask. A group table is two blocks wide at least, so the blocks' masks
   laid one after another do not decode.
3. **The call.** One request for its group's row, in a padded call to `POST /mod-shielded/<h>/query/paths`
   ([../common/calls.md](../common/calls.md)): a full call of 32 requests (⌈32 / N⌉ to each table), or a short one.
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
([../common/parameters.md](../common/parameters.md)). A path from a height whose block time is older than that is
refreshed before the wallet proves:

1. Read the newest manifest.
2. Read the new entries of `file/paths` from the count held, and the masks of `paths` changed since.
3. Read the coin's group again, in a padded call at the newer height, **whether it was full or still filling at the
   older height**. A group still filling then has a new record and root; a full one has the same record, and it is
   read all the same: a read made only for a group still filling would tell the server that group, group
   ⌊`commitments.entries` / 256⌋ of the older height, and so place the coin among its 256 positions and date it to the
   blocks that filled it. A full group's record read again must equal the one held.
4. Assemble the path again against the newer `root`. The siblings to the left of the path are full groups' roots and
   never change (a memo keeps them); those to the right change only in the subtree holding the open group.

## What a read shows the server

A group read shows its height and that a wallet read `paths` then; never which group: the call's size is the same for
any group, and the masks downloaded are every block's. A refresh sends the same requests whatever the wallet holds:
the manifest, the file's new entries, the masks, and one padded call. A wallet that wants its read apart from its
spend reads earlier inside the root's window, or on a schedule of its own, and keeps the masks of every block of
`paths` served current at each sync, never only its own group's.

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
