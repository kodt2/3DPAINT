"""Tests of the worker: limits, timeouts, event emission (step 6.1).

Everything runs without a broker and without S3: the storage and the publisher
are small fakes, so the semantics under test (which event is published, with
which code) are exact.
"""

from __future__ import annotations

import json
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path

import pytest

from processing.config import Settings
from processing.events import InvalidEventError, ModelUploaded, parse_uploaded_event
from processing.worker import ProcessingWorker


class FakeStorage:
    """Records every S3 call; optionally fails or sleeps."""

    def __init__(self, *, fail_upload: bool = False, download_delay: float = 0.0) -> None:
        self.uploads: list[tuple[str, str]] = []
        self.bytes_uploads: list[tuple[str, str]] = []
        self.deletes: list[str] = []
        self.fail_upload = fail_upload
        self.download_delay = download_delay

    def download_to_file(self, key: str, dest: Path) -> None:
        if self.download_delay:
            time.sleep(self.download_delay)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"glTF" + bytes(28))

    def upload_file(self, local_path: Path, key: str, content_type: str) -> None:
        if self.fail_upload:
            raise RuntimeError("storage is down")
        self.uploads.append((key, content_type))

    def upload_bytes(self, key: str, data: bytes, content_type: str) -> None:
        if self.fail_upload:
            raise RuntimeError("storage is down")
        self.bytes_uploads.append((key, content_type))

    def copy_object(self, source_key: str, dest_key: str) -> None:
        raise AssertionError("the fake processor must not copy via S3")

    def delete_object(self, key: str) -> None:
        self.deletes.append(key)


class RecordingPublisher:
    def __init__(self) -> None:
        self.published: list[tuple[str, dict]] = []

    async def publish(self, exchange: str, body: str) -> None:
        self.published.append((exchange, json.loads(body)))


@pytest.fixture
def settings(monkeypatch: pytest.MonkeyPatch) -> Settings:
    monkeypatch.setenv("PROCESSING_FAKE", "true")
    monkeypatch.setenv("RABBITMQ_PASSWORD", "test")
    monkeypatch.setenv("S3_ACCESS_KEY", "app")
    monkeypatch.setenv("S3_SECRET_KEY", "app")
    monkeypatch.setenv("PROCESSING_TIMEOUT_SECONDS", "5")
    monkeypatch.setenv("MAX_PROCESSING_BYTES", "1048576")
    monkeypatch.setenv("MAX_POLYGONS", "1000")
    return Settings()


def uploaded_event(*, size_bytes: int = 1024) -> ModelUploaded:
    return ModelUploaded(
        event_id=uuid.uuid4(),
        correlation_id=uuid.uuid4(),
        occurred_at=datetime.now(UTC),
        schema_version=1,
        model_id=uuid.uuid4(),
        owner_id=uuid.uuid4(),
        object_key="owner/model/original/scene.glb",
        original_file_name="scene.glb",
        size_bytes=size_bytes,
        content_type="model/gltf-binary",
    )


def build_worker(
    settings: Settings, storage: FakeStorage, publisher: RecordingPublisher
) -> ProcessingWorker:
    return ProcessingWorker(settings, storage, publisher)


async def test_valid_message_publishes_model_processed(settings: Settings) -> None:
    storage = FakeStorage()
    publisher = RecordingPublisher()
    event = uploaded_event()

    await build_worker(settings, storage, publisher).handle(event.to_json().encode())

    assert len(publisher.published) == 1
    exchange, payload = publisher.published[0]
    assert exchange == settings.model_processed_exchange
    assert payload["modelId"] == str(event.model_id)
    assert payload["glbKey"] == f"{event.owner_id}/{event.model_id}/processed/model.glb"
    assert payload["previewKey"] == f"{event.owner_id}/{event.model_id}/preview/preview.png"
    assert payload["vertexCount"] == 8 and payload["faceCount"] == 12
    assert payload["boundingBox"] == {"min": [0.0, 0.0, 0.0], "max": [1.0, 1.0, 1.0]}
    assert payload["schemaVersion"] == 1
    # The wire form is the contract: the artifacts are uploaded with the types
    # the SPA expects.
    assert storage.uploads == [(payload["glbKey"], "model/gltf-binary")]
    assert storage.bytes_uploads == [(payload["previewKey"], "image/png")]


async def test_file_over_the_limit_fails_without_touching_storage(settings: Settings) -> None:
    storage = FakeStorage()
    publisher = RecordingPublisher()
    settings.max_processing_bytes = 10

    await build_worker(settings, storage, publisher).handle(
        uploaded_event(size_bytes=11).to_json().encode()
    )

    assert storage.uploads == [] and storage.bytes_uploads == []
    exchange, payload = publisher.published[0]
    assert exchange == settings.model_processing_failed_exchange
    assert payload["code"] == "limits_exceeded"


async def test_timeout_publishes_a_failure(settings: Settings) -> None:
    storage = FakeStorage(download_delay=0.3)
    publisher = RecordingPublisher()
    settings.processing_timeout_seconds = 0.05

    await build_worker(settings, storage, publisher).handle(uploaded_event().to_json().encode())

    exchange, payload = publisher.published[0]
    assert exchange == settings.model_processing_failed_exchange
    assert payload["code"] == "timeout"
    assert storage.uploads == []


async def test_real_renderer_runs_when_fake_is_disabled(settings: Settings) -> None:
    settings.processing_fake = False
    publisher = RecordingPublisher()

    # FakeStorage writes 32 zero bytes after 'glTF' -> real parser rejects as not_glb (version 0).
    await build_worker(settings, FakeStorage(), publisher).handle(
        uploaded_event().to_json().encode()
    )

    assert publisher.published[0][1]["code"] == "not_glb"


async def test_upload_failure_publishes_a_failure_and_does_not_raise(settings: Settings) -> None:
    publisher = RecordingPublisher()

    await build_worker(settings, FakeStorage(fail_upload=True), publisher).handle(
        uploaded_event().to_json().encode()
    )

    assert publisher.published[0][1]["code"] == "internal"


async def test_invalid_json_raises_invalid_event_for_the_dlq(settings: Settings) -> None:
    with pytest.raises(InvalidEventError):
        await build_worker(settings, FakeStorage(), RecordingPublisher()).handle(b"not json")

    with pytest.raises(InvalidEventError):
        parse_uploaded_event(json.dumps({"eventId": str(uuid.uuid4())}).encode())


async def test_unknown_extra_fields_are_ignored(settings: Settings) -> None:
    """Consumers tolerate additive schema evolution (ADR 0023 amendment 6.1)."""
    payload = json.loads(uploaded_event().to_json())
    payload["futureField"] = {"nested": True}

    publisher = RecordingPublisher()
    await build_worker(settings, FakeStorage(), publisher).handle(json.dumps(payload).encode())

    assert publisher.published[0][0] == settings.model_processed_exchange
