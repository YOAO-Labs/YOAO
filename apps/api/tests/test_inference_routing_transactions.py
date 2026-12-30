"""Real HTTP routing must commit its own receipt, never the caller's transaction."""

import asyncio
from contextlib import asynccontextmanager
from datetime import UTC, datetime
import json
from pathlib import Path
from uuid import uuid4

from fastapi import FastAPI
import httpx
import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker
import uvicorn
from yoao_inference.pipeline_server import PipelineHttpServer
from yoao_inference.plugin_credential_crypto import encrypt_plugin_token
from yoao_inference.routing_runtime import RoutingRuntime
from yoao.contracts.inference.master_key import (
    INFERENCE_KEY_FILE_ENV_VAR,
    generate_master_key,
    write_derived_credential_file,
)
from yoao.contracts.inference.routing import make_routing_command
from yoao.contracts.inference.routing_client import RoutingHttpClient
from yoao.contracts.protocol_v2.routing_runtime import (
    install_backend_routing_controller,
)

from tests.conftest import create_registry_with_pool
from tests.plugin_catalog_fixtures import active_plugin_extra_params
from tests.factory import create_user
from tests.grant_script import apply_grant_script, named_login

ROOT = Path(__file__).resolve().parents[3]


class _DropOneAck(PipelineHttpServer):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.requests = []
        self.drop_next = False

    async def _dispatch(self, method, path, headers, body):
        self.requests.append((method, path))
        return await super()._dispatch(method, path, headers, body)

    async def _write_bytes(self, writer, status, body, *, keep_alive=False):
        if self.drop_next and status == 200:
            self.drop_next = False
            writer.close()
            return
        await super()._write_bytes(writer, status, body, keep_alive=keep_alive)


@pytest.fixture
async def routing_owner(grant_engine, unused_tcp_port):
    async with named_login(grant_engine, "yoao_inference_routing_client") as (
        role,
        password,
    ):
        applied = await apply_grant_script(
            grant_engine.url,
            ROOT / "infra/docker/pg-inference-grants.sql",
            {"inference_owner": "inference_code", "inference_routing_role": role},
            capability="routing",
        )
        assert applied.returncode == 0, applied.stderr
        dsn = grant_engine.url.set(username=role, password=password)
        runtime = RoutingRuntime(dsn.render_as_string(hide_password=False))
        token = uuid4().hex
        server = _DropOneAck(
            manager=None,
            data=None,
            control_token=None,
            port=unused_tcp_port,
            routing_manager=runtime,
            routing_control_token=token,
        )
        try:
            assert await runtime.readiness()
            await server.start()
            yield (
                RoutingHttpClient(f"http://127.0.0.1:{unused_tcp_port}", token),
                server,
            )
        finally:
            await server.close()
            await runtime.close()


@asynccontextmanager
async def _backend(registry_id, token, port):
    app = FastAPI()
    calls = []

    @app.post("/predict")
    async def predict(payload: dict):
        calls.append(payload)
        return {"accepted": True}

    install_backend_routing_controller(
        app, registry_id=registry_id, control_token=token, environ={}
    )
    server = uvicorn.Server(
        uvicorn.Config(
            app, host="127.0.0.1", port=port, lifespan="off", log_config=None
        )
    )
    task = asyncio.create_task(server.serve())
    try:
        async with asyncio.timeout(10):
            while not server.started:
                if task.done():
                    task.result()
                    pytest.fail("Backend stopped before readiness")
                await asyncio.sleep(0.01)
        yield calls
    finally:
        server.should_exit = True
        await asyncio.wait_for(task, timeout=10)


