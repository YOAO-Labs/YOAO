"""Plugin icon sanitization, content-addressed PostgreSQL store, and legacy migration."""

from __future__ import annotations

import base64
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
import hashlib
import io
import json
import logging
from pathlib import Path
import re
import stat
from typing import Any, Literal
from xml.parsers import expat
from xml.sax.saxutils import escape as xml_escape, quoteattr as xml_quoteattr

from PIL import Image, ImageFile
from pydantic import BaseModel, ConfigDict
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession
from yoao.contracts.inference.execution import thaw_json
from yoao.contracts.inference.plugin import (
    MAX_PLUGIN_ICON_BYTES,
    PLUGIN_ICON_URL_PATTERN,
    PluginInstallation,
    validate_hosted_plugin_icon_url,
    validate_plugin_icon_path,
)

log = logging.getLogger(__name__)

IconExtension = Literal["png", "webp", "svg"]
IconMediaType = Literal["image/png", "image/webp", "image/svg+xml"]

PLUGIN_ICON_URL_PREFIX = "/api/v1/plugins/icons/"
PLUGIN_ICON_CACHE_CONTROL = "public, max-age=31536000, immutable"
PLUGIN_ICON_CSP = "default-src 'none'; sandbox"
PLUGIN_ICON_NOSNIFF = "nosniff"

_ICON_URL_RE = re.compile(PLUGIN_ICON_URL_PATTERN)
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_DATA_URL_RE = re.compile(
    r"^data:[^;,]+(?:;[^;,]*)*;base64,(?P<payload>[A-Za-z0-9+/=\s]+)$",
    re.IGNORECASE,
)

_EXT_TO_MEDIA_TYPE: dict[IconExtension, IconMediaType] = {
    "png": "image/png",
    "webp": "image/webp",
    "svg": "image/svg+xml",
}

_MAX_IMAGE_DIMENSION = 4096
_SVG_NAMESPACE = "http://www.w3.org/2000/svg"
_SVG_MAX_DEPTH = 16
_SVG_MAX_ELEMENTS = 512
_SVG_MAX_TEXT_LENGTH = 256
_SVG_MAX_PATH_ATTR_LENGTH = 32_768
_SVG_MAX_ATTR_LENGTH = 512

_SVG_ALLOWED_ELEMENTS = frozenset(
    {
        "svg",
        "g",
        "path",
        "circle",
        "ellipse",
        "rect",
        "line",
        "polyline",
        "polygon",
        "title",
        "desc",
    }
)
_SVG_TEXT_ELEMENTS = frozenset({"title", "desc"})
_SVG_GEOMETRY_ELEMENTS = frozenset(
    {"path", "circle", "ellipse", "rect", "line", "polyline", "polygon"}
)
_SVG_PAINT_ATTRS = frozenset({"fill", "stroke", "color"})
_SVG_IGNORED_PAINTS = frozenset({"none", "transparent", "inherit"})
_SVG_HEX3_RE = re.compile(r"^#([0-9a-f]{3})$")
_SVG_HEX4_RE = re.compile(r"^#([0-9a-f]{4})$")
_SVG_RGB_RE = re.compile(
    r"^rgb\(\s*([0-9]{1,3})\s*,\s*([0-9]{1,3})\s*,\s*([0-9]{1,3})\s*\)$"
)
_SVG_NAMED_COLORS: dict[str, str] = {
    "black": "#000000",
    "white": "#ffffff",
}

_SVG_PRESENTATION_ATTRS = frozenset(
    {
        "fill",
        "fill-opacity",
        "fill-rule",
        "clip-rule",
        "stroke",
        "stroke-width",
        "stroke-linecap",
        "stroke-linejoin",
        "stroke-miterlimit",
        "stroke-dasharray",
        "stroke-dashoffset",
        "stroke-opacity",
        "opacity",
        "color",
        "vector-effect",
        "paint-order",
        "shape-rendering",
    }
)

_SVG_ALLOWED_ATTRS_BY_ELEMENT: dict[str, frozenset[str]] = {
    "svg": _SVG_PRESENTATION_ATTRS
    | frozenset(
        {
            "viewBox",
            "width",
            "height",
            "x",
            "y",
            "role",
            "aria-label",
            "aria-hidden",
            "preserveAspectRatio",
        }
    ),
    "g": _SVG_PRESENTATION_ATTRS | frozenset({"transform"}),
    "path": _SVG_PRESENTATION_ATTRS | frozenset({"d", "transform"}),
    "circle": _SVG_PRESENTATION_ATTRS | frozenset({"cx", "cy", "r", "transform"}),
    "ellipse": _SVG_PRESENTATION_ATTRS
    | frozenset({"cx", "cy", "rx", "ry", "transform"}),
    "rect": _SVG_PRESENTATION_ATTRS
    | frozenset({"x", "y", "width", "height", "rx", "ry", "transform"}),
    "line": _SVG_PRESENTATION_ATTRS | frozenset({"x1", "y1", "x2", "y2", "transform"}),
    "polyline": _SVG_PRESENTATION_ATTRS | frozenset({"points", "transform"}),
    "polygon": _SVG_PRESENTATION_ATTRS | frozenset({"points", "transform"}),
    "title": frozenset(),
    "desc": frozenset(),
}

