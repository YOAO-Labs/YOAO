"""Administrator-only plugin installation resource."""

from __future__ import annotations

import base64
from typing import Any
from uuid import UUID

from yoao._http import HttpTransport
from yoao.errors import APIStatusError
from yoao.contracts.inference.plugin import (
    DirectPluginProbeResponse,
    PluginActivateRequest,
    PluginDesiredStateRequest,
    PluginDisableRequest,
    PluginInstallationResponse,
    PreparePluginInstallation,
    PluginInstallationCommand,
    PluginOfflineContainerTermination,
    PluginProcessExit,
    PluginQuiesceRequest,
    PluginQuiesceResponse,
    RegisterDirectPluginRequest,
)
from yoao.contracts.inference.plugin_assets import (
    PluginAssetApprovalState,
    PluginAssetApprovalUpdate,
)


class PluginInstallations:
    def __init__(self, http: HttpTransport):
        self._http = http

    def prepare(self, request: PreparePluginInstallation) -> PluginInstallationResponse:
        try:
            response = self._http.request(
                "POST",
                "/admin/ml-integrations/plugins/installations",
                json=request.model_dump(mode="json"),
            )
        except APIStatusError as exc:
            raise type(exc)(
                exc.status_code,
                "Plugin preparation failed",
                request_id=exc.request_id,
                retry_after=exc.retry_after,
            ) from None
        return PluginInstallationResponse.model_validate(response.json())

    def publish_icon(self, *, path_hint: str, content: bytes) -> dict[str, Any]:
        """Sanitize and publish plugin icon bytes bound to a package/artifact."""
        response = self._http.request(
            "POST",
            "/admin/plugins/icons",
            json={
                "path_hint": path_hint,
                "content_base64": base64.b64encode(content).decode("ascii"),
            },
        )
        return dict(response.json())

    def list(self) -> list[PluginInstallationResponse]:
        response = self._http.request(
            "GET", "/admin/ml-integrations/plugins/installations"
        )
        return [
            PluginInstallationResponse.model_validate(item) for item in response.json()
        ]

    def get(self, installation_id: str | UUID) -> PluginInstallationResponse:
        response = self._http.request(
            "GET", f"/admin/ml-integrations/plugins/installations/{installation_id}"
        )
        return PluginInstallationResponse.model_validate(response.json())

    def asset_approval(self, installation_id: str | UUID) -> PluginAssetApprovalState:
        response = self._http.request(
            "GET",
            f"/admin/ml-integrations/plugins/installations/{installation_id}/assets",
        )
        return PluginAssetApprovalState.model_validate(response.json())

    def set_asset_approval(
        self, installation_id: str | UUID, request: PluginAssetApprovalUpdate
    ) -> PluginAssetApprovalState:
        response = self._http.request(
            "PUT",
            f"/admin/ml-integrations/plugins/installations/{installation_id}/assets",
            json=request.model_dump(mode="json"),
        )
        return PluginAssetApprovalState.model_validate(response.json())

    def register_direct(
        self, request: RegisterDirectPluginRequest
    ) -> PluginInstallationResponse:
        try:
            response = self._http.request(
                "POST",
                "/admin/ml-integrations/plugins/direct",
                json=request.model_dump(mode="json"),
                timeout=300,
            )
        except APIStatusError as exc:
            raise type(exc)(
                exc.status_code,
                "Direct plugin registration failed",
                request_id=exc.request_id,
                retry_after=exc.retry_after,
            ) from None
        return PluginInstallationResponse.model_validate(response.json())

    def probe(self, installation_id: str | UUID) -> DirectPluginProbeResponse:
        response = self._http.request(
            "POST",
            f"/admin/ml-integrations/plugins/installations/{installation_id}/probe",
            timeout=120,
        )
        return DirectPluginProbeResponse.model_validate(response.json())

    def activate(
        self, installation_id: str | UUID, request: PluginActivateRequest
    ) -> PluginInstallationResponse:
        if (
            request.receipt is not None
            and UUID(str(installation_id)) != request.receipt.installation_id
        ):
            raise ValueError("Installation ID must match launch receipt")
        response = self._http.request(
            "POST",
            f"/admin/ml-integrations/plugins/installations/{installation_id}/activate",
            json=request.model_dump(mode="json"),
            timeout=300,
        )
        return PluginInstallationResponse.model_validate(response.json())

    def disable(
        self,
        installation_id: str | UUID,
        expected_revision: int,
        *,
        desired_state: str | None = None,
    ) -> PluginInstallationResponse:
        request = PluginDisableRequest(
            expected_revision=expected_revision,
            desired_state=desired_state,
        )
        payload = (
            request.model_dump(mode="json", exclude_none=True)
            if desired_state is not None
            else {"expected_revision": expected_revision}
        )
        response = self._http.request(
            "POST",
            f"/admin/ml-integrations/plugins/installations/{installation_id}/disable",
            json=payload,
        )
        return PluginInstallationResponse.model_validate(response.json())

    def set_desired_state(
        self,
        installation_id: str | UUID,
        expected_revision: int,
        desired_state: str,
        *,
        expected_intent_revision: int | None = None,
    ) -> PluginInstallationResponse:
        request = PluginDesiredStateRequest(
            expected_revision=expected_revision,
            desired_state=desired_state,
            expected_intent_revision=expected_intent_revision,
        )
        response = self._http.request(
            "POST",
            f"/admin/ml-integrations/plugins/installations/{installation_id}/desired-state",
            json=request.model_dump(mode="json", exclude_none=True),
        )
        return PluginInstallationResponse.model_validate(response.json())

    def retire(
        self, installation_id: str | UUID, expected_revision: int
    ) -> PluginInstallationResponse:
        request = PluginInstallationCommand(expected_revision=expected_revision)
        response = self._http.request(
            "POST",
            f"/admin/ml-integrations/plugins/installations/{installation_id}/retire",
            json=request.model_dump(mode="json"),
        )
        return PluginInstallationResponse.model_validate(response.json())

    def cancel_prepared(
        self, installation_id: str | UUID, expected_revision: int
    ) -> PluginInstallationResponse:
        request = PluginInstallationCommand(expected_revision=expected_revision)
        response = self._http.request(
            "POST",
            f"/admin/ml-integrations/plugins/installations/{installation_id}/cancel-prepared",
            json=request.model_dump(mode="json"),
        )
        return PluginInstallationResponse.model_validate(response.json())

    def quiesce(
        self,
        installation_id: str | UUID,
        expected_revision: int,
        *,
        process_exit: PluginProcessExit | None = None,
        offline_termination: PluginOfflineContainerTermination | None = None,
    ) -> PluginQuiesceResponse:
        request = PluginQuiesceRequest(
            expected_revision=expected_revision,
            process_exit=process_exit,
            offline_termination=offline_termination,
        )
        payload = (
            request.model_dump(mode="json", exclude_none=True)
            if (process_exit is not None or offline_termination is not None)
            else {"expected_revision": expected_revision}
        )
        response = self._http.request(
            "POST",
            f"/admin/ml-integrations/plugins/installations/{installation_id}/quiesce",
            json=payload,
            timeout=300,
        )
        return PluginQuiesceResponse.model_validate(response.json())
