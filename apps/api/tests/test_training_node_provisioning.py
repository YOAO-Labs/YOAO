from __future__ import annotations

import hashlib
import importlib.util
import io
import os
from pathlib import Path
import shlex
import stat
import subprocess
import sys
from unittest.mock import patch
import uuid

import pytest

from app.db.models.training_preview import TrainingPreview, TrainingPreviewResourceLease
from app.db.models.training_run import (
    TrainingAttempt,
    TrainingResourceLease,
)
from app.schemas.training_preview import (
    PreviewClaim,
    PreviewFinish,
    PreviewRecovery,
    PreviewUploads,
)
from app.schemas.training_run import (
    ExecutorClaim,
    ExecutorFence,
    ExecutorFinish,
    ExecutorHeartbeat,
    ExecutorRecovery,
    ExecutorUpload,
)
from app.services import training_remote_channel
from app.services.remote_compute_nodes import (
    generate_node_ed25519_keypair,
    upsert_remote_compute_node_row,
    wrap_node_private_key,
)
from app.services.training_node_provisioner import (
    provision_and_start_training_node,
    revoke_training_node_and_stop_local,
)
from app.services.training_node_registry import (
    TrainingNodeRegistry,
    channel_slots_sha256,
    gpu_slot_id,
)
from tests.test_training_runs import training_config  # noqa: F401
from yoao_inference_contract.paths import DEFAULT_TRAINING_STATE_ROOT

OPS_DIR = Path(__file__).resolve().parents[3] / "scripts/ops"
_SPEC = importlib.util.spec_from_file_location(
    "plugin_ssh_deployer_tn", OPS_DIR / "plugin_ssh_deployer.py"
)
assert _SPEC is not None and _SPEC.loader is not None
plugin_ssh_deployer = importlib.util.module_from_spec(_SPEC)
sys.modules["plugin_ssh_deployer_tn"] = plugin_ssh_deployer
_SPEC.loader.exec_module(plugin_ssh_deployer)


def _extract_tokens_from_manual_command(cmd: str) -> dict[str, str]:
    tokens: dict[str, str] = {}
    lines = cmd.splitlines()
    idx = 0
    while idx < len(lines):
        line = lines[idx].strip()
        if "install -m 0600 /dev/stdin" in line and ".token <<'YOAO_TOKEN_EOF'" in line:
            before_heredoc = line.split("<<'YOAO_TOKEN_EOF'", 1)[0].strip()
            token_path = before_heredoc.split()[-1].strip("'\"")
            filename = Path(token_path).name
            stem = filename[: -len(".token")]
            if idx + 1 < len(lines):
                tokens[stem] = lines[idx + 1].strip()
            idx += 2
            continue
        idx += 1
    return tokens


def test_manual_node_provisioning_canonical_resources_private_0600_delivery_and_idempotency(
    tmp_path: Path,
) -> None:
    reg = TrainingNodeRegistry(tmp_path)
    gpu_uuid = "GPU-11111111-2222-3333-4444-555555555555"

    first = reg.provision_node(
        node_id="gpu-node-1",
        host="192.168.1.50",
        install_mode="manual",
        api_base_url="http://192.168.1.10:8000",
        gpus=[{"physical_gpu_uuid": gpu_uuid}],
    )
    assert first["reused_existing"] is False
    assert first["newly_issued_slots"] == 2
    assert first["contains_lease_signing_key"] is False
    assert first["node"]["lifecycle_state"] == "registered"
    assert (
        first["node"]["executor_api_url"]
        == "http://192.168.1.10:8000/api/v1/internal/training"
    )

    cmd = first["manual_setup_command"]
    assert "LEASE_SIGNING_KEY" not in cmd
    assert "docker" not in cmd.lower()
    assert "TRAINING_EXECUTOR_TOKEN=" not in cmd
    assert "TRAINING_API_BASE_URL=" not in cmd
    assert "TRAINING_EXECUTOR_NODE_ID=" not in cmd
    assert "TRAINING_API_URL=http://192.168.1.10:8000/api/v1/internal/training" in cmd
    assert "TRAINING_NODE_ID=gpu-node-1" in cmd
    assert f"TRAINING_GPU_UUID={gpu_uuid}" in cmd
    assert "TRAINING_DEVICE_KIND=gpu" in cmd
    assert "TRAINING_EXECUTOR_ROLE=training" in cmd
    assert "TRAINING_EXECUTOR_ROLE=preview" in cmd
    assert "TRAINING_EXECUTOR_TOKEN_FILE=" in cmd
    assert "install -m 0600 /dev/stdin" in cmd

    raw_on_disk = reg.path.read_text(encoding="utf-8")
    assert "yoao_tn_" not in raw_on_disk

    slots = first["node"]["slots"]
    assert [s["resource_id"] for s in slots] == [
        f"gpu-node-1/{gpu_uuid}",
        "gpu-node-1/augmentation-preview/cpu-0",
    ]
    assert slots[0]["slot_id"] == gpu_slot_id(gpu_uuid)
    assert len([s for s in slots if s["purpose"] == "preview"]) == 1
    assert len({s["state_dir"] for s in slots}) == len(slots)

    second = reg.provision_node(
        node_id="gpu-node-1",
        host="192.168.1.50",
        install_mode="manual",
        api_base_url="http://192.168.1.10:8000",
        gpus=[{"physical_gpu_uuid": gpu_uuid}],
    )
    assert second["reused_existing"] is True
    assert second["newly_issued_slots"] == 0
    assert len(second["node"]["slots"]) == 2
    assert len([s for s in second["node"]["slots"] if s["purpose"] == "preview"]) == 1

    tokens = _extract_tokens_from_manual_command(cmd)
    train_tok = tokens[f"gpu-node-1-{gpu_slot_id(gpu_uuid)}"]
    preview_tok = tokens["gpu-node-1-preview-cpu"]

    train_id = reg.verify_scoped_token(train_tok, expected_purpose="training")
    assert train_id is not None
    assert train_id.allows_resource(f"gpu-node-1/{gpu_uuid}") is True
    assert (
        train_id.allows_resource("gpu-node-1/GPU-99999999-2222-3333-4444-555555555555")
        is False
    )
    assert train_id.allows_resource("gpu-node-1/augmentation-preview/cpu-0") is False
    assert reg.verify_scoped_token(train_tok, expected_purpose="preview") is None

    prev_id = reg.verify_scoped_token(preview_tok, expected_purpose="preview")
    assert prev_id is not None
    assert prev_id.allows_resource("gpu-node-1/augmentation-preview/cpu-0") is True
    assert prev_id.allows_resource(f"gpu-node-1/{gpu_uuid}") is False
    assert reg.verify_scoped_token(preview_tok, expected_purpose="training") is None

    reg.revoke_node("gpu-node-1", slot_id=gpu_slot_id(gpu_uuid))
    assert reg.verify_scoped_token(train_tok, expected_purpose="training") is None
    assert reg.verify_scoped_token(preview_tok, expected_purpose="preview") is not None

    reg.revoke_node("gpu-node-1")
    assert reg.verify_scoped_token(preview_tok, expected_purpose="preview") is None


