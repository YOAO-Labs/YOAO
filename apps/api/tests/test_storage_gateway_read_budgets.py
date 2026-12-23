"""Storage gateway per-file multimodal read budgets and split-role isolation."""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import io
import tempfile
import uuid

import pytest
from sqlalchemy import text
from yoao_site_agent_contract import (
    ProtocolError,
    validate_command,
)
from yoao_storage_gateway_runtime import saved_io_reference
from yoao_storage_gateway_runtime.reference_readers import ReferenceError


def test_site_agent_contract_and_gateway_budget_defaults():
    base_cmd = {
        "protocol_version": 1,
        "command_id": str(uuid.uuid4()),
        "agent_id": str(uuid.uuid4()),
        "credential_revision": 1,
        "root_handle": "edge",
        "root_revision": 1,
        "operation": "read",
        "arguments": {"path": "clip.mp4", "expected_size": 100 * 1024 * 1024},
        "issued_at": 1_700_000_000,
        "expires_at": 1_700_000_300,
        "max_bytes": 128 * 1024 * 1024,
        "timeout_seconds": 120,
        "fence": {
            "location_id": str(uuid.uuid4()),
            "location_revision": 1,
            "maintenance_revision": 1,
            "purpose": "scan_content",
        },
    }
    with pytest.raises(ProtocolError):
        validate_command(base_cmd)
    validated = validate_command(base_cmd, allow_extended_limits=True)
    assert validated["max_bytes"] == 128 * 1024 * 1024
    assert validated["timeout_seconds"] == 120

    class _FakeReader:
        def __init__(self, payload: bytes):
            self._payload = payload

        @contextmanager
        def content_file(self, base, path, expected=None, timeout_seconds=10.0):
            yield io.BytesIO(self._payload), {"size": len(self._payload)}

    with tempfile.TemporaryFile(mode="w+b") as tf:
        with pytest.raises(ReferenceError) as exc:
            saved_io_reference._copy(
                _FakeReader(b"a" * 2048),
                {"base": "", "path": "a.bin", "max_bytes": 1024, "timeout_seconds": 5},
                tf,
            )
        assert exc.value.code == "content_too_large"
        res = saved_io_reference._copy(
            _FakeReader(b"a" * 2048),
            {"base": "", "path": "a.bin", "max_bytes": 2048, "timeout_seconds": 5},
            tf,
        )
        assert res["size"] == 2048
        assert res["sha256"] == hashlib.sha256(b"a" * 2048).hexdigest()


@pytest.mark.asyncio
async def test_gateway_per_file_multimodal_budget_and_split_role_isolation(
    db_session, super_admin
):
    """P1 #9 + #2: Gateway enforces per-file multimodal budget (4 MiB calib, 64 MiB image, 512 MiB pcd, 5 GiB video) before reading bytes."""
    has_direct = await db_session.scalar(
        text(
            "SELECT pg_catalog.has_table_privilege("
            "(SELECT pg_catalog.pg_get_userbyid(proowner) FROM pg_catalog.pg_proc "
            " WHERE oid = 'yoao_assets_v1._reference_io_scope(uuid,text,uuid,uuid,text,jsonb)'::regprocedure), "
            "'public.task_dataset_item_links', 'SELECT')"
        )
    )
    owner_is_super = await db_session.scalar(
        text(
            "SELECT r.rolsuper FROM pg_catalog.pg_proc p "
            "JOIN pg_catalog.pg_roles r ON r.oid = p.proowner "
            "WHERE p.oid = 'yoao_assets_v1._reference_io_scope(uuid,text,uuid,uuid,text,jsonb)'::regprocedure"
        )
    )
    if not owner_is_super:
        assert has_direct is False

    fn_def = await db_session.scalar(
        text(
            "SELECT pg_get_functiondef("
            "'yoao_assets_v1._reference_io_scope(uuid,text,uuid,uuid,text,jsonb)'::regprocedure)"
        )
    )
    assert "yoao_labeling_v1.task_dataset_item_link_rows" in fn_def
    assert "public.task_dataset_item_links" not in fn_def

    class _LargeCalibReader:
        read_called = False

        @contextmanager
        def content_file(self, base, path, expected=None, timeout_seconds=10.0):
            class _Body:
                def read(self, n):
                    _LargeCalibReader.read_called = True
                    return b"x" * n

            yield _Body(), {"size": 100 * 1024 * 1024}

    with tempfile.TemporaryFile(mode="w+b") as tf:
        with pytest.raises(ReferenceError) as exc:
            saved_io_reference._copy(
                _LargeCalibReader(),
                {
                    "base": "",
                    "path": "calib/CAM_FRONT.json",
                    "max_bytes": 4 * 1024 * 1024,
                    "timeout_seconds": 10,
                },
                tf,
            )
        assert exc.value.code == "content_too_large"
        assert exc.value.status_code == 413
        assert _LargeCalibReader.read_called is False
        assert tf.tell() == 0
