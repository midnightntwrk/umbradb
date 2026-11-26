#!/usr/bin/env bash
# Builds the wallet's WebAssembly (wasm/, crate ipir-sp-wasm) with the toolchain rust-toolchain.toml pins; rustup
# installs it, with the wasm32-unknown-unknown target, on first use.
#
#   ./build.sh wasm      build it and write wasm/ipir-sp-client.wasm and wasm/ipir-sp-client.wasm.sha256 (both
#                        committed)
#   ./build.sh --check   build it again from nothing, in a target folder of its own (target/check/, removed first), and
#                        compare it with the committed file and digest; exit 1 if either differs
#
# The build is reproducible: the committed Cargo.lock (`--locked`), the profile `wasm` of Cargo.toml (fat LTO, one
# codegen unit, `panic = "abort"`, symbols stripped), and this folder, the cargo registry's sources and the rustup
# home remapped out of the binary (`--remap-path-prefix`), so the same sources and toolchain give the same bytes in
# any folder.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"
WASM="wasm/ipir-sp-client.wasm"
DIGEST="$WASM.sha256"

usage() {
  echo "usage: $0 wasm | --check" >&2
  exit 2
}

# Builds the WebAssembly into the target folder $1 and prints the path of the result. The flags go through
# CARGO_ENCODED_RUSTFLAGS (separated by 0x1f), which no other RUSTFLAGS setting overrides and which keeps a path with
# spaces whole.
build_wasm() {
  local flags=(
    --cfg 'getrandom_backend="custom"'
    "--remap-path-prefix=$HERE=/ipir-sp"
    "--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}/registry/src=/crates"
    "--remap-path-prefix=${RUSTUP_HOME:-$HOME/.rustup}=/rustup"
  )
  local encoded
  encoded="$(printf '%s\037' "${flags[@]}")"
  CARGO_ENCODED_RUSTFLAGS="${encoded%$'\037'}" CARGO_TARGET_DIR="$1" \
    cargo build --locked --profile wasm --target wasm32-unknown-unknown -p ipir-sp-wasm >&2
  echo "$1/wasm32-unknown-unknown/wasm/ipir_sp_wasm.wasm"
}

sha256() {
  shasum -a 256 "$1" | cut -d' ' -f1
}

[[ $# -eq 1 ]] || usage
case "$1" in
  wasm)
    built="$(build_wasm "$HERE/target")"
    digest="$(sha256 "$built")"
    # Copy then rename, so that a reader never sees half a file.
    cp "$built" "$WASM.tmp"
    mv -f "$WASM.tmp" "$WASM"
    echo "$digest  ipir-sp-client.wasm" > "$DIGEST"
    echo "$digest  $WASM ($(wc -c < "$WASM" | tr -d ' ') bytes)"
    ;;
  --check)
    rm -rf "$HERE/target/check"
    built="$(build_wasm "$HERE/target/check")"
    digest="$(sha256 "$built")"
    committed="$(cut -d' ' -f1 "$DIGEST")"
    echo "built     $digest ($(wc -c < "$built" | tr -d ' ') bytes)"
    echo "committed $committed ($(wc -c < "$WASM" | tr -d ' ') bytes)"
    if [[ "$(sha256 "$WASM")" != "$committed" ]]; then
      echo "$WASM does not match $DIGEST" >&2
      exit 1
    fi
    if [[ "$digest" != "$committed" ]] || ! cmp -s "$built" "$WASM"; then
      echo "the rebuilt WebAssembly differs from the committed $WASM" >&2
      exit 1
    fi
    echo "the rebuilt WebAssembly equals the committed $WASM"
    ;;
  *)
    usage
    ;;
esac
