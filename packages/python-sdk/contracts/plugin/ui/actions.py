"""Host-executed read-only actions for yoao-ui-view/v1."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr, field_validator

from .rpc import (
    PLUGIN_UI_IDENTIFIER_PATTERN,
    PLUGIN_UI_MAX_INPUT_SCHEMA_DEPTH,
    validate_canonical_text,
    validate_json_value_bounds,
    validate_plugin_ui_identifier,
)


class UiActionFocusAnnotationV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    kind: Literal["focus_annotation"]
    label: StrictStr = Field(min_length=1, max_length=64)
    annotation_id: StrictStr = Field(min_length=1, max_length=128)
    frame_index: StrictInt | None = Field(default=None, ge=0)

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=64, label="action.label")

    @field_validator("annotation_id")
    @classmethod
    def _validate_annotation_id(cls, value: str) -> str:
        return validate_canonical_text(
            value, max_length=128, label="action.annotation_id"
        )


class UiActionSeekFrameV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    kind: Literal["seek_frame"]
    label: StrictStr = Field(min_length=1, max_length=64)
    frame_index: StrictInt = Field(ge=0)

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=64, label="action.label")


class UiActionInvokeRpcV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    kind: Literal["invoke_rpc"]
    label: StrictStr = Field(min_length=1, max_length=64)
    method: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )
    input: dict[str, Any] = Field(default_factory=dict)
    style: Literal["default", "primary", "ghost"] = "default"

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=64, label="action.label")

    @field_validator("method")
    @classmethod
    def _validate_method(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="action.method")

    @field_validator("input")
    @classmethod
    def _validate_input(cls, value: dict[str, Any]) -> dict[str, Any]:
        validate_json_value_bounds(
            value,
            depth=1,
            max_depth=PLUGIN_UI_MAX_INPUT_SCHEMA_DEPTH,
            label="action.input",
        )
        return value


PluginUiActionV1 = Annotated[
    UiActionFocusAnnotationV1 | UiActionSeekFrameV1 | UiActionInvokeRpcV1,
    Field(discriminator="kind"),
]


__all__ = [
    "PluginUiActionV1",
    "UiActionFocusAnnotationV1",
    "UiActionInvokeRpcV1",
    "UiActionSeekFrameV1",
]
