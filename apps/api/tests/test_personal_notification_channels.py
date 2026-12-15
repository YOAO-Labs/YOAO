"""Tests for P3 builtin zero-deploy personal notification channels and SSRF boundaries."""

from __future__ import annotations

import hashlib
import hmac
import json
from uuid import uuid4

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.modules.notifications.channel_contract import NotificationChannelEnvelope
from app.modules.notifications.channel_crypto import (
    decrypt_personal_secrets,
    encrypt_personal_secrets,
)
from app.modules.notifications.channel_delivery_worker import (
    NotificationChannelDeliveryWorker,
)
from app.modules.notifications.channel_http_client import NotificationChannelHttpClient
from app.modules.notifications.personal_drivers import (
    PERSONAL_DRIVER_SPECS,
    PersonalChannelDispatcher,
    PersonalSecretValidationError,
    validate_personal_binding_inputs,
)
from app.services.plugin_egress_settings import normalize_plugin_allowlist


def _make_envelope() -> NotificationChannelEnvelope:
    return NotificationChannelEnvelope(
        event="task.rejected",
        delivery_id=uuid4(),
        occurred_at="2026-12-15T08:00:00Z",
        data={
            "project_id": "11111111-1111-1111-1111-111111111111",
            "task_id": "22222222-2222-2222-2222-222222222222",
            "project_name": "道路感知标注",
            "task_title": "Frame-0042",
            "reason": "请补齐右侧行人的遮挡标签",
        },
    )


def _public_dns(_host: str) -> list[str]:
    return ["93.184.216.34"]


def test_personal_egress_allowlist_rejects_private_loopback_and_cidr():
    assert normalize_plugin_allowlist(
        "personal_notification_egress_host_allowlist",
        ["hooks.example.com", ".notify.example.org", "93.184.216.34"],
    ) == ["hooks.example.com", ".notify.example.org", "93.184.216.34"]

    for bad in [
        "10.0.0.5",
        "192.168.1.1",
        "172.16.0.1",
        "127.0.0.1",
        "169.254.169.254",
        "93.184.216.0/24",
        "localhost",
        "intranet",
    ]:
        with pytest.raises(ValueError):
            normalize_plugin_allowlist(
                "personal_notification_egress_host_allowlist", [bad]
            )


def test_personal_binding_validation_enforces_hosts_https_and_hints():
    assert len(PERSONAL_DRIVER_SPECS) == 8

    cleaned, hint = validate_personal_binding_inputs(
        "feishu_webhook",
        address={"label": "我的群"},
        secrets={
            "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/abc12345",
            "sign_secret": "sec-secret-key",
        },
        existing_has_secret=False,
    )
    assert cleaned is not None
    assert hint == "https://open.feishu.cn/...2345 · 已加签"

    with pytest.raises(PersonalSecretValidationError, match="https"):
        validate_personal_binding_inputs(
            "feishu_webhook",
            address={},
            secrets={"webhook_url": "http://open.feishu.cn/open-apis/bot/v2/hook/abc"},
            existing_has_secret=False,
        )

    with pytest.raises(PersonalSecretValidationError, match="域名"):
        validate_personal_binding_inputs(
            "feishu_webhook",
            address={},
            secrets={
                "webhook_url": "https://evil.example.com/open-apis/bot/v2/hook/abc"
            },
            existing_has_secret=False,
        )

    with pytest.raises(PersonalSecretValidationError, match="白名单"):
        validate_personal_binding_inputs(
            "generic_webhook",
            address={},
            secrets={"webhook_url": "https://hooks.example.com/yoao"},
            existing_has_secret=False,
            custom_egress_allowlist=(),
        )

    cleaned_generic, hint_generic = validate_personal_binding_inputs(
        "generic_webhook",
        address={},
        secrets={"webhook_url": "https://hooks.example.com/yoao?src=1"},
        existing_has_secret=False,
        custom_egress_allowlist=("hooks.example.com",),
    )
    assert cleaned_generic == {"webhook_url": "https://hooks.example.com/yoao?src=1"}
    assert "hooks.example.com" in (hint_generic or "")

    unchanged, unchanged_hint = validate_personal_binding_inputs(
        "wxpusher",
        address={"uid": "UID_123456"},
        secrets=None,
        existing_has_secret=True,
    )
    assert unchanged is None and unchanged_hint is None


