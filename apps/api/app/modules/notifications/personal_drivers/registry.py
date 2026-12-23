"""Authoritative registry and validation rules for builtin personal notification drivers."""

from __future__ import annotations

import ipaddress
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qs, urlsplit

from ..channel_host_guard import (
    ChannelHostDenied,
    DnsResolver,
    _hard_blocked,
    _host_matches_entries,
    normalize_channel_allowlist,
    resolve_pinned_channel_ips,
)

_SENDKEY_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}$")
_DEVICE_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{6,128}$")
_APP_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{8,160}$")


class PersonalSecretValidationError(ValueError):
    """Raised when a user's personal channel address or secret violates security policy."""


@dataclass(frozen=True)
class PersonalDriverSpec:
    driver_id: str
    channel_id: str
    display_name: str
    description: str
    address_schema: dict[str, Any]
    secret_schema: dict[str, Any]
    allowed_public_hosts: tuple[str, ...]
    uses_custom_egress_allowlist: bool = False


def _optional_label_schema() -> dict[str, Any]:
    return {
        "type": "object",
        "additionalProperties": False,
        "required": [],
        "properties": {
            "label": {
                "type": "string",
                "title": "备注名称（可选）",
                "description": "仅用于区分不同接收端，不会发送给第三方平台。",
                "placeholder": "例如：我的日常提醒",
                "maxLength": 64,
            }
        },
    }


