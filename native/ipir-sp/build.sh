#!/usr/bin/env bash
# Builds the server's N-API add-on (node/, crate ipir-sp-node) and the wallet's WebAssembly (wasm/, crate
# ipir-sp-wasm) with the toolchain rust-toolchain.toml pins; rustup installs it, with the wasm32-unknown-unknown
# target, on first use.
#
#   ./build.sh native [cargo arguments]
#                        build the add-on for this machine and place it at node/ipir-sp-server.node (git-ignored,
#                        not in the npm package; `npm run build:native` runs this), with its default features: the
#                        faster block compile and the GPU backends (`metal` on macOS, `wgpu`); on Linux, also the
#                        `cuda` backend with the bindings of the NVRTC library the loader finds (`cuda-13` for
#                        libnvrtc.so.13, else `cuda-12` for libnvrtc.so.12, looked for in LD_LIBRARY_PATH's folders
#                        and the loader's cache), and without it where neither is found.
#                        UMBRADB_IPIR_SP_CUDA_FEATURE=cuda-13, cuda-12 or none chooses outright. The arguments go to
#                        `cargo build` (`--no-default-features` builds upstream's block compile without the GPU
#                        backends, and turns off the search for NVRTC; `--features …` adds features, and one that
#                        names a CUDA feature replaces the search)
#   ./build.sh wasm      build the WebAssembly and write wasm/ipir-sp-client.wasm, wasm/ipir-sp-client.wasm.sha256 and
#                        the TypeScript layer's copy of the digest (src/private-sync/ipir-sp/client/wasm-digest.ts),
#                        all committed
#   ./build.sh --check   build the WebAssembly again from nothing, in a target folder of its own (target/check/,
#                        removed first), and compare it with the committed file, its digest file and the layer's
#                        digest; exit 1 if any differs
#
# The add-on is built in a Cargo command of its own: it turns on the faster block compile, which the WebAssembly must
# not have, and Cargo unifies features within one command.
#
# The build is reproducible: the committed Cargo.lock (`--locked`), the profile `wasm` of Cargo.toml (fat LTO, one
# codegen unit, `panic = "abort"`, symbols stripped), and this folder, the cargo registry's sources and the rustup
# home remapped out of the binary (`--remap-path-prefix`), so the same sources and toolchain give the same bytes in
# any folder; and each crate compiled for the WebAssembly given a `-C metadata` of its own by wasm/rustc-wrapper.sh in
# place of cargo's, which takes in the build machine's triple, so the same bytes on any host (macOS and Linux, arm64 and
# x86-64). What else of the builder's setup could reach the bytes is kept out: cargo runs with an environment of its
# own (none of the caller's RUSTUP_TOOLCHAIN, RUSTFLAGS, CARGO_PROFILE_*, CARGO_BUILD_*, CARGO_TARGET_*, RUSTC_WRAPPER,
# CARGO_INCREMENTAL, ...) and a CARGO_HOME of its own, inside the target folder: it shares the caller's downloaded
# index and packages, unpacks the sources itself, and has no configuration file, so no Cargo configuration of the user
# or the machine (a source replacement, a profile override, a linker) reaches the build. What remains is listed in
# docs/private-sync/ipir-sp/wasm-client.md, "Rebuilding it".
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"
WASM="wasm/ipir-sp-client.wasm"
DIGEST="$WASM.sha256"
DIGEST_TS="../../src/private-sync/ipir-sp/client/wasm-digest.ts"
ADDON="node/ipir-sp-server.node"

usage() {
  echo "usage: $0 native [cargo arguments] | wasm | --check" >&2
  exit 2
}

# Both spellings of a folder: as given, and with its symbolic links resolved (cargo may report either).
spellings() {
  echo "$1"
  if [[ -d "$1" ]]; then (cd "$1" && pwd -P); fi
}

