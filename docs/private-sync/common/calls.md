# Padded calls

How a wallet reads a record by PIR: one padded call to a name's tables, `POST …/<height>/query/<name>`, and its answer. Every call of a name at a height is the same size, whatever the wallet reads, so the server learns nothing from it. What the requests and answers hold inside is the IPIR+SP scheme's, in its own documents; this document is their framing: how many requests, to which tables, in which order, each of which length.

This document is written by `scripts/private-sync/calls-documents.ts` from the code (`src/private-sync/tables/call.ts`, `routes.ts`) and the vectors; a test fails when it differs. Sizes are in bytes. A range [a, b) holds a but not b. The manifest's fields and rules are in [manifest.md](manifest.md); the masks in [masks.md](masks.md); what a route refuses in [refusals.md](refusals.md); what every query route shares in [binary-routes.md](binary-routes.md).

## The route

- `POST /<module>/<height>/query/<name>`: the module (`mod-shielded` or `mod-dust`), a height of the window (`oldestHeight` to `height` of the latest manifest), and a name with a table in that height's manifest: `commitments`, `nullifiers`, `paths` for `mod-shielded`; `paths`, `first-coins`, `generation-paths` for `mod-dust`.
- The body is the call's bytes, sent with `Content-Type: application/octet-stream` and its `Content-Length`.
- A query parameter `genesis`, required: the 64 lower-case hex digits of the genesis the wallet's files are of, the manifest's `genesis` (`…/query/commitments?genesis=<64 hex digits>`). A server of another chain answers `410 chain-changed`; a request without it is `400 invalid-request` (see [refusals.md](refusals.md)).
- The answer is `200`, `Content-Type: application/octet-stream`, with its `Content-Length` and no `ETag`.

## The body and the answer

Everything follows from the manifest of the height the route names. For the name, N is `<name>.tables` and R = ⌈`callRequests` / N⌉ requests go to each table (`callRequests` is 32 under `ipir-sp-1`).

- **The body** is N × R requests and nothing else: table 0's R requests, then table 1's, up to table N − 1's. Each request is `requestBytes(rows)` = 36 + 27,648 + ⌈49 × `rows` / 8⌉ bytes (40,228 at 2,048 rows): the scheme's 4-byte magic and the 32-byte setup identifier of its table, its key, and one 49-bit coefficient a row. There is no header and no count: the route names the height and the name, and that height's manifest fixes N, R and the request's length.
- **The answer** is N × R answers in the order of the requests: answer i of table k answers request i of table k. Each is `answerBytes(cols)` = 36 + 32 + ⌈22 × `cols` / 8⌉ bytes (5,700 at 2,048 columns): the magic and the setup identifier, the SHA-256 of its request, and one 22-bit coefficient a column. `cols` is the columns served at the height the route names, so the answer's length follows that height.
- Request i of table k is bytes [(k × R + i) × request, (k × R + i + 1) × request) of the body; its answer the same with the answer's length (`requestRange`, `answerRange`).

R and the requests of a call for each N:

| N | R | Requests |
|---|---|---|
| 1 | 32 | 32 |
| 2 | 16 | 32 |
| 3 | 11 | 33 |
| 4 | 8 | 32 |
| 5 | 7 | 35 |
| 6 | 6 | 36 |
| 7 | 5 | 35 |
| 8 | 4 | 32 |

A sync module splits a name into at most 8 tables, which the route's limit is declared for (below): it publishes no manifest with more (`servedState` refuses one, and the route answers `500` if it meets one). The manifest's parser takes up to 32 tables, one for each request of a call, so a client meets more than 8 only from a server whose route is declared for more.

## Lengths at the vector manifests

From [layouts.json](../../../test/private-sync/vectors/calls/layouts.json), which also gives the byte range of every request and answer:

| Manifest | Name | N | R | Shape | Request | Answer | Call | Answers |
|---|---|---|---|---|---|---|---|---|
| Shielded, Mainnet | `commitments` | 1 | 32 | 2,048 × 2,048 | 40,228 | 5,700 | 1,287,296 | 182,400 |
| Shielded, Mainnet | `nullifiers` | 1 | 32 | 2,048 × 2,048 | 40,228 | 5,700 | 1,287,296 | 182,400 |
| Shielded, Mainnet | `paths` | 1 | 32 | 2,048 × 4,096 | 40,228 | 11,332 | 1,287,296 | 362,624 |
| Dust, Mainnet | `paths` | 1 | 32 | 12,288 × 4,096 | 102,948 | 11,332 | 3,294,336 | 362,624 |
| Dust, Mainnet | `first-coins` | 1 | 32 | 2,048 × 2,048 | 40,228 | 5,700 | 1,287,296 | 182,400 |
| Dust, Mainnet | `generation-paths` | 1 | 32 | 2,048 × 4,096 | 40,228 | 11,332 | 1,287,296 | 362,624 |
| Shielded, 50 million outputs | `commitments` | 3 | 11 | 20,480 × 40,960 | 153,124 | 112,708 | 5,053,092 | 3,719,364 |
| Shielded, 50 million outputs | `nullifiers` | 2 | 16 | 16,384 × 43,008 | 128,036 | 118,340 | 4,097,152 | 3,786,880 |
| Shielded, 50 million outputs | `paths` | 2 | 16 | 24,576 × 16,384 | 178,212 | 45,124 | 5,702,784 | 1,443,968 |

