"""Wire contract and shallow codec for immediate Notifications publication."""

from __future__ import annotations

from datetime import datetime
import json
import re
from typing import Any, Literal
import uuid

from pydantic import BaseModel, ConfigDict, Field, StrictBool


IMMEDIATE_PUBLICATION_PROTOCOL = "aap-notifications-immediate-publication/v1"
_UUID_PATTERN = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
    r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
_DATE_TIME_PATTERN = re.compile(
    r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T"
    r"([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]+)?"
    r"(Z|([+-])([01][0-9]|2[0-3]):([0-5][0-9]))$"
)
_EVENT_FIELDS = {"id", "type", "target_type", "target_id", "payload", "created_at"}
_AUTHORIZATION_FIELDS = {
    "restricted",
    "project_id",
    "export_required",
    "member",
    "reviewer",
    "owner",
    "super_admin",
}


class _ClosedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class PublicationAuthorization(_ClosedModel):
    """Accepted caller snapshot for the existing notification scope policy."""

    restricted: StrictBool
    project_id: uuid.UUID | None
    export_required: StrictBool
    member: StrictBool
    reviewer: StrictBool
    owner: StrictBool
    super_admin: StrictBool


class ImmediatePublicationRequest(_ClosedModel):
    protocol: Literal[IMMEDIATE_PUBLICATION_PROTOCOL] = Field(alias="schema")
    user_id: uuid.UUID
    message: Any
    authorization: PublicationAuthorization | None


class ImmediatePublicationReply(_ClosedModel):
    protocol: Literal[IMMEDIATE_PUBLICATION_PROTOCOL] = Field(alias="schema")
    published: StrictBool


class ImmediatePublicationUnavailable(RuntimeError):
    """The immediate publication boundary returned an invalid or failed result."""

    def __init__(self) -> None:
        super().__init__("Immediate notification publication unavailable")


def publication_allowed(authorization: PublicationAuthorization) -> bool:
    """Apply the existing membership/export/owner/super-admin policy to evidence."""

    if not isinstance(authorization, PublicationAuthorization):
        raise TypeError("authorization must be a PublicationAuthorization")
    if not authorization.restricted:
        return True
    if authorization.project_id is None:
        return authorization.super_admin and not authorization.export_required
    if authorization.export_required:
        return (
            authorization.reviewer or authorization.owner or authorization.super_admin
        )
    return authorization.member or authorization.owner or authorization.super_admin


def _object(value: Any) -> dict[str, Any]:
    if isinstance(value, (str, bytes, bytearray)):
        value = json.loads(value)
    if type(value) is not dict:
        raise ValueError("request must be an object")
    return value


def _validate_message(message: Any, *, is_sync: bool) -> None:
    """Validate the selected wire shape without traversing nested JSON values."""

    if type(message) is not dict:
        raise ValueError("message must be an object")
    message_type = message.get("type")
    if type(message_type) is not str:
        raise ValueError("message type must be a string")
    if is_sync:
        if message_type != "notifications.sync":
            raise ValueError("sync messages must use the sync type")
        if (
            "reason" in message
            and message["reason"] is not None
            and type(message["reason"]) is not str
        ):
            raise ValueError("sync reason must be a string or null")
        return

    if set(message) != _EVENT_FIELDS:
        raise ValueError("event fields are invalid")
    for name in ("id", "target_id"):
        value = message[name]
        if type(value) is not str or _UUID_PATTERN.fullmatch(value) is None:
            raise ValueError("event identifiers must be UUID strings")
    if len(message_type) > 60:
        raise ValueError("event type is too long")
    target_type = message["target_type"]
    if type(target_type) is not str or len(target_type) > 30:
        raise ValueError("event target type is invalid")
    created_at = message["created_at"]
    if type(created_at) is not str or _DATE_TIME_PATTERN.fullmatch(created_at) is None:
        raise ValueError("event timestamp is invalid")
    try:
        datetime.fromisoformat(created_at.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError("event timestamp is invalid") from None


def _request_object(request: ImmediatePublicationRequest) -> dict[str, Any]:
    if not isinstance(request, ImmediatePublicationRequest):
        raise TypeError("request must be an ImmediatePublicationRequest")
    _validate_message(request.message, is_sync=request.authorization is None)
    authorization = request.authorization
    return {
        "schema": request.protocol,
        "user_id": str(request.user_id),
        "message": request.message,
        "authorization": (
            None
            if authorization is None
            else {
                "restricted": authorization.restricted,
                "project_id": (
                    None
                    if authorization.project_id is None
                    else str(authorization.project_id)
                ),
                "export_required": authorization.export_required,
                "member": authorization.member,
                "reviewer": authorization.reviewer,
                "owner": authorization.owner,
                "super_admin": authorization.super_admin,
            }
        ),
    }


def encode_publication_request(request: ImmediatePublicationRequest) -> bytes:
    """Serialize with stdlib JSON without Pydantic's recursive message encoder."""

    try:
        return json.dumps(_request_object(request)).encode("utf-8")
    except Exception:
        raise ImmediatePublicationUnavailable() from None


def decode_publication_reply(value: Any) -> ImmediatePublicationReply:
    try:
        raw = _object(value)
        if set(raw) != {"schema", "published"}:
            raise ValueError("reply fields are invalid")
        if raw["schema"] != IMMEDIATE_PUBLICATION_PROTOCOL:
            raise ValueError("reply schema is invalid")
        if type(raw["published"]) is not bool:
            raise ValueError("published must be a boolean")
        return ImmediatePublicationReply(
            schema=IMMEDIATE_PUBLICATION_PROTOCOL,
            published=raw["published"],
        )
    except Exception:
        raise ImmediatePublicationUnavailable() from None