@pytest.mark.parametrize("custom_state", [False, True])
@pytest.mark.asyncio
async def test_local_provisioning_installs_supervisors_resumes_partial_failure_and_strips_signing_keys(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, custom_state: bool
) -> None:
    data = tmp_path / "platform"
    slots = data / "training/slots/local"
    monkeypatch.setattr("app.config.settings.yoao_data_dir", str(data))
    monkeypatch.setenv("SECRET_KEY", "super-secret-platform-key")
    monkeypatch.setenv("TRAINING_LEASE_SIGNING_KEY", "v1:platform-only-lease-key")
    monkeypatch.setenv("DATABASE_URL", "postgresql://secret:pass@127.0.0.1/db")

    launched: list[dict[str, str]] = []
    alive_pids: set[int] = set()
    next_pid = 41000
    fail_preview_once = True

    def _fake_launcher(*, python_bin, cwd, env, log_path):
        nonlocal next_pid, fail_preview_once
        if env.get("TRAINING_EXECUTOR_ROLE") == "preview" and fail_preview_once:
            fail_preview_once = False
            raise RuntimeError("simulated transient preview supervisor boot failure")
        assert "SECRET_KEY" not in env
        assert "TRAINING_LEASE_SIGNING_KEY" not in env
        assert "DATABASE_URL" not in env
        assert "TRAINING_EXECUTOR_TOKEN" not in env
        token_path = Path(env["TRAINING_EXECUTOR_TOKEN_FILE"])
        assert token_path.parent == slots
        assert token_path.is_file()
        assert stat.S_IMODE(token_path.stat().st_mode) == 0o600
        launched.append(dict(env))
        next_pid += 1
        alive_pids.add(next_pid)
        return next_pid, next_pid, f"ticks-{next_pid}"

    monkeypatch.setattr(
        "app.services.training_node_provisioner._read_proc_start_ticks",
        lambda pid: f"ticks-{pid}" if pid in alive_pids else None,
    )
    monkeypatch.setattr(
        "app.services.training_node_provisioner._terminate_process_record",
        lambda rec, **_kw: alive_pids.discard(rec.pid),
    )
    monkeypatch.setattr(
        "app.services.training_node_provisioner.probe_local_training_gpus",
        lambda: [],
    )

    expected_state = (
        tmp_path / "executor-state" if custom_state else data / "training/state"
    )
    state_root = str(expected_state) if custom_state else DEFAULT_TRAINING_STATE_ROOT
    with pytest.raises(Exception, match="simulated transient preview"):
        await provision_and_start_training_node(
            None,
            node_id="local",
            host="127.0.0.1",
            install_mode="local",
            api_base_url="http://127.0.0.1:8000",
            state_root=state_root,
            base_dir=tmp_path,
            local_launcher=_fake_launcher,
        )

    reg = TrainingNodeRegistry(tmp_path)
    partial_node = reg.get_node("local")
    assert partial_node is not None
    assert partial_node["lifecycle_state"] == "registered"
    assert partial_node["last_install_error"] is not None
    by_slot = {s["slot_id"]: s for s in partial_node["slots"]}
    assert by_slot["cpu-0"]["installed"] is True
    assert Path(by_slot["cpu-0"]["state_dir"]).is_relative_to(expected_state)
    assert by_slot["cpu-0"]["lifecycle_state"] == "installed"
    assert by_slot["preview-cpu"]["installed"] is False
    assert by_slot["preview-cpu"]["lifecycle_state"] == "registered"
    assert [slot["slot_id"] for slot in reg.channel_slots("local")] == ["cpu-0"]
    assert len(launched) == 1

    resumed = await provision_and_start_training_node(
        None,
        node_id="local",
        host="127.0.0.1",
        install_mode="local",
        api_base_url="http://127.0.0.1:8000",
        state_root=state_root,
        base_dir=tmp_path,
        local_launcher=_fake_launcher,
    )
    assert resumed["reused_existing"] is True
    assert resumed["newly_issued_slots"] == 1
    assert resumed["configured_units"] == [
        "yoao-training-executor@local-preview-cpu.service"
    ]
    assert resumed["skipped_existing"] == ["yoao-training-executor@local-cpu-0.service"]
    assert "yoao_tn_" not in resumed["manual_setup_command"]
    assert resumed["node"]["lifecycle_state"] == "installed"
    assert resumed["node"]["last_install_error"] is None
    assert len(launched) == 2

    repeated = await provision_and_start_training_node(
        None,
        node_id="local",
        host="127.0.0.1",
        install_mode="local",
        api_base_url="http://127.0.0.1:8000",
        state_root=state_root,
        base_dir=tmp_path,
        local_launcher=_fake_launcher,
    )
    assert repeated["newly_issued_slots"] == 0
    assert repeated["configured_units"] == []
    assert sorted(repeated["skipped_existing"]) == [
        "yoao-training-executor@local-cpu-0.service",
        "yoao-training-executor@local-preview-cpu.service",
    ]
    assert len(launched) == 2

    revoked_out = await revoke_training_node_and_stop_local(
        None, "local", base_dir=tmp_path
    )
    assert revoked_out["lifecycle_state"] == "revoked"
    assert alive_pids == set()
    assert not any(slots.glob("*.token"))


