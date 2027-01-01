"""Credential-owning fixed backend-control operations for the Inference owner."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
import hashlib
import json
import math
import time
from collections.abc import Mapping
from datetime import datetime, timezone
from typing import Any, AsyncContextManager, Protocol
from urllib.parse import urlparse
from uuid import UUID

import httpx
from yoao.contracts.inference.backend_control import (
    BACKEND_CONTROL_PROTOCOL,
    BackendControlFailure,
    BackendControlObservation,
    BackendControlReply,
    BackendControlRequest,
    BackendRequestOnlyEndpoint,
    BackendRequestOnlyProbeFact,
    BackendRequestOnlyProbeRequest,
    BackendSmokeRequest,
    BackendStatsSnapshot,
    BackendStatsSnapshotBinding,
    BackendStatsSnapshotsRequest,
    decode_backend_control_request,
)
from yoao.contracts.inference.backend_endpoint import (
    BackendEndpointBinding,
    BackendEndpointPurpose,
)
from yoao.contracts.inference.execution import thaw_json
from yoao.contracts.inference.plugin import PluginInstallation, plugin_is_active
from yoao.contracts.plugin.ui import (
    PLUGIN_UI_HEATMAP_MAX_PAYLOAD_BYTES,
    PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
    PLUGIN_UI_MAX_PAYLOAD_BYTES,
    PluginUiManifestV1,
    parse_plugin_image_analysis_result_bytes,
    parse_plugin_proposal_bundle_bytes,
    parse_plugin_ui_view_bytes,
    validate_image_analysis_target,
    validate_rpc_input_against_schema,
)

from .backend_control_stats_postgres import (
    BackendControlStatsUnavailable,
    BackendStatsEndpoint,
)
from .backend_endpoint import (
    BackendEndpointManager,
    BackendEndpointSnapshot,
    BackendEndpointUnavailable,
)
from .plugin_credential_crypto import resolve_endpoint_auth_token
from .backend_transport import (
    BackendOptions,
    BackendTransport,
    BackendTransportError,
    DispatchContext,
    ErrorFactory,
    backend_detail,
)
from .host_guard import (
    InferenceAllowlistInvalid,
    InferenceHostDenied,
    build_pinned_http_transport,
    env_trusted_internal_networks,
    is_loopback_url,
    parse_trusted_internal_networks,
    resolve_inference_security_profile,
)
from .input_locators import LocatorRejected, guard_remote_inputs
from .owner_transport import ModelDispatchDenied
from .request_tracking import RequestContext

_HEALTH_META_KEYS = (
    "gpu_info",
    "host",
    "cache",
    "model_version",
    "loaded",
    "idle_unload_seconds",
    "last_request_age_seconds",
    "pool",
    "video_pool",
    "compute",
    "residency",
)
_MANUAL_HEALTH_KEYS = (
    "gpu_info",
    "cache",
    "model_version",
    "loaded",
    "pool",
    "video_pool",
    "residency",
)
_VARIANT_KEYS = ("sam_variant", "dino_variant")
_RELOAD_KEYS = ("sam_variant", "dino_variant", "modality", "task_type")
_SMOKE_RELOAD_RESULT_KEYS = ("sam_variant", "dino_variant", "reloaded")


class BackendStatsData(Protocol):
    async def snapshots(self, request_id: UUID) -> tuple[BackendStatsEndpoint, ...]: ...

    async def readiness(self) -> bool: ...


class BackendControlRequestContextFactory(Protocol):
    def __call__(
        self,
        request: BackendControlRequest,
        opened_endpoint: BackendEndpointSnapshot,
        endpoint_binding: BackendEndpointBinding | None,
    ) -> RequestContext: ...


class BackendControlDispatchContextFactory(Protocol):
    def __call__(
        self,
        request: BackendControlRequest,
        opened_endpoint: BackendEndpointSnapshot,
    ) -> DispatchContext: ...


class UnregisteredSmokeDispatch(Protocol):
    def __call__(self, url: str, operation: str) -> AsyncContextManager[None]: ...


class _PluginTransportConfig:
    """Read-only transport configuration backed by the opened plugin snapshot."""

    __slots__ = (
        "id",
        "url",
        "auth_method",
        "auth_token",
        "gpu_resource_id",
        "vram_budget_mb",
        "extra_params",
        "health_meta",
    )

    def __init__(self, endpoint: BackendEndpointSnapshot) -> None:
        self.id = endpoint.registry_id
        self.url = endpoint.url
        self.auth_method = endpoint.auth_method
        self.auth_token = endpoint.auth_token
        self.gpu_resource_id = endpoint.gpu_resource_id
        self.vram_budget_mb = endpoint.vram_budget_mb
        self.extra_params = endpoint.extra_params
        self.health_meta = None


class _NoAuthConfiguration:
    """Preserve the catalog's existing unauthenticated live fallback behavior."""

    def __init__(self, endpoint: BackendEndpointSnapshot) -> None:
        self.id = endpoint.registry_id
        self.url = endpoint.url
        self.auth_method = "none"
        self.auth_token = None
        self.gpu_resource_id = endpoint.gpu_resource_id
        self.vram_budget_mb = endpoint.vram_budget_mb
        self.extra_params = endpoint.extra_params
        self.health_meta = None


