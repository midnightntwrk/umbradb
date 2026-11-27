#!/usr/bin/env bash
# Shows that the staged answer of patches 0004 and 0005 is upstream's `NativeServer::respond`, line for line: it takes
# upstream's `ipir-sp/src/native.rs` back from the committed one (patches 0005, 0004 and 0003 reversed, which are the
# only ones that change that file), cuts out upstream's `respond`, and the patched `NativeServerRequest::read`,
# `NativeServer::first_pass` and `pack_blocks` put end to end, and prints `diff -u -w` of the two (README.md, the checks
# of 0004, says which differences to expect). Works with bash 3.2 (macOS).
#
#   respond-stages.sh
#
# Exits 0 when it printed the comparison (`diff` finding differences is the expected case), 1 when a patch does not
# reverse or a function is not found.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
patched="$here/vendor/ipir-sp/ipir-sp/src/native.rs"
work=$(mktemp -d "${TMPDIR:-/tmp}/respond-stages.XXXXXX")
trap 'rm -rf "$work"' EXIT
work=$(cd "$work" && pwd -P)
mkdir -p "$work/ipir-sp/src"
cp "$patched" "$work/ipir-sp/src/native.rs"
for number in 0005 0004 0003; do
  patch=$(ls "$here"/patches/"$number"-*.patch)
  (cd "$work" && GIT_CEILING_DIRECTORIES=$work git apply -R --include=ipir-sp/src/native.rs "$patch")
done
if grep -q "UmbraDB patch" "$work/ipir-sp/src/native.rs"; then
  echo "respond-stages: the reversed file still names a patch" >&2
  exit 1
fi

# The lines of the function whose first line starts with $2, to its closing brace at the same indent.
function_of() {
  awk -v start="$2" '
    index($0, start) == 1 { on = 1; match($0, /^ */); indent = substr($0, 1, RLENGTH) }
    on { print }
    on && $0 == indent "}" { exit }
  ' "$1"
}
function_of "$work/ipir-sp/src/native.rs" "    pub fn respond(&self" > "$work/upstream"
{
  function_of "$patched" "    pub fn read(setup: &NativePublicSetup"
  function_of "$patched" "    pub fn first_pass(&self"
  function_of "$patched" "pub fn pack_blocks("
} > "$work/staged"
for part in upstream staged; do
  if [ ! -s "$work/$part" ]; then
    echo "respond-stages: no $part function found" >&2
    exit 1
  fi
done
diff -u -w --label "upstream respond" --label "read, first_pass, pack_blocks" "$work/upstream" "$work/staged" || true