@pytest.mark.asyncio
async def test_ssh_training_node_provision_uses_paired_node_auto_probes_gpu_and_sftp_0600(
    db_session, tmp_path: Path
) -> None:
    written_files: dict[str, bytes] = {}
    chmods: dict[str, int] = {}
    executed_cmds: list[str] = []
    closed_clients: list[bool] = []
    gpu_uuid = "GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    fp = "SHA256:" + "A" * 43
    remote_node_id = uuid.uuid4()
    pub_key, priv_pem, key_fp, comment = generate_node_ed25519_keypair(
        remote_node_id, 1
    )
    await upsert_remote_compute_node_row(
        db_session,
        {
            "id": str(remote_node_id),
            "name": "Train Node N1",
            "ssh_host": "192.168.1.77",
            "ssh_port": 22,
            "ssh_username": "ubuntu",
            "host_key_fingerprint": fp,
            "host_key_type": "ssh-ed25519",
            "ssh_public_key": pub_key,
            "ssh_key_fingerprint": key_fp,
            "ssh_key_comment": comment,
            "ssh_private_key_ciphertext": wrap_node_private_key(priv_pem),
            "status": "paired",
        },
    )

    class _FakeSftpHandle:
        def __init__(self, path: str) -> None:
            self._path = path
            self._buf = bytearray()

        def write(self, data: bytes) -> None:
            self._buf.extend(data)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            written_files[self._path] = bytes(self._buf)

    class _FakeSftp:
        def open(self, path: str, mode: str):
            return _FakeSftpHandle(path)

        def chmod(self, path: str, mode: int) -> None:
            chmods[path] = mode

        def close(self) -> None:
            return None

    class _FakeChan:
        def __init__(self, rc: int) -> None:
            self._rc = rc

        def recv_exit_status(self) -> int:
            return self._rc

    class _FakeOut:
        def __init__(self, text: str, rc: int) -> None:
            self._buf = io.BytesIO(text.encode("utf-8"))
            self.channel = _FakeChan(rc)

        def read(self) -> bytes:
            return self._buf.read()

    class _FakeClient:
        def open_sftp(self):
            return _FakeSftp()

        def close(self) -> None:
            closed_clients.append(True)

        def exec_command(self, cmd: str, timeout: float = 60.0):
            executed_cmds.append(cmd)
            if "nvidia-smi" in cmd:
                return (
                    _FakeOut("", 0),
                    _FakeOut(f"{gpu_uuid}, NVIDIA A100\n", 0),
                    _FakeOut("", 0),
                )
            if "realpath $HOME/.local/share/yoao/training/slots/n1" in cmd:
                return (
                    _FakeOut("", 0),
                    _FakeOut(
                        "/home/u/.local/share/yoao/training/slots/n1\n"
                        "/home/u/.config/systemd/user\n",
                        0,
                    ),
                    _FakeOut("", 0),
                )
            if "is-active" in cmd:
                return (_FakeOut("", 0), _FakeOut("", 3), _FakeOut("", 0))
            return _FakeOut("", 0), _FakeOut("", 0), _FakeOut("", 0)

    fake_mod = plugin_ssh_deployer
    with (
        patch(
            "app.services.training_node_provisioner.load_ssh_deployer_module",
            return_value=fake_mod,
        ),
        patch.object(
            fake_mod,
            "connect_pinned_ssh",
            return_value=_FakeClient(),
        ) as mock_connect,
    ):
        res = await provision_and_start_training_node(
            db_session,
            node_id="n1",
            host="192.168.1.77",
            install_mode="ssh",
            api_base_url="http://192.168.1.10:8000",
            remote_node_id=remote_node_id,
            base_dir=tmp_path,
        )

    assert mock_connect.called
    assert mock_connect.call_args.kwargs["auth_method"] == "private_key"
    assert mock_connect.call_args.kwargs["private_key"] == priv_pem
    assert closed_clients == [True]

    raw_reg = (tmp_path / "training-nodes" / "registry.json").read_text(
        encoding="utf-8"
    )
    assert "BEGIN OPENSSH PRIVATE KEY" not in raw_reg
    assert priv_pem not in raw_reg
    assert "yoao_tn_" not in raw_reg
    assert "yoao_tn_" not in res["manual_setup_command"]
    assert "BEGIN OPENSSH PRIVATE KEY" not in res["manual_setup_command"]
    assert all("yoao_tn_" not in cmd for cmd in executed_cmds)
    assert res["node"]["ssh_target"]["remote_node_id"] == str(remote_node_id)

    assert res["node"]["lifecycle_state"] == "installed"
    slots = res["node"]["slots"]
    assert [s["resource_id"] for s in slots] == [
        f"n1/{gpu_uuid}",
        "n1/augmentation-preview/cpu-0",
    ]

    gpu_sid = gpu_slot_id(gpu_uuid)
    gpu_env_path = f"/home/u/.local/share/yoao/training/slots/n1/n1-{gpu_sid}.env"
    gpu_tok_path = f"/home/u/.local/share/yoao/training/slots/n1/n1-{gpu_sid}.token"
    prev_env_path = "/home/u/.local/share/yoao/training/slots/n1/n1-preview-cpu.env"
    prev_tok_path = "/home/u/.local/share/yoao/training/slots/n1/n1-preview-cpu.token"

    for p in (gpu_env_path, gpu_tok_path, prev_env_path, prev_tok_path):
        assert p in written_files
        assert chmods[p] == 0o600

    gpu_env_text = written_files[gpu_env_path].decode("utf-8")
    assert (
        "TRAINING_API_URL=http://192.168.1.10:8000/api/v1/internal/training"
        in gpu_env_text
    )
    assert "TRAINING_NODE_ID=n1" in gpu_env_text
    assert "TRAINING_DEVICE_KIND=gpu" in gpu_env_text
    assert f"TRAINING_GPU_UUID={gpu_uuid}" in gpu_env_text
    assert f"TRAINING_EXECUTOR_TOKEN_FILE={gpu_tok_path}" in gpu_env_text
    assert "TRAINING_EXECUTOR_TOKEN=" not in gpu_env_text
    assert "LEASE_SIGNING" not in gpu_env_text

    prev_env_text = written_files[prev_env_path].decode("utf-8")
    assert "TRAINING_EXECUTOR_ROLE=preview" in prev_env_text
    assert "TRAINING_DEVICE_KIND=cpu" in prev_env_text
    assert f"TRAINING_EXECUTOR_TOKEN_FILE={prev_tok_path}" in prev_env_text

    for sid in (gpu_sid, "preview-cpu"):
        unit = f"/home/u/.config/systemd/user/yoao-training-executor@n1-{sid}.service"
        assert (
            b"EnvironmentFile=/home/u/.local/share/yoao/training/slots/n1/%i.env"
            in written_files[unit]
        )

    reg = TrainingNodeRegistry(tmp_path)
    expected = []
    for sid, purpose, path in [
        (gpu_sid, "training", gpu_tok_path),
        ("preview-cpu", "preview", prev_tok_path),
    ]:
        token = written_files[path].strip()
        identity = reg.verify_scoped_token(token.decode(), expected_purpose=purpose)
        assert identity is not None and identity.slot_id == sid
        expected.append(
            {
                "slot_id": sid,
                "purpose": purpose,
                "token_sha256": hashlib.sha256(token).hexdigest(),
            }
        )
    assert reg.channel_slots("n1") == expected
    reg.revoke_node("n1", slot_id=gpu_sid)
    assert reg.channel_slots("n1") == [expected[1]]
    reg.revoke_node("n1")
    assert reg.channel_slots("n1") == []


