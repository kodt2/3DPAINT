"""Tests for quiet UV-only re-analysis (step 6.5c-3a).

Verifies that ``ModelUploaded(reprocess="analysis")`` downloads the original,
computes UV metrics/level, publishes ``ModelProcessed(reprocess="analysis")``
and NEVER uploads anything to S3 (so processed/model.glb, processed/v{N}/* and
previews of painted models stay untouched).
"""

from __future__ import annotations

import json
import struct
import uuid
from datetime import UTC, datetime
from pathlib import Path

import pytest

from processing.config import Settings
from processing.events import ModelUploaded
from processing.worker import ProcessingWorker


def _tiled_quad_glb() -> bytes:
    """Minimal GLB with one quad whose UVs span [0, 3] (tiled)."""
    positions = struct.pack("<12f", -1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0)
    uvs = struct.pack("<8f", 0, 0, 3, 0, 3, 3, 0, 3)
    indices = struct.pack("<6H", 0, 1, 2, 0, 2, 3)
    bin_chunk = positions + uvs + indices
    doc = {
        "asset": {"version": "2.0"},
        "meshes": [
            {
                "primitives": [
                    {"attributes": {"POSITION": 0, "TEXCOORD_0": 1}, "indices": 2}
                ]
            }
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": 4, "type": "VEC3"},
            {"bufferView": 1, "componentType": 5126, "count": 4, "type": "VEC2"},
            {"bufferView": 2, "componentType": 5123, "count": 6, "type": "SCALAR"},
        ],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(positions)},
            {"buffer": 0, "byteOffset": len(positions), "byteLength": len(uvs)},
            {
                "buffer": 0,
                "byteOffset": len(positions) + len(uvs),
                "byteLength": len(indices),
            },
        ],
        "buffers": [{"byteLength": len(bin_chunk)}],
    }
    json_bytes = json.dumps(doc, separators=(",", ":")).encode()
    if len(json_bytes) % 4:
        json_bytes += b" " * (4 - len(json_bytes) % 4)
    if len(bin_chunk) % 4:
        bin_chunk += b"\x00" * (4 - len(bin_chunk) % 4)
    total = 12 + 8 + len(json_bytes) + 8 + len(bin_chunk)
    return (
        b"glTF"
        + struct.pack("<II", 2, total)
        + struct.pack("<I", len(json_bytes))
        + b"JSON"
        + json_bytes
        + struct.pack("<I", len(bin_chunk))
        + b"BIN\x00"
        + bin_chunk
    )


class _RecordingStorage:
    def __init__(self, payload: bytes) -> None:
        self._payload = payload
        self.uploads: list[tuple[str, str]] = []
        self.bytes_uploads: list[tuple[str, str]] = []

    def download_to_file(self, key: str, dest: Path) -> None:
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(self._payload)

    def upload_file(self, local_path: Path, key: str, content_type: str) -> None:
        self.uploads.append((key, content_type))

    def upload_bytes(self, key: str, data: bytes, content_type: str) -> None:
        self.bytes_uploads.append((key, content_type))

    def delete_object(self, key: str) -> None:  # pragma: no cover
        raise AssertionError("analysis mode must never delete S3 objects")


class _RecordingPublisher:
    def __init__(self) -> None:
        self.events: list[tuple[str, dict]] = []

    async def publish(self, exchange: str, body: str) -> None:
        self.events.append((exchange, json.loads(body)))


@pytest.mark.asyncio
async def test_analysis_mode_writes_no_s3_objects_and_echoes_reprocess() -> None:
    storage = _RecordingStorage(_tiled_quad_glb())
    publisher = _RecordingPublisher()
    settings = Settings(PROCESSING_FAKE=True)
    worker = ProcessingWorker(settings, storage, publisher)  # type: ignore[arg-type]

    event = ModelUploaded(
        eventId=uuid.uuid4(),
        correlationId=uuid.uuid4(),
        occurredAt=datetime.now(UTC),
        schemaVersion=1,
        modelId=uuid.uuid4(),
        ownerId=uuid.uuid4(),
        objectKey="owner/model/original/tiled.glb",
        originalFileName="tiled.glb",
        sizeBytes=1024,
        contentType="model/gltf-binary",
        reprocess="analysis",
    )

    await worker._process(event)

    # Quiet mode: zero S3 writes (active paint / previews untouched).
    assert storage.uploads == []
    assert storage.bytes_uploads == []
    assert len(publisher.events) == 1
    exchange, payload = publisher.events[0]
    assert exchange == settings.model_processed_exchange
    assert payload["reprocess"] == "analysis"
    assert payload["hasUv"] is True
    assert payload["uvTiled"] is True
    assert payload["uvOutOfRange"] > 0.05
    assert payload["uvOverlapLevel"] == "none"
