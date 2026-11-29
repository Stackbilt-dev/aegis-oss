#!/usr/bin/env bash
# local-ci.sh — run the CI and governance checks locally, on a clean copy of a commit
#
# For when GitHub Actions isn't running. A local pass is not an Actions check:
# say so wherever you report it. Whether it can stand in for one is up to the
# maintainer.
#
# Keep the steps in sync with .github/workflows/ci.yml and
# charter-governance.yml. Nothing checks this automatically.
#
# Usage (Linux, or WSL on Windows):
#   scripts/local-ci.sh                 # HEAD, with governance checks against origin/main
#   scripts/local-ci.sh <head> [<base>] # any local commits or refs
#   scripts/local-ci.sh <head> -        # CI only, as on a push to main
#
# - Only committed work is checked. Run `git fetch` first so the base is current.
# - It checks <head> itself. GitHub checks <head> merged into the base, so the
#   two match only when <base> is an ancestor of <head>. It warns when it isn't.
# - Needs git, npm and Node 22. Governance uses Node 20 (as the workflow does)
#   if it's current or installed with nvm, and otherwise runs on Node 22 and says so.
# - On Windows, run it in WSL from the main checkout: WSL's git can't read a
#   worktree made by Windows git. The main checkout can still check any
#   worktree's commits by SHA.
#
# The last line is "PASS <sha>" only if every step ran and passed (exit 0), or
# "PASS (CI only) <sha>" when governance was skipped with "-". After a failed
# install, the steps that need it are skipped and the result is FAIL.
# The temp directory is removed after a pass and kept, with full logs, otherwise.

set -uo pipefail

die() { echo "local-ci: $*" >&2; exit 1; }

case "${1:-}" in -h|--help) sed -n '2,/^$/s/^# \{0,1\}//p' "$0"; exit 0 ;; esac
[ $# -le 2 ] || die "usage: $0 [<head>] [<base>|-]"
[ "$(uname -s)" = Linux ] || die "run this on Linux (on Windows, in WSL)"

# In WSL, ignore Windows' own node, npm and git.
PATH=$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '^/mnt/[a-z]/' | paste -sd: -)
export PATH CI=true
unset GITHUB_ACTIONS
# Git hooks can set GIT_DIR and similar. Left set, the git commands below
# would change that repo instead of the temp one.
GIT_VARS=$(git rev-parse --local-env-vars) || die "git not found"
# shellcheck disable=SC2086 # one name per word
unset $GIT_VARS

cd "$(dirname "${BASH_SOURCE[0]}")" || die "can't open the scripts directory"
SRC=$(git rev-parse --path-format=absolute --git-common-dir) || die "git can't read this repo (see the Windows note in --help)"
HEAD_SHA=$(git rev-parse --verify --quiet --end-of-options "${1:-HEAD}^{commit}") || die "no such commit: ${1:-HEAD}"
BASE_SHA=-
if [ "${2:-}" != - ]; then
  BASE_SHA=$(git rev-parse --verify --quiet --end-of-options "${2:-origin/main}^{commit}") || die "no such commit: ${2:-origin/main}"
  [ "$BASE_SHA" != "$HEAD_SHA" ] || die "head and base are the same commit; pass '-' as the base to run CI only"
fi

BASE_PATH=$PATH
# Put Node major version $1 first on PATH: the current one, or the newest from nvm.
use_node() {
  PATH=$BASE_PATH
  [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)" = "$1" ] && return 0
  local dir
  dir=$(find "${NVM_DIR:-$HOME/.nvm}/versions/node" -maxdepth 1 -name "v$1.*" 2>/dev/null | sort -V | tail -n 1)
  [ -n "$dir" ] && [ -x "$dir/bin/node" ] || return 1
  PATH="$dir/bin:$BASE_PATH"
}

use_node 22 || die "Node 22 not found (try: nvm install 22)"
DIR=$(mktemp -d "${TMPDIR:-/tmp}/aegis-ci.XXXXXX") || die "can't create a temp directory"
finish() {
  local status=$?
  if [ "$status" -eq 0 ]; then
    cd / && rm -rf -- "$DIR" || echo "local-ci: couldn't remove $DIR" >&2
    if [ "$BASE_SHA" = - ]; then echo "PASS (CI only) $HEAD_SHA"; else echo "PASS $HEAD_SHA"; fi
  else
    echo "FAIL $HEAD_SHA (logs and checkout kept in $DIR)"
  fi
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

npm install --silent --no-audit --no-fund --prefix "$DIR/tools" pnpm@10 || die "can't install pnpm"

# Fetch into a new repo, so uncommitted files and node_modules can't affect the result.
REPO=$DIR/repo
git init -q "$REPO" && cd "$REPO" || die "can't create the checkout"
WANT=("$HEAD_SHA")
[ "$BASE_SHA" = - ] || WANT+=("$BASE_SHA")
git -c protocol.version=2 fetch -q --no-tags "$SRC" "${WANT[@]}" || die "can't fetch the commits"
git checkout -q --detach "$HEAD_SHA" || die "can't check out $HEAD_SHA"
[ "$(git rev-parse HEAD)" = "$HEAD_SHA" ] || die "checked out the wrong commit"

echo "head $HEAD_SHA"
echo "base $BASE_SHA"
if [ "$BASE_SHA" != - ] && ! git merge-base --is-ancestor "$BASE_SHA" "$HEAD_SHA"; then
  echo "WARNING: the base isn't an ancestor of the head, so this does not check the merged result."
fi

failed=0
step() { # step <name> <directory> <command...>; returns the command's status
  local name=$1 dir=$2 status
  shift 2
  local log="$DIR/${name// /-}.log"
  echo "=== $name"
  (cd "$dir" && "$@") > "$log" 2>&1
  status=$?
  tail -n 15 "$log"
  echo "=== $name: exit $status"
  [ "$status" -eq 0 ] || failed=1
  return "$status"
}
tools() { PATH="$DIR/tools/node_modules/.bin:$PATH"; echo "node $(node -v), pnpm $(pnpm -v)"; }

tools
if step "CI install" web pnpm install --frozen-lockfile; then
  step "CI typecheck" web pnpm typecheck
  step "CI test" web pnpm test
else
  echo "SKIPPED: typecheck and tests (install failed)"
fi

if [ "$BASE_SHA" = - ]; then
  echo "Governance checks skipped (no base)."
else
  if ! use_node 20; then
    use_node 22 || die "Node 22 is no longer available"
    echo "NOTE: Node 20 not found, so governance runs on Node 22. The workflow uses Node 20."
  fi
  tools
  # Without the local install, npx could download the unrelated npm package
  # named "charter".
  if step "Governance install" . pnpm install --frozen-lockfile; then
    step "Governance validate" . npx charter validate --ci --format text --range "$BASE_SHA..$HEAD_SHA"
    step "Governance drift" . npx charter drift --ci --format text
    if [ -f .ai/manifest.adf ]; then
      step "Governance doctor" . npx charter doctor --adf-only --ci --format text
      step "Governance evidence" . npx charter adf evidence --auto-measure --ci --format text
    fi
    step "Governance audit" . npx charter audit --format json
  else
    echo "SKIPPED: charter steps (install failed)"
  fi
fi

exit "$failed"
