#!/usr/bin/env bash
# Compact verification runner (AGENTS.md §11.2).
#
# Usage:
#   bash scripts/verify.sh fast      # frontend + processing + .NET checks + clean tree
#   bash scripts/verify.sh full      # fast + Auth tests + e2e (http) + e2e-https + check-prod
#   bash scripts/verify.sh changed   # only the groups the diff touches + a smoke e2e
#
# Options / env:
#   --no-cache / VERIFY_NO_CACHE=1   ignore the tree-hash cache (see below)
#   VERIFY_BASE=<ref>                base for `changed` (default origin/main, else main)
#   VERIFY_ALLOW_DIRTY=1             skip the clean-tree gate (development runs)
#   VERIFY_SKIP_DOTNET=1             drop the .NET steps (TD-51: nuget.org down)
#   VERIFY_BUILD_NO_CACHE=1          build every stand image with --no-cache (cold run)
#   E2E_WORKERS=<n>                  Playwright workers (default 2, see ADR/README)
#
# Output: the full log goes to .tmp/verify-<mode>.log, stdout shows only the
# failing blocks (their tails), the stage timing table and the PASS/FAIL line.
#
# Stage timings: each stage/sub-stage records its duration; the summary table
# goes to .tmp/verify-timing-<mode>.txt (.tmp/verify-timing.txt for the latest
# run) and to the end of stdout, next to the host characteristics
# (.tmp/verify-host.txt) it was measured on.
#
# Concurrency (measured, see README «Проверки» + the verify-speed report):
#   * phase 1 runs the groups that only need CPU/containers CONCURRENTLY:
#     OpenAPI dev containers + gen:api:check, the frontend block, the Python
#     suite and the .NET test stands. They use separate compose projects, so
#     they cannot collide.
#   * phase 2 (the e2e stands) runs EXCLUSIVELY: TD-52 — a second stack next to
#     the e2e stand turns the Playwright suite into random timeouts. The http and
#     the https stand do run concurrently, because the https side is the small
#     @https subset.
#   * Playwright keeps 2 workers on purpose: 4 workers were measured to be
#     slower and flaky (the stand's Processing worker is a single consumer and
#     the WebGL specs saturate the CPU).
#
# Tree-hash cache: a green `full` run stores `.tmp/verify-cache/<mode>-<key>`
# where <key> is the git tree hash of the verified content (for a dirty tree:
# hash of HEAD's tree + status + diff). A second run on the same content prints
# `PASS (cached, tree ...)` and does nothing. Any content change changes the key;
# `--no-cache` (or VERIFY_NO_CACHE=1) always runs. A merge into main must use a
# real run: `make verify-full VERIFY_NO_CACHE=1`.
set -uo pipefail

mode="${1:-fast}"
shift || true
no_cache="${VERIFY_NO_CACHE:-0}"
for arg in "$@"; do
  case "$arg" in
    --no-cache) no_cache=1 ;;
    *)
      echo "usage: bash scripts/verify.sh fast|full|changed [--no-cache]" >&2
      exit 2
      ;;
  esac
done

case "$mode" in
  fast | full | changed) ;;
  *)
    echo "usage: bash scripts/verify.sh fast|full|changed [--no-cache]" >&2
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
cache_dir="$log_dir/verify-cache"
mkdir -p "$log_dir" "$cache_dir"
: >"$log"
: >"$tsv"
# Playwright JSON reports of the previous run: a mode that does not run a stand
# must not have the timing report quote stale results.
rm -f "$log_dir/pw-http.json" "$log_dir/pw-https.json"

failed=0

# Extra build flags for the stand images: the cold measurement passes
# --no-cache, the normal run reuses the shared BuildKit cache.
if [ "${VERIFY_BUILD_NO_CACHE:-0}" = "1" ]; then
  export E2E_BUILD_ARGS="${E2E_BUILD_ARGS:---no-cache}"
  export E2E_HTTPS_BUILD_ARGS="${E2E_HTTPS_BUILD_ARGS:---no-cache}"
fi

