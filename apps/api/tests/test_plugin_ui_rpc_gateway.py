"""Exercise plugin UI RPC through the actual HTTP gateway and native topology reads."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field, replace
import json
from typing import Awaitable, Callable
from uuid import UUID, uuid4

import httpx
import pytest
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from yoao.contracts.inference.backend_control import (
    BACKEND_CONTROL_PROTOCOL,
    BackendControlFailure,
    BackendControlReply,
    BackendControlRequest,
)
from yoao.contracts.inference.backend_control_client import BackendControlUnavailable
from yoao.contracts.inference.plugin import PluginInstallationResponse
from yoao.contracts.plugin.ui import (
    PLUGIN_UI_MAX_PAYLOAD_BYTES,
    PLUGIN_UI_VIEW_PROTOCOL,
)

from app.config import settings
from app.db.models.annotation import Annotation
from app.db.models.audit_log import AuditLog
from app.db.models.dataset import Dataset, DatasetItem, VideoSegment
from app.db.models.project import Project
from app.db.models.project_member import ProjectMember
from app.db.models.task import Task
from app.db.models.user import User
from app.deps import get_db
from app.services import inference_control_context, plugin_rpc_proxy
from app.services.audit import AuditAction
from app.services.inference_topology_data import InferenceTopologyData
from tests.factory import (
    create_api_key,
    create_batch,
    create_membership,
    create_project,
    create_task,
)
from tests.raster_mask_support import (
    consumer_mask_storage as consumer_mask_storage,
    harness as harness,
)
from tests.test_plugin_ui_rpc_and_upgrades import (
    _make_installation_response,
    _sample_ui,
    _valid_view,
)

pytestmark = pytest.mark.asyncio
_METHOD = "inspect_required_attributes"
_BACKEND_CREDENTIAL = "test-inference-only-secret"


@dataclass
class _InferenceTransport:
    calls: list[BackendControlRequest] = field(default_factory=list)
    on_call: Callable[[], Awaitable[None]] | None = None
    failure: BackendControlFailure | None = None
    view: dict = field(default_factory=_valid_view)
    proposal: dict | None = None

    async def execute(self, request: BackendControlRequest) -> BackendControlReply:
        self.calls.append(request)
        if self.on_call is not None:
            await self.on_call()
        return BackendControlReply(
            schema=BACKEND_CONTROL_PROTOCOL,
            request_id=request.request_id,
            error=self.failure,
            result=None
            if self.failure
            else (
                {"proposal": self.proposal} if self.proposal else {"view": self.view}
            ),
        )


@dataclass
class _Gateway:
    client: httpx.AsyncClient
    db: AsyncSession
    user: User
    project: Project
    member: ProjectMember
    task: Task
    installation: PluginInstallationResponse
    pool_id: UUID
    token: str
    transport: _InferenceTransport

    @property
    def url(self) -> str:
        return f"/api/v1/projects/{self.project.id}/plugins/{self.installation.registry_id}/rpc/"

    async def invoke(
        self, *, method: str = _METHOD, token: str | None = None, **payload
    ) -> httpx.Response:
        return await self.client.post(
            self.url + method,
            json={
                "task_id": str(self.task.id),
                "panel_id": "inspect",
                "installation_revision": self.installation.installation.revision,
                **payload,
            },
            headers={"Authorization": f"Bearer {token or self.token}"},
        )

    async def panels(self) -> httpx.Response:
        return await self.client.get(
            f"/api/v1/projects/{self.project.id}/plugin-ui/panels",
            headers={"Authorization": f"Bearer {self.token}"},
        )


async def _seed_installation(
    db: AsyncSession, project_id: UUID, installation: PluginInstallationResponse
) -> UUID:
    ident = installation.registry_id
    await db.execute(
        text(
            "INSERT INTO public.ml_backend_registry "
            "(id, name, url, state, auth_method, auth_token, extra_params) "
            "VALUES (:id, :name, :url, 'connected', 'bearer', :token, CAST(:extra AS jsonb))"
        ),
        {
            "id": ident,
            "name": f"QC {ident.hex}",
            "url": f"http://127.0.0.1:8091/{ident.hex}",
            "token": _BACKEND_CREDENTIAL,
            "extra": json.dumps(
                {"plugin": installation.installation.model_dump(mode="json")}
            ),
        },
    )
    data = InferenceTopologyData(db)
    pool_id = uuid4()
    await data.create_singleton_pool(
        ident, pool_id, f"QC {ident.hex}", {"models": ["attribute-qc-rules"]}, "qc"
    )
    await data.create_singleton_member(ident, pool_id, uuid4())
    await data.patch_pool(pool_id, {"enabled": True})
    await data.set_project_pool_enablement(project_id, pool_id, True, {})
    return pool_id


@pytest.fixture
async def gateway(db_session, httpx_client, super_admin, annotator, monkeypatch):
    monkeypatch.setattr(settings, "yoao_edition", "team")
    monkeypatch.setattr(settings, "assets_media_url", None)
    transport = _InferenceTransport()
    monkeypatch.setattr(
        inference_control_context, "backend_control_http_client", lambda: transport
    )
    monkeypatch.setattr(plugin_rpc_proxy.rpc_audits, "enqueue", [].append)
    await db_session.execute(
        text(
            "INSERT INTO yoao_inference_backend_endpoint_v1.endpoint_secret (singleton, secret) "
            "VALUES (true, public.gen_random_bytes(32)) ON CONFLICT DO NOTHING"
        )
    )
    owner, _ = super_admin
    user, token = annotator
    project = await create_project(db_session, owner_id=owner.id)
    member = await create_membership(
        db_session, project_id=project.id, user_id=user.id, role="annotator"
    )
    task = await create_task(db_session, project_id=project.id, status="in_progress")
    task.assignee_id = user.id
    installation = _make_installation_response(
        ui=_sample_ui(require_input=True), revision=2
    )
    pool_id = await _seed_installation(db_session, project.id, installation)
    return _Gateway(
        httpx_client,
        db_session,
        user,
        project,
        member,
        task,
        installation,
        pool_id,
        token,
        transport,
    )


@pytest.mark.parametrize("chunked", [False, True])
async def test_analysis_body_bounded_before_json_parsing(httpx_client, chunked):
    url = f"/api/v1/projects/{uuid4()}/plugins/{uuid4()}/image-analysis/analyze"
    invalid_json = b"[" * PLUGIN_UI_MAX_PAYLOAD_BYTES

    async def chunks():
        yield invalid_json
        yield b"["

    response = await httpx_client.post(
        url,
        content=chunks() if chunked else invalid_json + b"[",
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 413
    assert response.json()["detail"]["max_bytes"] == 256 * 1024


async def test_slow_audit_holds_one_lease_and_drains_the_last_partial_batch(
    monkeypatch,
):
    audits = plugin_rpc_proxy._RpcAuditBuffer()
    blocked = asyncio.Event()
    release = asyncio.Event()
    written = []
    concurrent = 0
    peak = 0

    async def persist(rows):
        nonlocal concurrent, peak
        concurrent += 1
        peak = max(peak, concurrent)
        blocked.set()
        await release.wait()
        written.extend(row["request_id"] for row in rows)
        concurrent -= 1

    monkeypatch.setattr(plugin_rpc_proxy, "_flush_rpc_audit_batch", persist)
    size = plugin_rpc_proxy._AUDIT_BATCH_MAX
    for index in range(size):
        audits.enqueue({"request_id": index})
    await asyncio.wait_for(blocked.wait(), timeout=1)
    for index in range(size, 2 * size + 1):
        audits.enqueue({"request_id": index})
    asyncio.get_running_loop().call_soon(release.set)
    await audits.drain()
    assert peak == 1
    assert written == list(range(2 * size + 1))


@pytest.mark.parametrize("revision, expected", [(2, 200), (1, 409)])
async def test_rpc_releases_transaction_before_response(
    gateway, app_module, monkeypatch, revision, expected
):
    connection = await gateway.db.connection()
    sessions = []

    async def request_db():
        async with AsyncSession(
            connection, join_transaction_mode="create_savepoint"
        ) as db:
            sessions.append(db)
            yield db

    async def observe_response(scope, receive, send):
        async def checked_send(message):
            if message["type"] == "http.response.start":
                assert len(sessions) == 1
                assert not sessions[0].in_transaction()
            await send(message)

        await app_module(scope, receive, checked_send)

    monkeypatch.setitem(app_module.dependency_overrides, get_db, request_db)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=observe_response), base_url="http://test"
    ) as client:
        response = await replace(gateway, client=client).invoke(
            installation_revision=revision
        )
    assert response.status_code == expected, response.text


async def test_discovery_and_opening_use_frozen_installation_and_tool_schema(gateway):
    direct = _make_installation_response(execution_mode="direct")
    await _seed_installation(gateway.db, gateway.project.id, direct)
    panels = await gateway.panels()
    assert panels.status_code == 200, panels.text
    assert [p["installation_id"] for p in panels.json()["panels"]] == [
        str(gateway.installation.registry_id)
    ]
    assert _BACKEND_CREDENTIAL not in panels.text and "127.0.0.1" not in panels.text
    for registry_id, status in ((direct.registry_id, 403), (uuid4(), 404)):
        url = gateway.url.replace(
            str(gateway.installation.registry_id), str(registry_id)
        )
        unavailable = await gateway.client.post(
            url + _METHOD,
            json={
                "task_id": str(gateway.task.id),
                "panel_id": "inspect",
                "installation_revision": 1,
            },
            headers={"Authorization": f"Bearer {gateway.token}"},
        )
        assert unavailable.status_code == status, unavailable.text

    gateway.project.label_config = {"labels": [{"name": "legacy"}]}
    gateway.project.tool_bindings = {
        "region": {"enabled": True, "classes": [{"name": "person"}]},
        "bbox": {
            "enabled": True,
            "classes": [{"name": "person"}],
            "attribute_schema": {
                "fields": [
                    {
                        "key": "occluded",
                        "label": "Occlusion",
                        "type": "select",
                        "required": True,
                        "options": [{"value": "none", "label": "None"}],
                    }
                ]
            },
        },
    }
    annotation = Annotation(
        task_id=gateway.task.id,
        project_id=gateway.project.id,
        user_id=gateway.user.id,
        tool_unit_id="bbox",
        annotation_type="bbox",
        class_name="person",
        geometry={"type": "bbox", "x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2},
        attributes={},
    )
    gateway.db.add(annotation)
    await gateway.db.flush()

    opened = await gateway.invoke(
        selected_annotation_ids=[str(uuid4()), str(annotation.id)]
    )
    assert opened.status_code == 200, opened.text
    assert opened.json()["view"]["nodes"][0]["type"] == "metric_row"
    (outbound,) = gateway.transport.calls
    assert outbound.endpoint_subject.registry_id == gateway.installation.registry_id
    envelope = outbound.body["payload"]
    assert envelope["selection"]["selected_ids"] == [str(annotation.id)]
    assert envelope["task"]["label_schema"] == [
        {
            "name": "person",
            "attributes": [
                {
                    "name": "occluded",
                    "type": "select",
                    "required": True,
                    "options": ["none"],
                }
            ],
        }
    ]
    wire = json.dumps(envelope)
    assert gateway.token not in wire and _BACKEND_CREDENTIAL not in wire
    assert envelope["input"] == {"only_missing": True}

    trial = await plugin_rpc_proxy.run_candidate_ui_synthetic_trial(
        gateway.db,
        gateway.installation.registry_id,
        expected_revision=2,
        installation=gateway.installation,
    )
    assert trial["passed"], trial
    trial_envelope = gateway.transport.calls[-1].body["payload"]
    assert trial_envelope["trial"] is True
    assert trial_envelope["task"]["id"] != envelope["task"]["id"]
    assert trial_envelope["input"] == envelope["input"]


@pytest.mark.parametrize(
    ("change", "status"),
    [
        ("account", 401),
        ("membership", 404),
        ("task_assignment", 404),
        ("batch_assignment", 404),
        ("project_enablement", 403),
        ("pool_enablement", 403),
        ("member_draining", 403),
        ("member_detached", 403),
        ("removal", 403),
        ("revision", 409),
    ],
)
async def test_rpc_discards_views_after_live_revocation(
    gateway, monkeypatch, change, status
):
    db = gateway.db
    data = InferenceTopologyData(db)
    registry_id = gateway.installation.registry_id
    if change == "batch_assignment":
        batch = await create_batch(
            db, project_id=gateway.project.id, status="annotating"
        )
        batch.annotator_id = gateway.user.id
        gateway.task.batch_id = batch.id
        gateway.task.assignee_id = None
    if change == "member_detached":
        monkeypatch.setattr(settings, "yoao_edition", "personal")
        monkeypatch.setattr(settings, "local_session_allowed_hosts", ["test"])

    async def revoke():
        if change == "account":
            gateway.user.is_active = False
        elif change == "membership":
            await db.delete(gateway.member)
        elif change == "task_assignment":
            gateway.task.assignee_id = gateway.project.owner_id
        elif change == "batch_assignment":
            batch.annotator_id = gateway.project.owner_id
        elif change == "project_enablement":
            await data.set_project_pool_enablement(
                gateway.project.id, gateway.pool_id, False, {}
            )
        elif change == "pool_enablement":
            await data.patch_pool(gateway.pool_id, {"enabled": False})
        elif change == "member_draining":
            await data.drain_member(gateway.pool_id, registry_id)
        elif change == "member_detached":
            await db.execute(
                text(
                    "DELETE FROM public.ml_backend_pool_members WHERE registry_id = :id"
                ),
                {"id": registry_id},
            )
        elif change == "removal":
            await data.enqueue_plugin_removal_job(
                {
                    "installation_id": str(registry_id),
                    "registry_id": str(registry_id),
                    "removal_kind": "disconnect",
                    "execution_mode": "container",
                    "expected_revision": 2,
                    "status": "queued",
                }
            )
        else:
            await db.execute(
                text(
                    "UPDATE public.ml_backend_registry SET extra_params = "
                    "jsonb_set(extra_params, '{plugin,revision}', '3') WHERE id = :id"
                ),
                {"id": registry_id},
            )
        await db.flush()

    gateway.transport.on_call = revoke
    response = await gateway.invoke()
    assert len(gateway.transport.calls) == 1, response.text
    assert response.status_code == status, response.text
    assert "view" not in response.json()

    gateway.transport.on_call = None
    response = await gateway.invoke()
    assert response.status_code == status, response.text
    assert len(gateway.transport.calls) == 1
    if change in {
        "project_enablement",
        "pool_enablement",
        "member_draining",
        "member_detached",
        "removal",
    }:
        panels = await gateway.panels()
        assert panels.status_code == 200, panels.text
        assert not panels.json()["panels"]


async def test_rpc_enforces_task_scope_body_and_declared_method(gateway, reviewer):
    outsider, outsider_token = reviewer
    inaccessible = await create_task(gateway.db, project_id=gateway.project.id)
    inaccessible.assignee_id = outsider.id
    other_project = await create_project(gateway.db, owner_id=gateway.project.owner_id)
    cross_project_task = await create_task(gateway.db, project_id=other_project.id)
    _, api_key = await create_api_key(
        gateway.db, gateway.user.id, "task reader", ["tasks:read"]
    )

    for status, kwargs in (
        (404, {"token": outsider_token}),
        (404, {"task_id": str(inaccessible.id)}),
        (404, {"task_id": str(cross_project_task.id)}),
        (403, {"method": "undeclared"}),
        (403, {"token": api_key}),
        (422, {"input": {"forged": "value"}}),
        (422, {"frame_index": 0}),
        (413, {"input": {"oversized": "x" * PLUGIN_UI_MAX_PAYLOAD_BYTES}}),
    ):
        response = await gateway.invoke(**kwargs)
        assert response.status_code == status, response.text
    assert not gateway.transport.calls


async def _video_task(gateway):
    gateway.project.data_type = "video"
    gateway.task.file_type = "video"
    dataset = Dataset(
        display_id=f"DS-{uuid4().hex[:12]}",
        name="QC video",
        data_type="video",
        created_by=gateway.project.owner_id,
    )
    gateway.db.add(dataset)
    await gateway.db.flush()
    item = DatasetItem(
        dataset_id=dataset.id,
        file_name="video.mp4",
        file_path="qc/video.mp4",
        file_type="video",
        width=640,
        height=360,
        media_materialized_generation=1,
        metadata_={"video": {"width": 640, "height": 360, "frame_count": 5}},
    )
    gateway.db.add(item)
    await gateway.db.flush()
    gateway.task.dataset_item_id = item.id
    return item


async def test_rpc_validates_video_frames_using_current_assets_summary(gateway):
    item = await _video_task(gateway)
    segment = VideoSegment(
        dataset_item_id=item.id, segment_index=0, start_frame=1, end_frame=6
    )
    gateway.db.add(segment)
    await gateway.db.flush()

    for status, frame, segment_id in (
        (404, 1, uuid4()),
        (422, 0, segment.id),
        (422, 5, None),
        (422, 5, segment.id),
        (200, 4, segment.id),
    ):
        response = await gateway.invoke(
            frame_index=frame,
            video_segment_id=str(segment_id) if segment_id else None,
        )
        assert response.status_code == status, response.text
    assert len(gateway.transport.calls) == 1

    item.media_materialized_generation = 0
    response = await gateway.invoke(frame_index=4)
    assert response.status_code == 503, response.text
    assert len(gateway.transport.calls) == 1

    gateway.task.status = "review"
    response = await gateway.invoke()
    assert response.status_code == 403, response.text
    assert len(gateway.transport.calls) == 1


@pytest.mark.parametrize(
    ("outcome", "status"),
    [("plugin_rpc_timeout", 504), ("inference_unavailable", 502), ("ok", 200)],
)
async def test_rpc_audit_survives_request_session_close(
    gateway, app_module, monkeypatch, outcome, status
):
    sessions = async_sessionmaker(
        await gateway.db.connection(), join_transaction_mode="create_savepoint"
    )

    async def request_db():
        async with sessions() as db:
            yield db

    async def unavailable():
        raise BackendControlUnavailable()

    if outcome == "plugin_rpc_timeout":
        gateway.transport.failure = BackendControlFailure(code=outcome, status_code=504)
    elif outcome == "inference_unavailable":
        gateway.transport.on_call = unavailable

    audits = plugin_rpc_proxy._RpcAuditBuffer()
    monkeypatch.setattr(plugin_rpc_proxy, "rpc_audits", audits)
    monkeypatch.setattr("app.db.base.async_session", sessions)
    monkeypatch.setitem(app_module.dependency_overrides, get_db, request_db)
    response = await gateway.invoke()
    await audits.drain()
    assert response.status_code == status, response.text
    async with sessions() as reader:
        row = (
            await reader.scalars(
                select(AuditLog).where(
                    AuditLog.request_id == response.headers["x-request-id"]
                )
            )
        ).one()
        assert row.action == AuditAction.PLUGIN_UI_RPC_INVOKE.value
        assert row.status_code == status
        assert row.actor_id == gateway.user.id
        assert row.target_id == str(gateway.installation.registry_id)
        assert row.detail_json["outcome"] == outcome
        assert row.detail_json["task_id"] == str(gateway.task.id)
        assert row.detail_json["panel_id"] == "inspect"
        assert row.detail_json["method"] == _METHOD


async def test_rpc_never_returns_timeout_details_or_nested_write_actions(gateway):
    gateway.transport.failure = BackendControlFailure(
        code="plugin_rpc_timeout", status_code=504
    )
    response = await gateway.invoke()
    assert response.status_code == 504, response.text
    assert response.json()["detail"]["error_code"] == "plugin_rpc_timeout"

    gateway.transport.failure = None
    gateway.transport.view = {
        "protocol": PLUGIN_UI_VIEW_PROTOCOL,
        "nodes": [
            {
                "type": "section",
                "title": "Nested",
                "children": [
                    {
                        "type": "action_bar",
                        "actions": [
                            {"kind": "propose_patch", "label": _BACKEND_CREDENTIAL}
                        ],
                    }
                ],
            }
        ],
    }
    response = await gateway.invoke()
    assert response.status_code == 502, response.text
    assert _BACKEND_CREDENTIAL not in response.text


@pytest.fixture
async def proposal_gateway(gateway):
    ui = _sample_ui()
    ui["panels"][0]["proposal_methods"] = ["suggest"]
    ui["rpc_methods"].append(
        {
            "name": "suggest",
            "read_only": False,
            "output_kind": "proposal_bundle",
            "view_protocol": PLUGIN_UI_VIEW_PROTOCOL,
            "proposal_protocol": "yoao-ui-proposal/v1",
            "input_schema": {
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
            "timeout_ms": 5000,
        }
    )
    gateway.installation = _make_installation_response(ui=ui, revision=2)
    gateway.pool_id = await _seed_installation(
        gateway.db, gateway.project.id, gateway.installation
    )
    gateway.project.ai_interactive_enabled = True
    gateway.project.tool_bindings = {
        "bbox": {
            "enabled": True,
            "classes": [{"name": "person"}],
            "attribute_schema": {
                "fields": [{"key": "hat", "type": "boolean", "label": "Hat"}]
            },
        }
    }
    await gateway.db.flush()
    return gateway


def _vectors(count):
    return {
        "kind": "propose_candidates",
        "candidates": [
            {
                "id": f"c-{n}",
                "label": "person",
                "geometry": {
                    "type": "bbox",
                    "x": 0.1,
                    "y": 0.1,
                    "w": 0.2,
                    "h": 0.2,
                },
            }
            for n in range(count)
        ],
    }


async def _propose(g, body, *, status=200, **options):
    g.transport.proposal = {
        "protocol": "yoao-ui-proposal/v1",
        "request_id": uuid4().hex,
        "source_revision": uuid4().hex,
        **body,
    }
    params = {"installation_revision": 2, "panel_id": "inspect"}
    result = await g.client.post(
        g.url.removesuffix("rpc/") + "proposals/suggest",
        headers={"Authorization": f"Bearer {g.token}"},
        json={
            **params,
            "task_id": str(g.task.id),
            "request_id": g.transport.proposal["request_id"],
            "source_revision": g.transport.proposal["source_revision"],
            **options,
        },
    )
    assert result.status_code == status, result.text[:600]
    if status != 200:
        return
    preview = result.json()
    return {
        **params,
        "method": "suggest",
        "installation_id": str(g.installation.registry_id),
        "proposal_token": preview["proposal_token"],
        "proposal": preview["proposal"],
        "frame_index": options.get("frame_index"),
        "idempotency_key": uuid4().hex,
    }


async def _confirm(g, payload, *, version=None, status=200):
    response = await g.client.post(
        f"/api/v1/tasks/{g.task.id}/plugin-proposals/commit",
        headers={
            "Authorization": f"Bearer {g.token}",
            **({"If-Match": f'W/"{version}"'} if version else {}),
        },
        json=payload,
    )
    assert response.status_code == status, response.text[:600]
    return response.json()


@pytest.mark.parametrize("count", [1, 500])
async def test_atomic_proposal_replay_and_restore(proposal_gateway, count):
    g = proposal_gateway
    payload = await _propose(g, _vectors(count))
    await _confirm(g, {**payload, "frame_index": 1}, status=403)
    await _confirm(g, {**payload, "video_segment_id": str(uuid4())}, status=403)
    result = await _confirm(g, payload)
    versions = result["result_versions"]
    assert len(versions) == count and set(versions.values()) == {1}
    replay = await _confirm(g, payload)
    assert replay == {**result, "replayed": True}
    assert (
        await g.db.scalar(
            text("SELECT count(*) FROM public.annotations WHERE task_id=:task"),
            {"task": g.task.id},
        )
        == count
    )
    await _restore_roundtrip(g, result)


async def _restore_roundtrip(g, result):
    versions = result["result_versions"]
    for target in ("before", "after"):
        response = await g.client.post(
            f"/api/v1/tasks/{g.task.id}/acceptance-history/{result['acceptance_key']}/restore",
            headers={"Authorization": f"Bearer {g.token}"},
            json={
                "target": target,
                "expected_versions": versions,
                "idempotency_key": uuid4().hex,
            },
        )
        assert response.status_code == 200, response.text[:500]
        restored = response.json()
        assert set(restored["active_annotation_ids"]) == (
            set(versions) if target == "after" else set()
        )
        versions = restored["result_versions"]


async def test_video_native_receipt_mixed_acceptance_and_history(
    proposal_gateway, consumer_mask_storage
):
    import hashlib
    from app.schemas.ai_mask import (
        AiMaskAcceptTarget,
        AiMaskPromptSummary,
        AiMaskInferenceLineage,
    )
    from app.services.ai_mask_receipt import issue_ai_mask_receipt
    from app.services.plugin_proposal_service import _native_reference
    from yoao.contracts.protocol_v2 import (
        CocoRlePayload,
        canonical_rle_bytes,
        native_mask_candidate_id,
    )

    g = proposal_gateway
    await _video_task(g)
    g.project.raster_mask_native_editing_enabled = True
    region = {"enabled": True, "classes": [{"name": "person"}]}
    g.project.tool_bindings = {
        **g.project.tool_bindings,
        "region": {**region, "video_modes": {"box": True, "track": False}},
    }
    await g.db.flush()
    wrong = _vectors(1)
    wrong["candidates"][0]["frame_index"] = 1
    await _propose(g, wrong, status=422, frame_index=0)
    rle = CocoRlePayload.model_validate(
        {"encoding": "coco_rle", "size": [360, 640], "counts": [31, 5, 230364]}
    )
    cid = native_mask_candidate_id(rle, prompt_revision="rev", candidate_index=0)
    details = {
        "target": AiMaskAcceptTarget(frame_index=0).model_dump(mode="json"),
        "routing": {
            "requested_backend_id": str(g.installation.registry_id),
            "backend_instance_id": str(g.installation.registry_id),
            "backend_pool_id": str(g.pool_id),
            "model_id": "mask",
        },
        "prompt_summary": AiMaskPromptSummary(
            family="point", positive_points=1
        ).model_dump(mode="json"),
        "inference": AiMaskInferenceLineage().model_dump(mode="json"),
    }
    token = issue_ai_mask_receipt(
        {
            **{k: v for k, v in details.items() if k != "target"},
            "task_id": str(g.task.id),
            "frame_index": 0,
            "accept_target": details["target"],
            "candidate_id": cid,
            "candidate_index": 0,
            "prompt_revision": "rev",
            "score": 0.9,
            "content_digest": hashlib.sha256(canonical_rle_bytes(rle)).hexdigest(),
        }
    )
    request_id = uuid4().hex
    ref = _native_reference(
        token,
        task_id=g.task.id,
        frame_index=0,
        segment_id=None,
        actor_id=g.user.id,
        installation_id=g.installation.registry_id,
        request_id=request_id,
    )
    bundle = {**_vectors(1), "request_id": request_id}
    bundle["candidates"].append(
        {"id": "mask", "geometry": ref.model_dump(), "label": "person"}
    )
    await _propose(g, bundle, status=422, frame_index=0, native_mask_receipt=token)
    g.project.tool_bindings = {
        **g.project.tool_bindings,
        "region": {**region, "video_modes": {"box": False, "track": True}},
    }
    await g.db.flush()
    payload = await _propose(g, bundle, frame_index=0, native_mask_receipt=token)
    envelope = g.transport.calls[-1].body["payload"]
    assert envelope["selection"]["native_mask"] == ref.model_dump()
    assert token not in json.dumps(envelope) and '"rle"' not in json.dumps(envelope)
    payload["native_mask"] = {
        **details,
        "idempotency_key": uuid4().hex,
        "class_name": "person",
        "candidate": {
            "candidate": {
                "type": "mask",
                "candidate_id": cid,
                "score": 0.9,
                "value": {"rle": rle.model_dump(mode="json"), "masklabels": ["person"]},
            },
            "candidate_index": 0,
            "prompt_revision": "rev",
            "receipt": token,
        },
    }
    result = await _confirm(g, payload)
    assert [a["annotation_type"] for a in result["created_annotations"]] == [
        "video_bbox",
        "video_track_mask",
    ]
    assert (await _confirm(g, payload))["replayed"]
    await _restore_roundtrip(g, result)


async def test_lost_attribute_reply_and_inflight_version_change(proposal_gateway):
    g = proposal_gateway
    created = await _confirm(g, await _propose(g, _vectors(1)))
    annotation = created["created_annotations"][0]
    selected = {
        "selected_annotation_id": annotation["id"],
        "selected_annotation_version": 1,
    }
    patch = {
        "kind": "patch_selected_attributes",
        "patch": {
            "annotation_id": annotation["id"],
            "expected_version": 1,
            "attributes": {"hat": True},
        },
    }
    payload = await _propose(g, patch, **selected)
    await _confirm(g, payload, status=428)
    result = await _confirm(g, payload, version=1)
    assert result["after_attributes"]["hat"] is True and result["result_version"] == 2
    assert await _confirm(g, payload, version=1) == {**result, "replayed": True}
    await _confirm(
        g, {**payload, "idempotency_key": uuid4().hex}, version=1, status=409
    )

    async def edit():
        await g.db.execute(
            text("UPDATE public.annotations SET version=version+1 WHERE id=:id"),
            {"id": annotation["id"]},
        )

    g.transport.on_call = edit
    await _propose(
        g,
        _vectors(1),
        status=409,
        selected_annotation_id=annotation["id"],
        selected_annotation_version=2,
    )


async def test_failure_after_vector_writes_rolls_back_whole_batch(
    proposal_gateway, monkeypatch
):
    from app.services import acceptance_history
    from fastapi import HTTPException

    g = proposal_gateway
    payload = await _propose(g, _vectors(2))
    query = text(
        "SELECT (SELECT count(*) FROM public.annotations WHERE task_id=:task), "
        "(SELECT count(*) FROM public.predictions WHERE task_id=:task), "
        "(SELECT count(*) FROM public.annotation_operations WHERE task_id=:task)"
    )
    params = {"task": g.task.id}

    async def fail_after_flush(db, *args, **kwargs):
        assert (await db.execute(query, params)).one() == (2, 1, 0)
        raise HTTPException(409, detail="injected after write")

    monkeypatch.setattr(acceptance_history, "record", fail_after_flush)
    async with g.db.begin_nested() as transaction:
        assert (await _confirm(g, payload, status=409))[
            "detail"
        ] == "injected after write"
        await transaction.rollback()
    assert (await g.db.execute(query, params)).one() == (0, 0, 0)


async def test_proposal_denies_revoked_access_and_wrong_tools(proposal_gateway):
    g = proposal_gateway
    wrong = _vectors(1)
    wrong["candidates"][0]["label"] = "outside"
    await _propose(g, wrong, status=422)
    payload = await _propose(g, _vectors(1))
    g.project.tool_bindings = {}
    await g.db.flush()
    await _confirm(g, payload, status=409)

    async def disable():
        g.project.ai_interactive_enabled = False
        await g.db.flush()

    g.transport.on_call = disable
    await _propose(g, _vectors(1), status=403)
