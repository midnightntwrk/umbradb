# The scan: finding a wallet's outputs in the commitments file

How a wallet tests each entry of `file/commitments` ([commitments-file.md](commitments-file.md)) with its encryption
secret, telling the server nothing: every wallet downloads the same bytes and tests them on its own device. A match is a
candidate output, settled by the output's record.

## The encryption secret x

The scan takes the wallet's encryption secret as a Jubjub scalar x. The ledger package has no accessor for it: a wallet
decodes it from the key's serialized bytes.

1. **The keys**: `ZswapSecretKeys.fromSeed(seed)` with the wallet's 32-byte Zswap seed. The seed's derivation from a
   mnemonic is the wallet SDK's, outside this repository.
2. **The bytes**: `keys.encryptionSecretKey.yesIKnowTheSecurityImplicationsOfThis_serialize()`. When they start with
   the tag `midnight:encryption-secret-key[v1]:` (35 ASCII bytes), the wallet skips it.
3. **The scalar**: the rest is one SCALE compact integer, with nothing after it, whose value is x. The low two bits of
   its first byte give the mode. `11`: `(first >> 2) + 4` bytes follow, x little-endian; for almost every key that is
   `0x73` and 32 bytes. `00`, `01`, `10`: the integer is 1, 2 or 4 bytes in all, little-endian, and x is its value
   shifted right by 2. The scan takes x as 32 bytes, little-endian.

## The test of one entry

With the wallet's encryption secret x (a Jubjub scalar) and an entry's point P (bytes 0 to 31) and 4 bytes t (bytes 32
to 35):

1. **Skip an entry of 36 zero bytes**: the output has no ciphertext.
2. **Decode P** as a Jubjub point (twisted Edwards, `−u² + v² = 1 + d u² v²` over the BLS12-381 scalar field, d =
   −10240/10241): `v` is bytes 0 to 31 with the top bit cleared, little-endian, below the field's prime; `u² = (v² − 1)
   / (1 + d v²)` must have a square root; the top bit picks its sign (u's lowest bit); `u = 0` with the top bit set is
   refused. An entry whose point does not decode is not the wallet's.
3. **The pads' key**: `k* = P × x` and `k = Poseidon(k*.u, k*.v)`, the ledger's `transient_hash` of the two coordinates
   ("Poseidon", below).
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
- **So a wallet keeps every match**, never only the first, as in every file that carries part of a value
  ([../common/manifest.md](../common/manifest.md#every-match-is-a-candidate)), and settles each by reading the output's
  record at the entry's position (by PIR, from the name's table, [read-record.md](read-record.md)): it rebuilds the coin with the pads, recomputes the coin's
  commitment, and compares it with the record's 16 bytes. A match whose record does not settle is another's entry and
  is dropped. With no match, nothing of the file is the wallet's.
- **What the scan cannot see**: an entry left out or replaced by a server makes the wallet miss a coin
  ([commitments-file.md](commitments-file.md), "What authenticates it").

## The cost

One decoding, one scalar multiplication and two Poseidon hashes an entry; a second scalar multiplication per match.
The ledger's published package builds the permutation's precomputed rounds at every call of its `transientHash`;
the vendored one this repository's tests use keeps them between calls; a scan builds what it precomputes once. A
wallet runs the scan on a GPU or in many threads; this repository keeps a reference only, in `bigint`, in its tests
(`test/features/mod-shielded-commitments/scan.ts`), which checks each match's pad against the whole element 0 of the
stored ciphertext.

## Poseidon

The hash of the scan and the pads is the ledger's `transient_hash` of two field elements, the Poseidon sponge of
`midnight-circuits` 7.3.0 (the version the ledger's tag `ledger-9.1.0.1` pins, the vendored package's), over BLS12-381's scalar field, p =
`0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001` (Jubjub's base field: the coordinates of k* are
its elements). Everything below is computed modulo p.

- **The hash of two elements**: `H(a, b)` is the first cell of the state `[a, b, 2]` permuted once (the third cell,
  the capacity, starts at the input's length, 2).
- **The permutation** has 3 cells (rate 2, capacity 1) and 68 rounds: 4 full, 60 partial, 4 full. With the round
  constants C[0] to C[67] (3 each) and the MDS matrix M (3 × 3):
  1. Before round 0, add C[0] to the state: `s[i] += C[0][i]`.
  2. Round r (0 to 67): the S-box `x⁵`, on every cell in a full round (r < 4 or r ≥ 64) and on the last cell only,
     `s[2]`, in a partial round; then `s'[i] = M[i][0]·s[0] + M[i][1]·s[1] + M[i][2]·s[2] + C[r + 1][i]`, with nothing
     added after round 67.

  This is the usual Poseidon round (constants, S-box, MDS), each round's constants added at the end of the round
  before. The crate computes its partial rounds three at a time ("round skips"), which gives the same state.
