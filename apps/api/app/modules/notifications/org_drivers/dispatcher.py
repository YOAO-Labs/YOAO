"""Built-in outbound dispatch & credential probe engine for Feishu, DingTalk, and WeCom."""

from __future__ import annotations

import hashlib
import json
import re
import time
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote, urlencode

from ..channel_contract import ChannelDeliveryOutcome, NotificationChannelEnvelope
from ..channel_host_guard import DnsResolver
from ..personal_drivers.formatter import (
    FormattedPersonalMessage,
    format_notification_message,
    format_verification_message,
)
from ..personal_drivers.transport import (
    PersonalHttpResponse,
    PersonalPublicHttpsTransport,
    PersonalTransportError,
)
from .registry import OrgConfigValidationError, get_org_driver_spec, validate_org_config

_FEISHU_PERMANENT_CODES = frozenset(
    {230001, 230002, 230013, 230072, 99992351, 99992361}
)
_FEISHU_TOKEN_EXPIRED_CODES = frozenset({99991661, 99991663, 99991664, 99991668})
_FEISHU_RATE_LIMIT_CODES = frozenset({99991400, 11232, 230020})
_FEISHU_APP_AUTH_CODES = frozenset({10003, 10014, 20001, 230006, 230027, 99991672})

_DINGTALK_TOKEN_EXPIRED_CODES = frozenset(
    {"InvalidAuthentication", "InvalidAccessToken", "MissingAccessToken"}
)
_DINGTALK_RATE_LIMIT_RE = re.compile(r"throttl|flowlimit|ratelimit|too_many", re.I)

_WECOM_TOKEN_EXPIRED_CODES = frozenset({40014, 42001})
_WECOM_RATE_LIMIT_CODES = frozenset({45009})
_WECOM_PERMANENT_CODES = frozenset({60111, 81013, 40003, 40056, 48002, 60020})
_WECOM_APP_AUTH_CODES = frozenset({40001, 40013, 40056, 41002, 41004, 42001})


@dataclass(frozen=True)
class OrgProbeResult:
    ok: bool
    error: str | None = None


def _decode_json_body(raw: bytes) -> dict[str, Any]:
    try:
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        return {}


def _retry_after(header: str | None, default: int = 30) -> int:
    if header and header.strip().isdigit():
        return max(5, min(3600, int(header.strip())))
    return default


def _sanitize_code(raw: Any) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(raw or ""))[:64]
    return cleaned or "unknown"


def _feishu_uuid(raw_uuid: str) -> str:
    if len(raw_uuid) <= 50:
        return raw_uuid
    digest = hashlib.sha256(raw_uuid.encode("utf-8")).hexdigest()
    return f"h:{digest[:48]}"


