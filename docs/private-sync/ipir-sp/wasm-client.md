# IPIR+SP: the wallet's WebAssembly client

A wallet reads one row of an IPIR+SP table without the server learning which: it builds a request for the row with
fresh randomness, sends it, and decodes the server's answer to the row's cells. On the Web this client is a
WebAssembly module, `native/ipir-sp/wasm/ipir-sp-client.wasm`, built from the Rust crate `native/ipir-sp/client/`
(the client half of the profile `ipir-sp-1`, over the repository's copy of `ipir-native-client`) and committed with
its SHA-256. This document gives its interface function by function, how to build a request and decode an answer
with it, and how to rebuild it byte for byte. The setup it expands is the one of `setup-identifier.md`.

| | |
|---|---|
| File | `native/ipir-sp/wasm/ipir-sp-client.wasm`, 183,479 bytes |
| SHA-256 | `b38f06c9c51be0d174441a667dafe640cb6893fd15df427bdf64052fefe7e95a` (`ipir-sp-client.wasm.sha256` beside it) |
| Imports | `env.fill_random` only |
| Exports | `memory` and the twelve functions below |
| Built by | `native/ipir-sp/build.sh wasm`, checked by `native/ipir-sp/build.sh --check` |

## An example

In TypeScript, through the layer `src/private-sync/ipir-sp/client/` (web APIs only; `node.ts` reads the file in Node):

```ts
import { instantiateIpirClient } from "./src/private-sync/ipir-sp/client/index.js";

// The page carries the digest of the file it trusts: the committed ipir-sp-client.wasm.sha256.
const bytes = await (await fetch("/ipir-sp-client.wasm")).arrayBuffer();
const ipir = await instantiateIpirClient(bytes, { sha256: CLIENT_WASM_SHA256 });

// The table's shape and masks come from the manifest of the height being read.
const table = ipir.client({ rows: 2048, cols: 4096, masks });
const { bytes: request, state } = table.request(1234); // 40,228 bytes
const answer = await send(request); // 11,332 bytes from the server
const cells = table.decode(state, answer); // Uint16Array of 4,096 cells: row 1,234
state.free();
table.free();
```

The same through the exports, as any host calls them (lengths in bytes; every argument and result is a `u32`, except
`decode`'s status, an `i32`):

1. `m = alloc(masks_len)`; copy the masks to `m`; `client = client_new(2048, 4096, m, masks_len)`; `dealloc(m,
   masks_len)`.
2. `out = alloc(request_bytes(2048))`; `state = request_new(client, 1234, out, 40228)`; send the 40,228 bytes at `out`.
3. `a = alloc(11332)`; copy the answer to `a`; `row = alloc(8192)`; `decode(client, state, a, 11332, row, 8192)`
   returns 0, and `row` holds 4,096 `u16` little-endian.
4. `request_free(state)`, `client_free(client)`, and `dealloc` of every block.

## The host import

`env.fill_random(ptr: u32, len: u32)` must fill the `len` bytes at `ptr` in the module's memory from a cryptographic
source (`crypto.getRandomValues`, at most 65,536 bytes a call, so the layer fills larger draws in pieces). It returns
nothing and must not call back into the module.

- Every request draws its randomness as its first draw: 32 bytes, the key of a ChaCha20 stream (`rand_chacha`'s
  `ChaCha20Rng::from_seed`) from which upstream's `NativeRequest::generate_with_rng` draws the request's secret, its
  key and its query, in that order. So a request is a function of the table's rows, the row and those 32 bytes: the
  Rust crate's `Client::request_from_randomness(row, bytes)` gives the same request. A wallet never chooses them; tests
  do, through the layer's `random` option.
- The upstream crates also draw when they build their NTT tables (spiral-rs's search for a primitive root: 32 bytes at
  the first `client_new` of an instance, and again after 64 KiB of that generator's output). That search keeps the
  smallest root whatever it draws, so those bytes change nothing in any output.
- The module zeroes the buffer before calling the import, and refuses a draw of 16 bytes or more that comes back all
  zero or equal to the previous such draw. A host that writes nothing, or gives the same bytes twice, makes the request
  fail with "OS entropy unavailable" instead of giving two requests one secret; the instance stays usable. A refused
  draw for the NTT tables at the first `client_new` aborts that call (upstream's generator panics): the instance traps.

## The exports

A failure returns 0 (a handle or a length) or -1 (a status) and leaves a message, UTF-8, at `error_ptr()` for
`error_len()` bytes, valid until the next failure. The instance stays usable after any failure. A panic aborts and the
call traps; the instance must not be used again (the layer refuses every later call and asks for a new instance).

A client and a request state are handles: non-zero `u32` numbers into tables inside the module, never addresses. A
handle is never given twice in an instance, so a freed handle, one that was never made, a state passed as a client, or
a state passed with a client that did not make it is refused with a message and is never read as memory. Every input
and output block must lie inside the module's memory, or the call is refused.

| Export | Arguments → result | What it does |
|---|---|---|
| `alloc` | `len` → `ptr` | Reserves `len` bytes, 8-byte aligned; 0 if it cannot. The host owns them until `dealloc` |
| `dealloc` | `ptr, len` | Releases a block `alloc(len)` gave; `len` must be the same. A 0 `ptr` is ignored |
| `request_bytes` | `rows` → `len` | 36 + 27,648 + ⌈49 × rows / 8⌉; 0 unless `rows` is a multiple of 2,048 from 2,048 to 32,768 |
| `response_bytes` | `cols` → `len` | 36 + 32 + ⌈22 × cols / 8⌉; 0 unless `cols` is a multiple of 2,048 from 2,048 to 524,288 |
| `masks_bytes` | `cols` → `len` | 36 + ⌈58 × cols / 8⌉; 0 for a column count `response_bytes` refuses |
| `client_new` | `rows, cols, masks, masks_len` → `client` | Expands the table's setup (`setup-identifier.md`) and loads its published masks, which must be `masks_bytes(cols)` bytes carrying that setup's identifier. The module keeps its own copy: the host may free `masks` after the call. 0 on a shape the profile refuses (rows × cols at most 2^30), masks of another length or another setup |
| `client_free` | `client` | Frees the client and every request state it made. An unknown handle is ignored |
| `request_new` | `client, row, out, out_len` → `state` | Draws 32 bytes of randomness, builds the request for `row` and writes it to `out`, which must be exactly `request_bytes(rows)` bytes. The state keeps the request's secret and its share of the decoding, computed now so that decoding is quick. 0 on an unknown client, a row outside the table, a buffer of another length or a refused draw |
| `request_free` | `state` | Frees the state and its secret. An unknown handle is ignored |
| `decode` | `client, state, answer, answer_len, out, out_len` → `0` or `-1` | Decodes the answer to `state`'s request, which `client` must have made, and writes the row's `cols` cells to `out` as `u16` little-endian (`out_len` = 2 × cols). The state stays: decoding again gives the same cells. -1 on an unknown client or state, a state of another client, a buffer of another length, or an answer that is not this table's answer to this request: another length, another setup identifier, another request's SHA-256, or masks other than the client's |
| `error_ptr`, `error_len` | → `ptr`, `len` | The last failure's message |

What the lengths count:

- **A request**: the magic `RNQ3`, the 32-byte setup identifier, the evaluation key (2 × 2,048 coefficients of 54
  bits, 27,648 bytes), then one 49-bit query coefficient a row.
- **An answer**: the magic `RNR2`, the setup identifier, the request's SHA-256, then one 22-bit coefficient a column.
- **The masks**: the magic `RNP3`, the setup identifier, then two 29-bit masks a column (all the first masks, then all
  the second).

## A request and the column count

The setup does not depend on the column count, so neither does a request: tables of one row count and any widths
accept the same bytes. Decoding does: an answer has one coefficient a column, and a state decodes only the answers of
the table its client was made for (the client's masks, and so its width). A wallet makes its requests for a height
from that height's manifest, so it decodes the width it asked. To read the same row from a table of another width, it
makes a client for that table; from the same randomness the request would be the same bytes.

## Rebuilding it

From `native/ipir-sp/`, with `rustup` (it installs the toolchain `rust-toolchain.toml` pins, 1.92.0, with the
`wasm32-unknown-unknown` target):

```sh
./build.sh --check   # builds it from nothing in target/check/ and compares it with the committed file and digest
./build.sh wasm      # builds it and writes wasm/ipir-sp-client.wasm and its .sha256
```

The bytes depend only on the sources and the toolchain:

- `cargo build --locked`: the committed `Cargo.lock`.
- The profile `wasm` of `Cargo.toml`: release, fat LTO, one codegen unit, `panic = "abort"`, no debug information,
  symbols stripped.
- `--remap-path-prefix` of the workspace folder (`/ipir-sp`), the cargo registry's sources (`/crates`) and the rustup
  home (`/rustup`), so no path of the machine stays in the binary.
- `--cfg getrandom_backend="custom"`, which sends `getrandom` 0.3's draws to the import (0.2's go there through its
  `custom` feature).

The workflow `ipir-sp.yml` runs `build.sh --check` on Linux. When the file was committed, `--check` on macOS gave the
same bytes twice in a row and from a copy of the folder at another path.

## Sizes and times

Measured in Node v24.9.0 on an Apple M4 Max (a shared machine, load average about 6.7), the median of 25 runs after
three to warm up, at 2,048 columns; making an instance of the module took 0.4 ms:

| Rows | Opening the table (setup and masks) | Building a request | Decoding an answer |
|---|---|---|---|
| 2,048 | 2.4 ms | 7.5 ms (7.3 to 7.8) | 0.05 ms |
| 32,768 | 2.6 ms | 30.8 ms (30.6 to 31.3) | 0.03 ms |

A request's time grows with the rows (one query coefficient a row). Building a request also computes its share of the
decoding, so a decode is quick; it grows with the columns.

## Test vectors

`test/private-sync/vectors/ipir-sp-client/`, written by the client crate's example `write_vectors` from the Rust
client and upstream's server (`NativeServer`, same setup), and read back by its test `vectors`:

- `requests.json`: at 2,048, 8,192 and 32,768 rows, for rows 0, one past the middle and the last, the 32 bytes of
  randomness (SHA-256 of ASCII `ipir-sp-client/vector/`, then `rows` and `row` as `u64` little-endian), the setup
  identifier, and the request's length, SHA-256, first 64 and last 32 bytes.
- `round-trips.json` with the `.bin` files it names: the tables 2,048 × 2,048, 2,048 × 4,096, 4,096 × 8,192, 8,192 ×
  2,048 and 32,768 × 2,048, each with its masks, and for the same three rows the request's randomness and SHA-256, the
  server's answer, and the row's true cells (their SHA-256 as `u16` little-endian, and the first and last four). Cell
  (row, col) of every table is the low 16 bits of `lowbias32(col × rows + row)`: `x ^= x >> 16; x *= 0x7feb352d; x ^=
  x >> 15; x *= 0x846ca68b; x ^= x >> 16`, with 32-bit wrapping products.

A client checks its requests against `requests.json` from the listed randomness, and its decoding against the
answers. The tests of `test/private-sync/ipir-sp/client/` do both through this WebAssembly.
