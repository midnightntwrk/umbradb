# Shielded sync: `mod-shielded`

What a wallet reads of `mod-shielded` to find, check and spend its shielded tokens, in the order it meets them. The
common pages ([../common/README.md](../common/README.md)) hold the routes, the manifest and the rules these pages use.

1. [output-ciphertext.md](output-ciphertext.md): a shielded output's 224-byte ciphertext as UmbraDB stores it: the
   point and the six elements, and the pads that encrypt them.
2. [commitments-file.md](commitments-file.md): `file/commitments`, 36 bytes a shielded output in tree order: how a
   wallet reads it from the start, a date or what it holds, and what authenticates it.
3. [scan.md](scan.md): the test of one entry with the wallet's encryption secret, the heavy step a client runs on the
   device's GPU, its cost, and why every match is a candidate.
4. [read-record.md](read-record.md): the read record of `commitments`, 98 bytes by tree position, read by PIR for each
   match: where it lies, the masks a wallet keeps, how the coin is decrypted and checked.
5. [nullifier-file.md](nullifier-file.md): `file/nullifiers`, 7 bytes a nullifier in chain order: how a wallet tells a
   spend of its coin with no request.
6. [nullifier-record.md](nullifier-record.md): the table of `nullifiers`, 33-byte records by the entry's position,
   which says where a coin was spent. **Optional for a wallet**: never needed to sync or to spend.
7. [path.md](path.md): `paths`, a coin's group of 256 commitments by PIR and the group roots, the path to the
   manifest's root, when a wallet reads it (recommended on a schedule of its own, not for a spend), how long it stays
   valid and how it is refreshed.
8. [generations-topic.md](generations-topic.md): the names `mod-shielded`'s topic messages carry.
