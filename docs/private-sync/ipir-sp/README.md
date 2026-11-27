# IPIR+SP: the scheme a wallet reads records with

A wallet reads a record by PIR with IPIR+SP, the private information retrieval scheme of the Zcash wallet services:
it sends a request for one row of a table, and the server answers from the whole table without learning which row. The
first three pages are what a client implements; the rest are the server's side, for a reader who wants to know what
the server does.

## For a client

1. [setup-identifier.md](setup-identifier.md): the public setup of a table, derived from fixed inputs: the setup
   identifier without the column count, the query polynomials and the packing setup, and why a new column block
   changes nothing else.
2. [request-and-answer.md](request-and-answer.md): the request (`RNQ3`), the answer (`RNR2`) and the masks file
   (`RNP3`) byte by byte, their sizes, and how to build a request and decode an answer with the Rust client.
3. [wasm-client.md](wasm-client.md): the committed WebAssembly client, its interface export by export, what decoding
   checks and what it does not, how to rebuild it byte for byte, and its sizes and times.

## Where a client gets the code

- **The committed WebAssembly**, `native/ipir-sp/wasm/ipir-sp-client.wasm`, with its SHA-256 and the script that
  rebuilds it ([wasm-client.md](wasm-client.md)); it is not in the npm package.
- **The Rust client crate** of the repository, `native/ipir-sp/client/`, over the repository's copy of
  `ipir-native-client` with the setup without the column count ([origin.md](origin.md)); a native client builds it, or
  writes the formats again from these pages and checks itself against the vectors.
- **Examples outside this repository**, public: [universal-gpu-reinspire-client](https://github.com/midnight-experiments/universal-gpu-reinspire-client)
  (one Rust crate with UniFFI bindings for iOS and Android and a WebAssembly for the Web), and its three shells,
  [umbra-web-client](https://github.com/midnight-experiments/umbra-web-client),
  [umbra-ios-client](https://github.com/midnight-experiments/umbra-ios-client) and
  [umbra-android-client](https://github.com/midnight-experiments/umbra-android-client). They are not reviewed with
  these documents, and they build upstream's setup, which binds the column count: their requests carry another setup
  identifier than these servers' tables, which refuse them, until they take the setup without the column count.

## The server's side

4. [origin.md](origin.md): where the scheme's code comes from, its licences, and the five patches applied to it.
5. [server-notes.md](server-notes.md): how the server compiles a table one column block at a time, why the faster
   compile gives the same masks and answers, and why every answer backend (the server's cores or a GPU) gives the same
   bytes.
6. [server-addon.md](server-addon.md): what the code that calls the server's add-on may rely on: the arrays a call is
   given, compiles, pools, answers at earlier heights (made on the CPU whatever backend answers the table), the answer
   backend and a table's placement on it, generations, and errors.
7. [answer-at-a-height.md](answer-at-a-height.md): what a wallet may assume of an answer at an earlier height of the
   window, and how the server makes it, on its CPU.
8. [The patches' list](../../../native/ipir-sp/patches/README.md): what each patch to the copied crates changes, and
   why.
