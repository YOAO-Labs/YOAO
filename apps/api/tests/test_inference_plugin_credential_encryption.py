from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID, uuid4

import pytest
from app.db.models.ml_backend_registry import MLBackendRegistry
from cryptography.fernet import Fernet
from pydantic import ValidationError
from sqlalchemy import Text
from yoao_inference.backend_control_manager import _endpoint_headers
from yoao_inference.backend_transport import BackendTransport
from yoao_inference.plugin_credential_crypto import (
    ENC_V1_PREFIX,
    RETIRED_PREFIX,
    InferencePluginCredentialError,
    InferencePluginCredentialRetiredError,
    InferencePluginKeyNotConfigured,
    decrypt_plugin_token,
    encrypt_plugin_token,
    is_encrypted_plugin_token,
    plugin_token_sha256,
    resolve_endpoint_auth_token,
    resolve_runtime_inference_plugin_key,
)
from yoao_inference_contract.backend_control import BackendRequestOnlyEndpoint
from yoao_inference_contract.master_key import (
    INFERENCE_KEY_FILE_ENV_VAR,
    derive_fernet_key,
    generate_master_key,
    materialize_role_credentials,
    resolve_master_key_bytes,
)
from yoao_inference_contract.plugin import PluginInstallationResponse


def test_encrypt_decrypt_roundtrip_and_versioned_prefix() -> None:
    key = Fernet.generate_key().decode("ascii")
    plaintext = "plugin-one-time-token-0123456789abcdef"
    ct1 = encrypt_plugin_token(plaintext, key)
    ct2 = encrypt_plugin_token(plaintext, key)
    assert is_encrypted_plugin_token(ct1)
    assert ct1.startswith(ENC_V1_PREFIX)
    assert ct1 != ct2
    assert plugin_token_sha256(plaintext) == plugin_token_sha256(plaintext)
    assert decrypt_plugin_token(ct1, key) == plaintext
    assert decrypt_plugin_token(ct2, key) == plaintext

    with pytest.raises(ValueError, match="plaintext"):
        encrypt_plugin_token(ct1, key)
    with pytest.raises(ValueError, match="plaintext"):
        encrypt_plugin_token(f"{RETIRED_PREFIX}{plugin_token_sha256(plaintext)}", key)


def test_wrong_key_missing_key_plaintext_and_retired_digest_fail_closed() -> None:
    key_a = Fernet.generate_key().decode("ascii")
    key_b = Fernet.generate_key().decode("ascii")
    plaintext = "plugin-secret-token-abcdefghijklmnopqrstuvwxyz"
    ct = encrypt_plugin_token(plaintext, key_a)

    with pytest.raises(InferencePluginKeyNotConfigured):
        decrypt_plugin_token(ct, "")
    with pytest.raises(InferencePluginCredentialError):
        decrypt_plugin_token(ct, key_b)
    with pytest.raises(InferencePluginCredentialError):
        decrypt_plugin_token(plaintext, key_a)
    with pytest.raises(InferencePluginCredentialRetiredError):
        decrypt_plugin_token(f"{RETIRED_PREFIX}{plugin_token_sha256(plaintext)}", key_a)


def test_standalone_inference_only_uses_its_issued_key(tmp_path) -> None:
    master = resolve_master_key_bytes(environ={}, data_dir=tmp_path, auto_create=True)
    materialize_role_credentials(master, tmp_path)
    for env in (
        {"YOAO_MASTER_KEY": generate_master_key()},
        {"YOAO_MASTER_KEY_FILE": str(tmp_path / "master.key")},
        {"YOAO_DATA_DIR": str(tmp_path)},
        {"YOAO_SCHEDULE_CAP_FILE": str(tmp_path / "schedule.cap")},
        {INFERENCE_KEY_FILE_ENV_VAR: str(tmp_path / "missing.key")},
    ):
        with pytest.raises(InferencePluginKeyNotConfigured):
            resolve_runtime_inference_plugin_key(env)
    key_file = tmp_path / "derived-capabilities/inference/inference.key"
    key = resolve_runtime_inference_plugin_key(
        {INFERENCE_KEY_FILE_ENV_VAR: str(key_file)}
    )
    assert key == derive_fernet_key(master, "inference_credentials")
    other_key = derive_fernet_key(master, "notification_credentials")
    with pytest.raises(InferencePluginCredentialError):
        decrypt_plugin_token(encrypt_plugin_token("vendor-secret", other_key), key)


