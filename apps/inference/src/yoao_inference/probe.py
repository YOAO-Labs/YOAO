from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

from yoao.contracts.inference.capabilities import CapabilityLimits
from .capabilities import extract_capabilities
from .host_guard import (
    build_pinned_http_transport,
    env_trusted_internal_networks,
    resolve_inference_security_profile,
)
from .plugin_credential_crypto import resolve_endpoint_auth_token


@dataclass(frozen=True)
class BackendSetupLocator:
    id: UUID
    url: str
    auth_method: str | None
    auth_token: str | None
    extra_params: dict[str, Any] = field(default_factory=dict)


async def fetch_backend_setup(locator: BackendSetupLocator, *, timeout: float) -> Any:
    """Fetch the existing backend ``/setup`` operation without API dependencies."""
    import httpx

    headers = {"Content-Type": "application/json"}
    if locator.auth_method and locator.auth_method != "none":
        token = resolve_endpoint_auth_token(
            locator.auth_token, auth_method=locator.auth_method
        )
        if not token or not token.strip():
            raise ValueError("backend authentication token is missing")
        headers["Authorization"] = f"Bearer {token.strip()}"
    headers["Cache-Control"] = "no-cache"
    profile = resolve_inference_security_profile()
    trusted = env_trusted_internal_networks()
    plugin_block = (
        locator.extra_params.get("plugin")
        if isinstance(locator.extra_params, dict)
        else None
    )
    is_managed = isinstance(plugin_block, dict) and plugin_block.get(
        "execution_mode"
    ) in {"container", "uv_venv"}
    async with httpx.AsyncClient(
        timeout=timeout,
        trust_env=False,
        follow_redirects=False,
        transport=build_pinned_http_transport(
            security_profile=profile,
            trusted_internal_networks=trusted,
            is_managed_local=is_managed,
        ),
    ) as client:
        response = await client.get(f"{locator.url.rstrip('/')}/setup", headers=headers)
        response.raise_for_status()
        return response.json()


def _validate_setup_client_configuration(locator: BackendSetupLocator) -> None:
    locator.url.rstrip("/")
    if locator.id:
        str(locator.id)
    extra = locator.extra_params or {}
    int(extra.get("max_concurrency", 4))


async def probe_backend_capabilities(
    locator: BackendSetupLocator,
    *,
    timeout: float,
    limits: CapabilityLimits = CapabilityLimits(),
) -> dict | None:
    """Probe and normalize capabilities, failing open like health metadata refresh."""
    try:
        _validate_setup_client_configuration(locator)
        return extract_capabilities(
            await fetch_backend_setup(locator, timeout=timeout), limits=limits
        )
    except Exception:
        return None
