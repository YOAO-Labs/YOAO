from urllib.parse import parse_qs, urlsplit
from uuid import UUID

import pytest
from sqlalchemy import delete, text

from app.config import settings
from app.core.security import decode_access_token, hash_password
from app.db.models.system_setting import SystemSetting
from app.db.models.user import User
from tests.identity_recovery_helpers import (
    credential_mail_capture as credential_mail_capture,
)

pytestmark = pytest.mark.asyncio
_AUTH = "/api/v1/auth"
_ACCOUNT = {"email": "signup@example.test", "password": "RegistrationTest42"}
_SIGNUP = {**_ACCOUNT, "name": "New user"}


@pytest.fixture(autouse=True)
async def signup_settings(db_session, monkeypatch):
    monkeypatch.setattr(settings, "allow_open_registration", True)
    monkeypatch.setattr(settings, "turnstile_enabled", False)
    monkeypatch.setattr(settings, "identity_url", "")
    monkeypatch.setattr(
        settings, "identity_embedded_signing_secret", "signup-test-issuer"
    )
    await db_session.execute(
        delete(SystemSetting).where(
            SystemSetting.key.in_(["allow_open_registration", "frontend_base_url"])
        )
    )


async def test_registration_requires_open_policy_and_captcha(httpx_client, monkeypatch):
    monkeypatch.setattr(settings, "allow_open_registration", False)
    closed = await httpx_client.post(f"{_AUTH}/register-open", json=_SIGNUP)
    assert closed.status_code == 403
    monkeypatch.setattr(settings, "allow_open_registration", True)
    monkeypatch.setattr(settings, "turnstile_enabled", True)
    blocked = await httpx_client.post(f"{_AUTH}/register-open", json=_SIGNUP)
    assert blocked.status_code == 400
    assert blocked.json()["detail"] == "captcha_failed"


async def test_registration_password_limit_counts_utf8_bytes(httpx_client, monkeypatch):
    monkeypatch.setattr(settings, "require_email_verification", False)
    password = "Ab1" + "密" * 23
    for suffix, status in [("x", 422), ("", 201)]:
        reply = await httpx_client.post(
            f"{_AUTH}/register-open", json={**_SIGNUP, "password": password + suffix}
        )
        assert reply.status_code == status


async def test_immediate_registration_is_viewer_even_with_smtp(
    httpx_client, monkeypatch
):
    monkeypatch.setattr(settings, "require_email_verification", False)
    monkeypatch.setattr(settings, "smtp_host", "smtp.example.test")
    monkeypatch.setattr(settings, "smtp_from", "admin@example.test")
    reply = await httpx_client.post(f"{_AUTH}/register-open", json=_SIGNUP)
    assert reply.status_code == 201
    data = reply.json()
    assert data["email_verification_required"] is False
    assert data["user"]["role"] == "viewer"
    assert data["user"]["email_verified_at"] is not None
    claims = decode_access_token(data["access_token"])
    assert claims["role"] == "viewer"
    assert claims["sub"] == data["user"]["id"]
    headers = {"Authorization": f"Bearer {data['access_token']}"}
    refreshed = await httpx_client.post(f"{_AUTH}/refresh", headers=headers)
    assert refreshed.status_code == 200
    assert decode_access_token(refreshed.json()["access_token"])["sub"] == claims["sub"]
    replay = await httpx_client.post(f"{_AUTH}/refresh", headers=headers)
    assert replay.status_code == 401
    duplicate = await httpx_client.post(f"{_AUTH}/register-open", json=_SIGNUP)
    assert duplicate.status_code == 409


