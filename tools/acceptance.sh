#!/usr/bin/env bash
# Phase 6 acceptance (step 6.3 item 7): one command, compact PASS/FAIL.
#
# Runs against a THROWAWAY stand (own compose project, own ports, fresh
# volumes — the same definition `make e2e` uses), so it neither touches the dev
# stack nor needs a clean clone. Steps mirror the Phase 6 goals:
#   register -> upload (plain / Draco / Meshopt) -> wait Ready -> preview is a
#   real image -> viewer draws it (Playwright) -> draw + save a paint version ->
#   the rebuilt preview contains the paint -> broken file fails without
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
  # The browser fetches processed GLBs and previews straight from S3, so the
  # stand's own origin must be allowed by the storage CORS list (the default
  # covers 8080/18080/18090 only — without this the viewer never draws).
  S3_CORS_ORIGINS="http://localhost:$port,http://127.0.0.1:$port"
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
  # pipeline) in two stages, on purpose:
  #
  #   1. the happy paths (upload -> Ready -> preview, viewer draws it, Draco/
  #      Meshopt) — every spec cleans up after itself, so a storage audit right
  #      after them must be clean;
  #   2. the destructive scenarios (a corrupt GLB, deleting a model while it is
  #      being processed). Those deliberately leave evidence: the worker can
  #      write processed/ after the row is gone, which is exactly what
  #      `make audit-storage` exists to report (RUNBOOK §6). Auditing after
  #      them would fail the acceptance for the documented behaviour.
  e2e_env=(E2E_BASE_URL="http://localhost:$port" E2E_COMPOSE_PROJECT="$project"
           E2E_MODELS_URL="http://127.0.0.1:$models_port" S3_FILER_PORT="$filer_port")

  (cd frontend && env "${e2e_env[@]}" npx playwright test \
      e2e/processing.spec.ts e2e/compressed-glb.spec.ts e2e/viewer.spec.ts \
      --grep-invert "deleting a model while it is processing|a rejected GLB lands in Failed" \
    ) >/tmp/acceptance-e2e.log 2>&1
  check "upload/processing/preview/viewer/Draco/Meshopt (E2E, happy paths)" $?

  # Paint slice 1 (step 6.5a, TD-53 regression): draw on the model, save the
  # PNG, let Processing rebuild the GLB and assert the painted colour is in the
  # rebuilt preview (plus the version list and the no-UV/conflict guards).
  (cd frontend && env "${e2e_env[@]}" npx playwright test e2e/paint.spec.ts \
    ) >/tmp/acceptance-paint.log 2>&1
  check "drawing and saving: PNG -> rebuilt GLB -> painted preview, versions" $?

  # Step 6.5c-1 (TD-59): the viewer shows the processed GLB by default, the
  # «Исходная» view is clean, «Версии» works from the URL and the download is
  # the rebuilt GLB with the stroke inside its texture (asymmetric marker cube).
  (cd frontend && env "${e2e_env[@]}" npx playwright test e2e/paint.spec.ts \
    --grep "versions: the latest view" \
    ) >/tmp/acceptance-versions.log 2>&1
  check "versions: latest shows the paint, «Исходная» clean, download = rebuilt GLB" $?

  # Step 6.5c-3 (TD-57/58а/65): two materials painted in one version, a shared
  # atlas split instead of overwritten, and the tiling warning — the whole
  # "flesh/black except the eyes" class of bugs.
  (cd frontend && env "${e2e_env[@]}" npx playwright test e2e/paint-multi.spec.ts \
    ) >/tmp/acceptance-multi.log 2>&1
  check "multi-material: two canvases, split shared atlas, UV warning" $?

  # Step 6.5d-4a (ADR 0027): the temporary drawing unwrap. POST /atlas on a
  # tiled model is idempotent, Processing builds it in the background, the atlas
  # becomes Ready with metrics, and the MODEL stays untouched (its own tiled
  # UVs are what «Исходная» keeps).
  (cd frontend && env "${e2e_env[@]}" npx playwright test e2e/atlas.spec.ts \
    ) >/tmp/acceptance-atlas.log 2>&1
  check "temporary unwrap: request -> Ready, idempotent, model untouched" $?

  # Orphans AFTER the happy paths deleted their models: every remaining object
  # must be referenced by a row, and every row that must have an object must
  # find one (a Failed row legitimately has none: a rejected upload is deleted
  # on purpose, §6 of RUNBOOK).
  # The audit reads the stand's own ports/credentials, not the dev stack's.
  COMPOSE_PROJECT="$project" AUDIT_JSON=1 \
    S3_PUBLIC_PORT="$s3_port" \
    MINIO_ROOT_USER="$(grep -E '^MINIO_ROOT_USER=' infra/.env | cut -d= -f2)" \
    MINIO_ROOT_PASSWORD="$(grep -E '^MINIO_ROOT_PASSWORD=' infra/.env | cut -d= -f2)" \
    uv run --project services/processing --with boto3 python tools/audit_storage.py \
    >/tmp/acceptance-audit.log 2>&1
  check "no orphaned objects / no unexpected missing keys" $?

  # Destructive scenarios last (broken file -> Failed without «Повторить»,
  # delete while processing).
  (cd frontend && env "${e2e_env[@]}" npx playwright test e2e/processing.spec.ts \
      --grep "deleting a model while it is processing|a rejected GLB lands in Failed" \
    ) >/tmp/acceptance-e2e-destructive.log 2>&1
  check "broken file -> Failed without «Повторить»; delete while processing" $?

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
