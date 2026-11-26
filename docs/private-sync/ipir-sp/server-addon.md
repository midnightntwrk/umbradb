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

## The cells a compile takes, and when its block is put in place

- **A compile and a preparation take the block's cells when they are called.** `compileBlock(block)` compiles the
  block's cells as written at the call; `prepareBlock(block, { cells?, runs? })` compiles the cells given, or the
  block's cells as written at the call, with the runs written over them. A write made after the call, even on the
  same tick, does not reach the compile; it stays pending (`info().pending`) until the block is compiled again, and
  it makes `serve` refuse a prepared block of that block ("prepare it again").
- **`compileBlock` puts its block in place in the step that settles its promise**, on the JavaScript thread. Code
  that runs before that step (answers called, `masks()`, `publishedMasks()`, `info()`) sees the block's old state;
  code after it sees the new one. When later cells of the block were served while it compiled (another compile, or a
  prepared block), it is dropped instead: its result says `dropped: true`, and its masks are the block's served now.
- **A table's compiles and preparations run one after another**, in the order they were called, on the add-on's
  main pool; another table's run beside them. So answers wait behind at most one block's compile of each table.
- **`prepareBlock` puts nothing in place.** `serve(prepared)` puts a set of prepared blocks in place together, at
  once and on the calling thread: an answer called before it sees none of them, one called after sees all.
- **A build** puts its table in place when its promise resolves; before that there is no table.

## The two pools a table's work runs on

- **Answers, compiles and preparations run on the main pool**, sized to the cores (`RAYON_NUM_THREADS` as rayon reads
  it), at the process's priority. **A build runs on the build pool** unless its caller asks for the main pool
  (`build({ …, pool: "main" })`, for a build that nothing answers beside, such as a start): a build takes no thread of
  the main pool unless asked to, so answers keep their threads during a rebuild. A table is the same, byte for byte,
  whichever pool built it (`info().pool` says which).
- **The build pool's size is fixed at its first use** (a build, or `pools()`): a quarter of the cores, at least one
  and no more than the main pool's threads, or `load({ buildThreads })` given before that use. A later `load` with
  another size is refused (`invalid`); the size in force is accepted again.
- **Builds queue.** A pool's builds run one after another, in the order they were asked for, each with the whole
  pool: `pools()` counts, per pool, the build running (at most one) and the builds waiting behind it. A build asked
  for while six others wait resolves after them; a caller that needs one table first asks for it first.
- **A build's result may carry a warning**: once a process, the first build after the build pool was made says when
  its threads could not lower their priority (they then run at the priority they had); it is passed to
  `load({ onWarning })` too, and `pools().build.warning` keeps it.
- **`pools()` waits for no thread**, of either pool: the main pool's priority is read when the add-on is loaded,
  before it has any work. It may be called from a request handler.

## Prepared blocks

- **A prepared block is its table's.** Its number is unique in the process: `serve` and `discard` on another table
  refuse it (`invalid`) and leave it alone.
- **A serve drops the prepared blocks it makes stale.** Once a block is served, the table's other prepared blocks of
  that block were made from cells it no longer has and could never be served: they are dropped, and the serve's
  result lists them (`dropped`).
- **A table keeps at most its capacity of prepared blocks**, counting the preparations still compiling; one more is
  refused (`invalid`) until one is served or discarded.

## The answer backend

- **A step is put in place whole.** A build, a block put in place by `compileBlock` and a set served by `serve` change
  the table under one lock, then tell the answer backend of the step in one call (`AnswerBackend::changes`, which by
  default passes each change to `changed`). Neither may block: a device's upload is queued, not awaited.
- **A backend that fails when told does not undo the step.** The set stays served whole; the backend is marked failed
  for that table, and the CPU, which keeps every block, answers the table's calls from then on, each answer with a
  warning. The step's result carries a warning too (`warnings`, and the layer's `onWarning`). A build whose backend
  fails when told of the new table fails (`failed`), and leaves nothing behind.
