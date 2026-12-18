from __future__ import annotations

from pathlib import PurePosixPath
from typing import Literal
from uuid import UUID

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    model_validator,
)

MODEL_STATUS_PATH = "/models/status"
MODEL_PREPARE_PATH = "/models/prepare"
MODEL_ASSETS_CAPABILITY = "on_demand_model_prepare"


def _validate_relative_asset_path(raw: str) -> str:
    path = PurePosixPath(raw)
    if (
        "\\" in raw
        or "\x00" in raw
        or "://" in raw
        or path.is_absolute()
        or any(part in {"", ".", ".."} for part in raw.split("/"))
        or str(path) != raw
    ):
        raise ValueError(
            "asset path must be a canonical relative path without URLs or traversal"
        )
    return raw


class ExpectedAssetDigest(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    path: StrictStr = Field(min_length=1, max_length=1024)
    sha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")
    size_bytes: StrictInt = Field(gt=0)

    @model_validator(mode="after")
    def _check_path(self):
        _validate_relative_asset_path(self.path)
        return self


class VerifiedAssetRecord(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    path: StrictStr = Field(min_length=1, max_length=1024)
    sha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")
    size_bytes: StrictInt = Field(gt=0)

    @model_validator(mode="after")
    def _check_path(self):
        _validate_relative_asset_path(self.path)
        return self


class ModelPrepareRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    operation_id: UUID
    model_id: StrictStr = Field(min_length=1, max_length=128)
    variants: dict[StrictStr, StrictStr] = Field(default_factory=dict)
    expected_asset_manifest_sha256: StrictStr = Field(pattern=r"^[0-9a-f]{64}$")
    expected_assets: list[ExpectedAssetDigest] = Field(min_length=1, max_length=64)

    @model_validator(mode="after")
    def _unique_paths(self):
        paths = [asset.path for asset in self.expected_assets]
        if len(paths) != len(set(paths)):
            raise ValueError("duplicate asset path in prepare request")
        return self


class ModelAssetStatusResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    boot_id: StrictStr = Field(min_length=1, max_length=128)
    asset_manifest_sha256: StrictStr | None = Field(
        default=None, pattern=r"^[0-9a-f]{64}$"
    )
    state: Literal["ready", "missing", "preparing", "failed", "external_managed"]
    operation_id: UUID | None = None
    ready_assets: list[VerifiedAssetRecord] = Field(default_factory=list)
    missing_assets: list[StrictStr] = Field(default_factory=list)
    error_code: StrictStr | None = None


class ModelPrepareResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    operation_id: UUID
    boot_id: StrictStr = Field(min_length=1, max_length=128)
    status: Literal["accepted", "preparing", "ready", "failed", "rejected"]
    downloaded_bytes: StrictInt = Field(ge=0)
    cache_hit: StrictBool
    verified_assets: list[VerifiedAssetRecord] = Field(default_factory=list)
    error_code: StrictStr | None = None
    error_message: StrictStr | None = None
