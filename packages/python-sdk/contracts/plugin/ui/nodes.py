"""Closed declarative node types for yoao-ui-view/v1."""

from __future__ import annotations

import math
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictFloat,
    StrictInt,
    StrictStr,
    field_validator,
    model_validator,
)

from ..manifest import has_control_chars
from .actions import PluginUiActionV1
from .rpc import (
    PLUGIN_UI_IDENTIFIER_PATTERN,
    PLUGIN_UI_MAX_INPUT_SCHEMA_DEPTH,
    PluginUiAlertTone,
    PluginUiTone,
    validate_bounded_input_schema,
    validate_canonical_text,
    validate_json_value_bounds,
    validate_plugin_ui_identifier,
)

UiMetricValue = StrictStr | StrictInt | StrictFloat
UiScalarCellValue = StrictStr | StrictInt | StrictFloat | StrictBool | None


class UiMetricItemV1(BaseModel):
    model_config = ConfigDict(
        extra="forbid", frozen=True, strict=True, allow_inf_nan=False
    )

    label: StrictStr = Field(min_length=1, max_length=48)
    value: UiMetricValue
    unit: StrictStr | None = None
    tone: PluginUiTone = "neutral"

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=48, label="metric_item.label")

    @field_validator("value")
    @classmethod
    def _validate_value(cls, value: str | int | float) -> str | int | float:
        if type(value) is str:
            return validate_canonical_text(
                value, max_length=64, label="metric_item.value"
            )
        if type(value) is float and not math.isfinite(value):
            raise ValueError("metric_item.value must be finite")
        return value

    @field_validator("unit")
    @classmethod
    def _validate_unit(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=16, label="metric_item.unit")


class UiMetricRowNodeV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    type: Literal["metric_row"]
    items: list[UiMetricItemV1] = Field(min_length=1, max_length=12)


class UiKvItemV1(BaseModel):
    model_config = ConfigDict(
        extra="forbid", frozen=True, strict=True, allow_inf_nan=False
    )

    key: StrictStr = Field(min_length=1, max_length=64)
    value: StrictStr | StrictInt | StrictFloat | StrictBool
    mono: StrictBool = False
    tone: PluginUiTone = "neutral"

    @field_validator("key")
    @classmethod
    def _validate_key(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=64, label="kv_item.key")

    @field_validator("value")
    @classmethod
    def _validate_value(
        cls, value: str | int | float | bool
    ) -> str | int | float | bool:
        if type(value) is str:
            return validate_canonical_text(value, max_length=256, label="kv_item.value")
        if type(value) is float and not math.isfinite(value):
            raise ValueError("kv_item.value must be finite")
        return value


class UiKvListNodeV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    type: Literal["kv_list"]
    title: StrictStr | None = None
    items: list[UiKvItemV1] = Field(min_length=1, max_length=64)

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=80, label="kv_list.title")


class UiTableColumnV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    key: StrictStr = Field(min_length=1, max_length=64)
    label: StrictStr = Field(min_length=1, max_length=64)
    align: Literal["left", "right", "center"] = "left"
    mono: StrictBool = False

    @field_validator("key")
    @classmethod
    def _validate_key(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=64, label="table.column.key")

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=64, label="table.column.label")


class UiTableRowV1(BaseModel):
    model_config = ConfigDict(
        extra="forbid", frozen=True, strict=True, allow_inf_nan=False
    )

    id: StrictStr = Field(min_length=1, max_length=128)
    cells: dict[StrictStr, UiScalarCellValue]
    action: PluginUiActionV1 | None = None
    tone: PluginUiTone = "neutral"

    @field_validator("id")
    @classmethod
    def _validate_id(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=128, label="table.row.id")

    @field_validator("cells")
    @classmethod
    def _validate_cells(
        cls, value: dict[str, str | int | float | bool | None]
    ) -> dict[str, str | int | float | bool | None]:
        for key, cell in value.items():
            validate_canonical_text(key, max_length=64, label="table.row.cells key")
            if type(cell) is str and (
                len(cell) > 256 or has_control_chars(cell, allow_multiline=False)
            ):
                raise ValueError(
                    f"table.row.cells.{key} must be <= 256 printable chars"
                )
            if type(cell) is float and not math.isfinite(cell):
                raise ValueError(f"table.row.cells.{key} must be finite")
        return value


