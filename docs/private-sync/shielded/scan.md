# The scan: finding a wallet's outputs in the commitments file

How a wallet tests each entry of `file/commitments` ([commitments-file.md](commitments-file.md)) with its encryption
secret, telling the server nothing: every wallet downloads the same bytes and tests them on its own device. A match is a
candidate output, settled by the output's record.

## The test of one entry

With the wallet's encryption secret x (a Jubjub scalar) and an entry's point P (bytes 0 to 31) and 4 bytes t (bytes 32
to 35):

1. **Skip an entry of 36 zero bytes**: the output has no ciphertext.
2. **Decode P** as a Jubjub point (twisted Edwards, `−u² + v² = 1 + d u² v²` over the BLS12-381 scalar field, d =
   −10240/10241): `v` is bytes 0 to 31 with the top bit cleared, little-endian, below the field's prime; `u² = (v² − 1)
   / (1 + d v²)` must have a square root; the top bit picks its sign (u's lowest bit); `u = 0` with the top bit set is
   refused. An entry whose point does not decode is not the wallet's.
3. **The pads' key**: `k* = P × x` and `k = Poseidon(k*.u, k*.v)`, the ledger's `transient_hash` of the two coordinates.
4. **Pad 0** `= Poseidon(k, 0)`, 32 bytes little-endian. The entry **matches** when the first 4 bytes of pad 0 are t.
5. **A match counts only for a point the ledger accepts**: P in Jubjub's prime-order subgroup (P × r is the identity,
   r = `0x0e7db4ea6533afa906673b0101343b00a6682093ccc81082d0970e5ed6f72cb7`) and not the identity. The check costs a
   second scalar multiplication, so make it for a match only. A point of 32 zero bytes decodes (v = 0, u = ±√−1) to a
   point of order 4: it never counts.

Element 0 encrypts zero, so for the wallet's own output pad 0 equals the whole element 0, and its first 4 bytes are t.
The pads of the other elements, `Poseidon(k, i)` for i = 1 to 5, decrypt the coin from the output's record.

## Every match is a candidate

- **False matches**: another output's 4 bytes equal the wallet's pad 0 for it about once in 2^32 entries: at 10 million
  outputs, about one wallet in 430 has one. A server can also forge entries that match a wallet whose key it knows.
- **So a wallet keeps every match**, never only the first, and settles each by reading the output's record at the
  entry's position (by PIR, from the name's table): it rebuilds the coin with the pads, recomputes the coin's
  commitment, and compares it with the record's 16 bytes. A match whose record does not settle is another's entry and
  is dropped. With no match, nothing of the file is the wallet's.
- **What the scan cannot see**: an entry left out or replaced by a server makes the wallet miss a coin
  ([commitments-file.md](commitments-file.md), "What authenticates it").

## The cost

One decoding, one scalar multiplication and two Poseidon hashes an entry; a second scalar multiplication per match.
Poseidon here is the ledger's `transient_hash` of two elements: the state `[a, b, 2]` permuted once by
`midnight-circuits`' permutation, its first cell the hash. The ledger's function builds the permutation's precomputed
rounds at every call; a scan builds them once. A wallet runs the scan on a GPU or in many threads; this repository keeps a reference only, in `bigint`, in its tests
(`test/features/mod-shielded-commitments/scan.ts`), which checks each match's pad against the whole element 0 of the
stored ciphertext.

## Test vector

`scan.json` in [`test/private-sync/vectors/commitments-file/`](../../../test/private-sync/vectors/commitments-file/) holds,
for the last file of `fixture-chain.json` (15 entries, one of zeros) and each of the chain's two wallets: the 32-byte
stream its keys were made from (`ZswapSecretKeys.fromSeed`), its encryption secret as the scalar x (32 bytes,
little-endian), pad 0 of every entry under it (null for the entry of zeros), and the positions that match: 9 for A, 5
for B, none in common. `element0` is each output's whole element 0: equal to the owner's pad 0. `candidates` is a file
of three entries for A: its own, one forged with B's point and the 4 bytes A's pad 0 gives for it, and B's: A's scan
matches the first two, and only the first settles.