async def test_registration_requires_delivered_verification_link_before_login(
    httpx_client, db_session, credential_mail_capture, monkeypatch
):
    monkeypatch.setattr(settings, "require_email_verification", True)
    monkeypatch.setattr(settings, "smtp_host", None)
    monkeypatch.setattr(settings, "smtp_from", None)
    monkeypatch.setattr(settings, "frontend_base_url", "https://default.example.test")
    url = SystemSetting(
        key="frontend_base_url",
        value_type="str",
        value_json="https://app.example.test/team/",
    )
    db_session.add(url)
    await db_session.flush()

    async def deliver(expected_url):
        delivery_id = await db_session.scalar(
            text(
                "SELECT id FROM public.identity_credential_mail_outbox "
                "WHERE email = :email AND status = 'pending'"
            ),
            {"email": _ACCOUNT["email"]},
        )
        assert delivery_id is not None
        result = await credential_mail_capture.poll(UUID(bytes=delivery_id.bytes))
        assert result["outcome"] == "delivered"
        message = credential_mail_capture.messages[-1]
        assert message["To"] == _ACCOUNT["email"]
        link = next(
            line for line in message.get_content().splitlines() if "?token=" in line
        )
        assert link.split("?", 1)[0] == expected_url
        return parse_qs(urlsplit(link).query)["token"][0]

    reply = await httpx_client.post(f"{_AUTH}/register-open", json=_SIGNUP)
    assert reply.status_code == 201
    data = reply.json()
    assert data["email_verification_required"] is True
    assert data["access_token"] is None
    assert data["user"]["role"] == "viewer"
    assert data["user"]["email_verified_at"] is None
    assert data["user"]["status"] == "offline"
    denied = await httpx_client.post(f"{_AUTH}/login", json=_ACCOUNT)
    assert denied.status_code == 400
    assert denied.json()["detail"]["code"] == "email_not_verified"
    old_token = await deliver("https://app.example.test/team/verify-email")

    await db_session.delete(url)
    await db_session.flush()
    recipient = {"email": _ACCOUNT["email"]}
    resend = await httpx_client.post(f"{_AUTH}/send-verification-email", json=recipient)
    assert resend.status_code == 202
    token = await deliver("https://default.example.test/verify-email")
    for value, expected in [(old_token, 400), (token, 200), (token, 400)]:
        verified = await httpx_client.post(
            f"{_AUTH}/verify-email", json={"token": value}
        )
        assert verified.status_code == expected
    login = await httpx_client.post(f"{_AUTH}/login", json=_ACCOUNT)
    assert login.status_code == 200
    assert decode_access_token(login.json()["access_token"])["role"] == "viewer"

    forgot = await httpx_client.post(f"{_AUTH}/forgot-password", json=recipient)
    assert forgot.status_code == 202
    reset_token = await deliver("https://default.example.test/reset-password")
    reset = await httpx_client.post(
        f"{_AUTH}/reset-password",
        json={"token": reset_token, "new_password": "NewPassword42"},
    )
    assert reset.status_code == 200
    stale = await httpx_client.post(
        f"{_AUTH}/refresh",
        headers={"Authorization": f"Bearer {login.json()['access_token']}"},
    )
    assert stale.status_code == 401
    assert stale.json()["detail"] == "generation_outdated"
    old_password = await httpx_client.post(f"{_AUTH}/login", json=_ACCOUNT)
    assert old_password.status_code == 401
    updated = await httpx_client.post(
        f"{_AUTH}/login", json={**recipient, "password": "NewPassword42"}
    )
    assert updated.status_code == 200
    assert decode_access_token(updated.json()["access_token"])["role"] == "viewer"


async def test_existing_unverified_account_login_respects_verification_toggle(
    httpx_client, db_session, monkeypatch
):
    email = "unverified-existing@example.test"
    password = "UnverifiedLogin42"
    user = User(
        email=email,
        name="Unverified Existing",
        password_hash=hash_password(password),
        role="employee",
        is_active=True,
        email_verified_at=None,
        last_login_at=None,
    )
    db_session.add(user)
    await db_session.flush()

    monkeypatch.setattr(settings, "require_email_verification", True)
    blocked = await httpx_client.post(
        f"{_AUTH}/login", json={"email": email, "password": password}
    )
    assert blocked.status_code == 400
    assert blocked.json()["detail"]["code"] == "email_not_verified"
    await db_session.refresh(user)
    assert user.last_login_at is None

    monkeypatch.setattr(settings, "require_email_verification", False)
    allowed = await httpx_client.post(
        f"{_AUTH}/login", json={"email": email, "password": password}
    )
    assert allowed.status_code == 200, allowed.text
    token = allowed.json()["access_token"]
    assert decode_access_token(token)["sub"] == str(user.id)
    await db_session.refresh(user)
    assert user.last_login_at is not None
    assert user.email_verified_at is None
