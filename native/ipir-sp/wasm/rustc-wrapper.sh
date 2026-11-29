#!/usr/bin/env bash
# The rustc wrapper of `../build.sh` for the WebAssembly: cargo runs it as `rustc-wrapper.sh <rustc> <arguments>`. It
# gives every crate compiled for wasm32-unknown-unknown a `-C metadata` made from what the crate is, the same on every
# machine, in place of the one cargo computes; every other call to rustc (build scripts, proc-macros, cargo's
# questions) runs as cargo wrote it.
#
# Why: cargo's value for a crate takes in the values of the crate's build script and of the proc-macros it uses. Those
# are compiled for the machine that runs the build, and their values take in its triple (the `host:` line of
# `rustc -vV`). A crate's value reaches every one of its symbols' hashes; rustc writes a module's functions in the order
# of their symbol names, and the linker keeps that order. So with cargo's values the same sources gave the same
# functions in another order on macOS and on Linux, and on arm64 and x86-64.
#
# The value here is the SHA-256, cut to cargo's 16 hexadecimal digits, of the package's name and version, the crate's
# name and type, and its features: two crates of one build never share all of these, and if two did, rustc would
# refuse the build rather than build something else.
set -euo pipefail

rustc="$1"
shift
args=("$@")

wasm=0
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[i]}" in
    --target) [[ "${args[i + 1]:-}" == wasm32-unknown-unknown ]] && wasm=1 ;;
    --target=wasm32-unknown-unknown) wasm=1 ;;
  esac
done
if [[ "$wasm" -eq 0 ]]; then
  exec "$rustc" "${args[@]}"
fi

crate_name=""
crate_type=""
features=()
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[i]}" in
    --crate-name) crate_name="${args[i + 1]:-}" ;;
    --crate-type) crate_type+="${args[i + 1]:-}," ;;
    --cfg) [[ "${args[i + 1]:-}" == feature=* ]] && features+=("${args[i + 1]}") ;;
  esac
done

metadata="$(
  {
    printf 'package %s %s\n' "${CARGO_PKG_NAME:-}" "${CARGO_PKG_VERSION:-}"
    printf 'crate %s %s\n' "$crate_name" "$crate_type"
    if [[ ${#features[@]} -gt 0 ]]; then printf '%s\n' "${features[@]}" | LC_ALL=C sort; fi
  } | shasum -a 256 | cut -c1-16
)"

# A call with no `-C metadata` (cargo asking rustc about the target) passes unchanged.
out=()
for ((i = 0; i < ${#args[@]}; i++)); do
  if [[ "${args[i]}" == -C && "${args[i + 1]:-}" == metadata=* ]]; then
    out+=(-C "metadata=$metadata")
    i=$((i + 1))
  elif [[ "${args[i]}" == -Cmetadata=* ]]; then
    out+=("-Cmetadata=$metadata")
  else
    out+=("${args[i]}")
  fi
done
exec "$rustc" "${out[@]}"
