#!/usr/bin/env bash
# Compact verification runner (AGENTS.md §11.2).
#
# Usage:
#   bash scripts/verify.sh fast   # frontend checks + make test + clean-tree check
#   bash scripts/verify.sh full   # fast + test-auth + e2e + e2e-https + check-prod
#
# Full output goes to .tmp/verify-<mode>.log; stdout shows only the failing
# blocks (the last lines of that block), the PASS/FAIL line and the stage
# timing table. The clean-tree check can be skipped for development runs with
# VERIFY_ALLOW_DIRTY=1.
#
# Stage timings (added for the verify-speed work): every stage writes one row
# into .tmp/verify-<mode>.tsv, sub-stages come from the "[MAKE-TIME] <label>
# <seconds>s" lines the Makefile/compose stands emit, and the summary tables
# land in .tmp/verify-timing.txt (.tmp/verify-timing-<mode>.txt) and at the end
# of stdout. Host characteristics are captured once per run into
# .tmp/verify-host.txt so a measurement can never be quoted without them.
#
# VERIFY_SKIP_DOTNET=1 drops the .NET steps (make test / test-auth / the part
# of e2e that builds the services). It exists for frontend-only work while
# nuget.org is unreachable (TD-51) — a merge into main always needs the FULL
# run, and any report quoting a skipped run must say so explicitly.
#
# VERIFY_BUILD_NO_CACHE=1 builds every stand image with --no-cache (the cold
# measurement); without it the shared BuildKit cache is reused (the normal,
# warm run). E2E_BUILD_ARGS / E2E_HTTPS_BUILD_ARGS do the same for one stand.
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

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root_dir" || exit 1

log_dir=".tmp"
log="$log_dir/verify-$mode.log"
tsv="$log_dir/verify-$mode.tsv"
host_file="$log_dir/verify-host.txt"
timing_file="$log_dir/verify-timing-$mode.txt"
mkdir -p "$log_dir"
: >"$log"
: >"$tsv"

failed=0

# Extra build flags for the stand images: the cold measurement passes
# --no-cache, the normal run reuses the shared BuildKit cache.
if [ "${VERIFY_BUILD_NO_CACHE:-0}" = "1" ]; then
  export E2E_BUILD_ARGS="${E2E_BUILD_ARGS:---no-cache}"
  export E2E_HTTPS_BUILD_ARGS="${E2E_HTTPS_BUILD_ARGS:---no-cache}"
fi

# ---- host characteristics (a timing without them is not a measurement) -----
{
  echo "# verify-$mode $(date -Is)"
  echo "nproc: $(nproc 2>/dev/null || echo '?')"
  echo "loadavg: $(cat /proc/loadavg)"
  echo "mem:"; free -h | sed 's/^/  /'
  echo "disk (repo):"; df -h . | sed 's/^/  /'
  echo "docker:"; docker info --format '  storage-driver={{.Driver}} cpus={{.NCPU}} mem={{.MemTotal}}' 2>/dev/null
  echo "compose-project: ${COMPOSE_PROJECT:-infra}"
  echo "build-cache: ${VERIFY_BUILD_NO_CACHE:+no-cache}${VERIFY_BUILD_NO_CACHE:-warm}"
} >"$host_file"
printf '[HOST] nproc=%s loadavg=%s (%s)\n' "$(nproc 2>/dev/null || echo '?')" "$(cut -d' ' -f1-3 /proc/loadavg)" "$host_file"

# Read a value from infra/.env (the file Compose uses for the dev stack).
env_get() {
  local key="$1"
  sed -n "s/^${key}=//p" infra/.env 2>/dev/null | tail -n 1
}

# Dev-only OpenAPI loopback ports (compose.override.yml, gen:api).
web_dev_port="${WEB_DEV_PORT:-$(env_get WEB_DEV_PORT)}"
web_dev_port="${web_dev_port:-18097}"
auth_dev_port="${AUTH_DEV_PORT:-$(env_get AUTH_DEV_PORT)}"
auth_dev_port="${auth_dev_port:-18096}"

# The dev stack (compose.yml + the dev override) — same files as `make up`.
compose_dev() {
  docker compose -p "${COMPOSE_PROJECT:-infra}" -f infra/compose.yml -f infra/compose.override.yml "$@"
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
    if curl -fsS "http://127.0.0.1:${web_dev_port}/swagger/v1/swagger.json" >/dev/null 2>&1 \
      && curl -fsS "http://127.0.0.1:${auth_dev_port}/swagger/v1/swagger.json" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  echo "error: the Models/Auth Swagger documents did not become available in 180 s" >&2
  return 1
}

# run <name> <command...> — stream the whole output into the log, print only
# the failing block's tail on stdout, record the stage duration.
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
  printf '%s\t%d\t%d\n' "$name" "$elapsed" "$rc" >>"$tsv"
  printf '[TIME] %-35s %4ds\n' "$name" "$elapsed" | tee -a "$log"
  if [ "$rc" -ne 0 ]; then
    failed=1
    printf '\n--- FAIL: %s (exit %d) ---\n' "$name" "$rc"
    tail -n +"$start" "$log" | tail -n 45
    printf '  (full log: %s)\n' "$log"
  fi
}

# npm ci only when the installed tree does not match package-lock.json (a fresh
# worktree, a changed lock file); otherwise it is a no-op and costs nothing.
run "frontend:npm-ci" bash -c '
  cd frontend || exit 1
  if [ -f node_modules/.package-lock.json ] && cmp -s package-lock.json node_modules/.package-lock.json; then
    echo "node_modules already matches package-lock.json — skipping npm ci"
    exit 0
  fi
  npm ci --no-audit --no-fund
'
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

# ---- stage timing report (table -> .tmp/verify-timing.txt + stdout) --------
report=()
if command -v node >/dev/null 2>&1; then
  node scripts/verify-timing.mjs \
    --mode "$mode" --log "$log" --tsv "$tsv" --out "$timing_file" \
    --pw "$log_dir/pw-http.json,$log_dir/pw-https.json" >>"$log" 2>&1
  rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "warning: the stage timing report failed (see $log)" >&2
  else
    report=("$timing_file")
  fi
else
  echo "warning: node not found — no stage timing report" >&2
fi

if [ "${#report[@]}" -gt 0 ]; then
  printf '\n'
  cat "${report[0]}"
fi

if [ "$failed" -ne 0 ]; then
  printf '\nFAIL verify-%s (%s) — full log: %s\n' "$mode" "$(date +%H:%M:%S)" "$log"
  exit 1
fi
printf '\nPASS verify-%s (%s) — full log: %s\n' "$mode" "$(date +%H:%M:%S)" "$log"