class BackendControlManager:
    """Strict one-request-in/one-reply owner manager with no arbitrary HTTP proxy."""

    def __init__(
        self,
        endpoint_openers: Mapping[BackendEndpointPurpose, BackendEndpointManager],
        options: BackendOptions,
        *,
        request_context_factory: BackendControlRequestContextFactory,
        dispatch_context_factory: BackendControlDispatchContextFactory,
        unregistered_smoke_dispatch: UnregisteredSmokeDispatch,
        stats_data: BackendStatsData,
        error_factory: ErrorFactory = BackendTransportError,
    ) -> None:
        required = {
            "setup",
            "health_observation",
            "catalog_fallback",
            "stats",
            "backend_read",
            "lifecycle",
            "execution",
        }
        if (
            not isinstance(endpoint_openers, Mapping)
            or any(purpose not in endpoint_openers for purpose in required)
            or any(
                not callable(getattr(endpoint_openers[purpose], "open", None))
                for purpose in required
            )
            or not callable(request_context_factory)
            or not callable(dispatch_context_factory)
            or not callable(unregistered_smoke_dispatch)
            or not callable(getattr(stats_data, "snapshots", None))
            or not callable(getattr(stats_data, "readiness", None))
            or not callable(error_factory)
        ):
            raise ValueError("Invalid backend-control owner composition")
        self.endpoint_openers = dict(endpoint_openers)
        self.options = options
        self.request_context_factory = request_context_factory
        self.dispatch_context_factory = dispatch_context_factory
        self.unregistered_smoke_dispatch = unregistered_smoke_dispatch
        self.stats_data = stats_data
        self.error_factory = error_factory
        self._plugin_rpc_transports: dict[
            tuple[asyncio.AbstractEventLoop, str, tuple[str, ...], bool],
            httpx.AsyncBaseTransport,
        ] = {}
        self._plugin_ui_manifests: dict[str, PluginUiManifestV1] = {}

    def _plugin_rpc_transport(
        self, *, is_managed_local: bool
    ) -> httpx.AsyncBaseTransport:
        profile = resolve_inference_security_profile(
            getattr(self.options, "plugin_security_profile", None)
        )
        opt_trusted = getattr(self.options, "trusted_internal_networks", None)
        trusted = tuple(
            parse_trusted_internal_networks(opt_trusted)
            if opt_trusted is not None
            else env_trusted_internal_networks()
        )
        loop = asyncio.get_running_loop()
        key = (loop, profile, trusted, is_managed_local)
        transport = self._plugin_rpc_transports.get(key)
        if transport is None:
            transport = build_pinned_http_transport(
                security_profile=profile,
                trusted_internal_networks=trusted,
                is_managed_local=is_managed_local,
            )
            self._plugin_rpc_transports[key] = transport
        return transport

    async def close(self) -> None:
        transports = list(self._plugin_rpc_transports.values())
        self._plugin_rpc_transports.clear()
        for transport in transports:
            try:
                await transport.aclose()
            except Exception:
                pass

    async def readiness(self) -> bool:
        try:
            if not await self.stats_data.readiness():
                return False
            for purpose in (
                "setup",
                "health_observation",
                "catalog_fallback",
                "stats",
                "backend_read",
                "lifecycle",
                "execution",
            ):
                if not await self.endpoint_openers[purpose].readiness():
                    return False
        except (BackendEndpointUnavailable, BackendControlStatsUnavailable):
            return False
        return True

    async def execute(self, request: object) -> BackendControlReply:
        typed = decode_backend_control_request(request)
        if isinstance(typed, BackendRequestOnlyProbeRequest):
            return await self._execute_request_only(typed)
        if isinstance(typed, BackendSmokeRequest):
            return await self._execute_unregistered_smoke(typed)
        if isinstance(typed, BackendStatsSnapshotsRequest):
            return await self._execute_stats_snapshots(typed)
        if isinstance(typed, BackendControlRequest):
            return await self._execute_registered(typed)
        raise ValueError("unsupported backend-control request")

    async def _execute_registered(
        self, request: BackendControlRequest
    ) -> BackendControlReply:
        observations: list[BackendControlObservation] = []

        def record(
            backend_id: str | None, outcome: str, duration_seconds: float
        ) -> None:
            observations.append(
                BackendControlObservation(
                    backend_id=backend_id,
                    outcome=outcome,
                    duration_seconds=duration_seconds,
                )
            )

        try:
            purpose = request.endpoint_subject.purpose
            opener = self.endpoint_openers[purpose]
            endpoint = await opener.open(
                request.endpoint_subject,
                request_id=request.request_id,
                purpose=purpose,
                authority=request.endpoint_subject.authority,
            )
            if request.operation == "terminal_drain":
                try:
                    installation = PluginInstallation.model_validate(
                        endpoint.transport_configuration().extra_params["plugin"]
                    )
                except (KeyError, TypeError, ValueError):
                    raise BackendEndpointUnavailable() from None
                if (
                    installation.installation_id != request.registry_id
                    or (
                        installation.execution_mode != "direct"
                        and installation.manifest.resource.device != "cpu"
                    )
                    or installation.resource.gpu_resource_id is not None
                    or endpoint.gpu_resource_id is not None
                    or installation.status not in {"prepared", "disabled"}
                ):
                    raise BackendEndpointUnavailable()
            if request.operation in {
                "reload",
                "warmup",
                "install_trained_model",
                "managed_evaluation_seal",
            } and not plugin_is_active(endpoint.extra_params):
                raise BackendEndpointUnavailable()
            plugin_ui_installation: _ValidatedPluginUiInstallation | None = None
            is_plugin_ui_op = request.operation in {
                "plugin_ui_rpc",
                "plugin_image_analysis",
            }
            if is_plugin_ui_op:
                plugin_ui_installation = _validate_plugin_ui_rpc_installation(
                    request, endpoint, self._plugin_ui_manifests
                )
            configuration = (
                _NoAuthConfiguration(endpoint)
                if request.operation == "catalog_fallback"
                else (
                    _PluginTransportConfig(endpoint)
                    if is_plugin_ui_op
                    else endpoint.transport_configuration()
                )
            )
            dispatch_context = (
                _readonly_dispatch
                if request.operation == "plugin_ui_rpc"
                else self.dispatch_context_factory(request, endpoint)
            )
            request_context = self.request_context_factory(
                request, endpoint, request.binding
            )
            transport = BackendTransport(
                configuration,
                options=self.options,
                dispatch_context=dispatch_context,
                observe=record,
                error_factory=self.error_factory,
                request_context=request_context,
            )
            result = await self._registered_operation(
                request, transport, plugin_ui_installation=plugin_ui_installation
            )
            return BackendControlReply(
                schema=BACKEND_CONTROL_PROTOCOL,
                request_id=request.request_id,
                result=result,
                observations=tuple(observations),
            )
        except Exception as error:
            return self._error_reply(request.request_id, error, observations)

    async def _registered_operation(
        self,
        request: BackendControlRequest,
        transport: BackendTransport,
        *,
        plugin_ui_installation: _ValidatedPluginUiInstallation | None = None,
    ) -> dict[str, Any] | list[Any]:
        operation = request.operation
        body = request.body
        if operation == "setup":
            return _require_object(await transport.setup())
        if operation == "health_meta":
            healthy, meta = await transport.health_meta()
            return {"healthy": healthy, "meta": meta}
        if operation == "unload":
            return _require_object(await transport.unload())
        if operation == "terminal_drain":
            return _require_object(
                await transport.terminal_drain(_require_object(body))
            )
        if operation == "reload":
            payload = _reload_body(body)
            return _require_object(
                await transport.reload(
                    sam_variant=payload.get("sam_variant"),
                    dino_variant=payload.get("dino_variant"),
                    modality=payload.get("modality"),
                    task_type=payload.get("task_type"),
                )
            )
        if operation == "warmup":
            return _require_object(await transport.warmup(_require_object(body)))
        if operation == "catalog_fallback":
            return _require_object(await transport.setup())
        if operation == "stats":
            healthy, meta = await transport.health_meta()
            return {"healthy": healthy, "meta": meta}
        if operation == "install_trained_model":
            return _require_object(
                await transport.install_trained_model(_require_object(body))
            )
        if operation == "trained_model_receipt":
            payload = _require_object(body)
            return _require_object(
                await transport.trained_model_receipt(payload["version_id"])
            )
        if operation == "managed_evaluation_profile":
            return _require_object(
                await transport.managed_evaluation_request("profile")
            )
        if operation == "managed_evaluation_receipt":
            payload = _require_object(body)
            return _require_object(
                await transport.managed_evaluation_request(
                    "receipt",
                    params={
                        "request_id": payload["request_id"],
                        "binding_digest": payload["binding_digest"],
                        "storage_identity": payload["storage_identity"],
                    },
                )
            )
        if operation == "managed_evaluation_seal":
            return _require_object(
                await transport.managed_evaluation_request(
                    "seal", payload=_require_object(body)
                )
            )
        if operation == "versions":
            result = await transport.get_versions()
            if type(result) is not list or any(
                type(value) is not str for value in result
            ):
                raise ValueError("Invalid versions response")
            return result
        if operation == "plugin_ui_rpc":
            return await self._execute_plugin_ui_rpc(
                request, transport, plugin_ui_installation
            )
        if operation == "plugin_image_analysis":
            return await self._execute_plugin_image_analysis(
                request, transport, plugin_ui_installation
            )
        raise ValueError("unsupported backend-control operation")

    async def _execute_plugin_ui_rpc(
        self,
        request: BackendControlRequest,
        transport: BackendTransport,
        installation: _ValidatedPluginUiInstallation | None,
    ) -> dict[str, Any]:
        if installation is None:
            raise BackendTransportError(
                status_code=403,
                detail={"reason": "plugin_ui_not_authorized"},
            )
        payload = _require_object(request.body)
        panel_id = payload["panel_id"]
        method_name = payload["method"]
        timeout_ms = payload["timeout_ms"]
        rpc_payload = payload["payload"]
        panel = next(
            (item for item in installation.ui.panels if item.id == panel_id),
            None,
        )
        method_spec = next(
            (item for item in installation.ui.rpc_methods if item.name == method_name),
            None,
        )
        is_read_only_method = (
            panel is not None
            and method_spec is not None
            and method_name in panel.methods
            and method_spec.read_only is True
            and method_spec.output_kind == "ui_view"
        )
        is_proposal_method = (
            panel is not None
            and method_spec is not None
            and method_name in panel.proposal_methods
            and method_spec.read_only is False
            and method_spec.output_kind == "proposal_bundle"
        )
        if not is_read_only_method and not is_proposal_method:
            raise BackendTransportError(
                status_code=403,
                detail={"reason": "plugin_ui_method_not_authorized"},
            )
        if is_proposal_method:
            context_val = str(rpc_payload.get("context") or "")
            if rpc_payload.get("trial") is True or not context_val.startswith(
                "annotate:"
            ):
                raise BackendTransportError(
                    status_code=403,
                    detail={"reason": "plugin_proposal_context_forbidden"},
                )
            expected_req_id = rpc_payload.get("request_id")
            expected_src_rev = rpc_payload.get("source_revision")
            if (
                type(expected_req_id) is not str
                or not expected_req_id
                or type(expected_src_rev) is not str
                or not expected_src_rev
            ):
                raise BackendTransportError(
                    status_code=422,
                    detail={"reason": "plugin_proposal_missing_revision"},
                )
        effective_timeout_s = min(timeout_ms, method_spec.timeout_ms) / 1000.0
        raw_bytes, plugin_duration_ms = await transport.plugin_ui_rpc(
            method_name,
            rpc_payload,
            timeout_seconds=effective_timeout_s,
            max_bytes=PLUGIN_UI_MAX_PAYLOAD_BYTES,
            pinned_transport=self._plugin_rpc_transport(
                is_managed_local=installation.execution_mode in {"container", "uv_venv"}
            ),
        )
        if is_read_only_method:
            try:
                view = parse_plugin_ui_view_bytes(
                    raw_bytes,
                    allowed_methods=panel.methods,
                    method_schemas={
                        item.name: item.input_schema
                        for item in installation.ui.rpc_methods
                    },
                    max_bytes=PLUGIN_UI_MAX_PAYLOAD_BYTES,
                )
            except ValueError as exc:
                raise BackendTransportError(
                    status_code=502,
                    detail={"reason": "invalid_plugin_ui_view"},
                ) from exc
            return {
                "view": view.model_dump(mode="json", by_alias=True, exclude_none=True),
                "plugin_duration_ms": round(plugin_duration_ms, 3),
                "installation_revision": installation.revision,
            }
        try:
            proposal = parse_plugin_proposal_bundle_bytes(
                raw_bytes,
                expected_request_id=expected_req_id,
                expected_source_revision=expected_src_rev,
                max_bytes=PLUGIN_UI_MAX_PAYLOAD_BYTES,
            )
        except ValueError as exc:
            raise BackendTransportError(
                status_code=502,
                detail={"reason": "invalid_plugin_proposal_bundle"},
            ) from exc
        return {
            "proposal": proposal.model_dump(
                mode="json", by_alias=True, exclude_none=True
            ),
            "plugin_duration_ms": round(plugin_duration_ms, 3),
            "installation_revision": installation.revision,
        }

    async def _execute_plugin_image_analysis(
        self,
        request: BackendControlRequest,
        transport: BackendTransport,
        installation: _ValidatedPluginUiInstallation | None,
    ) -> dict[str, Any]:
        if installation is None:
            raise BackendTransportError(
                status_code=403,
                detail={"reason": "plugin_ui_not_authorized"},
            )
        payload = _require_object(request.body)
        panel_id = payload["panel_id"]
        method_name = payload["method"]
        timeout_ms = payload["timeout_ms"]
        rpc_payload = payload["payload"]
        panel = next(
            (item for item in installation.ui.panels if item.id == panel_id),
            None,
        )
        method_spec = next(
            (item for item in installation.ui.rpc_methods if item.name == method_name),
            None,
        )
        if (
            panel is None
            or panel.image_analysis is None
            or panel.image_analysis.method != method_name
            or method_spec is None
            or method_spec.read_only is not True
            or method_spec.output_kind != "image_analysis_heatmap"
        ):
            raise BackendTransportError(
                status_code=403,
                detail={"reason": "plugin_image_analysis_not_authorized"},
            )
        context_val = rpc_payload.get("context")
        if context_val not in panel.contexts or context_val not in {
            "annotate:image",
            "review:image",
        }:
            raise BackendTransportError(
                status_code=403,
                detail={"reason": "plugin_image_analysis_context_forbidden"},
            )
        image_obj = rpc_payload.get("image")
        if (
            set(rpc_payload)
            != {
                "protocol",
                "panel_id",
                "method",
                "context",
                "task_id",
                "image",
                "model_id",
                "target",
                "params",
            }
            or rpc_payload["protocol"] != PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL
            or rpc_payload.get("panel_id") != panel_id
            or rpc_payload.get("method") != method_name
            or type(rpc_payload.get("params")) is not dict
            or not isinstance(image_obj, dict)
            or set(image_obj) != {"url", "width", "height", "version"}
            or type(image_obj["url"]) is not str
            or not image_obj["url"]
            or type(image_obj["width"]) is not int
            or image_obj["width"] <= 0
            or type(image_obj["height"]) is not int
            or image_obj["height"] <= 0
            or type(image_obj.get("version")) is not str
            or not image_obj["version"]
            or type(rpc_payload.get("task_id")) is not str
            or type(rpc_payload.get("model_id")) is not str
        ):
            raise BackendTransportError(
                status_code=422,
                detail={"reason": "invalid_image_analysis_request"},
            )
        model_spec = next(
            (
                m
                for m in panel.image_analysis.models
                if m.model_id == rpc_payload["model_id"]
            ),
            None,
        )
        if model_spec is None:
            raise BackendTransportError(
                status_code=403,
                detail={"reason": "plugin_image_analysis_model_not_authorized"},
            )
        try:
            validate_rpc_input_against_schema(
                rpc_payload["params"], method_spec.input_schema, label="params"
            )
            expected_target = validate_image_analysis_target(
                rpc_payload.get("target"), model_spec
            )
            guard_remote_inputs([image_obj], transport.base_url)
        except LocatorRejected as exc:
            raise BackendTransportError(
                status_code=422,
                detail={"reason": exc.reason},
            ) from None
        except ValueError as exc:
            raise BackendTransportError(
                status_code=422,
                detail={"reason": "invalid_image_analysis_target"},
            ) from exc

        effective_timeout_s = min(timeout_ms, method_spec.timeout_ms) / 1000.0
        raw_bytes, plugin_duration_ms = await transport.plugin_image_analysis(
            method_name, rpc_payload, timeout_seconds=effective_timeout_s
        )
        try:
            parsed = parse_plugin_image_analysis_result_bytes(
                raw_bytes,
                expected_task_id=rpc_payload["task_id"],
                expected_image_version=image_obj["version"],
                expected_width=image_obj["width"],
                expected_height=image_obj["height"],
                expected_model_id=model_spec.model_id,
                expected_target=expected_target,
                max_bytes=PLUGIN_UI_HEATMAP_MAX_PAYLOAD_BYTES,
            )
            stats = parsed.heatmap.compute_stats()
        except ValueError as exc:
            raise BackendTransportError(
                status_code=502,
                detail={"reason": "invalid_plugin_image_analysis_result"},
            ) from exc
        return {
            "result": parsed.model_dump(mode="json", exclude_none=True),
            "stats": stats.model_dump(mode="json"),
            "plugin_duration_ms": round(plugin_duration_ms, 3),
            "installation_revision": installation.revision,
        }

    def _request_only_transport(
        self, *, enforce_policy: bool
    ) -> httpx.AsyncBaseTransport:
        profile = resolve_inference_security_profile(
            getattr(self.options, "plugin_security_profile", None),
        )
        opt_trusted = getattr(self.options, "trusted_internal_networks", None)
        trusted = (
            parse_trusted_internal_networks(opt_trusted)
            if opt_trusted is not None
            else env_trusted_internal_networks()
        )
        return build_pinned_http_transport(
            security_profile=profile,
            trusted_internal_networks=trusted,
            is_managed_local=not enforce_policy,
        )

    async def _execute_request_only(
        self, request: BackendRequestOnlyProbeRequest
    ) -> BackendControlReply:
        if request.operation == "manual_probe":
            facts = [
                await self._manual_probe(request.endpoints[0], request.timeout_seconds)
            ]
        elif request.operation == "environment_observation":
            async with httpx.AsyncClient(
                timeout=request.timeout_seconds,
                trust_env=False,
                follow_redirects=False,
                transport=self._request_only_transport(enforce_policy=False),
            ) as client:
                facts = list(
                    await asyncio.gather(
                        *(
                            self._environment_probe(client, endpoint)
                            for endpoint in request.endpoints
                        )
                    )
                )
        else:
            raise ValueError("unsupported request-only operation")
        return BackendControlReply(
            schema=BACKEND_CONTROL_PROTOCOL,
            request_id=request.request_id,
            result={"results": [fact.model_dump(mode="json") for fact in facts]},
            observations=(),
        )

    async def _manual_probe(
        self, endpoint: BackendRequestOnlyEndpoint, timeout_seconds: float
    ) -> BackendRequestOnlyProbeFact:
        base = endpoint.url.rstrip("/")
        started = time.monotonic()
        try:
            async with httpx.AsyncClient(
                timeout=timeout_seconds,
                trust_env=False,
                follow_redirects=False,
                transport=self._request_only_transport(enforce_policy=True),
            ) as client:
                response = await client.get(
                    f"{base}/health", headers=_endpoint_headers(endpoint)
                )
            latency_ms = max(0, int((time.monotonic() - started) * 1000))
            if response.status_code != 200:
                return BackendRequestOnlyProbeFact(
                    url=base,
                    ok=False,
                    latency_ms=latency_ms,
                    status_code=response.status_code,
                    error=f"HTTP {response.status_code}",
                )
            try:
                data = response.json()
            except (ValueError, UnicodeError):
                return BackendRequestOnlyProbeFact(
                    url=base,
                    ok=False,
                    latency_ms=latency_ms,
                    status_code=response.status_code,
                    error="响应非 JSON",
                )
            if type(data) is not dict:
                return BackendRequestOnlyProbeFact(
                    url=base,
                    ok=False,
                    latency_ms=latency_ms,
                    status_code=response.status_code,
                    error="响应 JSON 格式无效",
                )
            return BackendRequestOnlyProbeFact(
                url=base,
                ok=bool(data.get("ok", True)),
                latency_ms=latency_ms,
                status_code=response.status_code,
                health=_project_health(data, _MANUAL_HEALTH_KEYS),
            )
        except (
            InferenceHostDenied,
            InferenceAllowlistInvalid,
            httpx.TimeoutException,
            httpx.RequestError,
            ValueError,
        ) as error:
            return BackendRequestOnlyProbeFact(
                url=base,
                ok=False,
                latency_ms=max(0, int((time.monotonic() - started) * 1000)),
                error=(
                    f"目标地址受出网策略限制：{error}"
                    if isinstance(
                        error, (InferenceHostDenied, InferenceAllowlistInvalid)
                    )
                    else _safe_probe_error(error)
                ),
            )

    async def _environment_probe(
        self,
        client: httpx.AsyncClient,
        endpoint: BackendRequestOnlyEndpoint,
    ) -> BackendRequestOnlyProbeFact:
        base = endpoint.url.rstrip("/")
        started = time.monotonic()
        try:
            response = await client.get(f"{base}/health")
        except (httpx.TimeoutException, httpx.RequestError) as error:
            return BackendRequestOnlyProbeFact(
                url=base,
                ok=False,
                latency_ms=max(0, int((time.monotonic() - started) * 1000)),
                error=_safe_probe_error(error),
            )
        latency_ms = max(0, int((time.monotonic() - started) * 1000))
        if response.status_code != 200:
            return BackendRequestOnlyProbeFact(
                url=base,
                ok=False,
                latency_ms=latency_ms,
                status_code=response.status_code,
                error=f"HTTP {response.status_code}",
            )
        try:
            data = response.json()
        except (ValueError, UnicodeError):
            return BackendRequestOnlyProbeFact(
                url=base,
                ok=False,
                latency_ms=latency_ms,
                status_code=response.status_code,
                error="响应解析失败",
            )
        if type(data) is not dict:
            return BackendRequestOnlyProbeFact(
                url=base,
                ok=False,
                latency_ms=latency_ms,
                status_code=response.status_code,
                error="响应 JSON 格式无效",
            )
        setup = None
        try:
            setup_response = await client.get(
                f"{base}/setup", headers=_endpoint_headers(endpoint)
            )
            if setup_response.status_code == 200:
                setup_data = setup_response.json()
                if type(setup_data) is dict:
                    setup = _project_setup(setup_data)
        except (httpx.RequestError, ValueError, UnicodeError):
            setup = None
        return BackendRequestOnlyProbeFact(
            url=base,
            ok=bool(data.get("ok", True)),
            latency_ms=latency_ms,
            status_code=200,
            health=_project_health(data, _HEALTH_META_KEYS),
            setup=setup,
        )

    async def _execute_unregistered_smoke(
        self, request: BackendSmokeRequest
    ) -> BackendControlReply:
        endpoint = request.endpoint
        base = endpoint.url.rstrip("/")
        payload = request.body.model_dump(exclude_none=True)
        headers = _endpoint_headers(endpoint)
        started = time.monotonic()
        reload_succeeded = False
        reload_error = None
        try:
            async with self.unregistered_smoke_dispatch(base, "reload"):
                async with httpx.AsyncClient(
                    timeout=self.options.ml_predict_timeout,
                    trust_env=False,
                    follow_redirects=False,
                    transport=self._request_only_transport(enforce_policy=False),
                ) as client:
                    response = await client.post(
                        f"{base}/reload", json=payload or None, headers=headers
                    )
                    response.raise_for_status()
                    reload_succeeded = True
                    data = response.json()
            reload_result = _require_object(data)
            load_latency_ms = max(0, int((time.monotonic() - started) * 1000))
        except Exception as error:
            if not reload_succeeded:
                return self._error_reply(request.request_id, error, [])
            reload_error = error
        auto_unloaded = False
        try:
            async with self.unregistered_smoke_dispatch(base, "unload"):
                async with httpx.AsyncClient(
                    timeout=self.options.ml_health_timeout,
                    trust_env=False,
                    follow_redirects=False,
                    transport=self._request_only_transport(enforce_policy=False),
                ) as client:
                    response = await client.post(f"{base}/unload", headers=headers)
                    auto_unloaded = response.status_code == 200
        except Exception:
            auto_unloaded = False
        if reload_error is not None:
            return self._error_reply(request.request_id, reload_error, [])
        return BackendControlReply(
            schema=BACKEND_CONTROL_PROTOCOL,
            request_id=request.request_id,
            result={
                "reload": {
                    key: reload_result[key]
                    for key in _SMOKE_RELOAD_RESULT_KEYS
                    if key in reload_result
                },
                "auto_unloaded": auto_unloaded,
                "load_latency_ms": load_latency_ms,
            },
            observations=(),
        )

    async def _execute_stats_snapshots(
        self, request: BackendStatsSnapshotsRequest
    ) -> BackendControlReply:
        observations: list[BackendControlObservation] = []

        def record(
            backend_id: str | None, outcome: str, duration_seconds: float
        ) -> None:
            observations.append(
                BackendControlObservation(
                    backend_id=backend_id,
                    outcome=outcome,
                    duration_seconds=duration_seconds,
                )
            )

        try:
            endpoints = await self.stats_data.snapshots(request.request_id)
            groups = _group_stats_endpoints(endpoints)
            snapshots: list[BackendStatsSnapshot] = []
            for group in groups:
                backend = group["backend"]
                meta = None
                state = "error"
                try:
                    stats_request = BackendControlRequest(
                        kind="registered",
                        schema=BACKEND_CONTROL_PROTOCOL,
                        operation="stats",
                        request_id=request.request_id,
                        registry_id=backend.fact.registry_id,
                        endpoint_subject=backend.subject,
                        binding=None,
                        body=None,
                    )
                    request_context = self.request_context_factory(
                        stats_request, backend.endpoint, None
                    )
                    transport = BackendTransport(
                        backend.endpoint.transport_configuration(),
                        options=self.options,
                        dispatch_context=_readonly_dispatch,
                        observe=record,
                        error_factory=self.error_factory,
                        request_context=request_context,
                    )
                    healthy, meta = await transport.health_meta()
                    state = "ok" if healthy else "error"
                except Exception:
                    state = "error"
                    meta = None
                snapshots.append(
                    BackendStatsSnapshot(
                        physical_key=group["physical_key"],
                        url_host=group["url_host"],
                        backend_id=backend.fact.registry_id,
                        backend_name=backend.fact.name,
                        bindings=tuple(group["bindings"]),
                        state=state,
                        timestamp=datetime.now(timezone.utc).isoformat(),
                        meta=meta,
                    )
                )
            return BackendControlReply(
                schema=BACKEND_CONTROL_PROTOCOL,
                request_id=request.request_id,
                result={
                    "snapshots": [
                        snapshot.model_dump(mode="json") for snapshot in snapshots
                    ]
                },
                observations=tuple(observations),
            )
        except Exception as error:
            return self._error_reply(request.request_id, error, observations)

    def _error_reply(
        self,
        request_id: UUID,
        error: Exception,
        observations: list[BackendControlObservation],
    ) -> BackendControlReply:
        failure = _failure(error)
        return BackendControlReply(
            schema=BACKEND_CONTROL_PROTOCOL,
            request_id=request_id,
            observations=tuple(observations),
            error=failure,
        )


