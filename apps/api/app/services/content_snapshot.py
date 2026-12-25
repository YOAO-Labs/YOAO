"""Bounded request snapshots; the temporary file owns its admission slot."""

import asyncio
import contextvars
import hashlib
import json
import math
import os
import re
import struct
import subprocess
import tempfile
import threading
import time
import warnings
from dataclasses import dataclass, field
from functools import partial

from fastapi import HTTPException
from PIL import Image
from starlette.responses import StreamingResponse
import yaml

from app.services.content_errors import ContentError
from app.services.dataset_source_capabilities import (
    BIN_POINT_LAYOUTS,
    PLAYABLE_VIDEO_CODECS,
    PROCESS_TOTAL_STAGE_BYTES,
    READ_BUDGETS,
    ReadBudget,
)

MAX_BYTES = 64 * 1024 * 1024
MAX_PIXELS = 32_000_000
COPY_SECONDS = 10
WAIT_SECONDS = 15
CHUNK_BYTES = 256 * 1024
RESPONSE_SECONDS = 30
_slots = threading.BoundedSemaphore(4)
_MODALITY_SLOTS: dict[str, threading.BoundedSemaphore] = {
    "image": _slots,
    "point_cloud": threading.BoundedSemaphore(
        READ_BUDGETS["point_cloud"].concurrency_slots
    ),
    "video": threading.BoundedSemaphore(READ_BUDGETS["video"].concurrency_slots),
    "calib": threading.BoundedSemaphore(READ_BUDGETS["calib"].concurrency_slots),
}


class _StageQuota:
    """Process-wide bounded temporary-stage disk accounting; released on close."""

    def __init__(self, limit_bytes: int):
        self._limit = limit_bytes
        self._used = 0
        self._lock = threading.Lock()

    @property
    def used_bytes(self) -> int:
        with self._lock:
            return self._used

    def reserve(self, delta: int) -> None:
        if delta <= 0:
            return
        with self._lock:
            if self._used + delta > self._limit:
                raise ContentError("snapshot_capacity_exceeded", 429)
            self._used += delta

    def release(self, amount: int) -> None:
        if amount <= 0:
            return
        with self._lock:
            self._used = max(0, self._used - amount)


_stage_quota = _StageQuota(PROCESS_TOTAL_STAGE_BYTES)
IMAGE_RESPONSES = {
    200: {
        "description": "Verified full image snapshot",
        "content": {
            media: {"schema": {"type": "string", "format": "binary"}}
            for media in ("image/png", "image/jpeg", "image/webp")
        },
    }
}
VERIFIED_IMAGE_RESPONSES = {
    **IMAGE_RESPONSES,
    206: {
        "description": "Single byte range from a fully verified Agent image snapshot",
        "content": IMAGE_RESPONSES[200]["content"],
        "headers": {
            "Content-Range": {"schema": {"type": "string"}},
            "Accept-Ranges": {"schema": {"type": "string", "const": "bytes"}},
        },
    },
    416: {"description": "Unsupported or unsatisfiable image range"},
}


@dataclass
class Snapshot:
    file: object
    sha256: str
    size: int
    observation: dict
    media_type: str
    width: int | None
    height: int | None
    inspection_error: str | None = None
    file_type: str = "image"
    duration_seconds: float | None = None
    fps: float | None = None
    codec: str | None = None
    container: str | None = None
    point_cloud_format: str | None = None
    point_count: int | None = None
    point_fields: list[str] | None = None
    calib_format: str | None = None
    _closed: bool = False
    _lock: object = field(default_factory=threading.Lock)
    _cleanup: object = field(default=None, repr=False)
    _range_supported: bool = field(default=False, repr=False)
    _slot: object = field(default=None, repr=False)
    _slot_released: bool = field(default=False, repr=False)
    _reserved_bytes: int = field(default=0, repr=False)
    _response_seconds: int = field(default=RESPONSE_SECONDS, repr=False)

    @property
    def supports_ranges(self):
        return (
            self._range_supported or getattr(self, "_agent_receipt", None) is not None
        )

    def release_slot(self):
        """Release the active I/O concurrency slot once bytes are staged for long-lived readers."""
        with self._lock:
            if self._closed or self._slot_released or self._cleanup is not None:
                return
            self._slot_released = True
            slot = self._slot or _slots
            slot.release()

    def close(self):
        with self._lock:
            if not self._closed:
                self._closed = True
                if self._cleanup is not None:
                    try:
                        self._cleanup()
                    finally:
                        if self._reserved_bytes:
                            _stage_quota.release(self._reserved_bytes)
                            self._reserved_bytes = 0
                    return
                try:
                    self.file.close()
                finally:
                    if self._reserved_bytes:
                        _stage_quota.release(self._reserved_bytes)
                        self._reserved_bytes = 0
                    if not self._slot_released:
                        self._slot_released = True
                        slot = self._slot or _slots
                        slot.release()

    def public(self):
        data: dict = {
            "sha256": self.sha256,
            "size_bytes": self.size,
            "media_type": self.media_type,
            "file_type": self.file_type,
            "width": self.width,
            "height": self.height,
        }
        if self.duration_seconds is not None:
            data["duration_seconds"] = self.duration_seconds
        if self.fps is not None:
            data["fps"] = self.fps
        if self.codec is not None:
            data["codec"] = self.codec
        if self.container is not None:
            data["container"] = self.container
        if self.point_cloud_format is not None:
            data["point_cloud_format"] = self.point_cloud_format
        if self.point_count is not None:
            data["point_count"] = self.point_count
        if self.point_fields is not None:
            data["point_fields"] = list(self.point_fields)
        if self.calib_format is not None:
            data["calib_format"] = self.calib_format
        return data