@pytest.mark.asyncio
async def test_ssh_reprovision_syncs_verified_control_address_without_restarting_slots(
    db_session, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    slot_dir = home / ".local/share/yoao/training/slots/node"
    slot_dir.mkdir(parents=True)
    (home / ".config/systemd/user").mkdir(parents=True)
    service_actions = []

    class RemoteFiles:
        def open_sftp(self):
            return self

        def open(self, path, mode):
            return Path(path).open(mode)

        def chmod(self, path, mode):
            Path(path).chmod(mode)

        def close(self):
            pass

    def remote_command(client, cmd, *, timeout=60):
        if "mkdir" in cmd and "systemd/user" in cmd:
            return 0, f"{slot_dir}\n{home / '.config/systemd/user'}\n", ""
        if cmd.startswith("systemctl --user is-active"):
            return 3, "", ""
        if cmd.startswith("systemctl"):
            service_actions.append(cmd)
        if cmd.startswith("python3 -c "):
            proc = subprocess.run(
                shlex.split(cmd),
                env={"HOME": str(home)},
                capture_output=True,
                text=True,
                timeout=timeout,
            )
            return proc.returncode, proc.stdout, proc.stderr
        return 0, "", ""

    monkeypatch.setattr(
        "app.services.training_node_provisioner.load_ssh_deployer_module",
        lambda: plugin_ssh_deployer,
    )
    monkeypatch.setattr(
        plugin_ssh_deployer, "connect_pinned_ssh", lambda **kw: RemoteFiles()
    )
    monkeypatch.setattr(plugin_ssh_deployer, "_exec_fixed", remote_command)
    store = training_remote_channel.TrainingRemoteChannelStore(tmp_path / "channels")
    monkeypatch.setattr(
        training_remote_channel, "get_training_channel_store", lambda: store
    )
    reg = TrainingNodeRegistry(tmp_path)
    fingerprint = "SHA256:" + "A" * 43
    direct = "https://platform.example/api/v1/internal/training"
    remote_node_id = uuid.uuid4()
    pub_key, priv_pem, key_fp, comment = generate_node_ed25519_keypair(
        remote_node_id, 1
    )
    await upsert_remote_compute_node_row(
        db_session,
        {
            "id": str(remote_node_id),
            "name": "Reprov Node",
            "ssh_host": "remote.example",
            "ssh_port": 2222,
            "ssh_username": "trainer",
            "host_key_fingerprint": fingerprint,
            "host_key_type": "ssh-ed25519",
            "ssh_public_key": pub_key,
            "ssh_key_fingerprint": key_fp,
            "ssh_key_comment": comment,
            "ssh_private_key_ciphertext": wrap_node_private_key(priv_pem),
            "status": "paired",
        },
    )

    async def install(cpu_slots=1):
        return await provision_and_start_training_node(
            db_session,
            node_id="node",
            host="remote.example",
            install_mode="ssh",
            api_base_url="https://platform.example",
            cpu_slots=cpu_slots,
            state_root=str(tmp_path / "slots"),
            base_dir=tmp_path,
            remote_node_id=remote_node_id,
        )

    first = await install()
    assert first["node"]["executor_api_url"] == direct
    slots = reg.channel_slots("node")
    slot_ids = [s["slot_id"] for s in slots]
    assert slot_ids == ["cpu-0", "preview-cpu"]
    original_tokens = {p: p.read_bytes() for p in slot_dir.glob("*.token")}
    assert service_actions
    service_actions.clear()

    def connect(port, username="trainer"):
        auth = store.authorize_channel(
            "node",
            remote_bind_port=port,
            ssh_host="remote.example",
            ssh_port=2222,
            ssh_username=username,
            expected_host_key_fingerprint=fingerprint,
            slots_sha256=channel_slots_sha256(slots),
            owner_runner_id="runner",
        )
        assert (
            store.update_forwarder_state(
                "node",
                channel_epoch=auth["channel_epoch"],
                state="connected",
                owner_runner_id="runner",
                forwarder_pid=os.getpid(),
                consumer_probe_ok=True,
                control_path_verified=True,
            )
            is not None
        )

    def assert_slot_url(expected):
        for sid in slot_ids:
            env = slot_dir / f"node-{sid}.env"
            assert stat.S_IMODE(env.stat().st_mode) == 0o600
            lines = env.read_text().splitlines()
            assert f"TRAINING_API_URL={expected}" in lines
            assert f"TRAINING_EXECUTOR_TOKEN_FILE={env.with_suffix('.token')}" in lines

    connect(19444)
    plugin_ssh_deployer.sync_remote_training_channel(
        RemoteFiles(), node_id="node", slot_ids=slot_ids, control_channel_port=19444
    )
    assert_slot_url("http://127.0.0.1:19444/api/v1/internal/training")
    connect(19445)
    reused = await install()
    assert (
        reused["node"]["executor_api_url"]
        == "http://127.0.0.1:19445/api/v1/internal/training"
    )
    assert_slot_url("http://127.0.0.1:19445/api/v1/internal/training")
    connect(19446, username="another-user")
    await install()
    assert_slot_url(direct)
    connect(19447)
    await install()
    store.disconnect_channel("node")
    await install()
    assert_slot_url(direct)
    assert service_actions == []
    assert {p: p.read_bytes() for p in slot_dir.glob("*.token")} == original_tokens
    connect(19448)
    expanded = await install(cpu_slots=2)
    slot_ids.append("cpu-1")
    assert expanded["node"]["executor_api_url"] == direct
    assert_slot_url(direct)


@pytest.mark.asyncio
async def test_real_db_provisioned_nodes_enforce_post_claim_ownership_and_drain_before_repair(
    db_session,
    httpx_client,
    super_admin,
    training_config,  # noqa: F811
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from yoao_training_contract.input_membership import (
        POLICY_DIGEST as INPUT_POLICY_DIGEST,
    )
    from yoao_training_contract.preview import POLICY_DIGEST
    from yoao_training_contract.trainer_plugin import TRAINER_PROTOCOL_VERSION
    from tests.test_training_dataset_analysis import inputs
    from tests.test_training_runs import (
        IMAGE,
        create_run,
        executor_claim,
        ready_dataset,
    )
    from tests.trainer_plugin_fixtures import (
        DEFAULT_TEST_BASE_ASSET_SHAS,
        ULTRALYTICS_VERSION,
        ultralytics_schema,
    )

    monkeypatch.setattr(
        "app.services.training_node_registry.training_nodes_registry_path",
        lambda base_dir=None: (
            (base_dir or tmp_path) / "training-nodes" / "registry.json"
        ),
    )
    monkeypatch.setattr(
        "app.config.settings.ml_backend_storage_host",
        "192.168.10.1:9000",
    )

    admin, admin_token = super_admin
    auth_headers = {"Authorization": f"Bearer {admin_token}"}
    gpu_a0 = "GPU-aaaa0000-1111-2222-3333-444444444444"
    gpu_a1 = "GPU-aaaa1111-1111-2222-3333-444444444444"

    prov_a = await httpx_client.post(
        "/api/v1/admin/training/nodes/provision",
        headers=auth_headers,
        json={
            "node_id": "node-a",
            "host": "192.168.10.20",
            "install_mode": "manual",
            "api_base_url": "http://192.168.10.1:8000",
            "gpus": [
                {"physical_gpu_uuid": gpu_a0},
                {"physical_gpu_uuid": gpu_a1},
            ],
        },
    )
    assert prov_a.status_code == 200, prov_a.text
    prov_a_body = prov_a.json()
    assert prov_a_body["node"]["lifecycle_state"] == "registered"
    tokens_a = _extract_tokens_from_manual_command(prov_a_body["manual_setup_command"])
    tok_a_gpu0 = tokens_a[f"node-a-{gpu_slot_id(gpu_a0)}"]
    tok_a_gpu1 = tokens_a[f"node-a-{gpu_slot_id(gpu_a1)}"]
    tok_a_prev = tokens_a["node-a-preview-cpu"]

    prov_b = await httpx_client.post(
        "/api/v1/admin/training/nodes/provision",
        headers=auth_headers,
        json={
            "node_id": "node-b",
            "host": "192.168.10.21",
            "install_mode": "manual",
            "api_base_url": "http://192.168.10.1:8000",
            "gpus": [],
        },
    )
    assert prov_b.status_code == 200, prov_b.text
    tokens_b = _extract_tokens_from_manual_command(
        prov_b.json()["manual_setup_command"]
    )
    tok_b_cpu0 = tokens_b["node-b-cpu-0"]
    tok_b_prev = tokens_b["node-b-preview-cpu"]

    base_runtime = {
        **executor_claim().runtime,
        "training_saved_prefix_schema": 2,
        "input_receipt_policy_digest": INPUT_POLICY_DIGEST,
    }
    runtime_a0 = {**base_runtime, "device_kind": "gpu", "gpu_uuid": gpu_a0}
    runtime_a1 = {**base_runtime, "device_kind": "gpu", "gpu_uuid": gpu_a1}
    preview_runtime = {
        "executor_protocol": 3,
        "trainer_protocols": [TRAINER_PROTOCOL_VERSION],
        "execution_modes": ["container", "local_process"],
        "base_asset_sha256": list(DEFAULT_TEST_BASE_ASSET_SHAS),
        "preview_protocol": 1,
        "preview_policy_digest": POLICY_DIGEST,
        "image_digest": IMAGE,
        "device_kind": "cpu",
        "gpu_uuid": None,
        "frameworks": {"ultralytics": ULTRALYTICS_VERSION},
    }

    idle_a0 = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers={"X-Training-Executor-Token": tok_a_gpu0},
        json=ExecutorClaim(
            executor_id="exec-a0",
            boot_id=uuid.uuid4(),
            claim_id=uuid.uuid4(),
            resource_id=f"node-a/{gpu_a0}",
            runtime=runtime_a0,
        ).model_dump(mode="json"),
    )
    assert idle_a0.status_code == 200 and idle_a0.json() == {
        "assignment": None,
        "approved_local_plugins": [],
    }

    idle_prev_a = await httpx_client.post(
        "/api/v1/internal/training/previews/claim",
        headers={"X-Training-Executor-Token": tok_a_prev},
        json=PreviewClaim(
            purpose="augmentation-preview",
            executor_id="exec-prev-a",
            boot_id=uuid.uuid4(),
            claim_id=uuid.uuid4(),
            resource_id="node-a/augmentation-preview/cpu-0",
            runtime=preview_runtime,
        ).model_dump(mode="json"),
    )
    assert idle_prev_a.status_code == 200 and idle_prev_a.json() == {
        "assignment": None,
        "approved_local_plugins": [],
    }

    nodes_resp = await httpx_client.get(
        "/api/v1/admin/training/nodes", headers=auth_headers
    )
    assert nodes_resp.status_code == 200
    nodes_by_id = {n["node_id"]: n for n in nodes_resp.json()}
    assert nodes_by_id["node-a"]["lifecycle_state"] == "claimable"
    assert nodes_by_id["node-b"]["lifecycle_state"] == "registered"

    project, dataset = await ready_dataset(db_session, admin)
    dataset.snapshot, dataset.manifest = inputs(
        [{"content": "a", "labels": ["car"]}, {"content": "b", "split": "val"}],
        classes=["car"],
    )
    dataset.snapshot_digest = dataset.manifest["source_digest"]
    await db_session.flush()

    run_payload, _ = await create_run(httpx_client, admin_token, project, dataset)
    train_boot = uuid.uuid4()
    train_claim_req = ExecutorClaim(
        executor_id="exec-a0",
        boot_id=train_boot,
        claim_id=uuid.uuid4(),
        resource_id=f"node-a/{gpu_a0}",
        runtime=runtime_a0,
    )
    claimed_train = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers={"X-Training-Executor-Token": tok_a_gpu0},
        json=train_claim_req.model_dump(mode="json"),
    )
    assert claimed_train.status_code == 200, claimed_train.text
    train_assign = claimed_train.json()["assignment"]
    assert train_assign is not None
    assert train_assign["run_id"] == run_payload["id"]
    attempt_id = train_assign["attempt_id"]
    train_fence = {
        "executor_id": "exec-a0",
        "boot_id": str(train_boot),
        "lease_token": train_assign["lease_token"],
    }

    schema = ultralytics_schema("yolo11n")
    monkeypatch.setattr(
        "app.services.training_previews.storage_io.sign_download",
        lambda *_args, **_kwargs: "http://192.168.10.1:9000/preview-src",
    )
    monkeypatch.setattr(
        "app.services.training_previews.storage_io.read",
        lambda _db, _owner, _op, fn, **_kw: _async_val(
            "http://192.168.10.1:9000/preview-src"
        ),
    )
    prev_create = await httpx_client.post(
        f"/api/v1/projects/{project.id}/training-previews",
        headers=auth_headers,
        json={
            "dataset_id": str(dataset.id),
            "framework": "ultralytics",
            "base_model": "yolo11n",
            "configuration": {
                "schema_id": schema["schema_id"],
                "schema_digest": schema["schema_digest"],
                "values": {"epochs": 3, "imgsz": 128},
            },
            "seed": 7,
            "epoch": 1,
            "count": 1,
            "request_id": str(uuid.uuid4()),
        },
    )
    assert prev_create.status_code == 202, prev_create.text
    preview_id = prev_create.json()["id"]
    prev_row = await db_session.get(TrainingPreview, uuid.UUID(preview_id))
    assert prev_row is not None
    assert prev_row.resource_id == "node-a/augmentation-preview/cpu-0"

    prev_boot = uuid.uuid4()
    claimed_prev = await httpx_client.post(
        "/api/v1/internal/training/previews/claim",
        headers={"X-Training-Executor-Token": tok_a_prev},
        json=PreviewClaim(
            purpose="augmentation-preview",
            executor_id="exec-prev-a",
            boot_id=prev_boot,
            claim_id=uuid.uuid4(),
            resource_id="node-a/augmentation-preview/cpu-0",
            runtime=preview_runtime,
        ).model_dump(mode="json"),
    )
    assert claimed_prev.status_code == 200, claimed_prev.text
    prev_assign = claimed_prev.json()["assignment"]
    assert prev_assign is not None and prev_assign["preview_id"] == preview_id
    prev_fence = {
        "executor_id": "exec-prev-a",
        "boot_id": str(prev_boot),
        "lease_token": prev_assign["lease_token"],
    }

    busy_nodes = await httpx_client.get(
        "/api/v1/admin/training/nodes", headers=auth_headers
    )
    busy_a = next(n for n in busy_nodes.json() if n["node_id"] == "node-a")
    slot_states = {s["resource_id"]: s["lifecycle_state"] for s in busy_a["slots"]}
    assert slot_states[f"node-a/{gpu_a0}"] == "online"
    assert slot_states["node-a/augmentation-preview/cpu-0"] == "online"
    assert busy_a["lifecycle_state"] == "online"

    for bad_train_token in (tok_a_gpu1, tok_b_cpu0, tok_a_prev):
        hb_bad = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{attempt_id}/heartbeat",
            headers={"X-Training-Executor-Token": bad_train_token},
            json=ExecutorHeartbeat(**train_fence, events=[]).model_dump(mode="json"),
        )
        assert hb_bad.status_code == 403

        up_bad = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{attempt_id}/uploads",
            headers={"X-Training-Executor-Token": bad_train_token},
            json=ExecutorUpload(
                **train_fence,
                artifacts=[
                    {
                        "name": "train.log",
                        "role": "log",
                        "sha256": "a" * 64,
                        "size_bytes": 16,
                    }
                ],
            ).model_dump(mode="json"),
        )
        assert up_bad.status_code == 403

        fin_bad = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{attempt_id}/finish",
            headers={"X-Training-Executor-Token": bad_train_token},
            json=ExecutorFinish(
                **train_fence,
                status="failed",
                process_exited=True,
                error_message="hijack",
            ).model_dump(mode="json"),
        )
        assert fin_bad.status_code == 403

        rec_bad = await httpx_client.post(
            f"/api/v1/internal/training/attempts/{attempt_id}/recover",
            headers={"X-Training-Executor-Token": bad_train_token},
            json=ExecutorRecovery(
                **train_fence,
                new_boot_id=uuid.uuid4(),
                exclusive_resource_lock=True,
                process_exited=True,
            ).model_dump(mode="json"),
        )
        assert rec_bad.status_code == 403

    for bad_prev_token in (tok_b_prev, tok_a_gpu0, tok_b_cpu0):
        hb_p_bad = await httpx_client.post(
            f"/api/v1/internal/training/previews/{preview_id}/heartbeat",
            headers={"X-Training-Executor-Token": bad_prev_token},
            json=ExecutorFence(**prev_fence).model_dump(mode="json"),
        )
        assert hb_p_bad.status_code == 403

        up_p_bad = await httpx_client.post(
            f"/api/v1/internal/training/previews/{preview_id}/uploads",
            headers={"X-Training-Executor-Token": bad_prev_token},
            json=PreviewUploads(
                **prev_fence,
                artifacts=[
                    {"name": "preview-0.png", "sha256": "a" * 64, "size_bytes": 64},
                    {"name": "report.json", "sha256": "b" * 64, "size_bytes": 64},
                ],
            ).model_dump(mode="json"),
        )
        assert up_p_bad.status_code == 403

        fin_p_bad = await httpx_client.post(
            f"/api/v1/internal/training/previews/{preview_id}/finish",
            headers={"X-Training-Executor-Token": bad_prev_token},
            json=PreviewFinish(
                **prev_fence,
                status="failed",
                process_exited=True,
                error_message="hijack",
            ).model_dump(mode="json"),
        )
        assert fin_p_bad.status_code == 403

        rec_p_bad = await httpx_client.post(
            f"/api/v1/internal/training/previews/{preview_id}/recover",
            headers={"X-Training-Executor-Token": bad_prev_token},
            json=PreviewRecovery(
                **prev_fence,
                recovery_boot_id=uuid.uuid4(),
                exclusive_resource_confirmed=True,
                process_exited=True,
                status="failed",
            ).model_dump(mode="json"),
        )
        assert rec_p_bad.status_code == 403

    t_lease_before = await db_session.get(TrainingResourceLease, f"node-a/{gpu_a0}")
    p_lease_before = await db_session.get(
        TrainingPreviewResourceLease, "node-a/augmentation-preview/cpu-0"
    )
    assert t_lease_before is not None and p_lease_before is not None
    t_epoch_before = t_lease_before.fence_epoch
    p_epoch_before = p_lease_before.fence_epoch

    repair_blocked = await httpx_client.post(
        "/api/v1/admin/training/nodes/provision",
        headers=auth_headers,
        json={
            "node_id": "node-a",
            "host": "192.168.10.20",
            "install_mode": "manual",
            "api_base_url": "http://192.168.10.1:8000",
            "gpus": [
                {"physical_gpu_uuid": gpu_a0},
                {"physical_gpu_uuid": gpu_a1},
            ],
            "re_pair": True,
        },
    )
    assert repair_blocked.status_code == 409, repair_blocked.text
    assert (
        repair_blocked.json()["detail"]["error_code"]
        == "training_node_draining_inflight"
    )

    await db_session.refresh(t_lease_before)
    await db_session.refresh(p_lease_before)
    assert str(t_lease_before.attempt_id) == attempt_id
    assert t_lease_before.fence_epoch == t_epoch_before
    assert str(p_lease_before.preview_id) == preview_id
    assert p_lease_before.fence_epoch == p_epoch_before

    queued_run2, _ = await create_run(httpx_client, admin_token, project, dataset)
    draining_claim = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers={"X-Training-Executor-Token": tok_a_gpu1},
        json=ExecutorClaim(
            executor_id="exec-a1",
            boot_id=uuid.uuid4(),
            claim_id=uuid.uuid4(),
            resource_id=f"node-a/{gpu_a1}",
            runtime=runtime_a1,
        ).model_dump(mode="json"),
    )
    assert draining_claim.status_code == 200
    assert draining_claim.json() == {
        "assignment": None,
        "approved_local_plugins": [],
    }

    hb_ok = await httpx_client.post(
        f"/api/v1/internal/training/attempts/{attempt_id}/heartbeat",
        headers={"X-Training-Executor-Token": tok_a_gpu0},
        json=ExecutorHeartbeat(**train_fence, events=[]).model_dump(mode="json"),
    )
    assert hb_ok.status_code == 200

    fin_train_ok = await httpx_client.post(
        f"/api/v1/internal/training/attempts/{attempt_id}/finish",
        headers={"X-Training-Executor-Token": tok_a_gpu0},
        json=ExecutorFinish(
            **train_fence,
            status="failed",
            process_exited=True,
            error_message="drained cleanly",
        ).model_dump(mode="json"),
    )
    assert fin_train_ok.status_code == 200, fin_train_ok.text

    fin_prev_ok = await httpx_client.post(
        f"/api/v1/internal/training/previews/{preview_id}/finish",
        headers={"X-Training-Executor-Token": tok_a_prev},
        json=PreviewFinish(
            **prev_fence,
            status="failed",
            process_exited=True,
            error_message="preview drained cleanly",
        ).model_dump(mode="json"),
    )
    assert fin_prev_ok.status_code == 200, fin_prev_ok.text

    repair_ok = await httpx_client.post(
        "/api/v1/admin/training/nodes/provision",
        headers=auth_headers,
        json={
            "node_id": "node-a",
            "host": "192.168.10.20",
            "install_mode": "manual",
            "api_base_url": "http://192.168.10.1:8000",
            "gpus": [
                {"physical_gpu_uuid": gpu_a0},
                {"physical_gpu_uuid": gpu_a1},
            ],
            "re_pair": True,
        },
    )
    assert repair_ok.status_code == 200, repair_ok.text
    repair_body = repair_ok.json()
    assert repair_body["re_paired"] is True
    assert repair_body["node"]["draining"] is False

    await db_session.refresh(t_lease_before)
    await db_session.refresh(p_lease_before)
    assert t_lease_before.fence_epoch == t_epoch_before
    assert p_lease_before.fence_epoch == p_epoch_before
    completed_attempt = await db_session.get(TrainingAttempt, uuid.UUID(attempt_id))
    assert completed_attempt is not None and completed_attempt.status == "failed"

    old_tok_rejected = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers={"X-Training-Executor-Token": tok_a_gpu0},
        json=ExecutorClaim(
            executor_id="exec-a0",
            boot_id=uuid.uuid4(),
            claim_id=uuid.uuid4(),
            resource_id=f"node-a/{gpu_a0}",
            runtime=runtime_a0,
        ).model_dump(mode="json"),
    )
    assert old_tok_rejected.status_code == 403

    new_tokens_a = _extract_tokens_from_manual_command(
        repair_body["manual_setup_command"]
    )
    new_tok_a_gpu1 = new_tokens_a[f"node-a-{gpu_slot_id(gpu_a1)}"]
    claim_run2 = await httpx_client.post(
        "/api/v1/internal/training/claim",
        headers={"X-Training-Executor-Token": new_tok_a_gpu1},
        json=ExecutorClaim(
            executor_id="exec-a1-g2",
            boot_id=uuid.uuid4(),
            claim_id=uuid.uuid4(),
            resource_id=f"node-a/{gpu_a1}",
            runtime=runtime_a1,
        ).model_dump(mode="json"),
    )
    assert claim_run2.status_code == 200
    assert claim_run2.json()["assignment"]["run_id"] == queued_run2["id"]