def _group_stats_endpoints(
    endpoints: tuple[BackendStatsEndpoint, ...],
) -> list[dict[str, Any]]:
    grouped: dict[tuple[str, str, str], dict[str, Any]] = {}
    for backend in endpoints:
        endpoint = backend.endpoint
        registry_id = backend.fact.registry_id
        identity = _endpoint_identity(endpoint.url)
        if identity is None:
            private_key = (f"backend:{registry_id}", "none", "")
            physical_key = f"backend:{registry_id}"
            url_host = None
        else:
            endpoint_key, url_host = identity
            auth_method = endpoint.auth_method or "none"
            auth_token = endpoint.auth_token or ""
            private_key = (endpoint_key, auth_method, auth_token)
            if auth_method == "none" and not auth_token:
                physical_key = endpoint_key
            else:
                fingerprint = hashlib.sha256(
                    f"{auth_method}:{auth_token}".encode("utf-8")
                ).hexdigest()[:8]
                physical_key = f"{endpoint_key}|auth:{fingerprint}"
        group = grouped.setdefault(
            private_key,
            {
                "backend": backend,
                "physical_key": physical_key,
                "url_host": url_host,
                "bindings": [],
            },
        )
        group["bindings"].append(
            BackendStatsSnapshotBinding(
                backend_id=registry_id,
                backend_name=backend.fact.name,
                project_id=None,
                project_display_id=None,
                project_name=None,
            )
        )
    return list(grouped.values())


