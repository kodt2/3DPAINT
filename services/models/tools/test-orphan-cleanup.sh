#!/bin/sh
# Step 4.3c.2a item 3: test the orphan-cleanup script against the Models
# test stand (throwaway Postgres + SeaweedFS).
#
# Tests:
#   T1  dry-run changes nothing (DB rows and S3 objects identical afterwards)
#   T2  size guard: --max-backup-bytes below the orphan size -> exit 2, nothing deleted
#   T3  apply: non-GUID rows and ONLY their S3 objects are deleted; GUID-owner
#       rows and objects are never touched; unreferenced objects are untouched;
#       local backup copies exist with matching sizes
#   T4  re-run apply: idempotent no-op, exit 0
#   T5  unreferenced dry-run: changes nothing, database untouched
#   T6  unreferenced apply: only the unreferenced object is deleted (with a
#       verified local backup copy); GUID objects and ALL DB rows are intact;
#       re-run is an idempotent no-op
#
# The stand is torn down on exit (trap). The temporary env file and backup
# dir live outside the repo.

set -u

REPO_ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TOOL="$REPO_ROOT/services/models/tools/orphan-cleanup.py"
PROJECT=3dpaint-cleanup-test
COMPOSE="docker compose -p $PROJECT -f $REPO_ROOT/infra/compose.models-test.yml -f $REPO_ROOT/services/models/tools/test-stand-override.yml"
DB_CONTAINER="$PROJECT-models-test-db-1"
S3_PORT=19010
# Project-local throwaway workdir (removed on exit; contains only dummy values).
WORK=$(mktemp -d "$REPO_ROOT/.cleanup-test.XXXXXX")
ENVFILE="$WORK/stand.env"
BKDIR="$WORK/backup"

FAILURES=0

cleanup() {
  $COMPOSE down --volumes --remove-orphans > /dev/null 2>&1
  # The one-shot migrate build can leave root-owned bin/obj in the repo.
  docker run --rm -v "$REPO_ROOT/services/models:/work" alpine \
    sh -c 'chown -R 1000:1000 /work/bin /work/obj 2>/dev/null || true' > /dev/null 2>&1
  if [ -n "${KEEP_WORK:-}" ]; then echo "workdir kept: $WORK"; else rm -rf "$WORK"; fi
}
trap cleanup EXIT INT TERM

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAILURES=$((FAILURES + 1)); }

check() { # check <description> <expected> <actual>
  if [ "$2" = "$3" ]; then pass "$1 ($3)"; else fail "$1 (expected $2, got $3)"; fi
}

echo "== bringing up the throwaway stand (db + storage) =="
$COMPOSE up -d models-test-db models-test-storage > "$WORK/up.log" 2>&1
if [ $? -ne 0 ]; then echo "stand failed to start:"; cat "$WORK/up.log"; exit 1; fi

i=0
while [ $i -lt 60 ]; do
  if docker exec "$DB_CONTAINER" pg_isready -U app -d models_test > /dev/null 2>&1; then break; fi
  sleep 2; i=$((i + 1))
done
docker exec "$DB_CONTAINER" pg_isready -U app -d models_test > /dev/null 2>&1 || { echo "db never became ready"; exit 1; }

i=0
while [ $i -lt 60 ]; do
  if curl -sf "http://127.0.0.1:$S3_PORT/" > /dev/null 2>&1; then break; fi
  sleep 2; i=$((i + 1))
done
curl -sf "http://127.0.0.1:$S3_PORT/" > /dev/null 2>&1 || { echo "s3 never became ready"; exit 1; }

echo "== applying EF migrations to the stand DB (one-shot migrate) =="
docker run --rm --network "${PROJECT}_models-test-net" \
  -v "$REPO_ROOT/services/models:/work" -w /work \
  -e ConnectionStrings__DefaultConnection="Host=models-test-db;Port=5432;Database=models_test;Username=app;Password=app" \
  mcr.microsoft.com/dotnet/sdk:10.0 \
  sh -c "dotnet build ThreePaint.Models.csproj -c Release -v quiet --nologo && dotnet bin/Release/net10.0/ThreePaint.Models.dll migrate" > "$WORK/migrate.log" 2>&1
if [ $? -ne 0 ]; then echo "migrate failed:"; tail -20 "$WORK/migrate.log"; exit 1; fi

echo "== seeding data =="
cat > "$ENVFILE" <<'EOF'
DB_USER=app
DB_NAME=models_test
MINIO_BUCKET=models-test
MINIO_ROOT_USER=stand
MINIO_ROOT_PASSWORD=stand
EOF
chmod 600 "$ENVFILE"

GUID_ID='11111111-1111-4111-8111-111111111111'
LEG_A='22222222-2222-4222-8222-222222222222'
LEG_B='33333333-3333-4333-8333-333333333333'

