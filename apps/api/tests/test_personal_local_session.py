"""D2a personal local-session bootstrap, strict Origin/Host enforcement, and K2a preference persistence."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import uuid

import httpx
import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.config import settings
from app.core.ratelimit import limiter
from app.core.security import hash_password
from app.db.models.audit_log import AuditLog
from app.db.models.group import Group
from app.db.models.user import User
from app.services.personal_local_session import (
    PERSONAL_LOCAL_USER_EMAIL,
    PersonalBootstrapError,
    ensure_personal_local_user,
    issue_launch_bootstrap_token,
)

pytestmark = pytest.mark.asyncio

_LOCAL_HEADERS = {"Host": "127.0.0.1:8000", "Origin": "http://127.0.0.1:8000"}


@pytest.fixture(autouse=True)
def _reset_rate_limit():
    limiter.reset()
    yield
    limiter.reset()


def _configure_personal_mode(
    monkeypatch: pytest.MonkeyPatch,
    *,
    edition: str = "personal",
    runtime: str = "desktop",
    secret: str = "test-launch-bootstrap-secret-32-bytes",
) -> None:
    monkeypatch.setattr(settings, "yoao_edition", edition)
    monkeypatch.setattr(settings, "yoao_runtime", runtime)
    monkeypatch.setattr(settings, "local_session_bootstrap_secret", secret)
    monkeypatch.setattr(settings, "local_session_bootstrap_secret_file", "")


async def test_personal_user_bootstrap_is_idempotent_with_zero_extra_users(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
):
    _configure_personal_mode(monkeypatch, edition="personal", runtime="host")

    first_user, created_first = await ensure_personal_local_user(db_session)
    assert created_first is True
    assert first_user.email == PERSONAL_LOCAL_USER_EMAIL
    assert first_user.role == "super_admin"
    assert first_user.is_active is True

    second_user, created_second = await ensure_personal_local_user(db_session)
    assert created_second is False
    assert second_user.id == first_user.id

    user_count = await db_session.scalar(select(func.count()).select_from(User))
    assert user_count == 1


async def test_desktop_runtime_alone_never_grants_personal_edition_or_super_admin(
    httpx_client: httpx.AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_personal_mode(monkeypatch, edition="team", runtime="desktop")

    with pytest.raises(PersonalBootstrapError) as exc_info:
        await ensure_personal_local_user(db_session)
    assert exc_info.value.code == "personal_edition_required"

    launch_token = issue_launch_bootstrap_token(edition="personal", runtime="desktop")
    resp = await httpx_client.post(
        "/api/v1/auth/local-session/exchange",
        json={"bootstrap_token": launch_token},
        headers=_LOCAL_HEADERS,
    )
    assert resp.status_code == 403
    assert resp.json()["detail"]["code"] == "local_session_disabled"


async def test_personal_bootstrap_refuses_existing_team_and_populated_databases(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
):
    _configure_personal_mode(monkeypatch, edition="personal", runtime="desktop")

    team_user = User(
        id=uuid.uuid4(),
        email="admin@team.local",
        name="TeamAdmin",
        password_hash=hash_password("TeamPass123!"),
        role="super_admin",
        is_active=True,
        account_status="active",
    )
    db_session.add(team_user)
    await db_session.flush()

    with pytest.raises(PersonalBootstrapError) as exc_info:
        await ensure_personal_local_user(db_session)
    assert exc_info.value.code == "team_or_incompatible_database"
    assert await db_session.scalar(select(func.count()).select_from(User)) == 1


async def test_personal_bootstrap_refuses_populated_db_without_users(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
):
    _configure_personal_mode(monkeypatch, edition="personal", runtime="desktop")

    db_session.add(Group(id=uuid.uuid4(), name="existing-team-group"))
    await db_session.flush()

    with pytest.raises(PersonalBootstrapError) as exc_info:
        await ensure_personal_local_user(db_session)
    assert exc_info.value.code == "populated_database_without_personal_user"
    assert await db_session.scalar(select(func.count()).select_from(User)) == 0


async def test_launch_token_exchange_single_use_expiry_scope_and_no_url_leak(
    httpx_client: httpx.AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_personal_mode(monkeypatch, edition="personal", runtime="desktop")
    assert settings.plugin_security_profile == "default"

    launch_token = issue_launch_bootstrap_token(edition="personal", runtime="desktop")

    url_resp = await httpx_client.post(
        f"/api/v1/auth/local-session/exchange?bootstrap_token={launch_token}",
        json={"bootstrap_token": launch_token},
        headers=_LOCAL_HEADERS,
    )
    assert url_resp.status_code == 400
    assert url_resp.json()["detail"]["code"] == "bootstrap_token_in_url_forbidden"

    ok = await httpx_client.post(
        "/api/v1/auth/local-session/exchange",
        json={"bootstrap_token": launch_token},
        headers=_LOCAL_HEADERS,
    )
    assert ok.status_code == 200, ok.text
    jwt_token = ok.json()["access_token"]

    me = await httpx_client.get(
        "/api/v1/auth/me",
        headers={**_LOCAL_HEADERS, "Authorization": f"Bearer {jwt_token}"},
    )
    assert me.status_code == 200, me.text
    me_body = me.json()
    assert me_body["email"] == PERSONAL_LOCAL_USER_EMAIL
    assert me_body["role"] == "super_admin"
    assert me_body["edition"] == "personal"

    replay = await httpx_client.post(
        "/api/v1/auth/local-session/exchange",
        json={"bootstrap_token": launch_token},
        headers=_LOCAL_HEADERS,
    )
    assert replay.status_code == 401
    assert replay.json()["detail"]["code"] == "bootstrap_token_replayed"

    expired_token = issue_launch_bootstrap_token(
        edition="personal",
        runtime="desktop",
        ttl_seconds=60,
        now=datetime.now(timezone.utc) - timedelta(seconds=120),
    )
    expired = await httpx_client.post(
        "/api/v1/auth/local-session/exchange",
        json={"bootstrap_token": expired_token},
        headers=_LOCAL_HEADERS,
    )
    assert expired.status_code == 401
    assert expired.json()["detail"]["code"] == "bootstrap_token_expired"

    wrong_runtime_token = issue_launch_bootstrap_token(
        edition="personal", runtime="host"
    )
    wrong_runtime = await httpx_client.post(
        "/api/v1/auth/local-session/exchange",
        json={"bootstrap_token": wrong_runtime_token},
        headers=_LOCAL_HEADERS,
    )
    assert wrong_runtime.status_code == 401
    assert wrong_runtime.json()["detail"]["code"] == "bootstrap_token_scope_mismatch"

    audits = list(
        (
            await db_session.execute(
                select(AuditLog).where(AuditLog.action == "auth.local_session_exchange")
            )
        )
        .scalars()
        .all()
    )
    assert len(audits) == 1
    assert launch_token not in str(audits[0].detail_json)

    refreshed = await httpx_client.post(
        "/api/v1/auth/refresh",
        headers={**_LOCAL_HEADERS, "Authorization": f"Bearer {jwt_token}"},
    )
    assert refreshed.status_code == 200, refreshed.text
    assert refreshed.json()["access_token"] != jwt_token


async def test_no_loopback_auth_bypass_and_strict_origin_host_rejection(
    httpx_client: httpx.AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_personal_mode(monkeypatch, edition="personal", runtime="desktop")
    launch_token = issue_launch_bootstrap_token(edition="personal", runtime="desktop")
    exchanged = await httpx_client.post(
        "/api/v1/auth/local-session/exchange",
        json={"bootstrap_token": launch_token},
        headers=_LOCAL_HEADERS,
    )
    assert exchanged.status_code == 200
    jwt_token = exchanged.json()["access_token"]

    anon_me = await httpx_client.get("/api/v1/auth/me", headers=_LOCAL_HEADERS)
    assert anon_me.status_code in {401, 403}

    anon_projects = await httpx_client.get("/api/v1/projects", headers=_LOCAL_HEADERS)
    assert anon_projects.status_code in {401, 403}

    cross_origin = await httpx_client.get(
        "/api/v1/auth/me",
        headers={
            "Host": "127.0.0.1:8000",
            "Origin": "https://evil.example",
            "Authorization": f"Bearer {jwt_token}",
        },
    )
    assert cross_origin.status_code == 403
    assert cross_origin.json()["detail"]["code"] == "local_origin_denied"

    cross_site = await httpx_client.get(
        "/api/v1/auth/me",
        headers={
            "Host": "127.0.0.1:8000",
            "Sec-Fetch-Site": "cross-site",
            "Authorization": f"Bearer {jwt_token}",
        },
    )
    assert cross_site.status_code == 403
    assert cross_site.json()["detail"]["code"] == "local_origin_denied"

    evil_host = await httpx_client.get(
        "/api/v1/auth/me",
        headers={
            "Host": "evil.example:8000",
            "Authorization": f"Bearer {jwt_token}",
        },
    )
    assert evil_host.status_code == 403
    assert evil_host.json()["detail"]["code"] == "local_host_denied"

    evil_media = await httpx_client.get(
        "/api/v1/media-cache/thumbnail/00000000-0000-0000-0000-000000000001/a.jpg?token=bad",
        headers={
            "Host": "127.0.0.1:8000",
            "Origin": "https://evil.example",
        },
    )
    assert evil_media.status_code == 403
    assert evil_media.json()["detail"]["code"] == "local_origin_denied"


async def test_websocket_rejects_unauthorized_and_cross_origin_in_personal_mode(
    app_module,
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_personal_mode(monkeypatch, edition="personal", runtime="desktop")

    client = TestClient(app_module, base_url="http://127.0.0.1:8000")
    with pytest.raises(WebSocketDisconnect) as exc_unauth:
        with client.websocket_connect(
            "/ws/notifications?token=invalid-token",
            headers={"Origin": "http://127.0.0.1:8000"},
        ):
            pass
    assert exc_unauth.value.code == 1008

    with pytest.raises(WebSocketDisconnect) as exc_origin:
        with client.websocket_connect(
            "/ws/notifications?token=any-token",
            headers={"Origin": "https://evil.example"},
        ):
            pass
    assert exc_origin.value.code == 1008

    with pytest.raises(WebSocketDisconnect) as exc_host:
        with client.websocket_connect(
            "/ws/prediction-jobs?token=any-token",
            headers={"Host": "evil.example:8000"},
        ):
            pass
    assert exc_host.value.code == 1008


async def test_k2a_shortcut_match_mode_persists_across_personal_relaunch(
    httpx_client: httpx.AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
):
    """K2a: character -> physical -> restart/re-exchange readback -> character, preserving custom bindings & disabled items."""
    _configure_personal_mode(monkeypatch, edition="personal", runtime="host")

    launch_1 = issue_launch_bootstrap_token(edition="personal", runtime="host")
    ex1 = await httpx_client.post(
        "/api/v1/auth/local-session/exchange",
        json={"bootstrap_token": launch_1},
        headers=_LOCAL_HEADERS,
    )
    assert ex1.status_code == 200
    headers_1 = {
        **_LOCAL_HEADERS,
        "Authorization": f"Bearer {ex1.json()['access_token']}",
    }

    pref0 = await httpx_client.get("/api/v1/auth/me/preferences", headers=headers_1)
    assert pref0.status_code == 200, pref0.text
    initial_shortcuts = pref0.json()["workbench"].get("shortcuts")
    assert (
        initial_shortcuts is None
        or initial_shortcuts.get("matchMode", "character") == "character"
    )

    patch_bindings = await httpx_client.patch(
        "/api/v1/auth/me/preferences",
        headers=headers_1,
        json={
            "workbench": {
                "shortcuts": {
                    "image": {
                        "image.tool.box": [{"key": "g", "modifiers": ["shift"]}],
                        "image.tool.select": [],
                    }
                }
            }
        },
    )
    assert patch_bindings.status_code == 200, patch_bindings.text

    patch_mode = await httpx_client.patch(
        "/api/v1/auth/me/preferences",
        headers=headers_1,
        json={"workbench": {"shortcuts": {"matchMode": "physical"}}},
    )
    assert patch_mode.status_code == 200, patch_mode.text
    assert patch_mode.json()["workbench"]["shortcuts"]["matchMode"] == "physical"

    launch_2 = issue_launch_bootstrap_token(edition="personal", runtime="host")
    ex2 = await httpx_client.post(
        "/api/v1/auth/local-session/exchange",
        json={"bootstrap_token": launch_2},
        headers=_LOCAL_HEADERS,
    )
    assert ex2.status_code == 200
    headers_2 = {
        **_LOCAL_HEADERS,
        "Authorization": f"Bearer {ex2.json()['access_token']}",
    }
    assert await db_session.scalar(select(func.count()).select_from(User)) == 1

    pref_after_restart = await httpx_client.get(
        "/api/v1/auth/me/preferences", headers=headers_2
    )
    assert pref_after_restart.status_code == 200
    shortcuts = pref_after_restart.json()["workbench"]["shortcuts"]
    assert shortcuts["matchMode"] == "physical"
    assert shortcuts["image"]["image.tool.box"] == [
        {"key": "g", "modifiers": ["shift"]}
    ]
    assert shortcuts["image"]["image.tool.select"] == []

    restore_mode = await httpx_client.patch(
        "/api/v1/auth/me/preferences",
        headers=headers_2,
        json={"workbench": {"shortcuts": {"matchMode": "character"}}},
    )
    assert restore_mode.status_code == 200
    restored_shortcuts = restore_mode.json()["workbench"]["shortcuts"]
    assert restored_shortcuts["matchMode"] == "character"
    assert restored_shortcuts["image"]["image.tool.box"] == [
        {"key": "g", "modifiers": ["shift"]}
    ]
    assert restored_shortcuts["image"]["image.tool.select"] == []


async def test_team_edition_normal_login_unchanged(
    httpx_client: httpx.AsyncClient,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(settings, "yoao_edition", "team")
    monkeypatch.setattr(settings, "yoao_runtime", "compose")

    team_user = User(
        id=uuid.uuid4(),
        email="member@team.example",
        name="TeamMember",
        password_hash=hash_password("TeamPass123!"),
        role="employee",
        is_active=True,
        account_status="active",
    )
    db_session.add(team_user)
    await db_session.flush()

    login = await httpx_client.post(
        "/api/v1/auth/login",
        json={"email": "member@team.example", "password": "TeamPass123!"},
    )
    assert login.status_code == 200, login.text
    token = login.json()["access_token"]

    me = await httpx_client.get(
        "/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"}
    )
    assert me.status_code == 200
    assert me.json()["edition"] == "team"
    assert me.json()["role"] == "employee"
