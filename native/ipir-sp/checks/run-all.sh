#!/usr/bin/env bash
# Runs every check of the local patches (README.md), the full-size ones included, and compares each with the values
# recorded in expected/: the patches' own tests in ipir-native-client and in ipir-sp (with upstream's tests of those
# crates), then this crate's tests with `--include-ignored`, one at a time so the 2^30-cell table (about 2 GiB) never
# shares the memory with another. Takes a few minutes; pass a folder to keep the noise reports and certificates there.
# The build is the server's, with the faster block compile; README.md gives the commands of the other.
#
#   run-all.sh [<folder for the reports and certificates>]
#
# Exits as cargo does: 0 when every check passes and equals the recorded values.
set -euo pipefail

workspace=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
if [ $# -ge 1 ]; then
  mkdir -p "$1"
  IPIR_SP_CHECKS_OUT=$(cd "$1" && pwd)
  export IPIR_SP_CHECKS_OUT
fi

cd "$workspace"
cargo test --locked --release -p ipir-native-client
cargo test --locked --release -p ipir-sp --features native-reinspiring,fast-block-compile
cargo test --locked --release -p ipir-sp-checks -- --include-ignored --test-threads 1 --nocapture