# ---- tree-hash cache -------------------------------------------------------
tree_key() {
  if [ -z "$(git status --porcelain 2>/dev/null)" ]; then
    git rev-parse "HEAD^{tree}"
  else
    {
      git rev-parse "HEAD^{tree}"
      git status --porcelain
      git diff HEAD
    } | sha256sum | cut -d' ' -f1
  fi
}
cache_marker=""
if [ "$no_cache" != "1" ]; then
  cache_marker="$cache_dir/$mode-$(tree_key)"
  if [ -f "$cache_marker" ]; then
    printf 'PASS verify-%s (cached, tree %s) — %s\n' \
      "$mode" "$(sed -n 's/^tree=//p' "$cache_marker" | head -1)" "$(sed -n 's/^at=//p' "$cache_marker" | head -1)"
    printf 'note: content-identical to an earlier green run; use --no-cache (or VERIFY_NO_CACHE=1) to force a full run\n'
    exit 0
  fi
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
  echo "e2e-workers: ${E2E_WORKERS:-2}"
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

dev_stack_running() {
  [ -n "$(compose_dev ps --status running -q 2>/dev/null)" ]
}

dev_stack_has() {
  local running service
  running="$(compose_dev ps --status running --services 2>/dev/null)"
  for service in "$@"; do
    printf '%s\n' "$running" | grep -qx "$service" || return 1
  done
  return 0
}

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

# ---- sequential runner -----------------------------------------------------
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

# ---- parallel phase --------------------------------------------------------
job_names=()
job_pids=()
job_started=()
job_files=()

# parallel_add <name> <command...> — run one group in the background into its
# own log file (interleaving four groups in one file would be unreadable).
parallel_add() {
  local name="$1"
  shift
  local f="$log_dir/job-$name.log"
  : >"$f"
  job_names+=("$name")
  job_files+=("$f")
  job_started+=("$SECONDS")
  (
    JOB_LOG="$f"
    # step <label> <cmd...> — a sub-stage inside the job: "[MAKE-TIME]" lines
    # are picked up by scripts/verify-timing.mjs as sub-stages.
    step() {
      local label="$1"
      shift
      local t=$SECONDS rc
      printf '\n----- %s -----\n' "$label" >>"$JOB_LOG"
      "$@" >>"$JOB_LOG" 2>&1
      rc=$?
      printf '[MAKE-TIME] %s %ds\n' "$label" "$((SECONDS - t))" >>"$JOB_LOG"
      [ "$rc" -eq 0 ] || printf '\n--- FAIL (exit %d): %s ---\n' "$rc" "$label" >>"$JOB_LOG"
      return $rc
    }
    "$@"
  ) &
  job_pids+=($!)
}

# parallel_join — wait for every job, replay their logs in declaration order.
parallel_join() {
  local i rc elapsed
  for i in "${!job_names[@]}"; do
    wait "${job_pids[$i]}"
    rc=$?
    elapsed=$((SECONDS - job_started[i]))
    printf '∥ %s\t%d\t%d\n' "${job_names[$i]}" "$elapsed" "$rc" >>"$tsv"
    printf '[TIME] ∥ %-33s %4ds\n' "${job_names[$i]}" "$elapsed" | tee -a "$log"
    printf '\n===== %s =====\n' "${job_names[$i]}" >>"$log"
    cat "${job_files[$i]}" >>"$log"
    if [ "$rc" -ne 0 ]; then
      failed=1
      printf '\n--- FAIL: %s (exit %d) ---\n' "${job_names[$i]}" "$rc"
      tail -n 45 "${job_files[$i]}"
      printf '  (full log: %s)\n' "${job_files[$i]}"
    fi
  done
  job_names=()
  job_pids=()
  job_started=()
  job_files=()
}

# ---- job bodies ------------------------------------------------------------
npm_ci() {
  cd frontend || return 1
  if [ -f node_modules/.package-lock.json ] && cmp -s package-lock.json node_modules/.package-lock.json; then
    echo "node_modules already matches package-lock.json — skipping npm ci"
    return 0
  fi
  cd .. && bash -c 'cd frontend && npm ci --no-audit --no-fund'
}

