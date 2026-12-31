"""Tracker presentation is untrusted; only the host produces executable options."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


class TrackerUi(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    label: str = Field(min_length=1, max_length=80)
    description: str | None = Field(default=None, min_length=1, max_length=300)
    correction_label: str | None = Field(default=None, min_length=1, max_length=80)
    correction_priority: int = Field(default=0, ge=0, le=100)

    @field_validator("label", "description", "correction_label")
    @classmethod
    def printable(cls, value: str | None) -> str | None:
        if value is not None and (not value.isprintable() or value != value.strip()):
            raise ValueError("expected printable text without surrounding whitespace")
        return value


class TrackerVariant(BaseModel):
    value: str
    label: str


class TrackerOption(BaseModel):
    model_key: str
    model_id: str
    label: str
    description: str | None
    text_required: bool
    discovery_only: bool
    seed_modes: list[Literal["point", "box"]]
    outputs: list[Literal["bbox", "polygon", "mask"]]
    max_window_frames: int
    correction: Literal["mask", "bbox"] | None
    correction_label: str | None
    correction_priority: int
    variant_title: str | None
    variants: list[TrackerVariant]
    default_variant: str | None