# Builds the WebAssembly into the target folder $1 and prints the path of the result.
build_wasm() {
  local target="$1"
  local caller_home="${CARGO_HOME:-$HOME/.cargo}"
  local rustup_home="${RUSTUP_HOME:-$HOME/.rustup}"
  mkdir -p "$caller_home/registry/index" "$caller_home/registry/cache" "$target"
  # The build's own CARGO_HOME: the caller's registry index and downloaded packages, sources unpacked here, no
  # config.toml.
  local home="$target/cargo-home"
  rm -rf "$home"
  mkdir -p "$home/registry/src"
  ln -s "$caller_home/registry/index" "$home/registry/index"
  ln -s "$caller_home/registry/cache" "$home/registry/cache"
  # The later remapping wins where two match: the registry's sources, inside this folder, after the folder.
  local flags=(--cfg 'getrandom_backend="custom"')
  local path
  while IFS= read -r path; do flags+=("--remap-path-prefix=$path=/ipir-sp"); done < <(spellings "$HERE")
  while IFS= read -r path; do flags+=("--remap-path-prefix=$path=/crates"); done < <(spellings "$home/registry/src")
  while IFS= read -r path; do flags+=("--remap-path-prefix=$path=/rustup"); done < <(spellings "$rustup_home")
  # The flags go through CARGO_ENCODED_RUSTFLAGS (separated by 0x1f), which no other RUSTFLAGS setting overrides and
  # which keeps a path with spaces whole.
  local encoded
  encoded="$(printf '%s\037' "${flags[@]}")"
  # The caller's network settings pass, as they change where files come from, not what they are.
  local passed=()
  local name
  for name in http_proxy https_proxy HTTP_PROXY HTTPS_PROXY no_proxy NO_PROXY all_proxy ALL_PROXY SSL_CERT_FILE \
    SSL_CERT_DIR RUSTUP_DIST_SERVER RUSTUP_UPDATE_ROOT TMPDIR; do
    if [[ -n "${!name:-}" ]]; then passed+=("$name=${!name}"); fi
  done
  env -i PATH="$PATH" HOME="$HOME" RUSTUP_HOME="$rustup_home" CARGO_HOME="$home" CARGO_TARGET_DIR="$target" \
    RUSTC_WRAPPER="$HERE/wasm/rustc-wrapper.sh" CARGO_ENCODED_RUSTFLAGS="${encoded%$'\037'}" \
    ${passed[@]+"${passed[@]}"} \
    cargo build --locked --profile wasm --target wasm32-unknown-unknown -p ipir-sp-wasm >&2
  echo "$target/wasm32-unknown-unknown/wasm/ipir_sp_wasm.wasm"
}

sha256() {
  shasum -a 256 "$1" | cut -d' ' -f1
}

# The Cargo feature of the CUDA bindings for this host, printed (nothing for none), and why on standard error:
# UMBRADB_IPIR_SP_CUDA_FEATURE when set; on Linux, `cuda-13` when the loader can find libnvrtc.so.13 (in a folder of
# LD_LIBRARY_PATH, or in its cache), else `cuda-12` for libnvrtc.so.12; else none. One build has the bindings of one
# CUDA release (the two features do not build together).
cuda_feature() {
  if [[ -n "${UMBRADB_IPIR_SP_CUDA_FEATURE:-}" ]]; then
    case "$UMBRADB_IPIR_SP_CUDA_FEATURE" in
      cuda-13 | cuda-12) echo "$UMBRADB_IPIR_SP_CUDA_FEATURE" ;;
      none) ;;
      *)
        echo "build.sh native: UMBRADB_IPIR_SP_CUDA_FEATURE is cuda-13, cuda-12 or none," \
          "not $UMBRADB_IPIR_SP_CUDA_FEATURE" >&2
        exit 2
        ;;
    esac
    echo "build.sh native: the CUDA feature UMBRADB_IPIR_SP_CUDA_FEATURE names ($UMBRADB_IPIR_SP_CUDA_FEATURE)" >&2
    return 0
  fi
  [[ "$(uname -s)" == Linux ]] || return 0
  local found="" dir
  local dirs=()
  IFS=: read -r -a dirs <<< "${LD_LIBRARY_PATH:-}"
  for dir in ${dirs[@]+"${dirs[@]}"}; do
    [[ -n "$dir" && -d "$dir" ]] && found+="$(ls "$dir" | grep -E '^libnvrtc\.so\.[0-9]+$' || true)"$'\n'
  done
  local cache
  cache="$(ldconfig -p 2>/dev/null || /sbin/ldconfig -p 2>/dev/null || true)"
  found+="$(grep -oE 'libnvrtc\.so\.[0-9]+' <<< "$cache" || true)"
  local major
  for major in 13 12; do
    if grep -qx "libnvrtc\.so\.$major" <<< "$found"; then
      echo "build.sh native: libnvrtc.so.$major found: the cuda backend, bindings of CUDA $major (cuda-$major)" >&2
      echo "cuda-$major"
      return 0
    fi
  done
  echo "build.sh native: no NVRTC library of CUDA 13 or 12 found: the add-on is built without the cuda backend" >&2
}

