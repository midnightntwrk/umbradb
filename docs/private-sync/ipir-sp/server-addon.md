# IPIR+SP: what a caller of the server's add-on may rely on

The rules the server's add-on (`native/ipir-sp/node/`) and its TypeScript layer (`src/private-sync/ipir-sp/`, `load()`)
keep for the code that calls them: the table layer of the sync modules. Nothing here changes a request, an answer or
the published masks (`request-and-answer.md`).

## The arrays a call is given

- **Every array a call is given is read during the call only.** `build`, each part of a build given block by block,
  `prepareBlock` (its cells and its runs), `write` and `respond` copy what they need before they return. Once the
  call has returned, the caller may change the array, reuse it for something else, or detach its buffer (transfer
  it to a worker, `ArrayBuffer.prototype.transfer`): what the call does is what the array held when it was made.
- **One call copies at most 2^27 cells (256 MiB)**, two column blocks at 32,768 rows: about 15 ms of the JavaScript
  thread on the machine measured. A table of more cells is built block by block: `build({ blocks })` takes an
  iterable (or an async iterable) of parts, each one or more whole column blocks, and copies each part when it is
  given, before it asks for the next; the iterable may hand the same array again with the next part's cells. So a
  table of 2 GiB never needs one array of 2 GiB, nor more than one part of it at a time.
