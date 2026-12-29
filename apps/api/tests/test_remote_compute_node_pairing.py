from __future__ import annotations

import uuid

from httpx import AsyncClient
import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1 import data_channel_jobs as channels
from app.core.master_key import (
    MasterKeyMismatchError,
    verify_or_initialize_master_key_in_db,
)
from app.services.inference_data_channel import (
    DataChannelAccessError,
    InferenceDataChannelStore,
    evaluate_backend_reachability,
)
from app.services.plugin_deploy_operations import PluginDeployJobStore
from app.services.remote_compute_nodes import (
    build_pairing_cleanup_command,
    build_pairing_install_command,
    build_restricted_authorized_keys_line,
    generate_node_ed25519_keypair,
    unwrap_node_private_key,
    wrap_node_private_key,
)
from app.services.training_node_registry import TrainingNodeRegistry
from app.services.training_remote_channel import TrainingRemoteChannelStore

_SAMPLE_FP = "SHA256:" + "A" * 43
_DRIFT_FP = "SHA256:" + "B" * 43


def _seed_runner_heartbeat(
    store: PluginDeployJobStore,
    *,
    deployment: str = "host-1",
    runner_id: str = "runner-1",
    inst_id: str | None = None,
    node_id: str | None = None,
    ssh_host: str = "10.20.30.40",
) -> None:
    ssh_targets = []
    if inst_id is not None:
        ssh_targets.append(
            {
                "installation_id": inst_id,
                "remote_node_id": node_id,
                "ssh_host": ssh_host,
                "ssh_port": 22,
                "ssh_username": "yoao",
                "expected_host_key_fingerprint": _SAMPLE_FP,
                "auth_method": "private_key",
                "runtime_mode": "container",
                "host_port": 18080,
            }
        )
    store.record_node_heartbeat(
        {
            "deployment": deployment,
            "runner_id": runner_id,
            "endpoint_host": "127.0.0.1",
            "allowed_image_hosts": ["ghcr.io"],
            "docker_network": "bridge",
            "allowed_ports": [18080, 18081],
            "available_gpus": [],
            "owned_installations": [inst_id] if inst_id else [],
            "ssh_targets": ssh_targets,
            "docker_available": True,
            "uv_available": True,
            "execution_modes": ["container", "uv_venv"],
            "supports_data_channels": True,
            "allowed_build_roots": [],
        }
    )


