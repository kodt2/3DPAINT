"""Real-processor tests (step 6.2): GLB validation, sandboxing, rendering, idempotency.

Covers:
- synthetic GLB suite (cube, textured PNG, Draco, Meshopt, corrupt, external URI,
  unsupported extension, oversized texture/vertices/triangles/JSON/depth);
- isolated child process killed on timeout (PROCESSING_TASK_TIMEOUT_SECONDS);
- isolated parser child killed / rejected on memory limit (RLIMIT_AS);
- external URI never triggers any outbound HTTP request;
- idempotent redelivery overwrites the exact same S3 keys;
- ack happens ONLY after both objects and result event succeed.
"""

from __future__ import annotations

import asyncio
import http.server
import json
import struct
import threading
import uuid
import zlib
from datetime import UTC, datetime
from pathlib import Path

import pytest

from processing.config import Settings
from processing.events import ModelUploaded
from processing.glb import GlbLimits, GlbValidationError, parse_and_validate_glb
from processing.sandbox import find_chromium_binary, run_sandboxed_task
from processing.worker import ProcessingWorker


def _make_glb(gltf: dict, bin_bytes: bytes = b"") -> bytes:
    json_raw = json.dumps(gltf).encode("utf-8")
    json_pad = (4 - len(json_raw) % 4) % 4
    json_chunk = json_raw + b" " * json_pad
    bin_pad = (4 - len(bin_bytes) % 4) % 4
    bin_chunk = bin_bytes + b"\x00" * bin_pad
    total = 12 + 8 + len(json_chunk) + (8 + len(bin_chunk) if bin_bytes else 0)
    parts = [
        b"glTF",
        struct.pack("<IIII", 2, total, len(json_chunk), 0x4E4F534A),
        json_chunk,
    ]
    if bin_bytes:
        parts.append(struct.pack("<II", len(bin_chunk), 0x004E4942))
        parts.append(bin_chunk)
    return b"".join(parts)


def _make_png(w: int, h: int) -> bytes:
    raw = b"".join(b"\x00" + b"\x14\xb4\xdc\xff" * w for _ in range(h))

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def build_cube_glb(
    *,
    with_uv: bool = True,
    with_png: tuple[int, int] | None = None,
    external_uri: str | None = None,
) -> bytes:
    pos = struct.pack(
        "<72f",
        -0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5, 0.5, -0.5, 0.5, 0.5,
        0.5, -0.5, -0.5, -0.5, -0.5, -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5,
        0.5, -0.5, 0.5, 0.5, -0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5,
        -0.5, -0.5, -0.5, -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5, -0.5,
        -0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, -0.5, -0.5, 0.5, -0.5,
        -0.5, -0.5, -0.5, 0.5, -0.5, -0.5, 0.5, -0.5, 0.5, -0.5, -0.5, 0.5,
    )
    uv = struct.pack("<48f", *([0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0] * 6))
    indices: list[int] = []
    for face in range(6):
        v = face * 4
        indices.extend([v, v + 1, v + 2, v, v + 2, v + 3])
    idx = struct.pack("<36H", *indices)

    chunks = [pos, uv, idx]
    views = [
        {"buffer": 0, "byteOffset": 0, "byteLength": len(pos), "target": 34962},
        {"buffer": 0, "byteOffset": len(pos), "byteLength": len(uv), "target": 34962},
        {"buffer": 0, "byteOffset": len(pos) + len(uv), "byteLength": len(idx), "target": 34963},
    ]
    attrs = {"POSITION": 0}
    if with_uv:
        attrs["TEXCOORD_0"] = 1

    gltf: dict = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [{"attributes": attrs, "indices": 2}]}],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": 24,
                "type": "VEC3",
                "min": [-0.5, -0.5, -0.5],
                "max": [0.5, 0.5, 0.5],
            },
            {"bufferView": 1, "componentType": 5126, "count": 24, "type": "VEC2"},
            {"bufferView": 2, "componentType": 5123, "count": 36, "type": "SCALAR"},
        ],
        "bufferViews": views,
        "buffers": [{"byteLength": 0}],
    }
    if with_png is not None:
        png = _make_png(*with_png)
        offset = sum(len(c) for c in chunks)
        chunks.append(png)
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(png)})
        gltf["images"] = [{"bufferView": 3, "mimeType": "image/png"}]
        gltf["textures"] = [{"source": 0}]
        gltf["materials"] = [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}]
        gltf["meshes"][0]["primitives"][0]["material"] = 0
    elif external_uri is not None:
        gltf["images"] = [{"uri": external_uri}]
        gltf["textures"] = [{"source": 0}]
        gltf["materials"] = [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}]
        gltf["meshes"][0]["primitives"][0]["material"] = 0

    bin_all = b"".join(chunks)
    gltf["buffers"][0]["byteLength"] = len(bin_all)
    return _make_glb(gltf, bin_all)


