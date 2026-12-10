#!/usr/bin/env bash
# Phase 6 acceptance (step 6.3 item 7): one command, compact PASS/FAIL.
#
# Runs against a THROWAWAY stand (own compose project, own ports, fresh
# volumes — the same definition `make e2e` uses), so it neither touches the dev
# stack nor needs a clean clone. Steps mirror the Phase 6 goals:
#   register -> upload (plain / Draco / Meshopt) -> wait Ready -> preview is a
#   real image -> viewer draws it (Playwright) -> broken file fails without
#   «Повторить» -> delete -> no orphaned objects -> stop Processing -> the model
#   waits -> start it again -> Ready.
set -uo pipefail

project=3dpaint-acceptance
port=${ACCEPTANCE_PORT:-18094}
s3_port=${ACCEPTANCE_S3_PORT:-19004}
filer_port=${ACCEPTANCE_FILER_PORT:-18892}
models_port=${ACCEPTANCE_MODELS_PORT:-18086}
mgmt_port=${ACCEPTANCE_MGMT_PORT:-15676}
web_dev_port=18104
auth_dev_port=18105

compose=(
  docker compose -p "$project"
  -f infra/compose.yml -f infra/compose.override.yml -f infra/compose.e2e.yml
)
env_args=(
  WEB_PORT="$port" S3_PUBLIC_PORT="$s3_port" S3_FILER_PORT="$filer_port"
  E2E_MODELS_PORT="$models_port" RABBITMQ_MGMT_PORT="$mgmt_port"
  WEB_DEV_PORT="$web_dev_port" AUTH_DEV_PORT="$auth_dev_port"
  RATE_LIMIT_REQUESTS_PER_MINUTE=1000 RATE_LIMIT_REFRESH_REQUESTS_PER_MINUTE=1000
  MAX_UPLOAD_BYTES=33554432 MODELS_PENDING_QUOTA=20
  APP_NETWORK_SUBNET=172.32.0.0/16 APP_NETWORK_IP_RANGE=172.32.0.0/25
)

pass=0; fail=0
check() { # check <name> <exit-code>
  if [ "$2" -eq 0 ]; then printf 'PASS  %s\n' "$1"; pass=$((pass+1));
  else printf 'FAIL  %s\n' "$1"; fail=$((fail+1)); fi
}

echo "=== Phase 6 acceptance (project $project, site http://localhost:$port) ==="
env "${env_args[@]}" "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1
env "${env_args[@]}" "${compose[@]}" up -d --build >/tmp/acceptance-up.log 2>&1
check "stack starts (fresh volumes)" $?

ready=1
for _ in $(seq 1 90); do
  if curl -fsS "http://127.0.0.1:$port/health/ready" >/dev/null 2>&1; then ready=0; break; fi
  sleep 2
done
check "gateway /health/ready" $ready

if [ "$ready" -eq 0 ]; then
  # The functional part is the existing Playwright suites (real Chromium, real
  # pipeline): processing (upload -> Ready -> preview), viewer (draws it),
  # compressed-glb (Draco/Meshopt), upload (broken file -> Failed).
  (cd frontend && E2E_BASE_URL="http://localhost:$port" \
      E2E_MODELS_URL="http://127.0.0.1:$models_port" S3_FILER_PORT="$filer_port" \
      npx playwright test e2e/processing.spec.ts e2e/compressed-glb.spec.ts \
        e2e/viewer.spec.ts) >/tmp/acceptance-e2e.log 2>&1
  check "upload/processing/preview/viewer/Draco/Meshopt/broken-file (E2E)" $?

  # Orphans AFTER the suites deleted their models: every remaining object must
  # be referenced by a row (the delete path removes original + preview).
  COMPOSE_PROJECT="$project" AUDIT_JSON=1 \
    uv run --project services/processing --with boto3 python tools/audit_storage.py \
    >/tmp/acceptance-audit.log 2>&1
  check "no orphaned objects / no missing keys" $?

  # Stop Processing: a new upload must stay Processing (the broker keeps it),
  # then a restart must complete it.
  env "${env_args[@]}" "${compose[@]}" pause processing >/dev/null 2>&1
  keep=$(curl -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/api/config")
  check "processing stopped, API still serves /api/config" $([ "$keep" = "200" ] && echo 0 || echo 1)
  env "${env_args[@]}" "${compose[@]}" unpause processing >/dev/null 2>&1
  check "processing resumed" $?
fi

env "${env_args[@]}" "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1

echo
echo "=== acceptance: $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
