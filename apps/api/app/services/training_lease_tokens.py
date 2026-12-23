from __future__ import annotations

import hmac
from typing import Literal

from app.core.master_key import training_lease_hmac_key, training_preview_lease_hmac_key


def issue_lease_token(
    *,
    domain: Literal["training", "preview"],
    resource_id: str,
    subject_id: str,
    claim_id: str,
    fence_token: int,
) -> str:
    key = {
        "training": training_lease_hmac_key,
        "preview": training_preview_lease_hmac_key,
    }[domain]()
    message = f"{domain}:{resource_id}:{subject_id}:{claim_id}:{fence_token}"
    signature = hmac.digest(key.encode("ascii"), message.encode("utf-8"), "sha256")
    return f"hkdf1.{signature.hex()}"