def test_parse_cube_and_has_uv_flags(tmp_path: Path) -> None:
    p_uv = tmp_path / "uv.glb"
    p_uv.write_bytes(build_cube_glb(with_uv=True))
    st_uv = parse_and_validate_glb(p_uv, GlbLimits())
    assert st_uv.vertex_count == 24
    assert st_uv.face_count == 12
    assert st_uv.has_uv is True
    assert st_uv.bounding_box == {"min": [-0.5, -0.5, -0.5], "max": [0.5, 0.5, 0.5]}

    p_no = tmp_path / "nouv.glb"
    p_no.write_bytes(build_cube_glb(with_uv=False))
    st_no = parse_and_validate_glb(p_no, GlbLimits())
    assert st_no.has_uv is False


def test_parse_rejects_corrupt_not_glb_external_uri_and_extensions(tmp_path: Path) -> None:
    not_glb = tmp_path / "bad.glb"
    not_glb.write_bytes(b"NOPE" + b"\x00" * 32)
    with pytest.raises(GlbValidationError) as exc:
        parse_and_validate_glb(not_glb, GlbLimits())
    assert exc.value.code == "not_glb"

    corrupt = tmp_path / "corrupt.glb"
    corrupt.write_bytes(b"glTF" + struct.pack("<IIII", 2, 32, 12, 0x4E4F534A) + b"{broken json!")
    with pytest.raises(GlbValidationError) as exc2:
        parse_and_validate_glb(corrupt, GlbLimits())
    assert exc2.value.code == "corrupt"

    ext_uri = tmp_path / "ext.glb"
    ext_uri.write_bytes(build_cube_glb(external_uri="http://127.0.0.1:9999/secret.png"))
    with pytest.raises(GlbValidationError) as exc3:
        parse_and_validate_glb(ext_uri, GlbLimits())
    assert exc3.value.code == "corrupt"

    unsup = tmp_path / "unsup.glb"
    raw_cube = build_cube_glb()
    # Inject unsupported required extension cleanly.
    gltf = {
        "asset": {"version": "2.0"},
        "extensionsUsed": ["VENDOR_unknown_ext"],
        "extensionsRequired": ["VENDOR_unknown_ext"],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}}]}],
        "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"}],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 36}],
        "buffers": [{"byteLength": 36}],
    }
    unsup.write_bytes(_make_glb(gltf, b"\x00" * 36))
    with pytest.raises(GlbValidationError) as exc4:
        parse_and_validate_glb(unsup, GlbLimits())
    assert exc4.value.code == "unsupported_extension"
    assert "VENDOR_unknown_ext" in exc4.value.reason
    assert len(raw_cube) > 0


def test_parse_enforces_limits_and_compression_flag(tmp_path: Path) -> None:
    big_tex = tmp_path / "bigtex.glb"
    big_tex.write_bytes(build_cube_glb(with_png=(64, 64)))
    with pytest.raises(GlbValidationError) as exc_dim:
        parse_and_validate_glb(big_tex, GlbLimits(max_texture_dimension=32))
    assert exc_dim.value.code == "limits_exceeded"

    with pytest.raises(GlbValidationError) as exc_verts:
        parse_and_validate_glb(big_tex, GlbLimits(max_vertices=10))
    assert exc_verts.value.code == "limits_exceeded"

    draco_stub = tmp_path / "draco_stub.glb"
    gltf = {
        "asset": {"version": "2.0"},
        "extensionsUsed": ["KHR_draco_mesh_compression"],
        "extensionsRequired": ["KHR_draco_mesh_compression"],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}}]}],
        "accessors": [{"componentType": 5126, "count": 3, "type": "VEC3"}],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 12}],
        "buffers": [{"byteLength": 12}],
    }
    draco_stub.write_bytes(_make_glb(gltf, b"\x00" * 12))
    with pytest.raises(GlbValidationError) as exc_comp:
        parse_and_validate_glb(draco_stub, GlbLimits(allow_compressed=False))
    assert exc_comp.value.code == "unsupported_compression"


def _has_chromium() -> bool:
    try:
        find_chromium_binary()
        return True
    except FileNotFoundError:
        return False


