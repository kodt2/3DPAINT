"""The 6.1 fake processor (step 6.2 replaces it with the real renderer).

``fake_process`` does NOT render anything: it copies the original GLB (the
"processed" result of 6.1 is the original) and renders a placeholder preview
PNG with the standard library only (zlib + struct — no Pillow dependency).
The event contract does not change when the real renderer lands (ADR 0023
amendment 6.1), so the Models service and the SPA can be finished now.
"""

from __future__ import annotations

import shutil
import struct
import zlib
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class FakeResult:
    """What the fake produced: the artifacts plus the geometry statistics."""

    glb_path: Path
    preview_png: bytes
    vertex_count: int
    face_count: int
    bounding_box: dict[str, list[float]]


def make_placeholder_png(width: int = 256, height: int = 256) -> bytes:
    """A valid PNG of a dark-to-accent vertical gradient (stdlib only)."""
    rows = bytearray()
    for y in range(height):
        rows.append(0)  # filter type 0 (None) of the scanline
        ratio = y / max(1, height - 1)
        # The SPA design tokens: #0f172a -> #38bdf8, as a diagonal-ish ramp.
        for x in range(width):
            blend = min(1.0, ratio + (x / max(1, width - 1)) * 0.25)
            rows += bytes(
                (
                    int(0x0F + (0x38 - 0x0F) * blend),
                    int(0x17 + (0xBD - 0x17) * blend),
                    int(0x2A + (0xF8 - 0x2A) * blend),
                )
            )

    def chunk(kind: bytes, payload: bytes) -> bytes:
        return (
            struct.pack(">I", len(payload))
            + kind
            + payload
            + struct.pack(">I", zlib.crc32(kind + payload) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)  # 8-bit truecolor
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(rows), 6))
        + chunk(b"IEND", b"")
    )


def fake_process(original: Path, workdir: Path, content_type: str) -> FakeResult:
    """Produce the 6.1 placeholder artifacts for an uploaded file.

    Args:
        original: the downloaded original file.
        workdir: a writable directory for the intermediate result.
        content_type: the MIME type of the original (unused by the fake, kept
            so the 6.2 renderer can dispatch on it without a signature change).
    """
    del content_type  # the real renderer will dispatch on it
    workdir.mkdir(parents=True, exist_ok=True)
    glb_path = workdir / "model.glb"
    shutil.copyfile(original, glb_path)

    # Deterministic, clearly-fake statistics: 6.2 fills real values from the
    # parsed geometry without touching the consumers.
    return FakeResult(
        glb_path=glb_path,
        preview_png=make_placeholder_png(),
        vertex_count=8,
        face_count=12,
        bounding_box={"min": [0.0, 0.0, 0.0], "max": [1.0, 1.0, 1.0]},
    )
