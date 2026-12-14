"""Rebuild a GLB with a painted baseColor texture (step 6.5a, ADR 0010 §10/§13).

The worker never re-encodes textures itself: the painted PNG comes from the
browser and the glTF material only points at it. What has to change is the
glTF JSON chunk (the image entry + the material's baseColorTexture) and the BIN
chunk (the image bytes). Everything here works on the raw GLB structure with
the standard library only — no third-party glTF code runs on untrusted input:

    GLB  = 12-byte header + chunks (JSON, BIN, and possibly unknown ones)
    JSON = {"bufferViews": [...], "images": [...], "materials": [...], ...}

The rules slice 1 follows (ADR 0010):

Step 6.5c-3 (ADR 0010 поправка 6.5c-3) changed the rule that made every
painted model look "flesh/black except the eyes": slice 1 painted the FIRST
material and replaced ``images[0]``, so every other material that pointed at the
same image silently lost its own map (Mario: eyes texture overwritten for the
body; Spider-Man: 10 materials, one image).

Now a version carries a LIST of targets (``materialIndex`` + its own PNG):

* exactly the listed materials get a new baseColor — nothing else is touched;
* an image shared with an un-targeted material is NOT overwritten: the targeted
  materials get a copy (split), so the untouched materials keep their pixels.
  Splitting is always possible in glTF (append an image + a texture and repoint
  ``baseColorTexture.index``), so the reserved ``texture_shared_image`` code is
  never emitted — it is kept for a future format that cannot be split;
* a material without ``baseColorTexture`` gets one built from its
  ``baseColorFactor``: the factor becomes white, because the browser seeds the
  canvas with that colour (otherwise the tint would be applied twice);
* ``texCoord`` and ``KHR_texture_transform`` are properties of the material's
  ``textureInfo`` and are left untouched — only ``index`` moves to the new
  texture, so a TEXCOORD_1 material keeps sampling TEXCOORD_1 and a transformed
  UV keeps its offset/rotation/scale;
* the painted PNG is embedded as-is (ADR 0010 §7).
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
class MaterialPaint:
    """One painted material: which material index gets which PNG file."""

    material_index: int
    png_path: Path


@dataclass(frozen=True)
class RebuildResult:
    """Where the rebuilt GLB was written and what changed."""

    glb_path: Path
    image_name: str  # name of the added/updated image entry (for logs)
    material_count: int  # materials that received the texture
    split_images: int  # images copied because they were shared
    created_textures: int  # materials that had no baseColorTexture before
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
    paints: list[MaterialPaint],
    dest_glb: Path,
    *,
    image_name: str = "paint-baseColor",
    max_texture_bytes: int,
    max_textures: int = 64,
) -> RebuildResult:
    """Writes a copy of ``source_glb`` with the listed materials repainted.

    Raises:
        RebuildError: ``corrupt`` (unreadable GLB), ``texture_invalid``
            (oversized/undecodable PNG, a material index out of range or
            malformed glTF arrays), ``texture_target_missing`` (no paints).
    """
    if not paints:
        raise RebuildError(
            "texture_target_missing", "В событии нет ни одного материала для покраски."
        )

    payloads: dict[int, bytes] = {}
    for paint in paints:
        if paint.material_index < 0:
            raise RebuildError("texture_invalid", "Индекс материала отрицательный.")
        if int(paint.material_index) in payloads:
            raise RebuildError(
                "texture_invalid",
                f"Материал {paint.material_index} указан в событии дважды.",
            )
        if paint.png_path.stat().st_size > max_texture_bytes:
            raise RebuildError(
                "texture_invalid",
                f"Текстура больше лимита ({max_texture_bytes} байт).",
            )
        png_bytes = paint.png_path.read_bytes()
        if not _looks_like_png(png_bytes):
            raise RebuildError("texture_invalid", "Файл текстуры не PNG.")
        payloads[int(paint.material_index)] = png_bytes

    json_doc, bin_chunk, others = _read_glb(source_glb)

    materials = json_doc.get("materials")
    if not isinstance(materials, list) or not materials:
        raise RebuildError("texture_target_missing", "В модели нет материалов.")
    for index in payloads:
        if index >= len(materials):
            raise RebuildError(
                "texture_invalid", f"В модели нет материала с индексом {index}."
            )

    images = json_doc.setdefault("images", [])
    buffer_views = json_doc.setdefault("bufferViews", [])
    buffers = json_doc.setdefault("buffers", [])
    textures = json_doc.setdefault("textures", [])
    if not all(isinstance(x, list) for x in (images, buffer_views, buffers, textures)):
        raise RebuildError(
            "texture_invalid", "Некорректные массивы images/bufferViews/textures/buffers."
        )

    # Which image does each material sample, and how many materials use it?
    image_use: dict[int, set[int]] = {}
    material_image: dict[int, int | None] = {}
    for index, material in enumerate(materials):
        if not isinstance(material, dict):
            continue
        pbr = material.get("pbrMetallicRoughness")
        texture_info = pbr.get("baseColorTexture") if isinstance(pbr, dict) else None
        image_index = _image_of(texture_info, textures)
        material_image[index] = image_index
        if image_index is not None:
            image_use.setdefault(image_index, set()).add(index)

    created_textures = 0
    split_images = 0

    for material_index, png_bytes in payloads.items():
        material = materials[material_index]
        if not isinstance(material, dict):
            raise RebuildError("texture_invalid", f"Материал {material_index} некорректен.")
        pbr = material.get("pbrMetallicRoughness")
        if not isinstance(pbr, dict):
            pbr = {}
            material["pbrMetallicRoughness"] = pbr
        texture_info = pbr.get("baseColorTexture")
        current_image = material_image.get(material_index)
        shared = current_image is not None and len(image_use.get(current_image, set())) > 1

        if texture_info is None:
            # Material painted from its baseColorFactor: alpha stays, colour goes
            # white because the canvas already carries the factor's tint.
            factor = pbr.get("baseColorFactor")
            if isinstance(factor, list) and len(factor) == 4:
                pbr["baseColorFactor"] = [1.0, 1.0, 1.0, factor[3]]
            created_textures += 1

        buffer_view_index = _append_image_bytes(bin_chunk, buffer_views, buffers, png_bytes)

        if texture_info is not None and current_image is not None and not shared:
            # Exclusive image: replace its bytes in place, so the texture and
            # sampler objects of the model stay exactly as they were.
            image = images[current_image]
            if not isinstance(image, dict):
                raise RebuildError("texture_invalid", f"Изображение {current_image} некорректно.")
            image["bufferView"] = buffer_view_index
            image["mimeType"] = "image/png"
            image.pop("uri", None)
            bin_chunk = _grow_bin(bin_chunk, buffer_view_index, buffer_views, png_bytes)
            continue

        # Shared image or no image at all: append a NEW image + texture and
        # repoint only this material (the split — the other users keep theirs).
        if shared:
            split_images += 1
        images.append({"bufferView": buffer_view_index, "mimeType": "image/png"})
        tex: dict[str, Any] = {"source": len(images) - 1}
        # Keep the sampler of the texture this material used (wrap/filter), so a
        # split does not change how the material samples its pixels.
        old_texture = _texture_of(texture_info, textures)
        if isinstance(old_texture, dict) and isinstance(old_texture.get("sampler"), int):
            tex["sampler"] = old_texture["sampler"]
        textures.append(tex)
        texture_index = len(textures) - 1
        if texture_info is None:
            texture_info = {"index": texture_index}
            pbr["baseColorTexture"] = texture_info
        else:
            texture_info["index"] = texture_index
        bin_chunk = _grow_bin(bin_chunk, buffer_view_index, buffer_views, png_bytes)

    if buffers and isinstance(buffers[0], dict):
        buffers[0]["byteLength"] = len(bin_chunk)

    _write_glb(dest_glb, json_doc, bin_chunk, others)
    return RebuildResult(
        glb_path=dest_glb,
        image_name=image_name,
        material_count=len(payloads),
        split_images=split_images,
        created_textures=created_textures,
        json_bytes=len(json.dumps(json_doc)),
        bin_bytes=len(bin_chunk),
    )


def _texture_of(texture_info: Any, textures: list[Any]) -> dict[str, Any] | None:
    """The glTF ``textures`` entry a ``textureInfo`` points at (or None)."""
    if not isinstance(texture_info, dict):
        return None
    index = texture_info.get("index")
    if not isinstance(index, int) or index < 0 or index >= len(textures):
        return None
    texture = textures[index]
    return texture if isinstance(texture, dict) else None


def _image_of(texture_info: Any, textures: list[Any]) -> int | None:
    """The glTF ``images`` index a ``textureInfo`` samples (or None)."""
    texture = _texture_of(texture_info, textures)
    if not texture:
        return None
    source = texture.get("source")
    return source if isinstance(source, int) and source >= 0 else None


def _append_image_bytes(
    bin_chunk: bytes,
    buffer_views: list[Any],
    buffers: list[Any],
    png_bytes: bytes,
) -> int:
    """Reserves a 4-aligned bufferView for ``png_bytes``; returns its index."""
    byte_offset = len(bin_chunk)
    if byte_offset % 4:
        byte_offset += 4 - byte_offset % 4
    buffer_views.append(
        {"buffer": 0, "byteOffset": byte_offset, "byteLength": len(png_bytes)}
    )
    return len(buffer_views) - 1


def _grow_bin(
    bin_chunk: bytes,
    buffer_view_index: int,
    buffer_views: list[Any],
    png_bytes: bytes,
) -> bytes:
    """Appends the PNG at the reserved offset and fixes ``buffers[0]``."""
    view = buffer_views[buffer_view_index]
    offset = int(view["byteOffset"])
    if len(bin_chunk) < offset:
        bin_chunk += b"\x00" * (offset - len(bin_chunk))
    if len(bin_chunk) == offset:
        bin_chunk += png_bytes
    else:  # pragma: no cover - only reachable with a malformed bufferView list
        raise RebuildError("texture_invalid", "Перекрывающиеся bufferView.")
    return bin_chunk


def _looks_like_png(data: bytes) -> bool:
    """PNG magic + IHDR presence (the real decode happens nowhere here)."""
    return (
        len(data) >= 33
        and data[0:8] == b"\x89PNG\r\n\x1a\n"
        and data[12:16] == b"IHDR"
    )
