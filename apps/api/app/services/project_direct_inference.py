from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from yoao_inference.host_guard import (
    EgressPolicyContext,
    InferenceHostDenied,
    ScopedEgressTarget,
    authorize_inference_egress,
    parse_scoped_egress_target,
)


class ProjectScopeDeniedError(PermissionError):
    pass


class ProjectDirectConnectPolicyError(ValueError):
    pass


@dataclass(frozen=True)
class ProjectDirectGrant:
    project_id: UUID
    scheme: str
    host: str
    port: int
    base_path: str = ""
    allowed_data_purposes: tuple[str, ...] = ("inference",)
    max_instances: int = 1
    revoked: bool = False

    def to_scoped_target(self, *, policy_revision: str = "") -> ScopedEgressTarget:
        url = f"{self.scheme}://{self.host}:{self.port}{self.base_path}"
        return parse_scoped_egress_target(
            url,
            purposes=("inference", "observation", "tracking", "control"),
            allow_http=False,
            allow_loopback=False,
            project_id=str(self.project_id),
            policy_revision=policy_revision,
        )


def assert_registry_accessible_for_project(
    *,
    registry_scope_project_id: UUID | None,
    target_project_id: UUID,
) -> None:
    if registry_scope_project_id is None:
        return
    if registry_scope_project_id != target_project_id:
        raise ProjectScopeDeniedError(
            "inference backend is not accessible in this project"
        )


def filter_global_visible_registries(
    items: Sequence[tuple[UUID | None, Any]],
) -> list[Any]:
    return [item for scope_project_id, item in items if scope_project_id is None]


def filter_project_visible_registries(
    items: Sequence[tuple[UUID | None, Any]],
    *,
    project_id: UUID,
) -> list[Any]:
    return [
        item
        for scope_project_id, item in items
        if scope_project_id is None or scope_project_id == project_id
    ]


def validate_project_direct_connect_policy(
    *,
    security_profile: str,
    allow_project_admin_direct_inference: bool,
    project_id: UUID,
    url: str,
    requested_data_purposes: Sequence[str],
    grants: Sequence[ProjectDirectGrant],
    current_private_instance_count: int,
    private_host_allowlist: Sequence[str],
    policy_revision: str,
    source_tier: str = "third_party",
    approved_managed_evaluation: bool = False,
    approved_managed_model_compatibility: Sequence[Any] = (),
    asset_manifest_sha256: str | None = None,
    gpu_resource_id: str | None = None,
    resolver=None,
) -> tuple[str, list[str]]:
    if security_profile != "lan" or not allow_project_admin_direct_inference:
        raise ProjectDirectConnectPolicyError(
            "project self-service direct inference is disabled by deployment policy"
        )
    if source_tier != "third_party":
        raise ProjectDirectConnectPolicyError(
            "project administrators cannot self-grant official source tier"
        )
    if approved_managed_evaluation or approved_managed_model_compatibility:
        raise ProjectDirectConnectPolicyError(
            "project administrators cannot self-grant managed model return or evaluation"
        )
    if asset_manifest_sha256 is not None or gpu_resource_id is not None:
        raise ProjectDirectConnectPolicyError(
            "project administrators cannot self-grant asset trust or managed GPU bindings"
        )

    active_grants = [g for g in grants if not g.revoked and g.project_id == project_id]
    if not active_grants:
        raise ProjectDirectConnectPolicyError(
            "no active super-admin pre-authorized HTTPS target exists for this project"
        )
    max_quota = max(g.max_instances for g in active_grants)
    if current_private_instance_count >= max_quota:
        raise ProjectDirectConnectPolicyError(
            "project direct inference instance quota reached"
        )

    scoped_targets = tuple(
        grant.to_scoped_target(policy_revision=policy_revision)
        for grant in active_grants
    )
    policy = EgressPolicyContext(
        security_profile="lan",
        policy_revision=policy_revision,
        private_host_allowlist=tuple(private_host_allowlist),
        scoped_targets=scoped_targets,
        project_targets=scoped_targets,
    )
    try:
        host, pinned_ips = authorize_inference_egress(
            url,
            purpose="inference",
            policy=policy,
            resolver=resolver,
        )
    except InferenceHostDenied as exc:
        raise ProjectDirectConnectPolicyError(str(exc)) from None

    parsed = urlsplit(url.rstrip("/"))
    port = parsed.port if parsed.port is not None else 443
    path = parsed.path or "/"
    matching_grants = [
        grant
        for grant, target in zip(active_grants, scoped_targets, strict=True)
        if target.matches(
            scheme=parsed.scheme.lower(),
            host=host,
            port=port,
            path=path,
            purpose="inference",
        )
    ]
    if not matching_grants:
        raise ProjectDirectConnectPolicyError(
            "target URL does not match any active project grant"
        )
    allowed_purposes = set().union(*(g.allowed_data_purposes for g in matching_grants))
    requested = set(requested_data_purposes or ("inference",))
    if not requested.issubset(allowed_purposes):
        raise ProjectDirectConnectPolicyError(
            "requested data purpose is outside project pre-authorized scope"
        )
    return host, pinned_ips


def redact_endpoint_for_viewer(
    url: str | None, *, is_project_manager: bool
) -> str | None:
    if not url or not is_project_manager:
        return None
    parsed = urlsplit(url)
    host = parsed.hostname or ""
    port = f":{parsed.port}" if parsed.port is not None else ""
    path = parsed.path.rstrip("/")
    return f"{parsed.scheme}://{host}{port}{path}"


def assign_primary_pool_if_empty_cas(
    current_primary_pool_id: UUID | None,
    candidate_pool_id: UUID,
) -> tuple[UUID, bool]:
    if current_primary_pool_id is not None:
        return current_primary_pool_id, False
    return candidate_pool_id, True


def project_scoped_setup_cache_key(
    project_id: UUID, backend_id: UUID
) -> tuple[UUID, UUID]:
    return (project_id, backend_id)
