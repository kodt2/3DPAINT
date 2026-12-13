#!/usr/bin/env python3
"""Report-only S3 <-> DB audit (step 6.3 item 5).

Lists every object in the bucket and every object key the Models database
references (original / processed GLB / preview / every saved paint version),
then prints the difference:

  * orphaned  — in S3 but referenced by no row (leftovers of an interrupted
    upload, a failed conversion or a manual delete);
  * missing   — referenced by a row but absent in S3 (breaks the viewer).

It NEVER deletes anything. Intended for `make audit-storage` (dev/prod): the
database is queried through the compose `db` service, S3 through the public
endpoint, both values read from `infra/.env`.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]

FIELDS = ("original_object_key", "glb_object_key", "preview_object_key")


def env(path: Path) -> dict[str, str]:
    """infra/.env as the baseline, real environment variables win.

    The e2e/acceptance stands publish the same services on different ports
    (S3_PUBLIC_PORT, ...), and they export those values for compose — reading
    only the file would point the audit at the dev stack.
    """
    values: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            values[key] = value
    for key in list(values) + ["S3_PUBLIC_PORT", "MINIO_ROOT_USER", "MINIO_ROOT_PASSWORD"]:
        if key in os.environ:
            values[key] = os.environ[key]
    return values


def db_keys(project: str, values: dict[str, str]) -> tuple[set[str], dict[str, str]]:
    """Returns every referenced key and, per key, the status of its row.

    The status matters because a Failed row may legitimately have no object:
    when complete() rejects an upload (422) it deletes the object on purpose
    and keeps the row so the user sees the reason (RUNBOOK §6).

    Paint versions (step 6.5a, ADR 0010) live in their own table together with
    their per-version artifacts (step 6.5c-1: glb_key, preview_key): a Pending
    version may legitimately have no object yet (the row is created before the
    presigned PUT), and a Failed one may have none either. Applied/Superseded
    versions must have theirs.
    """
    columns = ", ".join(f'"{field}"' for field in FIELDS)
    sql = (
        f'SELECT {columns}, "status" FROM "Models";'
        # Step 6.5c-1: a version row also owns its immutable rebuilt GLB and
        # preview; without them every painted model looks orphaned.
        ' SELECT "object_key", "glb_key", "preview_key", "status" FROM "ModelTextures";'
    )
    result = subprocess.run(
        [
            "docker", "compose", "-p", project,
            "-f", "infra/compose.yml", "-f", "infra/compose.override.yml",
            "exec", "-T", "db", "env", f"PGPASSWORD={values['DB_PASSWORD']}",
            "psql", "-U", values["DB_USER"], "-d", values["DB_NAME"], "-At", "-F", "|", "-c", sql,
        ],
        cwd=REPO, capture_output=True, text=True, check=True,
    )
    keys: set[str] = set()
    status_by_key: dict[str, str] = {}
    for row in result.stdout.splitlines():
        parts = [part for part in row.split("|")]
        if not parts:
            continue
        status = parts[-1].strip()
        for key in parts[:-1]:
            if key and key.strip():
                keys.add(key)
                status_by_key[key] = status
    return keys, status_by_key


def s3_keys(values: dict[str, str]) -> set[str]:
    import boto3
    from botocore.config import Config

    client = boto3.client(
        "s3",
        endpoint_url=f"http://127.0.0.1:{values['S3_PUBLIC_PORT']}",
        aws_access_key_id=values["MINIO_ROOT_USER"],
        aws_secret_access_key=values["MINIO_ROOT_PASSWORD"],
        region_name=values.get("MINIO_REGION") or None,
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
    )
    keys: set[str] = set()
    paginator = client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=values["MINIO_BUCKET"]):
        keys.update(item["Key"] for item in page.get("Contents", []))
    return keys


def main() -> int:
    values = env(REPO / "infra" / ".env")
    project = os.environ.get("COMPOSE_PROJECT", "infra")
    keys_db, status_by_key = db_keys(project, values)
    keys_s3 = s3_keys(values)
    orphaned = sorted(keys_s3 - keys_db)
    absent = sorted(keys_db - keys_s3)
    # A Failed model row's object was deleted by complete() on purpose; a paint
    # version row exists before its object does (Pending) and a Failed version
    # has none either.
    ALLOWED_ABSENT = {"Failed", "Pending"}
    missing = [key for key in absent if status_by_key.get(key) not in ALLOWED_ABSENT]
    expected_absent = [key for key in absent if status_by_key.get(key) in ALLOWED_ABSENT]

    print("storage audit (report only, nothing is deleted)")
    print(f"  objects in S3 : {len(keys_s3)}")
    print(f"  keys in DB    : {len(keys_db)}")
    print(f"  orphaned      : {len(orphaned)}")
    for key in orphaned[:50]:
        print(f"    - {key}")
    if len(orphaned) > 50:
        print(f"    ... and {len(orphaned) - 50} more")
    print(f"  missing in S3 : {len(missing)}")
    for key in missing[:50]:
        print(f"    ! {key}")
    if expected_absent:
        print(f"  rows without an object (expected: Failed/Pending): {len(expected_absent)}")

    if os.environ.get("AUDIT_JSON"):
        print(json.dumps({"orphaned": orphaned, "missing": missing}))
    return 1 if (orphaned or missing) else 0


if __name__ == "__main__":
    sys.exit(main())
