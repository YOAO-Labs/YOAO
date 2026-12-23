"""Dispatch engine for all 8 builtin zero-deploy personal notification drivers."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from collections.abc import Mapping, Sequence
from typing import Any
from urllib.parse import quote_plus, urlsplit, urlunsplit

from ..channel_contract import ChannelDeliveryOutcome, NotificationChannelEnvelope
from ..channel_host_guard import DnsResolver
from .formatter import (
    FormattedPersonalMessage,
    format_notification_message,
    format_verification_message,
)
from .registry import (
    PersonalSecretValidationError,
    get_personal_driver_spec,
    validate_personal_binding_inputs,
)
from .transport import (
    PersonalHttpResponse,
    PersonalPublicHttpsTransport,
    PersonalTransportError,
)


def _decode_json_body(raw: bytes) -> dict[str, Any]:
    try:
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        return {}


def _http_retry_after(header: str | None) -> int | None:
    if header and header.strip().isdigit():
        return max(5, min(3600, int(header.strip())))
    return None


def _classify_http_failure(resp: PersonalHttpResponse) -> ChannelDeliveryOutcome:
    if resp.status_code == 429 or resp.status_code >= 500:
        return ChannelDeliveryOutcome(
            outcome="retryable",
            reason=f"http_{resp.status_code}",
            retry_after_seconds=_http_retry_after(resp.retry_after_header) or 30,
        )
    return ChannelDeliveryOutcome(
        outcome="permanent",
        reason=f"http_{resp.status_code}",
    )


def _feishu_sign(timestamp: str, secret: str) -> str:
    string_to_sign = f"{timestamp}\n{secret}".encode("utf-8")
    digest = hmac.new(string_to_sign, b"", hashlib.sha256).digest()
    return base64.b64encode(digest).decode("ascii")


def _dingtalk_signed_url(webhook_url: str, secret: str) -> str:
    timestamp_ms = str(int(time.time() * 1000))
    string_to_sign = f"{timestamp_ms}\n{secret}".encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), string_to_sign, hashlib.sha256).digest()
    sign = quote_plus(base64.b64encode(digest).decode("ascii"))
    parsed = urlsplit(webhook_url)
    extra = f"timestamp={timestamp_ms}&sign={sign}"
    new_query = f"{parsed.query}&{extra}" if parsed.query else extra
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, new_query, ""))


class PersonalChannelDispatcher:
    """Executes outbound delivery & verification for mode='builtin_personal' channels."""

    def __init__(
        self,
        *,
        custom_egress_allowlist: Sequence[str] = (),
        public_base_url: str | None = None,
        resolver: DnsResolver | None = None,
        transport: Any = None,
    ) -> None:
        self._custom_egress_allowlist = tuple(custom_egress_allowlist)
        self._public_base_url = public_base_url
        self._resolver = resolver
        self._http = PersonalPublicHttpsTransport(
            resolver=resolver,
            transport=transport,
        )

    async def deliver(
        self,
        *,
        driver_id: str,
        envelope: NotificationChannelEnvelope,
        address: Mapping[str, Any],
        secrets: Mapping[str, str],
        locale: str = "zh-CN",
    ) -> ChannelDeliveryOutcome:
        msg = format_notification_message(
            envelope, locale=locale, public_base_url=self._public_base_url
        )
        return await self._dispatch(
            driver_id=driver_id,
            address=address,
            secrets=secrets,
            msg=msg,
            envelope=envelope,
        )

    async def verify_address(
        self,
        *,
        driver_id: str,
        channel_name: str,
        address: Mapping[str, Any],
        secrets: Mapping[str, str],
        locale: str = "zh-CN",
    ) -> ChannelDeliveryOutcome:
        msg = format_verification_message(
            channel_name=channel_name,
            locale=locale,
            public_base_url=self._public_base_url,
        )
        return await self._dispatch(
            driver_id=driver_id,
            address=address,
            secrets=secrets,
            msg=msg,
            envelope=None,
        )

    async def _dispatch(
        self,
        *,
        driver_id: str,
        address: Mapping[str, Any],
        secrets: Mapping[str, str],
        msg: FormattedPersonalMessage,
        envelope: NotificationChannelEnvelope | None,
    ) -> ChannelDeliveryOutcome:
        spec = get_personal_driver_spec(driver_id)
        if spec is None:
            return ChannelDeliveryOutcome(
                outcome="permanent", reason="unknown_personal_driver"
            )
        try:
            validated_secrets, _ = validate_personal_binding_inputs(
                driver_id,
                address=address,
                secrets=secrets,
                existing_has_secret=False,
                check_dns=True,
                resolver=self._resolver,
            )
        except PersonalSecretValidationError as exc:
            return ChannelDeliveryOutcome(
                outcome="permanent",
                reason=f"invalid_personal_config:{str(exc)[:80]}",
            )
        assert validated_secrets is not None

        try:
            if driver_id == "feishu_webhook":
                return await self._send_feishu_webhook(validated_secrets, msg)
            if driver_id == "dingtalk_webhook":
                return await self._send_dingtalk_webhook(validated_secrets, msg)
            if driver_id == "wecom_webhook":
                return await self._send_wecom_webhook(validated_secrets, msg)
            if driver_id == "wxpusher":
                return await self._send_wxpusher(address, validated_secrets, msg)
            if driver_id == "serverchan":
                return await self._send_serverchan(validated_secrets, msg)
            if driver_id == "bark":
                return await self._send_bark(address, validated_secrets, msg)
            if driver_id == "slack_webhook":
                return await self._send_slack_webhook(validated_secrets, msg)
            if driver_id == "generic_webhook":
                return await self._send_generic_webhook(
                    validated_secrets, msg, envelope
                )
        except PersonalTransportError as exc:
            return ChannelDeliveryOutcome(
                outcome="retryable" if exc.retryable else "permanent",
                reason=exc.reason[:128],
                retry_after_seconds=30 if exc.retryable else None,
            )
        return ChannelDeliveryOutcome(
            outcome="permanent", reason="unsupported_personal_driver"
        )

    async def _send_feishu_webhook(
        self, secrets: Mapping[str, str], msg: FormattedPersonalMessage
    ) -> ChannelDeliveryOutcome:
        elements: list[dict[str, Any]] = [{"tag": "markdown", "content": msg.markdown}]
        if msg.deep_link:
            elements.append(
                {
                    "tag": "action",
                    "actions": [
                        {
                            "tag": "button",
                            "text": {"tag": "plain_text", "content": "前往 YOAO 查看"},
                            "type": "primary",
                            "url": msg.deep_link,
                        }
                    ],
                }
            )
        payload: dict[str, Any] = {
            "msg_type": "interactive",
            "card": {
                "header": {
                    "title": {"tag": "plain_text", "content": msg.title[:100]},
                    "template": "blue",
                },
                "elements": elements,
            },
        }
        sign_secret = secrets.get("sign_secret")
        if sign_secret:
            ts = str(int(time.time()))
            payload["timestamp"] = ts
            payload["sign"] = _feishu_sign(ts, sign_secret)

        resp = await self._http.post_json(secrets["webhook_url"], payload)
        if resp.status_code != 200:
            return _classify_http_failure(resp)
        body = _decode_json_body(resp.body)
        code = body.get("code", body.get("StatusCode", 0))
        if code == 0:
            return ChannelDeliveryOutcome(outcome="delivered")
        if code in {11232, 9499}:
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason=f"feishu_rate_limited_{code}",
                retry_after_seconds=30,
            )
        return ChannelDeliveryOutcome(
            outcome="permanent", reason=f"feishu_error_{code}"
        )

    async def _send_dingtalk_webhook(
        self, secrets: Mapping[str, str], msg: FormattedPersonalMessage
    ) -> ChannelDeliveryOutcome:
        url = secrets["webhook_url"]
        if secrets.get("sign_secret"):
            url = _dingtalk_signed_url(url, secrets["sign_secret"])
        if msg.deep_link:
            payload: dict[str, Any] = {
                "msgtype": "actionCard",
                "actionCard": {
                    "title": msg.title[:100],
                    "text": msg.markdown,
                    "singleTitle": "前往 YOAO 查看",
                    "singleURL": msg.deep_link,
                },
            }
        else:
            payload = {
                "msgtype": "markdown",
                "markdown": {
                    "title": msg.title[:100],
                    "text": msg.markdown,
                },
            }
        resp = await self._http.post_json(url, payload)
        if resp.status_code != 200:
            return _classify_http_failure(resp)
        body = _decode_json_body(resp.body)
        errcode = body.get("errcode", -1)
        if errcode == 0:
            return ChannelDeliveryOutcome(outcome="delivered")
        if errcode in {130101, 41001}:
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason=f"dingtalk_rate_limited_{errcode}",
                retry_after_seconds=30,
            )
        return ChannelDeliveryOutcome(
            outcome="permanent", reason=f"dingtalk_error_{errcode}"
        )

    async def _send_wecom_webhook(
        self, secrets: Mapping[str, str], msg: FormattedPersonalMessage
    ) -> ChannelDeliveryOutcome:
        payload = {
            "msgtype": "markdown",
            "markdown": {"content": msg.markdown[:4000]},
        }
        resp = await self._http.post_json(secrets["webhook_url"], payload)
        if resp.status_code != 200:
            return _classify_http_failure(resp)
        body = _decode_json_body(resp.body)
        errcode = body.get("errcode", -1)
        if errcode == 0:
            return ChannelDeliveryOutcome(outcome="delivered")
        if errcode in {45009, 45033}:
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason=f"wecom_rate_limited_{errcode}",
                retry_after_seconds=30,
            )
        return ChannelDeliveryOutcome(
            outcome="permanent", reason=f"wecom_error_{errcode}"
        )

    async def _send_wxpusher(
        self,
        address: Mapping[str, Any],
        secrets: Mapping[str, str],
        msg: FormattedPersonalMessage,
    ) -> ChannelDeliveryOutcome:
        uid = str(address.get("uid") or "").strip()
        if not uid:
            return ChannelDeliveryOutcome(
                outcome="permanent", reason="missing_wxpusher_uid"
            )
        payload: dict[str, Any] = {
            "appToken": secrets["app_token"],
            "content": msg.markdown,
            "summary": msg.title[:100],
            "contentType": 3,
            "uids": [uid],
        }
        if msg.deep_link:
            payload["url"] = msg.deep_link
        resp = await self._http.post_json(
            "https://wxpusher.zjiecode.com/api/send/message", payload
        )
        if resp.status_code != 200:
            return _classify_http_failure(resp)
        body = _decode_json_body(resp.body)
        code = body.get("code")
        if code == 1000:
            msg_id = None
            data = body.get("data")
            if isinstance(data, list) and data and isinstance(data[0], dict):
                raw_id = data[0].get("messageId")
                if raw_id is not None:
                    msg_id = str(raw_id)
            return ChannelDeliveryOutcome(
                outcome="delivered", provider_message_id=msg_id
            )
        if code in {1006, 1008}:
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason=f"wxpusher_retryable_{code}",
                retry_after_seconds=30,
            )
        return ChannelDeliveryOutcome(
            outcome="permanent", reason=f"wxpusher_error_{code}"
        )

    async def _send_serverchan(
        self, secrets: Mapping[str, str], msg: FormattedPersonalMessage
    ) -> ChannelDeliveryOutcome:
        url = f"https://sctapi.ftqq.com/{secrets['sendkey']}.send"
        payload = {
            "title": msg.title[:100],
            "desp": msg.markdown,
        }
        resp = await self._http.post_json(url, payload)
        if resp.status_code != 200:
            return _classify_http_failure(resp)
        body = _decode_json_body(resp.body)
        code = body.get("code")
        if code == 0:
            push_id = None
            data = body.get("data")
            if isinstance(data, dict) and data.get("pushid") is not None:
                push_id = str(data["pushid"])
            return ChannelDeliveryOutcome(
                outcome="delivered", provider_message_id=push_id
            )
        if code in {40001, 40002}:
            return ChannelDeliveryOutcome(
                outcome="permanent", reason=f"serverchan_error_{code}"
            )
        return ChannelDeliveryOutcome(
            outcome="retryable",
            reason=f"serverchan_error_{code}",
            retry_after_seconds=30,
        )

    async def _send_bark(
        self,
        address: Mapping[str, Any],
        secrets: Mapping[str, str],
        msg: FormattedPersonalMessage,
    ) -> ChannelDeliveryOutcome:
        base = (
            str(address.get("server_url") or "").strip().rstrip("/")
            or "https://api.day.app"
        )
        payload: dict[str, Any] = {
            "device_key": secrets["device_key"],
            "title": msg.title[:100],
            "body": msg.summary,
            "group": "YOAO",
        }
        if msg.deep_link:
            payload["url"] = msg.deep_link
        resp = await self._http.post_json(f"{base}/push", payload)
        if resp.status_code != 200:
            return _classify_http_failure(resp)
        body = _decode_json_body(resp.body)
        if body.get("code") == 200:
            return ChannelDeliveryOutcome(outcome="delivered")
        return ChannelDeliveryOutcome(
            outcome="permanent", reason=f"bark_error_{body.get('code', 'unknown')}"
        )

    async def _send_slack_webhook(
        self, secrets: Mapping[str, str], msg: FormattedPersonalMessage
    ) -> ChannelDeliveryOutcome:
        blocks: list[dict[str, Any]] = [
            {
                "type": "section",
                "text": {"type": "mrkdwn", "text": f"*{msg.title}*\n{msg.summary}"},
            }
        ]
        if msg.deep_link:
            blocks.append(
                {
                    "type": "actions",
                    "elements": [
                        {
                            "type": "button",
                            "text": {"type": "plain_text", "text": "Open in YOAO"},
                            "url": msg.deep_link,
                        }
                    ],
                }
            )
        payload = {"text": msg.plain_text, "blocks": blocks}
        resp = await self._http.post_json(secrets["webhook_url"], payload)
        if resp.status_code == 200:
            return ChannelDeliveryOutcome(outcome="delivered")
        return _classify_http_failure(resp)

    async def _send_generic_webhook(
        self,
        secrets: Mapping[str, str],
        msg: FormattedPersonalMessage,
        envelope: NotificationChannelEnvelope | None,
    ) -> ChannelDeliveryOutcome:
        payload: dict[str, Any] = {
            "schema": "yoao-personal-webhook/v1",
            "event": envelope.event if envelope else "channel.verify",
            "delivery_id": str(envelope.delivery_id) if envelope else None,
            "occurred_at": envelope.occurred_at if envelope else None,
            "title": msg.title,
            "summary": msg.summary,
            "markdown": msg.markdown,
            "url": msg.deep_link,
            "data": envelope.data if envelope else {},
        }
        raw = json.dumps(
            payload, separators=(",", ":"), ensure_ascii=False, sort_keys=True
        ).encode("utf-8")
        headers: dict[str, str] = {}
        sign_secret = secrets.get("sign_secret")
        if sign_secret:
            ts = str(int(time.time()))
            sig = hmac.new(
                sign_secret.encode("utf-8"),
                f"{ts}.".encode("ascii") + raw,
                hashlib.sha256,
            ).hexdigest()
            headers["X-YOAO-Timestamp"] = ts
            headers["X-YOAO-Signature"] = f"sha256={sig}"

        resp = await self._http.post_json(secrets["webhook_url"], raw, headers=headers)
        if 200 <= resp.status_code < 300:
            return ChannelDeliveryOutcome(outcome="delivered")
        return _classify_http_failure(resp)