PERSONAL_DRIVER_SPECS: tuple[PersonalDriverSpec, ...] = (
    PersonalDriverSpec(
        driver_id="feishu_webhook",
        channel_id="personal_feishu_webhook",
        display_name="飞书机器人 Webhook（个人免部署）",
        description="粘贴个人飞书群自定义机器人 Webhook 地址即可接收任务、评审与导出提醒，无需部署容器。",
        address_schema=_optional_label_schema(),
        secret_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["webhook_url"],
            "properties": {
                "webhook_url": {
                    "type": "string",
                    "title": "飞书机器人 Webhook 地址",
                    "description": "仅允许 https://open.feishu.cn/open-apis/bot/v2/hook/... 官方地址。",
                    "placeholder": "https://open.feishu.cn/open-apis/bot/v2/hook/xxxxxxxx",
                    "maxLength": 512,
                },
                "sign_secret": {
                    "type": "string",
                    "title": "签名校验密钥（可选）",
                    "description": "若飞书机器人开启了「签名校验」，请填入对应密钥。",
                    "placeholder": "可选，留空则不加签",
                    "maxLength": 256,
                },
            },
        },
        allowed_public_hosts=("open.feishu.cn",),
    ),
    PersonalDriverSpec(
        driver_id="dingtalk_webhook",
        channel_id="personal_dingtalk_webhook",
        display_name="钉钉机器人 Webhook（个人免部署）",
        description="粘贴个人钉钉群自定义机器人 Webhook 与加签密钥即可接收通知，无需部署容器。",
        address_schema=_optional_label_schema(),
        secret_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["webhook_url"],
            "properties": {
                "webhook_url": {
                    "type": "string",
                    "title": "钉钉机器人 Webhook 地址",
                    "description": "仅允许 https://oapi.dingtalk.com/robot/send?access_token=... 官方地址。",
                    "placeholder": "https://oapi.dingtalk.com/robot/send?access_token=xxxxxxxx",
                    "maxLength": 512,
                },
                "sign_secret": {
                    "type": "string",
                    "title": "加签密钥（推荐）",
                    "description": "钉钉群机器人开启「加签」安全设置时必填（通常以 SEC 开头）。",
                    "placeholder": "SECxxxxxxxxxxxxxxxx",
                    "maxLength": 256,
                },
            },
        },
        allowed_public_hosts=("oapi.dingtalk.com",),
    ),
    PersonalDriverSpec(
        driver_id="wecom_webhook",
        channel_id="personal_wecom_webhook",
        display_name="企业微信群机器人（个人免部署）",
        description="粘贴企业微信群自定义机器人 Webhook 地址即可推送 Markdown 提醒，无需部署容器。",
        address_schema=_optional_label_schema(),
        secret_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["webhook_url"],
            "properties": {
                "webhook_url": {
                    "type": "string",
                    "title": "企业微信群机器人 Webhook 地址",
                    "description": "仅允许 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=... 官方地址。",
                    "placeholder": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxxxxxxx",
                    "maxLength": 512,
                }
            },
        },
        allowed_public_hosts=("qyapi.weixin.qq.com",),
    ),
    PersonalDriverSpec(
        driver_id="wxpusher",
        channel_id="personal_wxpusher",
        display_name="微信推送 · WxPusher（个人免部署）",
        description="通过合规的 WxPusher 微信服务号将提醒直达个人微信，无需企业微信后台或独立容器。",
        address_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["uid"],
            "properties": {
                "uid": {
                    "type": "string",
                    "title": "WxPusher UID",
                    "description": "微信关注您的 WxPusher 应用后获取的 UID（通常以 UID_ 开头）。",
                    "placeholder": "UID_xxxxxxxxxxxx",
                    "minLength": 4,
                    "maxLength": 128,
                }
            },
        },
        secret_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["app_token"],
            "properties": {
                "app_token": {
                    "type": "string",
                    "title": "WxPusher AppToken",
                    "description": "在 WxPusher 后台创建应用获取的 AppToken（通常以 AT_ 开头）。",
                    "placeholder": "AT_xxxxxxxxxxxx",
                    "maxLength": 160,
                }
            },
        },
        allowed_public_hosts=("wxpusher.zjiecode.com",),
    ),
    PersonalDriverSpec(
        driver_id="serverchan",
        channel_id="personal_serverchan",
        display_name="微信推送 · Server酱（个人免部署）",
        description="填写个人 Server酱 SendKey 即可将 YOAO 业务通知直达个人微信，零部署开箱即用。",
        address_schema=_optional_label_schema(),
        secret_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["sendkey"],
            "properties": {
                "sendkey": {
                    "type": "string",
                    "title": "Server酱 SendKey",
                    "description": "在 Server酱 控制台获取的 SendKey（仅允许字母、数字、下划线与连字符）。",
                    "placeholder": "SCTxxxxxxxxxxxx",
                    "maxLength": 128,
                }
            },
        },
        allowed_public_hosts=("sctapi.ftqq.com",),
    ),
    PersonalDriverSpec(
        driver_id="bark",
        channel_id="personal_bark",
        display_name="Bark iOS 推送（个人免部署）",
        description="使用官方 api.day.app 或自建公网 HTTPS Bark 服务向 iPhone/iPad 发送原生推送。",
        address_schema={
            "type": "object",
            "additionalProperties": False,
            "required": [],
            "properties": {
                "server_url": {
                    "type": "string",
                    "title": "自建 Bark 公网根地址（可选）",
                    "description": "留空默认使用 https://api.day.app；自建域名须为公网 HTTPS（拒绝私网、回环和重定向）。",
                    "placeholder": "https://api.day.app",
                    "maxLength": 255,
                }
            },
        },
        secret_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["device_key"],
            "properties": {
                "device_key": {
                    "type": "string",
                    "title": "Bark Device Key",
                    "description": "在 iOS Bark App 首页复制的设备 Key（无需填写完整 URL）。",
                    "placeholder": "输入 Bark Device Key",
                    "maxLength": 128,
                }
            },
        },
        allowed_public_hosts=("api.day.app",),
        uses_custom_egress_allowlist=True,
    ),
    PersonalDriverSpec(
        driver_id="slack_webhook",
        channel_id="personal_slack_webhook",
        display_name="Slack Incoming Webhook（个人免部署）",
        description="绑定个人 Slack Incoming Webhook 地址即可将提醒投递至指定 Slack 频道或私聊。",
        address_schema=_optional_label_schema(),
        secret_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["webhook_url"],
            "properties": {
                "webhook_url": {
                    "type": "string",
                    "title": "Slack Webhook URL",
                    "description": "仅允许 https://hooks.slack.com/services/... 官方地址。",
                    "placeholder": "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXX",
                    "maxLength": 512,
                }
            },
        },
        allowed_public_hosts=("hooks.slack.com",),
    ),
    PersonalDriverSpec(
        driver_id="generic_webhook",
        channel_id="personal_generic_webhook",
        display_name="自定义 HTTPS Webhook（个人免部署）",
        description="向公网 HTTPS 端点发送可选 HMAC-SHA256 签名的标准 JSON 通知（兼容 ntfy、Gotify、自建中继等）。",
        address_schema=_optional_label_schema(),
        secret_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["webhook_url"],
            "properties": {
                "webhook_url": {
                    "type": "string",
                    "title": "公网 HTTPS Webhook 地址",
                    "description": "必须为公网 https:// 地址（拒绝私网、回环、云元数据和重定向，无需人工域名名单）。",
                    "placeholder": "https://hooks.example.com/yoao",
                    "maxLength": 512,
                },
                "sign_secret": {
                    "type": "string",
                    "title": "HMAC-SHA256 签名密钥（可选）",
                    "description": "配置后请求头将附带 X-YOAO-Timestamp 与 X-YOAO-Signature 供接收端验签。",
                    "placeholder": "可选，建议至少 16 位随机字符",
                    "maxLength": 256,
                },
            },
        },
        allowed_public_hosts=(),
        uses_custom_egress_allowlist=True,
    ),
)