_SVG_FORBIDDEN_VALUE_RE = re.compile(
    r"(?:url\s*\(|javascript\s*:|vbscript\s*:|data\s*:|https?\s*:|//|@import|expression\s*\()",
    re.IGNORECASE,
)
_SVG_FORBIDDEN_RAW_RE = re.compile(r"<!\s*(?:doctype|entity)\b", re.IGNORECASE)


class PluginIconError(ValueError):
    """Raised when a plugin icon fails path, size, format, or security validation."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class SanitizedPluginIcon:
    sha256: str
    ext: IconExtension
    media_type: IconMediaType
    content: bytes
    byte_size: int
    detail: str

    @property
    def icon_url(self) -> str:
        return build_plugin_icon_url(self.sha256, self.ext)


@dataclass(frozen=True)
class StoredPluginIcon:
    sha256: str
    ext: IconExtension
    media_type: IconMediaType
    content: bytes
    byte_size: int

    @property
    def icon_url(self) -> str:
        return build_plugin_icon_url(self.sha256, self.ext)


class PublishedPluginIconOut(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sha256: str
    ext: IconExtension
    media_type: IconMediaType
    byte_size: int
    icon_url: str


@dataclass(frozen=True)
class LegacyIconMigrationReport:
    custom_catalog_migrated: int = 0
    custom_catalog_corrupt: int = 0
    user_theme_migrated: int = 0
    user_theme_corrupt: int = 0
    official_catalog_migrated: int = 0
    official_catalog_corrupt: int = 0
    corrupt_reasons: tuple[str, ...] = ()


def build_plugin_icon_url(sha256: str, ext: IconExtension) -> str:
    if not _SHA256_RE.fullmatch(sha256):
        raise PluginIconError("invalid_icon_sha256", "图标摘要格式非法")
    if ext not in _EXT_TO_MEDIA_TYPE:
        raise PluginIconError("invalid_icon_ext", "不支持的图标扩展名")
    return f"{PLUGIN_ICON_URL_PREFIX}{sha256}.{ext}"


def parse_hosted_plugin_icon_url(
    icon_url: str | None,
) -> tuple[str, IconExtension] | None:
    if icon_url is None:
        return None
    if _ICON_URL_RE.fullmatch(icon_url) is None:
        return None
    leaf = icon_url[len(PLUGIN_ICON_URL_PREFIX) :]
    sha, ext = leaf.split(".", 1)
    return sha, ext  # type: ignore[return-value]


def _extract_expected_ext(path_hint: str) -> IconExtension:
    cleaned = (path_hint or "").strip().lower()
    for ext in ("png", "webp", "svg"):
        if cleaned.endswith(f".{ext}"):
            return ext  # type: ignore[return-value]
    raise PluginIconError(
        "unsupported_icon_extension", "仅支持 .png、.webp 或 .svg 图标文件"
    )


def _validate_raster_bytes(
    raw_bytes: bytes, *, expected_ext: Literal["png", "webp"]
) -> SanitizedPluginIcon:
    if expected_ext == "png":
        if not raw_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
            raise PluginIconError(
                "invalid_png_magic", "PNG 图标魔数校验失败（后缀与实际格式不匹配）"
            )
        expected_format = "PNG"
        detail = "PNG 图标（已通过魔数、结构与 64KiB 上限校验）"
    else:
        if (
            len(raw_bytes) < 12
            or raw_bytes[:4] != b"RIFF"
            or raw_bytes[8:12] != b"WEBP"
        ):
            raise PluginIconError(
                "invalid_webp_magic", "WebP 图标魔数校验失败（后缀与实际格式不匹配）"
            )
        expected_format = "WEBP"
        detail = "WebP 图标（已通过魔数、结构与 64KiB 上限校验）"

    prev_truncated = ImageFile.LOAD_TRUNCATED_IMAGES
    ImageFile.LOAD_TRUNCATED_IMAGES = False
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            if (img.format or "").upper() != expected_format:
                raise PluginIconError(
                    "icon_format_mismatch",
                    f"图标声明为 .{expected_ext}，实际格式为 {img.format!r}",
                )
            width, height = img.size
            if (
                width < 1
                or height < 1
                or width > _MAX_IMAGE_DIMENSION
                or height > _MAX_IMAGE_DIMENSION
            ):
                raise PluginIconError(
                    "icon_dimensions_out_of_bounds",
                    f"图标尺寸 {width}x{height} 超出 1..{_MAX_IMAGE_DIMENSION} 限制",
                )
            img.verify()
        with Image.open(io.BytesIO(raw_bytes)) as img_decode:
            if (img_decode.format or "").upper() != expected_format:
                raise PluginIconError(
                    "icon_format_mismatch",
                    f"图标声明为 .{expected_ext}，实际格式为 {img_decode.format!r}",
                )
            img_decode.load()
    except PluginIconError:
        raise
    except Exception as exc:
        raise PluginIconError(
            "corrupt_raster_icon", f"{expected_format} 图标数据损坏或结构无效：{exc}"
        ) from None
    finally:
        ImageFile.LOAD_TRUNCATED_IMAGES = prev_truncated

    digest = hashlib.sha256(raw_bytes).hexdigest()
    return SanitizedPluginIcon(
        sha256=digest,
        ext=expected_ext,
        media_type=_EXT_TO_MEDIA_TYPE[expected_ext],
        content=raw_bytes,
        byte_size=len(raw_bytes),
        detail=detail,
    )


@dataclass
class _SvgNode:
    tag: str
    attrs: list[tuple[str, str]]
    children: list[_SvgNode]
    text_parts: list[str]


def _split_expat_name(raw_name: str) -> tuple[str, str]:
    if " " in raw_name:
        ns, local = raw_name.rsplit(" ", 1)
        return ns, local
    return "", raw_name


def _serialize_svg_node(node: _SvgNode, *, is_root: bool = False) -> str:
    attr_chunks: list[str] = []
    if is_root:
        attr_chunks.append(f'xmlns="{_SVG_NAMESPACE}"')
    for key, val in node.attrs:
        attr_chunks.append(f"{key}={xml_quoteattr(val)}")
    attrs_str = (" " + " ".join(attr_chunks)) if attr_chunks else ""
    if node.tag in _SVG_TEXT_ELEMENTS:
        text_val = "".join(node.text_parts).strip()
        if not text_val:
            return f"<{node.tag}{attrs_str}/>"
        return f"<{node.tag}{attrs_str}>{xml_escape(text_val)}</{node.tag}>"
    if not node.children:
        return f"<{node.tag}{attrs_str}/>"
    inner = "".join(_serialize_svg_node(child) for child in node.children)
    return f"<{node.tag}{attrs_str}>{inner}</{node.tag}>"


def _parse_and_sanitize_svg(raw_bytes: bytes) -> tuple[SanitizedPluginIcon, _SvgNode]:
    if b"\x00" in raw_bytes:
        raise PluginIconError("invalid_svg_nul", "SVG 图标包含非法 NUL 字节")
    try:
        raw_text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        raise PluginIconError(
            "invalid_svg_utf8", "SVG 图标不是有效 UTF-8 文本"
        ) from None
    if _SVG_FORBIDDEN_RAW_RE.search(raw_text):
        raise PluginIconError(
            "forbidden_svg_dtd", "SVG 图标禁止声明 DOCTYPE 或 XML 实体"
        )

    stack: list[_SvgNode] = []
    root: _SvgNode | None = None
    element_count = 0

    def _forbid_dtd(*_args: Any) -> None:
        raise PluginIconError("forbidden_svg_dtd", "SVG 图标禁止使用 DTD")

    def _forbid_entity(*_args: Any) -> None:
        raise PluginIconError("forbidden_svg_entity", "SVG 图标禁止声明或引用 XML 实体")

    def _forbid_ext_entity(*_args: Any) -> int:
        raise PluginIconError("forbidden_svg_entity", "SVG 图标禁止引用外部实体")

    def _forbid_pi(*_args: Any) -> None:
        raise PluginIconError("forbidden_svg_pi", "SVG 图标禁止包含 XML 处理指令")

    def _forbid_cdata(*_args: Any) -> None:
        raise PluginIconError("forbidden_svg_cdata", "SVG 图标禁止包含 CDATA 区块")

    def _start_element(raw_name: str, raw_attrs: dict[str, str]) -> None:
        nonlocal root, element_count
        element_count += 1
        if element_count > _SVG_MAX_ELEMENTS:
            raise PluginIconError(
                "svg_too_complex", f"SVG 元素数量超过 {_SVG_MAX_ELEMENTS} 上限"
            )
        if len(stack) >= _SVG_MAX_DEPTH:
            raise PluginIconError(
                "svg_too_deep", f"SVG 嵌套深度超过 {_SVG_MAX_DEPTH} 上限"
            )

        ns, local = _split_expat_name(raw_name)
        if ns not in ("", _SVG_NAMESPACE):
            raise PluginIconError(
                "forbidden_svg_namespace", f"SVG 禁止使用外部命名空间：{ns}"
            )
        if local not in _SVG_ALLOWED_ELEMENTS:
            raise PluginIconError(
                "forbidden_svg_element", f"SVG 禁止使用元素 <{local}>"
            )
        if not stack:
            if root is not None:
                raise PluginIconError("invalid_svg_root", "SVG 只能包含单个根元素")
            if local != "svg":
                raise PluginIconError("invalid_svg_root", "SVG 根元素必须为 <svg>")
        elif local == "svg":
            raise PluginIconError(
                "forbidden_svg_nested_root", "SVG 禁止嵌套 <svg> 元素"
            )

        allowed_attrs = _SVG_ALLOWED_ATTRS_BY_ELEMENT[local]
        cleaned_attrs: list[tuple[str, str]] = []
        for attr_raw_name, attr_value in raw_attrs.items():
            attr_ns, attr_local = _split_expat_name(attr_raw_name)
            if attr_ns:
                raise PluginIconError(
                    "forbidden_svg_attr_namespace",
                    f"SVG 禁止使用命名空间属性：{attr_ns}:{attr_local}",
                )
            lower_attr = attr_local.lower()
            if lower_attr.startswith("on"):
                raise PluginIconError(
                    "forbidden_svg_event_attr",
                    f"SVG 禁止事件处理器属性：{attr_local}",
                )
            if lower_attr == "style":
                raise PluginIconError("forbidden_svg_style_attr", "SVG 禁止 style 属性")
            if lower_attr in {"href", "src", "action", "formaction"}:
                raise PluginIconError(
                    "forbidden_svg_link_attr", f"SVG 禁止外链属性：{attr_local}"
                )
            if attr_local not in allowed_attrs:
                raise PluginIconError(
                    "forbidden_svg_attr",
                    f"SVG 元素 <{local}> 禁止属性：{attr_local}",
                )
            max_len = (
                _SVG_MAX_PATH_ATTR_LENGTH if attr_local == "d" else _SVG_MAX_ATTR_LENGTH
            )
            if len(attr_value) > max_len:
                raise PluginIconError(
                    "svg_attr_too_long", f"SVG 属性 {attr_local} 长度超限"
                )
            if any(
                (ord(ch) < 0x20 and ch not in "\t\n\r") or ord(ch) == 0x7F
                for ch in attr_value
            ):
                raise PluginIconError(
                    "svg_attr_control_char", f"SVG 属性 {attr_local} 包含非法控制字符"
                )
            if _SVG_FORBIDDEN_VALUE_RE.search(attr_value):
                raise PluginIconError(
                    "forbidden_svg_attr_value",
                    f"SVG 属性 {attr_local} 包含禁止的 url() 或外链/脚本引用",
                )
            cleaned_attrs.append((attr_local, attr_value))

        node = _SvgNode(tag=local, attrs=cleaned_attrs, children=[], text_parts=[])
        if stack:
            stack[-1].children.append(node)
        else:
            root = node
        stack.append(node)

    def _end_element(_raw_name: str) -> None:
        if stack:
            stack.pop()

    def _char_data(chunk: str) -> None:
        if not stack:
            if chunk.strip():
                raise PluginIconError("invalid_svg_text", "SVG 根节点外不允许文本内容")
            return
        current = stack[-1]
        if current.tag in _SVG_TEXT_ELEMENTS:
            if (
                sum(len(p) for p in current.text_parts) + len(chunk)
                > _SVG_MAX_TEXT_LENGTH
            ):
                raise PluginIconError("svg_text_too_long", "SVG 文本说明超过长度上限")
            current.text_parts.append(chunk)
        elif chunk.strip():
            raise PluginIconError(
                "forbidden_svg_text", f"SVG 元素 <{current.tag}> 不允许文本内容"
            )

    parser = expat.ParserCreate(namespace_separator=" ")
    parser.buffer_text = True
    parser.StartDoctypeDeclHandler = _forbid_dtd
    parser.EntityDeclHandler = _forbid_entity
    parser.UnparsedEntityDeclHandler = _forbid_entity
    parser.NotationDeclHandler = _forbid_entity
    parser.ExternalEntityRefHandler = _forbid_ext_entity
    parser.ProcessingInstructionHandler = _forbid_pi
    parser.StartCdataSectionHandler = _forbid_cdata
    parser.StartElementHandler = _start_element
    parser.EndElementHandler = _end_element
    parser.CharacterDataHandler = _char_data

    try:
        parser.Parse(raw_bytes, True)
    except PluginIconError:
        raise
    except expat.ExpatError as exc:
        raise PluginIconError("invalid_svg_xml", f"SVG XML 解析失败：{exc}") from None

    if root is None or root.tag != "svg":
        raise PluginIconError("invalid_svg_root", "SVG 图标缺少 <svg> 根元素")

    sanitized_bytes = _serialize_svg_node(root, is_root=True).encode("utf-8")
    if not sanitized_bytes or len(sanitized_bytes) > MAX_PLUGIN_ICON_BYTES:
        raise PluginIconError(
            "sanitized_svg_too_large",
            f"清洗后的 SVG 体积 {len(sanitized_bytes)}B 超过 64KiB 上限",
        )
    digest = hashlib.sha256(sanitized_bytes).hexdigest()
    return (
        SanitizedPluginIcon(
            sha256=digest,
            ext="svg",
            media_type="image/svg+xml",
            content=sanitized_bytes,
            byte_size=len(sanitized_bytes),
            detail="SVG 图标（已通过禁 DTD XML 白名单清洗与 64KiB 上限校验）",
        ),
        root,
    )


def _sanitize_svg_bytes(raw_bytes: bytes) -> SanitizedPluginIcon:
    sanitized, _root = _parse_and_sanitize_svg(raw_bytes)
    return sanitized


def _normalize_svg_paint_token(raw_value: str) -> str | None:
    token = raw_value.strip().lower()
    if not token:
        return None
    if token in _SVG_IGNORED_PAINTS:
        return ""
    if token == "currentcolor":
        return "currentcolor"
    if token in _SVG_NAMED_COLORS:
        return _SVG_NAMED_COLORS[token]
    hex3 = _SVG_HEX3_RE.fullmatch(token)
    if hex3 is not None:
        r, g, b = hex3.group(1)
        return f"#{r}{r}{g}{g}{b}{b}"
    hex4 = _SVG_HEX4_RE.fullmatch(token)
    if hex4 is not None:
        r, g, b, a = hex4.group(1)
        return f"#{r}{r}{g}{g}{b}{b}{a}{a}"
    rgb_match = _SVG_RGB_RE.fullmatch(token)
    if rgb_match is not None:
        channels = [int(part) for part in rgb_match.groups()]
        if all(0 <= ch <= 255 for ch in channels):
            return f"#{channels[0]:02x}{channels[1]:02x}{channels[2]:02x}"
    return token


def is_sanitized_monochrome_svg(svg_bytes: bytes) -> bool:
    """Verify SVG bytes pass strict sanitization and render with at most one paint color."""
    if (
        not isinstance(svg_bytes, (bytes, bytearray))
        or not svg_bytes
        or len(svg_bytes) > MAX_PLUGIN_ICON_BYTES
    ):
        return False
    try:
        _sanitized, root = _parse_and_sanitize_svg(bytes(svg_bytes))
    except PluginIconError:
        return False

    painted_geometry = 0
    distinct_paints: set[str] = set()
    stack: list[tuple[_SvgNode, str, str, str]] = [
        (root, "#000000", "", "currentcolor")
    ]
    while stack:
        node, inherited_fill, inherited_stroke, inherited_color = stack.pop()
        next_fill = inherited_fill
        next_stroke = inherited_stroke
        next_color = inherited_color
        for attr_name, attr_val in node.attrs:
            if attr_name not in _SVG_PAINT_ATTRS:
                continue
            normalized = _normalize_svg_paint_token(attr_val)
            if normalized is None:
                return False
            if attr_name == "color":
                if attr_val.strip().lower() != "inherit" and normalized:
                    next_color = normalized
            elif attr_name == "fill":
                if attr_val.strip().lower() != "inherit":
                    next_fill = normalized
            elif attr_name == "stroke":
                if attr_val.strip().lower() != "inherit":
                    next_stroke = normalized

        if node.tag in _SVG_GEOMETRY_ELEMENTS:
            effective_fill = next_color if next_fill == "currentcolor" else next_fill
            effective_stroke = (
                next_color if next_stroke == "currentcolor" else next_stroke
            )
            if effective_fill or effective_stroke:
                painted_geometry += 1
            if effective_fill:
                distinct_paints.add(effective_fill)
            if effective_stroke:
                distinct_paints.add(effective_stroke)
            if len(distinct_paints) > 1:
                return False

        for child in node.children:
            stack.append((child, next_fill, next_stroke, next_color))

    return painted_geometry >= 1 and len(distinct_paints) == 1


def sanitize_plugin_icon(raw_bytes: bytes, path_hint: str) -> SanitizedPluginIcon:
    """Strictly validate and sanitize a plugin icon (PNG/WebP/SVG, <= 64 KiB)."""
    if not raw_bytes:
        raise PluginIconError("icon_empty", "图标文件为空")
    if len(raw_bytes) > MAX_PLUGIN_ICON_BYTES:
        raise PluginIconError(
            "icon_too_large", f"图标体积 {len(raw_bytes)}B 超过 64KiB 上限"
        )
    expected_ext = _extract_expected_ext(path_hint)
    if expected_ext in ("png", "webp"):
        return _validate_raster_bytes(raw_bytes, expected_ext=expected_ext)
    return _sanitize_svg_bytes(raw_bytes)


def sanitize_plugin_icon_from_untrusted_bytes(raw_bytes: bytes) -> SanitizedPluginIcon:
    """Re-sanitize raw icon bytes without trusting any claimed MIME prefix or extension."""
    if not raw_bytes:
        raise PluginIconError("icon_empty", "存量图标字节为空")
    if len(raw_bytes) > MAX_PLUGIN_ICON_BYTES:
        raise PluginIconError(
            "icon_too_large", f"存量图标体积 {len(raw_bytes)}B 超过 64KiB 上限"
        )
    if raw_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return _validate_raster_bytes(raw_bytes, expected_ext="png")
    if len(raw_bytes) >= 12 and raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
        return _validate_raster_bytes(raw_bytes, expected_ext="webp")
    stripped = raw_bytes.lstrip()
    if stripped.startswith(b"<"):
        return _sanitize_svg_bytes(raw_bytes)
    raise PluginIconError(
        "unsupported_legacy_icon_format", "存量图标既非有效 PNG/WebP 亦非有效 SVG"
    )


def sanitize_plugin_icon_from_data_url(data_url: str) -> SanitizedPluginIcon:
    """Decode a legacy icon_data_url and re-sanitize raw bytes without trusting its prefix."""
    if not isinstance(data_url, str) or not data_url.strip():
        raise PluginIconError("icon_empty", "存量 icon_data_url 为空")
    match = _DATA_URL_RE.fullmatch(data_url.strip())
    if match is None:
        raise PluginIconError(
            "invalid_data_url", "存量 icon_data_url 不是合法的 base64 data URL"
        )
    payload = re.sub(r"\s+", "", match.group("payload"))
    if len(payload) > 96_000:
        raise PluginIconError(
            "icon_too_large", "存量 icon_data_url 超过 64KiB 编码上限"
        )
    try:
        raw_bytes = base64.b64decode(payload.encode("ascii"), validate=True)
    except Exception:
        raise PluginIconError(
            "invalid_base64", "存量 icon_data_url Base64 解码失败"
        ) from None
    return sanitize_plugin_icon_from_untrusted_bytes(raw_bytes)


def read_verified_package_icon(
    package_dir: Path, declared_icon: str | None
) -> tuple[str, bytes] | None:
    """Read a declared package-relative icon safely without following symlinks or exceeding 64 KiB."""
    if declared_icon is None:
        return None
    canonical = validate_plugin_icon_path(declared_icon)
    assert canonical is not None
    resolved_root = package_dir.resolve()
    cursor = package_dir
    for part in canonical.split("/"):
        cursor = cursor / part
        try:
            st = cursor.lstat()
        except OSError as exc:
            raise PluginIconError(
                "icon_missing", f"插件包缺少清单声明的图标文件：{canonical}"
            ) from exc
        if stat.S_ISLNK(st.st_mode):
            raise PluginIconError(
                "icon_symlink_forbidden", f"插件图标路径禁止包含符号链接：{canonical}"
            )
    if not stat.S_ISREG(st.st_mode):
        raise PluginIconError(
            "icon_not_regular_file", f"插件图标必须为普通文件：{canonical}"
        )
    resolved_icon = cursor.resolve()
    if resolved_icon != resolved_root and resolved_root not in resolved_icon.parents:
        raise PluginIconError(
            "icon_path_escape", f"插件图标超出包目录边界：{canonical}"
        )
    if st.st_size < 1 or st.st_size > MAX_PLUGIN_ICON_BYTES:
        raise PluginIconError(
            "icon_too_large",
            f"插件图标体积 {st.st_size}B 超出 1..{MAX_PLUGIN_ICON_BYTES}B 限制：{canonical}",
        )
    with cursor.open("rb") as handle:
        data = handle.read(MAX_PLUGIN_ICON_BYTES + 1)
    if len(data) > MAX_PLUGIN_ICON_BYTES:
        raise PluginIconError(
            "icon_too_large", f"插件图标体积超过 64KiB 上限：{canonical}"
        )
    return canonical, data


class PluginIconStore:
    """PostgreSQL-backed content-addressed store for published sanitized plugin icons."""

    @staticmethod
    async def publish(
        db: AsyncSession | AsyncConnection, icon: SanitizedPluginIcon
    ) -> PublishedPluginIconOut:
        result = await db.execute(
            text(
                "SELECT yoao_settings_v1.put_plugin_icon("
                "CAST(:sha256 AS text), CAST(:ext AS text), "
                "CAST(:media_type AS text), CAST(:content AS bytea))"
            ),
            {
                "sha256": icon.sha256,
                "ext": icon.ext,
                "media_type": icon.media_type,
                "content": icon.content,
            },
        )
        row = result.scalar_one()
        return PublishedPluginIconOut.model_validate(row)

    @staticmethod
    async def get(
        db: AsyncSession | AsyncConnection, sha256: str, ext: str
    ) -> StoredPluginIcon | None:
        if not _SHA256_RE.fullmatch(sha256) or ext not in _EXT_TO_MEDIA_TYPE:
            return None
        result = await db.execute(
            text(
                "SELECT sha256, ext, media_type, content, byte_size "
                "FROM yoao_settings_v1.get_plugin_icon("
                "CAST(:sha256 AS text), CAST(:ext AS text))"
            ),
            {"sha256": sha256, "ext": ext},
        )
        row = result.mappings().first()
        if row is None:
            return None
        return StoredPluginIcon(
            sha256=str(row["sha256"]),
            ext=row["ext"],
            media_type=row["media_type"],
            content=bytes(row["content"]),
            byte_size=int(row["byte_size"]),
        )

    @staticmethod
    async def exists_by_url(
        db: AsyncSession | AsyncConnection, icon_url: str | None
    ) -> bool:
        if icon_url is None:
            return False
        if parse_hosted_plugin_icon_url(icon_url) is None:
            return False
        result = await db.execute(
            text("SELECT yoao_settings_v1.plugin_icon_exists(CAST(:icon_url AS text))"),
            {"icon_url": icon_url},
        )
        return bool(result.scalar_one())

    @staticmethod
    async def delete_if_unreferenced(
        db: AsyncSession | AsyncConnection,
        sha256: str,
        *,
        active_icon_urls: Iterable[str] = (),
    ) -> bool:
        if not _SHA256_RE.fullmatch(sha256):
            return False
        active_list = sorted(
            {
                url
                for url in active_icon_urls
                if isinstance(url, str)
                and parse_hosted_plugin_icon_url(url) is not None
            }
        )
        result = await db.execute(
            text(
                "SELECT yoao_settings_v1.delete_unreferenced_plugin_icon("
                "CAST(:sha256 AS text), CAST(:active_urls AS text[]))"
            ),
            {"sha256": sha256, "active_urls": active_list},
        )
        return bool(result.scalar_one())


async def sanitize_and_publish_icon(
    db: AsyncSession | AsyncConnection, raw_bytes: bytes, path_hint: str
) -> PublishedPluginIconOut:
    sanitized = sanitize_plugin_icon(raw_bytes, path_hint)
    return await PluginIconStore.publish(db, sanitized)


async def publish_verified_package_icon(
    db: AsyncSession | AsyncConnection,
    package_dir: Path,
    declared_icon: str | None,
) -> PublishedPluginIconOut | None:
    loaded = read_verified_package_icon(package_dir, declared_icon)
    if loaded is None:
        return None
    canonical, raw_bytes = loaded
    return await sanitize_and_publish_icon(db, raw_bytes, canonical)


async def migrate_db_legacy_plugin_icons(
    db: AsyncSession | AsyncConnection,
) -> LegacyIconMigrationReport:
    """Idempotently migrate legacy icon_data_url in DB tables to content-addressed icon_url."""
    custom_migrated = 0
    custom_corrupt = 0
    user_theme_migrated = 0
    user_theme_corrupt = 0
    reasons: list[str] = []

    rows = (
        (
            await db.execute(
                text(
                    "SELECT id, catalog_id, icon_data_url, icon_url "
                    "FROM yoao_settings_v1.custom_plugin_catalog_entries "
                    "WHERE icon_data_url IS NOT NULL"
                )
            )
        )
        .mappings()
        .all()
    )

    for row in rows:
        entry_id = row["id"]
        catalog_id = str(row["catalog_id"])
        existing_icon_url = row["icon_url"]
        raw_data_url = row["icon_data_url"]
        target_icon_url = existing_icon_url
        if (
            not target_icon_url
            and isinstance(raw_data_url, str)
            and raw_data_url.strip()
        ):
            try:
                sanitized = sanitize_plugin_icon_from_data_url(raw_data_url)
                published = await PluginIconStore.publish(db, sanitized)
                if not await PluginIconStore.exists_by_url(db, published.icon_url):
                    raise PluginIconError(
                        "icon_publish_unreadable", "新图标写入后校验不可读"
                    )
                target_icon_url = published.icon_url
                custom_migrated += 1
            except PluginIconError as exc:
                custom_corrupt += 1
                msg = f"custom_catalog:{catalog_id}: {exc.code} ({exc.message})"
                reasons.append(msg)
                log.warning(
                    "Legacy custom catalog icon rejected during migration: %s", msg
                )
                target_icon_url = None
        await db.execute(
            text(
                "UPDATE yoao_settings_v1.custom_plugin_catalog_entries "
                "SET icon_url = :icon_url, icon_data_url = NULL "
                "WHERE id = :entry_id"
            ),
            {"icon_url": target_icon_url, "entry_id": entry_id},
        )

    user_rows = (
        (
            await db.execute(
                text(
                    "SELECT user_id, preferences "
                    "FROM public.identity_account_preferences "
                    "WHERE jsonb_typeof(preferences -> 'ui' -> 'custom_url_plugins') = 'array' "
                    "  AND EXISTS ("
                    "    SELECT 1 FROM jsonb_array_elements(preferences -> 'ui' -> 'custom_url_plugins') elem "
                    "    WHERE elem ? 'icon_data_url'"
                    "  )"
                )
            )
        )
        .mappings()
        .all()
    )

    for urow in user_rows:
        user_id = urow["user_id"]
        prefs = dict(urow["preferences"] or {})
        ui = dict(prefs.get("ui") or {})
        raw_plugins = ui.get("custom_url_plugins")
        if not isinstance(raw_plugins, list):
            continue
        changed = False
        updated_plugins: list[Any] = []
        for item in raw_plugins:
            if not isinstance(item, dict) or "icon_data_url" not in item:
                updated_plugins.append(item)
                continue
            cloned = dict(item)
            raw_data_url = cloned.pop("icon_data_url", None)
            existing_url = cloned.get("icon_url")
            changed = True
            if existing_url is not None:
                try:
                    validate_hosted_plugin_icon_url(existing_url)
                except ValueError:
                    existing_url = None
            if (
                existing_url is None
                and isinstance(raw_data_url, str)
                and raw_data_url.strip()
            ):
                plugin_id = str(cloned.get("plugin_id") or "<unknown>")
                try:
                    sanitized = sanitize_plugin_icon_from_data_url(raw_data_url)
                    published = await PluginIconStore.publish(db, sanitized)
                    if not await PluginIconStore.exists_by_url(db, published.icon_url):
                        raise PluginIconError(
                            "icon_publish_unreadable", "新图标写入后校验不可读"
                        )
                    cloned["icon_url"] = published.icon_url
                    user_theme_migrated += 1
                except PluginIconError as exc:
                    user_theme_corrupt += 1
                    msg = (
                        f"user_theme:{user_id}:{plugin_id}: {exc.code} ({exc.message})"
                    )
                    reasons.append(msg)
                    log.warning(
                        "Legacy user theme icon rejected during migration: %s", msg
                    )
                    cloned["icon_url"] = None
            else:
                cloned["icon_url"] = existing_url
            updated_plugins.append(cloned)
        if changed:
            ui["custom_url_plugins"] = updated_plugins
            prefs["ui"] = ui
            await db.execute(
                text(
                    "UPDATE public.identity_account_preferences "
                    "SET preferences = CAST(:prefs AS jsonb) "
                    "WHERE user_id = :user_id"
                ),
                {"prefs": json.dumps(prefs, ensure_ascii=False), "user_id": user_id},
            )

    return LegacyIconMigrationReport(
        custom_catalog_migrated=custom_migrated,
        custom_catalog_corrupt=custom_corrupt,
        user_theme_migrated=user_theme_migrated,
        user_theme_corrupt=user_theme_corrupt,
        corrupt_reasons=tuple(reasons),
    )


async def migrate_official_catalog_snapshot_icons(
    db: AsyncSession | AsyncConnection,
    snapshot_path: Path,
) -> tuple[int, int, tuple[str, ...]]:
    """Migrate a cached official-catalog.json file from icon_data_url to published icon_url.

    Publishes and verifies every migrated icon in PostgreSQL BEFORE atomically
    replacing the snapshot file.
    """
    if not snapshot_path.is_file() or snapshot_path.is_symlink():
        return 0, 0, ()
    try:
        raw_doc = json.loads(snapshot_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return 0, 0, ()
    if not isinstance(raw_doc, dict) or not isinstance(raw_doc.get("items"), list):
        return 0, 0, ()

    items = raw_doc["items"]
    needs_rewrite = any(
        isinstance(item, dict) and "icon_data_url" in item for item in items
    )
    if not needs_rewrite:
        return 0, 0, ()

    migrated = 0
    corrupt = 0
    reasons: list[str] = []
    updated_items: list[Any] = []
    published_urls: list[str] = []

    for item in items:
        if not isinstance(item, dict):
            updated_items.append(item)
            continue
        cloned = dict(item)
        raw_data_url = cloned.pop("icon_data_url", None)
        existing_url = cloned.get("icon_url")
        if (
            existing_url is not None
            and parse_hosted_plugin_icon_url(existing_url) is None
        ):
            existing_url = None
        if (
            existing_url is None
            and isinstance(raw_data_url, str)
            and raw_data_url.strip()
        ):
            cid = str(cloned.get("catalog_id") or "<unknown>")
            try:
                sanitized = sanitize_plugin_icon_from_data_url(raw_data_url)
                published = await PluginIconStore.publish(db, sanitized)
                published_urls.append(published.icon_url)
                cloned["icon_url"] = published.icon_url
                migrated += 1
            except PluginIconError as exc:
                corrupt += 1
                msg = f"official_catalog:{cid}: {exc.code} ({exc.message})"
                reasons.append(msg)
                log.warning(
                    "Legacy official catalog icon rejected during migration: %s", msg
                )
                cloned["icon_url"] = None
        else:
            cloned["icon_url"] = existing_url
        updated_items.append(cloned)

    for url in published_urls:
        if not await PluginIconStore.exists_by_url(db, url):
            raise PluginIconError(
                "icon_publish_unreadable", f"迁移图标不可读，中止切换目录快照：{url}"
            )

    if isinstance(db, AsyncSession):
        await db.commit()

    new_doc = dict(raw_doc)
    new_doc["items"] = updated_items
    payload_text = json.dumps(new_doc, ensure_ascii=False, indent=2)
    tmp_path = snapshot_path.with_name(f".{snapshot_path.name}.migrate.tmp")
    tmp_path.write_text(payload_text, encoding="utf-8")
    try:
        tmp_path.chmod(0o600)
    except OSError:
        pass
    tmp_path.replace(snapshot_path)
    return migrated, corrupt, tuple(reasons)


def resolve_verified_catalog_icon_for_artifact(
    *,
    artifact: str | None = None,
    lockfile_sha256: str | None = None,
    catalog_items: Sequence[Mapping[str, Any]] = (),
) -> str | None:
    """Resolve an icon_url ONLY by exact verified artifact digest or lockfile_sha256, never by plugin_id."""
    if not artifact and not lockfile_sha256:
        return None
    for item in catalog_items:
        icon_url = item.get("icon_url")
        if (
            not isinstance(icon_url, str)
            or parse_hosted_plugin_icon_url(icon_url) is None
        ):
            continue
        if artifact and item.get("artifact") == artifact:
            return icon_url
        if lockfile_sha256:
            if item.get("lockfile_sha256") == lockfile_sha256:
                return icon_url
            for target in item.get("target_artifacts") or ():
                if (
                    isinstance(target, Mapping)
                    and target.get("lockfile_sha256") == lockfile_sha256
                ):
                    return icon_url
    return None


async def resolve_owned_plugin_svg_icons(
    db: AsyncSession | AsyncConnection, extra_params: object
) -> dict[str, str]:
    """Resolve verified monochrome SVG icons owned by one installed plugin artifact."""
    if not isinstance(extra_params, Mapping) or "plugin" not in extra_params:
        return {}
    try:
        installation = PluginInstallation.model_validate(
            thaw_json(extra_params["plugin"])
        )
    except (TypeError, ValueError):
        return {}
    if installation.execution_mode == "direct":
        return {}
    manifest_icon = installation.manifest.icon
    icon_url = installation.icon_url
    if manifest_icon is None or icon_url is None:
        return {}
    if not manifest_icon.lower().endswith(".svg"):
        return {}
    parsed = parse_hosted_plugin_icon_url(icon_url)
    if parsed is None:
        return {}
    sha, ext = parsed
    if ext != "svg":
        return {}
    stored = await PluginIconStore.get(db, sha, "svg")
    if stored is None or not is_sanitized_monochrome_svg(stored.content):
        return {}
    return {manifest_icon: stored.icon_url}