@pytest.mark.asyncio
async def test_all_eight_personal_drivers_deliver_and_sign_correctly():
    captured: list[tuple[str, dict[str, str], bytes]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append((str(request.url), dict(request.headers), request.content))
        url = str(request.url)
        if "wxpusher.zjiecode.com" in url:
            return httpx.Response(
                200, json={"code": 1000, "data": [{"messageId": 9901}]}
            )
        if "sctapi.ftqq.com" in url:
            return httpx.Response(200, json={"code": 0, "data": {"pushid": "sc-77"}})
        if "api.day.app" in url or "bark.example.com" in url:
            return httpx.Response(200, json={"code": 200, "message": "success"})
        if "hooks.slack.com" in url or "hooks.example.com" in url:
            return httpx.Response(200, text="ok")
        if "open.feishu.cn" in url:
            return httpx.Response(200, json={"code": 0})
        return httpx.Response(200, json={"errcode": 0, "errmsg": "ok"})

    dispatcher = PersonalChannelDispatcher(
        custom_egress_allowlist=("hooks.example.com", "bark.example.com"),
        public_base_url="https://yoao.example.com",
        resolver=_public_dns,
        transport=httpx.MockTransport(handler),
    )
    env = _make_envelope()

    cases = [
        (
            "feishu_webhook",
            {},
            {
                "webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/tok1",
                "sign_secret": "fs-sec",
            },
        ),
        (
            "dingtalk_webhook",
            {},
            {
                "webhook_url": "https://oapi.dingtalk.com/robot/send?access_token=dt1",
                "sign_secret": "SECding123",
            },
        ),
        (
            "wecom_webhook",
            {},
            {"webhook_url": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=wc1"},
        ),
        ("wxpusher", {"uid": "UID_user1"}, {"app_token": "AT_app12345"}),
        ("serverchan", {}, {"sendkey": "SCT1234567890"}),
        (
            "bark",
            {"server_url": "https://bark.example.com"},
            {"device_key": "barkkey1234"},
        ),
        (
            "slack_webhook",
            {},
            {"webhook_url": "https://hooks.slack.com/services/T1/B2/XXXX"},
        ),
        (
            "generic_webhook",
            {},
            {
                "webhook_url": "https://hooks.example.com/yoao",
                "sign_secret": "hmac-secret-key-1234",
            },
        ),
    ]

    for driver_id, addr, secrets in cases:
        outcome = await dispatcher.deliver(
            driver_id=driver_id,
            envelope=env,
            address=addr,
            secrets=secrets,
            locale="zh-CN",
        )
        assert outcome.outcome == "delivered", f"{driver_id} failed: {outcome}"

    assert len(captured) == 8

    feishu_body = json.loads(captured[0][2].decode("utf-8"))
    assert "sign" in feishu_body and "timestamp" in feishu_body

    dingtalk_url = captured[1][0]
    assert "timestamp=" in dingtalk_url and "sign=" in dingtalk_url

    generic_url, generic_headers, generic_raw = captured[7]
    assert generic_url == "https://hooks.example.com/yoao"
    ts = generic_headers["x-yoao-timestamp"]
    expected_sig = hmac.new(
        b"hmac-secret-key-1234",
        f"{ts}.".encode("ascii") + generic_raw,
        hashlib.sha256,
    ).hexdigest()
    assert generic_headers["x-yoao-signature"] == f"sha256={expected_sig}"


@pytest.mark.asyncio
async def test_personal_transport_blocks_private_dns_rebinding_and_redirects():
    env = _make_envelope()

    for bad_ip in ["10.0.0.5", "127.0.0.1", "169.254.169.254"]:
        dispatcher = PersonalChannelDispatcher(
            custom_egress_allowlist=("hooks.example.com",),
            resolver=lambda _host, ip=bad_ip: [ip],
            transport=httpx.MockTransport(lambda _req: httpx.Response(200, text="ok")),
        )
        outcome = await dispatcher.deliver(
            driver_id="generic_webhook",
            envelope=env,
            address={},
            secrets={"webhook_url": "https://hooks.example.com/yoao"},
        )
        assert outcome.outcome == "permanent"
        assert (outcome.reason or "").startswith("host_denied:")

    redirect_dispatcher = PersonalChannelDispatcher(
        custom_egress_allowlist=("hooks.example.com",),
        resolver=_public_dns,
        transport=httpx.MockTransport(
            lambda _req: httpx.Response(
                302, headers={"Location": "http://169.254.169.254/latest/meta-data/"}
            )
        ),
    )
    redirect_outcome = await redirect_dispatcher.deliver(
        driver_id="generic_webhook",
        envelope=env,
        address={},
        secrets={"webhook_url": "https://hooks.example.com/yoao"},
    )
    assert redirect_outcome.outcome == "permanent"
    assert redirect_outcome.reason == "redirect_forbidden"


@pytest.mark.asyncio
async def test_delivery_worker_dispatches_builtin_personal_and_respects_visibility_gates():
    fernet_key = Fernet.generate_key().decode("ascii")
    cipher = encrypt_personal_secrets({"sendkey": "SCT9876543210"}, fernet_key)
    assert decrypt_personal_secrets(cipher, fernet_key) == {"sendkey": "SCT9876543210"}

    delivery_id_ok = uuid4()
    delivery_id_revoked = uuid4()
    worker_id = uuid4()
    lease_id = uuid4()
    finished: list[tuple[str, str, str | None]] = []

    class FakeDeliveryData:
        async def channel_delivery_policy(self) -> str:
            return "yoao-notification-channel-delivery/v1"

        async def claim_deliveries(self, *_args, **_kwargs):
            return [
                {
                    "delivery_id": str(delivery_id_ok),
                    "worker_id": str(worker_id),
                    "lease_id": str(lease_id),
                    "channel_id": "personal_serverchan",
                    "channel_mode": "builtin_personal",
                    "builtin_driver": "serverchan",
                    "channel_status": "active",
                    "account_active": True,
                    "preference_enabled": True,
                    "recipient_id": str(uuid4()),
                    "notification_type": "task.rejected",
                    "target_type": "task",
                    "target_id": str(uuid4()),
                    "project_id": str(uuid4()),
                    "task_id": str(uuid4()),
                    "occurred_at": "2026-12-15T08:00:00Z",
                    "envelope_data": {"task_title": "Frame-1"},
                    "address_schema": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": [],
                        "properties": {},
                    },
                    "recipient_address": {},
                    "binding_secret_ciphertext": cipher,
                    "locale": "zh-CN",
                },
                {
                    "delivery_id": str(delivery_id_revoked),
                    "worker_id": str(worker_id),
                    "lease_id": str(lease_id),
                    "channel_id": "personal_serverchan",
                    "channel_mode": "builtin_personal",
                    "builtin_driver": "serverchan",
                    "channel_status": "active",
                    "account_active": True,
                    "preference_enabled": True,
                    "recipient_id": str(uuid4()),
                    "notification_type": "task.rejected",
                    "target_type": "task",
                    "target_id": str(uuid4()),
                    "project_id": str(uuid4()),
                    "task_id": str(uuid4()),
                    "occurred_at": "2026-12-15T08:00:00Z",
                    "envelope_data": {"task_title": "Frame-2"},
                    "address_schema": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": [],
                        "properties": {},
                    },
                    "recipient_address": {},
                    "binding_secret_ciphertext": cipher,
                    "locale": "zh-CN",
                },
            ]

        async def finish_delivery(self, **kwargs) -> bool:
            finished.append(
                (str(kwargs["delivery_id"]), kwargs["outcome"], kwargs.get("reason"))
            )
            return True

        async def is_bug_report_visible(self, *_args) -> bool:
            return True

        async def is_labeling_target_visible(
            self, _actor_id, _tt, _tid, _pid, _task_id
        ) -> bool:
            return len(finished) == 0

    sent_urls: list[str] = []
    dispatcher = PersonalChannelDispatcher(
        resolver=_public_dns,
        transport=httpx.MockTransport(
            lambda req: (
                sent_urls.append(str(req.url)),
                httpx.Response(200, json={"code": 0, "data": {"pushid": "p-1"}}),
            )[1]
        ),
    )

    worker = NotificationChannelDeliveryWorker(
        FakeDeliveryData(),
        NotificationChannelHttpClient(),
        encryption_key=fernet_key,
        personal_dispatcher=dispatcher,
        worker_id=worker_id,
    )
    summary = await worker.run_once()
    assert summary["delivered"] == 1
    assert summary["skipped"] == 1
    assert sent_urls == ["https://sctapi.ftqq.com/SCT9876543210.send"]
    assert finished == [
        (str(delivery_id_ok), "delivered", None),
        (str(delivery_id_revoked), "skipped", "access_revoked"),
    ]


