# Public files

How a wallet reads the public files of the private sync modules: by byte range, each range checked against the
state its manifest describes. The server's side is `src/private-sync/tables/files/`.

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
file holds `entries` × `fileBytes` bytes. A wallet asks for the entries it lacks: from the count it holds,

```http
GET /mod-shielded/file/commitments
Range: bytes=1080000-
If-Match: "3f0c…"
```

and gets `206 Partial Content` with those bytes and `Content-Range: bytes 1080000-1369907/1369908`. A range may be
cut into parts of any size; the server answers at most its route's limit at once, 8 MiB on the sync modules' file
routes (`FILE_READ_BYTES`), so a large download is several ranges (asking for more is refused with `429`).

`spends` has entries of different sizes, and no manifest gives its length in bytes. A wallet finds chunk k's start s
in entry k of `spends-chunks`, then reads `spends` from s in ranges of at most the route's limit, each with the same
`If-Match`: the first `Range: bytes=s-<s + limit − 1>`, each next one from the byte after the last it got, until the
file's last byte; the file's length is the total of the first answer's `Content-Range`. A range that ends past the
file is answered up to the file's end. `Range: bytes=<start>-` is answered only while what remains is within the
limit; past it, it is refused with `429`, never cut.

## `ETag`, `If-Match` and `412`

- A file's `etag` is the SHA-256 of its bytes at the height, in lower-case hex. The manifest gives it for each file;
  the server sends it quoted as the answer's `ETag`.
- The routes serve the newest state of each file. Send `If-Match: "<etag>"`, the manifest's, with every range: the
  server answers only when the file is still in that state, so every range read with one manifest comes from one state.
- **`412 Precondition Failed`**: the file has moved on since the manifest (a block was published). Read the manifest
  again (`GET …/manifest`), then ask again with its `etag`. For an append-only file it only means the file grew: the
  bytes below the older size are the same.
- **`416 Range Not Satisfiable`**: no byte of the range is in the file; `Content-Range: bytes */<size>` gives the
  file's size.
- A wallet holding a whole file can check it against its `etag`. Integrity otherwise comes from the roots a Merkle
  path is checked against, and from TLS.

## What a returning wallet downloads

| File | What it asks for |
|---|---|
| Append-only files of fixed-size entries | From the count it holds to the manifest's `entries` |
| `spends` | From the start of the chunk holding its next entry (entry e is in chunk ⌊e / 4,096⌋), read in `spends-chunks`, to the end |
| `spends-chunks` | From the count of chunks c it holds, `Range: bytes=<8 c>-`, decoded with `spendIndexStarts(bytes, c)`: a chunk's start is fixed once the chunk before it is full |
| `generation-paths` | The roots of the groups whose column blocks `changed` after the height of its copy, and the new ones at the end |
| `date-map` | Not needed again: it is read whole at a first sync only |

A wallet that kept up through the WebSocket messages has each block's new entries already and reads the files only at
a first sync or after a gap.

## On the server

- Each file keeps a record beside its data, written at each block that changed the file. A block that adds nothing to
  a file writes nothing to disk: its height still has a state, with the `etag` of the block before, which that
  height's manifest names.
- At a start, a module opens each file and reads its height: the last block that changed it, which can be below the
  module's own height. The module gives again every block after it; the blocks that added nothing add nothing again.
- At a new ledger era a module starts its files again from empty in a new directory, one per era: no file starts
  again from empty in place.

## Vectors

The date map's vectors are in [`test/private-sync/vectors/date-map/`](../../../test/private-sync/vectors/date-map/);
the server's tests of these files check each `etag` against the SHA-256 of the whole file after every block.
