"""Pure-frontend workbench extension manifest contract (extension_point='workbench')."""

from __future__ import annotations

from typing import Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictStr,
    field_validator,
    model_validator,
)

from .assets import validate_plugin_icon_path
from .manifest import (
    EXTENSION_MANIFEST_SCHEMA,
    MAX_MANIFEST_BYTES,
    PLUGIN_ID_PATTERN,
    loads_strict_json,
    validate_display_text,
    validate_plugin_homepage,
    validate_printable_text,
)
from .ui.manifest import PluginUiManifestV1

WORKBENCH_EXTENSION_POINT = "workbench"
WORKBENCH_PROTOCOL_VERSION = "yoao-workbench/v1"
WORKBENCH_CAPABILITIES: tuple[str, ...] = ("workbench_panel",)

WorkbenchCapability = Literal["workbench_panel"]


class WorkbenchExtensionManifestV1(BaseModel):
    """Unified yoao-extension-manifest/v1 contract for pure-frontend workbench plugins."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    manifest_schema: Literal["yoao-extension-manifest/v1"] = EXTENSION_MANIFEST_SCHEMA
    extension_point: Literal["workbench"] = WORKBENCH_EXTENSION_POINT
    plugin_id: StrictStr = Field(
        min_length=1, max_length=128, pattern=PLUGIN_ID_PATTERN
    )
    version: StrictStr = Field(min_length=1, max_length=64)
    display_name: StrictStr | None = None
    description: StrictStr | None = None
    homepage: StrictStr | None = None
    publisher: StrictStr = Field(min_length=1, max_length=128)
    license: StrictStr = Field(min_length=1, max_length=128)
    protocol_version: Literal["yoao-workbench/v1"] = WORKBENCH_PROTOCOL_VERSION
    capabilities: list[WorkbenchCapability] = Field(
        default_factory=lambda: ["workbench_panel"], min_length=1, max_length=4
    )
    ui: PluginUiManifestV1
    icon: StrictStr | None = None

    @field_validator("version")
    @classmethod
    def _validate_version(cls, value: str) -> str:
        return validate_printable_text(value, max_length=64, label="version")

    @field_validator("display_name")
    @classmethod
    def _validate_display_name(cls, value: str | None) -> str | None:
        return validate_display_text(value, max_length=128, label="display_name")

    @field_validator("description")
    @classmethod
    def _validate_description(cls, value: str | None) -> str | None:
        return validate_display_text(value, max_length=512, label="description")

    @field_validator("homepage")
    @classmethod
    def _validate_homepage(cls, value: str | None) -> str | None:
        return validate_plugin_homepage(value)

    @field_validator("publisher")
    @classmethod
    def _validate_publisher(cls, value: str) -> str:
        return validate_printable_text(value, max_length=128, label="publisher")

    @field_validator("license")
    @classmethod
    def _validate_license(cls, value: str) -> str:
        return validate_printable_text(value, max_length=128, label="license")

    @field_validator("icon")
    @classmethod
    def _validate_icon(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_plugin_icon_path(value)

    @field_validator("capabilities")
    @classmethod
    def _validate_capabilities(
        cls, value: list[WorkbenchCapability]
    ) -> list[WorkbenchCapability]:
        if len(value) != len(set(value)):
            raise ValueError("capabilities must not contain duplicates")
        return value

    @model_validator(mode="after")
    def _validate_pure_frontend_ui(self) -> WorkbenchExtensionManifestV1:
        if self.ui.rpc_methods:
            raise ValueError(
                "workbench extension_point plugins are pure-frontend and must not declare ui.rpc_methods"
            )
        for panel in self.ui.panels:
            if panel.renderer != "webview" or panel.sandbox is None:
                raise ValueError(
                    f"workbench panel {panel.id!r} must use renderer='webview' with a sandbox spec"
                )
            if panel.sandbox.data_source != "task_summary":
                raise ValueError(
                    f"workbench panel {panel.id!r} must use sandbox.data_source='task_summary'"
                )
            if (
                panel.methods
                or panel.initial_method is not None
                or panel.proposal_methods
            ):
                raise ValueError(
                    f"workbench panel {panel.id!r} must not declare RPC methods, initial_method, or proposal_methods"
                )
        return self


def parse_workbench_manifest(raw: str | bytes) -> WorkbenchExtensionManifestV1:
    """Strictly parse a pure-frontend workbench extension manifest JSON document."""
    text = raw.decode("utf-8") if isinstance(raw, bytes) else raw
    parsed = loads_strict_json(
        text, max_bytes=MAX_MANIFEST_BYTES, label="workbench manifest"
    )
    if not isinstance(parsed, dict):
        raise ValueError("workbench manifest must be a JSON object")
    return WorkbenchExtensionManifestV1.model_validate(parsed)


__all__ = [
    "WORKBENCH_CAPABILITIES",
    "WORKBENCH_EXTENSION_POINT",
    "WORKBENCH_PROTOCOL_VERSION",
    "WorkbenchCapability",
    "WorkbenchExtensionManifestV1",
    "parse_workbench_manifest",
]
