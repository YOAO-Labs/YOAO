"""Dataset scan-node discovery, worker/agent enforcement, and connection location tests: scan-node discovery, worker/agent enforcement, and connection location return."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import uuid

from cryptography.fernet import Fernet
from fastapi import HTTPException
import paramiko
import pytest
from sqlalchemy import text

from app.config import settings
from app.db.models.dataset_asset import StorageLocation
from app.db.models.site_agent import (
    AgentCredential,
    AgentRegistration,
    Site,
)
from app.schemas.dataset_source import DatasetSourceCreate
from app.schemas.storage_location import StorageProbeRequest
from app.services import storage_location as locations
from app.services import storage_registry_data as registry
from app.workers import heartbeat


def _headers(user_fixture) -> dict[str, str]:
    return {"Authorization": f"Bearer {user_fixture[1]}"}


def test_extract_worker_metadata_handles_kombu_queue_direct_name():
    from types import SimpleNamespace
    from kombu import Queue

    hostname = "worker-kombu@local"
    direct_q = heartbeat.worker_direct(hostname)
    worker = SimpleNamespace(
        hostname=hostname,
        use_queues=[Queue("default"), Queue("media"), direct_q],
        app=SimpleNamespace(
            conf=SimpleNamespace(worker_direct=True),
            tasks={task: object() for task in heartbeat.SCAN_REQUIRED_TASKS},
        ),
    )
    meta = heartbeat.extract_worker_metadata(worker)
    assert meta["hostname"] == hostname
    assert meta["queues"] == ["default", "media"]
    assert meta["direct_queue"] is True
    assert set(heartbeat.SCAN_REQUIRED_TASKS).issubset(meta["tasks"])


def _worker(
    node_id: str,
    *,
    queues: tuple[str, ...] = ("default", "media"),
    direct_queue: bool = True,
    tasks: tuple[str, ...] = heartbeat.SCAN_REQUIRED_TASKS,
    filesystem_roots: tuple[str, ...] = ("local",),
) -> heartbeat.WorkerHeartbeatRecord:
    return heartbeat.WorkerHeartbeatRecord(
        node_id=node_id,
        queues=frozenset(queues),
        direct_queue=direct_queue,
        tasks=frozenset(tasks),
        filesystem_roots=frozenset(filesystem_roots),
        last_seen_at=datetime.now(timezone.utc),
    )


async def _seed_filesystem_location(
    db_session,
    *,
    name: str = "fs-loc",
    root_handle: str = "local",
    scope: str = "global",
    use_user_ids: list[str] | None = None,
    enabled: bool = True,
) -> StorageLocation:
    loc = StorageLocation(
        id=uuid.uuid4(),
        name=name,
        kind="filesystem",
        config_revision=1,
        enabled=enabled,
        config={
            "root_handle": root_handle,
            "relative_path": "",
            "scope": scope,
            "use_user_ids": use_user_ids or [],
            "cache_policy": "preview",
        },
    )
    db_session.add(loc)
    await db_session.flush()
    return loc


async def _seed_agent_location(
    db_session,
    *,
    actor_id: uuid.UUID,
    agent_online: bool = True,
    root_qualified: bool = True,
) -> tuple[StorageLocation, uuid.UUID]:
    site = Site(
        id=uuid.uuid4(),
        name=f"site-{uuid.uuid4().hex[:6]}",
        created_by=actor_id,
    )
    agent = AgentRegistration(
        id=uuid.uuid4(),
        site_id=site.id,
        name=f"agent-{uuid.uuid4().hex[:6]}",
        protocol_version=1,
        credential_revision=1,
        last_seen=(
            datetime.now(timezone.utc)
            if agent_online
            else datetime.now(timezone.utc) - timedelta(hours=2)
        ),
        limits={"max_bytes": 64 * 1024 * 1024, "max_concurrency": 2},
        reported_limits={"max_bytes": 64 * 1024 * 1024, "max_concurrency": 2},
        roots=[{"root_handle": "edge_root", "root_revision": 1}]
        if root_qualified
        else [],
        created_by=actor_id,
    )
    cred = AgentCredential(
        agent_id=agent.id,
        revision=1,
        token_digest=uuid.uuid4().hex * 2,
        expires_at=datetime.now(timezone.utc) + timedelta(days=30),
    )
    loc = StorageLocation(
        id=uuid.uuid4(),
        name=f"agent-loc-{uuid.uuid4().hex[:6]}",
        kind="agent",
        config_revision=1,
        enabled=True,
        config={
            "site_id": str(site.id),
            "agent_id": str(agent.id),
            "root_handle": "edge_root" if root_qualified else "",
            "root_revision": 1 if root_qualified else None,
            "relative_path": "",
            "scope": "global",
            "use_user_ids": [],
            "agent_anchor": {"kind": "agent", "root_handle": "edge_root"},
        },
    )
    db_session.add(site)
    await db_session.flush()
    db_session.add(agent)
    await db_session.flush()
    db_session.add_all([cred, loc])
    await db_session.flush()
    return loc, agent.id


async def _probe_row_count(db_session, location_id: uuid.UUID) -> int:
    return int(
        await db_session.scalar(
            text(
                "SELECT count(*) FROM public.storage_location_probes "
                "WHERE location_id = :id"
            ),
            {"id": location_id},
        )
        or 0
    )


def test_schema_rejects_prefixed_and_agent_node_ids():
    common = {
        "dataset_id": uuid.uuid4(),
        "location_id": uuid.uuid4(),
        "name": "src",
    }
    for bad in ("api", "worker:celery@n1", "agent:1234"):
        with pytest.raises(ValueError):
            DatasetSourceCreate(**common, node_id=bad)
    valid = DatasetSourceCreate(**common, node_id="celery@scan-worker-1")
    assert valid.node_id == "celery@scan-worker-1"

    for bad_probe in ("worker:celery@n1", "agent:1234"):
        with pytest.raises(ValueError):
            StorageProbeRequest(node_id=bad_probe)
    assert StorageProbeRequest(node_id="api").node_id == "api"
    assert (
        StorageProbeRequest(node_id="celery@scan-worker-1").node_id
        == "celery@scan-worker-1"
    )


def test_heartbeat_filters_dedicated_workers_and_root_handles():
    dedicated_maintenance = _worker("celery@maint-1", queues=("maintenance",))
    dedicated_gpu = _worker("celery@gpu-1", queues=("ml", "gpu"))
    dedicated_export = _worker("celery@export-1", queues=("export",))
    no_direct = _worker("celery@nodirect-1", direct_queue=False)
    missing_task = _worker(
        "celery@notask-1",
        tasks=("app.workers.dataset_scan.run_dataset_scan",),
    )
    wrong_root = _worker("celery@scan-other-root", filesystem_roots=("other",))
    eligible = _worker("celery@scan-1", filesystem_roots=("local", "shared"))

    for worker in (
        dedicated_maintenance,
        dedicated_gpu,
        dedicated_export,
        no_direct,
        missing_task,
        wrong_root,
    ):
        assert not heartbeat.is_scan_eligible_worker(
            worker, location_kind="filesystem", root_handle="local"
        )

    assert heartbeat.is_scan_eligible_worker(
        eligible, location_kind="filesystem", root_handle="local"
    )
    assert heartbeat.is_scan_eligible_worker(
        wrong_root, location_kind="s3", root_handle=None
    )
    assert heartbeat.is_scan_eligible_worker(
        wrong_root, location_kind="agent", root_handle=None
    )


@pytest.mark.asyncio
async def test_scan_nodes_permissions_discovery_states_and_probe_staleness(
    httpx_client, db_session, super_admin, project_admin, annotator, monkeypatch
):
    restricted_loc = await _seed_filesystem_location(
        db_session,
        name="restricted-fs",
        root_handle="local",
        scope="restricted",
        use_user_ids=[],
    )
    visible_loc = await _seed_filesystem_location(
        db_session,
        name="global-fs",
        root_handle="local",
        scope="global",
    )

    resp_emp = await httpx_client.get(
        f"/api/v1/storage-locations/{visible_loc.id}/scan-nodes",
        headers=_headers(annotator),
    )
    assert resp_emp.status_code == 403

    resp_hidden = await httpx_client.get(
        f"/api/v1/storage-locations/{restricted_loc.id}/scan-nodes",
        headers=_headers(project_admin),
    )
    assert resp_hidden.status_code == 404

    monkeypatch.setattr(
        heartbeat,
        "discover_scan_workers",
        lambda timeout_seconds=1.5: heartbeat.ScanWorkerDiscovery(
            status="unavailable", workers=()
        ),
    )
    r = await httpx_client.get(
        f"/api/v1/storage-locations/{visible_loc.id}/scan-nodes",
        headers=_headers(super_admin),
    )
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "discovery_unavailable"
    assert body["discovery_status"] == "unavailable"
    assert body["default_node_id"] is None
    assert body["nodes"] == []

    monkeypatch.setattr(
        heartbeat,
        "discover_scan_workers",
        lambda timeout_seconds=1.5: heartbeat.ScanWorkerDiscovery(
            status="ok",
            workers=(
                _worker("celery@maint-1", queues=("maintenance",)),
                _worker("celery@gpu-1", queues=("ml", "gpu")),
                _worker("celery@export-1", queues=("export",)),
            ),
        ),
    )
    r = await httpx_client.get(
        f"/api/v1/storage-locations/{visible_loc.id}/scan-nodes",
        headers=_headers(super_admin),
    )
    assert r.status_code == 200
    assert r.json()["status"] == "no_online_workers"
    assert r.json()["nodes"] == []
    assert r.json()["default_node_id"] is None

    before_probes = await _probe_row_count(db_session, visible_loc.id)
    monkeypatch.setattr(
        heartbeat,
        "discover_scan_workers",
        lambda timeout_seconds=1.5: heartbeat.ScanWorkerDiscovery(
            status="ok", workers=(_worker("celery@scan-1"),)
        ),
    )
    r = await httpx_client.get(
        f"/api/v1/storage-locations/{visible_loc.id}/scan-nodes",
        headers=_headers(super_admin),
    )
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ready"
    assert body["default_node_id"] == "celery@scan-1"
    assert len(body["nodes"]) == 1
    assert body["nodes"][0]["probe_status"] == "unprobed"
    assert body["nodes"][0]["verified"] is False
    assert body["nodes"][0]["needs_probe"] is True
    assert await _probe_row_count(db_session, visible_loc.id) == before_probes

    monkeypatch.setattr(
        heartbeat,
        "discover_scan_workers",
        lambda timeout_seconds=1.5: heartbeat.ScanWorkerDiscovery(
            status="ok",
            workers=(_worker("celery@scan-a"), _worker("celery@scan-b")),
        ),
    )
    r = await httpx_client.get(
        f"/api/v1/storage-locations/{visible_loc.id}/scan-nodes",
        headers=_headers(super_admin),
    )
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "multiple_unverified"
    assert body["default_node_id"] is None

    now = datetime.now(timezone.utc)
    loc_facts = await registry.get_location(db_session, visible_loc.id)
    await registry.record_probe(
        db_session,
        loc_facts,
        "worker:celery@scan-b",
        {
            "ok": True,
            "code": "ok",
            "maintenance_revision": 1,
            "capabilities": {"list": "verified", "read": "verified"},
        },
        now,
    )
    await db_session.flush()

    r = await httpx_client.get(
        f"/api/v1/storage-locations/{visible_loc.id}/scan-nodes",
        headers=_headers(super_admin),
    )
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ready"
    assert body["default_node_id"] == "celery@scan-b"
    by_id = {node["node_id"]: node for node in body["nodes"]}
    assert by_id["celery@scan-b"]["verified"] is True
    assert by_id["celery@scan-a"]["probe_status"] == "unprobed"

    await db_session.execute(
        text(
            "UPDATE public.storage_location_probes "
            "SET observed_at = :expired "
            "WHERE location_id = :id AND node_id = :node"
        ),
        {
            "expired": now - locations.PROBE_TTL - timedelta(seconds=10),
            "id": visible_loc.id,
            "node": "worker:celery@scan-b",
        },
    )
    await db_session.flush()
    r = await httpx_client.get(
        f"/api/v1/storage-locations/{visible_loc.id}/scan-nodes",
        headers=_headers(super_admin),
    )
    by_id = {node["node_id"]: node for node in r.json()["nodes"]}
    assert by_id["celery@scan-b"]["probe_status"] == "stale"
    assert by_id["celery@scan-b"]["stale_reason"] == "probe_expired"
    assert r.json()["default_node_id"] is None

    await db_session.execute(
        text(
            "UPDATE public.storage_location_probes "
            "SET observed_at = :fresh "
            "WHERE location_id = :id AND node_id = :node"
        ),
        {
            "fresh": now,
            "id": visible_loc.id,
            "node": "worker:celery@scan-b",
        },
    )
    await db_session.execute(
        text(
            "INSERT INTO public.storage_maintenance_gates(location_id, state, revision) "
            "VALUES (:id, 'active', 2) "
            "ON CONFLICT (location_id) DO UPDATE SET state = 'active', revision = 2"
        ),
        {"id": visible_loc.id},
    )
    await db_session.flush()
    r = await httpx_client.get(
        f"/api/v1/storage-locations/{visible_loc.id}/scan-nodes",
        headers=_headers(super_admin),
    )
    by_id = {node["node_id"]: node for node in r.json()["nodes"]}
    assert by_id["celery@scan-b"]["probe_status"] == "stale"
    assert by_id["celery@scan-b"]["stale_reason"] == "maintenance_revision_changed"

    await db_session.execute(
        text("UPDATE public.storage_locations SET config_revision = 2 WHERE id = :id"),
        {"id": visible_loc.id},
    )
    await db_session.flush()
    r = await httpx_client.get(
        f"/api/v1/storage-locations/{visible_loc.id}/scan-nodes",
        headers=_headers(super_admin),
    )
    by_id = {node["node_id"]: node for node in r.json()["nodes"]}
    assert by_id["celery@scan-b"]["probe_status"] == "stale"
    assert by_id["celery@scan-b"]["stale_reason"] == "config_revision_changed"


@pytest.mark.asyncio
async def test_agent_location_requires_both_worker_and_agent_online_and_per_worker_probe(
    httpx_client, db_session, super_admin, monkeypatch
):
    actor = super_admin[0]
    online_loc, agent_id = await _seed_agent_location(
        db_session, actor_id=actor.id, agent_online=True, root_qualified=True
    )
    offline_loc, _ = await _seed_agent_location(
        db_session, actor_id=actor.id, agent_online=False, root_qualified=True
    )

    monkeypatch.setattr(
        heartbeat,
        "discover_scan_workers",
        lambda timeout_seconds=1.5: heartbeat.ScanWorkerDiscovery(
            status="ok", workers=()
        ),
    )
    r = await httpx_client.get(
        f"/api/v1/storage-locations/{online_loc.id}/scan-nodes",
        headers=_headers(super_admin),
    )
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "no_online_workers"
    assert body["access_endpoint"]["online"] is True
    assert body["access_endpoint"]["root_qualified"] is True
    assert body["default_node_id"] is None

    monkeypatch.setattr(
        heartbeat,
        "discover_scan_workers",
        lambda timeout_seconds=1.5: heartbeat.ScanWorkerDiscovery(
            status="ok", workers=(_worker("celery@scan-1"),)
        ),
    )
    r = await httpx_client.get(
        f"/api/v1/storage-locations/{offline_loc.id}/scan-nodes",
        headers=_headers(super_admin),
    )
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "access_endpoint_offline"
    assert body["access_endpoint"]["online"] is False
    assert body["default_node_id"] is None
    assert body["nodes"][0]["usable"] is False

    from app.api.v1 import storage_locations as storage_locations_api

    dispatched: list[str] = []

    def fake_probe_worker(
        location_id,
        revision,
        actor_id_arg,
        node_id,
        sample_file,
        api_key_id=None,
        key_proof=None,
        maintenance_revision=1,
    ):
        dispatched.append(node_id)
        if node_id == "celery@offline-worker":
            return {"ok": False, "code": "node_unavailable", "capabilities": {}}
        return {
            "ok": True,
            "code": "ok",
            "anchor": {"kind": "agent", "root_handle": "edge_root"},
            "host_id": "agent-host-1",
            "capabilities": {"list": "verified", "read": "verified"},
            "maintenance_revision": maintenance_revision,
        }

    monkeypatch.setattr(storage_locations_api, "_probe_worker", fake_probe_worker)

    r_off = await httpx_client.post(
        f"/api/v1/storage-locations/{online_loc.id}/probe",
        json={"node_id": "celery@offline-worker"},
        headers=_headers(super_admin),
    )
    assert r_off.status_code == 200
    assert r_off.json()["ok"] is False
    assert r_off.json()["code"] == "node_unavailable"
    assert dispatched == ["celery@offline-worker"]

    r_on = await httpx_client.post(
        f"/api/v1/storage-locations/{online_loc.id}/probe",
        json={"node_id": "celery@scan-1"},
        headers=_headers(super_admin),
    )
    assert r_on.status_code == 200
    assert r_on.json()["ok"] is True
    assert r_on.json()["node_id"] == "worker:celery@scan-1"
    assert dispatched == ["celery@offline-worker", "celery@scan-1"]

    loc_facts = await registry.get_location(db_session, online_loc.id)
    with pytest.raises(HTTPException) as exc_info:
        await locations.require_scan_node(
            db_session, loc_facts, "worker:celery@other-worker"
        )
    assert exc_info.value.status_code == 409

    await locations.require_scan_node(db_session, loc_facts, "worker:celery@scan-1")

    offline_facts = await registry.get_location(db_session, offline_loc.id)
    await registry.record_probe(
        db_session,
        offline_facts,
        "worker:celery@scan-1",
        {
            "ok": True,
            "code": "ok",
            "maintenance_revision": 1,
            "capabilities": {"list": "verified"},
        },
        datetime.now(timezone.utc),
    )
    await db_session.flush()
    with pytest.raises(HTTPException) as exc_info:
        await locations.require_scan_node(
            db_session, offline_facts, "worker:celery@scan-1"
        )
    assert exc_info.value.status_code == 409


@pytest.mark.asyncio
async def test_connection_create_returns_location_id_beyond_200_and_sftp_qualification(
    httpx_client, db_session, super_admin, project_admin, monkeypatch
):
    from app.services import assets_connections
    from yoao_storage_gateway.connections_contract import (
        ConnectionPolicy,
        NativeConnectionMutation,
    )
    from yoao_storage_gateway.connections_workflow import (
        ConnectionsOptions,
        ConnectionsWorkflow,
    )

    fernet_key = Fernet.generate_key().decode("ascii")
    monkeypatch.setattr(
        assets_connections, "assets_source_scoped_token", lambda _: "t" * 40
    )
    monkeypatch.setattr(settings, "assets_source_url", "http://127.0.0.1:9")
    monkeypatch.setattr(settings, "connector_encryption_key", fernet_key)
    monkeypatch.setattr(settings, "connector_host_allowlist", ["10.9.9.1", "10.9.9.2"])

    class _NativePort:
        def __init__(self, gw):
            self._gw = gw

        def __getattr__(self, name):
            return getattr(self._gw, name)

        async def read_storage_connection_policy(self, request):
            return await self._gw._native_call(
                "read_storage_connection_policy",
                request,
                (request.actor_id, request.fallback_allowlist),
                ConnectionPolicy,
            )

        async def create_storage_connection(self, request):
            return await self._gw._native_call(
                "create_storage_connection",
                request,
                (
                    request.operation_id,
                    request.actor_id,
                    request.intent,
                    request.config,
                    request.secret_enc,
                    request.policy_digest,
                    request.fallback_allowlist,
                    request.audit_context,
                ),
                NativeConnectionMutation,
            )

    async def _in_process_remote(self, peer, token, operation, request, result_type):
        workflow = ConnectionsWorkflow(
            native=_NativePort(self),
            options=ConnectionsOptions(
                encryption_key=fernet_key,
                fallback_allowlist=("10.9.9.1", "10.9.9.2"),
            ),
        )
        return await workflow.invoke(operation, request)

    monkeypatch.setattr(
        assets_connections.AssetsConnectionsGateway, "_remote", _in_process_remote
    )
    from yoao_storage_gateway.reference_protocol import SftpReferenceRoot

    key = paramiko.RSAKey.generate(1024)
    pinned_key = f"{key.get_name()} {key.get_base64()}"
    monkeypatch.setattr(
        settings,
        "storage_sftp_roots",
        {
            "qualified_sftp": SftpReferenceRoot(
                host="10.9.9.2",
                port=22,
                username="ro_user",
                host_key=pinned_key,
            )
        },
    )

    db_session.add_all(
        [
            StorageLocation(
                id=uuid.uuid4(),
                name=f"aaa-filler-{index:03d}",
                kind="filesystem",
                config_revision=1,
                enabled=True,
                config={
                    "root_handle": "local",
                    "relative_path": f"sub-{index}",
                    "scope": "global",
                    "use_user_ids": [],
                },
            )
            for index in range(205)
        ]
    )
    await db_session.flush()

    idem_s3 = str(uuid.uuid4())
    s3_payload = {
        "name": "zzz-tail-s3",
        "kind": "s3",
        "scope": "owner",
        "config": {
            "endpoint": "http://10.9.9.1:9000",
            "bucket": "datasets",
            "base_prefix": "batch",
            "use_ssl": False,
        },
        "secret": {"access_key": "ak", "secret_key": "sk"},
    }
    r1 = await httpx_client.post(
        "/api/v1/storage-connections",
        json=s3_payload,
        headers={**_headers(project_admin), "Idempotency-Key": idem_s3},
    )
    assert r1.status_code == 201, r1.text
    created_s3 = r1.json()
    assert created_s3["location_id"] is not None

    r1_replay = await httpx_client.post(
        "/api/v1/storage-connections",
        json=s3_payload,
        headers={**_headers(project_admin), "Idempotency-Key": idem_s3},
    )
    assert r1_replay.status_code == 201
    assert r1_replay.json()["id"] == created_s3["id"]
    assert r1_replay.json()["location_id"] == created_s3["location_id"]

    loc_resp = await httpx_client.get(
        f"/api/v1/storage-locations/{created_s3['location_id']}",
        headers=_headers(project_admin),
    )
    assert loc_resp.status_code == 200
    loc_data = loc_resp.json()
    assert loc_data["connection_id"] == created_s3["id"]
    assert loc_data["declared_capabilities"]["reference"] is True
    assert loc_data["reference_denial_code"] is None

    first_page = await httpx_client.get(
        "/api/v1/storage-locations?limit=200",
        headers=_headers(project_admin),
    )
    assert first_page.status_code == 200
    assert created_s3["location_id"] not in {
        item["id"] for item in first_page.json()["items"]
    }

    sftp_ok = await httpx_client.post(
        "/api/v1/storage-connections",
        json={
            "name": "zzz-tail-sftp-qualified",
            "kind": "sftp",
            "scope": "owner",
            "config": {
                "host": "10.9.9.2",
                "port": 22,
                "username": "ro_user",
                "base_path": "/",
                "auth_type": "password",
            },
            "secret": {"password": "secret"},
        },
        headers=_headers(project_admin),
    )
    assert sftp_ok.status_code == 201, sftp_ok.text
    sftp_ok_loc = await httpx_client.get(
        f"/api/v1/storage-locations/{sftp_ok.json()['location_id']}",
        headers=_headers(project_admin),
    )
    assert sftp_ok_loc.status_code == 200
    assert sftp_ok_loc.json()["declared_capabilities"]["reference"] is True
    assert sftp_ok_loc.json()["reference_denial_code"] is None

    sftp_bad = await httpx_client.post(
        "/api/v1/storage-connections",
        json={
            "name": "zzz-tail-sftp-unqualified",
            "kind": "sftp",
            "scope": "owner",
            "config": {
                "host": "10.9.9.2",
                "port": 22,
                "username": "ro_user",
                "base_path": "/incoming",
                "auth_type": "password",
            },
            "secret": {"password": "secret"},
        },
        headers=_headers(project_admin),
    )
    assert sftp_bad.status_code == 201, sftp_bad.text
    bad_loc_id = sftp_bad.json()["location_id"]
    assert bad_loc_id is not None

    bad_loc = await httpx_client.get(
        f"/api/v1/storage-locations/{bad_loc_id}",
        headers=_headers(project_admin),
    )
    assert bad_loc.status_code == 200
    assert bad_loc.json()["declared_capabilities"]["reference"] is False
    assert bad_loc.json()["reference_denial_code"] == "sftp_root_not_qualified"

    monkeypatch.setattr(
        heartbeat,
        "discover_scan_workers",
        lambda timeout_seconds=1.5: heartbeat.ScanWorkerDiscovery(
            status="ok", workers=(_worker("celery@scan-1"),)
        ),
    )
    bad_nodes = await httpx_client.get(
        f"/api/v1/storage-locations/{bad_loc_id}/scan-nodes",
        headers=_headers(project_admin),
    )
    assert bad_nodes.status_code == 200
    assert bad_nodes.json()["status"] == "location_not_qualified"
    assert bad_nodes.json()["reference_denial_code"] == "sftp_root_not_qualified"
    assert bad_nodes.json()["default_node_id"] is None

    from app.db.enums import UserRole
    from app.db.models.user import User
    from app.core.security import create_access_token

    other_admin = User(
        id=uuid.uuid4(),
        name=f"other_pa_{uuid.uuid4().hex[:6]}",
        email=f"other_{uuid.uuid4().hex[:6]}@example.test",
        password_hash="!",
        role=UserRole.PROJECT_ADMIN,
        is_active=True,
    )
    db_session.add(other_admin)
    await db_session.flush()
    other_token = create_access_token(
        subject=str(other_admin.id), role=other_admin.role.value
    )
    cross_loc = await httpx_client.get(
        f"/api/v1/storage-locations/{created_s3['location_id']}",
        headers={"Authorization": f"Bearer {other_token}"},
    )
    assert cross_loc.status_code == 404
    cross_nodes = await httpx_client.get(
        f"/api/v1/storage-locations/{created_s3['location_id']}/scan-nodes",
        headers={"Authorization": f"Bearer {other_token}"},
    )
    assert cross_nodes.status_code == 404


def test_heartbeat_reports_consumed_queues_excluding_maintenance_workers():
    """Heartbeat reports actually consumed queues so maintenance workers are not scan-eligible."""
    from datetime import datetime, timezone
    from types import SimpleNamespace
    from app.workers.heartbeat import (
        WorkerHeartbeatRecord,
        extract_worker_metadata,
        is_scan_eligible_worker,
    )

    class _FakeAmqpQueues(dict):
        def __init__(self, all_q, consume_from):
            super().__init__(all_q)
            self.consume_from = consume_from

    maint_worker = SimpleNamespace(
        hostname="celery@maintenance-1",
        use_queues=None,
        consumer=None,
        app=SimpleNamespace(
            conf=SimpleNamespace(worker_direct=True),
            amqp=SimpleNamespace(
                queues=_FakeAmqpQueues(
                    {"default": object(), "maintenance": object()},
                    {"maintenance": object()},
                )
            ),
            tasks={
                "app.workers.dataset_scan.run_dataset_scan": object(),
                "app.workers.dataset_registration.run_dataset_registration": object(),
                "app.workers.storage_probe.probe_location": object(),
            },
        ),
    )
    meta = extract_worker_metadata(maint_worker)
    assert meta["queues"] == ["maintenance"]

    rec = WorkerHeartbeatRecord(
        node_id=meta["hostname"],
        queues=frozenset(meta["queues"]),
        direct_queue=meta["direct_queue"],
        tasks=frozenset(meta["tasks"]),
        filesystem_roots=frozenset(),
        last_seen_at=datetime.now(timezone.utc),
    )
    assert is_scan_eligible_worker(rec, location_kind="s3") is False