def _endpoint_identity(url: str) -> tuple[str, str] | None:
    parsed = urlparse(url if "://" in url else f"//{url}")
    host = (parsed.hostname or "").lower()
    if not host:
        return None
    scheme = parsed.scheme or "http"
    hostport = f"{host}:{parsed.port}" if parsed.port else host
    return f"{scheme}://{hostport}", hostport


def _endpoint_headers(endpoint: BackendRequestOnlyEndpoint) -> dict[str, str]:
    headers = {"Content-Type": "application/json"}
    if endpoint.auth_method != "none":
        raw_token = (
            endpoint.auth_token.strip() if isinstance(endpoint.auth_token, str) else ""
        )
        token = (
            resolve_endpoint_auth_token(raw_token, auth_method=endpoint.auth_method)
            if raw_token
            else None
        )
        if not token or not token.strip():
            raise BackendTransportError(
                status_code=502,
                detail={
                    "error_code": "inference_auth_failed",
                    "reason": "backend_auth_missing",
                    "message": "推理服务要求认证凭据，但未配置有效令牌，拒绝降级为匿名请求。",
                },
            )
        headers["Authorization"] = f"Bearer {token.strip()}"
    return headers


def _project_health(data: dict[str, Any], keys: tuple[str, ...]) -> dict[str, Any]:
    return {key: data[key] for key in keys if key in data}