job_frontend() {
  # `npm ci` runs in `install_deps` before the parallel phase: it rewrites
  # node_modules, and `job_openapi` calls `npx openapi-typescript` from the same
  # directory — running them concurrently made `npx` fail with
  # "MODULE_NOT_FOUND .../.bin/openapi-typescript" (npm reports it as
  # "npm ERR! canceled") whenever package-lock and the installed tree drifted.
  step "frontend:lint" bash -c 'cd frontend && npm run lint' || return 1
  # 'tsc -b' (not 'tsc --noEmit': this project uses build mode / project
  # references, so --noEmit silently checks nothing).
  step "frontend:tsc" bash -c 'cd frontend && npx tsc -b' || return 1
  step "frontend:vitest" bash -c 'cd frontend && npx vitest run src' || return 1
  step "frontend:build" bash -c 'cd frontend && npm run build' || return 1
  step "frontend:auth-asset-guard" bash -c 'cd frontend && node scripts/optimize-auth-object.mjs --check' || return 1
  # Every var(--x) must resolve: a missing token is silently dropped, and that
  # is exactly how the white-on-white dropdown got shipped (TD-62, 6.5c-3).
  step "frontend:token-audit" bash -c 'cd frontend && npm run audit:tokens --silent' || return 1
  step "frontend:control-audit" bash -c 'cd frontend && npm run audit:controls --silent' || return 1
  step "processing:three-version-guard" node scripts/check-three-version.mjs || return 1
}

job_processing() {
  step "processing:make-test-processing" make test-processing
}

job_dotnet() {
  step "backend:make-test" make test || return 1
  step "auth:make-test-auth" make test-auth
}

# gen:api:check reads the live Swagger documents: start the two services that
# serve them (and their dependencies) only when they are not already up, and
# stop them again so the e2e stands get the host to themselves (TD-52).
job_openapi() {
  local started=0
  if ! dev_stack_has models auth; then
    if ! dev_stack_running; then
      started=1
    fi
    step "openapi:start" compose_dev up -d models auth || return 1
  fi
  step "openapi:wait" wait_for_openapi || return 1
  step "frontend:gen-api-check" bash -c 'cd frontend && npm run gen:api:check'
  local rc=$?
  if [ "$started" = 1 ]; then
    step "openapi:stop" compose_dev down --remove-orphans
  fi
  return $rc
}

job_e2e_smoke() {
  step "e2e:make-e2e-smoke" make e2e E2E_ARGS="--grep @smoke"
}

# ---- what to run -----------------------------------------------------------
need_frontend=1
need_processing=1
need_dotnet=1
need_e2e=1
changed_note=""

