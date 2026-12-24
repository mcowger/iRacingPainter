#!/usr/bin/env bash
# Link the main checkout's captures, a separate private repository, into a git worktree.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
common=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)
# A bare repository keeps its worktrees inside it, the main checkout in "main".
if [[ $(git -C "$common" rev-parse --is-bare-repository) == true ]]; then
  main=$common/main
else
  main=$(dirname "$common")
fi

if [[ $root != "$main" && -d $main/captures && ! -e $root/captures ]]; then
  ln -s "$main/captures" "$root/captures"
fi