def _project_setup(data: dict[str, Any]) -> dict[str, Any]:
    params = data.get("params")
    properties = params.get("properties") if isinstance(params, dict) else None
    if not isinstance(properties, dict):
        properties = {}
    variant_properties = {}
    for key in _VARIANT_KEYS:
        descriptor = properties.get(key)
        if isinstance(descriptor, dict):
            enum = descriptor.get("enum")
            variant_properties[key] = {
                "enum": [value for value in enum if type(value) is str]
                if isinstance(enum, list)
                else []
            }
    models = data.get("models")
    projected_models = (
        [
            {
                "supported_variants": _project_variant_groups(
                    model.get("supported_variants")
                )
            }
            for model in models
            if isinstance(model, dict)
        ]
        if isinstance(models, list)
        else []
    )
    trackers = data.get("supported_trackers")
    return {
        "params": {"properties": variant_properties},
        "supported_variants": _project_variant_groups(data.get("supported_variants")),
        "models": projected_models,
        "supported_trackers": [tracker for tracker in trackers if type(tracker) is str]
        if isinstance(trackers, list)
        else [],
    }


def _project_variant_groups(value: object) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    groups: list[dict[str, Any]] = []
    for group in value:
        if not isinstance(group, dict) or type(group.get("key")) is not str:
            continue
        projected: dict[str, Any] = {"key": group["key"]}
        for key in ("title", "description"):
            if type(group.get(key)) is str:
                projected[key] = group[key]
        variants = group.get("variants")
        projected_variants = []
        if isinstance(variants, list):
            for variant in variants:
                if (
                    not isinstance(variant, dict)
                    or type(variant.get("value")) is not str
                ):
                    continue
                item: dict[str, Any] = {"value": variant["value"]}
                for key in ("label", "tier", "note"):
                    if type(variant.get(key)) is str:
                        item[key] = variant[key]
                vram = variant.get("vram_gb")
                if type(vram) in {int, float} and math.isfinite(float(vram)):
                    item["vram_gb"] = vram
                if type(variant.get("recommended")) is bool:
                    item["recommended"] = variant["recommended"]
                projected_variants.append(item)
        projected["variants"] = projected_variants
        groups.append(projected)
    return groups


