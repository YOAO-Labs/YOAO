"""Super-admin trainer plugin registry resource."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from urllib.parse import quote

from pydantic import BaseModel, ConfigDict, Field

from yoao._http import HttpTransport, _drop_none

TrainerPluginStatus = Literal[
    "registered", "qualified", "enabled", "disabled", "retired"
]
TrainerExecutionMode = Literal["container", "local_process"]
TrainerSourceTier = Literal["official", "third_party"]
TrainerSecurityProfile = Literal["default", "strict"]
TrainerTrialStatus = Literal["queued", "running", "succeeded", "failed", "cancelled"]


class TrainerPluginRecord(BaseModel):
    model_config = ConfigDict(extra="allow")

    id: UUID
    plugin_id: str
    version: str
    extension_point: str = "trainer"
    framework_id: str
    display_name: str
    description: str | None = None
    homepage: str | None = None
    publisher: str | None = None
    license: str | None = None
    source_tier: TrainerSourceTier
    execution_mode: TrainerExecutionMode
    status: TrainerPluginStatus
    revision: int
    protocol_version: str
    artifact: str | None = None
    approved_artifact: dict[str, Any] | None = None
    entrypoint: list[str]
    resource: dict[str, Any] = Field(default_factory=dict)
    capabilities: list[str]
    manifest: dict[str, Any]
    capabilities_snapshot: dict[str, Any]
    capabilities_digest: str
    qualification_report_sha256: str | None = None
    qualification_report: dict[str, Any] | None = None
    qualified_at: datetime | None = None
    enabled_at: datetime | None = None
    disabled_at: datetime | None = None
    retired_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class TrainerTrialJob(BaseModel):
    model_config = ConfigDict(extra="allow")

    id: UUID
    plugin_id: str | None = None
    execution_mode: TrainerExecutionMode
    artifact: str | None = None
    package_path: str | None = None
    artifact_identity: dict[str, Any] | None = None
    source_tier: TrainerSourceTier
    security_profile: TrainerSecurityProfile
    auto_enable: bool
    target_resource_id: str | None = None
    status: TrainerTrialStatus
    phase: str
    cancel_requested: bool = False
    resource_id: str | None = None
    executor_id: str | None = None
    exit_code: int | None = None
    logs: list[str] = Field(default_factory=list)
    trial_evidence: dict[str, Any] | None = None
    qualification_report_sha256: str | None = None
    result_plugin: TrainerPluginRecord | None = None
    error_code: str | None = None
    error_message: str | None = None
    trial_published: Literal[False] = False
    heartbeat_at: datetime | None = None
    started_at: datetime | None = None
    completed_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class TrainerPlugins:
    def __init__(self, http: HttpTransport):
        self._http = http

    def list(
        self,
        *,
        include_retired: bool = False,
        status: TrainerPluginStatus | None = None,
    ) -> list[TrainerPluginRecord]:
        params = _drop_none(
            {
                "include_retired": include_retired if include_retired else None,
                "status": status,
            }
        )
        response = self._http.request(
            "GET",
            "/admin/trainer-plugins",
            params=params or None,
        )
        return [TrainerPluginRecord.model_validate(item) for item in response.json()]

    def get(self, plugin_id: str) -> TrainerPluginRecord:
        plugin_id = quote(plugin_id, safe="")
        response = self._http.request("GET", f"/admin/trainer-plugins/{plugin_id}")
        return TrainerPluginRecord.model_validate(response.json())

    def list_trials(
        self,
        plugin_id: str | None = None,
        limit: int = 20,
    ) -> list[TrainerTrialJob]:
        params = _drop_none({"plugin_id": plugin_id, "limit": limit})
        response = self._http.request(
            "GET",
            "/admin/trainer-plugins/trials",
            params=params or None,
        )
        return [TrainerTrialJob.model_validate(item) for item in response.json()]

    def start_trial(
        self,
        *,
        execution_mode: TrainerExecutionMode = "container",
        image: str | None = None,
        plugin_id: str | None = None,
        catalog_id: str | None = None,
        target_resource_id: str | None = None,
        artifact_digest: str | None = None,
        auto_enable: bool | None = None,
    ) -> TrainerTrialJob:
        payload = _drop_none(
            {
                "execution_mode": execution_mode,
                "image": image,
                "plugin_id": plugin_id,
                "catalog_id": catalog_id,
                "target_resource_id": target_resource_id,
                "artifact_digest": artifact_digest,
                "auto_enable": auto_enable,
            }
        )
        response = self._http.request(
            "POST",
            "/admin/trainer-plugins/trials",
            json=payload,
        )
        return TrainerTrialJob.model_validate(response.json())

    def get_trial(self, trial_id: str | UUID) -> TrainerTrialJob:
        trial_id = quote(str(trial_id), safe="")
        response = self._http.request(
            "GET",
            f"/admin/trainer-plugins/trials/{trial_id}",
        )
        return TrainerTrialJob.model_validate(response.json())

    def cancel_trial(self, trial_id: str | UUID) -> TrainerTrialJob:
        trial_id = quote(str(trial_id), safe="")
        response = self._http.request(
            "POST",
            f"/admin/trainer-plugins/trials/{trial_id}/cancel",
        )
        return TrainerTrialJob.model_validate(response.json())

    def retry_trial(
        self,
        plugin_id: str,
        *,
        target_resource_id: str | None = None,
        artifact_digest: str | None = None,
        auto_enable: bool | None = None,
    ) -> TrainerTrialJob:
        plugin_id = quote(plugin_id, safe="")
        payload = _drop_none(
            {
                "target_resource_id": target_resource_id,
                "artifact_digest": artifact_digest,
                "auto_enable": auto_enable,
            }
        )
        response = self._http.request(
            "POST",
            f"/admin/trainer-plugins/{plugin_id}/trials",
            json=payload,
        )
        return TrainerTrialJob.model_validate(response.json())

    def enable(self, plugin_id: str, *, expected_revision: int) -> TrainerPluginRecord:
        plugin_id = quote(plugin_id, safe="")
        response = self._http.request(
            "POST",
            f"/admin/trainer-plugins/{plugin_id}/enable",
            json={"expected_revision": expected_revision},
        )
        return TrainerPluginRecord.model_validate(response.json())

    def disable(self, plugin_id: str, *, expected_revision: int) -> TrainerPluginRecord:
        plugin_id = quote(plugin_id, safe="")
        response = self._http.request(
            "POST",
            f"/admin/trainer-plugins/{plugin_id}/disable",
            json={"expected_revision": expected_revision},
        )
        return TrainerPluginRecord.model_validate(response.json())

    def retire(self, plugin_id: str, *, expected_revision: int) -> TrainerPluginRecord:
        plugin_id = quote(plugin_id, safe="")
        response = self._http.request(
            "POST",
            f"/admin/trainer-plugins/{plugin_id}/retire",
            json={"expected_revision": expected_revision},
        )
        return TrainerPluginRecord.model_validate(response.json())