- **M**:

  ```text
  M[0][0] = 0x1b8114c381b922fd5d6d241210e2d8a68ad5744053ba9e776118de4107b51ace
  M[0][1] = 0x3df32e4cc4cb2ed20e5d21899cf5331775990ccaec4c09b4e3717213fcc0d763
  M[0][2] = 0x3f05c4df7a6664dabe258779bf548eb4007f33601591080b3ecd34aea0e1edc1
  M[1][0] = 0x404d21073985d14e432a4ad76d3fae06ca74314b950fe7b1d7f501cd31a8b374
  M[1][1] = 0x0b2cc8704264c6bd81bc620e9e524d4b73e9b2317679422ff7fa1603955649f1
  M[1][2] = 0x0fdf664da55059fa5a9388c641035d496d0bb519834348b4e2a8fc8c637f1a1f
  M[2][0] = 0x5e1d3dbecda6214343e24a47f45c5d033197ad01b65a730af95dc57e90c49140
  M[2][1] = 0x6bd72f9cfc53af9d931896e77ea5c61244cb6d5fae8954f37dc7b9002f5aa78a
  M[2][2] = 0x4997c5aa3a5fa07bcaf880a9054bef831effbd9cd58e46d9bb4fb88ef99de0db
  ```

- **C**, the 204 round constants, are `roundConstants` of `parameters.json` (below), read from the crate's source
  (`src/hash/poseidon/constants/blstrs.rs`); the crate says they come from the Poseidon reference's Grain script,
  `generate_parameters_grain.sage 1 0 255 3 8 60 <p>`.
- **In the scan**: `k = H(k*.u, k*.v)`, and pad i `= H(k, i)` for i = 0 to 5.

## Test vectors

`scan.json` in [`test/private-sync/vectors/commitments-file/`](../../../test/private-sync/vectors/commitments-file/) holds,
for the last file of `fixture-chain.json` (15 entries, one of zeros) and each of the chain's two wallets: the 32-byte
stream its keys were made from (`ZswapSecretKeys.fromSeed`), the bytes its encryption secret key serializes to
(`serialized`), its encryption secret as the scalar x decoded from them (32 bytes, little-endian), pad 0 of every
entry under it (null for the entry of zeros), and the positions that match: 9 for A, 5
for B, none in common. `element0` is each output's whole element 0: equal to the owner's pad 0. `candidates` is a file
of three entries for A: its own, one forged with B's point and the 4 bytes A's pad 0 gives for it, and B's: A's scan
matches the first two, and only the first settles.

[`test/private-sync/vectors/poseidon/`](../../../test/private-sync/vectors/poseidon/) holds Poseidon's, every element
32 bytes little-endian: `parameters.json`, the shape, M and C as above (each value the integer's 32 little-endian
bytes, where the page writes the integer); `hashes.json`, `H(a, b)` for eight pairs, two whole permutations of `[a, b,
2]`, and the scan's steps for wallet A of `scan.json` at its first match: the entry's point, its secret, k*, k and the
six pads, pad 0 being `scan.json`'s for that position. `test/private-sync/poseidon-vector.test.ts` checks that a plain
permutation built from `parameters.json` alone gives the ledger's `transient_hash` on each.
