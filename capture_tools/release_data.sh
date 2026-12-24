#!/usr/bin/env bash
# Replace cars.irpack in the latest release, and its line in SHA256SUMS, so that installed programs are
# offered new cars without a new release.
set -euo pipefail
cd "$(dirname "$0")/.."
fail() { echo "release_data: $1" >&2; exit 1; }

tag=$(gh release view --json tagName --jq .tagName)
git fetch --quiet origin tag "$tag"
format() { grep '^export const VERSION ' || fail "no format version in viewer/src/core/format.ts"; }
released=$(git show "$tag:viewer/src/core/format.ts" | format)
[[ $released == "$(format < viewer/src/core/format.ts)" ]] ||
  fail "the data format has changed since $tag, which could not read this file; make a new release instead"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
gh release download "$tag" --pattern SHA256SUMS --dir "$work"
sum=$(sha256sum dist/cars.irpack | cut -d' ' -f1)
sed -i "s/^[0-9a-f]*  cars\.irpack\$/$sum  cars.irpack/" "$work/SHA256SUMS"
grep -qx "$sum  cars.irpack" "$work/SHA256SUMS" || fail "SHA256SUMS of $tag does not list cars.irpack"
gh release upload "$tag" dist/cars.irpack "$work/SHA256SUMS" --clobber
echo "release_data: $tag now has this cars.irpack"
