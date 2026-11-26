# IPIR+SP: where the scheme's code comes from

The private reads of UmbraDB's private sync use IPIR+SP, the private information retrieval scheme of the Zcash wallet
services: a wallet sends an encrypted request for one row of a table, the server answers it from the whole table, and
the server learns nothing about which row was read. UmbraDB does not implement the scheme itself. It uses the Rust
crates of `valargroup/ipir-sp` (`https://github.com/valargroup/ipir-sp`) at commit
`791b5287a26e4fe021f6f1a8fe70b7ab23849787` (2026-11-04), copied into this repository under
`native/ipir-sp/vendor/ipir-sp/`, with UmbraDB's patches applied. `native/ipir-sp/vendor/ORIGIN.md` records how the
copy was made and how to check it, and `native/ipir-sp/patches/README.md` what each patch changes and why.

| Crate | Version | What a client uses it for |
|---|---|---|
| `inspiring` | 0.1.0-rc.3 | Ring packing (InspiRING.Pack); a dependency of the others |
| `reinspiring` | 0.1.3-rc.1 | The packing in its compiled form, and the arithmetic a request and its decoding share |
| `ipir-native-client` | 0.1.0-rc.1 | The client side: the profiles, the public setup, building a request and its keys, decoding an answer |
| `ipir-sp` | 0.1.0-rc.8 | The server side: the table and its answer (a client does not need it) |
| `simplepir-kernel` | 0.1.0-rc.4 | The server's first-dimension kernels (a client does not need it) |

All five crates are licensed `MIT OR Apache-2.0`, as each crate's `Cargo.toml` declares; the licence texts are in
`native/ipir-sp/vendor/`. One file of `ipir-native-client`, `src/bits.rs` (the bit packing of the wire formats), holds
code ported from YPIR, under the MIT licence with its own copyright line ("Copyright (c) 2024, Samir Menon"), which
upstream does not name: a client that ships the crate carries that notice as well
(`native/ipir-sp/vendor/LICENSE-YPIR-MIT`). Their lattice arithmetic comes from `valar-spiral-rs` 0.5.3-rc.1 on
crates.io (Valar's fork of `spiral-rs`), also pinned by upstream.

A client written in Rust can take `reinspiring`, `inspiring` and `valar-spiral-rs` from crates.io, where each is
published at the version above: `reinspiring =0.1.3-rc.1` pins `inspiring =0.1.0-rc.3` and `valar-spiral-rs
=0.5.3-rc.1`, so the arithmetic is the server's. The repository's copy is the reference: where it differs from
upstream, `native/ipir-sp/patches/` holds the changes. Today there are five:

- 0001, in `ipir-native-client`: the setup without the column count (`NativePublicSetup::new_without_columns`,
  `setup-identifier.md`), which the crates.io release `0.1.0-rc.1` does not have. So a Rust client takes
  `ipir-native-client` from the repository's copy, with its dependencies pinned as above.
- 0002, in `reinspiring`: a faster compile of a table's column blocks, the server's work, behind the Cargo feature
  `fast-block-compile`, which is off unless a build turns it on. It gives the same words. A client builds without it
  and so runs upstream's code, the same as `reinspiring` on crates.io (`server-notes.md`).
- 0003, in `ipir-sp`: the server compiles one column block alone (`server-notes.md`). A client does not use `ipir-sp`.
- 0004, in `ipir-sp`: the server cuts its answer into steps and can take changed cells back from the first of them,
  the scan of the table, toward answering as the table was at an earlier height. An answer at the current height is
  the bytes it was. A client does not use `ipir-sp`.
- 0005, in `ipir-sp`: the server packs each column block of an answer with the packing state it chooses, and keeps a
  block's packing state as bytes, so it answers at an earlier height of its window from the current table; that answer
  is the one the table at that height gives (`answer-at-a-height.md`). An answer at the current height is the bytes it
  was. A client does not use `ipir-sp`.
