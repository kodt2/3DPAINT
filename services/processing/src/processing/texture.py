"""Rebuild a GLB with a painted baseColor texture (step 6.5a, ADR 0010 §10/§13).

The worker never re-encodes textures itself: the painted PNG comes from the
browser and the glTF material only points at it. What has to change is the
glTF JSON chunk (the image entry + the material's baseColorTexture) and the BIN
chunk (the image bytes). Everything here works on the raw GLB structure with
the standard library only — no third-party glTF code runs on untrusted input:

    GLB  = 12-byte header + chunks (JSON, BIN, and possibly unknown ones)
    JSON = {"bufferViews": [...], "images": [...], "materials": [...], ...}

The rules slice 1 follows (ADR 0010):

* the model keeps the SAME single texture for every material that has a
  baseColorTexture slot (the builder paints one texture, so all materials that
  already had one get the new image);
* a model with no baseColorTexture at all is refused (``texture_target_missing``):
  the user cannot see where the paint would land, and inventing a UV-less
  texture would be a different feature;
* a material without UVs is refused earlier (Models checks ``has_uv``);
* the painted PNG is embedded as-is (ADR 0010 §7: PNG in S3, WebP only for
  previews — re-encoding user pixels is out of scope here).
"""

from __future__ import annotations

import json
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any


