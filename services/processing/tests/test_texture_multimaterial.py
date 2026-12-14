"""Multi-material rebuild (step 6.5c-3, ADR 0010 поправка 6.5c-3).

These tests build tiny GLBs by hand (the same way the frontend factory does) and
assert what the worker writes back:

* only the listed materials change — the eyes of Mario keep their texture;
* an image shared with an un-painted material is COPIED, never overwritten;
* a material without baseColorTexture gets one, and its factor goes white;
* ``texCoord`` and ``KHR_texture_transform`` survive untouched;
* a bad target list is refused with the documented codes.
"""

from __future__ import annotations

import json
import struct
from pathlib import Path

import pytest

from processing.texture import MaterialPaint, RebuildError, rebuild_with_texture


def _png(size: int = 4, color: tuple[int, int, int] = (255, 0, 0)) -> bytes:
    """A valid minimal PNG of one colour (zlib level 0, no filters)."""
    import zlib

    raw = b"".join(b"\x00" + bytes(color) * size for _ in range(size))

    def chunk(kind: bytes, data: bytes) -> bytes:
        body = kind + data
        crc = zlib.crc32(body) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + body + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, 0))
        + chunk(b"IEND", b"")
    )


def _glb(doc: dict, bin_chunk: bytes = b"") -> bytes:
    payload = json.dumps(doc, separators=(",", ":")).encode()
    if len(payload) % 4:
        payload += b" " * (4 - len(payload) % 4)
    if len(bin_chunk) % 4:
        bin_chunk += b"\x00" * (4 - len(bin_chunk) % 4)
    total = 12 + 8 + len(payload) + (8 + len(bin_chunk) if bin_chunk else 0)
    out = b"glTF" + struct.pack("<II", 2, total)
    out += struct.pack("<I", len(payload)) + b"JSON" + payload
    if bin_chunk:
        out += struct.pack("<I", len(bin_chunk)) + b"BIN\x00" + bin_chunk
    return out


def _write(tmp_path: Path, doc: dict, bin_chunk: bytes = b"", name: str = "in.glb") -> Path:
    path = tmp_path / name
    path.write_bytes(_glb(doc, bin_chunk))
    return path


def _read(path: Path) -> tuple[dict, bytes]:
    raw = path.read_bytes()
    offset = 12
    doc = None
    bin_chunk = b""
    while offset + 8 <= len(raw):
        length, kind = struct.unpack_from("<II", raw, offset)
        data = raw[offset + 8 : offset + 8 + length]
        if kind == 0x4E4F534A:
            doc = json.loads(data)
        elif kind == 0x004E4942:
            bin_chunk = data
        offset += 8 + length
    assert doc is not None
    return doc, bin_chunk


def _image_bytes(doc: dict, bin_chunk: bytes, image_index: int) -> bytes:
    view = doc["bufferViews"][doc["images"][image_index]["bufferView"]]
    start = int(view.get("byteOffset", 0))
    return bin_chunk[start : start + int(view["byteLength"])]


def _base_doc(
    *,
    materials: list[dict],
    images: list[dict],
    textures: list[dict],
    view_length: int,
) -> dict:
    """A GLB whose image 0 lives in bufferView 0 (the realistic layout)."""
    return {
        "asset": {"version": "2.0"},
        "materials": materials,
        "images": images,
        "textures": textures,
        "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": view_length}],
        "buffers": [{"byteLength": view_length}],
    }


def _paint(tmp_path: Path, index: int, color: tuple[int, int, int]) -> MaterialPaint:
    path = tmp_path / f"m{index}.png"
    path.write_bytes(_png(4, color))
    return MaterialPaint(material_index=index, png_path=path)


