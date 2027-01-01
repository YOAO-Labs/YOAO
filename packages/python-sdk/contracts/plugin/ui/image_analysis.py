"""Read-only image analysis declaration and bounded 2D numeric heatmap contracts."""

from __future__ import annotations

import base64
from collections.abc import Mapping
import json
import math
import re
import struct
from typing import Any, Literal
import uuid

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    field_validator,
    model_validator,
)

from ..manifest import has_control_chars
from .rpc import validate_canonical_text, validate_plugin_ui_identifier

PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL = "yoao-image-analysis/v1"
PLUGIN_UI_IMAGE_ANALYSIS_OUTPUT_TYPES: tuple[str, ...] = ("heatmap_2d",)
PLUGIN_UI_HEATMAP_COLORMAPS: tuple[str, ...] = (
    "inferno",
    "viridis",
    "turbo",
    "magma",
    "jet",
    "grayscale",
)
PLUGIN_UI_HEATMAP_ENCODINGS: tuple[str, ...] = ("float_list", "float32_le_b64")

PLUGIN_UI_HEATMAP_MAX_WIDTH = 512
PLUGIN_UI_HEATMAP_MAX_HEIGHT = 512
PLUGIN_UI_HEATMAP_MAX_PIXELS = 262_144
PLUGIN_UI_HEATMAP_MAX_PAYLOAD_BYTES = 1_572_864
PLUGIN_UI_IMAGE_ANALYSIS_MAX_TIMEOUT_MS = 30_000
PLUGIN_UI_IMAGE_ANALYSIS_MAX_MODELS = 16
PLUGIN_UI_IMAGE_ANALYSIS_MAX_OPTION_GROUPS = 8
PLUGIN_UI_IMAGE_ANALYSIS_MAX_OPTIONS = 256
PLUGIN_UI_IMAGE_ANALYSIS_MAX_VALUE_ABS = 1_000_000.0

PluginUiImageAnalysisProtocol = Literal["yoao-image-analysis/v1"]
PluginUiImageAnalysisOutputType = Literal["heatmap_2d"]
HeatmapColormap = Literal["inferno", "viridis", "turbo", "magma", "jet", "grayscale"]
HeatmapEncoding = Literal["float_list", "float32_le_b64"]

_MODEL_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$")
_URL_SCHEME_RE = re.compile(
    r"(?:https?|data|file|ftp|ws|wss|javascript|blob|yoao-asset)\s*:", re.IGNORECASE
)


def _check_finite_number(
    value: Any,
    *,
    label: str,
    min_value: float | None = None,
    max_value: float | None = None,
    strictly_positive: bool = False,
) -> float:
    if type(value) not in (int, float):
        raise ValueError(f"{label} must be a finite number")
    num = float(value)
    if not math.isfinite(num):
        raise ValueError(f"{label} must be finite")
    if strictly_positive and num <= 0.0:
        raise ValueError(f"{label} must be > 0")
    if min_value is not None and num < min_value:
        raise ValueError(f"{label} must be >= {min_value}")
    if max_value is not None and num > max_value:
        raise ValueError(f"{label} must be <= {max_value}")
    return num


def _reject_url_text(value: str, *, label: str) -> str:
    if _URL_SCHEME_RE.search(value) is not None or "://" in value:
        raise ValueError(f"{label} must not contain URLs or URI schemes")
    return value


def validate_analysis_model_id(value: str, *, label: str = "model_id") -> str:
    if (
        type(value) is not str
        or not (1 <= len(value) <= 128)
        or has_control_chars(value)
        or _MODEL_ID_RE.fullmatch(value) is None
    ):
        raise ValueError(f"{label} must be a controlled model identifier")
    return _reject_url_text(value, label=label)