def test_public_installation_contract_forbids_internal_digest_and_widened_column_holds_max_token() -> (
    None
):
    assert isinstance(MLBackendRegistry.__table__.c.auth_token.type, Text)

    key = Fernet.generate_key().decode("ascii")
    max_legacy_plaintext = "t" * 500
    encrypted = encrypt_plugin_token(max_legacy_plaintext, key)
    assert len(encrypted) > 500
    assert decrypt_plugin_token(encrypted, key) == max_legacy_plaintext

    reg_id = uuid4()
    clean_installation = {
        "installation_id": str(reg_id),
        "manifest": {
            "manifest_schema": "yoao-extension-manifest/v1",
            "plugin_id": "demo.direct",
            "version": "1.0.0",
            "display_name": "Demo",
            "description": None,
            "homepage": None,
            "publisher": "demo",
            "license": "MIT",
            "protocol_version": "yoao-inference/v2",
            "execution_mode": "direct",
            "sdk_compatibility": None,
            "entrypoint": None,
            "capabilities": ["inference"],
            "models": [
                {
                    "id": "det",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"default": {"cap": 1}},
            "resource": {"device": "cpu", "memory_mb": None, "gpu_memory_mb": 0},
            "asset_manifest_sha256": None,
            "managed_model_compatibility": [],
            "allowed_asset_sources": [],
            "artifact": None,
        },
        "resource": {
            "gpu_resource_id": None,
            "physical_gpu_uuid": None,
            "logical_device": "cpu",
        },
        "status": "prepared",
        "revision": 1,
        "execution_mode": "direct",
        "source_tier": "third_party",
    }
    validated = PluginInstallationResponse.model_validate(
        {"registry_id": str(reg_id), "installation": clean_installation}
    )
    assert validated.registry_id == reg_id

    leaked_installation = dict(clean_installation)
    leaked_installation["auth_token_sha256"] = plugin_token_sha256(max_legacy_plaintext)
    with pytest.raises(ValidationError, match="Extra inputs are not permitted"):
        PluginInstallationResponse.model_validate(
            {"registry_id": str(reg_id), "installation": leaked_installation}
        )


def test_transport_and_control_consumers_decrypt_ciphertext_and_never_send_raw_enc(
    monkeypatch,
    tmp_path,
) -> None:
    master_key_b64 = generate_master_key()
    master_key_bytes = resolve_master_key_bytes(
        environ={"YOAO_MASTER_KEY": master_key_b64}
    )
    derived_key = derive_fernet_key(master_key_bytes, "inference_credentials")
    materialize_role_credentials(master_key_bytes, tmp_path)
    monkeypatch.setenv(
        INFERENCE_KEY_FILE_ENV_VAR,
        str(tmp_path / "derived-capabilities/inference/inference.key"),
    )
    plaintext = "plugin-live-bearer-token-0123456789abcdef"
    ct = encrypt_plugin_token(plaintext, derived_key)

    @dataclass
    class FakeBackend:
        id: UUID
        url: str
        auth_method: str
        auth_token: str | None
        extra_params: dict | None = None
        gpu_resource_id: str | None = None
        health_meta: dict | None = None

    @dataclass
    class FakeOptions:
        ml_health_timeout: float = 10.0
        ml_predict_timeout: float = 100.0
        ml_backend_storage_host: str = ""
        video_tracker_window_size_frames: int = 300
        video_tracker_sam3_window_size_frames: int = 16
        plugin_security_profile: str = "default"
        trusted_internal_networks: tuple[str, ...] = ()

    backend = FakeBackend(
        id=uuid4(),
        url="http://127.0.0.1:9999",
        auth_method="token",
        auth_token=ct,
    )
    client = BackendTransport(
        backend, options=FakeOptions(), dispatch_context=None, observe=None
    )
    headers = client._headers()
    assert headers["Authorization"] == f"Bearer {plaintext}"
    assert ENC_V1_PREFIX not in headers["Authorization"]

    ep = BackendRequestOnlyEndpoint(
        url="http://127.0.0.1:9999",
        auth_method="token",
        auth_token=ct,
    )
    ctrl_headers = _endpoint_headers(ep)
    assert ctrl_headers["Authorization"] == f"Bearer {plaintext}"

    retired_backend = FakeBackend(
        id=uuid4(),
        url="http://127.0.0.1:9999",
        auth_method="token",
        auth_token=f"{RETIRED_PREFIX}{plugin_token_sha256(plaintext)}",
    )
    retired_client = BackendTransport(
        retired_backend, options=FakeOptions(), dispatch_context=None, observe=None
    )
    with pytest.raises(InferencePluginCredentialRetiredError):
        retired_client._headers()

    assert resolve_endpoint_auth_token(None, auth_method="none") is None
