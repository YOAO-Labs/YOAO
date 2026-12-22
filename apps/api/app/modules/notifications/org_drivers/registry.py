"""Registry, schemas, and credential validation for built-in organization notification drivers."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any


class OrgConfigValidationError(ValueError):
    """Organization vendor credentials failed validation."""


@dataclass(frozen=True)
class OrgDriverSpec:
    driver_id: str
    channel_id: str
    display_name: str
    vendor_api_base: str
    config_schema: dict[str, Any]
    required_fields: tuple[str, ...]
    secret_fields: frozenset[str]


ORG_DRIVER_SPECS: tuple[OrgDriverSpec, ...] = (
    OrgDriverSpec(
        driver_id="feishu_dm",
        channel_id="feishu_dm",
        display_name="飞书私信（组织内置）",
        vendor_api_base="https://open.feishu.cn",
        required_fields=("app_id", "app_secret"),
        secret_fields=frozenset({"app_secret"}),
        config_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["app_id", "app_secret"],
            "properties": {
                "app_id": {
                    "type": "string",
                    "title": "App ID",
                    "description": "飞书开放平台自建应用的 App ID（通常以 cli_ 开头）。",
                    "placeholder": "cli_xxxxxxxxxxxxxxxx",
                    "secret": False,
                    "minLength": 4,
                    "maxLength": 128,
                },
                "app_secret": {
                    "type": "string",
                    "title": "App Secret",
                    "description": "飞书开放平台自建应用的 App Secret，平台加密保存。",
                    "placeholder": "输入 App Secret",
                    "secret": True,
                    "minLength": 8,
                    "maxLength": 256,
                },
            },
        },
    ),
    OrgDriverSpec(
        driver_id="dingtalk_dm",
        channel_id="dingtalk_dm",
        display_name="钉钉企业通知（组织内置）",
        vendor_api_base="https://api.dingtalk.com",
        required_fields=("app_key", "app_secret", "robot_code"),
        secret_fields=frozenset({"app_secret"}),
        config_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["app_key", "app_secret", "robot_code"],
            "properties": {
                "app_key": {
                    "type": "string",
                    "title": "AppKey",
                    "description": "钉钉开放平台企业内部应用的 AppKey（Client ID）。",
                    "placeholder": "dingxxxxxxxxxxxx",
                    "secret": False,
                    "minLength": 4,
                    "maxLength": 128,
                },
                "app_secret": {
                    "type": "string",
                    "title": "AppSecret",
                    "description": "钉钉开放平台企业内部应用的 AppSecret（Client Secret），平台加密保存。",
                    "placeholder": "输入 AppSecret",
                    "secret": True,
                    "minLength": 8,
                    "maxLength": 256,
                },
                "robot_code": {
                    "type": "string",
                    "title": "RobotCode",
                    "description": "钉钉应用机器人编码，用于向成员单聊推送卡片消息。",
                    "placeholder": "dingxxxxxxxxxxxx",
                    "secret": False,
                    "minLength": 4,
                    "maxLength": 128,
                },
            },
        },
    ),
    OrgDriverSpec(
        driver_id="wecom_dm",
        channel_id="wecom_dm",
        display_name="企业微信应用通知（组织内置）",
        vendor_api_base="https://qyapi.weixin.qq.com",
        required_fields=("corp_id", "agent_id", "secret"),
        secret_fields=frozenset({"secret"}),
        config_schema={
            "type": "object",
            "additionalProperties": False,
            "required": ["corp_id", "agent_id", "secret"],
            "properties": {
                "corp_id": {
                    "type": "string",
                    "title": "CorpID",
                    "description": "企业微信管理后台「我的企业」中的企业 ID。",
                    "placeholder": "wwxxxxxxxxxxxxxxxx",
                    "secret": False,
                    "minLength": 4,
                    "maxLength": 128,
                },
                "agent_id": {
                    "type": "string",
                    "title": "AgentId",
                    "description": "企业微信自建应用的 AgentId（正整数）。",
                    "placeholder": "1000002",
                    "secret": False,
                    "minLength": 1,
                    "maxLength": 32,
                },
                "secret": {
                    "type": "string",
                    "title": "Secret",
                    "description": "企业微信自建应用的 Secret，平台加密保存。",
                    "placeholder": "输入应用 Secret",
                    "secret": True,
                    "minLength": 8,
                    "maxLength": 256,
                },
            },
        },
    ),
)

_SPECS_BY_DRIVER: dict[str, OrgDriverSpec] = {
    spec.driver_id: spec for spec in ORG_DRIVER_SPECS
}


def get_org_driver_spec(driver_id: str | None) -> OrgDriverSpec | None:
    if not driver_id:
        return None
    return _SPECS_BY_DRIVER.get(driver_id)


def _mask_identifier(value: str) -> str:
    cleaned = value.strip()
    if len(cleaned) <= 6:
        return "****"
    return f"{cleaned[:4]}****{cleaned[-4:]}"


def mask_org_config_hint(driver_id: str, config: Mapping[str, str]) -> str:
    if driver_id == "feishu_dm":
        return f"App ID: {_mask_identifier(config.get('app_id', ''))}"
    if driver_id == "dingtalk_dm":
        return (
            f"AppKey: {_mask_identifier(config.get('app_key', ''))} · "
            f"Robot: {_mask_identifier(config.get('robot_code', ''))}"
        )
    if driver_id == "wecom_dm":
        return (
            f"CorpID: {_mask_identifier(config.get('corp_id', ''))} · "
            f"AgentId: {config.get('agent_id', '').strip()}"
        )
    return "已配置组织凭据"


def validate_org_config(
    driver_id: str,
    config: Mapping[str, Any],
) -> tuple[dict[str, str], str]:
    spec = get_org_driver_spec(driver_id)
    if spec is None:
        raise OrgConfigValidationError(f"不支持的组织通知驱动：{driver_id}")
    if not isinstance(config, Mapping):
        raise OrgConfigValidationError("组织通知凭据必须为对象")

    allowed = set(spec.required_fields)
    unknown = sorted(set(config.keys()) - allowed)
    if unknown:
        raise OrgConfigValidationError(f"包含未声明的配置字段：{', '.join(unknown)}")

    props = spec.config_schema["properties"]
    cleaned: dict[str, str] = {}
    for field in spec.required_fields:
        raw = config.get(field)
        if not isinstance(raw, str) and not (
            field == "agent_id" and isinstance(raw, int) and not isinstance(raw, bool)
        ):
            raise OrgConfigValidationError(f"缺少必填配置字段：{props[field]['title']}")
        val = str(raw).strip()
        min_len = int(props[field].get("minLength", 1))
        max_len = int(props[field].get("maxLength", 256))
        if len(val) < min_len or len(val) > max_len:
            raise OrgConfigValidationError(
                f"{props[field]['title']} 长度必须在 {min_len}..{max_len} 个字符之间"
            )
        if any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in val):
            raise OrgConfigValidationError(
                f"{props[field]['title']} 不能包含空白或控制字符"
            )
        if driver_id == "wecom_dm" and field == "agent_id":
            if not val.isdigit() or int(val) <= 0:
                raise OrgConfigValidationError("企业微信 AgentId 必须为正整数")
        cleaned[field] = val

    return cleaned, mask_org_config_hint(driver_id, cleaned)