class RebuildError(Exception):
    """The GLB cannot be rebuilt with the texture; the code goes on the wire."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class RebuildResult:
    """Where the rebuilt GLB was written and what changed."""

    glb_path: Path
    image_name: str  # name of the added/updated image entry (for logs)
    material_count: int  # materials that received the texture
    json_bytes: int
    bin_bytes: int


def _read_glb(path: Path) -> tuple[dict[str, Any], bytes, list[tuple[str, bytes]]]:
    """Splits a GLB into its JSON chunk, its BIN chunk and unknown chunks."""
    raw = path.read_bytes()
    if len(raw) < 12 or raw[0:4] != b"glTF":
        raise RebuildError("corrupt", "Файл не является GLB.")

    version, length = struct.unpack_from("<II", raw, 4)
    if version != 2:
        raise RebuildError("corrupt", "Поддерживается только glTF 2.0.")
    if length > len(raw):
        raise RebuildError("corrupt", "Длина в заголовке GLB больше файла.")

    offset = 12
    json_doc: dict[str, Any] | None = None
    bin_chunk: bytes | None = None
    others: list[tuple[str, bytes]] = []
    while offset + 8 <= len(raw):
        chunk_len, chunk_type = struct.unpack_from("<II", raw, offset)
        data = raw[offset + 8 : offset + 8 + chunk_len]
        name = raw[offset + 4 : offset + 8].decode("ascii", errors="replace")
        if chunk_type == 0x4E4F534A:  # 'JSON'
            try:
                json_doc = json.loads(data.decode("utf-8"))
            except (ValueError, UnicodeDecodeError) as exc:
                raise RebuildError("corrupt", f"glTF JSON не разобран: {exc}") from exc
        elif chunk_type == 0x004E4942:  # 'BIN\0'
            bin_chunk = data
        else:
            others.append((name, data))
        offset += 8 + chunk_len

    if json_doc is None:
        raise RebuildError("corrupt", "В GLB нет JSON-чанка.")
    return json_doc, bin_chunk or b"", others


def _write_glb(
    path: Path,
    json_doc: dict[str, Any],
    bin_chunk: bytes,
    others: list[tuple[str, bytes]],
) -> None:
    """Serialises back to a GLB (JSON first, then BIN, then unknown chunks)."""
    json_bytes = json.dumps(json_doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    # Both chunks must be 4-byte aligned (glTF spec §4): JSON pads with spaces,
    # BIN pads with zeros.
    if len(json_bytes) % 4:
        json_bytes += b" " * (4 - len(json_bytes) % 4)
    if len(bin_chunk) % 4:
        bin_chunk += b"\x00" * (4 - len(bin_chunk) % 4)

    total = 12 + 8 + len(json_bytes) + (8 + len(bin_chunk) if bin_chunk else 0)
    for _, data in others:
        total += 8 + len(data)

    out = bytearray()
    out += b"glTF"
    out += struct.pack("<II", 2, total)
    out += struct.pack("<I", len(json_bytes)) + b"JSON"
    out += json_bytes
    if bin_chunk:
        out += struct.pack("<I", len(bin_chunk)) + b"BIN\x00"
        out += bin_chunk
    for name, data in others:
        out += struct.pack("<I", len(data)) + name.encode("ascii")[:4].ljust(4, b"\x00")
        out += data

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(bytes(out))


def rebuild_with_texture(
    source_glb: Path,
    texture_png: Path,
    dest_glb: Path,
    *,
    image_name: str = "paint-baseColor",
    max_texture_bytes: int,
) -> RebuildResult:
    """Writes a copy of ``source_glb`` whose baseColor texture is ``texture_png``.

    Raises:
        RebuildError: ``corrupt`` (unreadable GLB), ``texture_invalid``
            (oversized/undecodable PNG or a GLB whose image list cannot accept
            another entry), ``texture_target_missing`` (no material with a
            baseColorTexture slot).
    """
    if texture_png.stat().st_size > max_texture_bytes:
        raise RebuildError(
            "texture_invalid",
            f"Текстура больше лимита ({max_texture_bytes} байт).",
        )

    png_bytes = texture_png.read_bytes()
    if not _looks_like_png(png_bytes):
        raise RebuildError("texture_invalid", "Файл текстуры не PNG.")

    json_doc, bin_chunk, others = _read_glb(source_glb)

    materials = json_doc.get("materials")
    if not isinstance(materials, list) or not materials:
        raise RebuildError("texture_target_missing", "В модели нет материалов.")
    targets = [
        (index, material)
        for index, material in enumerate(materials)
        if isinstance(material, dict)
        and isinstance(material.get("pbrMetallicRoughness"), dict)
        and "baseColorTexture" in material["pbrMetallicRoughness"]
    ]
    if not targets:
        raise RebuildError(
            "texture_target_missing",
            "У модели нет текстуры baseColor: рисуемая текстура некуда поместить.",
        )

    images = json_doc.setdefault("images", [])
    buffer_views = json_doc.setdefault("bufferViews", [])
    buffers = json_doc.setdefault("buffers", [])
    textures = json_doc.setdefault("textures", [])
    if not all(isinstance(x, list) for x in (images, buffer_views, buffers, textures)):
        raise RebuildError(
            "texture_invalid", "Некорректные массивы images/bufferViews/textures/buffers."
        )

    # Reuse the sampler of the texture the model already uses, so wrapping/filter
    # settings survive the repaint (new sampler-less texture = glTF defaults).
    sampler_index: int | None = None
    first_material = targets[0][1]
    previous = first_material["pbrMetallicRoughness"].get("baseColorTexture")
    if isinstance(previous, dict) and isinstance(previous.get("index"), int):
        existing = previous["index"]
        if 0 <= existing < len(textures) and isinstance(textures[existing], dict):
            sampler_index = textures[existing].get("sampler")

    # The PNG goes to the end of the BIN chunk (4-byte aligned, glTF §4).
    byte_offset = len(bin_chunk)
    if byte_offset % 4:
        pad = 4 - byte_offset % 4
        bin_chunk += b"\x00" * pad
        byte_offset += pad

    buffer_view_index = len(buffer_views)
    buffer_views.append(
        {"buffer": 0, "byteOffset": byte_offset, "byteLength": len(png_bytes)}
    )
    image_index = len(images)
    images.append({"name": image_name, "mimeType": "image/png", "bufferView": buffer_view_index})

    texture: dict[str, Any] = {"source": image_index}
    if sampler_index is not None:
        texture["sampler"] = sampler_index
    texture_index = len(textures)
    textures.append(texture)

    for _, material in targets:
        material["pbrMetallicRoughness"]["baseColorTexture"] = {"index": texture_index}

    # Append the PNG right after the existing BIN content (byte_offset is
    # already aligned and points at the end of the original chunk).
    bin_chunk = bin_chunk[:byte_offset] + png_bytes
    if buffers and isinstance(buffers[0], dict):
        buffers[0]["byteLength"] = byte_offset + len(png_bytes)

    _write_glb(dest_glb, json_doc, bin_chunk, others)
    return RebuildResult(
        glb_path=dest_glb,
        image_name=image_name,
        material_count=len(targets),
        json_bytes=len(json.dumps(json_doc)),
        bin_bytes=len(bin_chunk),
    )


def _looks_like_png(data: bytes) -> bool:
    """PNG magic + IHDR presence (the real decode happens nowhere here)."""
    return (
        len(data) >= 33
        and data[0:8] == b"\x89PNG\r\n\x1a\n"
        and data[12:16] == b"IHDR"
    )
