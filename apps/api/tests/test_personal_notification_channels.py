"""Tests for built-in organization & personal outbound notification channels and SSRF boundaries."""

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
    decrypt_channel_config,
    decrypt_personal_secrets,
    encrypt_channel_config,
    encrypt_personal_secrets,
)
from app.modules.notifications.channel_delivery_worker import (
    NotificationChannelDeliveryWorker,
)
from app.modules.notifications.org_drivers import (
    ORG_DRIVER_SPECS,
    OrgChannelDispatcher,
    OrgConfigValidationError,
    validate_org_config,
)
from app.modules.notifications.personal_drivers import (
    PERSONAL_DRIVER_SPECS,
    PersonalChannelDispatcher,
    PersonalSecretValidationError,
    validate_personal_binding_inputs,
)


def _make_envelope() -> NotificationChannelEnvelope:
    return NotificationChannelEnvelope(
        event="task.rejected",
        delivery_id=uuid4(),
        occurred_at="2026-12-22T08:00:00Z",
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


def test_personal_binding_validation_enforces_public_https_without_manual_allowlist():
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

    cleaned_generic, hint_generic = validate_personal_binding_inputs(
        "generic_webhook",
        address={},
        secrets={"webhook_url": "https://hooks.example.com/yoao?src=1"},
        existing_has_secret=False,
        check_dns=True,
        resolver=_public_dns,
    )
    assert cleaned_generic == {"webhook_url": "https://hooks.example.com/yoao?src=1"}
    assert "hooks.example.com" in (hint_generic or "")

    for bad_url in [
        "http://hooks.example.com/yoao",
        "https://localhost/yoao",
        "https://127.0.0.1/yoao",
        "https://10.0.0.5/yoao",
        "https://169.254.169.254/latest/meta-data/",
        "https://100.64.0.10/yoao",
        "https://intranet/yoao",
        "https://hooks.example.com:8443/yoao",
    ]:
        with pytest.raises(PersonalSecretValidationError):
            validate_personal_binding_inputs(
                "generic_webhook",
                address={},
                secrets={"webhook_url": bad_url},
                existing_has_secret=False,
                check_dns=True,
                resolver=_public_dns,
            )

    with pytest.raises(PersonalSecretValidationError):
        validate_personal_binding_inputs(
            "generic_webhook",
            address={},
            secrets={"webhook_url": "https://rebind.example.com/yoao"},
            existing_has_secret=False,
            check_dns=True,
            resolver=lambda _h: ["10.10.0.9"],
        )

    unchanged, unchanged_hint = validate_personal_binding_inputs(
        "wxpusher",
        address={"uid": "UID_123456"},
        secrets=None,
        existing_has_secret=True,
    )
    assert unchanged is None and unchanged_hint is None


def test_org_config_validation_and_masking_for_all_three_providers():
    assert len(ORG_DRIVER_SPECS) == 3

    fs_cfg, fs_hint = validate_org_config(
        "feishu_dm", {"app_id": "cli_a1b2c3d4e5", "app_secret": "feishu-secret-999"}
    )
    assert fs_cfg["app_id"] == "cli_a1b2c3d4e5"
    assert "feishu-secret-999" not in fs_hint
    assert "cli_****d4e5" in fs_hint

    dt_cfg, dt_hint = validate_org_config(
        "dingtalk_dm",
        {
            "app_key": "ding1234567890",
            "app_secret": "dt-secret-999",
            "robot_code": "dingrobot0001",
        },
    )
    assert dt_cfg["robot_code"] == "dingrobot0001"
    assert "dt-secret-999" not in dt_hint

    wc_cfg, wc_hint = validate_org_config(
        "wecom_dm",
        {"corp_id": "ww1234567890abcd", "agent_id": "1000002", "secret": "wc-sec-8888"},
    )
    assert wc_cfg["agent_id"] == "1000002"
    assert "wc-sec-8888" not in wc_hint
    assert "1000002" in wc_hint

    with pytest.raises(OrgConfigValidationError):
        validate_org_config(
            "wecom_dm",
            {"corp_id": "ww1234567890", "agent_id": "not-int", "secret": "wc-sec-8888"},
        )
    with pytest.raises(OrgConfigValidationError):
        validate_org_config(
            "feishu_dm",
            {"app_id": "cli_12345678", "app_secret": "12345678", "extra": "nope"},
        )


@pytest.mark.asyncio
async def test_all_three_org_drivers_deliver_refresh_tokens_and_classify_errors():
    calls: list[tuple[str, str, dict[str, str], bytes]] = []
    feishu_send_attempts = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        calls.append((request.method, url, dict(request.headers), request.content))
        if url.endswith("/tenant_access_token/internal"):
            return httpx.Response(
                200, json={"code": 0, "tenant_access_token": "fs-tok-1", "expire": 7200}
            )
        if "/im/v1/messages" in url:
            feishu_send_attempts["n"] += 1
            if feishu_send_attempts["n"] == 1:
                return httpx.Response(200, json={"code": 99991663})
            return httpx.Response(
                200, json={"code": 0, "data": {"message_id": "om_fs_100"}}
            )
        if url.endswith("/v1.0/oauth2/accessToken"):
            return httpx.Response(
                200, json={"accessToken": "dt-tok-1", "expireIn": 7200}
            )
        if "/robot/oToMessages/batchSend" in url:
            body = json.loads(request.content.decode("utf-8"))
            if body["userIds"] == ["bad_user"]:
                return httpx.Response(200, json={"invalidStaffIdList": ["bad_user"]})
            return httpx.Response(200, json={"processQueryKey": "dt_q_100"})
        if "/cgi-bin/gettoken" in url:
            return httpx.Response(
                200, json={"errcode": 0, "access_token": "wc-tok-1", "expires_in": 7200}
            )
        if "/cgi-bin/message/send" in url:
            body = json.loads(request.content.decode("utf-8"))
            if body["touser"] == "missing_user":
                return httpx.Response(
                    200, json={"errcode": 0, "invaliduser": "missing_user"}
                )
            return httpx.Response(200, json={"errcode": 0, "msgid": "wc_m_100"})
        return httpx.Response(404)

    dispatcher = OrgChannelDispatcher(
        public_base_url="https://yoao.example.com",
        resolver=_public_dns,
        transport=httpx.MockTransport(handler),
    )
    env = _make_envelope()

    fs_out = await dispatcher.deliver(
        driver_id="feishu_dm",
        config={"app_id": "cli_12345678", "app_secret": "fs_secret_1234"},
        envelope=env,
        address={"open_id": "ou_1234567890"},
    )
    assert fs_out.outcome == "delivered"
    assert fs_out.provider_message_id == "om_fs_100"
    assert feishu_send_attempts["n"] == 2

    dt_out = await dispatcher.deliver(
        driver_id="dingtalk_dm",
        config={
            "app_key": "ding123456",
            "app_secret": "dt_secret_1234",
            "robot_code": "dingrobot1",
        },
        envelope=env,
        address={"user_id": "staff001"},
    )
    assert dt_out.outcome == "delivered"
    assert dt_out.provider_message_id == "dt_q_100"

    dt_bad = await dispatcher.deliver(
        driver_id="dingtalk_dm",
        config={
            "app_key": "ding123456",
            "app_secret": "dt_secret_1234",
            "robot_code": "dingrobot1",
        },
        envelope=env,
        address={"user_id": "bad_user"},
    )
    assert dt_bad.outcome == "permanent"
    assert dt_bad.reason == "dingtalk_invalid_user_id"

    wc_out = await dispatcher.deliver(
        driver_id="wecom_dm",
        config={
            "corp_id": "ww12345678",
            "agent_id": "1000002",
            "secret": "wc_sec_1234",
        },
        envelope=env,
        address={"userid": "zhangsan"},
    )
    assert wc_out.outcome == "delivered"
    assert wc_out.provider_message_id == "wc_m_100"

    wc_all = await dispatcher.deliver(
        driver_id="wecom_dm",
        config={
            "corp_id": "ww12345678",
            "agent_id": "1000002",
            "secret": "wc_sec_1234",
        },
        envelope=env,
        address={"userid": "@all"},
    )
    assert wc_all.outcome == "permanent"
    assert wc_all.reason == "wecom_invalid_userid"

    wc_missing = await dispatcher.deliver(
        driver_id="wecom_dm",
        config={
            "corp_id": "ww12345678",
            "agent_id": "1000002",
            "secret": "wc_sec_1234",
        },
        envelope=env,
        address={"userid": "missing_user"},
    )
    assert wc_missing.outcome == "permanent"
    assert wc_missing.reason == "wecom_invalid_userid"

    auth_fail_dispatcher = OrgChannelDispatcher(
        resolver=_public_dns,
        transport=httpx.MockTransport(
            lambda _req: httpx.Response(
                200, json={"code": 10014, "msg": "invalid secret"}
            )
        ),
    )
    auth_out = await auth_fail_dispatcher.deliver(
        driver_id="feishu_dm",
        config={"app_id": "cli_12345678", "app_secret": "bad_secret_1234"},
        envelope=env,
        address={"open_id": "ou_1234567890"},
    )
    assert auth_out.outcome == "auth_error"
    assert auth_out.reason == "feishu_app_auth_10014"

    rate_dispatcher = OrgChannelDispatcher(
        resolver=_public_dns,
        transport=httpx.MockTransport(
            lambda _req: httpx.Response(
                429, headers={"Retry-After": "45"}, json={"code": 99991400}
            )
        ),
    )
    rate_out = await rate_dispatcher.deliver(
        driver_id="feishu_dm",
        config={"app_id": "cli_12345678", "app_secret": "fs_secret_1234"},
        envelope=env,
        address={"open_id": "ou_1234567890"},
    )
    assert rate_out.outcome == "retryable"
    assert rate_out.retry_after_seconds == 45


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

    for bad_ip in ["10.0.0.5", "127.0.0.1", "169.254.169.254", "100.64.1.2"]:
        dispatcher = PersonalChannelDispatcher(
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
        assert "invalid_personal_config" in (outcome.reason or "") or (
            outcome.reason or ""
        ).startswith("host_denied:")

    redirect_dispatcher = PersonalChannelDispatcher(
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
async def test_delivery_worker_dispatches_builtin_org_and_personal_with_isolation_and_gates():
    fernet_key = Fernet.generate_key().decode("ascii")
    personal_cipher = encrypt_personal_secrets({"sendkey": "SCT9876543210"}, fernet_key)
    org_cipher = encrypt_channel_config(
        {"app_id": "cli_12345678", "app_secret": "org_secret_999"}, fernet_key
    )
    assert decrypt_personal_secrets(personal_cipher, fernet_key) == {
        "sendkey": "SCT9876543210"
    }
    assert decrypt_channel_config(org_cipher, fernet_key) == {
        "app_id": "cli_12345678",
        "app_secret": "org_secret_999",
    }

    id_org_ok = uuid4()
    id_personal_ok = uuid4()
    id_disabled = uuid4()
    id_unsubscribed = uuid4()
    id_revoked = uuid4()
    worker_id = uuid4()
    lease_id = uuid4()
    finished: list[tuple[str, str, str | None]] = []

    def _row(did, **overrides):
        base = {
            "delivery_id": str(did),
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
            "occurred_at": "2026-12-22T08:00:00Z",
            "envelope_data": {"task_title": "Frame-1"},
            "address_schema": {
                "type": "object",
                "additionalProperties": False,
                "required": [],
                "properties": {},
            },
            "recipient_address": {},
            "channel_config_ciphertext": None,
            "binding_secret_ciphertext": personal_cipher,
            "locale": "zh-CN",
        }
        base.update(overrides)
        return base

    class FakeDeliveryData:
        async def channel_delivery_policy(self) -> str:
            return "yoao-notification-channel-delivery/v1"

        async def claim_deliveries(self, *_args, **_kwargs):
            return [
                _row(
                    id_org_ok,
                    channel_id="feishu_dm",
                    channel_mode="builtin_org",
                    builtin_driver="feishu_dm",
                    channel_config_ciphertext=org_cipher,
                    binding_secret_ciphertext=None,
                    address_schema={
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["open_id"],
                        "properties": {"open_id": {"type": "string", "minLength": 4}},
                    },
                    recipient_address={"open_id": "ou_alice12345"},
                ),
                _row(id_personal_ok),
                _row(id_disabled, channel_status="disabled"),
                _row(id_unsubscribed, preference_enabled=False),
                _row(id_revoked),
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
            return len(finished) < 4

    org_dispatcher = OrgChannelDispatcher(
        resolver=_public_dns,
        transport=httpx.MockTransport(
            lambda req: (
                httpx.Response(
                    200,
                    json={"code": 0, "tenant_access_token": "tok-org", "expire": 7200},
                )
                if "tenant_access_token" in str(req.url)
                else httpx.Response(
                    200, json={"code": 0, "data": {"message_id": "om-1"}}
                )
            )
        ),
    )
    personal_dispatcher = PersonalChannelDispatcher(
        resolver=_public_dns,
        transport=httpx.MockTransport(
            lambda _req: httpx.Response(
                200, json={"code": 0, "data": {"pushid": "p-1"}}
            )
        ),
    )

    worker = NotificationChannelDeliveryWorker(
        FakeDeliveryData(),
        encryption_key=fernet_key,
        org_dispatcher=org_dispatcher,
        personal_dispatcher=personal_dispatcher,
        worker_id=worker_id,
    )
    summary = await worker.run_once()
    assert summary["delivered"] == 2
    assert summary["skipped"] == 3
    assert finished == [
        (str(id_org_ok), "delivered", None),
        (str(id_personal_ok), "delivered", None),
        (str(id_disabled), "skipped", "channel_disabled"),
        (str(id_unsubscribed), "skipped", "preference_disabled"),
        (str(id_revoked), "skipped", "access_revoked"),
    ]


@pytest.mark.asyncio
async def test_builtin_org_and_personal_api_flows_and_legacy_routes_removed(
    monkeypatch,
):
    from app.api.v1 import notification_channels as nc_api
    from app.deps import get_current_user, get_db
    from app.services.identity_contracts import IdentityActorFacts

    fernet_key = Fernet.generate_key().decode("ascii")
    key_state = {"key": fernet_key}
    monkeypatch.setattr(nc_api, "channel_encryption_key", lambda: key_state["key"])

    user_id = uuid4()
    actor = {"role": "super_admin"}
    org_secret_store: dict[str, str] = {}
    stored_binding: dict[str, dict[str, object]] = {}

    feishu_row = {
        "id": str(uuid4()),
        "channel_id": "feishu_dm",
        "display_name": "飞书私信（组织内置）",
        "description": "组织飞书私信",
        "homepage": "https://open.feishu.cn/document/",
        "source_tier": "official",
        "mode": "builtin_org",
        "builtin_driver": "feishu_dm",
        "status": "disabled",
        "revision": 1,
        "protocol_version": "yoao-builtin-org-channel/v1",
        "capabilities": ["deliver", "verify_address"],
        "address_schema": {
            "type": "object",
            "additionalProperties": False,
            "required": ["open_id"],
            "properties": {
                "open_id": {"type": "string", "title": "open_id", "minLength": 4}
            },
        },
        "has_config": False,
        "config_hint": None,
        "needs_reauth": True,
        "rate_limit_per_minute": 60,
        "consecutive_auth_errors": 0,
        "created_at": "2026-12-22T00:00:00Z",
        "updated_at": "2026-12-22T00:00:00Z",
        "disabled_at": None,
        "retired_at": None,
    }
    personal_row = {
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
        "has_config": False,
        "config_hint": None,
        "needs_reauth": False,
        "rate_limit_per_minute": 30,
        "consecutive_auth_errors": 0,
        "created_at": "2026-12-22T00:00:00Z",
        "updated_at": "2026-12-22T00:00:00Z",
        "disabled_at": None,
        "retired_at": None,
    }
    channels_by_id = {"feishu_dm": feishu_row, "personal_wxpusher": personal_row}

    class FakeStore:
        def __init__(self, _db):
            pass

        async def list_channels(self, include_retired: bool = False):
            return list(channels_by_id.values())

        async def get_channel(self, cid: str):
            return channels_by_id.get(cid)

        async def open_channel_config(self, cid: str):
            row = channels_by_id.get(cid)
            if row is None or row["mode"] != "builtin_org":
                return None
            return {**row, "config_ciphertext": org_secret_store.get(cid)}

        async def transition_channel(self, req: dict):
            row = channels_by_id.get(req["channel_id"])
            if row is None:
                return {"ok": False, "error": "not_found"}
            if req["expected_revision"] != row["revision"]:
                return {
                    "ok": False,
                    "error": "revision_conflict",
                    "current_revision": row["revision"],
                }
            act = req["action"]
            if act == "update":
                if "config_ciphertext" in req:
                    org_secret_store[row["channel_id"]] = req["config_ciphertext"]
                    row["has_config"] = True
                    row["config_hint"] = req.get("config_hint")
                    row["needs_reauth"] = False
                row["revision"] += 1
                return {"ok": True, "channel": dict(row)}
            if act == "activate":
                if row["mode"] == "builtin_org" and not row["has_config"]:
                    return {"ok": False, "error": "config_required"}
                row["status"] = "active"
                row["revision"] += 1
                return {"ok": True, "channel": dict(row)}
            if act == "disable":
                row["status"] = "disabled"
                row["revision"] += 1
                return {"ok": True, "channel": dict(row)}
            return {"ok": False, "error": "invalid_request"}

        async def list_user_bindings(self, _uid):
            out = []
            for cid, row in channels_by_id.items():
                b = stored_binding.get(cid) or {}
                out.append(
                    {
                        **row,
                        "bound": bool(b),
                        "address": b.get("address"),
                        "has_secret": bool(b.get("secret_ciphertext")),
                        "secret_hint": b.get("secret_hint"),
                        "locale": b.get("locale", "zh-CN"),
                        "verified_at": b.get("verified_at"),
                        "updated_at": b.get("updated_at"),
                    }
                )
            return out

        async def upsert_user_binding(self, req: dict):
            cid = req["channel_id"]
            b = stored_binding.setdefault(cid, {})
            b["address"] = req["address"]
            b["locale"] = req["locale"]
            if "secret_ciphertext" in req:
                b["secret_ciphertext"] = req["secret_ciphertext"]
                b["secret_hint"] = req["secret_hint"]
            b["updated_at"] = "2026-12-22T08:00:00Z"
            return {
                "ok": True,
                "binding": {
                    "channel_id": cid,
                    "address": b["address"],
                    "has_secret": bool(b.get("secret_ciphertext")),
                    "secret_hint": b.get("secret_hint"),
                    "locale": b["locale"],
                    "verified_at": None,
                    "updated_at": b["updated_at"],
                },
            }

        async def open_user_binding_secret(self, _uid, cid):
            b = stored_binding.get(cid)
            if not b:
                return None
            return {
                **channels_by_id[cid],
                "address": b["address"],
                "locale": b["locale"],
                "secret_ciphertext": b.get("secret_ciphertext"),
                "secret_hint": b.get("secret_hint"),
            }

        async def mark_user_binding_verified(self, _uid, cid):
            stored_binding[cid]["verified_at"] = "2026-12-22T08:01:00Z"
            return {"ok": True, "verified_at": "2026-12-22T08:01:00Z"}

    monkeypatch.setattr(nc_api, "NotificationChannelStorePostgresData", FakeStore)

    class FakeNotifSvc:
        def __init__(self, _db):
            pass

        async def get_preferences(self, _uid):
            return []

    monkeypatch.setattr(nc_api, "NotificationService", FakeNotifSvc)
    monkeypatch.setattr(
        nc_api, "_enforce_verify_rate_limit", lambda *_a, **_kw: _async_none()
    )
    monkeypatch.setattr(
        nc_api.SystemSettingsService, "get", lambda *_a, **_kw: _async_val(5)
    )
    monkeypatch.setattr(
        nc_api.SystemSettingsService,
        "frontend_base_url",
        lambda *_a, **_kw: _async_val("https://yoao.example.com"),
    )
    monkeypatch.setattr(nc_api.AuditService, "log", lambda *_a, **_kw: _async_none())

    class FakeOrgDispatcher(OrgChannelDispatcher):
        def __init__(self, **kwargs):
            super().__init__(
                resolver=_public_dns,
                transport=httpx.MockTransport(
                    lambda req: (
                        httpx.Response(
                            200,
                            json={
                                "code": 0,
                                "tenant_access_token": "tok-org",
                                "expire": 7200,
                            },
                        )
                        if "tenant_access_token" in str(req.url)
                        else httpx.Response(
                            200, json={"code": 0, "data": {"message_id": "om_verify_1"}}
                        )
                    )
                ),
                **kwargs,
            )

    class FakePersonalDispatcher(PersonalChannelDispatcher):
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

    monkeypatch.setattr(nc_api, "OrgChannelDispatcher", FakeOrgDispatcher)
    monkeypatch.setattr(nc_api, "PersonalChannelDispatcher", FakePersonalDispatcher)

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
        assert (
            await client.post(
                "/api/v1/admin/notification-channels",
                json={"endpoint_url": "http://10.0.0.5:8090", "auth_token": "secret"},
            )
        ).status_code in {404, 405}
        assert (
            await client.post(
                "/api/v1/admin/notification-channels/feishu_dm/retire",
                json={"expected_revision": 1},
            )
        ).status_code in {404, 405}

        enable_unconfigured = await client.post(
            "/api/v1/admin/notification-channels/feishu_dm/enable",
            json={"expected_revision": 1},
        )
        assert enable_unconfigured.status_code == 422

        saved_cfg = await client.patch(
            "/api/v1/admin/notification-channels/feishu_dm",
            json={
                "expected_revision": 1,
                "config": {
                    "app_id": "cli_feishu1234",
                    "app_secret": "super-org-secret-777",
                },
            },
        )
        assert saved_cfg.status_code == 200
        cfg_json = saved_cfg.json()
        assert cfg_json["has_config"] is True
        assert cfg_json["needs_reauth"] is False
        assert "super-org-secret-777" not in json.dumps(cfg_json)
        assert "endpoint_url" not in cfg_json
        assert "auth_token_sha256" not in cfg_json

        probed = await client.post(
            "/api/v1/admin/notification-channels/feishu_dm/probe"
        )
        assert probed.status_code == 200
        assert probed.json()["healthy"] is True
        assert probed.json()["setup_ok"] is True

        enabled = await client.post(
            "/api/v1/admin/notification-channels/feishu_dm/enable",
            json={"expected_revision": 2},
        )
        assert enabled.status_code == 200
        assert enabled.json()["status"] == "active"

        actor["role"] = "employee"
        assert (
            await client.patch(
                "/api/v1/admin/notification-channels/feishu_dm",
                json={"expected_revision": 3, "rate_limit_per_minute": 30},
            )
        ).status_code == 403

        org_bind = await client.put(
            "/api/v1/notification-channels/feishu_dm/binding",
            json={"address": {"open_id": "ou_member001"}, "locale": "zh-CN"},
        )
        assert org_bind.status_code == 200
        org_verify = await client.post(
            "/api/v1/notification-channels/feishu_dm/verify-address"
        )
        assert org_verify.status_code == 200
        assert org_verify.json()["provider_message_id"] == "om_verify_1"

        listed = await client.get("/api/v1/notification-channels")
        assert listed.status_code == 200
        assert "super-org-secret-777" not in json.dumps(listed.json())

        saved_personal = await client.put(
            "/api/v1/notification-channels/personal_wxpusher/binding",
            json={
                "address": {"uid": "UID_alice001"},
                "secrets": {"app_token": "AT_superSecretToken99"},
                "locale": "zh-CN",
            },
        )
        assert saved_personal.status_code == 200
        assert "AT_superSecretToken99" not in json.dumps(saved_personal.json())
        personal_verify = await client.post(
            "/api/v1/notification-channels/personal_wxpusher/verify-address"
        )
        assert personal_verify.status_code == 200
        assert personal_verify.json()["provider_message_id"] == "555"


async def _async_none():
    return None


async def _async_val(val):
    return val


@pytest.mark.asyncio
async def test_postgres_bo0576_builtin_org_and_personal_routines_and_idempotency(
    db_session, super_admin
):
    from sqlalchemy import text
    from app.modules.notifications.channel_delivery_postgres import (
        NotificationChannelDeliverySessionData,
    )
    from app.modules.notifications.channel_store_postgres import (
        NotificationChannelStorePostgresData,
    )

    user, _ = super_admin
    store = NotificationChannelStorePostgresData(db_session)
    channels = await store.list_channels(include_retired=True)
    by_id = {ch["channel_id"]: ch for ch in channels}

    for cid in ("feishu_dm", "dingtalk_dm", "wecom_dm"):
        assert cid in by_id
        assert by_id[cid]["mode"] == "builtin_org"
        assert by_id[cid]["builtin_driver"] == cid
        assert "endpoint_url" not in by_id[cid]
        assert "auth_token_sha256" not in by_id[cid]

    assert all(ch["mode"] not in {"direct", "managed"} for ch in channels)

    removed_settings = (
        await db_session.execute(
            text(
                "SELECT key FROM public.system_settings "
                "WHERE key IN ('notification_channel_host_allowlist', 'notification_channel_allow_insecure_http_hosts')"
            )
        )
    ).all()
    assert removed_settings == []

    feishu = by_id["feishu_dm"]
    if feishu["status"] == "active":
        dis = await store.transition_channel(
            {
                "channel_id": "feishu_dm",
                "action": "disable",
                "expected_revision": feishu["revision"],
            }
        )
        assert dis["ok"] is True
        feishu = dis["channel"]

    if not feishu["has_config"]:
        bad_act = await store.transition_channel(
            {
                "channel_id": "feishu_dm",
                "action": "activate",
                "expected_revision": feishu["revision"],
            }
        )
        assert bad_act == {"ok": False, "error": "config_required"}

    fernet_key = Fernet.generate_key().decode("ascii")
    cipher = encrypt_channel_config(
        {"app_id": "cli_pg123456", "app_secret": "pg-secret-val-999"}, fernet_key
    )
    upd = await store.transition_channel(
        {
            "channel_id": "feishu_dm",
            "action": "update",
            "expected_revision": feishu["revision"],
            "config_ciphertext": cipher,
            "config_hint": "App ID: cli_****3456",
        }
    )
    assert upd["ok"] is True
    assert upd["channel"]["has_config"] is True
    assert upd["channel"]["needs_reauth"] is False

    opened = await store.open_channel_config("feishu_dm")
    assert opened is not None
    assert decrypt_channel_config(opened["config_ciphertext"], fernet_key) == {
        "app_id": "cli_pg123456",
        "app_secret": "pg-secret-val-999",
    }

    act = await store.transition_channel(
        {
            "channel_id": "feishu_dm",
            "action": "activate",
            "expected_revision": upd["channel"]["revision"],
        }
    )
    assert act["ok"] is True
    assert act["channel"]["status"] == "active"

    bind_reply = await store.upsert_user_binding(
        {
            "user_id": str(user.id),
            "channel_id": "feishu_dm",
            "address": {"open_id": "ou_pgtest123456"},
            "locale": "zh-CN",
        }
    )
    assert bind_reply["ok"] is True

    pref_reply = await db_session.scalar(
        text("SELECT yoao_notifications_v1.preference_command(CAST(:p AS jsonb))"),
        {
            "p": json.dumps(
                {
                    "schema": "yoao-notification-preferences/v2",
                    "operation": "patch",
                    "user_id": str(user.id),
                    "type": "task.rejected",
                    "patch": {},
                    "external_channels": {"feishu_dm": True},
                }
            )
        },
    )
    assert pref_reply["ok"] is True

    op_id = str(uuid4())
    target_id = str(uuid4())
    enqueue_req = {
        "operation_id": op_id,
        "notification_id": str(uuid4()),
        "recipient_id": str(user.id),
        "notification_type": "task.rejected",
        "target_type": "task",
        "target_id": target_id,
        "project_id": str(uuid4()),
        "task_id": target_id,
        "envelope_data": {"task_display_id": "T-1", "project_name": "Demo"},
    }
    enq1 = await store.enqueue_deliveries(enqueue_req)
    enq2 = await store.enqueue_deliveries(enqueue_req)
    assert len(enq1) == 1
    assert enq2 == []
    await db_session.commit()

    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def _sf():
        yield db_session

    delivery_data = NotificationChannelDeliverySessionData(_sf)
    worker_id = uuid4()
    claimed = await delivery_data.claim_deliveries(worker_id, limit=10)
    mine = [item for item in claimed if item["operation_id"] == op_id]
    assert len(mine) == 1
    assert mine[0]["channel_mode"] == "builtin_org"
    assert mine[0]["channel_config_ciphertext"] == cipher
    assert "endpoint_url" not in mine[0]
    assert "auth_token_ciphertext" not in mine[0]

    accepted = await delivery_data.finish_delivery(
        delivery_id=uuid4() if False else mine[0]["delivery_id"],
        worker_id=worker_id,
        lease_id=mine[0]["lease_id"],
        outcome="auth_error",
        reason="feishu_app_auth_10014",
        retry_after_seconds=5,
    )
    assert accepted is True
    after_auth_err = await store.get_channel("feishu_dm")
    assert after_auth_err is not None
    assert after_auth_err["needs_reauth"] is True
    assert after_auth_err["consecutive_auth_errors"] >= 1
