# `mod-shielded.generations`

The names `mod-shielded`'s messages on its `generations` topic carry ([../common/generations-topic.md](../common/generations-topic.md)
has how to subscribe and the message's form). Each is present in a height's message when it is in that height's
manifest; its bytes are what the height added to its file.

| Name | Bytes a height adds | Given by |
|---|---|---|
| `commitments` | The file's entries of the height's shielded outputs, 36 bytes each, in tree order ([commitments-file.md](commitments-file.md)) | `mod-shielded-commitments` (the file) |
| `nullifiers` | The first 7 bytes of each nullifier the height spent, in chain order | `mod-shielded-nullifiers` ([nullifier-file.md](nullifier-file.md)) |

- A connected wallet appends them to its copies of `file/commitments` and `file/nullifiers`, scans the new commitment
  entries for its coins, and compares the new nullifier entries with its coins' nullifiers (every matching entry is a
  candidate; [../common/manifest.md](../common/manifest.md)). It reads the record of a commitments candidate by PIR in
  its next sync, on the schedule that does not depend on what it found
  ([../common/generations-topic.md](../common/generations-topic.md#what-a-wallet-does)), never because a message
  brought a match. The group roots of `paths` are not in the message: a
  wallet reads them when it spends ([path.md](path.md)).
- Each file's own document gives its entries' form; this one gives which names a message carries.
