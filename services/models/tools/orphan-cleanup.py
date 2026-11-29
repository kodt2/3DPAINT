#!/usr/bin/env python3
"""Step 4.3c.2b tool: delete orphaned Models rows (non-GUID owners) and their
S3 objects, with a verified local S3 backup first.

Note (step 5.1, ADR 0020): the legacy UserFiles table was adapted in place
to the Models table (renamed columns), so the SQL below targets the
post-5.1 schema. Against a pre-5.1 database the old names apply.

Form choice (step 4.3c.2a item 3): a standalone script instead of a service
command, because (a) the monolith was then expected to be removed (it became
the Models service, ADR 0019), so no new long-lived code was added to it;
(b) the host has no psql, and the script reuses the exact toolchain validated
in 4.3c.2a (psql via `docker exec` + boto3);
(c) it is a disposable one-shot ops tool.

Scopes (--scope):
- `orphans` (default): Models rows whose owner is NOT a GUID (legacy
  numeric owners orphaned by the 4.3b auth switch) + their S3 objects.
- `unreferenced`: S3 objects NOT referenced by ANY Models row (test
  leftovers like 30check/*.bin). The database is only READ (the referenced
  keys are selected); no DB row is ever touched. Separate from `orphans`
  on purpose: the human decision for each scope is separate (4.3c.2b).

Safety model (both scopes):
- READ-ONLY by default: `--mode dry-run` (the default) changes nothing.
- `--mode apply` requires the explicit flag; it is idempotent (a re-run with
  nothing left to clean is a no-op exit 0).
- In `orphans` scope only rows whose owner_id is NOT a GUID
  (case-insensitive) are ever touched; GUID rows are excluded both by the
  SELECT and by a second guard in the DELETE statement.
- Before any deletion, every affected S3 object is copied into
  <backup-dir>/<scope>-objects/<key> and size-verified. If any copy fails,
  NOTHING is deleted and the exit code is non-zero.
- If the total affected S3 size exceeds --max-backup-bytes (default 500 MiB),
  the script stops and reports the size; nothing is deleted.
- An error on one object (copy or delete) does not stop the rest; errors are
  collected, logged, and the final exit code is non-zero.
- Every action is logged to --log-file and stdout. Credentials are read only
  from the env file (never passed as CLI arguments).

Exit codes: 0 = ok (incl. no-op), 1 = one or more errors, 2 = size guard tripped.
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import re
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
GUID_RE = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
DEFAULT_MAX_BACKUP_BYTES = 500 * 1024 * 1024  # 500 MiB

EXIT_OK = 0
EXIT_ERRORS = 1
EXIT_SIZE_GUARD = 2

_log_lines: list[str] = []
_errors: list[str] = []


def log(msg: str) -> None:
    line = f"{dt.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}  {msg}"
    _log_lines.append(line)
    print(line)


def fail(msg: str) -> None:
    """Record a non-fatal per-object error: continue processing the rest."""
    log(f"ERROR: {msg}")
    _errors.append(msg)


def load_env_file(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    for line in path.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip()
    return env


def psql_query(db_container: str, db_user: str, db_name: str, sql: str) -> str:
    """Run a SQL statement in the given container; return stdout (tab-separated)."""
    proc = subprocess.run(
        ["docker", "exec", "-i", db_container, "psql", "-U", db_user, "-d", db_name,
         "-v", "ON_ERROR_STOP=1", "-tA", "-F", "\t", "-c", sql],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"psql failed in {db_container}: {proc.stderr.strip()}")
    return proc.stdout


# psql prints DML command tags (e.g. `DELETE 2`) to stdout even with -tA;
# they must not be parsed as data rows. Data rows always contain tabs
# (multi-column output), so this filter cannot touch them.
_CMD_TAG = re.compile(r"^[A-Z]+ \d+$")


def data_rows(sql_out: str) -> list[str]:
    return [l for l in sql_out.splitlines() if l and not _CMD_TAG.fullmatch(l.strip())]


def fetch_orphans(db_container: str, db_user: str, db_name: str) -> list[tuple[str, str, str, str, str]]:
    """Return [(id, owner_id, original_file_name, original_object_key, preview_or_empty)]
    for rows whose owner is NOT a GUID. GUID rows can never appear here."""
    sql = (
        "select id, owner_id, original_file_name, original_object_key, "
        "coalesce(preview_object_key, '') "
        f"from \"Models\" where owner_id !~* '{GUID_RE}' order by owner_id, original_file_name"
    )
    out = psql_query(db_container, db_user, db_name, sql)
    return [tuple(l.split("\t")) for l in data_rows(out)]


def fetch_referenced_keys(db_container: str, db_user: str, db_name: str) -> set[str]:
    """All S3 keys referenced by any Models row (original + preview).
    Read-only: used by the `unreferenced` scope to compute what is NOT
    referenced."""
    sql = (
        'select original_object_key from "Models" '
        'union select preview_object_key from "Models" where preview_object_key is not null'
    )
    out = psql_query(db_container, db_user, db_name, sql)
    return {l for l in data_rows(out) if l}


def make_s3_client(s3_endpoint: str, s3_key: str, s3_secret: str):
    import boto3
    from botocore.config import Config

    return boto3.client("s3", endpoint_url=s3_endpoint, aws_access_key_id=s3_key,
                        aws_secret_access_key=s3_secret,
                        config=Config(signature_version="s3v4"), region_name="us-east-1")


def list_bucket_sizes(s3, bucket: str) -> dict[str, int]:
    sizes: dict[str, int] = {}
    paginator = s3.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket):
        for o in page.get("Contents", []):
            sizes[o["Key"]] = o["Size"]
    return sizes


def copy_and_verify(s3, bucket: str, keys: list[str], sizes: dict[str, int], obj_dir: Path) -> list[str]:
    """Copy every existing key into obj_dir/<key> and verify the size.
    Returns the list of keys actually copied. Records fail() per bad key."""
    obj_dir.mkdir(parents=True, exist_ok=True)
    to_copy = [k for k in keys if k in sizes]
    for k in to_copy:
        dest = obj_dir / k
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.exists() and dest.stat().st_size == sizes[k]:
            log(f"backup copy already present (idempotent skip): {k}")
            continue
        try:
            s3.download_file(bucket, k, str(dest))
            actual = dest.stat().st_size
            if actual != sizes[k]:
                fail(f"backup size mismatch for {k}: expected {sizes[k]}, got {actual}")
                continue
            os.chmod(dest, 0o600)
            log(f"backed up {k} -> {dest} ({actual} bytes)")
        except Exception as ex:  # noqa: BLE001 — per-object isolation
            fail(f"backup copy failed for {k}: {ex}")
    return to_copy


def delete_keys(s3, bucket: str, keys: list[str]) -> None:
    for k in keys:
        try:
            s3.delete_object(Bucket=bucket, Key=k)
            log(f"deleted S3 object {k}")
        except Exception as ex:  # noqa: BLE001
            fail(f"delete failed for {k}: {ex}")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--mode", choices=("dry-run", "apply"), default="dry-run")
    ap.add_argument("--scope", choices=("orphans", "unreferenced"), default="orphans",
                    help="orphans: non-GUID-owner Models rows + their S3 objects (default); "
                         "unreferenced: S3 objects not referenced by any Models row "
                         "(database is only read, never modified)")
    ap.add_argument("--env-file", default=str(REPO_ROOT / "infra" / ".env"))
    ap.add_argument("--db-container", default=None,
                    help="container with psql and DB access (default: from env file DB_CONTAINER, else infra-db-1)")
    ap.add_argument("--db-user", default=None)
    ap.add_argument("--db-name", default=None)
    ap.add_argument("--s3-endpoint", default=None)
    ap.add_argument("--bucket", default=None)
    ap.add_argument("--backup-dir", default=None)
    ap.add_argument("--max-backup-bytes", type=int, default=DEFAULT_MAX_BACKUP_BYTES)
    ap.add_argument("--log-file", default=None)
    args = ap.parse_args()

    env = load_env_file(Path(args.env_file))
    db_container = args.db_container or env.get("DB_CONTAINER", "infra-db-1")
    db_user = args.db_user or env.get("DB_USER", "")
    db_name = args.db_name or env.get("DB_NAME", "")
    s3_endpoint = args.s3_endpoint or "http://127.0.0.1:9000"
    bucket = args.bucket or env.get("MINIO_BUCKET", "")
    s3_key = env.get("MINIO_ROOT_USER", "")
    s3_secret = env.get("MINIO_ROOT_PASSWORD", "")
    backup_dir = Path(args.backup_dir) if args.backup_dir else Path.home() / "backups" / "3dpaint" / dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    log_file = Path(args.log_file) if args.log_file else backup_dir / "orphan-cleanup.log"

    if not db_user or not db_name or not bucket or not s3_key or not s3_secret:
        log(f"ERROR: missing credentials (db_user/db_name/bucket/s3) in {args.env_file}")
        return EXIT_ERRORS

    log(f"mode={args.mode} scope={args.scope} db={db_container}/{db_name} s3={s3_endpoint} bucket={bucket} backup={backup_dir}")

    if args.scope == "unreferenced":
        return run_unreferenced(args, db_container, db_user, db_name, s3_endpoint,
                                bucket, s3_key, s3_secret, backup_dir, log_file)

    # --- 1. orphan set (never contains GUID owners) -------------------------
    orphans = fetch_orphans(db_container, db_user, db_name)
    keys: list[str] = []
    for _id, _uid, _name, storage, thumb in orphans:
        keys.append(storage)
        if thumb:
            keys.append(thumb)
    keys = sorted(set(keys))

    if not orphans:
        log("no orphan rows (non-GUID owners) found — nothing to do (idempotent no-op).")
        _flush_log(log_file)
        return EXIT_OK

    log(f"orphans: {len(orphans)} rows, {len(keys)} S3 keys")
    for _id, uid, name, storage, thumb in orphans:
        log(f"  row {name} owner={uid!r} original={storage} thumbnail={thumb or '<none>'}")

    # --- 2. actual S3 sizes --------------------------------------------------
    s3 = make_s3_client(s3_endpoint, s3_key, s3_secret)
    sizes = list_bucket_sizes(s3, bucket)
    missing = [k for k in keys if k not in sizes]
    total = sum(sizes.get(k, 0) for k in keys)
    log(f"orphan S3 size (actual): {total} bytes ({total / (1024 * 1024):.1f} MiB); missing in bucket: {len(missing)}")
    for k in missing:
        log(f"  MISSING IN BUCKET: {k}")

    if args.mode == "dry-run":
        log("dry-run: the following WOULD be backed up and deleted:")
        for k in keys:
            if k in sizes:
                log(f"  backup+delete {k} ({sizes[k]} bytes)")
            else:
                log(f"  (skip, not in bucket) {k}")
        log(f"dry-run: WOULD delete {len(orphans)} DB rows (ids: {', '.join(r[0] for r in orphans)})")
        log("dry-run: nothing was changed.")
        _flush_log(log_file)
        return EXIT_OK

    # --- 3. apply: size guard ------------------------------------------------
    if total > args.max_backup_bytes:
        log(f"SIZE GUARD: orphan S3 size {total} bytes exceeds --max-backup-bytes "
            f"{args.max_backup_bytes}; stopping, nothing deleted. "
            f"Re-run with a larger limit only after a human decision.")
        _flush_log(log_file)
        return EXIT_SIZE_GUARD

    # --- 4. apply: copy objects to the backup dir, then verify ---------------
    obj_dir = backup_dir / "orphan-objects"
    backup_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(backup_dir, 0o700)
    to_copy = copy_and_verify(s3, bucket, keys, sizes, obj_dir)

    if _errors:
        log(f"{len(_errors)} backup error(s); ABORTING before any deletion.")
        _flush_log(log_file)
        return EXIT_ERRORS

    # --- 5. apply: delete S3 objects (per-object errors do not stop the rest)
    delete_keys(s3, bucket, to_copy)

    # --- 6. apply: delete DB rows in one transaction, double-guarded ---------
    ids = ",".join(f"'{r[0]}'" for r in orphans)
    del_sql = (
        f"delete from \"Models\" where id in ({ids}) "
        f"and owner_id !~* '{GUID_RE}' returning id, owner_id, original_file_name"
    )
    try:
        out = psql_query(db_container, db_user, db_name, del_sql)
        deleted = data_rows(out)
        for l in deleted:
            rid, ruid, rname = l.split("\t")
            log(f"deleted DB row {rname} (id={rid}, owner={ruid})")
        if len(deleted) != len(orphans):
            fail(f"deleted {len(deleted)} rows, expected {len(orphans)}")
    except Exception as ex:  # noqa: BLE001
        fail(f"DB delete failed: {ex}")

    # --- 7. summary -----------------------------------------------------------
    if _errors:
        log(f"DONE WITH ERRORS: {len(_errors)} — see log. exit={EXIT_ERRORS}")
    else:
        log(f"DONE: {len(orphans)} rows and {len(to_copy)} S3 objects cleaned "
            f"(backups in {obj_dir}). exit={EXIT_OK}")
    _flush_log(log_file)
    return EXIT_ERRORS if _errors else EXIT_OK


def run_unreferenced(args, db_container: str, db_user: str, db_name: str,
                     s3_endpoint: str, bucket: str, s3_key: str, s3_secret: str,
                     backup_dir: Path, log_file: Path) -> int:
    """`unreferenced` scope: S3 objects not referenced by any Models row.
    The database is only read (referenced-key selection); no DB write, ever."""
    referenced = fetch_referenced_keys(db_container, db_user, db_name)
    log(f"referenced S3 keys in DB: {len(referenced)}")

    s3 = make_s3_client(s3_endpoint, s3_key, s3_secret)
    sizes = list_bucket_sizes(s3, bucket)
    keys = sorted(set(sizes) - referenced)

    if not keys:
        log("no unreferenced S3 objects found — nothing to do (idempotent no-op).")
        _flush_log(log_file)
        return EXIT_OK

    total = sum(sizes[k] for k in keys)
    log(f"unreferenced S3 objects: {len(keys)}, {total} bytes ({total / (1024 * 1024):.3f} MiB)")
    for k in keys:
        log(f"  {k} ({sizes[k]} bytes)")

    if args.mode == "dry-run":
        log("dry-run: the following WOULD be backed up and deleted:")
        for k in keys:
            log(f"  backup+delete {k} ({sizes[k]} bytes)")
        log("dry-run: nothing was changed (and the database is not modified in this scope).")
        _flush_log(log_file)
        return EXIT_OK

    if total > args.max_backup_bytes:
        log(f"SIZE GUARD: unreferenced S3 size {total} bytes exceeds --max-backup-bytes "
            f"{args.max_backup_bytes}; stopping, nothing deleted. "
            f"Re-run with a larger limit only after a human decision.")
        _flush_log(log_file)
        return EXIT_SIZE_GUARD

    obj_dir = backup_dir / "unreferenced-objects"
    backup_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(backup_dir, 0o700)
    to_copy = copy_and_verify(s3, bucket, keys, sizes, obj_dir)

    if _errors:
        log(f"{len(_errors)} backup error(s); ABORTING before any deletion.")
        _flush_log(log_file)
        return EXIT_ERRORS

    delete_keys(s3, bucket, to_copy)

    if _errors:
        log(f"DONE WITH ERRORS: {len(_errors)} — see log. exit={EXIT_ERRORS}")
    else:
        log(f"DONE: {len(to_copy)} unreferenced S3 objects cleaned (backups in {obj_dir}). exit={EXIT_OK}")
    _flush_log(log_file)
    return EXIT_ERRORS if _errors else EXIT_OK


def _flush_log(log_file: Path) -> None:
    try:
        log_file.parent.mkdir(parents=True, exist_ok=True)
        with log_file.open("a", encoding="utf-8") as fh:
            fh.write("\n".join(_log_lines) + "\n")
        os.chmod(log_file, 0o600)
    except Exception as ex:  # noqa: BLE001
        print(f"WARNING: could not write log file {log_file}: {ex}", file=sys.stderr)


if __name__ == "__main__":
    sys.exit(main())
