from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID, uuid4

from cryptography.fernet import Fernet
import pytest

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
    is_retired_plugin_token,
    plugin_token_sha256,
    reencrypt_plugin_token,
    resolve_endpoint_auth_token,
    resolve_runtime_inference_plugin_key,
)
from yoao_inference.plugin_credential_migration import (
    PluginCredentialRow,
    migrate_plugin_credentials_batch,
)
from yoao_inference_contract.backend_control import BackendRequestOnlyEndpoint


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


def test_wrong_key_missing_key_and_retired_digest_fail_closed() -> None:
    key_a = Fernet.generate_key().decode("ascii")
    key_b = Fernet.generate_key().decode("ascii")
    plaintext = "plugin-secret-token-abcdefghijklmnopqrstuvwxyz"
    ct = encrypt_plugin_token(plaintext, key_a)

    with pytest.raises(InferencePluginKeyNotConfigured):
        decrypt_plugin_token(ct, "")
    with pytest.raises(InferencePluginCredentialError):
        decrypt_plugin_token(ct, key_b)
    with pytest.raises(InferencePluginCredentialRetiredError):
        decrypt_plugin_token(f"{RETIRED_PREFIX}{plugin_token_sha256(plaintext)}", key_a)


def test_multi_key_rotation_and_env_file_mutual_exclusion(tmp_path) -> None:
    old_key = Fernet.generate_key().decode("ascii")
    new_key = Fernet.generate_key().decode("ascii")
    combined = f"{new_key},{old_key}"
    plaintext = "plugin-rotation-token-9876543210fedcba"

    ct_old = encrypt_plugin_token(plaintext, old_key)
    assert decrypt_plugin_token(ct_old, combined) == plaintext
    ct_new = reencrypt_plugin_token(ct_old, combined)
    assert decrypt_plugin_token(ct_new, new_key) == plaintext
    with pytest.raises(InferencePluginCredentialError):
        decrypt_plugin_token(ct_old, new_key)

    key_file = tmp_path / "inference_plugin_key"
    key_file.write_text(new_key + "\n", encoding="utf-8")
    assert (
        resolve_runtime_inference_plugin_key(
            {"INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE": str(key_file)}
        )
        == new_key
    )
    with pytest.raises(InferencePluginKeyNotConfigured, match="Set only one"):
        resolve_runtime_inference_plugin_key(
            {
                "INFERENCE_PLUGIN_ENCRYPTION_KEY": new_key,
                "INFERENCE_PLUGIN_ENCRYPTION_KEY_FILE": str(key_file),
            }
        )


def test_resumable_batch_migration_skips_non_plugin_retired_and_handles_conflicts() -> (
    None
):
    old_key = Fernet.generate_key().decode("ascii")
    new_key = Fernet.generate_key().decode("ascii")
    combined = f"{new_key},{old_key}"

    plain_plugin_id = uuid4()
    encrypted_plugin_id = uuid4()
    retired_plugin_id = uuid4()
    ordinary_backend_id = uuid4()
    conflict_plugin_id = uuid4()

    plain_token = "plain-legacy-plugin-token-0123456789abcdef"
    enc_token = encrypt_plugin_token(
        "already-encrypted-plugin-token-123456789", old_key
    )
    retired_token = (
        f"{RETIRED_PREFIX}{plugin_token_sha256('retired-token-1234567890abcdef1234')}"
    )
    ordinary_token = "ordinary-non-plugin-backend-token-do-not-touch"
    conflict_token = "conflict-plugin-token-0123456789abcdef1234"

    store: dict[UUID, str] = {
        plain_plugin_id: plain_token,
        encrypted_plugin_id: enc_token,
        retired_plugin_id: retired_token,
        ordinary_backend_id: ordinary_token,
        conflict_plugin_id: conflict_token,
    }
    digests: dict[UUID, str] = {}

    rows = [
        PluginCredentialRow(
            plain_plugin_id, "token", plain_token, {"plugin": {"status": "active"}}
        ),
        PluginCredentialRow(
            encrypted_plugin_id, "token", enc_token, {"plugin": {"status": "active"}}
        ),
        PluginCredentialRow(
            retired_plugin_id, "token", retired_token, {"plugin": {"status": "retired"}}
        ),
        PluginCredentialRow(
            ordinary_backend_id, "token", ordinary_token, {"models": []}
        ),
        PluginCredentialRow(
            conflict_plugin_id,
            "token",
            conflict_token,
            {"plugin": {"status": "active"}},
        ),
    ]

    def update_cas(reg_id: UUID, expected_old: str, new_ct: str, digest: str) -> bool:
        if reg_id == conflict_plugin_id:
            return False
        if store.get(reg_id) != expected_old:
            return False
        store[reg_id] = new_ct
        digests[reg_id] = digest
        return True

    first = migrate_plugin_credentials_batch(
        rows[:3], key=old_key, update_cas=update_cas
    )
    assert first.migrated == 1
    assert first.skipped_already_encrypted == 1
    assert first.skipped_retired == 1
    assert first.last_registry_id == retired_plugin_id
    assert is_encrypted_plugin_token(store[plain_plugin_id])
    assert decrypt_plugin_token(store[plain_plugin_id], old_key) == plain_token
    assert digests[plain_plugin_id] == plugin_token_sha256(plain_token)

    resumed = migrate_plugin_credentials_batch(
        rows[3:], key=old_key, update_cas=update_cas
    )
    assert resumed.skipped_non_plugin == 1
    assert resumed.cas_conflicts == 1
    assert store[ordinary_backend_id] == ordinary_token
    assert store[conflict_plugin_id] == conflict_token
    assert is_retired_plugin_token(store[retired_plugin_id])

    rotate_rows = [
        PluginCredentialRow(
            plain_plugin_id,
            "token",
            store[plain_plugin_id],
            {"plugin": {"status": "active"}},
        ),
        PluginCredentialRow(
            encrypted_plugin_id,
            "token",
            store[encrypted_plugin_id],
            {"plugin": {"status": "active"}},
        ),
    ]
    rotated = migrate_plugin_credentials_batch(
        rotate_rows, key=combined, update_cas=update_cas, rotate=True
    )
    assert rotated.migrated == 2
    assert decrypt_plugin_token(store[plain_plugin_id], new_key) == plain_token
    assert (
        decrypt_plugin_token(store[encrypted_plugin_id], new_key)
        == "already-encrypted-plugin-token-123456789"
    )


def test_transport_and_control_consumers_decrypt_ciphertext_and_never_send_raw_enc(
    monkeypatch,
) -> None:
    key = Fernet.generate_key().decode("ascii")
    monkeypatch.setenv("INFERENCE_PLUGIN_ENCRYPTION_KEY", key)
    plaintext = "plugin-live-bearer-token-0123456789abcdef"
    ct = encrypt_plugin_token(plaintext, key)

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
        inference_plugin_private_host_allowlist: tuple[str, ...] = ()
        inference_plugin_loopback_host_allowlist: tuple[str, ...] = ()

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
