# Public files

How a wallet reads the public files of the private sync modules: by byte range, from the bytes it holds to the file's
end, and how it checks its copy against the file's `ETag`. The server's side is `src/private-sync/tables/files/`.

A public file is served at `GET …/file/<name>` of its module (`mod-shielded`, `mod-dust`). Every file is a binary
route of UmbraDB's module API: it answers `Range` and `If-Match`, and gives its `ETag`. The manifest of each height
names, for each file, its `etag` and what its size follows from (`entries`, `fileBytes`).

## The files

| Module | Name | Entries | Written |
|---|---|---|---|
| `mod-shielded` | `commitments` | 36 bytes per shielded output, in tree order | Append-only |
| `mod-shielded` | `nullifiers` | The first 7 bytes of each nullifier, in chain order | Append-only |
| `mod-shielded` | `paths` | 32-byte roots of the full groups of 256 commitments | Append-only |
| `mod-shielded` | `date-map` | The date map ([date-map.md](date-map.md)) | Append-only |
| `mod-dust` | `spends` | The Dust spends in compressed chunks of 4,096 entries | The last chunk rewritten |
| `mod-dust` | `spends-chunks` | 8 bytes (u64, little-endian) per chunk: where it starts in `spends` | Append-only |
| `mod-dust` | `paths` | 32-byte roots of the full groups of the Dust commitment tree | Append-only |
| `mod-dust` | `generation-paths` | 32-byte roots of the groups of the generation tree | Changed in place |
| `mod-dust` | `first-coins` | The 4-byte first-coins map | Append-only |
| `mod-dust` | `first-coins-changes` | 8-byte records of the change log | Append-only |
| `mod-dust` | `date-map` | The date map | Append-only |

- **Append-only**: bytes are added at the end at a block; a range already written never changes. A cache in front
  of the server may keep any range of it.
- **The last chunk rewritten** (`spends`): full chunks never change; the last chunk, still filling, is written again
  as entries arrive, so the bytes from its start to the end change at a block. Where it starts is in
  `spends-chunks`.
- **Changed in place** (`generation-paths`): a group's root changes when a leaf of the group changes (a Night output
  spent sets its generation record's `dtime`), so any range may change. The manifest's `changed` gives, per column
  block of the name's table, the last height it changed.

## Fixed-size entries and byte ranges

A file of fixed-size entries carries no index: entry i is bytes i × `fileBytes` to (i + 1) × `fileBytes` − 1, and the
file holds `entries` × `fileBytes` bytes. A wallet holding the first N bytes of an append-only file asks for the bytes
after them, with no manifest and no `If-Match`:

```http
GET /mod-shielded/file/commitments
Range: bytes=1080000-
```

and gets `206 Partial Content` with those bytes, `Content-Range: bytes 1080000-1369907/1369908` and the file's `ETag`.

## Reading a file's tail

A tail read is one or more range answers that end at the file's last byte.

- **Read `Content-Range` on every `206`.** `bytes <first>-<last>/<size>` gives what the answer holds and the file's
  size. The answer reaches the file's end when `<last>` is `<size>` − 1.
- **A long range is answered in parts.** One answer carries at most the route's limit, 8 MiB on the sync modules' file
  routes (`FILE_READ_BYTES`). A range past it is answered `206` with its first 8 MiB and the `Content-Range` of what
  is sent: the wallet asks again from the byte after the last it received, `Range: bytes=<last + 1>-`, until an answer
  ends at the file's last byte. A request with no `Range` over the limit is refused with `429`: a wallet reads in
  ranges.
- **A block between two answers** changes nothing already read of an append-only file: the file only grows, and the
  next answer's `Content-Range` gives the new size.
- **`200`** to a range (a server or a cache that ignored it): the whole file; the wallet takes the bytes from N on.
- **`416 Range Not Satisfiable`** with `Content-Range: bytes */<size>`: no byte from N exists. A size equal to N means
  nothing new. A size below N means the file is not the one the wallet holds (another chain, a new ledger era, a
  server behind another): the wallet appends nothing and reads the manifest.
- **Whole entries.** For a file of fixed-size entries, the bytes a tail read brings, all its answers together, are a
  whole number of entries; a wallet appends nothing otherwise.

`spends` has entries of different sizes, and its last chunk is rewritten as entries arrive. A wallet holding e entries
finds chunk ⌊e / 4,096⌋'s start s in entry ⌊e / 4,096⌋ of `spends-chunks` and asks `Range: bytes=s-`, skipping the
entries of that chunk it holds. If the tail takes more than one answer, each further range names the first answer's
`ETag` in `If-Match`, since the chunk still filling may be rewritten between two answers: a `412` then means a block
landed, and the wallet reads again from the first chunk it does not hold whole ([../dust/spend-file.md](../dust/spend-file.md)).
`generation-paths`, changed in place, is read with the manifest's `etag` in `If-Match`
([../dust/generation-path.md](../dust/generation-path.md)).

