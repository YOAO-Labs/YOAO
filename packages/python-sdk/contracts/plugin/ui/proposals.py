"""ProposalBundleV1 contract models and strict validation for PR-U6b plugin proposals."""

from __future__ import annotations

from collections.abc import Mapping
import json
import math
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictFloat,
    StrictInt,
    StrictStr,
    TypeAdapter,
    field_validator,
    model_validator,
)

from .rpc import (
    PLUGIN_UI_MAX_PAYLOAD_BYTES,
    PLUGIN_UI_PROPOSAL_MAX_CANDIDATES,
    PLUGIN_UI_PROPOSAL_MAX_POLYGON_POINTS,
    PLUGIN_UI_PROPOSAL_PROTOCOL,
    PluginUiProposalProtocol,
    validate_canonical_text,
    validate_json_value_bounds,
    validate_plugin_ui_identifier,
)

_NUMBER = StrictFloat | StrictInt
_COORD_EPS = 1e-6

FORBIDDEN_ATTRIBUTE_PATCH_KEYS: frozenset[str] = frozenset(
    {
        "id",
        "task_id",
        "project_id",
        "user_id",
        "source",
        "annotation_type",
        "tool_unit_id",
        "class_name",
        "label",
        "geometry",
        "confidence",
        "parent_prediction_id",
        "parent_annotation_id",
        "track_id",
        "scene_track_id",
        "video_segment_id",
        "sensor_role",
        "sensor_dataset_item_id",
        "sensor_visibility",
        "temporal_role",
        "is_locked",
        "is_hidden",
        "is_active",
        "was_cancelled",
        "ground_truth",
        "version",
        "z_order",
        "attributes_meta",
        "created_at",
        "updated_at",
    }
)


