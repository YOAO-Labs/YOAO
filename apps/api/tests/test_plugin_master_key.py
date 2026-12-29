"""Master key HKDF separation, startup permissions, database fingerprint guard, and capability isolation."""

from __future__ import annotations

import concurrent.futures
import os
import stat
import subprocess

import pytest
from fastapi import HTTPException

from yoao_inference.plugin_credential_crypto import (
    InferencePluginCredentialError,
    decrypt_plugin_token,
    encrypt_plugin_token,
)
from yoao.contracts.inference.master_key import (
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
from app.services.plugin_control_access import (
    require_channel_capability,
    require_deployer_runner_capability,
    require_schedule_capability,
)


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
    key_file = data_dir / "keys" / "master.key"
    assert key_file.is_file()
    if os.name == "posix":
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
    assert not (tmp_path / "empty-dir" / "keys" / "master.key").exists()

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

    if os.name == "nt":
        subprocess.run(["icacls", key_file, "/grant", "*S-1-1-0:R"], check=True)
    else:
        key_file.chmod(0o644)
    with pytest.raises(MasterKeyConfigError, match="private"):
        _init_once(0)
    if os.name == "posix":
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
        "keys/master.key.fingerprint",
        "capabilities/schedule/schedule.cap",
        "keys/extra-file",
        "control/plugin-deployer/job.json",
        "analytics/analytics.duckdb",
        "training/slots/node/token",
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
    assert not (tmp_path / "keys" / "master.key").exists()
    assert original.read_bytes() == b"existing"


def test_concurrent_api_startup_with_empty_compose_mounts(tmp_path, monkeypatch):
    from app.config import settings
    from app.core.master_key import resolve_app_master_key

    monkeypatch.setattr(settings, "yoao_data_dir", str(tmp_path))
    for role in ("schedule", "channel", "deployer", "notification", "inference"):
        (tmp_path / "capabilities" / role).mkdir(parents=True)
    for mount in (
        "keys",
        "analytics",
        "training",
        "control/plugin-deployer",
        "control/backend-manager",
    ):
        (tmp_path / mount).mkdir(parents=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        keys = list(
            pool.map(lambda _: resolve_app_master_key(auto_create=True), range(16))
        )
    assert set(keys) == {resolve_app_master_key()}
    assert verify_key_file_permissions(tmp_path / "keys" / "master.key")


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
