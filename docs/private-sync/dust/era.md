# The ledger era of `mod-dust`

What a ledger era is for a client of `mod-dust`, and what the server does at one. The server's side is
`src/features/mod-dust/era.ts` and `src/private-sync/tables/module/` ([../common/generations.md](../common/generations.md)).

## What an era is

A ledger era is the span of heights since the chain's Dust state last started from empty. The node's fork from
ledger 8 to ledger 9 wipes it ([events.md](events.md), "The era"): no Dust coin, nullifier or generation record of
ledger 8 exists after it, and a spend of one is refused. `mod-dust` serves the current era only.

| Network | Era's first height |
|---|---|
| Mainnet | 3,346,139 |
| Preprod | 3,348,434 (that block re-creates 100 first coins) |
| Preview | 1,572 |
| Undeployed, a 2.x node | Its genesis, 0 (ledger 9 from the first block) |

## What starts at the era's first block

Everything `mod-dust` serves counts from the era's first block E, the manifest's `eraFirstHeight`:

- **the files**: entry 0 of `spends` is the first spend at or after E, entry 0 of `first-coins` the first first coin
  at or after E; `first-coins-changes` holds the changes from E on;
- **the tree positions**: the Dust commitment tree (`paths`) and the generation tree (`generation-paths`) are empty
  before E; first coins and spends share the commitment tree's positions in chain order, and only first coins append
  to the generation tree, so a first coin's map index is its generation index;
- **the date map**: its T0 is the time of block E, and its first pair is 0 and 0 ([../common/date-map.md](../common/date-map.md)).

A server that starts later in the era serves the same files: every file is written from E's block on, whatever the
height the server started at.

## Before ledger 9

A chain still in ledger 8 has no era `mod-dust` serves. Every route of the module answers `503 not-ready`
([../common/refusals.md](../common/refusals.md)) until the server has published the era's first height (or, on a
server that started later, the height it started at). The same holds on a server whose database does not hold the
era's first block (its stored blocks begin after the chain's genesis): it serves no Dust, and says why in its log.

## A new era

A later ledger may wipe the Dust state again. At the first block of a new era the server stops serving the earlier
one and starts again at that block, as at a restart: the new manifests name the new `eraFirstHeight`, the files start
again from it, and the window of heights holds one height and grows again. Every submodule is started again, so a
name left out of the earlier era's manifests after a failure is back in the new era's when its submodule starts.

- **A height below the era** is refused `410 era-changed` on the manifest, query and masks routes, before
  `height-gone`, with the latest height and its manifest's route in the body.
- **What a wallet drops**: every Dust file it holds (its copies of `spends`, `spends-chunks`, `first-coins`,
  `first-coins-changes`, `paths`, `generation-paths` and the date map), its masks and the positions and indexes it
  kept. It reads the latest manifest and syncs the new era from its start, as at a first sync. A wallet that sees an
  `eraFirstHeight` other than its copy's does the same without asking a refused route first.
- Its Dust coins of the earlier era no longer exist on the chain, so nothing of them is kept.

## Test vectors

`test/private-sync/vectors/dust-generations/era.json`: a test chain whose ledger changes from 8 to 9 at height 10,
served from its first block: per height from 7 to 13, `not-ready` or the manifest's canonical text, with E and T0.
`test/private-sync/tables/module/era-vectors.test.ts` checks it, and writes it again under `UMBRADB_WRITE_VECTORS=1`.
