#!/usr/bin/env bash
# Checks the vendored IPIR+SP crates against upstream (vendor/ORIGIN.md). Works with bash 3.2 (macOS).
#
#   check-copy.sh <upstream>
#
# <upstream> is a clone of https://github.com/valargroup/ipir-sp (a local path) or a git URL. The script takes a fresh
# `git archive` of the pinned commit's five crate folders, removes the paths ORIGIN.md lists as left out (each must be
# in the archive and absent from the copy), gives the paths ORIGIN.md lists as renamed their name here (each must be in
# the archive and absent from the copy under upstream's name), and compares the rest with vendor/ipir-sp/ file by file:
# every path, its contents, file type and executable bit. It prints the paths left out and renamed and exits 0 when
# nothing else differs, 1 when anything does, and 2 on a usage or git error.
set -euo pipefail

commit=791b5287a26e4fe021f6f1a8fe70b7ab23849787
crates="inspiring reinspiring ipir-native-client ipir-sp simplepir-kernel"
# The paths of the archive that are not copied (ORIGIN.md, "What was copied and what was left out").
left_out="inspiring/bench ipir-sp/bench inspiring/fuzz reinspiring/fuzz inspiring/Makefile inspiring/.cargo inspiring/Cargo.lock"
# The paths of the archive that are copied under another name, `<name>.upstream.md` for `<name>.md` (ORIGIN.md, "What
# was copied and what was left out").
renamed="inspiring/SECURITY.md reinspiring/SECURITY.md"

vendor_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
copy="$vendor_dir/ipir-sp"

if [ $# -ne 1 ] || [ -z "$1" ]; then
  echo "usage: check-copy.sh <path or URL of an ipir-sp clone>" >&2
  exit 2
fi
upstream=$1

work=$(mktemp -d "${TMPDIR:-/tmp}/ipir-sp-check-copy.XXXXXX")
trap 'rm -rf "$work"' EXIT
fresh="$work/fresh"
mkdir "$fresh"

# The archive of the pinned commit, from a local clone or fetched by its hash.
if [ -d "$upstream" ]; then
  source_repo=$upstream
else
  source_repo="$work/repo"
  git init --quiet "$source_repo"
  if ! git -C "$source_repo" fetch --quiet --depth 1 "$upstream" "$commit"; then
    echo "check-copy: cannot fetch $commit from $upstream" >&2
    echo "check-copy: vendor/ORIGIN.md (\"When upstream cannot be reached\") compares the copy with crates.io instead" >&2
    exit 2
  fi
fi
if ! git -C "$source_repo" cat-file -e "$commit^{commit}" 2>/dev/null; then
  echo "check-copy: $upstream does not hold $commit" >&2
  exit 2
fi
# shellcheck disable=SC2086 # the crate list is split on purpose
git -C "$source_repo" archive "$commit" $crates | tar -x -C "$fresh"

status=0
for path in $left_out; do
  if [ ! -e "$fresh/$path" ]; then
    echo "check-copy: $path is listed as left out but is not in upstream's $commit" >&2
    status=1
  fi
  if [ -e "$copy/$path" ]; then
    echo "check-copy: $path is listed as left out but is in the copy" >&2
    status=1
  fi
  rm -rf "${fresh:?}/$path"
  echo "left out: $path"
done
for path in $renamed; do
  here="${path%.md}.upstream.md"
  if [ -e "$copy/$path" ]; then
    echo "check-copy: $path is listed as renamed but is in the copy under upstream's name" >&2
    status=1
  fi
  if [ -e "$fresh/$path" ]; then
    mv "$fresh/$path" "$fresh/$here"
  else
    echo "check-copy: $path is listed as renamed but is not in upstream's $commit" >&2
    status=1
  fi
  echo "renamed: $path -> $here"
done

# Contents. No name is skipped: a file the archive does not have fails the check whatever it is called, a Finder
# `.DS_Store` in a working tree included (git ignores it, but a forced `git add` does not).
if ! diff -r "$fresh" "$copy" > "$work/diff"; then
  sed "s|$fresh|upstream|g; s|$copy|copy|g" "$work/diff" >&2
  echo "check-copy: the copy differs from upstream's $commit" >&2
  status=1
fi

# What `diff -r` does not compare: symbolic links and executable bits.
listing() {
  (cd "$1" && find . \( -type l -o \( -type f -perm -u+x \) \) | LC_ALL=C sort)
}
if ! diff <(listing "$fresh") <(listing "$copy") > "$work/modes"; then
  sed -n 's|^< |upstream only: |p; s|^> |copy only: |p' "$work/modes" >&2
  echo "check-copy: symbolic links or executable bits differ from upstream's $commit" >&2
  status=1
fi

if [ "$status" = 0 ]; then
  echo "check-copy: vendor/ipir-sp/ is upstream's $commit, less the paths left out, two files renamed"
fi
exit "$status"