if [ "$mode" = "changed" ]; then
  base="${VERIFY_BASE:-origin/main}"
  if ! git rev-parse --verify -q "$base" >/dev/null; then
    base="main"
  fi
  changed_paths="$(
    { git diff --name-only "$base"...HEAD 2>/dev/null
      git diff --name-only HEAD 2>/dev/null
      git ls-files -o --exclude-standard
    } | sort -u
  )"
  need_frontend=0
  need_processing=0
  need_dotnet=0
  need_e2e=0
  docs_only=1
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    case "$p" in
      docs/* | *.md | .github/*) ;;
      frontend/*)
        docs_only=0
        need_frontend=1
        ;;
      services/processing/*) docs_only=0; need_processing=1 ;;
      services/models/* | services/gateway/* | services/auth/* | contracts/* | global.json) docs_only=0; need_dotnet=1 ;;
      *) docs_only=0; need_frontend=1; need_processing=1; need_dotnet=1 ;;
    esac
  done <<<"$changed_paths"
  if [ "$docs_only" = 1 ]; then
    need_frontend=0
    need_processing=0
    need_dotnet=0
  fi
  # Any code change gets the e2e smoke; a docs-only diff does not need a stand.
  if [ "$need_frontend$need_processing$need_dotnet" != "000" ]; then
    need_e2e=1
  fi
  changed_paths_count="$(printf '%s\n' "$changed_paths" | grep -c . || true)"
  changed_note="changed vs $base: ${changed_paths_count} path(s)"
  printf '[CHANGED] %s — frontend=%d processing=%d dotnet=%d e2e=smoke\n' \
    "$changed_note" "$need_frontend" "$need_processing" "$need_dotnet"
  printf 'note: `verify-changed` is an INTERMEDIATE check (path-based selection).\n'
  printf '      A merge into main still needs a full `make verify-full`.\n'
fi

if [ "${VERIFY_SKIP_DOTNET:-0}" = "1" ]; then
  need_dotnet=0
  printf '[SKIP] .NET steps skipped (VERIFY_SKIP_DOTNET=1) — a merge needs the full run\n'
fi

# ---- sequential pre-step: install dependencies once ------------------------
# Must not overlap the parallel phase: `npm ci` deletes node_modules/.bin, which
# `frontend:gen-api-check` (via npx) and the frontend steps use.
if [ "$need_frontend" = 1 ]; then
  run "frontend:npm-ci" npm_ci
fi

# ---- phase 1: everything that does not need the host to itself --------------
phase_started=$SECONDS
[ "$need_frontend" = 1 ] && parallel_add frontend job_frontend
[ "$need_processing" = 1 ] && parallel_add processing job_processing
[ "$need_dotnet" = 1 ] && parallel_add dotnet job_dotnet
# gen:api:check belongs to the frontend group, but it is cheap and needs the
# dev containers; it runs for the full/`changed`-with-frontend runs only.
if [ "$need_frontend" = 1 ]; then
  parallel_add openapi job_openapi
fi
if [ "${#job_names[@]}" -gt 0 ]; then
  parallel_join
  printf '%s\t%d\t0\n' "phase1:parallel" "$((SECONDS - phase_started))" >>"$tsv"
  printf '[TIME] %-35s %4ds\n' "phase1:parallel" "$((SECONDS - phase_started))" | tee -a "$log"
fi

# ---- phase 2: the e2e stands (exclusive: TD-52) ----------------------------
if [ "$mode" != "fast" ] && [ "${VERIFY_SKIP_DOTNET:-0}" != "1" ] && [ "$need_e2e" = 1 ]; then
  phase_started=$SECONDS
  dev_stack_was_up=0
  if dev_stack_running; then
    dev_stack_was_up=1
    run "e2e:stop-dev-stack" make down
  fi
  if [ "$mode" = "full" ]; then
    # SEQUENTIAL on purpose: the two stands were measured to run for ~2x the
    # time (and to flake) when their Playwright suites overlap — the stands share
    # the host with the SwiftShader renderer, and the load average triples. The
    # whole https phase is the small @https subset now, so it costs ~3 min.
    run "e2e:make-e2e" make e2e
    run "e2e:make-e2e-https" make e2e-https
  else
    parallel_add e2e-http job_e2e_smoke
    parallel_join
  fi
  if [ "$dev_stack_was_up" = 1 ]; then
    run "e2e:restore-dev-stack" make up
  fi
  # Informational only: the stand runs above are already top-level stages.
  printf '[TIME] %-35s %4ds\n' "e2e:phase-wall" "$((SECONDS - phase_started))" | tee -a "$log"
  if [ "$mode" = "full" ]; then
    run "prod:make-check-prod" make check-prod
  fi
fi

# The clean-tree gate protects `fast`/`full` (an uncommitted change must not ride
# along with a green run). `changed` is meant to be used WHILE working, so a
# dirty tree there is expected: it only reports what is uncommitted.
if [ "$mode" = "changed" ]; then
  dirty_count="$(git status --porcelain | grep -c . || true)"
  printf '\n[INFO] verify-changed: %s uncommitted path(s) — the run covers them as they are on disk\n' "$dirty_count"
elif [ "${VERIFY_ALLOW_DIRTY:-0}" != "1" ]; then
  dirty="$(git status --porcelain)"
  if [ -n "$dirty" ]; then
    failed=1
    printf '\n--- FAIL: git status is not clean ---\n%s\n' "$(printf '%s\n' "$dirty" | head -n 20)"
  fi
fi

# ---- stage timing report ---------------------------------------------------
if command -v node >/dev/null 2>&1; then
  node scripts/verify-timing.mjs \
    --mode "$mode" --log "$log" --tsv "$tsv" --out "$timing_file" \
    --pw "$log_dir/pw-http.json,$log_dir/pw-https.json" >>"$log" 2>&1 || \
    echo "warning: the stage timing report failed (see $log)" >&2
  cp -f "$timing_file" "$log_dir/verify-timing.txt" 2>/dev/null
  printf '\n'
  cat "$timing_file" 2>/dev/null
fi

if [ "$failed" -ne 0 ]; then
  printf '\nFAIL verify-%s (%s) — full log: %s\n' "$mode" "$(date +%H:%M:%S)" "$log"
  exit 1
fi
if [ -n "$cache_marker" ]; then
  printf 'tree=%s\nat=%s\n' "$(tree_key)" "$(date -Is)" >"$cache_marker"
fi
printf '\nPASS verify-%s (%s) — full log: %s\n' "$mode" "$(date +%H:%M:%S)" "$log"
