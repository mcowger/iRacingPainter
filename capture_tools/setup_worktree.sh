#!/usr/bin/env bash
# Set up (or, with "teardown", release) a git worktree without duplicating the captures.
# The captures become a worktree of the main checkout's submodule, so both share one LFS
# store, and on filesystems with reflinks the checked-out files share its blocks too.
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

# "git submodule update" in a linked worktree can write a path into the captures' shared
# config that does not resolve, which breaks every git command in the main checkout's captures.
modules=$(git -C "$main" rev-parse --absolute-git-dir)/modules/captures
[[ ! -d $modules ]] || git config -f "$modules/config" core.worktree "$main/captures"

if [[ ${1:-} == teardown ]]; then
  if [[ -e $root/captures/.git ]]; then
    git -C "$main/captures" worktree remove "$root/captures"
    mkdir "$root/captures"
  fi
  exit 0
fi

# mise ignores the config of a worktree outside its trusted paths.
! command -v mise >/dev/null || mise trust -q "$root/mise.toml"
[[ -e $root/.env || ! -e $main/.env ]] || cp "$main/.env" "$root/.env"

# The captures are private; without them in the main checkout there is nothing to share.
[[ -e $main/captures/.git && ! -e $root/captures/.git ]] || exit 0
commit=$(git -C "$root" rev-parse HEAD:captures)
git -C "$main/captures" cat-file -e "$commit^{commit}" 2>/dev/null || git -C "$main/captures" fetch origin
git -C "$main/captures" worktree prune
GIT_LFS_SKIP_SMUDGE=1 git -C "$main/captures" worktree add --detach "$root/captures" "$commit"
# "git lfs dedup" succeeds even when it cannot clone, leaving empty files, so probe first.
if cp --reflink=always "$main/README.md" "$root/captures/.reflink-probe" 2>/dev/null; then
  rm "$root/captures/.reflink-probe"
  git -C "$root/captures" lfs dedup >/dev/null
else
  rm -f "$root/captures/.reflink-probe"
  echo "no copy-on-write support here; copying the captures instead" >&2
  git -C "$root/captures" lfs checkout
fi
# The index still has the sizes of the pointer files; without them git compares contents.
git -C "$root/captures" read-tree HEAD
git -C "$root/captures" update-index -q --refresh
