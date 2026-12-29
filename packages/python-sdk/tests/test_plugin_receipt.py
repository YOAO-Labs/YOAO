from __future__ import annotations

import os
import stat
import subprocess

import pytest

from yoao._plugin_receipt import ReceiptStore
from yoao.errors import SDKError


def test_receipt_is_private_and_survives_reopen(tmp_path):
    store = ReceiptStore(tmp_path / "instance")
    with store.locked(create=True):
        assert store.load() is None
        store.save({"installation_id": "one", "token": "secret"})
    if os.name == "nt":
        from yoao.contracts.inference.os_primitives import check_private_path

        check_private_path(store.path)
        check_private_path(store.directory, expect_dir=True)
    else:
        assert stat.S_IMODE(store.path.stat().st_mode) == 0o600
        assert stat.S_IMODE(store.directory.stat().st_mode) == 0o700
    with ReceiptStore(store.directory).locked() as reopened:
        loaded = reopened.load()
        assert loaded is not None
        assert loaded["installation_id"] == "one"
        assert loaded["token"] == "secret"
        assert loaded["schema_version"] == 2
        assert loaded["phase"] == "prepared"
        assert isinstance(loaded["operation_id"], str) and loaded["operation_id"]


def test_receipt_refuses_unsafe_permissions_and_symlinks(tmp_path):
    directory = tmp_path / "instance"
    store = ReceiptStore(directory)
    with store.locked(create=True):
        store.save({"installation_id": "one"})
    if os.name == "nt":
        subprocess.run(["icacls", store.path, "/grant", "*S-1-1-0:R"], check=True)
    else:
        os.chmod(store.path, 0o644)
    with store.locked(), pytest.raises(SDKError):
        store.load()
    store.path.unlink()
    target = tmp_path / "other"
    if os.name == "nt":
        target.mkdir()
        subprocess.run(
            ["cmd.exe", "/d", "/c", "mklink", "/J", store.path, target], check=True
        )
    else:
        target.write_text("{}")
        target.chmod(0o600)
        store.path.symlink_to(target)
    with store.locked(), pytest.raises(SDKError):
        store.load()


def test_receipt_preserves_host_boot_id_and_legacy_without_boot_id(tmp_path):
    store = ReceiptStore(tmp_path / "inst-boot")
    boot_id = "11111111-2222-3333-4444-555555555555"
    with store.locked(create=True):
        store.save(
            {
                "installation_id": "inst-1",
                "phase": "active",
                "launch": {"container_id": "a" * 64, "host_boot_id": boot_id},
                "started_at": "2026-12-22T00:00:00Z",
                "host_boot_id": boot_id,
            }
        )
    with ReceiptStore(store.directory).locked() as reopened:
        loaded = reopened.load()
        assert loaded is not None
        assert loaded["phase"] == "active"
        assert loaded["host_boot_id"] == boot_id
        assert loaded["launch"]["host_boot_id"] == boot_id

    legacy_store = ReceiptStore(tmp_path / "inst-legacy")
    with legacy_store.locked(create=True):
        legacy_store.save(
            {
                "installation_id": "inst-legacy",
                "phase": "active",
                "launch": {"container_id": "b" * 64},
                "started_at": "2026-12-20T00:00:00Z",
            }
        )
    with ReceiptStore(legacy_store.directory).locked() as reopened_legacy:
        loaded_legacy = reopened_legacy.load()
        assert loaded_legacy is not None
        assert loaded_legacy["phase"] == "active"
        assert "host_boot_id" not in loaded_legacy