def test_only_the_listed_materials_change_and_a_shared_image_is_split(tmp_path: Path) -> None:
    # Two materials sharing ONE image (the Mario/Spider-Man shape): painting
    # material 0 must leave material 1's pixels untouched.
    source = _write(
        tmp_path,
        _base_doc(
            materials=[
                {"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}},
                {"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}},
            ],
            images=[{"bufferView": 0, "mimeType": "image/png"}],
            textures=[{"source": 0, "sampler": 0}],
            view_length=len(_png(4, (10, 20, 30))),
        ),
        bin_chunk=_png(4, (10, 20, 30)),
    )
    original = source.read_bytes()
    dest = tmp_path / "out.glb"

    result = rebuild_with_texture(
        source, [_paint(tmp_path, 0, (255, 0, 0))], dest, max_texture_bytes=10_000_000
    )

    doc, bin_chunk = _read(dest)
    assert result.material_count == 1
    assert result.split_images == 1, "a shared image must be copied, not overwritten"
    # Material 0 keeps sampling index 0? No: it moved to a NEW texture/image so
    # the shared original stays intact for material 1.
    painted_index = doc["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]["index"]
    untouched_index = doc["materials"][1]["pbrMetallicRoughness"]["baseColorTexture"]["index"]
    assert painted_index != untouched_index
    painted_image = doc["textures"][painted_index]["source"]
    untouched_image = doc["textures"][untouched_index]["source"]
    assert _image_bytes(doc, bin_chunk, painted_image) == _png(4, (255, 0, 0))
    assert _image_bytes(doc, bin_chunk, untouched_image) == _png(4, (10, 20, 30))
    # The untouched material's sampler survives the split of its sibling.
    assert doc["textures"][painted_index]["sampler"] == 0
    assert len(original) > 0


def test_an_exclusive_image_is_replaced_in_place(tmp_path: Path) -> None:
    source = _write(
        tmp_path,
        _base_doc(
            materials=[{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}],
            images=[{"bufferView": 0, "mimeType": "image/png"}],
            textures=[{"source": 0, "sampler": 0}],
            view_length=len(_png(4)),
        ),
        bin_chunk=_png(4, (10, 20, 30)),
    )
    dest = tmp_path / "out.glb"

    result = rebuild_with_texture(
        source, [_paint(tmp_path, 0, (1, 2, 3))], dest, max_texture_bytes=10_000_000
    )

    doc, bin_chunk = _read(dest)
    assert result.split_images == 0
    assert len(doc["images"]) == 1, "the exclusive image is reused, not duplicated"
    assert _image_bytes(doc, bin_chunk, 0) == _png(4, (1, 2, 3))
    assert doc["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]["index"] == 0


def test_two_painted_materials_of_the_same_shared_image_get_their_own_copy(tmp_path: Path) -> None:
    source = _write(
        tmp_path,
        _base_doc(
            materials=[
                {"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}},
                {"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}},
            ],
            images=[{"bufferView": 0, "mimeType": "image/png"}],
            textures=[{"source": 0}],
            view_length=len(_png(4)),
        ),
        bin_chunk=_png(4, (10, 20, 30)),
    )
    dest = tmp_path / "out.glb"

    rebuild_with_texture(
        source,
        [_paint(tmp_path, 0, (255, 0, 0)), _paint(tmp_path, 1, (0, 255, 0))],
        dest,
        max_texture_bytes=10_000_000,
    )

    doc, bin_chunk = _read(dest)
    first_index = doc["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]["index"]
    second_index = doc["materials"][1]["pbrMetallicRoughness"]["baseColorTexture"]["index"]
    first = doc["textures"][first_index]
    second = doc["textures"][second_index]
    assert first["source"] != second["source"]
    assert _image_bytes(doc, bin_chunk, first["source"]) == _png(4, (255, 0, 0))
    assert _image_bytes(doc, bin_chunk, second["source"]) == _png(4, (0, 255, 0))


def test_a_material_without_texture_gets_one_and_loses_its_factor_tint(tmp_path: Path) -> None:
    source = _write(
        tmp_path,
        _base_doc(
            materials=[
                {"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}},
                {
                    "pbrMetallicRoughness": {
                        "baseColorFactor": [0.8, 0.6, 0.5, 1.0],
                        "metallicFactor": 0.0,
                    }
                },
            ],
            images=[{"bufferView": 0, "mimeType": "image/png"}],
            textures=[{"source": 0}],
            view_length=len(_png(4)),
        ),
        bin_chunk=_png(4, (10, 20, 30)),
    )
    dest = tmp_path / "out.glb"

    result = rebuild_with_texture(
        source, [_paint(tmp_path, 1, (200, 100, 50))], dest, max_texture_bytes=10_000_000
    )

    doc, bin_chunk = _read(dest)
    assert result.created_textures == 1
    pbr = doc["materials"][1]["pbrMetallicRoughness"]
    # The canvas already carries the factor's colour, so the factor must not
    # tint it a second time — alpha is kept.
    assert pbr["baseColorFactor"] == [1.0, 1.0, 1.0, 1.0]
    image_index = doc["textures"][pbr["baseColorTexture"]["index"]]["source"]
    assert _image_bytes(doc, bin_chunk, image_index) == _png(4, (200, 100, 50))


def test_texCoord_and_texture_transform_survive_the_rebuild(tmp_path: Path) -> None:
    transform = {
        "offset": [0.25, 0.5],
        "rotation": 0.7853981633974483,
        "scale": [2.0, 2.0],
    }
    source = _write(
        tmp_path,
        _base_doc(
            materials=[
                {
                    "pbrMetallicRoughness": {
                        "baseColorTexture": {
                            "index": 0,
                            "texCoord": 1,
                            "extensions": {"KHR_texture_transform": transform},
                        }
                    }
                }
            ],
            images=[{"bufferView": 0, "mimeType": "image/png"}],
            textures=[{"source": 0}],
            view_length=len(_png(4)),
        ),
        bin_chunk=_png(4, (10, 20, 30)),
    )
    dest = tmp_path / "out.glb"

    rebuild_with_texture(
        source, [_paint(tmp_path, 0, (9, 9, 9))], dest, max_texture_bytes=10_000_000
    )

    doc, _ = _read(dest)
    info = doc["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]
    assert info["texCoord"] == 1
    assert info["extensions"]["KHR_texture_transform"] == transform


def test_bad_targets_are_refused_with_contract_codes(tmp_path: Path) -> None:
    source = _write(
        tmp_path,
        _base_doc(
            materials=[{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}],
            images=[{"bufferView": 0, "mimeType": "image/png"}],
            textures=[{"source": 0}],
            view_length=len(_png(4)),
        ),
        bin_chunk=_png(4),
    )
    dest = tmp_path / "out.glb"

    with pytest.raises(RebuildError) as empty:
        rebuild_with_texture(source, [], dest, max_texture_bytes=10_000_000)
    assert empty.value.code == "texture_target_missing"

    with pytest.raises(RebuildError) as out_of_range:
        rebuild_with_texture(
            source, [_paint(tmp_path, 5, (1, 1, 1))], dest, max_texture_bytes=10_000_000
        )
    assert out_of_range.value.code == "texture_invalid"

    with pytest.raises(RebuildError) as too_big:
        rebuild_with_texture(
            source, [_paint(tmp_path, 0, (1, 1, 1))], dest, max_texture_bytes=10
        )
    assert too_big.value.code == "texture_invalid"

    duplicate = _paint(tmp_path, 0, (1, 1, 1))
    with pytest.raises(RebuildError) as twice:
        rebuild_with_texture(
            source, [duplicate, duplicate], dest, max_texture_bytes=10_000_000
        )
    assert twice.value.code == "texture_invalid"


def test_the_png_is_embedded_as_png_and_the_glb_stays_valid(tmp_path: Path) -> None:
    source = _write(
        tmp_path,
        _base_doc(
            materials=[{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}],
            images=[{"bufferView": 0, "mimeType": "image/png"}],
            textures=[{"source": 0}],
            view_length=len(_png(4)),
        ),
        bin_chunk=_png(4),
    )
    dest = tmp_path / "out.glb"
    rebuild_with_texture(
        source, [_paint(tmp_path, 0, (7, 8, 9))], dest, max_texture_bytes=10_000_000
    )

    raw = dest.read_bytes()
    assert raw[0:4] == b"glTF"
    assert struct.unpack_from("<I", raw, 8)[0] == len(raw)
    doc, bin_chunk = _read(dest)
    assert doc["images"][0]["mimeType"] == "image/png"
    assert doc["buffers"][0]["byteLength"] == len(bin_chunk)
    for view in doc["bufferViews"]:
        assert int(view["byteOffset"]) + int(view["byteLength"]) <= len(bin_chunk)
        assert int(view["byteOffset"]) % 4 == 0