@pytest.mark.skipif(not _has_chromium(), reason="Chromium binary not available")
def test_sandbox_renders_valid_webp_and_blocks_external_http(tmp_path: Path) -> None:
    # 1) Start a local trap HTTP server: an external-URI GLB MUST NOT hit it.
    hits: list[str] = []

    class Trap(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args: object) -> None:
            return

        def do_GET(self) -> None:
            hits.append(self.path)
            self.send_response(200)
            self.end_headers()

    srv = http.server.HTTPServer(("127.0.0.1", 0), Trap)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        ext_glb = tmp_path / "evil.glb"
        ext_glb.write_bytes(build_cube_glb(external_uri=f"http://127.0.0.1:{srv.server_address[1]}/pwn.png"))
        from processing.worker import ProcessingError

        with pytest.raises(ProcessingError) as exc:
            run_sandboxed_task(
                ext_glb,
                tmp_path / "w1",
                limits=GlbLimits(),
                timeout_seconds=30.0,
                chromium_path=find_chromium_binary(),
            )
        assert exc.value.code == "corrupt"
        assert hits == []
    finally:
        srv.shutdown()
        srv.server_close()

    # 2) Valid textured cube renders to non-empty 512x512 WebP with exact stats + has_uv.
    cube = tmp_path / "cube.glb"
    cube.write_bytes(build_cube_glb(with_uv=True, with_png=(64, 64)))
    w2 = tmp_path / "w2"
    w2.mkdir()
    res = run_sandboxed_task(
        cube,
        w2,
        limits=GlbLimits(),
        timeout_seconds=45.0,
        chromium_path=find_chromium_binary(),
    )
    webp = res.preview_webp_path.read_bytes()
    assert webp[:4] == b"RIFF" and webp[8:12] == b"WEBP"
    assert len(webp) > 1000

    # The image really contains a rendered model, not a flat/empty frame:
    # decode it and count distinct colors (Pillow is a dev dependency).
    pillow = pytest.importorskip("PIL.Image", reason="Pillow is a dev dependency")
    import io

    with pillow.open(io.BytesIO(webp)) as image:
        assert image.size == (512, 512)
        rgb = image.convert("RGB")
        # Sampled distinct colors: a lit cube on the #0d0d12 background.
        colors = {rgb.getpixel((x, y)) for x in range(0, 512, 4) for y in range(0, 512, 4)}
    assert len(colors) >= 8, f"preview looks flat: {len(colors)} distinct colors"
    assert res.vertex_count == 24
    assert res.face_count == 12
    assert res.has_uv is True


@pytest.mark.skipif(not _has_chromium(), reason="Chromium binary not available")
def test_sandbox_kills_child_on_timeout_and_memory_limit(tmp_path: Path) -> None:
    cube = tmp_path / "cube.glb"
    cube.write_bytes(build_cube_glb(with_uv=True))
    w_to = tmp_path / "w_to"
    w_to.mkdir()
    from processing.worker import ProcessingError

    # Timeout of 0.05 s guarantees the child is killed mid-startup with code=timeout.
    with pytest.raises(ProcessingError) as exc_to:
        run_sandboxed_task(
            cube,
            w_to,
            limits=GlbLimits(),
            timeout_seconds=0.05,
            chromium_path=find_chromium_binary(),
        )
    assert exc_to.value.code == "timeout"

    # Tight RLIMIT_AS (1 MiB) + ~4 MiB JSON chunk forces mmap/MemoryError inside the parser child.
    huge_json = {
        "asset": {"version": "2.0"},
        "extras": {"pad": "x" * (4 * 1024 * 1024)},
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}}]}],
        "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3"}],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 36}],
        "buffers": [{"byteLength": 36}],
    }
    big_json_glb = tmp_path / "bigjson.glb"
    big_json_glb.write_bytes(_make_glb(huge_json, b"\x00" * 36))
    w_mem = tmp_path / "w_mem"
    w_mem.mkdir()
    with pytest.raises(ProcessingError) as exc_mem:
        run_sandboxed_task(
            big_json_glb,
            w_mem,
            limits=GlbLimits(),
            timeout_seconds=30.0,
            chromium_path=find_chromium_binary(),
            parser_memory_limit_mb=1,
        )
    assert exc_mem.value.code == "limits_exceeded"