class PluginUiImageAnalysisTargetOptionV1(BaseModel):
    """One selectable analysis target value (e.g. class or feature layer)."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    value: StrictStr = Field(min_length=1, max_length=128)
    label: StrictStr = Field(min_length=1, max_length=80)
    description: StrictStr | None = None

    @field_validator("value")
    @classmethod
    def _validate_value(cls, value: str) -> str:
        cleaned = validate_canonical_text(value, max_length=128, label="option.value")
        return _reject_url_text(cleaned, label="option.value")

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str) -> str:
        cleaned = validate_canonical_text(value, max_length=80, label="option.label")
        return _reject_url_text(cleaned, label="option.label")

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = validate_canonical_text(
            value, max_length=160, label="option.description"
        )
        return _reject_url_text(cleaned, label="option.description")


class PluginUiImageAnalysisOptionGroupV1(BaseModel):
    """One group of selectable targets declared by a read-only image analysis model."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    key: StrictStr = Field(min_length=1, max_length=64)
    label: StrictStr = Field(min_length=1, max_length=64)
    required: StrictBool = True
    default: StrictStr | None = None
    options: list[PluginUiImageAnalysisTargetOptionV1] = Field(
        min_length=1, max_length=PLUGIN_UI_IMAGE_ANALYSIS_MAX_OPTIONS
    )

    @field_validator("key")
    @classmethod
    def _validate_key(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="target_groups[].key")

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str) -> str:
        cleaned = validate_canonical_text(
            value, max_length=64, label="target_groups[].label"
        )
        return _reject_url_text(cleaned, label="target_groups[].label")

    @model_validator(mode="after")
    def _validate_options_and_default(self) -> PluginUiImageAnalysisOptionGroupV1:
        values = [opt.value for opt in self.options]
        if len(values) != len(set(values)):
            raise ValueError(
                f"target_groups[{self.key!r}].options contains duplicate values"
            )
        if self.default is not None and self.default not in values:
            raise ValueError(
                f"target_groups[{self.key!r}].default {self.default!r} must exist in options"
            )
        return self


class PluginUiImageAnalysisModelSpecV1(BaseModel):
    """Analysis model declaration exposed to the host and sandbox without media access."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    model_id: StrictStr = Field(min_length=1, max_length=128)
    display_name: StrictStr | None = None
    output_types: list[PluginUiImageAnalysisOutputType] = Field(
        default_factory=lambda: ["heatmap_2d"], min_length=1, max_length=4
    )
    target_groups: list[PluginUiImageAnalysisOptionGroupV1] = Field(
        default_factory=list, max_length=PLUGIN_UI_IMAGE_ANALYSIS_MAX_OPTION_GROUPS
    )
    supported_colormaps: list[HeatmapColormap] = Field(
        default_factory=lambda: list(PLUGIN_UI_HEATMAP_COLORMAPS),
        min_length=1,
        max_length=len(PLUGIN_UI_HEATMAP_COLORMAPS),
    )
    default_colormap: HeatmapColormap = "inferno"
    default_opacity: float = 0.55

    @field_validator("model_id")
    @classmethod
    def _validate_model_id(cls, value: str) -> str:
        return validate_analysis_model_id(value, label="models[].model_id")

    @field_validator("display_name")
    @classmethod
    def _validate_display_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = validate_canonical_text(
            value, max_length=80, label="models[].display_name"
        )
        return _reject_url_text(cleaned, label="models[].display_name")

    @field_validator("output_types")
    @classmethod
    def _validate_output_types(
        cls, value: list[PluginUiImageAnalysisOutputType]
    ) -> list[PluginUiImageAnalysisOutputType]:
        if len(value) != len(set(value)):
            raise ValueError("models[].output_types must not contain duplicates")
        return value

    @field_validator("supported_colormaps")
    @classmethod
    def _validate_colormaps(cls, value: list[HeatmapColormap]) -> list[HeatmapColormap]:
        if len(value) != len(set(value)):
            raise ValueError("models[].supported_colormaps must not contain duplicates")
        return value

    @field_validator("default_opacity", mode="before")
    @classmethod
    def _validate_opacity(cls, value: Any) -> float:
        return _check_finite_number(
            value, label="models[].default_opacity", min_value=0.0, max_value=1.0
        )

    @model_validator(mode="after")
    def _validate_model_consistency(self) -> PluginUiImageAnalysisModelSpecV1:
        keys = [group.key for group in self.target_groups]
        if len(keys) != len(set(keys)):
            raise ValueError(
                f"models[{self.model_id!r}].target_groups keys must be unique"
            )
        if self.default_colormap not in self.supported_colormaps:
            raise ValueError(
                f"models[{self.model_id!r}].default_colormap must be listed in supported_colormaps"
            )
        return self


class PluginUiImageAnalysisSpecV1(BaseModel):
    """Panel-level declaration for controlled read-only image analysis and 2D heatmaps."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    protocol: PluginUiImageAnalysisProtocol = PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL
    method: StrictStr = Field(min_length=1, max_length=64)
    output_types: list[PluginUiImageAnalysisOutputType] = Field(
        default_factory=lambda: ["heatmap_2d"], min_length=1, max_length=4
    )
    models: list[PluginUiImageAnalysisModelSpecV1] = Field(
        min_length=1, max_length=PLUGIN_UI_IMAGE_ANALYSIS_MAX_MODELS
    )

    @field_validator("method")
    @classmethod
    def _validate_method(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="image_analysis.method")

    @field_validator("output_types")
    @classmethod
    def _validate_output_types(
        cls, value: list[PluginUiImageAnalysisOutputType]
    ) -> list[PluginUiImageAnalysisOutputType]:
        if len(value) != len(set(value)):
            raise ValueError("image_analysis.output_types must not contain duplicates")
        return value

    @model_validator(mode="after")
    def _validate_models(self) -> PluginUiImageAnalysisSpecV1:
        ids = [model.model_id for model in self.models]
        if len(ids) != len(set(ids)):
            raise ValueError("image_analysis.models model_id values must be unique")
        declared_outputs = set(self.output_types)
        for model in self.models:
            if not set(model.output_types).issubset(declared_outputs):
                raise ValueError(
                    f"image_analysis.models[{model.model_id!r}].output_types must be declared in image_analysis.output_types"
                )
        return self


