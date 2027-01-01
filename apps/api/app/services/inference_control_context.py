"""Caller-owned logical routing bindings for registered Inference control RPCs."""

from __future__ import annotations

import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass

from yoao.contracts.inference.backend_control import BACKEND_CONTROL_ENDPOINTS
from yoao.contracts.inference.backend_control_client import BackendControlHttpClient
from yoao.contracts.inference.backend_endpoint import BackendEndpointBinding
from app.modules.workspace.config import secret_source

from app.config import settings
from app.services.ml_routing.authority import RoutingAuthority, lifecycle_control


def backend_control_http_client() -> BackendControlHttpClient:
    return BackendControlHttpClient(
        settings.inference_backend_control_url,
        secret_source(
            settings.inference_backend_control_token,
            settings.inference_backend_control_token_file,
        ),
    )


@dataclass(frozen=True)
class _OperationContext:
    request_id: uuid.UUID
    binding: BackendEndpointBinding | None
    client: BackendControlHttpClient
    db: object

    async def commit_before_io(self) -> None:
        await self.db.commit()


def backend_control_operation_context_factory(db):
    @asynccontextmanager
    async def operation_context(operation, registry_id, *, expected_topology=None):
        if operation not in BACKEND_CONTROL_ENDPOINTS:
            raise ValueError("Unsupported registered backend control operation")
        _, binding_kind = BACKEND_CONTROL_ENDPOINTS[operation]
        request_id = uuid.uuid4()
        client = backend_control_http_client()
        if binding_kind is None:
            yield _OperationContext(request_id, None, client, db)
        elif binding_kind == "control":
            async with lifecycle_control(
                db,
                registry_id,
                "unload" if operation == "terminal_drain" else operation,
                expected_topology=expected_topology,
            ) as control_binding:
                control = control_binding.control
                binding = BackendEndpointBinding(
                    kind="control",
                    scope_id=None,
                    control_id=control.control_id,
                    attempt_id=request_id,
                    capability=control.capability,
                )
                yield _OperationContext(request_id, binding, client, db)
        else:
            authority = RoutingAuthority()
            scope = await authority.acquire(
                registry_id=registry_id,
                mode="direct",
                owner=f"backend-control:{operation}",
                operation="backend_http",
            )
            succeeded = False
            try:
                binding = BackendEndpointBinding(
                    kind="scope",
                    scope_id=scope.id,
                    control_id=None,
                    attempt_id=request_id,
                    capability=scope.capability,
                )
                yield _OperationContext(request_id, binding, client, db)
                succeeded = True
            finally:
                await authority.close(scope, "success" if succeeded else "cancel")

    return operation_context