@pytest.mark.asyncio
async def test_personal_channel_api_binding_verify_enable_and_retire_guards(
    monkeypatch,
):
    from app.api.v1 import notification_channels as nc_api
    from app.deps import get_current_user, get_db
    from app.services.identity_contracts import IdentityActorFacts

    fernet_key = Fernet.generate_key().decode("ascii")
    key_state = {"key": fernet_key}
    monkeypatch.setattr(nc_api, "channel_encryption_key", lambda: key_state["key"])

    user_id = uuid4()
    actor = {"role": "employee"}
    stored_binding: dict[str, object] = {}
    channel_row = {
        "id": str(uuid4()),
        "channel_id": "personal_wxpusher",
        "display_name": "微信推送 · WxPusher（个人免部署）",
        "description": "个人微信推送",
        "homepage": None,
        "source_tier": "official",
        "mode": "builtin_personal",
        "builtin_driver": "wxpusher",
        "status": "active",
        "revision": 1,
        "endpoint_url": "",
        "auth_token_sha256": "builtin_personal",
        "protocol_version": "yoao-personal-channel/v1",
        "capabilities": ["deliver", "verify_address"],
        "address_schema": {
            "type": "object",
            "additionalProperties": False,
            "required": ["uid"],
            "properties": {
                "uid": {"type": "string", "title": "WxPusher UID", "minLength": 4}
            },
        },
        "manifest": None,
        "rate_limit_per_minute": 30,
        "consecutive_auth_errors": 0,
        "created_at": "2026-12-15T00:00:00Z",
        "updated_at": "2026-12-15T00:00:00Z",
        "disabled_at": None,
        "retired_at": None,
    }

    class FakeStore:
        def __init__(self, _db):
            pass

        async def get_channel(self, cid: str):
            return channel_row if cid == "personal_wxpusher" else None

        async def list_user_bindings(self, _uid):
            return [
                {
                    **channel_row,
                    "bound": bool(stored_binding),
                    "address": stored_binding.get("address"),
                    "has_secret": bool(stored_binding.get("secret_ciphertext")),
                    "secret_hint": stored_binding.get("secret_hint"),
                    "locale": stored_binding.get("locale", "zh-CN"),
                    "verified_at": stored_binding.get("verified_at"),
                    "updated_at": stored_binding.get("updated_at"),
                }
            ]

        async def upsert_user_binding(self, req: dict):
            stored_binding["address"] = req["address"]
            stored_binding["locale"] = req["locale"]
            if "secret_ciphertext" in req:
                stored_binding["secret_ciphertext"] = req["secret_ciphertext"]
                stored_binding["secret_hint"] = req["secret_hint"]
            stored_binding["updated_at"] = "2026-12-15T08:00:00Z"
            return {
                "ok": True,
                "binding": {
                    "channel_id": "personal_wxpusher",
                    "address": stored_binding["address"],
                    "has_secret": bool(stored_binding.get("secret_ciphertext")),
                    "secret_hint": stored_binding.get("secret_hint"),
                    "locale": stored_binding["locale"],
                    "verified_at": None,
                    "updated_at": "2026-12-15T08:00:00Z",
                },
            }

        async def open_user_binding_secret(self, _uid, _cid):
            if not stored_binding:
                return None
            return {
                **channel_row,
                "address": stored_binding["address"],
                "locale": stored_binding["locale"],
                "secret_ciphertext": stored_binding.get("secret_ciphertext"),
                "secret_hint": stored_binding.get("secret_hint"),
            }

        async def mark_user_binding_verified(self, _uid, _cid):
            stored_binding["verified_at"] = "2026-12-15T08:01:00Z"
            return {"ok": True, "verified_at": "2026-12-15T08:01:00Z"}

    monkeypatch.setattr(nc_api, "NotificationChannelStorePostgresData", FakeStore)

    class FakeNotifSvc:
        def __init__(self, _db):
            pass

        async def get_preferences(self, _uid):
            return []

    monkeypatch.setattr(nc_api, "NotificationService", FakeNotifSvc)

    async def fake_personal_allowlist(_db):
        return []

    async def fake_rate_limit(*_args, **_kwargs):
        return None

    async def fake_sys_get(_db, _key):
        return 5

    async def fake_frontend_base(_db):
        return "https://yoao.example.com"

    monkeypatch.setattr(
        nc_api, "get_personal_notification_egress_allowlist", fake_personal_allowlist
    )
    monkeypatch.setattr(nc_api, "_enforce_verify_rate_limit", fake_rate_limit)
    monkeypatch.setattr(nc_api.SystemSettingsService, "get", fake_sys_get)
    monkeypatch.setattr(
        nc_api.SystemSettingsService, "frontend_base_url", fake_frontend_base
    )

    class FakeDispatcher(PersonalChannelDispatcher):
        def __init__(self, **kwargs):
            super().__init__(
                resolver=_public_dns,
                transport=httpx.MockTransport(
                    lambda _req: httpx.Response(
                        200, json={"code": 1000, "data": [{"messageId": 555}]}
                    )
                ),
                **kwargs,
            )

    monkeypatch.setattr(nc_api, "PersonalChannelDispatcher", FakeDispatcher)

    class FakeDB:
        async def commit(self):
            return None

    async def fake_db():
        yield FakeDB()

    async def fake_user():
        return IdentityActorFacts(
            id=user_id,
            name="alice",
            email="alice@example.com",
            role=actor["role"],
            is_active=True,
        )

    app = FastAPI()
    app.include_router(nc_api.router, prefix="/api/v1")
    app.dependency_overrides[get_db] = fake_db
    app.dependency_overrides[get_current_user] = fake_user

    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        missing_secret = await client.put(
            "/api/v1/notification-channels/personal_wxpusher/binding",
            json={"address": {"uid": "UID_alice001"}, "locale": "zh-CN"},
        )
        assert missing_secret.status_code == 422

        saved = await client.put(
            "/api/v1/notification-channels/personal_wxpusher/binding",
            json={
                "address": {"uid": "UID_alice001"},
                "secrets": {"app_token": "AT_superSecretToken99"},
                "locale": "zh-CN",
            },
        )
        assert saved.status_code == 200
        saved_json = saved.json()
        assert saved_json["has_secret"] is True
        assert saved_json["secret_hint"] == "AppToken AT_****en99"
        assert "AT_superSecretToken99" not in json.dumps(saved_json)

        listed = await client.get("/api/v1/notification-channels")
        assert listed.status_code == 200
        item = listed.json()["items"][0]
        assert item["mode"] == "builtin_personal"
        assert item["builtin_driver"] == "wxpusher"
        assert item["has_secret"] is True
        assert item["secret_schema"]["required"] == ["app_token"]
        assert "AT_superSecretToken99" not in json.dumps(item)
        assert "secret_ciphertext" not in item

        updated_locale = await client.put(
            "/api/v1/notification-channels/personal_wxpusher/binding",
            json={"address": {"uid": "UID_alice001"}, "locale": "en-US"},
        )
        assert updated_locale.status_code == 200
        assert updated_locale.json()["has_secret"] is True

        verified = await client.post(
            "/api/v1/notification-channels/personal_wxpusher/verify-address"
        )
        assert verified.status_code == 200
        assert verified.json()["provider_message_id"] == "555"

        actor["role"] = "super_admin"
        retire_resp = await client.post(
            "/api/v1/admin/notification-channels/personal_wxpusher/retire",
            json={"expected_revision": 1},
        )
        assert retire_resp.status_code == 409

        key_state["key"] = ""
        enable_no_key = await client.post(
            "/api/v1/admin/notification-channels/personal_wxpusher/enable",
            json={"expected_revision": 1},
        )
        assert enable_no_key.status_code == 503