# The 5.1 schema (ADR 0020): the table is "Models"; the seeded rows are
# finished v1 uploads (status 'Ready'), like the pre-5.1 rows.
docker exec -i "$DB_CONTAINER" psql -U app -d models_test -v ON_ERROR_STOP=1 > /dev/null <<SQL
insert into "Models" (id, owner_id, name, status, original_object_key, preview_object_key,
                      original_file_name, content_type, size_bytes, created_at, updated_at) values
  ('$GUID_ID', '0197aaaa-0000-7000-8000-000000000001', 'keep-me.glb', 'Ready', 'guid/keep-me.glb', 'guid/thumbnails/keep-me.svg',
   'keep-me.glb', 'application/octet-stream', 100, now(), now()),
  ('$LEG_A', '42', 'legacy-a.glb', 'Ready', '42/$LEG_A.glb', '42/thumbnails/$LEG_A.svg',
   'legacy-a.glb', 'application/octet-stream', 200, now(), now()),
  ('$LEG_B', '7', 'legacy-b.glb', 'Ready', '7/$LEG_B.glb', null,
   'legacy-b.glb', 'application/octet-stream', 300, now(), now());
SQL
[ $? -eq 0 ] || { echo "db seeding failed"; exit 1; }

python3 - "$S3_PORT" <<'PY'
import sys
import boto3
from botocore.config import Config

port = sys.argv[1]
s3 = boto3.client("s3", endpoint_url=f"http://127.0.0.1:{port}", aws_access_key_id="stand",
                  aws_secret_access_key="stand", config=Config(signature_version="s3v4"),
                  region_name="us-east-1")
s3.create_bucket(Bucket="models-test")
leg_a = "22222222-2222-4222-8222-222222222222"
leg_b = "33333333-3333-4333-8333-333333333333"
objs = {
    "guid/keep-me.glb": b"g" * 100,
    "guid/thumbnails/keep-me.svg": b"s" * 50,
    f"42/{leg_a}.glb": b"a" * 200,
    f"42/thumbnails/{leg_a}.svg": b"t" * 50,
    f"7/{leg_b}.glb": b"b" * 300,
    "unreferenced/tail.bin": b"x" * 40,
}
for k, v in objs.items():
    s3.put_object(Bucket="models-test", Key=k, Body=v)
print(f"seeded {len(objs)} S3 objects")
PY
[ $? -eq 0 ] || { echo "s3 seeding failed"; exit 1; }

rows() { docker exec "$DB_CONTAINER" psql -U app -d models_test -tAc 'select count(*) from "Models"'; }
s3keys() {
  python3 - "$S3_PORT" <<'PY'
import sys, boto3
from botocore.config import Config
s3 = boto3.client("s3", endpoint_url=f"http://127.0.0.1:{sys.argv[1]}", aws_access_key_id="stand",
                  aws_secret_access_key="stand", config=Config(signature_version="s3v4"), region_name="us-east-1")
for page in s3.get_paginator("list_objects_v2").paginate(Bucket="models-test"):
    for o in page.get("Contents", []):
        print(o["Key"])
PY
}
s3count() { s3keys | wc -l | tr -d ' '; }

echo "== T1: dry-run changes nothing =="
r0=$(rows); s0=$(s3count)
python3 "$TOOL" --mode dry-run --env-file "$ENVFILE" --db-container "$DB_CONTAINER" \
  --s3-endpoint "http://127.0.0.1:$S3_PORT" --backup-dir "$BKDIR" --log-file "$WORK/dry.log" > "$WORK/dry.out" 2>&1
check "dry-run exit code" 0 $?
check "dry-run rows unchanged" "$r0" "$(rows)"
check "dry-run s3 keys unchanged" "$s0" "$(s3count)"

echo "== T2: size guard (max-backup-bytes=100) =="
python3 "$TOOL" --mode apply --env-file "$ENVFILE" --db-container "$DB_CONTAINER" \
  --s3-endpoint "http://127.0.0.1:$S3_PORT" --backup-dir "$BKDIR" --log-file "$WORK/guard.log" \
  --max-backup-bytes 100 > "$WORK/guard.out" 2>&1
check "guard exit code" 2 $?
check "guard: rows untouched" "$r0" "$(rows)"
check "guard: s3 keys untouched" "$s0" "$(s3count)"

echo "== T3: apply =="
python3 "$TOOL" --mode apply --env-file "$ENVFILE" --db-container "$DB_CONTAINER" \
  --s3-endpoint "http://127.0.0.1:$S3_PORT" --backup-dir "$BKDIR" --log-file "$WORK/apply.log" > "$WORK/apply.out" 2>&1
check "apply exit code" 0 $?
check "apply: only the GUID row remains" 1 "$(rows)"
check "apply: s3 keeps only guid + unreferenced objects" 3 "$(s3count)"
docker exec "$DB_CONTAINER" psql -U app -d models_test -tAc \
  "select owner_id from \"Models\"" | grep -q "0197aaaa-0000-7000-8000-000000000001" \
  && pass "GUID owner row intact" || fail "GUID owner row was deleted"
