"""Comprehensive W2 unit tests covering protocol identity, master key HKDF, manifest v1, and network policy."""

from __future__ import annotations

import concurrent.futures
import json
import stat
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from yoao_inference.host_guard import (
    InferenceAllowlistInvalid,
    InferenceHostDenied,
    resolve_inference_security_profile,
    resolve_pinned_inference_ips,
)
from yoao_inference.plugin_credential_crypto import (
    InferencePluginCredentialError,
    decrypt_plugin_token,
    encrypt_plugin_token,
)
from yoao_inference_contract.master_key import (
    MASTER_KEY_ENV_VAR,
    MASTER_KEY_FILE_ENV_VAR,
    MasterKeyConfigError,
    MasterKeyMismatchError,
    compute_master_key_fingerprint,
    derive_capability_token,
    derive_fernet_key,
    derive_hmac_secret,
    generate_master_key,
    resolve_master_key_bytes,
    verify_key_file_permissions,
)
from yoao_inference_contract.plugin import (
    parse_inference_manifest,
    parse_oci_plugin_manifest,
)
from yoao_protocol_v2.routing_runtime import (
    RouteConfigurationError,
    install_backend_routing_controller,
)
from yoao_protocol_v2.version import PROTOCOL_VERSION
from app.services.plugin_control_access import (
    require_channel_capability,
    require_deployer_runner_capability,
    require_schedule_capability,
)
from app.services.plugin_installation_observation import inspect_inference_address


def _sample_health(challenge: str | None = None) -> dict:
    return {
        "ok": True,
        "ready": True,
        "model_version": "1.2.0",
        "compute": {
            "configured_device": "cpu",
            "effective_device": "cpu",
            "cpu_fallback_supported": False,
        },
        "pool_topology": {"default": {"cap": 1}},
        "residency": {
            "state": "unloaded",
            "gpu_loaded": False,
            "active_requests": 0,
            "builders": 0,
            "borrowers": 0,
            "draining": False,
            "evictable": False,
            "generation": None,
            "pools": {
                "default": {
                    "resident": False,
                    "device": None,
                    "provider": None,
                }
            },
            "boot_id": "boot-w2-unit-001",
            "lifecycle_gate": "legacy",
            "control_epoch": None,
            "identity": None,
        },
    }


def _sample_setup() -> dict:
    return {
        "protocol_version": PROTOCOL_VERSION,
        "plugin_identity": {"plugin_id": "yoao.yolo", "version": "1.2.0"},
        "runtime_info": {"device": "cpu"},
        "pool_topology": {"default": {"cap": 1}},
        "models": [
            {
                "id": "yolo11n",
                "display_name": "YOLO11n",
                "task": "detect",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
                "resource_profile": {"device": "cpu"},
            }
        ],
    }


def test_master_key_concurrent_creation_permissions_hkdf_separation_and_mismatch(
    tmp_path,
):
    data_dir = tmp_path / "data"

    def _init_once(_):
        return resolve_master_key_bytes(environ={}, data_dir=data_dir, auto_create=True)

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(_init_once, range(8)))

    first = results[0]
    assert all(item == first for item in results)
    key_file = data_dir / "master.key"
    assert key_file.is_file()
    assert stat.S_IMODE(key_file.stat().st_mode) == 0o600
    assert verify_key_file_permissions(key_file)

    reloaded = resolve_master_key_bytes(
        environ={}, data_dir=data_dir, auto_create=False
    )
    assert reloaded == first

    fp = compute_master_key_fingerprint(first)
    assert (
        resolve_master_key_bytes(
            environ={}, data_dir=data_dir, auto_create=False, existing_fingerprint=fp
        )
        == first
    )

    with pytest.raises(MasterKeyMismatchError):
        resolve_master_key_bytes(
            environ={},
            data_dir=tmp_path / "empty-dir",
            auto_create=True,
            existing_fingerprint=fp,
        )
    assert not (tmp_path / "empty-dir" / "master.key").exists()

    wrong_key = generate_master_key()
    with pytest.raises(MasterKeyMismatchError):
        resolve_master_key_bytes(
            environ={MASTER_KEY_ENV_VAR: wrong_key},
            existing_fingerprint=fp,
        )

    with pytest.raises(MasterKeyConfigError):
        resolve_master_key_bytes(
            environ={
                MASTER_KEY_ENV_VAR: wrong_key,
                MASTER_KEY_FILE_ENV_VAR: str(key_file),
            }
        )

    key_file.chmod(0o644)
    with pytest.raises(MasterKeyConfigError, match="private"):
        _init_once(0)
    key_file.chmod(0o600)
    original = key_file.rename(data_dir / "original.key")
    key_file.symlink_to(original)
    with pytest.raises(MasterKeyConfigError, match="private"):
        _init_once(0)
    assert original.read_bytes() == key_file.read_bytes()

    inf_k = derive_fernet_key(first, "inference_credentials")
    notif_k = derive_fernet_key(first, "notification_credentials")
    ssh_k = derive_fernet_key(first, "node_ssh_key_wrap")
    train_k = derive_hmac_secret(first, "training_lease_hmac")
    prev_k = derive_hmac_secret(first, "training_preview_lease_hmac")
    cap_sched = derive_capability_token(first, "schedule")
    cap_chan = derive_capability_token(first, "channel")
    cap_dep = derive_capability_token(first, "deployer_runner")
    assert (
        len({inf_k, notif_k, ssh_k, train_k, prev_k, cap_sched, cap_chan, cap_dep}) == 8
    )

    ct = encrypt_plugin_token("tok-abc", inf_k)
    assert decrypt_plugin_token(ct, inf_k) == "tok-abc"
    with pytest.raises(InferencePluginCredentialError):
        decrypt_plugin_token(ct, notif_k)
    with pytest.raises(InferencePluginCredentialError):
        decrypt_plugin_token("plaintext-token-not-allowed", inf_k)