def _reload_body(value: object) -> dict[str, str]:
    if value is None:
        return {}
    if type(value) is not dict or any(key not in _RELOAD_KEYS for key in value):
        raise ValueError("invalid reload body")
    if any(type(child) is not str or not child for child in value.values()):
        raise ValueError("invalid reload body")
    return value


def _require_object(value: object) -> dict[str, Any]:
    if type(value) is not dict:
        raise ValueError("backend response must be an object")
    return value


@dataclass(frozen=True, slots=True)
class _ValidatedPluginUiInstallation:
    execution_mode: str
    revision: int
    ui: PluginUiManifestV1


def _validate_plugin_ui_rpc_installation(
    request: BackendControlRequest,
    endpoint: BackendEndpointSnapshot,
    manifests: dict[str, PluginUiManifestV1],
) -> _ValidatedPluginUiInstallation:
    body = _require_object(request.body)
    expected_revision = body.get("expected_revision")
    extra = endpoint.extra_params
    plugin = extra.get("plugin") if isinstance(extra, Mapping) else None
    if not isinstance(plugin, Mapping):
        raise BackendTransportError(
            status_code=403,
            detail={"reason": "plugin_ui_not_authorized"},
        )
    try:
        inst_id = UUID(str(plugin.get("installation_id")))
    except (TypeError, ValueError):
        raise BackendTransportError(
            status_code=403,
            detail={"reason": "plugin_ui_not_authorized"},
        ) from None
    if inst_id != request.registry_id:
        raise BackendTransportError(
            status_code=403,
            detail={"reason": "plugin_ui_not_authorized"},
        )
    manifest = plugin.get("manifest")
    execution_mode = str(
        plugin.get("execution_mode")
        or (manifest.get("execution_mode") if isinstance(manifest, Mapping) else None)
        or "container"
    )
    if execution_mode == "direct":
        raise BackendTransportError(
            status_code=403,
            detail={"reason": "direct_plugin_ui_forbidden"},
        )
    status = str(plugin.get("status") or "")
    if status != "active":
        raise BackendTransportError(
            status_code=409,
            detail={"reason": "installation_inactive"},
        )
    revision = plugin.get("revision")
    if type(revision) is not int or revision != expected_revision:
        raise BackendTransportError(
            status_code=409,
            detail={
                "reason": "installation_revision_mismatch",
                "current_revision": revision if type(revision) is int else None,
            },
        )
    if request.operation == "plugin_image_analysis":
        try:
            installation = PluginInstallation.model_validate(thaw_json(plugin))
        except ValueError:
            raise BackendEndpointUnavailable() from None
        supervised_cpu = (
            execution_mode == "uv_venv"
            and installation.manifest.resource.device == "cpu"
            and endpoint.auth_method == "none"
            and is_loopback_url(endpoint.url)
        )
        if (
            (not supervised_cpu and endpoint.auth_method != "token")
            or installation.resource.gpu_resource_id != endpoint.gpu_resource_id
            or installation.manifest.ui is None
        ):
            raise BackendEndpointUnavailable()
        return _ValidatedPluginUiInstallation(
            execution_mode, revision, installation.manifest.ui
        )
    raw_ui = manifest.get("ui") if isinstance(manifest, Mapping) else None
    if not isinstance(raw_ui, Mapping):
        raise BackendTransportError(
            status_code=403,
            detail={"reason": "plugin_ui_not_declared"},
        )
    ui = manifests.get(endpoint.endpoint_sha256)
    if ui is None:
        try:
            ui = PluginUiManifestV1.model_validate_json(
                json.dumps(
                    raw_ui,
                    ensure_ascii=False,
                    separators=(",", ":"),
                    default=lambda o: dict(o) if isinstance(o, Mapping) else o,
                )
            )
        except (TypeError, ValueError) as exc:
            raise BackendTransportError(
                status_code=403,
                detail={"reason": "plugin_ui_not_authorized"},
            ) from exc
        if len(manifests) >= 128:
            del manifests[next(iter(manifests))]
        manifests[endpoint.endpoint_sha256] = ui
    return _ValidatedPluginUiInstallation(execution_mode, revision, ui)


