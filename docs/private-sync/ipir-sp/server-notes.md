# IPIR+SP: how the server compiles a table

What a client can rely on about the server's side of a table. Nothing here changes a request, an answer or the
published masks; there are no test vectors for it.

## A column block is compiled alone

A table is a run of column blocks of 2,048 columns. The server compiles each block on its own: the block's hints, its
two published masks (two 29-bit values a column, 14,848 bytes a block) and the packing matrix it answers with depend
only on the table's public setup and that block's cells. The public setup depends on the rows and not on the column
count (`setup-identifier.md`), so a block compiles to the same bytes whatever the table's width and wherever the block
sits.

- At a new chain block the server compiles again only the column blocks whose cells changed.
- When a table needs room it gains a column block at the end, and the blocks it has are not compiled again.

For a client this means:

- **The masks of a block whose cells did not change never change.** A wallet keeps the masks it downloaded for such a
  block and downloads only the masks of the blocks that changed.
- **A table that gained a block** publishes the old blocks' masks unchanged. The published masks are a 36-byte header,
  then every block's first masks, then every block's second masks, each block's part 7,424 bytes; the new block's
  parts are added at the end of each half.
- The answer to a request is the blocks' answers in block order; the old blocks' parts of an answer are the ones a
  table without the new block gives to the same request.

The repository's checks show it at the production profile: tables put together from blocks compiled alone, after a
block is replaced and after a block is added, equal tables compiled whole byte for byte, and answer a request with the
same bytes (`native/ipir-sp/checks/README.md`, the checks of 0003).

## The faster compile gives the same masks and answers

The server may build the IPIR+SP crates with a faster compile of a column block (patch 0002, the Cargo feature
`fast-block-compile`). It computes the same words: every hint, mask and packing-matrix word is the one upstream's code
computes, so the published masks and every answer are byte-identical whichever build the server runs. A client cannot
tell the two apart and needs no setting for it. The repository checks it by digests of every word of a block's compile
at 2,048 to 32,768 rows, equal in both builds.

The client's own code (building a request and its keys, decoding an answer) is upstream's: a client builds the crates
without that feature, because two of the functions it changes also handle the wallet's secret
(`native/ipir-sp/patches/README.md`).

## Every answer backend gives the same bytes

A server answers on one of its answer backends: its cores, or a GPU (natively through CUDA on NVIDIA cards and
through Metal on Apple's GPUs, or through `wgpu`: Metal on macOS, Vulkan on Linux). A GPU computes the
same arithmetic in exact integer steps (every sum modulo 2^54, the same rounding to 22 bits, the same packing), so an
answer is byte-identical whichever backend made it, and a server moves a table between backends (a GPU that fails, a
table that does not fit) without a client noticing. A server checks it when it starts: its probe answers a call on a
small table on the GPU and on the CPU and uses the GPU only if the bytes are equal. The repository's tests compare
each GPU backend with the CPU at every shape of its test list: on a developer's machine with a GPU (both GPU backends
on a Mac, `cuda` and `wgpu` on an NVIDIA host), and in the repository's continuous integration on a software Vulkan
adapter (Mesa's lavapipe, which runs the `wgpu` kernels on the CPU), whose job fails when no adapter passes the probe
rather than skipping the comparison.

The same holds of where a column block is compiled: a block compiled on a GPU (natively through Metal on Apple's GPUs or
CUDA on NVIDIA cards, or through `wgpu` on Metal or Vulkan, when a chain block changes it) has the masks and compiled
matrix of the CPU's compile, word for word, so the masks file and the answers do not depend on it either. Its kernels
compute the compile's exact integers over three 30-bit primes instead of the CPU's 42-bit ones, which gives the same
words. A server checks it when it starts as it checks answers: its probe compiles the small table's block on the GPU and
compares it with the CPU's compile, and leaves every block to the CPU when they differ. The repository's tests compare
the GPU's blocks with the CPU's, word for word, and with the digests the IPIR benchmark recorded for its own GPU build.

For a client this means nothing to do: no setting, no format, no vector depends on the backend. The request, answer
and masks formats and the vectors of `request-and-answer.md` hold for every backend.