@pytest.mark.parametrize(
    "existing",
    [
        "master.key.fingerprint",
        "derived-capabilities/schedule/schedule.cap",
        "artifacts/model",
    ],
)
def test_api_cannot_rekey_existing_files_without_a_database_fingerprint(
    existing, tmp_path, monkeypatch
):
    from app.config import settings
    from app.core.master_key import resolve_app_master_key

    monkeypatch.setattr(settings, "yoao_data_dir", str(tmp_path))
    original = tmp_path / existing
    original.parent.mkdir(parents=True, exist_ok=True)
    original.write_bytes(b"existing")
    with pytest.raises(MasterKeyMismatchError, match="Restore"):
        resolve_app_master_key(auto_create=True)
    assert not (tmp_path / "master.key").exists()
    assert original.read_bytes() == b"existing"


def test_concurrent_api_startup_with_empty_compose_mounts(tmp_path, monkeypatch):
    from app.config import settings
    from app.core.master_key import resolve_app_master_key

    monkeypatch.setattr(settings, "yoao_data_dir", str(tmp_path))
    for role in ("schedule", "channel", "deployer", "notification", "inference"):
        (tmp_path / "derived-capabilities" / role).mkdir(parents=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        keys = list(
            pool.map(lambda _: resolve_app_master_key(auto_create=True), range(16))
        )
    assert set(keys) == {resolve_app_master_key()}
    assert stat.S_IMODE((tmp_path / "master.key").stat().st_mode) == 0o600


def test_cross_role_capabilities_cannot_impersonate(monkeypatch):
    mk = generate_master_key()
    monkeypatch.setenv(MASTER_KEY_ENV_VAR, mk)
    raw = resolve_master_key_bytes(environ={MASTER_KEY_ENV_VAR: mk})
    sched = f"Bearer {derive_capability_token(raw, 'schedule')}"
    chan = f"Bearer {derive_capability_token(raw, 'channel')}"
    dep = f"Bearer {derive_capability_token(raw, 'deployer_runner')}"

    require_schedule_capability(sched)
    require_channel_capability(chan)
    require_deployer_runner_capability(dep)

    for fn, bad_tokens in (
        (require_schedule_capability, (chan, dep, None, "Bearer wrong")),
        (require_channel_capability, (sched, dep, None, "Bearer wrong")),
        (require_deployer_runner_capability, (sched, chan, None, "Bearer wrong")),
    ):
        for bad in bad_tokens:
            with pytest.raises(HTTPException) as exc:
                fn(bad)
            assert exc.value.status_code == 403


def test_legacy_flat_manifest_and_legacy_route_env_rejected():
    flat_manifest = {
        "plugin_id": "yoao.yolo",
        "version": "1.0.0",
        "publisher": "YOAO",
        "license": "MIT",
        "capabilities": ["inference"],
        "models": [],
        "pools": {"default": {"cap": 1}},
        "resource": {"device": "cpu"},
    }
    with pytest.raises(ValueError, match="yoao-extension-manifest/v1"):
        parse_inference_manifest(flat_manifest)
    with pytest.raises(ValueError, match="yoao-extension-manifest/v1"):
        parse_oci_plugin_manifest(
            json.dumps(flat_manifest),
            artifact="ghcr.io/yoao/yolo@sha256:" + "a" * 64,
        )

    for legacy_env in (
        "ROUTE_CONTROL_TOKEN",
        "ROUTE_CONTROL_TOKEN_FILE",
        "YOAO_PLUGIN_AUTH_TOKEN_FILE",
        "AAP_ROUTE_CONTROL_TOKEN",
    ):
        app = FastAPI()
        with pytest.raises(RouteConfigurationError):
            install_backend_routing_controller(
                app,
                registry_id=uuid4(),
                environ={legacy_env: "legacy-value"},
            )


@pytest.mark.asyncio
async def test_inspect_same_service_with_and_without_auth_and_public_health_auth_setup(
    monkeypatch,
):
    from yoao_protocol_v2.lifecycle import GPU_HEALTH_CHALLENGE_HEADER

    def _mock_transport(require_setup_token: str | None):
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/health":
                ch = request.headers.get(GPU_HEALTH_CHALLENGE_HEADER)
                headers = {GPU_HEALTH_CHALLENGE_HEADER: ch} if ch else {}
                return httpx.Response(200, json=_sample_health(ch), headers=headers)
            if request.url.path == "/setup":
                if require_setup_token is not None:
                    auth = request.headers.get("authorization")
                    if auth != f"Bearer {require_setup_token}":
                        return httpx.Response(401, json={"detail": "unauthorized"})
                return httpx.Response(200, json=_sample_setup())
            return httpx.Response(404)

        return httpx.MockTransport(handler)

    monkeypatch.setattr(
        "yoao_inference.host_guard.build_pinned_http_transport",
        lambda **_kw: _mock_transport(None),
    )
    res_no_tok = await inspect_inference_address(
        raw_address="127.0.0.1:8003",
        auth_token=None,
        security_profile="default",
    )
    res_with_tok = await inspect_inference_address(
        raw_address="127.0.0.1:8003",
        auth_token="short-tok",
        security_profile="default",
    )
    assert res_no_tok["status"] == "ready"
    assert res_with_tok["status"] == "ready"
    assert res_no_tok["plugin_id"] == res_with_tok["plugin_id"] == "yoao.yolo"
    assert res_no_tok["version"] == res_with_tok["version"] == "1.2.0"
    assert res_no_tok["models"] == res_with_tok["models"]
    assert "registration_mode" not in res_no_tok

    monkeypatch.setattr(
        "yoao_inference.host_guard.build_pinned_http_transport",
        lambda **_kw: _mock_transport("expected-secret-token"),
    )
    res_auth_req = await inspect_inference_address(
        raw_address="127.0.0.1:8003",
        auth_token=None,
        security_profile="default",
    )
    assert res_auth_req["status"] == "auth_required"
    assert res_auth_req["status_code"] == 401

    res_auth_bad = await inspect_inference_address(
        raw_address="127.0.0.1:8003",
        auth_token="wrong-token",
        security_profile="default",
    )
    assert res_auth_bad["status"] == "auth_failed"
    assert res_auth_bad["status_code"] == 401

    res_auth_ok = await inspect_inference_address(
        raw_address="127.0.0.1:8003",
        auth_token="expected-secret-token",
        security_profile="default",
    )
    assert res_auth_ok["status"] == "ready"
    assert res_auth_ok["plugin_id"] == "yoao.yolo"


@pytest.mark.asyncio
async def test_w2_database_bo0577_allowlists_wiped_and_tokenless_direct_plugin_allowed(
    db_session,
):
    from sqlalchemy import text
    from app.services.inference_topology_data import InferenceTopologyData
    from yoao_inference_contract.plugin import RegisterDirectPluginRequest

    remaining = (
        await db_session.execute(
            text(
                "SELECT key FROM public.system_settings WHERE key IN ("
                "'inference_plugin_private_host_allowlist',"
                "'inference_plugin_loopback_host_allowlist',"
                "'personal_notification_egress_host_allowlist',"
                "'plugin_catalog_source_host_allowlist'"
                ")"
            )
        )
    ).all()
    assert remaining == []

    topology = InferenceTopologyData(db_session)
    inst_id = uuid4()
    from app.services.plugin_installation_observation import (
        derive_direct_plugin_observation,
    )
    from yoao_inference.backend_transport import GPU_HEALTH_CHALLENGE_ECHO_MARKER

    request = RegisterDirectPluginRequest(
        installation_id=inst_id,
        name="tokenless-local-yolo",
        url=f"http://127.0.0.1:18003/{inst_id}",
    )
    challenge = "b" * 64
    evidence = derive_direct_plugin_observation(
        request,
        endpoint=request.url,
        challenge=challenge,
        healthy=True,
        health={**_sample_health(), GPU_HEALTH_CHALLENGE_ECHO_MARKER: challenge},
        setup=_sample_setup(),
    )
    prepared = await topology.prepare_direct_plugin_installation(
        inst_id, request, evidence
    )
    assert prepared.registry_id == inst_id
    facts = await topology.registry_facts(inst_id)
    assert facts is not None
    assert facts.auth_method == "none"
    assert facts.credential_configured is False

    control = uuid4()
    await db_session.execute(
        text("""
            INSERT INTO yoao_inference_routing_v1.controls
                (id, registry_id, kind, phase, new_epoch, challenge, config_revision, realm)
            SELECT :control, registry_id, 'epoch', 'prepared', gen_random_uuid(),
                   repeat('a', 64), config_revision, realm
            FROM yoao_inference_routing_v1.registry_state WHERE registry_id = :id
        """),
        {"id": inst_id, "control": control},
    )
    cancelled = await topology.command_plugin_installation(
        inst_id, prepared.installation.revision, "cancel_prepared"
    )
    assert cancelled.installation.status == "retired"
    assert await topology.registry_url_owner(request.url) is None
    replacement = await topology.prepare_direct_plugin_installation(
        uuid4(), request, evidence
    )
    assert replacement.registry_id != inst_id
    lifecycle = await topology.get_plugin_installation_evidence(inst_id)
    assert lifecycle["cancelled_control_id"] == str(control)


def test_network_policy_default_vs_strict_and_ssrf_boundaries():
    assert resolve_inference_security_profile("default") == "default"
    assert resolve_inference_security_profile("strict") == "strict"
    with pytest.raises(InferenceAllowlistInvalid):
        resolve_inference_security_profile("lan")

    for ok_default in (
        "http://127.0.0.1:8003",
        "http://[::1]:8003",
        "http://10.0.0.5:8003",
        "http://172.16.2.10:8003",
        "http://192.168.1.9:8003",
    ):
        _, ips = resolve_pinned_inference_ips(ok_default, security_profile="default")
        assert len(ips) == 1

    for denied_strict in (
        "http://127.0.0.1:8003",
        "http://10.0.0.5:8003",
        "http://192.168.1.9:8003",
    ):
        with pytest.raises(InferenceHostDenied):
            resolve_pinned_inference_ips(denied_strict, security_profile="strict")

    assert resolve_pinned_inference_ips(
        "http://10.0.0.5:8003",
        security_profile="strict",
        trusted_internal_networks=("10.0.0.0/24",),
    ) == ("10.0.0.5", ["10.0.0.5"])

    with pytest.raises(InferenceHostDenied):
        resolve_pinned_inference_ips(
            "http://api.example.com",
            security_profile="default",
            resolver=lambda _h: ["93.184.216.34"],
        )
    assert resolve_pinned_inference_ips(
        "https://api.example.com",
        security_profile="default",
        resolver=lambda _h: ["93.184.216.34"],
    ) == ("api.example.com", ["93.184.216.34"])

    with pytest.raises(InferenceHostDenied):
        resolve_pinned_inference_ips(
            "https://rebind.example.com",
            security_profile="default",
            resolver=lambda _h: ["93.184.216.34", "192.168.1.5"],
        )

    for always_blocked in (
        "http://169.254.169.254/latest/meta-data/",
        "http://100.100.100.200/latest/meta-data/",
        "http://100.64.0.10:8000",
        "http://[::ffff:127.0.0.1]:8000",
        "http://[::ffff:169.254.169.254]:8000",
        "http://[64:ff9b::10.0.0.5]:8000",
    ):
        with pytest.raises(InferenceHostDenied):
            resolve_pinned_inference_ips(
                always_blocked,
                security_profile="default",
            )
