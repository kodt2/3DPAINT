"""Permanent conformance test: JSON Schema <-> pydantic (step 6.1).

The schemas in contracts/events are the source of truth. This test fails when
a schema and the pydantic models drift apart in any direction: a property the
model cannot carry, a field the schema does not document, or an example that
the models cannot round-trip.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import jsonschema
import pytest
from pydantic import BaseModel, ValidationError

from processing.broker import AioPikaPublisher
from processing.events import (
    EVENT_SCHEMAS,
    MESSAGE_TYPE_NAMESPACE,
    SCHEMA_VERSION,
    AtlasFailed,
    AtlasReady,
    AtlasRequested,
    ModelProcessed,
    ModelProcessingFailed,
    ModelUploaded,
    TextureUpdated,
    message_type,
    parse_uploaded_event,
)

MODELS = {
    "ModelUploaded": ModelUploaded,
    "ModelProcessed": ModelProcessed,
    "ModelProcessingFailed": ModelProcessingFailed,
    "TextureUpdated": TextureUpdated,
    "AtlasRequested": AtlasRequested,
    "AtlasReady": AtlasReady,
    "AtlasFailed": AtlasFailed,
}


def repo_root() -> Path:
    for parent in Path(__file__).resolve().parents:
        if (parent / "contracts" / "events").is_dir():
            return parent
    raise AssertionError("contracts/events not found above the test file")


EVENTS_DIR = repo_root() / "contracts" / "events"


def load_schema(name: str) -> dict[str, Any]:
    return json.loads((EVENTS_DIR / EVENT_SCHEMAS[name]).read_text(encoding="utf-8"))


def example_paths() -> list[Path]:
    return sorted((EVENTS_DIR / "examples").glob("*.json"))


def test_every_event_has_a_schema_and_a_model() -> None:
    assert (
        set(EVENT_SCHEMAS)
        == set(MODELS)
        == {
            "ModelUploaded",
            "ModelProcessed",
            "ModelProcessingFailed",
            "TextureUpdated",
            "AtlasRequested",
            "AtlasReady",
            "AtlasFailed",
        }
    )
    for name in EVENT_SCHEMAS:
        assert (EVENTS_DIR / EVENT_SCHEMAS[name]).is_file(), name


@pytest.mark.parametrize("name", sorted(MODELS))
def test_schema_properties_match_the_model_aliases(name: str) -> None:
    schema = load_schema(name)
    model = MODELS[name]

    aliases = {field.alias or key for key, field in model.model_fields.items()}
    assert aliases == set(schema["properties"]), name

    # Every required schema property is a required pydantic field (no default).
    required = set(schema["required"])
    model_required = {
        field.alias or key for key, field in model.model_fields.items() if field.is_required()
    }
    assert model_required == required, name


@pytest.mark.parametrize("name", sorted(MODELS))
def test_schema_types_match_the_model_annotations(name: str) -> None:
    schema = load_schema(name)
    model = MODELS[name]

    for alias, field in ((f.alias or k, f) for k, f in model.model_fields.items()):
        declared = schema["properties"][alias]
        annotation = str(field.annotation)

        if "type" in declared:
            expected = declared["type"]
            if expected == "string":
                assert "str" in annotation or "UUID" in annotation or "datetime" in annotation, (
                    name,
                    alias,
                    annotation,
                )
            elif expected == "integer":
                assert "int" in annotation, (name, alias, annotation)
            elif expected == "object":
                # A nested contract record (BoundingBox, AtlasMetrics, ...):
                # any pydantic model, never a bare dict, so the schema shape is
                # enforced instead of "some object".
                nested = field.annotation
                assert issubclass(nested, BaseModel), (name, alias, annotation)


@pytest.mark.parametrize("path", example_paths(), ids=lambda p: p.name)
def test_examples_validate_and_round_trip(path: Path) -> None:
    name = next(
        (event for event, file in EVENT_SCHEMAS.items() if file == f"{path.stem}.schema.json"),
        None,
    )
    assert name is not None, f"no event maps to {path.name}"
    schema = load_schema(name)
    payload = json.loads(path.read_text(encoding="utf-8"))

    jsonschema.validate(payload, schema)

    model = MODELS[name].model_validate(payload)
    jsonschema.validate(json.loads(model.to_json()), schema)


def test_unknown_fields_are_ignored_but_invalid_ones_are_rejected() -> None:
    payload = json.loads(
        (EVENTS_DIR / "examples" / "model-uploaded.json").read_text(encoding="utf-8")
    )
    payload["futureField"] = 1
    assert parse_uploaded_event(json.dumps(payload).encode()).model_id is not None

    with pytest.raises(ValidationError):
        ModelUploaded.model_validate({k: v for k, v in payload.items() if k != "objectKey"})


def test_unsupported_schema_version_is_rejected() -> None:
    payload = json.loads(
        (EVENTS_DIR / "examples" / "model-uploaded.json").read_text(encoding="utf-8")
    )
    payload["schemaVersion"] = SCHEMA_VERSION + 1

    from processing.events import InvalidEventError

    with pytest.raises(InvalidEventError):
        parse_uploaded_event(json.dumps(payload).encode())


# ---------------------------------------------------------------------------
# MT-MessageType: the routing header of a RAW JSON message (ADR 0023, 6.1)
# ---------------------------------------------------------------------------


def message_types_file() -> dict[str, Any]:
    return json.loads(
        (repo_root() / "contracts" / "events" / "message-types.json").read_text(encoding="utf-8")
    )


def test_namespace_matches_the_contract_and_the_csharp_records() -> None:
    contract = message_types_file()
    # The C# side asserts the same JSON against the real CLR namespace, so a
    # renamed namespace breaks one of the two tests, never production.
    assert contract["namespace"] == MESSAGE_TYPE_NAMESPACE


@pytest.mark.parametrize("event_name", sorted(MODELS))
def test_message_type_header_value_is_the_clr_type_name(event_name: str) -> None:
    contract = message_types_file()
    assert event_name in contract["events"]
    assert message_type(event_name) == contract["events"][event_name]
    assert message_type(event_name) == f"urn:message:{MESSAGE_TYPE_NAMESPACE}:{event_name}"


class FakeExchange:
    """Records the messages published to it (no broker in the unit tests)."""

    def __init__(self) -> None:
        self.messages: list[Any] = []

    async def publish(self, message: Any, routing_key: str) -> None:
        self.messages.append((routing_key, message))


class FakeChannel:
    def __init__(self) -> None:
        self.exchange = FakeExchange()
        self.requested: list[str] = []

    async def get_exchange(self, name: str, ensure: bool = True) -> FakeExchange:
        self.requested.append(name)
        return self.exchange


@pytest.mark.asyncio
@pytest.mark.parametrize("event_name", sorted(MODELS))
async def test_publisher_sets_the_header_on_every_event(event_name: str) -> None:
    channel = FakeChannel()
    publisher = AioPikaPublisher(channel)  # type: ignore[arg-type]

    await publisher.publish(event_name, json.dumps({"schemaVersion": SCHEMA_VERSION}))

    assert channel.requested == [event_name]
    ((routing_key, message),) = channel.exchange.messages
    assert routing_key == event_name
    assert message.headers["MT-MessageType"] == message_types_file()["events"][event_name]
    assert message.content_type == "application/json"
    assert message.body == json.dumps({"schemaVersion": SCHEMA_VERSION}).encode()