def _require_unit_coord(value: float | int, *, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{label} must be a finite number")
    out = float(value)
    if not math.isfinite(out) or out < -_COORD_EPS or out > 1.0 + _COORD_EPS:
        raise ValueError(f"{label} must be a finite normalized coordinate in [0, 1]")
    return min(1.0, max(0.0, out))


def _polygon_area(points: list[tuple[float, float]]) -> float:
    area = 0.0
    n = len(points)
    for idx in range(n):
        x1, y1 = points[idx]
        x2, y2 = points[(idx + 1) % n]
        area += x1 * y2 - x2 * y1
    return abs(area) * 0.5


def _validate_attribute_map(
    raw: dict[str, Any], *, label: str, require_non_empty: bool = False
) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError(f"{label} must be an object")
    if require_non_empty and not raw:
        raise ValueError(f"{label} must contain at least one attribute")
    if len(raw) > 64:
        raise ValueError(f"{label} exceeds maximum of 64 attributes")
    cleaned: dict[str, Any] = {}
    for key, value in raw.items():
        if type(key) is not str:
            raise ValueError(f"{label} keys must be strings")
        norm_key = validate_canonical_text(key, max_length=64, label=f"{label} key")
        if norm_key in FORBIDDEN_ATTRIBUTE_PATCH_KEYS or norm_key.startswith("_"):
            raise ValueError(
                f"{label}.{norm_key} targets a forbidden system or geometry field"
            )
        validate_json_value_bounds(
            value, depth=1, max_depth=3, label=f"{label}.{norm_key}"
        )
        cleaned[norm_key] = value
    return cleaned


class ProposalCandidateBboxV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    type: Literal["bbox"]
    x: _NUMBER
    y: _NUMBER
    w: _NUMBER
    h: _NUMBER

    @model_validator(mode="after")
    def _validate_bounds(self) -> ProposalCandidateBboxV1:
        x = _require_unit_coord(self.x, label="geometry.x")
        y = _require_unit_coord(self.y, label="geometry.y")
        w = float(self.w)
        h = float(self.h)
        if not (math.isfinite(w) and math.isfinite(h)):
            raise ValueError("geometry.w and geometry.h must be finite numbers")
        if w <= 0.0 or h <= 0.0 or w > 1.0 + _COORD_EPS or h > 1.0 + _COORD_EPS:
            raise ValueError("geometry.w and geometry.h must be positive within (0, 1]")
        if x + w > 1.0 + _COORD_EPS or y + h > 1.0 + _COORD_EPS:
            raise ValueError("geometry bbox extends outside normalized [0, 1] bounds")
        if w * h <= 0.0:
            raise ValueError("geometry bbox must have positive area")
        return self


class ProposalCandidatePolygonV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    type: Literal["polygon"]
    points: list[list[_NUMBER]] = Field(
        min_length=3, max_length=PLUGIN_UI_PROPOSAL_MAX_POLYGON_POINTS
    )

    @model_validator(mode="after")
    def _validate_polygon(self) -> ProposalCandidatePolygonV1:
        normalized: list[tuple[float, float]] = []
        for idx, pt in enumerate(self.points):
            if len(pt) != 2:
                raise ValueError(f"geometry.points[{idx}] must be [x, y]")
            px = _require_unit_coord(pt[0], label=f"geometry.points[{idx}][0]")
            py = _require_unit_coord(pt[1], label=f"geometry.points[{idx}][1]")
            normalized.append((px, py))
        if _polygon_area(normalized) <= 1e-10:
            raise ValueError("geometry.points must have positive area")
        return self


class ProposalCandidateNativeMaskRefV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    type: Literal["native_mask_ref"]
    candidate_id: StrictStr = Field(min_length=1, max_length=128)
    acceptance_receipt: StrictStr = Field(min_length=16, max_length=512)

    @field_validator("candidate_id")
    @classmethod
    def _validate_candidate_id(cls, value: str) -> str:
        return validate_canonical_text(
            value, max_length=128, label="geometry.candidate_id"
        )

    @field_validator("acceptance_receipt")
    @classmethod
    def _validate_receipt(cls, value: str) -> str:
        return validate_canonical_text(
            value, max_length=512, label="geometry.acceptance_receipt"
        )


ProposalCandidateGeometryV1 = Annotated[
    ProposalCandidateBboxV1
    | ProposalCandidatePolygonV1
    | ProposalCandidateNativeMaskRefV1,
    Field(discriminator="type"),
]


class ProposalCandidateItemV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    id: StrictStr = Field(min_length=1, max_length=64)
    label: StrictStr = Field(min_length=1, max_length=100)
    geometry: ProposalCandidateGeometryV1
    score: _NUMBER | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)
    frame_index: StrictInt | None = Field(default=None, ge=0)
    summary: StrictStr | None = None

    @field_validator("id")
    @classmethod
    def _validate_id(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="candidates[].id")

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str) -> str:
        return validate_canonical_text(
            value, max_length=100, label="candidates[].label"
        )

    @field_validator("score")
    @classmethod
    def _validate_score(cls, value: float | int | None) -> float | int | None:
        if value is None:
            return None
        val = float(value)
        if not math.isfinite(val) or val < 0.0 or val > 1.0:
            raise ValueError("candidates[].score must be a finite number in [0, 1]")
        return value

    @field_validator("attributes")
    @classmethod
    def _validate_attributes(cls, value: dict[str, Any]) -> dict[str, Any]:
        return _validate_attribute_map(value, label="candidates[].attributes")

    @field_validator("summary")
    @classmethod
    def _validate_summary(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(
            value, max_length=160, label="candidates[].summary"
        )


class ProposalBundleProposeCandidatesV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    protocol: PluginUiProposalProtocol = PLUGIN_UI_PROPOSAL_PROTOCOL
    kind: Literal["propose_candidates"]
    request_id: StrictStr = Field(min_length=1, max_length=128)
    source_revision: StrictStr = Field(min_length=1, max_length=256)
    title: StrictStr | None = None
    summary: StrictStr | None = None
    candidates: list[ProposalCandidateItemV1] = Field(
        min_length=1, max_length=PLUGIN_UI_PROPOSAL_MAX_CANDIDATES
    )

    @field_validator("request_id")
    @classmethod
    def _validate_request_id(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=128, label="request_id")

    @field_validator("source_revision")
    @classmethod
    def _validate_source_revision(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=256, label="source_revision")

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=80, label="title")

    @field_validator("summary")
    @classmethod
    def _validate_summary(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=240, label="summary")

    @model_validator(mode="after")
    def _validate_unique_candidate_ids(self) -> ProposalBundleProposeCandidatesV1:
        ids = [item.id for item in self.candidates]
        if len(ids) != len(set(ids)):
            raise ValueError("candidates[].id values must be unique within a bundle")
        return self