## How many calls, and the dummies

A wallet lists the rows it reads: for each record, its table and row (`placeKey`; for a nullifier, `placeNullifierIn`). Then (`planCalls`):

- each table and row is read once, however many of the wallet's records lie in that row;
- in each table's share of R requests the wallet's rows come first, then dummies. A dummy asks a row drawn uniformly from [0, `rows`) by a cryptographic source, and is built by the same function as a real request, with a fresh secret of its own, so the two differ in nothing the server sees;
- a table with more than R of the wallet's rows needs more calls: as many calls as the largest ⌈rows of table k / R⌉, each of the same size. In [plans.json](../../../test/private-sync/vectors/calls/plans.json), 33 rows of one table of `commitments` (R = 32) give 2 calls;
- **a wallet with nothing to read still sends one call** to each name it queries. At a sync a wallet queries `commitments` and `paths` (shielded) and `paths`, `first-coins`, `generation-paths` (Dust). The nullifier table is read only to show where a coin was spent, at a time of the wallet's own (see [masks.md](masks.md)).

The wallet keeps the answers of its own rows (`splitAnswers`) and decodes each with its request's secret.

## A call is built for the height its route names

- **A split.** When a name gains a table at height h, a call at h − 1 still sends 32 requests to the one table and a call at h 16 to each of two. Each height's call sent at the other is refused `400 bad-call` when its length differs, which it does whenever the rows changed with the split. A split that kept the rows gives two calls of one length, 32 = 2 × 16 requests, and one setup identifier: a call built for one height and sent at the other is then answered from the other layout's tables. The server cannot tell; a client always builds a call from the manifest of the height its route names.
- **A new column block** (the same rows, `cols` one block more): the request's length is unchanged and each answer is 5,632 bytes longer, a call of 32 answers 180,224 bytes longer. The setup identifier does not depend on the columns, so a wallet's requests do not change with a new block; it decodes the answers with the `cols` of the height its route names.
- **An empty table** (0 entries, its smallest shape) is called as any other.

## The route's limit

The route takes a body of at most 8,221,968 bytes: the longest call of up to 8 tables the profile admits (36 requests, N = 6, of 228,388 bytes at 32,768 rows). A larger body is refused `413` with the code `request-too-large` in UmbraDB's own envelope, before it is read whole, and the connection is closed: check the length before sending. A body under the limit that is not the call's length at the height is `400 bad-call`. An answer is at most 51,906,960 bytes (36 answers at 524,288 columns).

## Test vectors

In `test/private-sync/vectors/calls/`; `test/private-sync/call-vectors.test.ts` runs them against the server's code. The JSON files a client runs against its own:

| File | Holds |
|---|---|
| [layouts.json](../../../test/private-sync/vectors/calls/layouts.json) | Per vector manifest and name with a table: N, R, both lengths, both totals, the bytes of every request and answer |
| [plans.json](../../../test/private-sync/vectors/calls/plans.json) | Read sets and the calls they give: per call and table its R rows and how many of them are the wallet's, the dummies drawn by a seeded source the vector names |

The HTTP exchanges, in the format of [binary-routes.md](binary-routes.md#vectors), use the small test profile `tiny` (ring 16, 8 requests a call, so a whole call is 688 bytes) and a stand-in scheme that hides nothing (a request carries its row in the clear after its 4-byte magic; an answer is a 4-byte magic, the first 4 bytes of its request's SHA-256, then filler). They show the framing, never IPIR+SP's bytes, whose vectors are the scheme's:

| Exchange | Shows |
|---|---|
| [call.txt](../../../test/private-sync/vectors/calls/call.txt) | TEST PROFILE tiny (ring 16, 8 requests a call), the stand-in scheme: a whole call to commitments at height 100 (8 requests of 86 bytes, row 3 then 7 dummies) answered with its 8 answers of 48 bytes (200). |
| [bad-call.txt](../../../test/private-sync/vectors/calls/bad-call.txt) | TEST PROFILE tiny: a body one byte short of a call to commitments at height 100 (400). |