class HeatmapCropBoxV1(BaseModel):
    """Cropped region in original image pixel coordinates [0, source_width] x [0, source_height]."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    x: float
    y: float
    width: float
    height: float

    @field_validator("x", "y", mode="before")
    @classmethod
    def _validate_origin(cls, value: Any) -> float:
        return _check_finite_number(value, label="transform.crop origin", min_value=0.0)

    @field_validator("width", "height", mode="before")
    @classmethod
    def _validate_extent(cls, value: Any) -> float:
        return _check_finite_number(
            value, label="transform.crop extent", strictly_positive=True
        )


class HeatmapPaddingV1(BaseModel):
    """Letterbox / border padding in model input tensor pixel coordinates."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    left: float = 0.0
    top: float = 0.0
    right: float = 0.0
    bottom: float = 0.0

    @field_validator("left", "top", "right", "bottom", mode="before")
    @classmethod
    def _validate_pad(cls, value: Any) -> float:
        return _check_finite_number(value, label="transform.pad", min_value=0.0)


class HeatmapCoordinateTransformV1(BaseModel):
    """Explicit scale, crop, and padding mapping from model input coordinates back to original image pixels."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    source_width: StrictInt = Field(ge=1, le=65_536)
    source_height: StrictInt = Field(ge=1, le=65_536)
    input_width: StrictInt = Field(ge=1, le=16_384)
    input_height: StrictInt = Field(ge=1, le=16_384)
    scale_x: float
    scale_y: float
    crop: HeatmapCropBoxV1 | None = None
    pad: HeatmapPaddingV1 | None = None

    @field_validator("scale_x", "scale_y", mode="before")
    @classmethod
    def _validate_scale(cls, value: Any) -> float:
        return _check_finite_number(
            value,
            label="transform.scale",
            strictly_positive=True,
            max_value=1024.0,
        )

    @model_validator(mode="after")
    def _validate_geometry(self) -> HeatmapCoordinateTransformV1:
        crop = self.crop or HeatmapCropBoxV1(
            x=0.0,
            y=0.0,
            width=float(self.source_width),
            height=float(self.source_height),
        )
        pad = self.pad or HeatmapPaddingV1()
        if not crop.x < crop.x + crop.width <= self.source_width:
            raise ValueError("transform.crop exceeds source_width")
        if not crop.y < crop.y + crop.height <= self.source_height:
            raise ValueError("transform.crop exceeds source_height")
        content_w = self.input_width - pad.left - pad.right
        content_h = self.input_height - pad.top - pad.bottom
        if content_w <= 0.0:
            raise ValueError("transform.pad horizontal padding exceeds input_width")
        if content_h <= 0.0:
            raise ValueError("transform.pad vertical padding exceeds input_height")
        rounding_tolerance = 0.5 + 1e-9
        if abs(crop.width * self.scale_x - content_w) > rounding_tolerance:
            raise ValueError(
                "transform.scale_x is inconsistent with crop.width, input_width, and pad"
            )
        if abs(crop.height * self.scale_y - content_h) > rounding_tolerance:
            raise ValueError(
                "transform.scale_y is inconsistent with crop.height, input_height, and pad"
            )
        return self


class Heatmap2DStatsV1(BaseModel):
    """Safe scalar summary statistics derived by the host from a validated heatmap."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    min: float
    max: float
    mean: float
    nonzero_fraction: float

    @field_validator("min", "max", "mean", mode="before")
    @classmethod
    def _validate_stat(cls, value: Any) -> float:
        return _check_finite_number(value, label="heatmap.stats")

    @field_validator("nonzero_fraction", mode="before")
    @classmethod
    def _validate_nonzero(cls, value: Any) -> float:
        return _check_finite_number(
            value,
            label="heatmap.stats.nonzero_fraction",
            min_value=0.0,
            max_value=1.0,
        )


