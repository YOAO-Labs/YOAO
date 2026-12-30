from __future__ import annotations

from typing import Any
import uuid

from yoao.contracts.inference.plugin import (
    has_reserved_plugin_metadata,
    plugin_is_update_candidate,
)
from yoao.contracts.inference.topology import RegistryPublicFacts
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.services.inference_project_availability import (
    is_plugin_service_approved,
    plugin_status,
)
from app.services.project_access import get_workspace_project
from yoao_inference.gpu.policy import validate_gpu_claim
from app.config import settings


class MLBackendDeleteBlocked(Exception):
    """B-28 · ml_backend 上仍有 running prediction job，拒绝删除。"""

    def __init__(self, running_jobs: int) -> None:
        super().__init__(f"ml backend has {running_jobs} running prediction job(s)")
        self.running_jobs = running_jobs


class MLBackendURLConflict(Exception):
    """A different global registry row already owns the normalized URL."""

    def __init__(self, backend_name: str) -> None:
        super().__init__(f"ML backend URL already registered by {backend_name}")
        self.backend_name = backend_name


class MLBackendPoolMemberConflict(Exception):
    """A registry is already owned by another service pool."""

    def __init__(self, pool_id: uuid.UUID) -> None:
        super().__init__(f"registry already belongs to service pool {pool_id}")
        self.pool_id = pool_id


class MLBackendPoolCapabilityUnavailable(Exception):
    """A multi-member pool has no trustworthy capability baseline yet."""


class MLBackendCapabilityRevalidationError(Exception):
    """A capability drift cannot be accepted without violating pool safety."""

    def __init__(
        self,
        error_code: str,
        message: str,
        *,
        blocking_member_ids: tuple[uuid.UUID, ...] = (),
    ) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.blocking_member_ids = blocking_member_ids


class GPUBackendManagedMutationBlocked(Exception):
    """A backend that entered a managed runtime must use managed retirement."""


_REGISTRY_MUTABLE_FIELDS = {
    "name",
    "url",
    "is_interactive",
    "auth_method",
    "auth_token",
    "extra_params",
    "gpu_resource_id",
    "vram_budget_mb",
    "eviction_priority",
}


def _encrypt_auth_token_for_storage(raw_token: Any) -> Any:
    if not isinstance(raw_token, str):
        return raw_token
    stripped = raw_token.strip()
    if not stripped:
        return None
    from yoao_inference.plugin_credential_crypto import (
        encrypt_plugin_token,
        is_encrypted_plugin_token,
        is_retired_plugin_token,
    )

    if is_encrypted_plugin_token(stripped) or is_retired_plugin_token(stripped):
        return stripped
    from app.core.master_key import inference_credential_fernet_key

    return encrypt_plugin_token(stripped, inference_credential_fernet_key())