@pytest.mark.asyncio
async def test_begin_recovers_lost_http_ack_without_committing_the_issuing_transaction(
    grant_engine, routing_owner, unused_tcp_port_factory, tmp_path, monkeypatch
):
    client, server = routing_owner
    sessions = async_sessionmaker(grant_engine, expire_on_commit=False)
    registry_id, attempt_id = uuid4(), uuid4()
    backend_port = unused_tcp_port_factory()
    key = generate_master_key()
    key_path = write_derived_credential_file(tmp_path / "inference.key", key)
    monkeypatch.setenv(INFERENCE_KEY_FILE_ENV_VAR, str(key_path))
    token = uuid4().hex
    extra = active_plugin_extra_params()
    plugin = extra["plugin"]
    plugin["installation_id"] = str(registry_id)
    plugin["execution_mode"] = "container"
    plugin["manifest"].update(
        execution_mode="container",
        artifact="registry.example/plugin@sha256:" + "a" * 64,
        entrypoint=["python", "-m", "plugin"],
        resource={"device": "cpu", "memory_mb": 128},
        asset_manifest_sha256="b" * 64,
    )
    identity = {
        "url": f"http://127.0.0.1:{backend_port}",
        "auth_method": "token",
        "auth_token": encrypt_plugin_token(token, key),
        "gpu_resource_id": None,
        "extra_params": {**extra, "max_concurrency": 2},
    }
    async with sessions.begin() as db:
        await create_registry_with_pool(
            db,
            id=registry_id,
            name=f"route-{registry_id}",
            enabled_pool=True,
            is_interactive=False,
            last_checked_at=datetime.now(UTC),
            health_meta={
                "compute": {"configured_device": "cpu"},
                "capabilities": {"model_version": "routing-test"},
            },
            **identity,
        )

    async with _backend(registry_id, token, backend_port) as calls:
        reconcile = make_routing_command(
            "reconcile", {"registry_id": str(registry_id), "control_id": str(uuid4())}
        )
        reconciled = await client.execute(reconcile)
        assert reconciled.result.phase == "completed"
        acquired = await client.execute(
            make_routing_command(
                "acquire",
                {
                    "pool_id": None,
                    "registry_id": str(registry_id),
                    "project_id": None,
                    "mode": "direct",
                    "required_instance_id": str(registry_id),
                    "owner": "api:routing-transaction",
                    "operation": "predict",
                },
            )
        )
        scope = acquired.result
        async with sessions() as caller:
            user = await create_user(
                caller, "employee", f"{attempt_id}@example.test", "Uncommitted"
            )
            user_id = user.id
            xid = await caller.scalar(text("SELECT pg_current_xact_id()::text"))
            subject = await caller.scalar(
                text(
                    "SELECT yoao_inference_routing_v1.routing_step('capture_transport_subject', :args)"
                ),
                {
                    "args": json.dumps(
                        {
                            "parent_kind": "scope",
                            "parent_id": str(scope.id),
                            "capability": scope.capability,
                            "attempt_id": str(attempt_id),
                            "transport_identity": identity,
                        }
                    )
                },
            )
            assert subject["status"] == "ok"
            begin = make_routing_command(
                "begin",
                {
                    "scope_id": str(scope.id),
                    "capability": scope.capability,
                    "attempt_id": str(attempt_id),
                    "method": "POST",
                    "path": "/predict",
                    "transport_subject": subject["subject"],
                },
            )
            server.requests.clear()
            server.drop_next = True
            reply = await client.execute(begin)
            assert not server.drop_next
            assert server.requests == [
                ("POST", "/v1/routes/command"),
                ("POST", "/v1/routes/status"),
            ]
            assert reply.state == "committed"
            assert reply.result.attempt_id == attempt_id
            async with grant_engine.connect() as observer:
                assert (
                    await observer.scalar(
                        text("SELECT pg_xact_status(CAST(:xid AS xid8))"),
                        {"xid": int(xid)},
                    )
                    == "in progress"
                )
            await caller.rollback()

        async with grant_engine.connect() as observer:
            assert (
                await observer.scalar(
                    text("SELECT id FROM public.users WHERE id=:id"), {"id": user_id}
                )
                is None
            )
            attempts = await observer.scalars(
                text(
                    "SELECT id FROM yoao_inference_routing_v1.attempts WHERE scope_id=:scope"
                ),
                {"scope": scope.id},
            )
            assert attempts.all() == [attempt_id]
            assert (
                await observer.scalar(
                    text(
                        "SELECT operation FROM yoao_inference_routing_v1.command_receipts WHERE id=:id"
                    ),
                    {"id": begin.request_id},
                )
                == "begin"
            )
        async with httpx.AsyncClient(
            base_url=identity["url"], trust_env=False
        ) as backend:
            assert (await backend.post("/predict", json={})).status_code == 401
            response = await backend.post(
                "/predict", json={"frame": 7}, headers=reply.result.headers
            )
            assert response.status_code == 200
            assert calls == [{"frame": 7}]
