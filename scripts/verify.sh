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
#
# VERIFY_SKIP_DOTNET=1 drops the .NET steps (make test / test-auth / the part
# of e2e that builds the services). It exists for frontend-only work while
# nuget.org is unreachable (TD-51) — a merge into main always needs the FULL
# run, and any report quoting a skipped run must say so explicitly.
#
# TD-52 (host resources): every step that needs a stack manages it itself.
#   - `frontend:gen-api-check` needs the Models + Auth Swagger documents. If
#     those two services are not running, ONLY they (plus their dependencies
#     and one-shot migrations) are started and stopped again afterwards;
#   - `make e2e` / `make e2e-https` start a throwaway stand. Running the dev
#     stack at the same time put two SwiftShader renderers and a second set of
#     Postgres/S3/RabbitMQ on the same host, and a random set of tests hit
#     their timeouts. The full run stops the dev stack for the duration of the
#     e2e steps and restores it afterwards if it was running.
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

# The dev stack (compose.yml + the dev override) — same files as `make up`.
compose_dev() {
  docker compose -f infra/compose.yml -f infra/compose.override.yml "$@"
}

# True when at least one container of the dev-stack project is running.
dev_stack_running() {
  [ -n "$(compose_dev ps --status running -q 2>/dev/null)" ]
}

# True when every service named on the command line is running in the dev stack.
dev_stack_has() {
  local running
  running="$(compose_dev ps --status running --services 2>/dev/null)"
  local service
  for service in "$@"; do
    printf '%s\n' "$running" | grep -qx "$service" || return 1
  done
  return 0
}

# Waits for the two Swagger documents gen:api.mjs merges (dev-only loopback).
wait_for_openapi() {
  local i
  for i in $(seq 1 90); do
    if curl -fsS http://127.0.0.1:18097/swagger/v1/swagger.json >/dev/null 2>&1 \
      && curl -fsS http://127.0.0.1:18096/swagger/v1/swagger.json >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  echo "error: the Models/Auth Swagger documents did not become available in 180 s" >&2
  return 1
}

# run <name> <command...> — stream the whole output into the log, print only
# the failing block's tail on stdout.
run() {
  local name="$1"
  shift
  local start rc started elapsed
  printf '\n===== %s =====\n' "$name" >>"$log"
  start=$(( $(wc -l <"$log") + 1 ))
  started=$SECONDS
  "$@" >>"$log" 2>&1
  rc=$?
  elapsed=$((SECONDS - started))
  printf '[TIME] %-35s %4ds\n' "$name" "$elapsed" | tee -a "$log"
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
# gen:api:check reads the live Swagger documents: start the two services that
# serve them (and their dependencies) only when they are not already up, and
# stop them again so the e2e stands get the host to themselves (TD-52).
openapi_started=0
if ! dev_stack_has models auth; then
  # Only a *stopped* dev stack is fully torn down again afterwards; a partially
  # running one belongs to the developer and is left as it is.
  if ! dev_stack_running; then
    openapi_started=1
  fi
  run "openapi:start" compose_dev up -d models auth
fi
run "openapi:wait" wait_for_openapi
run "frontend:gen-api-check" bash -c 'cd frontend && npm run gen:api:check'
if [ "$openapi_started" = 1 ]; then
  run "openapi:stop" compose_dev down --remove-orphans
fi
run "processing:three-version-guard" node scripts/check-three-version.mjs
run "processing:make-test-processing" make test-processing
run "frontend:auth-asset-guard" bash -c 'cd frontend && node scripts/optimize-auth-object.mjs --check'
# Every var(--x) must resolve: a missing token is silently dropped, and that is
# exactly how the white-on-white dropdown got shipped (TD-62, step 6.5c-3).
run "frontend:token-audit" bash -c 'cd frontend && npm run audit:tokens --silent'
run "frontend:control-audit" bash -c 'cd frontend && npm run audit:controls --silent'
if [ "${VERIFY_SKIP_DOTNET:-0}" != "1" ]; then
  run "backend:make-test" make test
else
  printf '\n===== backend:make-test (SKIPPED: VERIFY_SKIP_DOTNET=1) =====\n' >>"$log"
fi

if [ "$mode" = "full" ] && [ "${VERIFY_SKIP_DOTNET:-0}" != "1" ]; then
  run "auth:make-test-auth" make test-auth

  # TD-52: the e2e stand must not share the host with the dev stack.
  dev_stack_was_up=0
  if dev_stack_running; then
    dev_stack_was_up=1
    run "e2e:stop-dev-stack" make down
  fi
  run "e2e:make-e2e" make e2e
  run "e2e:make-e2e-https" make e2e-https
  if [ "$dev_stack_was_up" = 1 ]; then
    run "e2e:restore-dev-stack" make up
  fi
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
