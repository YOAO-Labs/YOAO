"""Shared JSON wire helpers for internal module contracts."""

from __future__ import annotations

import json
from typing import Any

from pydantic import BaseModel


def _reject_constant(value: str) -> Any:
    raise ValueError(f"Non-standard JSON constant is not allowed: {value}")


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate JSON object key: {key}")
        result[key] = value
    return result


def _json_bytes(value: BaseModel) -> bytes:
    return json.dumps(
        value.model_dump(mode="json", by_alias=True),
        allow_nan=False,
        separators=(",", ":"),
    ).encode("utf-8")