# The TypeScript layer's copy of the digest $1.
digest_ts() {
  cat <<EOF
/**
 * The SHA-256 of the committed WebAssembly, \`native/ipir-sp/wasm/ipir-sp-client.wasm\`, compiled into the layer so that
 * a load checks the bytes against a value the caller's code carries, not one read from beside the file. Written by
 * \`native/ipir-sp/build.sh wasm\` with the file and its \`.sha256\`; \`build.sh --check\` compares all three.
 */
export const IPIR_CLIENT_WASM_SHA256 = "$1";
EOF
}

[[ $# -ge 1 ]] || usage
case "$1" in
  native)
    shift
    # The CUDA bindings for this host, unless the arguments name a CUDA feature, or turn the default features off
    # without UMBRADB_IPIR_SP_CUDA_FEATURE.
    cuda=()
    if ! printf '%s\n' "$@" | grep -q cuda; then
      if [[ -n "${UMBRADB_IPIR_SP_CUDA_FEATURE:-}" ]] || ! printf '%s\n' "$@" | grep -qx -- --no-default-features; then
        feature="$(cuda_feature)"
        if [[ -n "$feature" ]]; then cuda=(--features "$feature"); fi
      fi
    fi
    cargo build --locked --release -p ipir-sp-node ${cuda[@]+"${cuda[@]}"} "$@"
    case "$(uname -s)" in
      Darwin) lib="target/release/libipir_sp_node.dylib" ;;
      Linux) lib="target/release/libipir_sp_node.so" ;;
      *) echo "build.sh native: no add-on library name is known for $(uname -s)" >&2; exit 2 ;;
    esac
    # Copy then rename, so that a Node process holding the previous add-on keeps its file.
    cp "$lib" "$ADDON.tmp"
    mv -f "$ADDON.tmp" "$ADDON"
    echo "$ADDON ($(wc -c < "$ADDON" | tr -d ' ') bytes)"
    ;;
  wasm)
    [[ $# -eq 1 ]] || usage
    built="$(build_wasm "$HERE/target")"
    digest="$(sha256 "$built")"
    # Copy then rename, so that a reader never sees half a file; the linker's output is executable, the file is data.
    cp "$built" "$WASM.tmp"
    chmod 644 "$WASM.tmp"
    mv -f "$WASM.tmp" "$WASM"
    echo "$digest  ipir-sp-client.wasm" > "$DIGEST"
    digest_ts "$digest" > "$DIGEST_TS.tmp"
    mv -f "$DIGEST_TS.tmp" "$DIGEST_TS"
    echo "$digest  $WASM ($(wc -c < "$WASM" | tr -d ' ') bytes)"
    ;;
  --check)
    [[ $# -eq 1 ]] || usage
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
    if ! digest_ts "$committed" | cmp -s - "$DIGEST_TS"; then
      echo "$DIGEST_TS does not hold the digest of $DIGEST" >&2
      exit 1
    fi
    if [[ "$digest" != "$committed" ]] || ! cmp -s "$built" "$WASM"; then
      echo "the rebuilt WebAssembly differs from the committed $WASM" >&2
      exit 1
    fi
    echo "the rebuilt WebAssembly equals the committed $WASM, its digest file and the layer's digest"
    ;;
  *)
    usage
    ;;
esac