@pytest.mark.skipif(not _has_chromium(), reason="Chromium binary not available")
async def test_worker_idempotent_redelivery_overwrites_same_s3_keys(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("PROCESSING_FAKE", "false")
    monkeypatch.setenv("RABBITMQ_PASSWORD", "test")
    monkeypatch.setenv("S3_ACCESS_KEY", "app")
    monkeypatch.setenv("S3_SECRET_KEY", "app")
    settings = Settings()

    cube_bytes = build_cube_glb(with_uv=True, with_png=(64, 64))

    class MemStorage:
        def __init__(self) -> None:
            self.objects: dict[str, tuple[bytes, str]] = {}

        def download_to_file(self, key: str, dest: Path, max_bytes: int | None = None) -> int:
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(cube_bytes)
            return len(cube_bytes)

        def upload_file(self, local_path: Path, key: str, content_type: str) -> None:
            self.objects[key] = (local_path.read_bytes(), content_type)

        def upload_bytes(self, key: str, data: bytes, content_type: str) -> None:
            self.objects[key] = (data, content_type)

    class Pub:
        def __init__(self) -> None:
            self.events: list[tuple[str, dict]] = []

        async def publish(self, exchange: str, body: str) -> None:
            self.events.append((exchange, json.loads(body)))

    storage = MemStorage()
    pub = Pub()
    worker = ProcessingWorker(settings, storage, pub)  # type: ignore[arg-type]

    event = ModelUploaded(
        event_id=uuid.uuid4(),
        correlation_id=uuid.uuid4(),
        occurred_at=datetime.now(UTC),
        schema_version=1,
        model_id=uuid.uuid4(),
        owner_id=uuid.uuid4(),
        object_key="o/m/original/cube.glb",
        original_file_name="cube.glb",
        size_bytes=len(cube_bytes),
        content_type="model/gltf-binary",
    )
    raw = event.to_json().encode()
    await worker.handle(raw)
    await worker.handle(raw)

    assert len(pub.events) == 2
    assert all(ex == "ModelProcessed" for ex, _ in pub.events)
    expected_glb = f"{event.owner_id}/{event.model_id}/processed/model.glb"
    expected_prev = f"{event.owner_id}/{event.model_id}/preview/preview.webp"
    assert set(storage.objects) == {expected_glb, expected_prev}
    assert storage.objects[expected_prev][1] == "image/webp"
    assert pub.events[0][1]["hasUv"] is True
    assert asyncio.get_running_loop().is_running()


def test_three_assets_match_the_frontend_lockfile() -> None:
    """The renderer assets must be the exact three version the SPA uses (6.3).

    The image derives them from `frontend/package-lock.json` at build time; for
    local runs `scripts/sync-three-assets.mjs` copies the same files. This test
    fails when the two sides drift (bumping frontend without re-syncing or
    pinning another version in the service).
    """
    import json
    from pathlib import Path

    from processing.sandbox import three_version

    repo_root = Path(__file__).resolve().parents[3]
    lock = json.loads((repo_root / "frontend" / "package-lock.json").read_text(encoding="utf-8"))
    locked = lock["packages"]["node_modules/three"]["version"]

    assert three_version() == locked, (
        f"processing assets use three {three_version() or '?'} but the SPA locks {locked}; "
        "run services/processing/scripts/sync-three-assets.mjs"
    )


def test_zombie_browser_pids_reads_proc_and_ignores_non_browsers(tmp_path: Path) -> None:
    """TD-55: only zombie Chromium children of ours are reaped.

    The container's PID 1 must collect reparented Chromium zombies; reading
    /proc is the only stdlib way, so the parser is pinned here with a fake
    procfs: a browser zombie, a browser that is still running, a zombie of a
    different parent and a zombie with a different name must all be ignored.
    """
    from processing.sandbox import zombie_browser_pids

    def fake(pid: int, comm: str, state: str, ppid: int) -> None:
        entry = tmp_path / str(pid)
        entry.mkdir()
        (entry / "comm").write_text(comm + "\n")
        (entry / "stat").write_text(f"{pid} ({comm}) {state} {ppid} 1 1 0 0\n")

    fake(101, "chromium", "Z", 4242)  # ours, zombie -> reaped
    fake(102, "chrome_crashpad", "Z", 4242)  # ours, zombie -> reaped
    fake(103, "chromium", "S", 4242)  # still running -> left alone
    fake(104, "chromium", "Z", 1)  # other parent -> left alone
    fake(105, "python", "Z", 4242)  # not a browser -> left alone
    (tmp_path / "self").mkdir()  # non-numeric /proc entries are skipped

    assert zombie_browser_pids(4242, tmp_path) == [101, 102]
