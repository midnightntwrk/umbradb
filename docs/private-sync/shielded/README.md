# Shielded sync: `mod-shielded`

What a wallet reads of `mod-shielded` to find, check and spend its shielded tokens, in the order it meets them. The
common pages ([../common/README.md](../common/README.md)) hold the routes, the manifest and the rules these pages use.

1. [output-ciphertext.md](output-ciphertext.md): a shielded output's 224-byte ciphertext as UmbraDB stores it: the
   point and the six elements, and the pads that encrypt them.
2. [commitments-file.md](commitments-file.md): `file/commitments`, 36 bytes a shielded output in tree order: how a
   wallet reads it from the start, a date or what it holds, and what authenticates it.
3. [scan.md](scan.md): the wallet's encryption secret from the ledger's keys, the test of one entry with it, the heavy
   step a client runs on the device's GPU, its cost, why every match is a candidate, and Poseidon's every constant
   with its vectors.
4. [read-record.md](read-record.md): the read record of `commitments`, 98 bytes by tree position, read by PIR for each
   match: where it lies, the masks a wallet keeps, how the coin is decrypted and checked.
5. [nullifier-file.md](nullifier-file.md): `file/nullifiers`, 7 bytes a nullifier in chain order: how a wallet tells a
   spend of its coin with no request.
6. [nullifier-record.md](nullifier-record.md): the table of `nullifiers`, 33-byte records by the entry's position,
   which says where a coin was spent. **Optional for a wallet**: never needed to sync or to spend.
7. [path.md](path.md): `paths`, a coin's group of 256 commitments by PIR and the group roots, the path to a
   manifest's root, when a wallet reads it (recommended once the group is full, at a time of its own, not for a
   spend), and the root a spend states: any root still accepted, the path assembled against it with no call once the
   group was read full.
8. [generations-topic.md](generations-topic.md): the names `mod-shielded`'s topic messages carry.
