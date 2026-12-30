#!/usr/bin/env bash
# Block new files under repo-root src/, which is gone.
#
# Why: every consumer migrated to packages/* (T039–T041,
# T056). Adding new code there resurrects the divergent-tree problem the
# T060 work ended.  See ARCHITECTURE.md for the full rule and the canonical
# decision tree.
#
# Usage:
#   - Pre-commit hook: invoked with no args; checks the staged-add set.
#   - CI: pass a base ref as $1 (e.g. origin/main) to check the diff range.
#   - Manual: `bash scripts/check-src-additions.sh origin/main` for a dry run.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Resolve the file set to inspect.
if [ "$#" -ge 1 ] && [ -n "$1" ]; then
  # CI / manual: diff vs the supplied base ref.
  base="$1"
  added="$(git -C "$REPO_ROOT" diff --diff-filter=A --name-only "$base"...HEAD -- 'src/**' 2>/dev/null || true)"
else
  # Pre-commit: only the staged-add set.
  added="$(git -C "$REPO_ROOT" diff --diff-filter=A --cached --name-only -- 'src/**' 2>/dev/null || true)"
fi

if [ -n "$added" ]; then
  cat >&2 <<EOF
ERROR: new files added under repo-root src/ are not allowed.

src/ is gone: every canonical home for new code lives under packages/*.
See ARCHITECTURE.md ("Decision tree: where does new code go?") for the right
package, and ARCHITECTURE.md ("How guardrails enforce this") for context on
this check (T060).

Offending files:
$added
EOF
  exit 1
fi

exit 0
