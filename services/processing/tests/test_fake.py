"""Unit tests of the fake processor (step 6.1)."""

from __future__ import annotations

import struct
import zlib
from pathlib import Path

from processing.fake import fake_process, make_placeholder_png


def _png_chunks(data: bytes) -> list[tuple[bytes, bytes]]:
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "PNG magic"
    chunks: list[tuple[bytes, bytes]] = []
    offset = 8
    while offset < len(data):
        (length,) = struct.unpack(">I", data[offset : offset + 4])
        kind = data[offset + 4 : offset + 8]
        payload = data[offset + 8 : offset + 8 + length]
        (crc,) = struct.unpack(">I", data[offset + 8 + length : offset + 12 + length])
        assert crc == zlib.crc32(kind + payload) & 0xFFFFFFFF, f"CRC of {kind!r}"
        chunks.append((kind, payload))
        offset += 12 + length
    return chunks


def test_placeholder_png_is_a_valid_png() -> None:
    png = make_placeholder_png(64, 32)
    chunks = _png_chunks(png)

    kinds = [kind for kind, _ in chunks]
    assert kinds == [b"IHDR", b"IDAT", b"IEND"]

    width, height, depth, color_type = struct.unpack(">IIBB", chunks[0][1][:10])
    assert (width, height, depth, color_type) == (64, 32, 8, 2)

    raw = zlib.decompress(chunks[1][1])
    # One filter byte + 3 bytes per pixel per scanline (truecolor RGB).
    assert len(raw) == height * (1 + width * 3)


def test_fake_process_copies_the_original_and_reports_stats(tmp_path: Path) -> None:
    original = tmp_path / "original.glb"
    original.write_bytes(b"glTF" + bytes(28))
    workdir = tmp_path / "out"

    result = fake_process(original, workdir, "model/gltf-binary")

    assert result.glb_path == workdir / "model.glb"
    assert result.glb_path.read_bytes() == original.read_bytes()
    assert result.vertex_count == 8
    assert result.face_count == 12
    assert result.bounding_box == {"min": [0.0, 0.0, 0.0], "max": [1.0, 1.0, 1.0]}
    assert _png_chunks(result.preview_png)[0][0] == b"IHDR"