_SPECS_BY_DRIVER: dict[str, PersonalDriverSpec] = {
    spec.driver_id: spec for spec in PERSONAL_DRIVER_SPECS
}
_SPECS_BY_CHANNEL: dict[str, PersonalDriverSpec] = {
    spec.channel_id: spec for spec in PERSONAL_DRIVER_SPECS
}


def get_personal_driver_spec(driver_id: str | None) -> PersonalDriverSpec | None:
    if not driver_id:
        return None
    return _SPECS_BY_DRIVER.get(driver_id)


def get_personal_driver_spec_by_channel_id(
    channel_id: str | None,
) -> PersonalDriverSpec | None:
    if not channel_id:
        return None
    return _SPECS_BY_CHANNEL.get(channel_id)


def _validate_https_url(
    raw_url: str,
    *,
    allowed_hosts: Sequence[str] | None = None,
    allow_query: bool = False,
    required_path_prefix: str | None = None,
    required_exact_path: str | None = None,
    required_query_param: str | None = None,
    check_dns: bool = False,
    resolver: DnsResolver | None = None,
) -> str:
    url = raw_url.strip()
    if not url or len(url) > 512:
        raise PersonalSecretValidationError("Webhook 地址不能为空且不能超过 512 个字符")
    if any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in url):
        raise PersonalSecretValidationError("URL 包含非法空白或控制字符")
    try:
        parsed = urlsplit(url)
        hostname = (parsed.hostname or "").lower().rstrip(".")
        port = parsed.port
    except ValueError as exc:
        raise PersonalSecretValidationError("URL 格式无效") from exc

    if parsed.scheme != "https":
        raise PersonalSecretValidationError(
            "个人免部署通道仅允许 https:// 加密公网地址"
        )
    if not hostname or parsed.username is not None or parsed.password is not None:
        raise PersonalSecretValidationError("URL 缺少有效主机名或包含不允许的凭据段")
    if parsed.fragment or "#" in url:
        raise PersonalSecretValidationError("URL 不能包含 # 锚点片段")
    if not allow_query and (parsed.query or "?" in url):
        raise PersonalSecretValidationError("该地址不允许附加查询参数")
    if port is not None and port != 443:
        raise PersonalSecretValidationError("个人免部署通道仅允许默认 HTTPS 443 端口")
    if hostname == "localhost" or hostname.endswith(".localhost"):
        raise PersonalSecretValidationError("禁止指向 localhost 或回环地址")
    is_ip = False
    try:
        ip = ipaddress.ip_address(hostname)
        is_ip = True
        if _hard_blocked(ip):
            raise PersonalSecretValidationError("禁止指向私网、回环或非公网 IP 地址")
    except ValueError:
        pass
    if not is_ip and "." not in hostname:
        raise PersonalSecretValidationError("禁止指向单段内网主机名，请填写公网域名")

    if allowed_hosts is not None:
        normalized_hosts = normalize_channel_allowlist(allowed_hosts)
        if not normalized_hosts or not _host_matches_entries(
            hostname, normalized_hosts
        ):
            raise PersonalSecretValidationError(
                f"目标主机 {hostname} 不在允许的官方公网域名范围内"
            )
    elif check_dns:
        try:
            resolve_pinned_channel_ips(
                hostname,
                allow_insecure_http_hosts=(),
                host_allowlist=(),
                resolver=resolver,
            )
        except ChannelHostDenied as exc:
            raise PersonalSecretValidationError(
                f"目标主机 {hostname} 无法解析为公网地址：{exc}"
            ) from exc

    if required_exact_path is not None and parsed.path != required_exact_path:
        raise PersonalSecretValidationError(f"URL 路径必须为 {required_exact_path}")
    if required_path_prefix is not None and (
        not parsed.path.startswith(required_path_prefix)
        or len(parsed.path) <= len(required_path_prefix)
    ):
        raise PersonalSecretValidationError(
            f"URL 路径必须以 {required_path_prefix} 开头并包含有效路径标识"
        )
    if required_query_param is not None:
        qs = parse_qs(parsed.query, keep_blank_values=False)
        vals = qs.get(required_query_param) or []
        if not vals or not vals[0].strip():
            raise PersonalSecretValidationError(
                f"URL 必须包含非空的 {required_query_param} 查询参数"
            )
    return url


