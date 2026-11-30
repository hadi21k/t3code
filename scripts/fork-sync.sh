#!/usr/bin/env bash
# Takes upstream T3 Code's main into this fork's main, then runs the fast checks.
#
#   scripts/fork-sync.sh                   merge upstream/main into main and check; never pushes
#   scripts/fork-sync.sh --branch <name>   merge into <name> instead of main
#   scripts/fork-sync.sh --check           only compare the touch-point list with the fork's diff
#
# The fork's edits to upstream files are listed in docs/operations/fork-touch-points.txt. The
# script fails when that list and the real diff against upstream disagree, so the list stays the
# one place that says where merge conflicts can come from.
set -euo pipefail

UPSTREAM_URL="https://github.com/pingdotgg/t3code.git"
TOUCH_POINTS="docs/operations/fork-touch-points.txt"
branch="main"
check_only=0

while [ $# -gt 0 ]; do
  case "$1" in
    --check) check_only=1 ;;
    --branch)
      branch="${2:?--branch needs a name}"
      shift
      ;;
    -h | --help)
      sed -n '2,10p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

cd "$(git rev-parse --show-toplevel)"

if ! git remote get-url upstream >/dev/null 2>&1; then
  git remote add upstream "$UPSTREAM_URL"
  echo "Added remote upstream -> $UPSTREAM_URL"
fi
if [ "$(git remote get-url upstream)" != "$UPSTREAM_URL" ]; then
  echo "Remote upstream points at $(git remote get-url upstream), expected $UPSTREAM_URL" >&2
  exit 1
fi

check_touch_points() {
  local listed actual missing extra
  listed="$(grep -v -e '^#' -e '^[[:space:]]*$' "$TOUCH_POINTS" | sort -u)"
  # Upstream files the fork modifies, deletes or renames; files only the fork adds are not listed.
  actual="$(git diff --name-only --diff-filter=MDR upstream/main...HEAD | sort -u)"
  missing="$(comm -13 <(echo "$listed") <(echo "$actual") | sed '/^$/d')"
  extra="$(comm -23 <(echo "$listed") <(echo "$actual") | sed '/^$/d')"
  if [ -n "$missing" ] || [ -n "$extra" ]; then
    if [ -n "$missing" ]; then
      printf 'Changed upstream files missing from %s:\n%s\n' "$TOUCH_POINTS" "$missing" >&2
    fi
    if [ -n "$extra" ]; then
      printf 'Listed in %s but unchanged from upstream:\n%s\n' "$TOUCH_POINTS" "$extra" >&2
    fi
    return 1
  fi
  echo "Touch points: $(echo "$actual" | sed '/^$/d' | wc -l) upstream files changed, all listed in $TOUCH_POINTS"
}

git fetch --quiet upstream main

if [ "$check_only" = 1 ]; then
  check_touch_points
  exit 0
fi

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "The working tree has uncommitted changes; commit or stash them first." >&2
  exit 1
fi

git switch --quiet "$branch"
behind="$(git rev-list --count HEAD..upstream/main)"
echo "On $branch at $(git rev-parse --short HEAD); upstream/main has $behind commits it lacks"

if [ "$behind" != 0 ] && ! git merge --no-edit upstream/main; then
  echo "Merge conflicts: resolve them (the fork's edits are in $TOUCH_POINTS), commit, then run $0 --check and vp run check:changed upstream/main." >&2
  exit 1
fi

check_touch_points
vp i
vp run check:changed upstream/main

echo "Synced $branch with upstream/main at $(git rev-parse --short upstream/main). Push it with: git push origin $branch"
