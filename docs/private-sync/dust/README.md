# Dust sync: `mod-dust`

What a wallet reads of `mod-dust` to find, check and spend its Dust, in the order it meets them. The common pages
([../common/README.md](../common/README.md)) hold the routes, the manifest and the rules these pages use.

1. [era.md](era.md): the ledger era `mod-dust` serves, what starts again at its first block, and what a wallet drops
   at a new era.
2. [manifest-fields.md](manifest-fields.md): the top fields of `mod-dust`'s manifest: `eraFirstHeight`, the Dust
   `parameters` and `globalTtl`.
3. [events.md](events.md): the Dust events as UmbraDB stores them (spends, first coins, generation updates), their
   encodings, and the generation leaf.
4. [spend-file.md](spend-file.md): `file/spends` in compressed chunks of 4,096 entries (`PSSDUST1`) and its index
   `file/spends-chunks`; how a wallet reads them and follows its chains through them.
5. [first-coins.md](first-coins.md): the first-coins map, the first-coin record read by PIR, the change log
   `first-coins-changes`, and how a candidate is settled.
6. [commitment-path.md](commitment-path.md): `paths`, a Dust coin's group of 256 commitments by PIR: the check of
   where each chain ends, every coin its walk reached read in the sync's one padded call, and the commitment path a
   fee takes from that read.
7. [generation-path.md](generation-path.md): `generation-paths`, a Night's generation record's group by PIR, read
   (recommended) at every sync in the same step as `paths`, and what a read made only before a fee shows; its leaves
   rewritten in place, and the path a fee needs with the commitment path.
8. [generations-topic.md](generations-topic.md): the names `mod-dust`'s topic messages carry.