class Heatmap2DDataV1(BaseModel):
    """Bounded single-channel numeric 2D heatmap with explicit coordinate transform."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    width: StrictInt = Field(ge=1, le=PLUGIN_UI_HEATMAP_MAX_WIDTH)
    height: StrictInt = Field(ge=1, le=PLUGIN_UI_HEATMAP_MAX_HEIGHT)
    encoding: HeatmapEncoding = "float_list"
    values: list[float] | None = None
    values_b64: StrictStr | None = None
    value_range: tuple[float, float] = (0.0, 1.0)
    transform: HeatmapCoordinateTransformV1

    @field_validator("value_range", mode="before")
    @classmethod
    def _validate_value_range(cls, value: Any) -> tuple[float, float]:
        if not isinstance(value, (list, tuple)) or len(value) != 2:
            raise ValueError("heatmap.value_range must be a [min, max] pair")
        lo = _check_finite_number(
            value[0],
            label="heatmap.value_range[0]",
            min_value=-PLUGIN_UI_IMAGE_ANALYSIS_MAX_VALUE_ABS,
            max_value=PLUGIN_UI_IMAGE_ANALYSIS_MAX_VALUE_ABS,
        )
        hi = _check_finite_number(
            value[1],
            label="heatmap.value_range[1]",
            min_value=-PLUGIN_UI_IMAGE_ANALYSIS_MAX_VALUE_ABS,
            max_value=PLUGIN_UI_IMAGE_ANALYSIS_MAX_VALUE_ABS,
        )
        if lo > hi:
            raise ValueError("heatmap.value_range[0] must be <= heatmap.value_range[1]")
        return (lo, hi)

    @field_validator("values", mode="before")
    @classmethod
    def _validate_raw_values(cls, value: Any) -> list[float] | None:
        if value is None:
            return None
        if not isinstance(value, list):
            raise ValueError("heatmap.values must be a list of finite numbers")
        if len(value) > PLUGIN_UI_HEATMAP_MAX_PIXELS:
            raise ValueError(
                f"heatmap.values exceeds maximum pixel count {PLUGIN_UI_HEATMAP_MAX_PIXELS}"
            )
        out: list[float] = []
        for idx, item in enumerate(value):
            if type(item) not in (int, float):
                raise ValueError(f"heatmap.values[{idx}] must be a number")
            num = float(item)
            if not math.isfinite(num):
                raise ValueError(f"heatmap.values[{idx}] must be finite")
            out.append(num)
        return out

    def decode_values(self) -> tuple[float, ...]:
        """Decode and validate all single-channel numeric values in row-major order."""
        expected = self.width * self.height
        if self.encoding == "float_list":
            if self.values is None or len(self.values) != expected:
                raise ValueError("heatmap.values length does not match width * height")
            return tuple(self.values)
        if self.values_b64 is None:
            raise ValueError("heatmap.values_b64 is required for float32_le_b64")
        try:
            raw = base64.b64decode(self.values_b64.encode("ascii"), validate=True)
        except Exception as exc:
            raise ValueError("heatmap.values_b64 is not valid base64") from exc
        if len(raw) != expected * 4:
            raise ValueError(
                "heatmap.values_b64 decoded byte length does not match width * height * 4"
            )
        return struct.unpack(f"<{expected}f", raw)

    def compute_stats(self) -> Heatmap2DStatsV1:
        """Compute bounded scalar summary statistics over decoded values."""
        vals = self.decode_values()
        lo, hi = vals[0], vals[0]
        total = 0.0
        nonzero = 0
        for v in vals:
            if v < lo:
                lo = v
            if v > hi:
                hi = v
            total += v
            if v != 0.0:
                nonzero += 1
        count = len(vals)
        return Heatmap2DStatsV1(
            min=round(lo, 6),
            max=round(hi, 6),
            mean=round(total / count, 6),
            nonzero_fraction=round(nonzero / count, 6),
        )

    @model_validator(mode="after")
    def _validate_payload_and_bounds(self) -> Heatmap2DDataV1:
        pixel_count = self.width * self.height
        if pixel_count > PLUGIN_UI_HEATMAP_MAX_PIXELS:
            raise ValueError(
                f"heatmap dimensions exceed maximum pixel count {PLUGIN_UI_HEATMAP_MAX_PIXELS}"
            )
        if self.encoding == "float_list":
            if self.values is None or self.values_b64 is not None:
                raise ValueError(
                    "float_list encoding requires values and forbids values_b64"
                )
        else:
            if self.values_b64 is None or self.values is not None:
                raise ValueError(
                    "float32_le_b64 encoding requires values_b64 and forbids values"
                )
            if len(self.values_b64) > PLUGIN_UI_HEATMAP_MAX_PAYLOAD_BYTES:
                raise ValueError("heatmap.values_b64 exceeds maximum payload bytes")
        vals = self.decode_values()
        lo_bound = self.value_range[0] - 1e-5
        hi_bound = self.value_range[1] + 1e-5
        for idx, v in enumerate(vals):
            if not math.isfinite(v):
                raise ValueError(f"heatmap pixel[{idx}] is non-finite")
            if v < lo_bound or v > hi_bound:
                raise ValueError(
                    f"heatmap pixel[{idx}]={v} is outside value_range {self.value_range}"
                )
        return self


class PluginImageAnalysisResultV1(BaseModel):
    """Plugin backend response contract for yoao-image-analysis/v1."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    protocol: PluginUiImageAnalysisProtocol = PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL
    task_id: StrictStr = Field(min_length=1, max_length=64)
    image_version: StrictStr = Field(min_length=1, max_length=128)
    model_id: StrictStr = Field(min_length=1, max_length=128)
    output_type: PluginUiImageAnalysisOutputType = "heatmap_2d"
    target: dict[StrictStr, StrictStr] = Field(default_factory=dict)
    heatmap: Heatmap2DDataV1
    summary: StrictStr | None = None

    @field_validator("task_id")
    @classmethod
    def _validate_task_id(cls, value: str) -> str:
        try:
            parsed = uuid.UUID(value)
        except ValueError as exc:
            raise ValueError("result.task_id must be a valid UUID") from exc
        if str(parsed) != value:
            raise ValueError("result.task_id must be canonical lowercase UUID")
        return value

    @field_validator("image_version")
    @classmethod
    def _validate_image_version(cls, value: str) -> str:
        cleaned = validate_canonical_text(
            value, max_length=128, label="result.image_version"
        )
        return _reject_url_text(cleaned, label="result.image_version")

    @field_validator("model_id")
    @classmethod
    def _validate_model_id(cls, value: str) -> str:
        return validate_analysis_model_id(value, label="result.model_id")

    @field_validator("target")
    @classmethod
    def _validate_target(cls, value: dict[str, str]) -> dict[str, str]:
        if len(value) > PLUGIN_UI_IMAGE_ANALYSIS_MAX_OPTION_GROUPS:
            raise ValueError("result.target exceeds maximum option group count")
        cleaned: dict[str, str] = {}
        for k, v in value.items():
            ck = validate_plugin_ui_identifier(k, label="result.target key")
            cv = validate_canonical_text(v, max_length=128, label=f"result.target.{ck}")
            cleaned[ck] = _reject_url_text(cv, label=f"result.target.{ck}")
        return cleaned

    @field_validator("summary")
    @classmethod
    def _validate_summary(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = validate_canonical_text(
            value, max_length=240, label="result.summary", allow_multiline=True
        )
        return _reject_url_text(cleaned, label="result.summary")


def validate_image_analysis_target(
    raw_target: Mapping[str, Any] | None,
    model_spec: PluginUiImageAnalysisModelSpecV1,
) -> dict[str, str]:
    """Validate requested target selections against the declared model target_groups."""
    if raw_target is None:
        raw_target = {}
    if not isinstance(raw_target, Mapping):
        raise ValueError("target must be an object")
    groups = {group.key: group for group in model_spec.target_groups}
    extra = sorted(set(raw_target) - set(groups))
    if extra:
        raise ValueError(f"undeclared analysis target keys: {extra}")
    resolved: dict[str, str] = {}
    for key, group in groups.items():
        if key in raw_target:
            val = raw_target[key]
            if type(val) is not str:
                raise ValueError(f"target.{key} must be a string")
        elif group.default is not None:
            val = group.default
        elif group.required:
            raise ValueError(f"target.{key} is required")
        else:
            continue
        allowed = {opt.value for opt in group.options}
        if val not in allowed:
            raise ValueError(f"target.{key}={val!r} is not an allowed option")
        resolved[key] = val
    return resolved


def validate_plugin_image_analysis_result(
    raw: Any,
    *,
    expected_task_id: str,
    expected_image_version: str,
    expected_width: int,
    expected_height: int,
    expected_model_id: str,
    expected_target: Mapping[str, str],
) -> PluginImageAnalysisResultV1:
    """Validate a plugin image analysis payload and verify task, image, model, and target binding."""
    result = PluginImageAnalysisResultV1.model_validate(raw)
    if result.task_id != expected_task_id:
        raise ValueError("analysis result task_id does not match requested task")
    if result.image_version != expected_image_version:
        raise ValueError("analysis result image_version does not match verified image")
    if result.model_id != expected_model_id:
        raise ValueError("analysis result model_id does not match requested model")
    if dict(result.target) != dict(expected_target):
        raise ValueError("analysis result target does not match requested target")
    if (
        result.heatmap.transform.source_width != expected_width
        or result.heatmap.transform.source_height != expected_height
    ):
        raise ValueError(
            "analysis result transform source dimensions do not match verified image"
        )
    return result


def parse_plugin_image_analysis_result_bytes(
    raw_bytes: bytes,
    *,
    expected_task_id: str,
    expected_image_version: str,
    expected_width: int,
    expected_height: int,
    expected_model_id: str,
    expected_target: Mapping[str, str],
    max_bytes: int = PLUGIN_UI_HEATMAP_MAX_PAYLOAD_BYTES,
) -> PluginImageAnalysisResultV1:
    """Strictly parse and validate bounded JSON bytes returned by a plugin backend."""
    if len(raw_bytes) > max_bytes:
        raise ValueError(f"image analysis response exceeds {max_bytes} bytes")
    try:
        parsed = json.loads(
            raw_bytes.decode("utf-8"),
            parse_constant=lambda c: (_ for _ in ()).throw(
                ValueError(f"non-finite JSON constant: {c}")
            ),
        )
    except (UnicodeDecodeError, ValueError) as exc:
        raise ValueError(f"invalid image analysis JSON: {exc}") from exc
    return validate_plugin_image_analysis_result(
        parsed,
        expected_task_id=expected_task_id,
        expected_image_version=expected_image_version,
        expected_width=expected_width,
        expected_height=expected_height,
        expected_model_id=expected_model_id,
        expected_target=expected_target,
    )


__all__ = [
    "Heatmap2DDataV1",
    "Heatmap2DStatsV1",
    "HeatmapColormap",
    "HeatmapCoordinateTransformV1",
    "HeatmapCropBoxV1",
    "HeatmapEncoding",
    "HeatmapPaddingV1",
    "PLUGIN_UI_HEATMAP_COLORMAPS",
    "PLUGIN_UI_HEATMAP_ENCODINGS",
    "PLUGIN_UI_HEATMAP_MAX_HEIGHT",
    "PLUGIN_UI_HEATMAP_MAX_PAYLOAD_BYTES",
    "PLUGIN_UI_HEATMAP_MAX_PIXELS",
    "PLUGIN_UI_HEATMAP_MAX_WIDTH",
    "PLUGIN_UI_IMAGE_ANALYSIS_MAX_MODELS",
    "PLUGIN_UI_IMAGE_ANALYSIS_MAX_OPTION_GROUPS",
    "PLUGIN_UI_IMAGE_ANALYSIS_MAX_OPTIONS",
    "PLUGIN_UI_IMAGE_ANALYSIS_MAX_TIMEOUT_MS",
    "PLUGIN_UI_IMAGE_ANALYSIS_MAX_VALUE_ABS",
    "PLUGIN_UI_IMAGE_ANALYSIS_OUTPUT_TYPES",
    "PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL",
    "PluginImageAnalysisResultV1",
    "PluginUiImageAnalysisModelSpecV1",
    "PluginUiImageAnalysisOptionGroupV1",
    "PluginUiImageAnalysisOutputType",
    "PluginUiImageAnalysisProtocol",
    "PluginUiImageAnalysisSpecV1",
    "PluginUiImageAnalysisTargetOptionV1",
    "parse_plugin_image_analysis_result_bytes",
    "validate_analysis_model_id",
    "validate_image_analysis_target",
    "validate_plugin_image_analysis_result",
]