class MLBackendService:
    """Caller-UOW topology and control application service.

    Registry facts never contain stored credentials. Network operations execute
    through the separately credentialed Inference owner.
    """

    def __init__(self, db: AsyncSession) -> None:
        self.db = db

    def _topology(self):
        from yoao_inference.topology import BackendTopologyCoordinator
        from app.services.inference_topology_data import InferenceTopologyData

        return BackendTopologyCoordinator(InferenceTopologyData(self.db))

    async def _topology_call(self, operation):
        from yoao_inference.topology import (
            CapabilityRevalidationError,
            ManagedMutationBlocked,
            PoolCapabilityMismatch,
            PoolCapabilityUnavailable,
            PoolMemberConflict,
            RegistryDeleteBlocked,
            RegistryURLConflict,
            TopologyChanged,
        )

        try:
            return await operation
        except RegistryURLConflict as exc:
            raise MLBackendURLConflict(exc.backend_name) from exc
        except PoolMemberConflict as exc:
            raise MLBackendPoolMemberConflict(exc.pool_id) from exc
        except PoolCapabilityUnavailable as exc:
            raise MLBackendPoolCapabilityUnavailable(str(exc)) from exc
        except PoolCapabilityMismatch as exc:
            from app.services.ml_routing.contracts import (
                CapabilityDiff,
                CapabilityMismatchError,
            )

            mismatch = exc.mismatch
            raise CapabilityMismatchError(
                CapabilityDiff(
                    pool_fingerprint=mismatch.pool_fingerprint,
                    candidate_fingerprint=mismatch.candidate_fingerprint,
                    differing_fields=mismatch.differing_fields,
                )
            ) from exc
        except CapabilityRevalidationError as exc:
            raise MLBackendCapabilityRevalidationError(
                exc.error_code,
                str(exc),
                blocking_member_ids=exc.blocking_member_ids,
            ) from exc
        except RegistryDeleteBlocked as exc:
            raise MLBackendDeleteBlocked(exc.running_jobs) from exc
        except ManagedMutationBlocked as exc:
            raise GPUBackendManagedMutationBlocked(str(exc)) from exc
        except TopologyChanged as exc:
            from app.services.ml_routing.contracts import MLBackendQuiescenceError

            raise MLBackendQuiescenceError(exc.error_code, str(exc)) from exc

    async def create_registry(
        self, name: str, url: str, source: str = "manual", **kwargs
    ):
        unknown = set(kwargs) - (_REGISTRY_MUTABLE_FIELDS - {"name", "url"})
        if unknown:
            raise TypeError(f"unsupported ML backend fields: {sorted(unknown)}")
        extra = kwargs.get("extra_params")
        if has_reserved_plugin_metadata(extra):
            raise GPUBackendManagedMutationBlocked(
                "Plugin installation metadata is reserved for the installation owner"
            )
        validate_gpu_claim(
            kwargs.get("gpu_resource_id"),
            kwargs.get("vram_budget_mb"),
            extra_params=kwargs.get("extra_params"),
            config=settings,
        )
        if "auth_token" in kwargs:
            kwargs["auth_token"] = _encrypt_auth_token_for_storage(kwargs["auth_token"])
        return await self._topology_call(
            self._topology().create_registry(name, url, source=source, **kwargs)
        )

    async def create_pool(
        self, name: str, *, legacy_instance_id: uuid.UUID | None = None
    ):
        return await self._topology_call(
            self._topology().create_pool(name, legacy_instance_id=legacy_instance_id)
        )

    async def get_pool(self, pool_id: uuid.UUID):
        return await self._topology().get_pool(pool_id)

    async def list_pools(self):
        return await self._topology().list_pools()

    async def update_pool(
        self,
        pool_id: uuid.UUID,
        *,
        name: str | None = None,
        enabled: bool | None = None,
    ):
        return await self._topology_call(
            self._topology().update_pool(pool_id, name=name, enabled=enabled)
        )

    async def delete_pool(self, pool_id: uuid.UUID) -> bool:
        return await self._topology_call(self._topology().delete_pool(pool_id))

    async def _require_active_plugin(self, registry_id: uuid.UUID) -> None:
        row = await self.get_registry(registry_id)
        if row is None:
            raise HTTPException(404, detail="模型服务不存在")
        if not is_plugin_service_approved(
            row.extra_params, error_message=row.error_message
        ):
            raise HTTPException(409, detail="请先在插件市场接入并激活推理插件")

    async def add_pool_member(
        self,
        pool_id: uuid.UUID,
        registry_id: uuid.UUID,
        *,
        weight: int = 1,
        capability_snapshot: dict | None = None,
    ):
        await self._require_active_plugin(registry_id)
        return await self._topology_call(
            self._topology().add_pool_member(
                pool_id,
                registry_id,
                weight=weight,
                capability_snapshot=capability_snapshot,
            )
        )

    async def preview_capability_drift(
        self, pool_id: uuid.UUID, registry_id: uuid.UUID
    ):
        return await self._topology_call(
            self._topology().preview_capability_drift(pool_id, registry_id)
        )

    async def accept_capability_drift(
        self,
        pool_id: uuid.UUID,
        registry_id: uuid.UUID,
        *,
        expected_candidate_fingerprint: str,
        enable_pool: bool,
    ):
        await self._require_active_plugin(registry_id)
        return await self._topology_call(
            self._topology().accept_capability_drift(
                pool_id,
                registry_id,
                expected_candidate_fingerprint=expected_candidate_fingerprint,
                enable_pool=enable_pool,
            )
        )

    async def remove_pool_member(
        self,
        pool_id: uuid.UUID,
        registry_id: uuid.UUID,
        *,
        expected_topology=None,
    ) -> bool:
        return await self._topology_call(
            self._topology().remove_pool_member(
                pool_id, registry_id, expected_topology=expected_topology
            )
        )

    async def drain_pool_member(self, pool_id: uuid.UUID, registry_id: uuid.UUID):
        return await self._topology_call(
            self._topology().drain_pool_member(pool_id, registry_id)
        )

    async def resume_pool_member(self, pool_id: uuid.UUID, registry_id: uuid.UUID):
        await self._require_active_plugin(registry_id)
        return await self._topology_call(
            self._topology().resume_pool_member(pool_id, registry_id)
        )

    async def get_registry(self, registry_id: uuid.UUID) -> RegistryPublicFacts | None:
        """Return credential-free Registry facts for non-network consumers."""
        return await self._topology().get_registry(registry_id)

    async def get_by_url(self, url: str):
        return await self._topology().get_by_url(url)

    async def update(
        self,
        registry_id: uuid.UUID,
        *,
        preserve_manual_auth: bool = False,
        **kwargs,
    ):
        unknown = set(kwargs) - _REGISTRY_MUTABLE_FIELDS
        if unknown:
            raise TypeError(f"unsupported ML backend fields: {sorted(unknown)}")
        coordinator = self._topology()
        snapshot = await coordinator.registry_auth_snapshot(registry_id)
        if snapshot is None:
            return None
        row = await coordinator.get_registry(registry_id)
        if row is None:
            return None
        old_extra = row.extra_params
        new_extra = kwargs.get("extra_params", old_extra)
        if has_reserved_plugin_metadata(old_extra) or has_reserved_plugin_metadata(
            new_extra
        ):
            raise GPUBackendManagedMutationBlocked(
                "Plugin installation changes require the installation owner"
            )
        if preserve_manual_auth and snapshot["auth_method"] != "none":
            raise HTTPException(
                409,
                detail={
                    "error_code": "manual_auth_preserved",
                    "message": "实例已改为手动认证，已保留该配置；请刷新后查看。",
                },
            )
        if "url" in kwargs:
            url = kwargs["url"]
            if not isinstance(url, str) or not url:
                raise ValueError("url must not be null or empty")
            normalized_url = url.rstrip("/")
            conflict = await coordinator.get_by_url(normalized_url)
            if conflict is not None and conflict.id != row.id:
                raise MLBackendURLConflict(conflict.name)
            kwargs["url"] = normalized_url
        validate_gpu_claim(
            kwargs.get("gpu_resource_id", row.gpu_resource_id),
            kwargs.get("vram_budget_mb", row.vram_budget_mb),
            extra_params=kwargs.get("extra_params", row.extra_params),
            config=settings,
        )
        if "eviction_priority" in kwargs and kwargs["eviction_priority"] is None:
            raise ValueError("eviction_priority must not be null")
        if "auth_token" in kwargs:
            kwargs["auth_token"] = _encrypt_auth_token_for_storage(kwargs["auth_token"])
        return await self._topology_call(
            coordinator.update_registry(registry_id, expected_auth=snapshot, **kwargs)
        )

    async def validate_delete(self, registry_id: uuid.UUID) -> bool:
        return await self._topology_call(self._topology().validate_delete(registry_id))

    async def delete_with_topology(
        self, registry_id: uuid.UUID, *, expected_topology=None
    ):
        return await self._topology_call(
            self._topology().delete_registry(
                registry_id, expected_topology=expected_topology
            )
        )

    async def pool_id_for_registry(self, registry_id: uuid.UUID) -> uuid.UUID | None:
        return await self._topology().pool_id_for_registry(registry_id)

    async def _project_data_type(self, project_id: uuid.UUID) -> str | None:
        project = await get_workspace_project(self.db, project_id=project_id)
        return getattr(project, "data_type", None) if project is not None else None

    async def _active_removal_installation_ids(self) -> set[uuid.UUID]:
        from app.services.inference_project_availability import (
            active_removal_installation_ids,
        )
        from app.services.inference_topology_data import InferenceTopologyData

        return await active_removal_installation_ids(InferenceTopologyData(self.db))

    async def list_enabled_backend_facts_for_project(self, project_id: uuid.UUID):
        from app.services.inference_project_availability import (
            is_personal_edition,
            is_registry_available_for_project,
        )
        from app.services.inference_topology_data import InferenceTopologyData

        edition = "personal" if is_personal_edition() else "team"
        project_data_type = await self._project_data_type(project_id)
        removing_ids = await self._active_removal_installation_ids()
        topology = InferenceTopologyData(self.db)
        pools_by_id = {p.id: p for p in await topology.pool_catalog()}
        facts = await topology.project_backend_catalog(project_id)
        out = []
        for fact in facts:
            if edition == "team" and (
                fact.association is None or not fact.association.enabled
            ):
                continue
            pool = pools_by_id.get(fact.pool_id) if fact.pool_id else None
            assoc_enabled = (
                fact.association.enabled if fact.association is not None else None
            )
            if is_registry_available_for_project(
                edition=edition,
                association_enabled=assoc_enabled,
                pool_enabled=pool.enabled if pool is not None else True,
                traffic_state=fact.traffic_state,
                project_data_type=project_data_type,
                health_meta=fact.registry.health_meta,
                extra_params=fact.registry.extra_params,
                error_message=fact.registry.error_message,
                has_active_removal=fact.registry.id in removing_ids,
            ):
                out.append(fact)
        return out

    async def list_enabled_for_project(self, project_id: uuid.UUID):
        facts = await self.list_enabled_backend_facts_for_project(project_id)
        return [fact.registry for fact in facts]

    async def list_available_for_project(self, project_id: uuid.UUID):
        from dataclasses import replace

        from yoao.contracts.inference.topology import ProjectAssociationFacts
        from app.services.inference_project_availability import (
            is_personal_edition,
            is_registry_available_for_project,
        )
        from app.services.inference_topology_data import InferenceTopologyData

        edition = "personal" if is_personal_edition() else "team"
        project_data_type = await self._project_data_type(project_id)
        removing_ids = await self._active_removal_installation_ids()
        topology = InferenceTopologyData(self.db)
        pools_by_id = {p.id: p for p in await topology.pool_catalog()}
        facts = await topology.project_backend_catalog(project_id)
        items = []
        for fact in facts:
            params = fact.registry.extra_params
            if plugin_is_update_candidate(params) or plugin_status(params) is None:
                continue
            pool = pools_by_id.get(fact.pool_id) if fact.pool_id else None
            assoc = fact.association
            if edition == "personal":
                if assoc is None and fact.pool_id is not None:
                    if is_registry_available_for_project(
                        edition="personal",
                        association_enabled=None,
                        pool_enabled=pool.enabled if pool is not None else True,
                        traffic_state=fact.traffic_state,
                        project_data_type=project_data_type,
                        health_meta=fact.registry.health_meta,
                        extra_params=fact.registry.extra_params,
                        error_message=fact.registry.error_message,
                        has_active_removal=fact.registry.id in removing_ids,
                    ):
                        assoc = ProjectAssociationFacts(
                            id=uuid.uuid5(project_id, f"personal-auto:{fact.pool_id}"),
                            project_id=project_id,
                            pool_id=fact.pool_id,
                            enabled=True,
                            default_variants=None,
                            created_at=(
                                pool.created_at
                                if pool is not None
                                else fact.registry.created_at
                            ),
                            updated_at=(
                                pool.updated_at
                                if pool is not None
                                else fact.registry.updated_at
                            ),
                        )
                elif assoc is not None and assoc.enabled:
                    if not is_registry_available_for_project(
                        edition="personal",
                        association_enabled=True,
                        pool_enabled=pool.enabled if pool is not None else True,
                        traffic_state=fact.traffic_state,
                        project_data_type=project_data_type,
                        health_meta=fact.registry.health_meta,
                        extra_params=fact.registry.extra_params,
                        error_message=fact.registry.error_message,
                        has_active_removal=fact.registry.id in removing_ids,
                    ):
                        assoc = replace(assoc, enabled=False)
            elif assoc is not None and assoc.enabled:
                if not is_registry_available_for_project(
                    edition="team",
                    association_enabled=True,
                    pool_enabled=pool.enabled if pool is not None else True,
                    traffic_state=fact.traffic_state,
                    project_data_type=project_data_type,
                    health_meta=fact.registry.health_meta,
                    extra_params=fact.registry.extra_params,
                    error_message=fact.registry.error_message,
                    has_active_removal=fact.registry.id in removing_ids,
                ):
                    assoc = replace(assoc, enabled=False)
            items.append((fact.registry, assoc))
        return items

    async def list_pools_available_for_project(self, project_id: uuid.UUID):
        from dataclasses import replace

        from yoao.contracts.inference.topology import ProjectAssociationFacts
        from app.services.inference_project_availability import (
            is_personal_edition,
            is_registry_available_for_project,
        )
        from app.services.inference_topology_data import InferenceTopologyData

        edition = "personal" if is_personal_edition() else "team"

        project_data_type = await self._project_data_type(project_id)
        removing_ids = await self._active_removal_installation_ids()
        topology = InferenceTopologyData(self.db)
        backend_facts = await topology.project_backend_catalog(project_id)
        by_pool: dict[uuid.UUID, list] = {}
        for bf in backend_facts:
            if (
                bf.pool_id is not None
                and not plugin_is_update_candidate(bf.registry.extra_params)
                and plugin_status(bf.registry.extra_params) is not None
            ):
                by_pool.setdefault(bf.pool_id, []).append(bf)
        pool_facts = await topology.project_pool_catalog(project_id)
        out = []
        for pf in pool_facts:
            assoc = pf.association
            members = by_pool.get(pf.pool.id, [])
            if not members:
                continue
            any_member_available = pf.pool.enabled and any(
                is_registry_available_for_project(
                    edition=edition,
                    association_enabled=assoc.enabled if assoc is not None else None,
                    pool_enabled=pf.pool.enabled,
                    traffic_state=m.traffic_state,
                    project_data_type=project_data_type,
                    health_meta=m.registry.health_meta,
                    extra_params=m.registry.extra_params,
                    error_message=m.registry.error_message,
                    has_active_removal=m.registry.id in removing_ids,
                )
                for m in members
            )
            if edition == "personal" and assoc is None and any_member_available:
                assoc = ProjectAssociationFacts(
                    id=uuid.uuid5(project_id, f"personal-auto:{pf.pool.id}"),
                    project_id=project_id,
                    pool_id=pf.pool.id,
                    enabled=True,
                    default_variants=None,
                    created_at=pf.pool.created_at,
                    updated_at=pf.pool.updated_at,
                )
            elif assoc is not None and assoc.enabled and not any_member_available:
                assoc = replace(assoc, enabled=False)
            out.append((pf.pool, pf.member_count, assoc))
        return out

    async def set_pool_enabled(
        self,
        project_id: uuid.UUID,
        pool_id: uuid.UUID,
        enabled: bool,
        **overrides,
    ):
        return await self._topology_call(
            self._topology().set_pool_enabled(project_id, pool_id, enabled, **overrides)
        )

    async def get_assoc(self, project_id: uuid.UUID, registry_id: uuid.UUID):
        return await self._topology().get_assoc(project_id, registry_id)

    async def is_enabled(self, project_id: uuid.UUID, registry_id: uuid.UUID) -> bool:
        from app.services.inference_project_availability import (
            is_personal_edition,
            is_registry_available_for_project,
        )
        from app.services.inference_topology_data import InferenceTopologyData

        edition = "personal" if is_personal_edition() else "team"
        topology = InferenceTopologyData(self.db)
        assoc = await topology.project_assoc_for_registry(project_id, registry_id)
        if edition == "team":
            if not (assoc and assoc.enabled):
                return False
        elif assoc is not None and assoc.enabled is False:
            return False
        registry = await topology.registry_facts(registry_id)
        if registry is None:
            return False
        removing_ids = await self._active_removal_installation_ids()
        pool = await topology.pool_for_registry(registry_id)
        members = await topology.pool_members(pool.id) if pool else []
        member = next((m for m in members if m.registry_id == registry_id), None)
        project_data_type = await self._project_data_type(project_id)
        return is_registry_available_for_project(
            edition=edition,
            association_enabled=assoc.enabled if assoc is not None else None,
            pool_enabled=pool.enabled if pool is not None else True,
            traffic_state=member.traffic_state if member is not None else None,
            project_data_type=project_data_type,
            health_meta=registry.health_meta,
            extra_params=registry.extra_params,
            error_message=registry.error_message,
            has_active_removal=registry_id in removing_ids,
        )

    async def set_enabled(
        self,
        project_id: uuid.UUID,
        registry_id: uuid.UUID,
        enabled: bool,
        *,
        nowait: bool = False,
        **overrides,
    ):
        return await self._topology_call(
            self._topology().set_enabled(project_id, registry_id, enabled, **overrides)
        )

    async def unload(
        self, registry_id: uuid.UUID, *, expected_topology=None
    ) -> dict | None:
        from app.services.inference_backend_control import backend_control_service

        return await backend_control_service(self.db).unload(
            registry_id, expected_topology=expected_topology
        )

    async def reload(
        self,
        registry_id: uuid.UUID,
        sam_variant: str | None = None,
        dino_variant: str | None = None,
        modality: str | None = None,
        task_type: str | None = None,
    ) -> dict | None:
        from app.services.inference_backend_control import backend_control_service

        return await backend_control_service(self.db).reload(
            registry_id,
            sam_variant=sam_variant,
            dino_variant=dino_variant,
            modality=modality,
            task_type=task_type,
        )

    async def warmup(self, registry_id: uuid.UUID, body: dict) -> dict | None:
        """协议 §4.4 · 转发 /warmup. body 原样上抛 backend, 各 backend schema 不同."""
        from app.services.inference_backend_control import backend_control_service

        return await backend_control_service(self.db).warmup(registry_id, body)

    async def check_health(
        self,
        registry_id: uuid.UUID,
        *,
        gpu_health_challenge: str | None = None,
    ) -> bool:
        from app.services.inference_backend_control import backend_control_service

        return await backend_control_service(self.db).check_health(
            registry_id, gpu_health_challenge=gpu_health_challenge
        )

    async def get_interactive_backend(self, project_id: uuid.UUID):
        enabled = await self.list_enabled_for_project(project_id)
        return next(
            (b for b in enabled if b.is_interactive and b.state == "connected"),
            None,
        )

    async def get_project_backend(self, project_id: uuid.UUID):
        project = await get_workspace_project(self.db, project_id=project_id)
        primary_pool_id = project.ml_backend_pool_id if project is not None else None
        enabled = await self.list_enabled_for_project(project_id)
        if primary_pool_id is not None:
            pool = await self._topology().get_pool(primary_pool_id)
            if pool is not None and pool.legacy_instance_id is not None:
                match = next(
                    (b for b in enabled if b.id == pool.legacy_instance_id), None
                )
                if match is not None:
                    return match
        return next(
            (b for b in enabled if b.is_interactive and b.state == "connected"),
            None,
        )

    async def get_tracker_backend(self, project_id: uuid.UUID, model_key: str):
        return await self.get_tracker_backend_for_capabilities(project_id, [model_key])

    async def get_tracker_backend_for_capabilities(
        self, project_id: uuid.UUID, model_keys: list[str]
    ):
        project = await get_workspace_project(self.db, project_id=project_id)
        primary_pool_id = project.ml_backend_pool_id if project is not None else None
        required = set(model_keys)
        if not required:
            return None
        enabled = await self.list_enabled_for_project(project_id)
        supporting = [
            backend
            for backend in enabled
            if backend.state == "connected"
            and required.issubset(
                set(
                    ((backend.health_meta or {}).get("capabilities") or {}).get(
                        "supported_trackers"
                    )
                    or []
                )
            )
        ]
        if not supporting:
            return None
        if primary_pool_id is not None:
            pool = await self._topology().get_pool(primary_pool_id)
            bound_id = pool.legacy_instance_id if pool is not None else None
            if bound_id is not None:
                for backend in supporting:
                    if backend.id == bound_id:
                        return backend
        return supporting[0]