## The `etag`

A file's `etag` hashes its bytes with the file's identity: the chain, the ledger era, the module and the file's name.
In lower-case hex:

```
etag = SHA-256( "umbradb-file-etag-1"          19 ASCII bytes
              ‖ 0x00
              ‖ genesis                        32 bytes
              ‖ era                            8 bytes, unsigned, little-endian
              ‖ length(module) ‖ module        1 byte, then ASCII ("mod-shielded", "mod-dust")
              ‖ length(name)   ‖ name          1 byte, then ASCII ("commitments", "spends-chunks", …)
              ‖ SHA-256(file bytes) )          32 bytes
```

- `genesis` is the manifest's `genesis`, its 32 bytes.
- `era` is the manifest's `eraFirstHeight` (the first block of the ledger era a `mod-dust` file begins at), and 0 for
  `mod-shielded`, whose manifest has none: its files never start again at a ledger era.
- `name` is the name the route serves the file at, `spends-chunks` included.
- The manifest names each file's `etag`; the file route sends it quoted as the answer's `ETag`, `spends-chunks`'s
  included, which no manifest names. Two servers at one height give the same `etag` for a file: they write the same
  bytes from the chain alone.
- Only the SHA-256 of the file's bytes depends on the file's size: the server keeps it as a running hash, so a block
  costs a hash of its new bytes, and a wallet hashes its copy once, then about a hundred bytes around that hash.

The vectors give the `etag` of every file name of both modules, with its inputs and the bytes hashed.

## Checking a copy against the `ETag`

A wallet holding a file from its first byte computes the `etag` again over its own copy, with the genesis and era of
the first manifest it read (and keeps), after the answer that reaches the file's end, or after a `416` whose size is
the bytes it holds:

- **Equal**: its copy is the server's file, of that chain and that era.
- **Different**: the wallet appends nothing of that read and keeps what it held. It reads the manifest: another
  `genesis` or `eraFirstHeight` means a new chain or a new ledger era, which starts its files again; otherwise it reads
  the file whole again.

The check is recommended to wallets, not required: a wallet may leave it out. `spends` is checked the same way when the
wallet keeps the file's bytes as it read them from the first entry. A file held from a start date's pointer, not from
its first byte, cannot be checked. The check shows the copy equals the server's file; it does not show the server
honest: integrity comes from the roots a Merkle path is checked against, and from TLS.

## `If-Match`, `412` and `416`

- The routes serve the newest state of each file. `If-Match: "<etag>"` asks for that state only: the server answers
  the range while the file is in it.
- **`412 Precondition Failed`**: the file has moved on (a block was published); the answer carries the current `ETag`
  and none of the file's bytes. A wallet sends `If-Match` where bytes may change between two reads: the further ranges
  of a `spends` tail, and `generation-paths` with the manifest's `etag`. An append-only file read by tail needs none.
- **`416 Range Not Satisfiable`**: no byte of the range is in the file; `Content-Range: bytes */<size>` gives the
  file's size and the answer carries its `ETag`.

## What a returning wallet downloads

| File | What it asks for |
|---|---|
| Append-only files of fixed-size entries | Its tail, `Range: bytes=<bytes it holds>-`; in a sync, to the manifest's `entries` |
| `spends` | From the start of the chunk holding its next entry (entry e is in chunk ⌊e / 4,096⌋), read in `spends-chunks`, to the end |
| `spends-chunks` | From the count of chunks c it holds, `Range: bytes=<8 c>-`, decoded with `spendIndexStarts(bytes, c)`: a chunk's start is fixed once the chunk before it is full |
| `generation-paths` | The roots of the groups whose column blocks `changed` after the height of its copy, and the new ones at the end |
| `date-map` | Not needed again: it is read whole at a first sync only |

A wallet that kept up through the WebSocket messages has each block's new entries already and reads the files only at
a first sync or after a gap.

## On the server

- Each file keeps a record beside its data, its size and the SHA-256 of its bytes, written at each block that changed
  the file. A block that adds nothing to a file writes nothing to disk: its height still has a state, with the `etag`
  of the block before, which that height's manifest names.
- At a start, a module opens each file and reads its height: the last block that changed it, which can be below the
  module's own height. The module gives again every block after it; the blocks that added nothing add nothing again.
- At a new ledger era a module starts its files again from empty in a new directory, one per era: no file starts
  again from empty in place.

## Vectors

The `etag` of every file name of both modules is in
[`test/private-sync/vectors/file-etag/`](../../../test/private-sync/vectors/file-etag/). The date map's vectors are in
[`test/private-sync/vectors/date-map/`](../../../test/private-sync/vectors/date-map/); the server's tests of these
files check each `etag` against the whole file after every block.
