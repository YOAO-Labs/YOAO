"""Pure validators for stable physical GPU/MIG resource identities."""

from __future__ import annotations

import re


from typing import Literal

_GPU_UUID_RE = re.compile(r"^GPU-[A-Za-z0-9][A-Za-z0-9-]*$")
_MIG_UUID_RE = re.compile(
    r"^MIG-(?:GPU-)?[A-Za-z0-9][A-Za-z0-9._:-]*(?:/[0-9]+/[0-9]+)?$"
)
_INDEX_TOKEN_RE = re.compile(r"^index:(?:0|[1-9][0-9]*)$")
_MPS_TOKEN_RE = re.compile(r"^mps[:\-](?:0|[1-9][0-9]*)$")

PhysicalDeviceKind = Literal["cuda", "mig", "mps", "index"]


def validate_physical_device_token(value: str) -> str:
    """Accept GPU UUID, MIG UUID, Apple Silicon MPS token, or explicit index."""

    if not (
        _GPU_UUID_RE.fullmatch(value)
        or _MIG_UUID_RE.fullmatch(value)
        or _MPS_TOKEN_RE.fullmatch(value)
        or _INDEX_TOKEN_RE.fullmatch(value)
    ):
        raise ValueError(
            "physical_device_token 必须是 GPU UUID、MIG UUID、mps:<非负整数> 或 index:<非负整数>"
        )
    return value


def physical_device_kind(value: str) -> PhysicalDeviceKind:
    """Classify a validated physical device token or ``domain/token`` resource ID."""

    token = value.partition("/")[2] if "/" in value else value
    validate_physical_device_token(token)
    if _GPU_UUID_RE.fullmatch(token):
        return "cuda"
    if _MIG_UUID_RE.fullmatch(token):
        return "mig"
    if _MPS_TOKEN_RE.fullmatch(token):
        return "mps"
    return "index"


def canonical_physical_device_id(value: str) -> str:
    """Normalize ``mps-0`` and ``mps:0`` to one canonical physical identity."""

    validate_gpu_resource_id(value)
    domain, _, token = value.partition("/")
    if _MPS_TOKEN_RE.fullmatch(token):
        index = token[4:]
        return f"{domain}/mps:{index}"
    return f"{domain}/{token}"


def validate_gpu_resource_id(value: str) -> str:
    """Validate ``<resource_domain>/<physical_device_token>`` without guessing."""

    if value != value.strip() or any(ch.isspace() for ch in value):
        raise ValueError("gpu_resource_id 不得包含空白")
    if "," in value:
        raise ValueError("gpu_resource_id 只能引用单一资源，不得包含逗号")
    domain, separator, token = value.partition("/")
    if not separator or not domain or not token:
        raise ValueError(
            "gpu_resource_id 必须为 <resource_domain>/<physical_device_token>"
        )
    if "/" in domain:
        raise ValueError("resource_domain 不得包含 /")
    validate_physical_device_token(token)
    return value
