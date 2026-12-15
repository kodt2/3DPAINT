"""S3 access of the worker (ADR 0009: S3-compatible storage, nothing else).

The client is created lazily, so importing this module never touches the
network. SeaweedFS (dev) needs path-style addressing; the production values
come from the environment only.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import boto3
from botocore.config import Config

from .config import Settings


def processed_glb_key(owner_id: str, model_id: str) -> str:
    """Object key of the processed GLB (contract example of ModelProcessed)."""
    return f"{owner_id}/{model_id}/processed/model.glb"


def processed_version_glb_key(owner_id: str, model_id: str, version: int) -> str:
    """Immutable rebuilt GLB of one paint version (step 6.5c-1, ADR 0010 §10)."""
    return f"{owner_id}/{model_id}/processed/v{version}/model.glb"


def preview_version_key(owner_id: str, model_id: str, version: int, ext: str = "webp") -> str:
    """Preview rendered from one paint version (step 6.5c-1)."""
    return f"{owner_id}/{model_id}/preview/v{version}/preview.{ext}"


def atlas_glb_key(owner_id: str, model_id: str) -> str:
    """Atlas GLB of the temporary drawing unwrap (step 6.5d-4a, ADR 0027).

    One per model: the unwrap is built once and every paint version references
    it, so the key has no version suffix (the algorithm version lives in the DB
    row and in the file name of the bake source, not in the key).
    """
    return f"{owner_id}/{model_id}/processed/atlas/model.glb"


def atlas_texture_key(owner_id: str, model_id: str, material_index: int) -> str:
    """Baked atlas PNG of one material (lossless; the GLB carries WebP q90)."""
    return f"{owner_id}/{model_id}/textures/atlas/m{material_index}.png"


def preview_key(owner_id: str, model_id: str, ext: str = "webp") -> str:
    """Object key of the preview image of the model (ARCHITECTURE.md §4.3)."""
    return f"{owner_id}/{model_id}/preview/preview.{ext}"


class S3Storage:
    """Thin wrapper over boto3 for the few operations the worker needs."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._client: Any | None = None

    @property
    def client(self) -> Any:
        """The lazily built boto3 client (path-style: SeaweedFS, ADR 0009)."""
        if self._client is None:
            self._client = boto3.client(
                "s3",
                endpoint_url=self._settings.s3_endpoint,
                aws_access_key_id=self._settings.s3_access_key,
                aws_secret_access_key=self._settings.s3_secret_key,
                region_name=self._settings.s3_region or None,
                use_ssl=self._settings.s3_use_ssl,
                config=Config(
                    signature_version="s3v4",
                    s3={"addressing_style": "path"},
                    retries={"max_attempts": 3, "mode": "standard"},
                ),
            )
        return self._client

    def bucket_reachable(self) -> bool:
        """Cheap readiness probe of the object storage (step 6.3)."""
        try:
            self.client.head_bucket(Bucket=self._settings.s3_bucket)
            return True
        except Exception:  # readiness must never raise
            return False

    def download_to_file(self, key: str, dest: Path, max_bytes: int | None = None) -> int:
        """Download an object to a local path, enforcing a streaming byte limit."""
        dest.parent.mkdir(parents=True, exist_ok=True)
        resp = self.client.get_object(Bucket=self._settings.s3_bucket, Key=key)
        body = resp["Body"]
        total = 0
        try:
            with dest.open("wb") as fh:
                for chunk in body.iter_chunks(chunk_size=65536):
                    total += len(chunk)
                    if max_bytes is not None and total > max_bytes:
                        raise ValueError(f"object size exceeds limit ({total} > {max_bytes})")
                    fh.write(chunk)
        finally:
            body.close()
        return total

    def upload_bytes(self, key: str, data: bytes, content_type: str) -> None:
        self.client.put_object(
            Bucket=self._settings.s3_bucket,
            Key=key,
            Body=data,
            ContentType=content_type,
        )

    def upload_file(self, local_path: Path, key: str, content_type: str) -> None:
        self.client.upload_file(
            str(local_path),
            self._settings.s3_bucket,
            key,
            ExtraArgs={"ContentType": content_type},
        )

    def copy_object(self, source_key: str, dest_key: str) -> None:
        """Server-side copy (the 6.1 fake processor re-uses the original)."""
        self.client.copy_object(
            Bucket=self._settings.s3_bucket,
            CopySource={"Bucket": self._settings.s3_bucket, "Key": source_key},
            Key=dest_key,
        )

    def delete_object(self, key: str) -> None:
        self.client.delete_object(Bucket=self._settings.s3_bucket, Key=key)