def _inspect_image(temporary, check, inspect_quality=False):
    """Inspect bytes in place; file and admission ownership stay with the caller."""
    check()
    temporary.seek(0)
    media_type, width, height, inspection_error = (
        "application/octet-stream",
        0,
        0,
        None,
    )
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(temporary) as image:
                if (
                    image.format not in {"JPEG", "PNG", "WEBP"}
                    or getattr(image, "n_frames", 1) != 1
                ):
                    raise ContentError("image_format_unsupported", 415)
                width, height = image.size
                if width * height > MAX_PIXELS:
                    raise ContentError("image_pixel_budget_exceeded", 413)
                media_type = Image.MIME[image.format]
                from app.services.storage import storage_service

                width, height = storage_service._logical_image_dimensions(image)
                image.load()
    except ContentError as exc:
        if not inspect_quality:
            raise
        inspection_error = exc.code
    except (Image.DecompressionBombError, Image.DecompressionBombWarning):
        if not inspect_quality:
            raise ContentError("invalid_image", 415) from None
        inspection_error = "image_pixel_budget_exceeded"
    except (OSError, ValueError):
        if not inspect_quality:
            raise ContentError("invalid_image", 415) from None
        inspection_error = "invalid_image"
    check()
    temporary.seek(0)
    return media_type, width, height, inspection_error


def _parse_ratio(raw: str | None) -> float | None:
    if not raw or not isinstance(raw, str):
        return None
    if "/" in raw:
        num_s, _, den_s = raw.partition("/")
        try:
            num, den = float(num_s), float(den_s)
        except ValueError:
            return None
        if den <= 0 or not math.isfinite(num / den):
            return None
        return round(num / den, 4)
    try:
        val = float(raw)
    except ValueError:
        return None
    return round(val, 4) if math.isfinite(val) and val > 0 else None