class UiTableNodeV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    type: Literal["table"]
    title: StrictStr | None = None
    columns: list[UiTableColumnV1] = Field(min_length=1, max_length=12)
    rows: list[UiTableRowV1] = Field(default_factory=list, max_length=200)
    empty_text: StrictStr | None = None

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=80, label="table.title")

    @field_validator("empty_text")
    @classmethod
    def _validate_empty_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=160, label="table.empty_text")

    @model_validator(mode="after")
    def _validate_columns_and_rows(self) -> UiTableNodeV1:
        col_keys = [col.key for col in self.columns]
        if len(col_keys) != len(set(col_keys)):
            raise ValueError("table.columns keys must be unique")
        allowed_keys = set(col_keys)
        row_ids: set[str] = set()
        for row in self.rows:
            if row.id in row_ids:
                raise ValueError(f"duplicate table row id: {row.id!r}")
            row_ids.add(row.id)
            unknown = set(row.cells) - allowed_keys
            if unknown:
                raise ValueError(
                    f"table row {row.id!r} contains undeclared columns: {sorted(unknown)}"
                )
        return self


class UiFormNodeV1(BaseModel):
    model_config = ConfigDict(
        extra="forbid", frozen=True, strict=True, populate_by_name=True
    )

    type: Literal["form"]
    title: StrictStr | None = None
    submit_label: StrictStr = Field(min_length=1, max_length=40)
    method: StrictStr = Field(
        min_length=1, max_length=64, pattern=PLUGIN_UI_IDENTIFIER_PATTERN
    )
    input_schema: dict[str, Any] = Field(alias="schema")
    initial_values: dict[str, Any] = Field(default_factory=dict)

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(value, max_length=80, label="form.title")

    @field_validator("submit_label")
    @classmethod
    def _validate_submit_label(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=40, label="form.submit_label")

    @field_validator("method")
    @classmethod
    def _validate_method(cls, value: str) -> str:
        return validate_plugin_ui_identifier(value, label="form.method")

    @field_validator("input_schema")
    @classmethod
    def _validate_schema(cls, value: dict[str, Any]) -> dict[str, Any]:
        return validate_bounded_input_schema(value, label="form.schema")

    @field_validator("initial_values")
    @classmethod
    def _validate_initial_values(cls, value: dict[str, Any]) -> dict[str, Any]:
        validate_json_value_bounds(
            value,
            depth=1,
            max_depth=PLUGIN_UI_MAX_INPUT_SCHEMA_DEPTH,
            label="form.initial_values",
        )
        return value


class UiActionBarNodeV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    type: Literal["action_bar"]
    actions: list[PluginUiActionV1] = Field(min_length=1, max_length=8)


class UiAlertNodeV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    type: Literal["alert"]
    tone: PluginUiAlertTone = "info"
    title: StrictStr = Field(min_length=1, max_length=80)
    message: StrictStr | None = None

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=80, label="alert.title")

    @field_validator("message")
    @classmethod
    def _validate_message(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(
            value, max_length=500, label="alert.message", allow_multiline=True
        )


class UiMarkdownNodeV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    type: Literal["markdown"]
    content: StrictStr = Field(min_length=1, max_length=8192)

    @field_validator("content")
    @classmethod
    def _validate_content(cls, value: str) -> str:
        if (
            not value
            or not value.strip()
            or len(value) > 8192
            or has_control_chars(value, allow_multiline=True)
        ):
            raise ValueError(
                "markdown.content must be 1..8192 printable characters without control chars"
            )
        return value


class UiSectionNodeV1(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    type: Literal["section"]
    title: StrictStr = Field(min_length=1, max_length=80)
    description: StrictStr | None = None
    collapsible: StrictBool = False
    default_open: StrictBool = True
    children: list[PluginUiNodeV1] = Field(min_length=1, max_length=64)

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str) -> str:
        return validate_canonical_text(value, max_length=80, label="section.title")

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_canonical_text(
            value, max_length=240, label="section.description"
        )


PluginUiNodeV1 = Annotated[
    UiSectionNodeV1
    | UiKvListNodeV1
    | UiTableNodeV1
    | UiMetricRowNodeV1
    | UiFormNodeV1
    | UiActionBarNodeV1
    | UiAlertNodeV1
    | UiMarkdownNodeV1,
    Field(discriminator="type"),
]

UiSectionNodeV1.model_rebuild()


__all__ = [
    "PluginUiNodeV1",
    "UiActionBarNodeV1",
    "UiAlertNodeV1",
    "UiFormNodeV1",
    "UiKvItemV1",
    "UiKvListNodeV1",
    "UiMarkdownNodeV1",
    "UiMetricItemV1",
    "UiMetricRowNodeV1",
    "UiMetricValue",
    "UiScalarCellValue",
    "UiSectionNodeV1",
    "UiTableColumnV1",
    "UiTableNodeV1",
    "UiTableRowV1",
]