def _mask_token_tail(raw: str, *, prefix_chars: int = 0) -> str:
    cleaned = raw.strip()
    if len(cleaned) <= 6:
        return "****"
    tail = cleaned[-4:]
    if prefix_chars > 0 and len(cleaned) > prefix_chars + 4:
        return f"{cleaned[:prefix_chars]}****{tail}"
    return f"****{tail}"


def mask_personal_secret_hint(driver_id: str, secrets: Mapping[str, str]) -> str:
    if driver_id in {
        "feishu_webhook",
        "dingtalk_webhook",
        "wecom_webhook",
        "slack_webhook",
        "generic_webhook",
    }:
        url = (secrets.get("webhook_url") or "").strip()
        host = (urlsplit(url).hostname or "webhook").lower()
        tail = url[-4:] if len(url) >= 4 else "****"
        signed = " · 已加签" if (secrets.get("sign_secret") or "").strip() else ""
        return f"https://{host}/...{tail}{signed}"[:128]
    if driver_id == "wxpusher":
        return (
            f"AppToken {_mask_token_tail(secrets.get('app_token', ''), prefix_chars=3)}"
        )
    if driver_id == "serverchan":
        return f"SendKey {_mask_token_tail(secrets.get('sendkey', ''), prefix_chars=3)}"
    if driver_id == "bark":
        return f"DeviceKey {_mask_token_tail(secrets.get('device_key', ''))}"
    return "已加密保存"