class OrgChannelDispatcher:
    """Executes outbound delivery, address verification, and token probe for mode='builtin_org'."""

    def __init__(
        self,
        *,
        public_base_url: str | None = None,
        resolver: DnsResolver | None = None,
        transport: Any = None,
    ) -> None:
        self._public_base_url = public_base_url
        self._http = PersonalPublicHttpsTransport(
            resolver=resolver,
            transport=transport,
        )
        self._token_cache: dict[str, tuple[str, float]] = {}

    def _cache_key(self, driver_id: str, config: Mapping[str, str]) -> str:
        raw = json.dumps(
            {"driver": driver_id, **dict(sorted(config.items()))},
            separators=(",", ":"),
        ).encode("utf-8")
        return hashlib.sha256(raw).hexdigest()

    def _get_cached_token(self, key: str) -> str | None:
        entry = self._token_cache.get(key)
        if entry is None:
            return None
        token, expires_at = entry
        if time.monotonic() >= expires_at:
            self._token_cache.pop(key, None)
            return None
        return token

    def _set_cached_token(self, key: str, token: str, expire_seconds: int) -> None:
        ttl = (
            expire_seconds - 300
            if expire_seconds > 300
            else max(1, expire_seconds // 2)
        )
        self._token_cache[key] = (token, time.monotonic() + ttl)

    def _invalidate_token(self, key: str) -> None:
        self._token_cache.pop(key, None)

    async def probe_credentials(
        self,
        *,
        driver_id: str,
        config: Mapping[str, str],
    ) -> OrgProbeResult:
        try:
            cleaned, _ = validate_org_config(driver_id, config)
        except OrgConfigValidationError as exc:
            return OrgProbeResult(ok=False, error=str(exc))

        cache_key = self._cache_key(driver_id, cleaned)
        self._invalidate_token(cache_key)
        try:
            token_or_err = await self._fetch_vendor_token(driver_id, cleaned)
        except PersonalTransportError as exc:
            return OrgProbeResult(ok=False, error=exc.reason)
        if isinstance(token_or_err, ChannelDeliveryOutcome):
            return OrgProbeResult(
                ok=False, error=token_or_err.reason or "vendor_auth_failed"
            )
        token, expire_sec = token_or_err
        self._set_cached_token(cache_key, token, expire_sec)
        return OrgProbeResult(ok=True)

    async def deliver(
        self,
        *,
        driver_id: str,
        config: Mapping[str, str],
        envelope: NotificationChannelEnvelope,
        address: Mapping[str, Any],
        locale: str = "zh-CN",
    ) -> ChannelDeliveryOutcome:
        msg = format_notification_message(
            envelope, locale=locale, public_base_url=self._public_base_url
        )
        return await self._dispatch(
            driver_id=driver_id,
            config=config,
            address=address,
            msg=msg,
            idempotency_id=str(envelope.delivery_id),
        )

    async def verify_address(
        self,
        *,
        driver_id: str,
        config: Mapping[str, str],
        channel_name: str,
        address: Mapping[str, Any],
        locale: str = "zh-CN",
    ) -> ChannelDeliveryOutcome:
        msg = format_verification_message(
            channel_name=channel_name,
            locale=locale,
            public_base_url=self._public_base_url,
        )
        return await self._dispatch(
            driver_id=driver_id,
            config=config,
            address=address,
            msg=msg,
            idempotency_id=f"verify:{driver_id}:{int(time.time() * 1000)}",
        )

    async def _dispatch(
        self,
        *,
        driver_id: str,
        config: Mapping[str, str],
        address: Mapping[str, Any],
        msg: FormattedPersonalMessage,
        idempotency_id: str,
    ) -> ChannelDeliveryOutcome:
        if get_org_driver_spec(driver_id) is None:
            return ChannelDeliveryOutcome(
                outcome="permanent", reason="unknown_org_driver"
            )
        try:
            cleaned, _ = validate_org_config(driver_id, config)
        except OrgConfigValidationError as exc:
            return ChannelDeliveryOutcome(
                outcome="auth_error",
                reason=f"invalid_org_config:{str(exc)[:80]}",
                retry_after_seconds=60,
            )

        try:
            if driver_id == "feishu_dm":
                return await self._send_feishu_dm(cleaned, address, msg, idempotency_id)
            if driver_id == "dingtalk_dm":
                return await self._send_dingtalk_dm(cleaned, address, msg)
            if driver_id == "wecom_dm":
                return await self._send_wecom_dm(cleaned, address, msg)
        except PersonalTransportError as exc:
            return ChannelDeliveryOutcome(
                outcome="retryable" if exc.retryable else "permanent",
                reason=exc.reason[:128],
                retry_after_seconds=30 if exc.retryable else None,
            )
        return ChannelDeliveryOutcome(
            outcome="permanent", reason="unsupported_org_driver"
        )

    async def _acquire_token(
        self,
        driver_id: str,
        config: Mapping[str, str],
        *,
        force_refresh: bool = False,
    ) -> str | ChannelDeliveryOutcome:
        cache_key = self._cache_key(driver_id, config)
        if not force_refresh:
            cached = self._get_cached_token(cache_key)
            if cached:
                return cached
        else:
            self._invalidate_token(cache_key)
        fetched = await self._fetch_vendor_token(driver_id, config)
        if isinstance(fetched, ChannelDeliveryOutcome):
            return fetched
        token, expire_sec = fetched
        self._set_cached_token(cache_key, token, expire_sec)
        return token

    async def _fetch_vendor_token(
        self, driver_id: str, config: Mapping[str, str]
    ) -> tuple[str, int] | ChannelDeliveryOutcome:
        if driver_id == "feishu_dm":
            resp = await self._http.post_json(
                "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
                {"app_id": config["app_id"], "app_secret": config["app_secret"]},
            )
            return self._parse_feishu_token_response(resp)

        if driver_id == "dingtalk_dm":
            resp = await self._http.post_json(
                "https://api.dingtalk.com/v1.0/oauth2/accessToken",
                {"appKey": config["app_key"], "appSecret": config["app_secret"]},
            )
            return self._parse_dingtalk_token_response(resp)

        if driver_id == "wecom_dm":
            qs = urlencode(
                {"corpid": config["corp_id"], "corpsecret": config["secret"]}
            )
            resp = await self._http.get_json(
                f"https://qyapi.weixin.qq.com/cgi-bin/gettoken?{qs}"
            )
            return self._parse_wecom_token_response(resp)

        return ChannelDeliveryOutcome(
            outcome="permanent", reason="unsupported_org_driver"
        )

    @staticmethod
    def _parse_feishu_token_response(
        resp: PersonalHttpResponse,
    ) -> tuple[str, int] | ChannelDeliveryOutcome:
        body = _decode_json_body(resp.body)
        code = body.get("code")
        if resp.status_code == 429 or (
            isinstance(code, int) and code in _FEISHU_RATE_LIMIT_CODES
        ):
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason="feishu_rate_limited",
                retry_after_seconds=_retry_after(resp.retry_after_header, 30),
            )
        if resp.status_code >= 500 or not body:
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason=f"feishu_token_http_{resp.status_code}",
                retry_after_seconds=30,
            )
        token = body.get("tenant_access_token")
        if code == 0 and isinstance(token, str) and token:
            expire = body.get("expire")
            return token, int(expire) if isinstance(
                expire, int
            ) and expire > 0 else 7200
        return ChannelDeliveryOutcome(
            outcome="auth_error",
            reason=f"feishu_app_auth_{code if code is not None else resp.status_code}",
            retry_after_seconds=60,
        )

    @staticmethod
    def _parse_dingtalk_token_response(
        resp: PersonalHttpResponse,
    ) -> tuple[str, int] | ChannelDeliveryOutcome:
        body = _decode_json_body(resp.body)
        code = body.get("code")
        if resp.status_code == 429 or (
            isinstance(code, str) and bool(_DINGTALK_RATE_LIMIT_RE.search(code))
        ):
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason="dingtalk_rate_limited",
                retry_after_seconds=_retry_after(resp.retry_after_header, 30),
            )
        if resp.status_code >= 500 or not body:
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason=f"dingtalk_token_http_{resp.status_code}",
                retry_after_seconds=30,
            )
        token = body.get("accessToken")
        if resp.status_code == 200 and isinstance(token, str) and token:
            expire = body.get("expireIn")
            return token, int(expire) if isinstance(
                expire, int
            ) and expire > 0 else 7200
        return ChannelDeliveryOutcome(
            outcome="auth_error",
            reason=f"dingtalk_app_auth_{_sanitize_code(code or resp.status_code)}",
            retry_after_seconds=60,
        )

    @staticmethod
    def _parse_wecom_token_response(
        resp: PersonalHttpResponse,
    ) -> tuple[str, int] | ChannelDeliveryOutcome:
        body = _decode_json_body(resp.body)
        errcode = body.get("errcode")
        if resp.status_code == 429 or (
            isinstance(errcode, int) and errcode in _WECOM_RATE_LIMIT_CODES
        ):
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason="wecom_rate_limited",
                retry_after_seconds=_retry_after(resp.retry_after_header, 30),
            )
        if resp.status_code >= 500 or not body:
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason=f"wecom_token_http_{resp.status_code}",
                retry_after_seconds=30,
            )
        token = body.get("access_token")
        if errcode == 0 and isinstance(token, str) and token:
            expire = body.get("expires_in")
            return token, int(expire) if isinstance(
                expire, int
            ) and expire > 0 else 7200
        return ChannelDeliveryOutcome(
            outcome="auth_error",
            reason=f"wecom_app_auth_{errcode if isinstance(errcode, int) else resp.status_code}",
            retry_after_seconds=60,
        )

    async def _send_feishu_dm(
        self,
        config: Mapping[str, str],
        address: Mapping[str, Any],
        msg: FormattedPersonalMessage,
        idempotency_id: str,
    ) -> ChannelDeliveryOutcome:
        open_id = str(address.get("open_id") or "").strip()
        if not open_id:
            return ChannelDeliveryOutcome(
                outcome="permanent", reason="missing_feishu_open_id"
            )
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
        card = {
            "header": {
                "title": {"tag": "plain_text", "content": msg.title[:100]},
                "template": "blue",
            },
            "elements": elements,
        }
        payload = {
            "receive_id": open_id,
            "msg_type": "interactive",
            "content": json.dumps(card, ensure_ascii=False, separators=(",", ":")),
            "uuid": _feishu_uuid(idempotency_id),
        }

        for attempt in range(2):
            token_res = await self._acquire_token(
                "feishu_dm", config, force_refresh=(attempt == 1)
            )
            if isinstance(token_res, ChannelDeliveryOutcome):
                return token_res
            resp = await self._http.post_json(
                "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id",
                payload,
                headers={"Authorization": f"Bearer {token_res}"},
            )
            body = _decode_json_body(resp.body)
            code = body.get("code")
            if resp.status_code == 429 or (
                isinstance(code, int) and code in _FEISHU_RATE_LIMIT_CODES
            ):
                return ChannelDeliveryOutcome(
                    outcome="retryable",
                    reason="feishu_rate_limited",
                    retry_after_seconds=_retry_after(resp.retry_after_header, 30),
                )
            if isinstance(code, int) and code in _FEISHU_TOKEN_EXPIRED_CODES:
                if attempt == 0:
                    continue
                self._invalidate_token(self._cache_key("feishu_dm", config))
                return ChannelDeliveryOutcome(
                    outcome="auth_error",
                    reason="feishu_token_rejected",
                    retry_after_seconds=60,
                )
            if isinstance(code, int) and code in _FEISHU_APP_AUTH_CODES:
                return ChannelDeliveryOutcome(
                    outcome="auth_error",
                    reason=f"feishu_app_permission_{code}",
                    retry_after_seconds=60,
                )
            if resp.status_code == 200 and code == 0:
                data = body.get("data")
                msg_id = (
                    str(data["message_id"])[:256]
                    if isinstance(data, dict) and data.get("message_id")
                    else None
                )
                return ChannelDeliveryOutcome(
                    outcome="delivered", provider_message_id=msg_id
                )
            if isinstance(code, int) and code in _FEISHU_PERMANENT_CODES:
                return ChannelDeliveryOutcome(
                    outcome="permanent", reason=f"feishu_code_{code}"
                )
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason=f"feishu_code_{code}"
                if isinstance(code, int)
                else f"feishu_http_{resp.status_code}",
                retry_after_seconds=30,
            )
        return ChannelDeliveryOutcome(
            outcome="auth_error", reason="feishu_token_rejected", retry_after_seconds=60
        )

    async def _send_dingtalk_dm(
        self,
        config: Mapping[str, str],
        address: Mapping[str, Any],
        msg: FormattedPersonalMessage,
    ) -> ChannelDeliveryOutcome:
        user_id = str(address.get("user_id") or "").strip()
        if not user_id:
            return ChannelDeliveryOutcome(
                outcome="permanent", reason="missing_dingtalk_user_id"
            )
        if msg.deep_link:
            msg_key = "sampleActionCard"
            msg_param = json.dumps(
                {
                    "title": msg.title[:100],
                    "text": msg.markdown,
                    "singleTitle": "前往 YOAO 查看",
                    "singleURL": msg.deep_link,
                },
                ensure_ascii=False,
                separators=(",", ":"),
            )
        else:
            msg_key = "sampleMarkdown"
            msg_param = json.dumps(
                {"title": msg.title[:100], "text": msg.markdown},
                ensure_ascii=False,
                separators=(",", ":"),
            )
        payload = {
            "robotCode": config["robot_code"],
            "userIds": [user_id],
            "msgKey": msg_key,
            "msgParam": msg_param,
        }

        for attempt in range(2):
            token_res = await self._acquire_token(
                "dingtalk_dm", config, force_refresh=(attempt == 1)
            )
            if isinstance(token_res, ChannelDeliveryOutcome):
                return token_res
            resp = await self._http.post_json(
                "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
                payload,
                headers={"x-acs-dingtalk-access-token": token_res},
            )
            body = _decode_json_body(resp.body)
            code = body.get("code")
            if resp.status_code == 429 or (
                isinstance(code, str) and bool(_DINGTALK_RATE_LIMIT_RE.search(code))
            ):
                return ChannelDeliveryOutcome(
                    outcome="retryable",
                    reason="dingtalk_rate_limited",
                    retry_after_seconds=_retry_after(resp.retry_after_header, 30),
                )
            if resp.status_code == 401 or (
                isinstance(code, str) and code in _DINGTALK_TOKEN_EXPIRED_CODES
            ):
                if attempt == 0:
                    continue
                self._invalidate_token(self._cache_key("dingtalk_dm", config))
                return ChannelDeliveryOutcome(
                    outcome="auth_error",
                    reason="dingtalk_token_rejected",
                    retry_after_seconds=60,
                )
            if resp.status_code in {408} or resp.status_code >= 500:
                return ChannelDeliveryOutcome(
                    outcome="retryable",
                    reason=f"dingtalk_code_{_sanitize_code(code)}"
                    if code
                    else f"dingtalk_http_{resp.status_code}",
                    retry_after_seconds=30,
                )
            if resp.status_code == 200 and body and not code:
                invalid_ids = body.get("invalidStaffIdList")
                if isinstance(invalid_ids, list) and user_id in invalid_ids:
                    return ChannelDeliveryOutcome(
                        outcome="permanent", reason="dingtalk_invalid_user_id"
                    )
                flow_ids = body.get("flowControlledStaffIdList")
                if isinstance(flow_ids, list) and user_id in flow_ids:
                    return ChannelDeliveryOutcome(
                        outcome="retryable",
                        reason="dingtalk_rate_limited",
                        retry_after_seconds=_retry_after(resp.retry_after_header, 30),
                    )
                qkey = body.get("processQueryKey")
                return ChannelDeliveryOutcome(
                    outcome="delivered",
                    provider_message_id=str(qkey)[:256]
                    if isinstance(qkey, str) and qkey
                    else None,
                )
            if 400 <= resp.status_code < 500:
                return ChannelDeliveryOutcome(
                    outcome="permanent",
                    reason=f"dingtalk_code_{_sanitize_code(code)}"
                    if code
                    else f"dingtalk_http_{resp.status_code}",
                )
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason=f"dingtalk_http_{resp.status_code}",
                retry_after_seconds=30,
            )
        return ChannelDeliveryOutcome(
            outcome="auth_error",
            reason="dingtalk_token_rejected",
            retry_after_seconds=60,
        )

    async def _send_wecom_dm(
        self,
        config: Mapping[str, str],
        address: Mapping[str, Any],
        msg: FormattedPersonalMessage,
    ) -> ChannelDeliveryOutcome:
        userid = str(address.get("userid") or "").strip()
        if not userid or userid.lower() == "@all":
            return ChannelDeliveryOutcome(
                outcome="permanent", reason="wecom_invalid_userid"
            )
        agent_id = int(config["agent_id"])
        if msg.deep_link:
            payload: dict[str, Any] = {
                "touser": userid,
                "msgtype": "textcard",
                "agentid": agent_id,
                "textcard": {
                    "title": msg.title[:128],
                    "description": msg.summary[:512],
                    "url": msg.deep_link,
                    "btntxt": "前往查看",
                },
                "enable_duplicate_check": 1,
                "duplicate_check_interval": 1800,
            }
        else:
            payload = {
                "touser": userid,
                "msgtype": "text",
                "agentid": agent_id,
                "text": {"content": msg.plain_text[:2048]},
                "enable_duplicate_check": 1,
                "duplicate_check_interval": 1800,
            }

        for attempt in range(2):
            token_res = await self._acquire_token(
                "wecom_dm", config, force_refresh=(attempt == 1)
            )
            if isinstance(token_res, ChannelDeliveryOutcome):
                return token_res
            resp = await self._http.post_json(
                f"https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token={quote(token_res, safe='')}",
                payload,
            )
            body = _decode_json_body(resp.body)
            errcode = body.get("errcode")
            if resp.status_code == 429 or (
                isinstance(errcode, int) and errcode in _WECOM_RATE_LIMIT_CODES
            ):
                return ChannelDeliveryOutcome(
                    outcome="retryable",
                    reason="wecom_rate_limited",
                    retry_after_seconds=_retry_after(resp.retry_after_header, 30),
                )
            if isinstance(errcode, int) and errcode in _WECOM_TOKEN_EXPIRED_CODES:
                if attempt == 0:
                    continue
                self._invalidate_token(self._cache_key("wecom_dm", config))
                return ChannelDeliveryOutcome(
                    outcome="auth_error",
                    reason="wecom_token_rejected",
                    retry_after_seconds=60,
                )
            if resp.status_code == 200 and errcode == 0:
                raw_invalid = body.get("invaliduser")
                invalid_users = (
                    raw_invalid.split("|")
                    if isinstance(raw_invalid, str) and raw_invalid
                    else []
                )
                if userid in invalid_users:
                    return ChannelDeliveryOutcome(
                        outcome="permanent", reason="wecom_invalid_userid"
                    )
                msgid = body.get("msgid")
                return ChannelDeliveryOutcome(
                    outcome="delivered",
                    provider_message_id=str(msgid)[:256]
                    if isinstance(msgid, str) and msgid
                    else None,
                )
            if isinstance(errcode, int) and errcode in _WECOM_PERMANENT_CODES:
                return ChannelDeliveryOutcome(
                    outcome="permanent", reason=f"wecom_errcode_{errcode}"
                )
            if isinstance(errcode, int) and errcode in _WECOM_APP_AUTH_CODES:
                return ChannelDeliveryOutcome(
                    outcome="auth_error",
                    reason=f"wecom_errcode_{errcode}",
                    retry_after_seconds=60,
                )
            return ChannelDeliveryOutcome(
                outcome="retryable",
                reason=f"wecom_errcode_{errcode}"
                if isinstance(errcode, int)
                else f"wecom_http_{resp.status_code}",
                retry_after_seconds=30,
            )
        return ChannelDeliveryOutcome(
            outcome="auth_error", reason="wecom_token_rejected", retry_after_seconds=60
        )