s3keys | grep -q "guid/keep-me.glb" && pass "guid original object intact" || fail "guid original object deleted"
s3keys | grep -q "guid/thumbnails/keep-me.svg" && pass "guid thumbnail object intact" || fail "guid thumbnail deleted"
s3keys | grep -q "unreferenced/tail.bin" && pass "unreferenced object untouched" || fail "unreferenced object deleted"
if [ -f "$BKDIR/orphan-objects/42/$LEG_A.glb" ] && [ "$(stat -c%s "$BKDIR/orphan-objects/42/$LEG_A.glb")" = "200" ]; then
  pass "backup copy 42 legacy-a.glb (200 B)"
else
  fail "backup copy 42 legacy-a.glb missing or wrong size"
fi
if [ -f "$BKDIR/orphan-objects/7/$LEG_B.glb" ] && [ "$(stat -c%s "$BKDIR/orphan-objects/7/$LEG_B.glb")" = "300" ]; then
  pass "backup copy 7 legacy-b.glb (300 B)"
else
  fail "backup copy 7 legacy-b.glb missing or wrong size"
fi
if [ -f "$BKDIR/orphan-objects/guid/keep-me.glb" ]; then
  fail "GUID object was copied to the backup (must never be touched)"
else
  pass "GUID object not copied (never touched)"
fi

echo "== T4: re-run apply (idempotent no-op) =="
python3 "$TOOL" --mode apply --env-file "$ENVFILE" --db-container "$DB_CONTAINER" \
  --s3-endpoint "http://127.0.0.1:$S3_PORT" --backup-dir "$BKDIR" --log-file "$WORK/rerun.log" > "$WORK/rerun.out" 2>&1
check "re-run exit code" 0 $?
check "re-run: rows unchanged" 1 "$(rows)"
check "re-run: s3 keys unchanged" 3 "$(s3count)"
grep -q "idempotent no-op" "$WORK/rerun.out" && pass "re-run reported no-op" || fail "re-run did not report no-op"

echo "== T5: unreferenced dry-run changes nothing (DB included) =="
r1=$(rows); s1=$(s3count)
python3 "$TOOL" --scope unreferenced --mode dry-run --env-file "$ENVFILE" --db-container "$DB_CONTAINER" \
  --s3-endpoint "http://127.0.0.1:$S3_PORT" --backup-dir "$BKDIR" --log-file "$WORK/urdry.log" > "$WORK/urdry.out" 2>&1
check "unref dry-run exit code" 0 $?
check "unref dry-run: rows unchanged" "$r1" "$(rows)"
check "unref dry-run: s3 keys unchanged" "$s1" "$(s3count)"
grep -q "unreferenced S3 objects: 1" "$WORK/urdry.out" && pass "unref dry-run found exactly 1 unreferenced object" || fail "unref dry-run did not find exactly 1 unreferenced object"

echo "== T6: unreferenced apply =="
python3 "$TOOL" --scope unreferenced --mode apply --env-file "$ENVFILE" --db-container "$DB_CONTAINER" \
  --s3-endpoint "http://127.0.0.1:$S3_PORT" --backup-dir "$BKDIR" --log-file "$WORK/urapply.log" > "$WORK/urapply.out" 2>&1
check "unref apply exit code" 0 $?
s3keys | grep -q "unreferenced/tail.bin" && fail "unreferenced object was not deleted" || pass "unreferenced object deleted"
s3keys | grep -q "guid/keep-me.glb" && pass "guid original object intact" || fail "guid original object deleted"
s3keys | grep -q "guid/thumbnails/keep-me.svg" && pass "guid thumbnail object intact" || fail "guid thumbnail object deleted"
check "unref apply: DB rows untouched (read-only scope)" 1 "$(rows)"
if [ -f "$BKDIR/unreferenced-objects/unreferenced/tail.bin" ] && [ "$(stat -c%s "$BKDIR/unreferenced-objects/unreferenced/tail.bin")" = "40" ]; then
  pass "backup copy unreferenced/tail.bin (40 B)"
else
  fail "backup copy unreferenced/tail.bin missing or wrong size"
fi
python3 "$TOOL" --scope unreferenced --mode apply --env-file "$ENVFILE" --db-container "$DB_CONTAINER" \
  --s3-endpoint "http://127.0.0.1:$S3_PORT" --backup-dir "$BKDIR" --log-file "$WORK/urrerun.log" > "$WORK/urrerun.out" 2>&1
check "unref re-run exit code" 0 $?
grep -q "no unreferenced S3 objects found" "$WORK/urrerun.out" && pass "unref re-run reported no-op" || fail "unref re-run did not report no-op"

echo
if [ "$FAILURES" -eq 0 ]; then
  echo "ORPHAN-CLEANUP TESTS: ALL PASSED"
  exit 0
else
  echo "ORPHAN-CLEANUP TESTS: $FAILURES FAILURE(S)"
  exit 1
fi