def _safe_probe_error(error: Exception) -> str:
    if isinstance(error, httpx.TimeoutException):
        return "连接超时"
    if isinstance(error, httpx.ConnectError):
        return "连接失败"
    if isinstance(error, httpx.HTTPStatusError):
        return f"HTTP {error.response.status_code}"
    if isinstance(error, httpx.RequestError):
        return "网络请求失败"
    if isinstance(error, ValueError):
        return "响应格式无效"
    return "探测失败"


def _failure(error: Exception) -> BackendControlFailure:
    if isinstance(error, ModelDispatchDenied):
        return BackendControlFailure(
            code="model_dispatch_denied",
            status_code=409,
            detail={"reason": "model_dispatch_denied"},
        )
    if isinstance(error, BackendEndpointUnavailable):
        return BackendControlFailure(
            code="backend_endpoint_unavailable",
            status_code=503,
            detail={"reason": "backend_endpoint_unavailable"},
        )
    if isinstance(error, BackendControlStatsUnavailable):
        return BackendControlFailure(
            code="backend_stats_unavailable",
            status_code=503,
            detail={"reason": "backend_stats_unavailable"},
        )

    status_code = getattr(error, "status_code", None)
    detail = getattr(error, "detail", None)
    headers = getattr(error, "headers", None)
    retry_after = None
    if isinstance(error, httpx.HTTPStatusError):
        response = error.response
        status_code = response.status_code
        detail = backend_detail(response)
        headers = response.headers
    elif isinstance(error, (httpx.TimeoutException, httpx.RequestError)):
        status_code = 502
        detail = {"reason": "backend_unreachable"}
    if status_code in {401, 403}:
        upstream_status = status_code
        status_code = 502
        upstream_msg = (
            str(detail.get("message") or detail.get("reason") or "")
            if isinstance(detail, dict)
            else str(detail or "")
        ).strip()
        detail = {
            "error_code": "inference_auth_failed",
            "reason": "backend_auth_failed",
            "upstream_status_code": upstream_status,
            "message": (
                f"推理服务认证失败 (HTTP {upstream_status})：{upstream_msg}"
                if upstream_msg
                else f"推理服务认证失败 (HTTP {upstream_status})，请核对服务端访问令牌。"
            ),
        }
    error_code = getattr(error, "error_code", None)
    reason = detail.get("reason") if type(detail) is dict else None
    if not isinstance(reason, str) and isinstance(error_code, str):
        reason = error_code
    code = reason if isinstance(reason, str) else "backend_operation_failed"
    if (
        not code.isascii()
        or not code.replace("_", "").isalnum()
        or code.lower() != code
    ):
        code = "backend_operation_failed"
    if headers is not None:
        retry_after = headers.get("Retry-After")
    if retry_after is None:
        retry_after_s = getattr(error, "retry_after_s", None)
        if type(retry_after_s) is int:
            retry_after = str(retry_after_s)
    if status_code is not None and (
        type(status_code) is not int or not 100 <= status_code <= 599
    ):
        status_code = None
    try:
        json.dumps(detail, ensure_ascii=True, allow_nan=False)
    except (TypeError, ValueError, OverflowError):
        detail = {"reason": code}
    return BackendControlFailure(
        code=code,
        status_code=status_code,
        detail=detail,
        retry_after=retry_after if type(retry_after) is str else None,
    )


class _ReadonlyDispatch:
    async def __aenter__(self):
        raise BackendTransportError(
            status_code=500,
            detail={"reason": "readonly_dispatch_invariant"},
        )

    async def __aexit__(self, exc_type, exc, traceback) -> bool:
        return False


def _readonly_dispatch(_operation: str, _scope: Any) -> _ReadonlyDispatch:
    return _ReadonlyDispatch()


__all__ = [
    "BackendControlDispatchContextFactory",
    "BackendControlManager",
    "BackendControlRequestContextFactory",
    "BackendStatsData",
    "UnregisteredSmokeDispatch",
]
