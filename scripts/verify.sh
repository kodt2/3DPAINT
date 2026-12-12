#!/usr/bin/env bash
# Compact verification runner (AGENTS.md §11.2).
#
# Usage:
#   bash scripts/verify.sh fast   # frontend checks + make test + clean-tree check
#   bash scripts/verify.sh full   # fast + test-auth + e2e + e2e-https + check-prod
#
# Full output goes to .tmp/verify-<mode>.log; stdout shows only the failing
# blocks (the last lines of that block) and the final PASS/FAIL line. The
# clean-tree check can be skipped for development runs with VERIFY_ALLOW_DIRTY=1.
set -uo pipefail

mode="${1:-fast}"
case "$mode" in
  fast | full) ;;
  *)
    echo "usage: bash scripts/verify.sh fast|full" >&2
    exit 2
    ;;
esac

log_dir=".tmp"
log="$log_dir/verify-$mode.log"
mkdir -p "$log_dir"
: >"$log"

failed=0

# run <name> <command...> — stream the whole output into the log, print only
# the failing block's tail on stdout.
run() {
  local name="$1"
  shift
  local start rc
  printf '\n===== %s =====\n' "$name" >>"$log"
  start=$(( $(wc -l <"$log") + 1 ))
  "$@" >>"$log" 2>&1
  rc=$?
  if [ "$rc" -ne 0 ]; then
    failed=1
    printf '\n--- FAIL: %s (exit %d) ---\n' "$name" "$rc"
    tail -n +"$start" "$log" | tail -n 45
    printf '  (full log: %s)\n' "$log"
  fi
}

run "frontend:lint" bash -c 'cd frontend && npm run lint'
# 'tsc -b' (not 'tsc --noEmit': this project uses build mode / project
# references, so --noEmit silently checks nothing).
run "frontend:tsc" bash -c 'cd frontend && npx tsc -b'
run "frontend:vitest" bash -c 'cd frontend && npx vitest run src'
run "frontend:build" bash -c 'cd frontend && npm run build'
run "frontend:gen-api-check" bash -c 'cd frontend && npm run gen:api:check'
run "processing:three-version-guard" node scripts/check-three-version.mjs
run "processing:make-test-processing" make test-processing
run "backend:make-test" make test

if [ "$mode" = "full" ]; then
  run "auth:make-test-auth" make test-auth
  run "e2e:make-e2e" make e2e
  run "e2e:make-e2e-https" make e2e-https
  run "prod:make-check-prod" make check-prod
fi

if [ "${VERIFY_ALLOW_DIRTY:-0}" != "1" ]; then
  dirty="$(git status --porcelain)"
  if [ -n "$dirty" ]; then
    failed=1
    printf '\n--- FAIL: git status is not clean ---\n%s\n' "$(printf '%s\n' "$dirty" | head -n 20)"
  fi
fi

if [ "$failed" -ne 0 ]; then
  printf '\nFAIL verify-%s (%s) — full log: %s\n' "$mode" "$(date +%H:%M:%S)" "$log"
  exit 1
fi
printf '\nPASS verify-%s (%s) — full log: %s\n' "$mode" "$(date +%H:%M:%S)" "$log"