- **A backend that fails when it answers** (a GPU lost, a buffer it refuses, also while it was copying blocks a step
  served) is not a refusal: the CPU answers that call, with a warning, and the table is answered by the CPU until its
  next step, as when its backend fails when told; the call after that step places it on the backend again, at most
  three times in a row (a call the backend answers starts the count over), and after the third failure in a row the CPU
  keeps it until it is rebuilt. A lost device gets no table again until the process restarts (`backends()` says
  `lost`). `info()` says which backend answers a table and why (`backendReason`). An answer is never lost to a device,
  and its bytes do not depend on the backend.
- **A change of placement is said once**: the answer that made or met it carries it (`placement`), and it is passed to
  `load({ onWarning })`; the answers in between carry their warning in their result only.
- **A step reaches a GPU whole.** The GPU backend records a step's blocks at once when it is told, returns, and copies
  them to the GPU together, in one submission, on a thread of its own or at the table's next call, once every call made
  against the blocks the GPU holds has been answered: a call made before a step is answered by the GPU, from the blocks
  it was asked against. The GPU answers a call only when it holds exactly those blocks; otherwise the CPU answers it.
  So an answer says the generation of the blocks it was made with, whichever backend made it.
- **A call the GPU answers is answered on the add-on's threads for device calls**, four of them, which wait while the
  device works; a call the CPU answers (a table on the CPU, or one whose GPU failed) is answered on the add-on's main
  pool and holds no thread for device calls. No worker of that pool waits for a device.

## Pairing an answer with the masks that decode it

- **Every table has a generation**: 1 when it is built, raised by one at each change of what its answers see (a block
  put in place by `compileBlock`, a set of blocks served by `serve`). A write, a preparation, a discard and a dropped
  compile do not raise it.
- **An answer says the generation it was made at** (`answer(call).generation`): the generation when `respond` or
  `answer` was called, whatever is put in place before it runs. **The masks say the generation they were read at**
  (`masks(block)`, `publishedMasks()`: `{ bytes, generation }`, read in one step), and so do `build`'s,
  `compileBlock`'s and `serve`'s results.
- **The masks of generation g decode the answers of generation g.** A caller that labels an answer (with a chain
  height, say) labels it with the generation the answer reports, not with the one it saw before or after the call.
  A block whose cells did not change keeps its masks from one generation to the next (`server-notes.md`).

## Answers in flight

- **An answer holds no thread of Node's own.** `respond` and `answer` check the call, copy it and take the table's
  served blocks when they are called, then answer on the add-on's main pool, which settles the promise. Node's file, DNS,
  `crypto` and `zlib` work goes on beside any number of answers.
- **A call holds 1 to 32 requests** (the profile's `callRequests`), each of the table's request length. A call that
  is not whole requests, or holds more, is refused with kind `refused` before it is copied or queued.
- **Answers in flight are bounded per process**: 64 by default, `load({ maxAnswersInFlight })` to change it (the
  bound is the process's, for the calls made after). Above it a call is refused at once with an `IpirSpError` of
  kind `busy`, nothing copied, queued or answered; the same call may be made again later. The sync modules' query
  routes have no refusal of their own for it: such a call reaches the client as UmbraDB's failure of the server,
  `500` with the code `internal-error`. `busy` is neither `refused` (the scheme refused the request: the client's
  mistake, 400) nor `failed` (the code failed).

## Errors and warnings

- **Every error is an `IpirSpError` with a kind**: `not-built` (the add-on is absent, does not load, or is of
  another interface or lacks a function the layer calls), `refused` (the scheme refused the call: 400), `busy`
  (answers in flight at their bound; a query route answers it 500), `invalid` (a use the table does not allow, or an
  argument of the wrong type), `released` (a table used after `release()`), `failed` (the add-on's code failed, or
  panicked).
- **A method that returns a promise never throws**: a bad argument rejects its promise, so `.catch()` sees it.
- **Warnings** (a backend that failed, the CPU answering) are in the results that carry them and are passed to
  `load({ onWarning })`; a handler that throws loses that warning, not the call's result.