def _inspect_video(temporary, check, stop=None, filename: str | None = None):
    """Validate a verified temporary video file via bounded ffprobe; reap subprocess on cancel."""
    from types import SimpleNamespace
    from app.services.media_process import (
        resolve_media_tool,
        verified_media_input,
    )

    check()
    temporary.flush()
    temporary.seek(0, os.SEEK_END)
    stage_size = temporary.tell()
    temporary.seek(0)
    if stage_size <= 0:
        raise ContentError("invalid_video", 415)

    stage_view = SimpleNamespace(file=temporary, size=stage_size)
    proc = None
    try:
        with verified_media_input(stage_view, stop=stop) as media_input:
            ffprobe_bin = resolve_media_tool("ffprobe")
            popen_kwargs: dict = {
                "stdout": subprocess.PIPE,
                "stderr": subprocess.PIPE,
            }
            if media_input.pass_fds:
                popen_kwargs["pass_fds"] = media_input.pass_fds
            proc = subprocess.Popen(
                [
                    ffprobe_bin,
                    "-protocol_whitelist",
                    "file",
                    "-v",
                    "error",
                    "-print_format",
                    "json",
                    "-show_format",
                    "-show_streams",
                    str(media_input.path),
                ],
                **popen_kwargs,
            )
            stdout_chunks: list[bytes] = []
            stderr_chunks: list[bytes] = []
            try:
                while True:
                    check()
                    try:
                        out, err = proc.communicate(timeout=0.2)
                        stdout_chunks.append(out)
                        stderr_chunks.append(err)
                        break
                    except subprocess.TimeoutExpired:
                        if stop is not None and stop.is_set():
                            raise ContentError("content_read_timeout", 504)
                        continue
            finally:
                if proc is not None and proc.poll() is None:
                    proc.kill()
                    proc.wait()
                if proc is not None:
                    for stream in (proc.stdout, proc.stderr):
                        if stream is not None:
                            try:
                                stream.close()
                            except OSError:
                                pass
        if proc.returncode != 0:
            raise ContentError("invalid_video", 415)
        try:
            payload = json.loads(b"".join(stdout_chunks).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise ContentError("video_probe_failed", 415) from None
        streams = payload.get("streams") or []
        video_stream = next(
            (
                s
                for s in streams
                if isinstance(s, dict) and s.get("codec_type") == "video"
            ),
            None,
        )
        if video_stream is None:
            raise ContentError("invalid_video", 415)
        codec = str(video_stream.get("codec_name") or "").lower()
        fmt = payload.get("format") or {}
        format_names = {
            part.strip().lower()
            for part in str(fmt.get("format_name") or "").split(",")
            if part.strip()
        }
        ext_hint = os.path.splitext(filename)[1].lower() if filename else ""
        ext_container_pref = {
            ".mp4": "mp4",
            ".mov": "mov",
            ".mkv": "matroska",
            ".webm": "webm",
            ".avi": "avi",
        }.get(ext_hint)
        if ext_container_pref and ext_container_pref in format_names:
            matched_container = ext_container_pref
        else:
            preferred_order = ("mp4", "mov", "webm", "matroska", "avi")
            matched_container = next(
                (name for name in preferred_order if name in format_names),
                None,
            )
        if matched_container is None:
            raise ContentError("video_format_unsupported", 415)
        if codec not in PLAYABLE_VIDEO_CODECS:
            raise ContentError("video_codec_unsupported", 415)
        width = video_stream.get("width")
        height = video_stream.get("height")
        if (
            not isinstance(width, int)
            or not isinstance(height, int)
            or width <= 0
            or height <= 0
        ):
            raise ContentError("invalid_video", 415)
        raw_duration = fmt.get("duration") or video_stream.get("duration")
        duration = None
        if raw_duration is not None:
            try:
                parsed = float(raw_duration)
                if math.isfinite(parsed) and parsed >= 0:
                    duration = round(parsed, 4)
            except (TypeError, ValueError):
                duration = None
        fps = _parse_ratio(video_stream.get("avg_frame_rate")) or _parse_ratio(
            video_stream.get("r_frame_rate")
        )
        mime_map = {
            "mp4": "video/mp4",
            "mov": "video/quicktime",
            "matroska": "video/x-matroska",
            "webm": "video/webm",
            "avi": "video/x-msvideo",
        }
        temporary.seek(0)
        return {
            "file_type": "video",
            "media_type": mime_map.get(matched_container, "video/mp4"),
            "width": width,
            "height": height,
            "duration_seconds": duration,
            "fps": fps,
            "codec": codec,
            "container": matched_container,
        }
    except ValueError as exc:
        code = str(exc)
        if code == "media_input_stage_quota_exceeded":
            raise ContentError("snapshot_capacity_exceeded", 429) from None
        if code == "media_input_stage_cancelled":
            raise ContentError("content_read_timeout", 504) from None
        raise ContentError("invalid_video", 415) from None
    except FileNotFoundError:
        raise ContentError("video_probe_failed", 503) from None


def _inspect_pcd(temporary, total_size: int):
    temporary.seek(0)
    header: dict[str, list[str]] = {}
    data_offset = 0
    while True:
        line = temporary.readline(4096)
        if not line:
            raise ContentError("invalid_point_cloud", 415)
        data_offset += len(line)
        if data_offset > 65536:
            raise ContentError("invalid_point_cloud", 415)
        try:
            text_line = line.decode("ascii").strip()
        except UnicodeDecodeError:
            raise ContentError("invalid_point_cloud", 415) from None
        if not text_line or text_line.startswith("#"):
            continue
        parts = text_line.split()
        key = parts[0].upper()
        header[key] = parts[1:]
        if key == "DATA":
            break
    if (
        "FIELDS" not in header
        or "SIZE" not in header
        or "TYPE" not in header
        or "DATA" not in header
    ):
        raise ContentError("invalid_point_cloud", 415)
    fields = header["FIELDS"]
    try:
        sizes = [int(v) for v in header["SIZE"]]
        counts = [int(v) for v in header.get("COUNT", ["1"] * len(fields))]
        width = int(header["WIDTH"][0]) if "WIDTH" in header else 0
        height = int(header["HEIGHT"][0]) if "HEIGHT" in header else 1
        points = int(header["POINTS"][0]) if "POINTS" in header else width * height
    except (ValueError, IndexError):
        raise ContentError("invalid_point_cloud", 415) from None
    if (
        len(fields) != len(sizes)
        or len(fields) != len(counts)
        or len(fields) != len(header["TYPE"])
        or points <= 0
        or any(s <= 0 or c <= 0 for s, c in zip(sizes, counts))
    ):
        raise ContentError("invalid_point_cloud", 415)
    mode = header["DATA"][0].lower() if header["DATA"] else ""
    if mode not in {"ascii", "binary", "binary_compressed"}:
        raise ContentError("point_cloud_format_unsupported", 415)
    stride = sum(s * c for s, c in zip(sizes, counts))
    remaining = total_size - data_offset
    if mode == "binary" and remaining != points * stride:
        raise ContentError("invalid_point_cloud", 415)
    if mode in {"ascii", "binary_compressed"} and remaining <= 0:
        raise ContentError("invalid_point_cloud", 415)
    temporary.seek(0)
    return {
        "file_type": "point_cloud",
        "media_type": "application/octet-stream",
        "width": None,
        "height": None,
        "point_cloud_format": "pcd",
        "point_count": points,
        "point_fields": fields,
    }


_PLY_TYPE_SIZES = {
    "char": 1,
    "uchar": 1,
    "int8": 1,
    "uint8": 1,
    "short": 2,
    "ushort": 2,
    "int16": 2,
    "uint16": 2,
    "int": 4,
    "uint": 4,
    "int32": 4,
    "uint32": 4,
    "float": 4,
    "float32": 4,
    "double": 8,
    "float64": 8,
}


def _inspect_ply(temporary, total_size: int):
    temporary.seek(0)
    magic = temporary.readline(64).strip()
    if magic != b"ply":
        raise ContentError("invalid_point_cloud", 415)
    data_offset = temporary.tell()
    fmt = None
    vertex_count = None
    in_vertex = False
    vertex_fields: list[str] = []
    vertex_stride = 0
    has_other_elements = False
    while True:
        line = temporary.readline(4096)
        if not line:
            raise ContentError("invalid_point_cloud", 415)
        data_offset = temporary.tell()
        if data_offset > 65536:
            raise ContentError("invalid_point_cloud", 415)
        try:
            text_line = line.decode("ascii").strip()
        except UnicodeDecodeError:
            raise ContentError("invalid_point_cloud", 415) from None
        if not text_line or text_line.startswith("comment"):
            continue
        if text_line == "end_header":
            break
        parts = text_line.split()
        if parts[0] == "format" and len(parts) >= 2:
            fmt = parts[1]
        elif parts[0] == "element" and len(parts) >= 3:
            if parts[1] == "vertex":
                in_vertex = True
                try:
                    vertex_count = int(parts[2])
                except ValueError:
                    raise ContentError("invalid_point_cloud", 415) from None
            else:
                in_vertex = False
                has_other_elements = True
        elif parts[0] == "property" and in_vertex:
            if len(parts) >= 3 and parts[1] != "list":
                psize = _PLY_TYPE_SIZES.get(parts[1])
                if psize is None:
                    raise ContentError("invalid_point_cloud", 415)
                vertex_stride += psize
                vertex_fields.append(parts[2])
    if (
        fmt not in {"ascii", "binary_little_endian", "binary_big_endian"}
        or vertex_count is None
        or vertex_count <= 0
        or not vertex_fields
    ):
        raise ContentError("invalid_point_cloud", 415)
    remaining = total_size - data_offset
    if (
        fmt != "ascii"
        and not has_other_elements
        and remaining != vertex_count * vertex_stride
    ):
        raise ContentError("invalid_point_cloud", 415)
    if remaining <= 0:
        raise ContentError("invalid_point_cloud", 415)
    temporary.seek(0)
    return {
        "file_type": "point_cloud",
        "media_type": "application/octet-stream",
        "width": None,
        "height": None,
        "point_cloud_format": "ply",
        "point_count": vertex_count,
        "point_fields": vertex_fields,
    }


def _inspect_las_or_laz(temporary, total_size: int, ext: str):
    temporary.seek(0)
    header = temporary.read(227)
    if len(header) < 227 or header[:4] != b"LASF":
        raise ContentError("invalid_point_cloud", 415)
    ver_major, ver_minor = header[24], header[25]
    if ver_major != 1 or ver_minor not in {0, 1, 2, 3, 4}:
        raise ContentError("point_cloud_format_unsupported", 415)
    header_size = struct.unpack_from("<H", header, 94)[0]
    offset_to_points = struct.unpack_from("<I", header, 96)[0]
    raw_point_format = header[104]
    is_compressed = bool(raw_point_format & 0x80)
    point_format = raw_point_format & 0x3F
    record_length = struct.unpack_from("<H", header, 105)[0]
    legacy_count = struct.unpack_from("<I", header, 107)[0]
    point_count = legacy_count
    if ver_minor == 4 and header_size >= 375 and total_size >= 375:
        temporary.seek(247)
        ext_count = struct.unpack("<Q", temporary.read(8))[0]
        if ext_count > 0:
            point_count = ext_count
    if (
        header_size < 227
        or offset_to_points < header_size
        or offset_to_points > total_size
        or record_length == 0
        or point_count <= 0
        or point_format > 10
    ):
        raise ContentError("invalid_point_cloud", 415)
    if ext == ".laz" and not is_compressed:
        raise ContentError("invalid_point_cloud", 415)
    if ext == ".las" and is_compressed:
        raise ContentError("invalid_point_cloud", 415)
    if (
        not is_compressed
        and offset_to_points + point_count * record_length > total_size
    ):
        raise ContentError("invalid_point_cloud", 415)
    temporary.seek(0)
    return {
        "file_type": "point_cloud",
        "media_type": "application/octet-stream",
        "width": None,
        "height": None,
        "point_cloud_format": "laz" if is_compressed else "las",
        "point_count": int(point_count),
        "point_fields": ["x", "y", "z"],
    }


def _inspect_bin_point_cloud(
    total_size: int, *, bin_layout: str | None, axis_convention: str | None
):
    """BIN files are not self-describing: require explicit layout and axis convention."""
    if not bin_layout or not axis_convention:
        raise ContentError("point_cloud_layout_required", 422)
    spec = BIN_POINT_LAYOUTS.get(bin_layout)
    if spec is None:
        raise ContentError("point_cloud_format_unsupported", 415)
    stride, fields = spec
    if total_size <= 0 or total_size % stride != 0:
        raise ContentError("invalid_point_cloud", 415)
    return {
        "file_type": "point_cloud",
        "media_type": "application/octet-stream",
        "width": None,
        "height": None,
        "point_cloud_format": "bin",
        "bin_layout": bin_layout,
        "point_count": total_size // stride,
        "point_fields": list(fields),
    }


def _inspect_point_cloud(
    temporary,
    total_size: int,
    check,
    *,
    filename: str | None = None,
    bin_layout: str | None = None,
    axis_convention: str | None = None,
):
    check()
    temporary.seek(0)
    prefix = temporary.read(16)
    temporary.seek(0)
    ext = ""
    if filename:
        lower = filename.rsplit("/", 1)[-1].lower()
        dot = lower.rfind(".")
        if dot > 0:
            ext = lower[dot:]
    if prefix.startswith(b"ply\n") or prefix.startswith(b"ply\r\n"):
        return _inspect_ply(temporary, total_size)
    if prefix.startswith(b"LASF"):
        return _inspect_las_or_laz(temporary, total_size, ext or ".las")
    if b"VERSION" in prefix or b"# .PCD" in prefix or ext == ".pcd":
        return _inspect_pcd(temporary, total_size)
    if ext == ".ply":
        return _inspect_ply(temporary, total_size)
    if ext in {".las", ".laz"}:
        return _inspect_las_or_laz(temporary, total_size, ext)
    if ext == ".bin":
        return _inspect_bin_point_cloud(
            total_size, bin_layout=bin_layout, axis_convention=axis_convention
        )
    raise ContentError("point_cloud_format_unsupported", 415)


def _inspect_calibration(
    temporary, total_size: int, check, *, filename: str | None = None
):
    check()
    if total_size <= 0 or total_size > READ_BUDGETS["calib"].max_bytes:
        raise ContentError("invalid_calibration", 415)
    temporary.seek(0)
    raw = temporary.read(total_size + 1)
    temporary.seek(0)
    try:
        text_body = raw.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        raise ContentError("invalid_calibration", 415) from None
    ext = ""
    if filename:
        lower = filename.rsplit("/", 1)[-1].lower()
        dot = lower.rfind(".")
        if dot > 0:
            ext = lower[dot:]
    if ext == ".json":
        try:
            parsed = json.loads(text_body)
        except ValueError:
            raise ContentError("invalid_calibration", 415) from None
        if not isinstance(parsed, dict) or not parsed:
            raise ContentError("invalid_calibration", 415)
        fmt, mime = "json", "application/json"
    elif ext in {".yaml", ".yml"}:
        try:
            parsed = yaml.safe_load(text_body)
        except yaml.YAMLError:
            raise ContentError("invalid_calibration", 415) from None
        if not isinstance(parsed, dict) or not parsed:
            raise ContentError("invalid_calibration", 415)
        fmt, mime = "yaml", "application/yaml"
    elif ext == ".txt":
        valid_lines = 0
        for line in text_body.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            if ":" not in stripped:
                raise ContentError("invalid_calibration", 415)
            key, _, values = stripped.partition(":")
            if not key.strip() or not values.strip():
                raise ContentError("invalid_calibration", 415)
            try:
                nums = [float(v) for v in values.split()]
            except ValueError:
                raise ContentError("invalid_calibration", 415) from None
            if not nums or any(not math.isfinite(n) for n in nums):
                raise ContentError("invalid_calibration", 415)
            valid_lines += 1
        if valid_lines == 0:
            raise ContentError("invalid_calibration", 415)
        fmt, mime = "txt", "text/plain"
    else:
        raise ContentError("invalid_calibration", 415)
    return {
        "file_type": "calib",
        "media_type": mime,
        "width": None,
        "height": None,
        "calib_format": fmt,
    }


def _inspect_by_modality(
    temporary,
    total_size: int,
    check,
    *,
    modality: str = "image",
    inspect_quality: bool = False,
    filename: str | None = None,
    bin_layout: str | None = None,
    axis_convention: str | None = None,
    stop=None,
) -> dict:
    if modality == "image":
        media_type, width, height, inspection_error = _inspect_image(
            temporary, check, inspect_quality
        )
        return {
            "file_type": "image",
            "media_type": media_type,
            "width": width,
            "height": height,
            "inspection_error": inspection_error,
        }
    if modality == "video":
        return _inspect_video(temporary, check, stop=stop, filename=filename)
    if modality == "point_cloud":
        return _inspect_point_cloud(
            temporary,
            total_size,
            check,
            filename=filename,
            bin_layout=bin_layout,
            axis_convention=axis_convention,
        )
    if modality == "calib":
        return _inspect_calibration(temporary, total_size, check, filename=filename)
    raise ContentError("dataset_modality_mismatch", 415)


def _capture(
    factory,
    expected_sha256,
    stop,
    inspect_quality=False,
    *,
    budget: ReadBudget | None = None,
    modality: str = "image",
    filename: str | None = None,
    bin_layout: str | None = None,
    axis_convention: str | None = None,
    slot=None,
    on_chunk=None,
):
    effective_budget = budget or READ_BUDGETS["image"]
    max_bytes = effective_budget.max_bytes
    copy_seconds = effective_budget.copy_seconds
    active_slot = slot or _slots
    temporary = None
    transferred = False
    reserved = 0
    try:
        temporary = tempfile.TemporaryFile(mode="w+b", prefix="content-")
        digest, size = hashlib.sha256(), 0
        deadline = time.monotonic() + copy_seconds

        def check():
            if stop.is_set() or time.monotonic() > deadline:
                raise ContentError("content_read_timeout", 504)

        with factory() as (body, observation):
            obs_size = observation.get("size", 0)
            if obs_size > max_bytes:
                raise ContentError("content_too_large", 413)
            if obs_size > 0:
                _stage_quota.reserve(obs_size)
                reserved = obs_size
            while True:
                check()
                chunk = body.read(CHUNK_BYTES)
                if not chunk:
                    break
                size += len(chunk)
                if size > max_bytes:
                    raise ContentError("content_too_large", 413)
                if size > reserved:
                    delta = size - reserved
                    _stage_quota.reserve(delta)
                    reserved += delta
                temporary.write(chunk)
                digest.update(chunk)
                if on_chunk is not None:
                    on_chunk(size)
            if size != observation["size"]:
                raise ContentError("source_changed")
        check()
        sha256 = digest.hexdigest()
        if expected_sha256 and expected_sha256 != sha256:
            raise ContentError("content_mismatch")
        meta = _inspect_by_modality(
            temporary,
            size,
            check,
            modality=modality,
            inspect_quality=inspect_quality,
            filename=filename,
            bin_layout=bin_layout,
            axis_convention=axis_convention,
            stop=stop,
        )
        result = Snapshot(
            temporary,
            sha256,
            size,
            observation,
            meta["media_type"],
            meta.get("width"),
            meta.get("height"),
            inspection_error=meta.get("inspection_error"),
            file_type=meta["file_type"],
            duration_seconds=meta.get("duration_seconds"),
            fps=meta.get("fps"),
            codec=meta.get("codec"),
            container=meta.get("container"),
            point_cloud_format=meta.get("point_cloud_format"),
            point_count=meta.get("point_count"),
            point_fields=meta.get("point_fields"),
            calib_format=meta.get("calib_format"),
            _slot=active_slot,
            _reserved_bytes=reserved,
            _response_seconds=effective_budget.response_seconds,
        )
        transferred = True
        return result
    finally:
        if not transferred:
            try:
                if temporary is not None:
                    temporary.close()
            finally:
                if reserved:
                    _stage_quota.release(reserved)
                active_slot.release()


async def _capture_bounded(
    factory,
    expected_sha256=None,
    *,
    inspect_quality=False,
    budget: ReadBudget | None = None,
    modality: str = "image",
    filename: str | None = None,
    bin_layout: str | None = None,
    axis_convention: str | None = None,
    on_chunk=None,
):
    effective_budget = budget or READ_BUDGETS["image"]
    active_slot = _MODALITY_SLOTS.get(effective_budget.file_kind, _slots)
    if not active_slot.acquire(blocking=False):
        raise ContentError("snapshot_capacity_exceeded", 429)
    stop = threading.Event()
    context = contextvars.copy_context()
    try:
        pending = asyncio.get_running_loop().run_in_executor(
            None,
            context.run,
            partial(
                _capture,
                factory,
                expected_sha256,
                stop,
                inspect_quality,
                budget=effective_budget,
                modality=modality,
                filename=filename,
                bin_layout=bin_layout,
                axis_convention=axis_convention,
                slot=active_slot,
                on_chunk=on_chunk,
            ),
        )
    except BaseException:
        active_slot.release()
        raise
    try:
        return await asyncio.wait_for(
            asyncio.shield(pending), effective_budget.wait_seconds
        )
    except (TimeoutError, asyncio.CancelledError) as exc:
        stop.set()
        cancelled = isinstance(exc, asyncio.CancelledError)
        while not pending.done():
            try:
                await asyncio.shield(pending)
            except asyncio.CancelledError:
                cancelled = True
            except BaseException:
                break
        unsettled = False
        try:
            pending.result().close()
        except BaseException as late:
            unsettled = getattr(late, "storage_operation_unsettled", False)
        error = (
            asyncio.CancelledError()
            if cancelled
            else ContentError("content_read_timeout", 504)
        )
        if unsettled:
            error.storage_operation_unsettled = True
        raise error from None


async def capture_from_location(
    db,
    location_id,
    factory,
    expected_sha256=None,
    *,
    expected_revision=None,
    node_id=None,
    purpose="reference_read",
    inspect_quality=False,
    on_acquired=None,
    budget: ReadBudget | None = None,
    modality: str = "image",
    filename: str | None = None,
    bin_layout: str | None = None,
    axis_convention: str | None = None,
    on_chunk=None,
):
    """Account for physical reads, including cancellation and late cleanup."""
    from app.services import storage_access

    snapshot = None
    try:
        async with await storage_access.acquire(
            db,
            location_id,
            purpose,
            expected_revision=expected_revision,
            node_id=node_id,
        ):
            if on_acquired is not None:
                await on_acquired()
            snapshot = await (
                capture_for_quality(factory, expected_sha256)
                if inspect_quality
                else capture(
                    factory,
                    expected_sha256,
                    budget=budget,
                    modality=modality,
                    filename=filename,
                    bin_layout=bin_layout,
                    axis_convention=axis_convention,
                    on_chunk=on_chunk,
                )
            )
        return snapshot
    except BaseException as exc:
        if snapshot is not None:
            snapshot.close()
        if isinstance(exc, Exception) and getattr(
            exc, "storage_operation_unsettled", False
        ):
            error = ContentError("storage_operation_unsettled", 503)
            error.storage_operation_unsettled = True
            raise error from None
        raise


async def capture(
    factory,
    expected_sha256=None,
    *,
    budget: ReadBudget | None = None,
    modality: str = "image",
    filename: str | None = None,
    bin_layout: str | None = None,
    axis_convention: str | None = None,
    on_chunk=None,
):
    return await _capture_bounded(
        factory,
        expected_sha256,
        budget=budget,
        modality=modality,
        filename=filename,
        bin_layout=bin_layout,
        axis_convention=axis_convention,
        on_chunk=on_chunk,
    )


async def capture_for_quality(factory, expected_sha256):
    """Keep the full-byte proof when bounded image inspection cannot decode it."""
    return await _capture_bounded(factory, expected_sha256, inspect_quality=True)


def _adopt_stage(
    stage,
    stop,
    inspect_quality,
    *,
    budget: ReadBudget | None = None,
    modality: str = "image",
    filename: str | None = None,
    bin_layout: str | None = None,
    axis_convention: str | None = None,
):
    effective_budget = budget or READ_BUDGETS["image"]
    transferred = False
    deadline = time.monotonic() + effective_budget.copy_seconds

    def check():
        if stop.is_set() or time.monotonic() > deadline:
            raise ContentError("content_read_timeout", 504)

    try:
        if (
            type(stage.size) is not int
            or stage.size < 0
            or not isinstance(stage.sha256, str)
            or re.fullmatch(r"[0-9a-f]{64}", stage.sha256) is None
            or not isinstance(stage.observation, dict)
        ):
            raise ContentError("content_mismatch")
        if stage.size > effective_budget.max_bytes:
            raise ContentError("content_too_large", 413)
        if stage.file.seek(0, 2) != stage.size:
            raise ContentError("source_changed")
        meta = _inspect_by_modality(
            stage.file,
            stage.size,
            check,
            modality=modality,
            inspect_quality=inspect_quality,
            filename=filename,
            bin_layout=bin_layout,
            axis_convention=axis_convention,
            stop=stop,
        )
        result = Snapshot(
            stage.file,
            stage.sha256,
            stage.size,
            stage.observation,
            meta["media_type"],
            meta.get("width"),
            meta.get("height"),
            inspection_error=meta.get("inspection_error"),
            file_type=meta["file_type"],
            duration_seconds=meta.get("duration_seconds"),
            fps=meta.get("fps"),
            codec=meta.get("codec"),
            container=meta.get("container"),
            point_cloud_format=meta.get("point_cloud_format"),
            point_count=meta.get("point_count"),
            point_fields=meta.get("point_fields"),
            calib_format=meta.get("calib_format"),
            _cleanup=stage.close,
            _response_seconds=effective_budget.response_seconds,
        )
        transferred = True
        return result
    finally:
        if not transferred:
            stage.close()


async def adopt_stage(
    stage,
    *,
    inspect_quality=False,
    budget: ReadBudget | None = None,
    modality: str = "image",
    filename: str | None = None,
    bin_layout: str | None = None,
    axis_convention: str | None = None,
):
    """Consume one verified binary stage without copying it or claiming an image slot."""
    effective_budget = budget or READ_BUDGETS["image"]
    stop = threading.Event()
    try:
        context = contextvars.copy_context()
        pending = asyncio.get_running_loop().run_in_executor(
            None,
            context.run,
            partial(
                _adopt_stage,
                stage,
                stop,
                inspect_quality,
                budget=effective_budget,
                modality=modality,
                filename=filename,
                bin_layout=bin_layout,
                axis_convention=axis_convention,
            ),
        )
    except BaseException:
        stage.close()
        raise
    try:
        return await asyncio.wait_for(
            asyncio.shield(pending), effective_budget.wait_seconds
        )
    except BaseException as exc:
        stop.set()
        while not pending.done():
            try:
                await asyncio.shield(pending)
            except BaseException:
                continue
        unsettled = False
        try:
            result = pending.result()
        except BaseException as late:
            unsettled = getattr(late, "storage_operation_unsettled", False)
        else:
            try:
                closing = asyncio.get_running_loop().run_in_executor(None, result.close)
                while not closing.done():
                    try:
                        await asyncio.shield(closing)
                    except BaseException:
                        continue
                closing.result()
            except BaseException:
                unsettled = True
        error = (
            ContentError("content_read_timeout", 504)
            if isinstance(exc, TimeoutError)
            else exc
        )
        if unsettled:
            error.storage_operation_unsettled = True
        raise error from None


class SnapshotResponse(StreamingResponse):
    def __init__(self, snapshot, *, range_header=None, if_range=None):
        self.snapshot = snapshot
        etag = f'"sha256:{snapshot.sha256}"'
        try:
            if range_header is not None and not snapshot.supports_ranges:
                raise HTTPException(
                    416, "Range is not supported for verified snapshots"
                )
            from app.services.playback_range import select_range

            try:
                selected = select_range(
                    snapshot.size, etag, range_header=range_header, if_range=if_range
                )
            except HTTPException as exc:
                raise HTTPException(
                    exc.status_code,
                    detail={
                        "code": "content_range_unsatisfiable"
                        if exc.status_code == 416
                        else "content_range_invalid"
                    },
                    headers=exc.headers,
                ) from None
            if (
                range_header is not None
                and (if_range is None or if_range == etag)
                and range_header.partition("=")[0].strip().lower() == "bytes"
                and "," in range_header.partition("=")[2]
            ):
                raise HTTPException(
                    416,
                    detail={"code": "content_range_multiple_unsupported"},
                    headers={"Content-Range": f"bytes */{snapshot.size}"},
                )
        except BaseException:
            snapshot.close()
            raise

        async def chunks():
            await self._io(snapshot.file.seek, selected.start)
            remaining = selected.length
            while remaining:
                chunk = await self._io(snapshot.file.read, min(CHUNK_BYTES, remaining))
                if not chunk:
                    raise ContentError("content_snapshot_truncated")
                remaining -= len(chunk)
                yield chunk

        headers = {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Length": str(selected.length),
            "ETag": etag,
            "X-Content-SHA256": snapshot.sha256,
            "Accept-Ranges": "bytes" if snapshot.supports_ranges else "none",
        }
        if selected.content_range is not None:
            headers["Content-Range"] = selected.content_range
        try:
            super().__init__(
                chunks(),
                status_code=selected.status_code,
                media_type=snapshot.media_type,
                headers=headers,
            )
        except BaseException:
            snapshot.close()
            raise

    async def _io(self, call, *args):
        context = contextvars.copy_context()
        pending = asyncio.get_running_loop().run_in_executor(
            None, context.run, partial(call, *args)
        )
        try:
            return await asyncio.shield(pending)
        except asyncio.CancelledError:
            from app.services.storage_io_settlement import _drain

            await _drain(pending)
            raise

    async def __call__(self, scope, receive, send):
        try:
            async with asyncio.timeout(self.snapshot._response_seconds):
                await super().__call__(scope, receive, send)
        finally:
            self.snapshot.close()