class ProposalAttributePatchV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    annotation_id: StrictStr = Field(min_length=1, max_length=128)
    expected_version: StrictInt = Field(ge=1)
    attributes: dict[str, Any]
    reason: StrictStr | None = None

    @field_validator("annotation_id")
    @classmethod
    def _validate_annotation_id(cls, value: str) -> str:
        return validate_canonical_text(
            value, max_length=128, label="patch.annotation_id"
        )

    @field_validator("attributes")
    @classmethod
    def _validate_attributes(cls, value: dict[str, Any]) -> dict[str, Any]:
        return _validate_attribute_map(
            value, label="patch.attributes", require_non_empty=True
        )

    @field_validator("reason")
    @classmethod
    def _validate_reason(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=240, label="patch.reason")


class ProposalBundlePatchSelectedAttributesV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    protocol: PluginUiProposalProtocol = PLUGIN_UI_PROPOSAL_PROTOCOL
    kind: Literal["patch_selected_attributes"]
    request_id: StrictStr = Field(min_length=1, max_length=128)
    source_revision: StrictStr = Field(min_length=1, max_length=256)
    title: StrictStr | None = None
    summary: StrictStr | None = None
    patch: ProposalAttributePatchV1

    @field_validator("request_id")
    @classmethod
    def _validate_request_id(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=128, label="request_id")

    @field_validator("source_revision")
    @classmethod
    def _validate_source_revision(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=256, label="source_revision")

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=80, label="title")

    @field_validator("summary")
    @classmethod
    def _validate_summary(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=240, label="summary")


ProposalBundleV1 = Annotated[
    ProposalBundleProposeCandidatesV1 | ProposalBundlePatchSelectedAttributesV1,
    Field(discriminator="kind"),
]

_PROPOSAL_BUNDLE_ADAPTER: TypeAdapter[ProposalBundleV1] = TypeAdapter(ProposalBundleV1)


def parse_plugin_proposal_bundle_bytes(
    raw_bytes: bytes,
    *,
    expected_request_id: str,
    expected_source_revision: str,
    max_bytes: int = PLUGIN_UI_MAX_PAYLOAD_BYTES,
) -> ProposalBundleV1:
    """Parse and strictly validate a bounded ProposalBundleV1 response payload."""
    if len(raw_bytes) > max_bytes:
        raise ValueError(
            f"proposal bundle payload exceeds maximum size of {max_bytes} bytes"
        )
    try:
        parsed = json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("proposal bundle payload is not valid UTF-8 JSON") from exc
    return validate_plugin_proposal_bundle(
        parsed,
        expected_request_id=expected_request_id,
        expected_source_revision=expected_source_revision,
    )


def validate_plugin_proposal_bundle(
    raw: Any,
    *,
    expected_request_id: str,
    expected_source_revision: str,
) -> ProposalBundleV1:
    if not isinstance(raw, Mapping):
        raise ValueError("proposal bundle must be a JSON object")
    if "candidates" in raw and "patch" in raw:
        raise ValueError("proposal bundle must not mix candidates and patch payloads")
    bundle = _PROPOSAL_BUNDLE_ADAPTER.validate_python(raw)
    if bundle.request_id != expected_request_id:
        raise ValueError(
            "proposal bundle request_id does not match host-issued request_id"
        )
    if bundle.source_revision != expected_source_revision:
        raise ValueError(
            "proposal bundle source_revision does not match host-issued source_revision"
        )
    return bundle


__all__ = [
    "FORBIDDEN_ATTRIBUTE_PATCH_KEYS",
    "ProposalAttributePatchV1",
    "ProposalBundlePatchSelectedAttributesV1",
    "ProposalBundleProposeCandidatesV1",
    "ProposalBundleV1",
    "ProposalCandidateBboxV1",
    "ProposalCandidateGeometryV1",
    "ProposalCandidateItemV1",
    "ProposalCandidateNativeMaskRefV1",
    "ProposalCandidatePolygonV1",
    "parse_plugin_proposal_bundle_bytes",
    "validate_plugin_proposal_bundle",
]
