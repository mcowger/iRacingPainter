#!/usr/bin/env bash
# Set up a git worktree: trust its mise config, and share the main checkout's .env and captures,
# which are a separate private repository.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
common=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)
# A bare repository keeps its worktrees inside it, the main checkout in "main".
if [[ $(git -C "$common" rev-parse --is-bare-repository) == true ]]; then
  main=$common/main
else
  main=$(dirname "$common")
fi

[[ $root != "$main" ]] || exit 0

# mise ignores the config of a worktree outside its trusted paths.
! command -v mise >/dev/null || mise trust -q "$root/mise.toml"
[[ -e $root/.env || ! -e $main/.env ]] || cp "$main/.env" "$root/.env"

if [[ -d $main/captures && ! -e $root/captures ]]; then
  ln -s "$main/captures" "$root/captures"
fi