def test_ed25519_keypair_hkdf_wrap_and_restricted_authorized_keys() -> None:
    node_id = uuid.uuid4()
    pub, priv, key_fp, comment = generate_node_ed25519_keypair(node_id, 1)
    assert pub.startswith("ssh-ed25519 ")
    assert "BEGIN OPENSSH PRIVATE KEY" in priv
    assert key_fp.startswith("SHA256:")
    assert comment == f"yoao-node:{node_id}:g1"

    line = build_restricted_authorized_keys_line(pub, comment)
    assert line.startswith(
        'restrict,port-forwarding,permitlisten="127.0.0.1:*" ssh-ed25519 '
    )
    assert comment in line

    install_cmd = build_pairing_install_command(line, comment)
    cleanup_cmd = build_pairing_cleanup_command(comment)
    assert "YOAO_NODE_KEY_INSTALLED" in install_cmd
    assert "YOAO_NODE_KEY_REMOVED" in cleanup_cmd

    import subprocess
    import tempfile
    from pathlib import Path

    with tempfile.TemporaryDirectory() as tmp_home:
        ssh_dir = Path(tmp_home) / ".ssh"
        ssh_dir.mkdir(mode=0o700)
        ak_path = ssh_dir / "authorized_keys"
        unrelated = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIUnrelatedKey owner@host"
        other_node_id = uuid.uuid4()
        other_node_line = build_restricted_authorized_keys_line(
            pub, f"yoao-node:{other_node_id}:g1"
        )
        g1_line = build_restricted_authorized_keys_line(pub, f"yoao-node:{node_id}:g1")
        g2_line = build_restricted_authorized_keys_line(pub, f"yoao-node:{node_id}:g2")
        ak_path.write_text(
            f"{unrelated}\n{other_node_line}\n{g1_line}\n{g2_line}\n", encoding="utf-8"
        )
        env = {"HOME": tmp_home, "PATH": "/usr/bin:/bin"}
        g3_comment = f"yoao-node:{node_id}:g3"
        g3_line = build_restricted_authorized_keys_line(pub, g3_comment)
        res_install = subprocess.run(
            ["bash", "-lc", build_pairing_install_command(g3_line, g3_comment)],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        assert "YOAO_NODE_KEY_INSTALLED" in res_install.stdout
        lines_after_install = [
            ln for ln in ak_path.read_text(encoding="utf-8").splitlines() if ln.strip()
        ]
        assert unrelated in lines_after_install
        assert other_node_line in lines_after_install
        assert g3_line in lines_after_install
        assert not any(f"yoao-node:{node_id}:g1" in ln for ln in lines_after_install)
        assert not any(f"yoao-node:{node_id}:g2" in ln for ln in lines_after_install)

        ak_path.write_text(
            "\n".join([unrelated, other_node_line, g1_line, g3_line]) + "\n",
            encoding="utf-8",
        )
        res_cleanup = subprocess.run(
            ["bash", "-lc", build_pairing_cleanup_command(g3_comment)],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        assert "YOAO_NODE_KEY_REMOVED" in res_cleanup.stdout
        lines_after_cleanup = [
            ln for ln in ak_path.read_text(encoding="utf-8").splitlines() if ln.strip()
        ]
        assert lines_after_cleanup == [unrelated, other_node_line]

    wrapped = wrap_node_private_key(priv)
    assert wrapped != priv
    assert "BEGIN OPENSSH PRIVATE KEY" not in wrapped
    assert unwrap_node_private_key(wrapped) == priv


@pytest.mark.asyncio
async def test_retired_ssh_and_data_channel_routes_stay_closed(
    httpx_client: AsyncClient, auth_headers
) -> None:
    client = httpx_client
    headers = auth_headers
    reg_id = str(uuid.uuid4())
    cred_id = str(uuid.uuid4())

    assert (
        await client.post(
            f"/api/v1/admin/plugin-deployments/runners/ephemeral-credentials/{cred_id}/consume",
            headers=headers,
            json={},
        )
    ).status_code in {404, 405}
    assert (
        await client.post(
            "/api/v1/admin/plugin-deployments/ssh/fingerprint",
            headers=headers,
            json={"host": "10.0.0.2", "port": 22},
        )
    ).status_code in {404, 405}
    assert (
        await client.post(
            "/api/v1/admin/training/nodes/ssh-fingerprint",
            headers=headers,
            json={"host": "10.0.0.2", "port": 22},
        )
    ).status_code in {404, 405}
    for method, path in (
        ("put", f"/api/v1/admin/inference-data-channels/{reg_id}/storage-host"),
        ("post", f"/api/v1/admin/inference-data-channels/{reg_id}/authorize"),
        ("post", f"/api/v1/admin/inference-data-channels/{reg_id}/disconnect"),
        ("put", "/api/v1/admin/training/nodes/node-a/data-channel/storage-host"),
        ("post", "/api/v1/admin/training/nodes/node-a/data-channel/authorize"),
        ("post", "/api/v1/admin/training/nodes/node-a/data-channel/disconnect"),
    ):
        r = await getattr(client, method)(path, headers=headers, json={})
        assert r.status_code in {404, 405}, (method, path, r.status_code)


@pytest.mark.asyncio
async def test_manage_inference_ssh_rejects_reauth_preflight(
    httpx_client: AsyncClient, auth_headers
) -> None:
    reg_id = str(uuid.uuid4())
    r_reauth = await httpx_client.post(
        "/api/v1/admin/plugin-deployments/jobs",
        headers=auth_headers,
        json={
            "action": "manage_inference_ssh",
            "expected_deployment": "host-1",
            "expected_runner_id": "runner-1",
            "manage_ssh": {
                "installation_id": reg_id,
                "remote_node_id": str(uuid.uuid4()),
                "operation": "reauth_preflight",
            },
        },
    )
    assert r_reauth.status_code == 422


@pytest.mark.asyncio
async def test_one_time_pair_fingerprint_mismatch_and_unpair_lifecycle(
    httpx_client: AsyncClient,
    auth_headers,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    client = httpx_client
    import app.services.remote_compute_nodes as rcn

    monkeypatch.setattr(rcn, "check_remote_node_egress_allowed", lambda _host: None)
    monkeypatch.setattr(
        rcn,
        "probe_ssh_host_fingerprint",
        lambda host, port=22, timeout=8.0: {
            "host": host,
            "port": port,
            "key_type": "ssh-ed25519",
            "fingerprint": _SAMPLE_FP,
        },
    )
    bootstrap_calls: list[dict] = []
    monkeypatch.setattr(
        rcn,
        "bootstrap_install_and_verify_sync",
        lambda **kwargs: bootstrap_calls.append(kwargs),
    )
    monkeypatch.setattr(
        rcn,
        "verify_paired_login_sync",
        lambda **kwargs: None,
    )
    cleanup_behavior = {"ok": True, "err": None}
    monkeypatch.setattr(
        rcn,
        "cleanup_remote_node_key_sync",
        lambda **kwargs: (cleanup_behavior["ok"], cleanup_behavior["err"]),
    )
    monkeypatch.setenv("PLUGIN_DEPLOY_OPERATIONS_DIR", str(tmp_path / "ops"))
    monkeypatch.setattr(
        "app.config.settings.plugin_deploy_operations_dir", str(tmp_path / "ops")
    )
    headers = auth_headers

    fp_res = await client.post(
        "/api/v1/admin/remote-nodes/fingerprint",
        headers=headers,
        json={"ssh_host": "10.20.30.40", "ssh_port": 22},
    )
    assert fp_res.status_code == 200, fp_res.text
    assert fp_res.json()["fingerprint"] == _SAMPLE_FP

    pair_res = await client.post(
        "/api/v1/admin/remote-nodes/pair",
        headers=headers,
        json={
            "name": "GPU Box 1",
            "ssh_host": "10.20.30.40",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": _SAMPLE_FP,
            "host_key_type": "ssh-ed25519",
            "bootstrap_auth_method": "password",
            "bootstrap_password": "one-time-password",
        },
    )
    assert pair_res.status_code == 200, pair_res.text
    node = pair_res.json()["node"]
    node_id = node["id"]
    assert node["status"] == "paired"
    assert node["has_private_key"] is True
    assert "ssh_private_key_ciphertext" not in node
    assert len(bootstrap_calls) == 1

    list_res = await client.get("/api/v1/admin/remote-nodes", headers=headers)
    assert list_res.status_code == 200
    listed = next(n for n in list_res.json()["items"] if n["id"] == node_id)
    assert "ssh_private_key_ciphertext" not in listed

    store = PluginDeployJobStore(tmp_path / "ops")
    inst_id = str(uuid.uuid4())
    _seed_runner_heartbeat(store, inst_id=inst_id, node_id=node_id)

    job_res = await client.post(
        "/api/v1/admin/plugin-deployments/jobs",
        headers=auth_headers,
        json={
            "action": "manage_inference_ssh",
            "expected_deployment": "host-1",
            "expected_runner_id": "runner-1",
            "manage_ssh": {
                "installation_id": inst_id,
                "remote_node_id": node_id,
                "operation": "logs",
                "runtime_mode": "container",
            },
        },
    )
    assert job_res.status_code == 202, job_res.text
    job_id = job_res.json()["id"]
    claimed = store.claim_next_job(deployment="host-1", runner_id="runner-1")
    assert claimed is not None and claimed["id"] == job_id
    assert "ssh_private_key" not in claimed["payload"]
    assert "ssh_password" not in claimed["payload"]

    from app.core.master_key import internal_capability_token

    runner_headers = {
        "Authorization": f"Bearer {internal_capability_token('deployer_runner')}"
    }
    cred_res = await client.post(
        "/api/v1/admin/plugin-deployments/runners/paired-node-credentials",
        headers=runner_headers,
        json={
            "job_id": job_id,
            "deployment": "host-1",
            "runner_id": "runner-1",
            "remote_node_id": node_id,
        },
    )
    assert cred_res.status_code == 200, cred_res.text
    assert "BEGIN OPENSSH PRIVATE KEY" in cred_res.json()["ssh_private_key"]

    mm_res = await client.post(
        "/api/v1/admin/plugin-deployments/runners/paired-node-fingerprint-mismatch",
        headers=runner_headers,
        json={
            "job_id": job_id,
            "deployment": "host-1",
            "runner_id": "runner-1",
            "remote_node_id": node_id,
            "observed_fingerprint": _DRIFT_FP,
        },
    )
    assert (
        mm_res.status_code == 200 and mm_res.json()["status"] == "fingerprint_mismatch"
    )

    blocked_cred = await client.post(
        "/api/v1/admin/plugin-deployments/runners/paired-node-credentials",
        headers=runner_headers,
        json={
            "job_id": job_id,
            "deployment": "host-1",
            "runner_id": "runner-1",
            "remote_node_id": node_id,
        },
    )
    assert blocked_cred.status_code == 409
    assert blocked_cred.json()["detail"]["error_code"] == "ssh_host_key_mismatch"

    monkeypatch.setattr(
        rcn,
        "probe_ssh_host_fingerprint",
        lambda host, port=22, timeout=8.0: {
            "host": host,
            "port": port,
            "key_type": "ssh-ed25519",
            "fingerprint": _DRIFT_FP,
        },
    )

    bad_repair = await client.post(
        f"/api/v1/admin/remote-nodes/{node_id}/re-pair",
        headers=headers,
        json={
            "name": "GPU Box 1",
            "ssh_host": "10.20.30.40",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": _SAMPLE_FP,
            "bootstrap_auth_method": "manual_command",
        },
    )
    assert bad_repair.status_code == 409
    assert bad_repair.json()["detail"]["error_code"] == "ssh_host_key_mismatch"
    still_node = await client.get(
        f"/api/v1/admin/remote-nodes/{node_id}", headers=headers
    )
    assert still_node.status_code == 200
    assert still_node.json()["key_generation"] == node["key_generation"]

    repair_res = await client.post(
        f"/api/v1/admin/remote-nodes/{node_id}/re-pair",
        headers=headers,
        json={
            "name": "GPU Box 1",
            "ssh_host": "10.20.30.40",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": _DRIFT_FP,
            "bootstrap_auth_method": "manual_command",
        },
    )
    assert repair_res.status_code == 200, repair_res.text
    assert repair_res.json()["node"]["status"] == "pending_pair"
    assert "YOAO_NODE_KEY_INSTALLED" in (repair_res.json()["pairing_command"] or "")

    confirm_res = await client.post(
        f"/api/v1/admin/remote-nodes/{node_id}/confirm-pair",
        headers=headers,
    )
    assert confirm_res.status_code == 200
    assert confirm_res.json()["status"] == "paired"
    assert confirm_res.json()["key_generation"] == node["key_generation"] + 1

    cleanup_behavior["ok"] = False
    cleanup_behavior["err"] = "connection timed out"
    unpair_offline = await client.post(
        f"/api/v1/admin/remote-nodes/{node_id}/unpair",
        headers=headers,
    )
    assert unpair_offline.status_code == 200, unpair_offline.text
    up_data = unpair_offline.json()
    assert up_data["node"]["status"] == "cleanup_pending"
    assert up_data["node"]["remote_cleanup_status"] == "pending"
    assert up_data["node"]["has_private_key"] is False
    assert "YOAO_NODE_KEY_REMOVED" in up_data["cleanup_command"]

    after_unpair_cred = await client.post(
        "/api/v1/admin/plugin-deployments/runners/paired-node-credentials",
        headers=runner_headers,
        json={
            "job_id": job_id,
            "deployment": "host-1",
            "runner_id": "runner-1",
            "remote_node_id": node_id,
        },
    )
    assert after_unpair_cred.status_code == 409

    cleaned_res = await client.post(
        f"/api/v1/admin/remote-nodes/{node_id}/mark-cleaned",
        headers=headers,
    )
    assert cleaned_res.status_code == 200
    assert cleaned_res.json()["status"] == "unpaired"
    assert cleaned_res.json()["remote_cleanup_status"] == "verified"


def test_direct_presigned_verified_never_opens_tunnel_and_ephemeral_port_fallback(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    monkeypatch.setenv("PLUGIN_DEPLOY_OPERATIONS_DIR", str(tmp_path / "ops"))
    monkeypatch.setenv("INFERENCE_DATA_CHANNELS_DIR", str(tmp_path / "channels"))
    monkeypatch.setattr(
        "app.services.inference_data_channel.settings.plugin_deploy_operations_dir",
        str(tmp_path / "ops"),
        raising=False,
    )
    store = InferenceDataChannelStore()
    reg_id = uuid.uuid4()

    store.record_direct_presigned_probe(
        reg_id,
        verified=True,
        verified_origin="10.20.30.1:9000",
        namespace="container",
        detail="HTTP 200 sha256 matched",
    )
    state, report = evaluate_backend_reachability(
        endpoint_url="http://10.20.30.40:18080",
        platform_to_model_ok=True,
        platform_to_model_detail="ok",
        channel_doc=store.get_channel(reg_id),
        has_ssh_target=True,
    )
    assert state == "bidirectional"
    assert report.model_to_input_mode == "direct_url"
    assert report.target_storage_host == "10.20.30.1:9000"

    reg_id_2 = uuid.uuid4()
    queue = PluginDeployJobStore(tmp_path / "ops")
    inst_id = str(uuid.uuid4())
    node_id = str(uuid.uuid4())
    _seed_runner_heartbeat(queue, inst_id=inst_id, node_id=node_id)

    class _Actor:
        id = uuid.uuid4()
        role = "super_admin"

    doc = channels.open_auto_channel(
        queue,
        store,
        str(reg_id_2),
        _Actor(),  # type: ignore[arg-type]
        remote_node={
            "id": node_id,
            "status": "paired",
            "ssh_host": "10.20.30.40",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "host_key_fingerprint": _SAMPLE_FP,
        },
        installation_id=inst_id,
    )
    assert doc["remote_bind_port"] == 0
    assert doc["state"] == "authorized"

    claimed = queue.claim_next_job(deployment="host-1", runner_id="runner-1")
    assert claimed is not None
    probe = channels.issue_channel_probe_for_job(
        queue,
        job_id=uuid.UUID(claimed["id"]),
        action="open_inference_data_channel",
        deployment="host-1",
        runner_id="runner-1",
    )
    channels.probe_response(store, str(reg_id_2), probe["probe_token"])
    reported = channels.report_channel(
        queue,
        channels.RunnerChannelState(
            job_id=uuid.UUID(claimed["id"]),
            deployment="host-1",
            runner_id="runner-1",
            registry_id=reg_id_2,
            channel_epoch=doc["channel_epoch"],
            state="connected",
            remote_bind_port=41235,
            forwarder_pid=4242,
            consumer_probe_ok=True,
            consumer_probe_namespace="container",
            consumer_access_host="127.0.0.1",
        ),
    )
    assert reported["state"] == "connected"
    assert reported["remote_bind_port"] == 41235

    token, grant, bound_port = store.issue_grant(
        registry_id=reg_id_2,
        project_id=uuid.uuid4(),
        job_id=uuid.uuid4(),
        task_id="task-1",
        bucket="datasets",
        object_key="img/a.png",
        object_version="v1",
        content_sha256="a" * 64,
        byte_size=128,
        ttl_seconds=60,
    )
    assert bound_port == 41235
    assert grant.object_key == "img/a.png"
    assert (
        store.authorize_token_read(token, expected_registry_id=reg_id_2).object_key
        == "img/a.png"
    )
    with pytest.raises(DataChannelAccessError):
        store.authorize_token_read(token, expected_registry_id=uuid.uuid4())

    channels.close_channel(
        queue, store, str(reg_id_2), _Actor(), reason="remote_node_unpaired"
    )  # type: ignore[arg-type]
    with pytest.raises(DataChannelAccessError):
        store.authorize_token_read(token, expected_registry_id=reg_id_2)


def test_training_control_and_read_probe_remain_separate(tmp_path) -> None:
    tr_store = TrainingRemoteChannelStore(tmp_path / "tr-channels")
    tr_reg = TrainingNodeRegistry(tmp_path / "tr-nodes")
    queue = PluginDeployJobStore(tmp_path / "ops")
    _seed_runner_heartbeat(queue)
    node_id = "gpu-tr-1"
    remote_node_id = str(uuid.uuid4())
    tr_reg.provision_node(
        node_id=node_id,
        host="10.20.30.40",
        install_mode="ssh",
        api_base_url="http://127.0.0.1:8000",
        gpus=[],
        cpu_slots=1,
        ssh_target={
            "remote_node_id": remote_node_id,
            "port": 22,
            "username": "yoao",
            "host_key_fingerprint": _SAMPLE_FP,
        },
    )
    tr_reg.mark_slots_installed(
        node_id,
        {
            s["slot_id"]: f"unit-{s['slot_id']}"
            for s in tr_reg.get_node(node_id)["slots"]
        },
    )
    doc = tr_store.authorize_channel(
        node_id,
        remote_bind_port=0,
        remote_node_id=remote_node_id,
        ssh_host="10.20.30.40",
        ssh_port=22,
        ssh_username="yoao",
        expected_host_key_fingerprint=_SAMPLE_FP,
        owner_runner_id="runner-1",
        owner_deployment="host-1",
        job_id=str(uuid.uuid4()),
    )
    rejected = tr_store.update_forwarder_state(
        node_id,
        channel_epoch=doc["channel_epoch"],
        owner_runner_id="runner-1",
        state="connected",
        forwarder_pid=4242,
        remote_bind_port=45001,
        consumer_probe_ok=True,
        control_path_verified=False,
    )
    assert rejected is None

    accepted = tr_store.update_forwarder_state(
        node_id,
        channel_epoch=doc["channel_epoch"],
        owner_runner_id="runner-1",
        state="connected",
        forwarder_pid=4242,
        remote_bind_port=45001,
        consumer_probe_ok=True,
        control_path_verified=True,
    )
    assert accepted is not None and accepted["state"] == "connected"
    assert accepted["remote_bind_port"] == 45001


@pytest.mark.asyncio
async def test_master_key_guard_blocks_silent_new_key_when_paired_node_exists(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    node_id = uuid.uuid4()
    pub, priv, key_fp, comment = generate_node_ed25519_keypair(node_id, 1)
    cipher = wrap_node_private_key(priv)
    await db_session.execute(
        text(
            "SELECT yoao_inference_topology_v1.upsert_remote_compute_node(CAST(:p AS jsonb))"
        ),
        {
            "p": (
                f'{{"id":"{node_id}","name":"MK Guard Node","ssh_host":"10.99.0.5",'
                f'"ssh_port":22,"ssh_username":"yoao","host_key_fingerprint":"{_SAMPLE_FP}",'
                f'"ssh_public_key":"{pub}","ssh_key_fingerprint":"{key_fp}",'
                f'"ssh_key_comment":"{comment}","ssh_private_key_ciphertext":"{cipher}",'
                f'"status":"paired"}}'
            )
        },
    )
    await db_session.commit()
    has_keys = bool(
        await db_session.scalar(
            text("SELECT yoao_inference_topology_v1.has_encrypted_remote_node_keys()")
        )
    )
    assert has_keys is True

    monkeypatch.setattr("app.core.master_key.settings.yoao_master_key", None)
    monkeypatch.setattr("app.core.master_key.settings.yoao_master_key_file", None)
    monkeypatch.setattr(
        "app.core.master_key.settings.yoao_data_dir", str(tmp_path / "empty-data")
    )
    monkeypatch.delenv("YOAO_MASTER_KEY", raising=False)
    monkeypatch.delenv("YOAO_MASTER_KEY_FILE", raising=False)

    orig_scalar = db_session.scalar

    async def _fake_scalar(stmt, *args, **kwargs):
        if "get_master_key_fingerprint" in str(stmt):
            return None
        return await orig_scalar(stmt, *args, **kwargs)

    monkeypatch.setattr(db_session, "scalar", _fake_scalar)
    with pytest.raises(MasterKeyMismatchError):
        await verify_or_initialize_master_key_in_db(db_session)


def test_manage_inference_ssh_accepts_rotated_paired_host_fingerprint(tmp_path):
    from app.services.plugin_deploy_operations import PluginDeployJobStore

    store = PluginDeployJobStore(tmp_path / "ops")
    node_id = str(uuid.uuid4())
    inst_id = str(uuid.uuid4())
    old_fp = "SHA256:" + "A" * 43
    new_fp = "SHA256:" + "B" * 43

    store.record_node_heartbeat(
        {
            "deployment": "local-ssh",
            "runner_id": "runner-ssh-1",
            "endpoint_host": "127.0.0.1",
            "docker_available": True,
            "docker_network": "yoao-plugins",
            "allowed_image_hosts": ["ghcr.io"],
            "allowed_ports": [18100],
            "occupied_ports": [],
            "available_gpus": [],
            "owned_installations": [inst_id],
            "ssh_targets": [
                {
                    "installation_id": inst_id,
                    "remote_node_id": node_id,
                    "ssh_host": "10.20.30.40",
                    "ssh_port": 22,
                    "ssh_username": "yoao",
                    "expected_host_key_fingerprint": old_fp,
                    "runtime_mode": "container",
                    "host_port": 18100,
                }
            ],
            "catalog_images": [],
            "execution_modes": ["container"],
        }
    )

    reserved = store.reserve(
        action="manage_inference_ssh",
        payload={
            "installation_id": inst_id,
            "operation": "uninstall",
            "remote_node_id": node_id,
            "ssh_host": "10.20.30.40",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": new_fp,
            "runtime_mode": "container",
            "host_port": 18100,
        },
        requested_by_id=str(uuid.uuid4()),
        requested_by_role="super_admin",
        expected_deployment="local-ssh",
        expected_runner_id="runner-ssh-1",
    )
    assert reserved["payload"]["expected_host_key_fingerprint"] == new_fp


@pytest.mark.asyncio
@pytest.mark.parametrize("mismatch", [False, True])
async def test_get_remote_node_recovers_pending_pairing_command_without_rotating(
    httpx_client: AsyncClient,
    auth_headers,
    monkeypatch: pytest.MonkeyPatch,
    mismatch: bool,
) -> None:
    from app.services import remote_compute_nodes as rcn

    client = httpx_client

    def verify_login(**kwargs) -> None:
        if mismatch:
            raise rcn._PinnedHostKeyMismatch(_SAMPLE_FP, _DRIFT_FP)

    monkeypatch.setattr(rcn, "check_remote_node_egress_allowed", lambda _host: None)
    monkeypatch.setattr(
        rcn,
        "probe_ssh_host_fingerprint",
        lambda host, port: {"key_type": "ssh-ed25519", "fingerprint": _SAMPLE_FP},
    )
    monkeypatch.setattr(rcn, "verify_paired_login_sync", verify_login)

    pair_res = await client.post(
        "/api/v1/admin/remote-nodes/pair",
        headers=auth_headers,
        json={
            "name": "Manual Box",
            "ssh_host": "10.20.30.55",
            "ssh_port": 22,
            "ssh_username": "yoao",
            "expected_host_key_fingerprint": _SAMPLE_FP,
            "host_key_type": "ssh-ed25519",
            "bootstrap_auth_method": "manual_command",
        },
    )
    assert pair_res.status_code == 200, pair_res.text
    paired_body = pair_res.json()
    node_id = paired_body["node"]["id"]
    initial_cmd = paired_body["pairing_command"]
    assert initial_cmd
    assert paired_body["node"]["status"] == "pending_pair"
    initial_gen = paired_body["node"]["key_generation"]
    initial_fp = paired_body["node"]["ssh_key_fingerprint"]

    get_res = await client.get(
        f"/api/v1/admin/remote-nodes/{node_id}", headers=auth_headers
    )
    assert get_res.status_code == 200, get_res.text
    detail = get_res.json()
    assert detail["status"] == "pending_pair"
    assert detail["pairing_command"] == initial_cmd
    assert detail["key_generation"] == initial_gen
    assert detail["ssh_key_fingerprint"] == initial_fp
    assert "ssh_private_key_ciphertext" not in detail

    confirm_res = await client.post(
        f"/api/v1/admin/remote-nodes/{node_id}/confirm-pair", headers=auth_headers
    )
    if mismatch:
        assert confirm_res.status_code == 409, confirm_res.text
        assert confirm_res.json()["detail"]["error_code"] == "ssh_host_key_mismatch"
    else:
        assert confirm_res.status_code == 200, confirm_res.text
        assert confirm_res.json()["status"] == "paired"

    after_res = await client.get(
        f"/api/v1/admin/remote-nodes/{node_id}", headers=auth_headers
    )
    assert after_res.status_code == 200
    after = after_res.json()
    assert after["pairing_command"] is None
    assert after["key_generation"] == initial_gen
    assert after["status"] == ("fingerprint_mismatch" if mismatch else "paired")
    if mismatch:
        assert after["host_key_fingerprint"] == _SAMPLE_FP
        assert after["last_observed_fingerprint"] == _DRIFT_FP


@pytest.mark.asyncio
async def test_pair_reuses_existing_endpoint_node_id_and_generation_for_key_comment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services import remote_compute_nodes as rcn

    existing_id = uuid.uuid4()
    captured: dict[str, object] = {}

    async def _fake_list(_db, *, include_unpaired: bool = False):
        assert include_unpaired is True
        return [
            {
                "id": str(existing_id),
                "ssh_host": "10.20.30.40",
                "ssh_port": 22,
                "ssh_username": "yoao",
                "key_generation": 3,
                "status": "unpaired",
            }
        ]

    async def _fake_upsert(_db, payload):
        captured["payload"] = dict(payload)
        return {**payload, "key_generation": 4}

    monkeypatch.setattr(rcn, "list_remote_compute_nodes", _fake_list)
    monkeypatch.setattr(rcn, "upsert_remote_compute_node_row", _fake_upsert)
    monkeypatch.setattr(
        rcn,
        "probe_ssh_host_fingerprint",
        lambda _h, _p: {"fingerprint": _SAMPLE_FP, "key_type": "ssh-ed25519"},
    )
    monkeypatch.setattr(rcn, "wrap_node_private_key", lambda _pem: "wrapped")

    node_doc, cmd = await rcn.pair_remote_compute_node(
        None,  # type: ignore[arg-type]
        name="ws-reuse",
        ssh_host="10.20.30.40",
        ssh_port=22,
        ssh_username="yoao",
        expected_host_key_fingerprint=_SAMPLE_FP,
        bootstrap_auth_method="manual_command",
    )
    assert node_doc["id"] == str(existing_id)
    assert captured["payload"]["ssh_key_comment"] == f"yoao-node:{existing_id}:g4"
    assert cmd and "YOAO_NODE_KEY_INSTALLED" in cmd
