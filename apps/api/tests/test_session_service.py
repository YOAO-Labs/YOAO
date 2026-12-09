"""Unit tests for direct session login email verification policy."""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException

from app.config import settings
from app.core.security import hash_password
from app.services.session_service import login_direct

pytestmark = pytest.mark.asyncio


def _make_request() -> SimpleNamespace:
    return SimpleNamespace(
        method="POST",
        url=SimpleNamespace(path="/api/v1/auth/login"),
        headers={},
        client=SimpleNamespace(host="127.0.0.1"),
    )


def _make_db_with_user(user: SimpleNamespace) -> AsyncMock:
    result = MagicMock()
    result.scalar_one_or_none.return_value = user
    db = AsyncMock()
    db.execute = AsyncMock(return_value=result)
    db.add = MagicMock()
    db.commit = AsyncMock()
    return db


def _make_unverified_user() -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid.uuid4(),
        email="admin",
        role="super_admin",
        password_hash=hash_password("123456"),
        is_active=True,
        email_verified_at=None,
        credential_generation=0,
        last_login_at=None,
        updated_at=None,
    )


async def test_login_direct_blocks_unverified_when_verification_required(monkeypatch):
    monkeypatch.setattr(settings, "require_email_verification", True)
    db = _make_db_with_user(_make_unverified_user())

    with pytest.raises(HTTPException) as exc_info:
        await login_direct(
            db,
            email="admin",
            password="123456",
            client_ip="127.0.0.1",
            request=_make_request(),
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail["code"] == "email_not_verified"
    db.commit.assert_not_awaited()


async def test_login_direct_allows_unverified_when_verification_not_required(
    monkeypatch,
):
    monkeypatch.setattr(settings, "require_email_verification", False)
    user = _make_unverified_user()
    db = _make_db_with_user(user)

    with patch(
        "app.services.session_service.login_failed_counter.reset", new=AsyncMock()
    ):
        token = await login_direct(
            db,
            email="admin",
            password="123456",
            client_ip="127.0.0.1",
            request=_make_request(),
        )

    assert isinstance(token, str) and token
    assert user.last_login_at is not None
    db.commit.assert_awaited_once()