def validate_personal_binding_inputs(
    driver_id: str,
    *,
    address: Mapping[str, Any],
    secrets: Mapping[str, Any] | None,
    existing_has_secret: bool,
    custom_egress_allowlist: Sequence[str] = (),
    check_dns: bool = False,
    resolver: DnsResolver | None = None,
) -> tuple[dict[str, str] | None, str | None]:
    _ = custom_egress_allowlist
    spec = get_personal_driver_spec(driver_id)
    if spec is None:
        raise PersonalSecretValidationError(f"不支持的个人通知驱动: {driver_id}")

    if driver_id == "bark":
        raw_server = address.get("server_url")
        if isinstance(raw_server, str) and raw_server.strip():
            _validate_https_url(
                raw_server.strip().rstrip("/"),
                allowed_hosts=None,
                allow_query=False,
                check_dns=check_dns,
                resolver=resolver,
            )

    if secrets is None or len(secrets) == 0:
        if not existing_has_secret:
            raise PersonalSecretValidationError("首次绑定该个人通道时必须填写凭据信息")
        return None, None

    allowed_keys = set(spec.secret_schema.get("properties", {}).keys())
    extra_keys = set(secrets.keys()) - allowed_keys
    if extra_keys:
        raise PersonalSecretValidationError(
            f"包含未声明的凭据字段: {', '.join(sorted(extra_keys))}"
        )

    cleaned: dict[str, str] = {}
    for key, raw_val in secrets.items():
        if raw_val is None:
            continue
        if not isinstance(raw_val, str):
            raise PersonalSecretValidationError(f"凭据字段 {key} 必须为字符串")
        val = raw_val.strip()
        if not val:
            continue
        if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in val):
            raise PersonalSecretValidationError(f"凭据字段 {key} 包含非法控制字符")
        max_len = int(spec.secret_schema["properties"][key].get("maxLength", 512))
        if len(val) > max_len:
            raise PersonalSecretValidationError(f"凭据字段 {key} 超过最大长度限制")
        cleaned[key] = val

    if not cleaned:
        if not existing_has_secret:
            raise PersonalSecretValidationError("首次绑定该个人通道时必须填写凭据信息")
        return None, None

    for req_key in spec.secret_schema.get("required", []):
        if req_key not in cleaned:
            raise PersonalSecretValidationError(f"缺少必填凭据字段: {req_key}")

    if driver_id == "feishu_webhook":
        cleaned["webhook_url"] = _validate_https_url(
            cleaned["webhook_url"],
            allowed_hosts=spec.allowed_public_hosts,
            allow_query=False,
            required_path_prefix="/open-apis/bot/v2/hook/",
        )
    elif driver_id == "dingtalk_webhook":
        cleaned["webhook_url"] = _validate_https_url(
            cleaned["webhook_url"],
            allowed_hosts=spec.allowed_public_hosts,
            allow_query=True,
            required_exact_path="/robot/send",
            required_query_param="access_token",
        )
    elif driver_id == "wecom_webhook":
        cleaned["webhook_url"] = _validate_https_url(
            cleaned["webhook_url"],
            allowed_hosts=spec.allowed_public_hosts,
            allow_query=True,
            required_exact_path="/cgi-bin/webhook/send",
            required_query_param="key",
        )
    elif driver_id == "wxpusher":
        if not _APP_TOKEN_RE.fullmatch(cleaned["app_token"]):
            raise PersonalSecretValidationError("WxPusher AppToken 格式无效")
    elif driver_id == "serverchan":
        if not _SENDKEY_RE.fullmatch(cleaned["sendkey"]):
            raise PersonalSecretValidationError("Server酱 SendKey 格式无效")
    elif driver_id == "bark":
        if not _DEVICE_KEY_RE.fullmatch(cleaned["device_key"]):
            raise PersonalSecretValidationError("Bark Device Key 格式无效")
    elif driver_id == "slack_webhook":
        cleaned["webhook_url"] = _validate_https_url(
            cleaned["webhook_url"],
            allowed_hosts=spec.allowed_public_hosts,
            allow_query=False,
            required_path_prefix="/services/",
        )
    elif driver_id == "generic_webhook":
        cleaned["webhook_url"] = _validate_https_url(
            cleaned["webhook_url"],
            allowed_hosts=None,
            allow_query=True,
            check_dns=check_dns,
            resolver=resolver,
        )

    return cleaned, mask_personal_secret_hint(driver_id, cleaned)