async def _async_val(val):
    return val


def test_ssh_training_node_provision_auto_probes_repo_and_user_systemd_target(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sys

    ops_dir = str(Path(__file__).resolve().parents[3] / "scripts" / "ops")
    if ops_dir not in sys.path:
        sys.path.insert(0, ops_dir)
    import plugin_ssh_deployer

    written_files: dict[str, str] = {}
    seen_cmds: list[str] = []

    def fake_exec(client, cmd: str, *, timeout: float = 30.0):
        seen_cmds.append(cmd)
        if "mkdir -p -m 0700" in cmd and "systemd/user" in cmd:
            return (
                0,
                "/home/tyjt/.local/share/yoao/training/slots/remote-17\n"
                "/home/tyjt/.config/systemd/user\n",
                "",
            )
        if "training-executor/.venv/bin/python" in cmd and "for cand in" in cmd:
            return 0, "/home/tyjt/.local/share/yoao\n", ""
        if "local-plugins.json" in cmd:
            return (
                0,
                "/home/tyjt/.local/share/yoao/training/slots/local-plugins.json\n",
                "",
            )
        if "mkdir -p -m 0700" in cmd:
            return 0, "/tmp/train-state/remote-17-gpu-0\n", ""
        if "systemctl --user is-active --quiet" in cmd:
            return 3, "", ""
        if "systemctl --user" in cmd:
            return 0, "active\n", ""
        return 0, "", ""

    def fake_write(client, path: str, content: str, *, mode: int = 0o600):
        written_files[path] = content

    class _FakeSftpFile:
        def __init__(self, path: str) -> None:
            self._path = path
            self._buf: list[str] = []

        def __enter__(self):
            return self

        def __exit__(self, *a):
            written_files[self._path] = "".join(self._buf)

        def write(self, data: str | bytes) -> None:
            self._buf.append(data.decode("utf-8") if isinstance(data, bytes) else data)

    class _FakeSftp:
        def open(self, path: str, mode: str = "wb"):
            return _FakeSftpFile(path)

        def chmod(self, path: str, mode: int) -> None:
            pass

        def close(self) -> None:
            pass

    class _FakeClient:
        def open_sftp(self):
            return _FakeSftp()

    monkeypatch.setattr(plugin_ssh_deployer, "_exec_fixed", fake_exec)
    monkeypatch.setattr(plugin_ssh_deployer, "_write_remote_private_file", fake_write)

    res = plugin_ssh_deployer.provision_remote_training_node(
        _FakeClient(),
        node_id="remote-17",
        api_base_url="http://172.26.1.23:41810",
        issued_slots=[
            {
                "slot_id": "gpu-0",
                "purpose": "training",
                "device_kind": "gpu",
                "physical_gpu_uuid": "GPU-58863733-f399-e302-3980-de3a0ead6df1",
                "state_dir": "/tmp/train-state/remote-17-gpu-0",
                "token": "yoao_tn_secret_token_1234567890",
            }
        ],
        state_root="/tmp/train-state",
        repo_root="/opt/yoao",
        unit_template_text=(
            "[Unit]\nDescription=YOAO Training Executor\n"
            "[Service]\nWorkingDirectory=@REPO_ROOT@\n"
            "ExecStart=@TRAINING_EXECUTOR_PYTHON@ -m training_executor\n"
            "[Install]\nWantedBy=multi-user.target\n"
        ),
    )
    assert res["configured_units"] == ["yoao-training-executor@remote-17-gpu-0.service"]
    unit_key = (
        "/home/tyjt/.config/systemd/user/yoao-training-executor@remote-17-gpu-0.service"
    )
    assert (
        "/home/tyjt/.local/share/yoao/apps/training-executor/.venv/bin/python"
        in written_files[unit_key]
    )
    assert "WantedBy=default.target" in written_files[unit_key]
    assert "WantedBy=multi-user.target" not in written_files[unit_key]
    env_key = [k for k in written_files if k.endswith(".env")][0]
    assert "TRAINING_LOCAL_PLUGINS_FILE=" not in written_files[env_key]
    assert not any("local-plugins.json" in c for c in seen_cmds)
