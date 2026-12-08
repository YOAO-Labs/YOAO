"""JSON encoding helper for Jobs progress payloads."""

from __future__ import annotations

import json


def encode_jobs_json(value) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False)
