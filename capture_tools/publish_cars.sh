#!/usr/bin/env bash
# Build both data files from the captures and commit them together, so that they cannot drift apart:
# the captures and cars-full.irpack in the captures repository, which is pushed, then cars.irpack and
# the submodule here, which is left for you to push. cars.irpack also goes into the latest release.
set -euo pipefail
message=${1:?usage: publish_cars.sh \"<commit message>\"}
cd "$(dirname "$0")/.."
fail() { echo "publish_cars: $1" >&2; exit 1; }

[[ -e captures/.git ]] || fail "the captures submodule is not checked out"
git -C captures fetch --quiet origin
git -C captures merge-base --is-ancestor origin/main HEAD ||
  fail "captures is behind origin/main; update it first, so that no car is left out"

(cd viewer && bun run cars)

git -C captures add --all
git -C captures diff --cached --quiet || git -C captures commit --message "$message"
# By name, because the captures of a linked worktree are not on a branch.
git -C captures push origin HEAD:main

git add captures dist/cars.irpack
git diff --cached --quiet -- captures dist/cars.irpack ||
  git commit --message "$message" -- captures dist/cars.irpack

bash capture_tools/release_data.sh
