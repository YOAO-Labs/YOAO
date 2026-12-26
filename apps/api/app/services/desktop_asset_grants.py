from __future__ import annotations

import base64
from dataclasses import dataclass
import hashlib
import hmac
import json
import re
import secrets
import time
from typing import Callable, Literal
from urllib.parse import urlencode

DesktopAssetResourceKind = Literal[
    "original",
    "point_cloud_lod_manifest",
    "point_cloud_lod_node",
    "image_pyramid_tile",
    "tiff_range",
]

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_ROOT_HANDLE_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")
_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$")
_WINDOWS_DRIVE_RE = re.compile(r"^[a-zA-Z]:")
_FORBIDDEN_CREDENTIAL_RE = re.compile(
    r"(s3://|aws_access_key_id|aws_secret_access_key|s3_secret_key|x-amz-signature|bearer\s+)",
    re.IGNORECASE,
)

DEFAULT_PERMIT_TTL_SECONDS = 60
MAX_PERMIT_TTL_SECONDS = 300


class DesktopAssetPermitError(ValueError):
    def __init__(self, code: str, message: str, status_code: int = 403) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code


@dataclass(frozen=True, slots=True)
class NodeByteRange:
    start: int
    end: int
    node_id: str
    node_sha256: str


@dataclass(frozen=True, slots=True)
class DesktopAssetPermitClaims:
    permit_id: str
    resource_kind: DesktopAssetResourceKind
    account_id: str
    session_id: str
    root_handle: str
    grant_revision: int
    content_id: str
    sha256: str
    size_bytes: int
    issued_at: int
    expires_at: int
    task_id: str | None = None
    asset_id: str | None = None
    owner_kind: str | None = None
    source_content_id: str | None = None
    source_sha256: str | None = None
    node_range: NodeByteRange | None = None
    generation: int | None = None
    tile_coord: tuple[int, int, int] | None = None
    is_overview: bool = False
    version_token: str | None = None


@dataclass(frozen=True, slots=True)
class IssuedDesktopAssetPermit:
    permit_id: str
    token: str
    claims: DesktopAssetPermitClaims
    asset_url: str


@dataclass(frozen=True, slots=True)
class DesktopAssetTelemetrySnapshot:
    direct_bytes_delivered: int
    api_media_proxy_bytes: int
    requests_served: int
    requests_rejected: int


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(encoded: str) -> bytes:
    padding = "=" * (-len(encoded) % 4)
    return base64.urlsafe_b64decode(encoded + padding)


def _assert_no_raw_path_or_secret(field: str, value: str) -> None:
    if (
        "/" in value
        or "\\" in value
        or ".." in value
        or "\x00" in value
        or _WINDOWS_DRIVE_RE.match(value)
        or _FORBIDDEN_CREDENTIAL_RE.search(value)
    ):
        raise DesktopAssetPermitError(
            "forbidden_permit_value",
            f"Field {field} must not contain raw disk paths or credentials",
            status_code=400,
        )


def _validate_identifier(field: str, value: str) -> str:
    if not isinstance(value, str) or not value or not _ID_RE.match(value):
        raise DesktopAssetPermitError(
            "invalid_permit_field",
            f"Invalid identifier for {field}",
            status_code=400,
        )
    _assert_no_raw_path_or_secret(field, value)
    return value


def _validate_sha256(field: str, value: str) -> str:
    if not isinstance(value, str) or not _SHA256_RE.match(value):
        raise DesktopAssetPermitError(
            "invalid_permit_field",
            f"Invalid SHA-256 digest for {field}",
            status_code=400,
        )
    return value


def _validate_root_handle(value: str) -> str:
    if not isinstance(value, str) or not _ROOT_HANDLE_RE.match(value):
        raise DesktopAssetPermitError(
            "invalid_root_handle",
            "Invalid root_handle format",
            status_code=400,
        )
    _assert_no_raw_path_or_secret("root_handle", value)
    return value


def _build_controlled_asset_url(
    host: str,
    claims: DesktopAssetPermitClaims,
) -> str:
    base = f"yoao-asset://{host}"
    if claims.resource_kind == "original":
        query = urlencode(
            {
                "content_id": claims.content_id,
                "sha256": claims.sha256,
                "permit": claims.permit_id,
            }
        )
        return f"{base}/originals/{claims.content_id}?{query}"
    if claims.resource_kind == "point_cloud_lod_manifest":
        query = urlencode(
            {
                "source_content_id": claims.source_content_id or claims.content_id,
                "source_sha256": claims.source_sha256 or claims.sha256,
                "permit": claims.permit_id,
            }
        )
        return f"{base}/tasks/{claims.task_id}/point-cloud/lod?{query}"
    if claims.resource_kind == "point_cloud_lod_node":
        query = urlencode(
            {
                "source_content_id": claims.source_content_id or claims.content_id,
                "source_sha256": claims.source_sha256 or claims.sha256,
                "permit": claims.permit_id,
            }
        )
        return f"{base}/tasks/{claims.task_id}/point-cloud/lod/chunks/{claims.sha256}?{query}"
    if claims.resource_kind == "image_pyramid_tile":
        query = urlencode({"permit": claims.permit_id})
        if claims.is_overview:
            return (
                f"{base}/tasks/{claims.task_id}/image-pyramid/generations/"
                f"{claims.generation}/overview?{query}"
            )
        level, x, y = claims.tile_coord or (0, 0, 0)
        return (
            f"{base}/tasks/{claims.task_id}/image-pyramid/generations/"
            f"{claims.generation}/tiles/{level}/{x}/{y}?{query}"
        )
    query = urlencode({"permit": claims.permit_id})
    return f"{base}/tiff/{claims.content_id}?{query}"


class DesktopAssetPermitService:
    def __init__(
        self,
        signing_secret: str | bytes,
        *,
        host: str = "local",
        now: Callable[[], float] = time.time,
    ) -> None:
        secret_bytes = (
            signing_secret.encode("utf-8")
            if isinstance(signing_secret, str)
            else bytes(signing_secret)
        )
        if len(secret_bytes) < 16:
            raise ValueError("signing_secret must be at least 16 bytes")
        self._secret = secret_bytes
        self._host = host.lower()
        self._now = now
        self._active_root_revisions: dict[str, int] = {}
        self._revoked_permits: set[str] = set()
        self._revoked_sessions: set[str] = set()
        self._direct_bytes_delivered = 0
        self._requests_served = 0
        self._requests_rejected = 0

    def set_active_root_revision(self, root_handle: str, grant_revision: int) -> None:
        valid_handle = _validate_root_handle(root_handle)
        if not isinstance(grant_revision, int) or grant_revision < 1:
            raise DesktopAssetPermitError(
                "invalid_grant_revision",
                "grant_revision must be a positive integer",
                status_code=400,
            )
        self._active_root_revisions[valid_handle] = grant_revision

    def revoke_root_handle(self, root_handle: str) -> None:
        valid_handle = _validate_root_handle(root_handle)
        self._active_root_revisions.pop(valid_handle, None)

    def revoke_session(self, session_id: str) -> None:
        valid_session = _validate_identifier("session_id", session_id)
        self._revoked_sessions.add(valid_session)

    def revoke_permit(self, permit_id: str) -> None:
        valid_permit = _validate_identifier("permit_id", permit_id)
        self._revoked_permits.add(valid_permit)

    def record_direct_delivery(self, bytes_delivered: int) -> None:
        if not isinstance(bytes_delivered, int) or bytes_delivered < 0:
            raise ValueError("bytes_delivered must be a non-negative integer")
        self._direct_bytes_delivered += bytes_delivered
        self._requests_served += 1

    def record_rejection(self) -> None:
        self._requests_rejected += 1

    def get_telemetry(self) -> DesktopAssetTelemetrySnapshot:
        return DesktopAssetTelemetrySnapshot(
            direct_bytes_delivered=self._direct_bytes_delivered,
            api_media_proxy_bytes=0,
            requests_served=self._requests_served,
            requests_rejected=self._requests_rejected,
        )

    def _sign(self, payload_bytes: bytes) -> str:
        digest = hmac.new(self._secret, payload_bytes, hashlib.sha256).digest()
        return _b64url_encode(digest)

    def issue_permit(
        self,
        *,
        resource_kind: DesktopAssetResourceKind,
        account_id: str,
        session_id: str,
        root_handle: str,
        grant_revision: int,
        content_id: str,
        sha256: str,
        size_bytes: int,
        ttl_seconds: int = DEFAULT_PERMIT_TTL_SECONDS,
        task_id: str | None = None,
        asset_id: str | None = None,
        owner_kind: str | None = None,
        source_content_id: str | None = None,
        source_sha256: str | None = None,
        node_range: NodeByteRange | None = None,
        generation: int | None = None,
        tile_coord: tuple[int, int, int] | None = None,
        is_overview: bool = False,
        version_token: str | None = None,
    ) -> IssuedDesktopAssetPermit:
        _validate_identifier("account_id", account_id)
        _validate_identifier("session_id", session_id)
        _validate_root_handle(root_handle)
        _validate_identifier("content_id", content_id)
        _validate_sha256("sha256", sha256)

        if not isinstance(grant_revision, int) or grant_revision < 1:
            raise DesktopAssetPermitError(
                "invalid_grant_revision",
                "grant_revision must be a positive integer",
                status_code=400,
            )
        if not isinstance(size_bytes, int) or size_bytes < 0:
            raise DesktopAssetPermitError(
                "invalid_size_bytes",
                "size_bytes must be a non-negative integer",
                status_code=400,
            )
        if (
            not isinstance(ttl_seconds, int)
            or ttl_seconds < 1
            or ttl_seconds > MAX_PERMIT_TTL_SECONDS
        ):
            raise DesktopAssetPermitError(
                "invalid_ttl",
                f"ttl_seconds must be between 1 and {MAX_PERMIT_TTL_SECONDS}",
                status_code=400,
            )
        if session_id in self._revoked_sessions:
            raise DesktopAssetPermitError(
                "session_revoked", "Session has been revoked", status_code=403
            )
        if self._active_root_revisions.get(root_handle) != grant_revision:
            raise DesktopAssetPermitError(
                "root_grant_inactive",
                "Root handle is not active at the requested grant_revision",
                status_code=403,
            )

        if task_id is not None:
            _validate_identifier("task_id", task_id)
        if asset_id is not None:
            _validate_identifier("asset_id", asset_id)
        if source_content_id is not None:
            _validate_identifier("source_content_id", source_content_id)
        if source_sha256 is not None:
            _validate_sha256("source_sha256", source_sha256)
        if version_token is not None:
            _validate_identifier("version_token", version_token)

        if resource_kind == "original":
            if owner_kind not in ("dataset_asset", "task_original"):
                raise DesktopAssetPermitError(
                    "invalid_owner_kind",
                    "Original permit requires owner_kind dataset_asset or task_original",
                    status_code=400,
                )
        elif resource_kind == "point_cloud_lod_manifest":
            if not task_id:
                raise DesktopAssetPermitError(
                    "missing_task_id", "LOD manifest requires task_id", status_code=400
                )
        elif resource_kind == "point_cloud_lod_node":
            if not task_id or node_range is None:
                raise DesktopAssetPermitError(
                    "missing_node_range",
                    "LOD node permit requires task_id and node_range",
                    status_code=400,
                )
            _validate_identifier("node_id", node_range.node_id)
            _validate_sha256("node_sha256", node_range.node_sha256)
            if (
                node_range.start < 0
                or node_range.end < node_range.start
                or node_range.end >= size_bytes
            ):
                raise DesktopAssetPermitError(
                    "invalid_node_range",
                    "LOD node byte range is out of bounds",
                    status_code=416,
                )
        elif resource_kind == "image_pyramid_tile":
            if not task_id or generation is None or generation < 1:
                raise DesktopAssetPermitError(
                    "invalid_pyramid_permit",
                    "Image pyramid permit requires task_id and positive generation",
                    status_code=400,
                )
            if not is_overview:
                if tile_coord is None or any(v < 0 for v in tile_coord):
                    raise DesktopAssetPermitError(
                        "invalid_tile_coord",
                        "Image pyramid tile permit requires non-negative (level, x, y)",
                        status_code=400,
                    )
        elif resource_kind == "tiff_range":
            if not version_token:
                raise DesktopAssetPermitError(
                    "missing_version_token",
                    "TIFF range permit requires immutable version_token",
                    status_code=400,
                )
        else:
            raise DesktopAssetPermitError(
                "unsupported_resource_kind",
                f"Unsupported resource_kind: {resource_kind}",
                status_code=400,
            )

        issued_at = int(self._now())
        expires_at = issued_at + ttl_seconds
        permit_id = f"prm_{secrets.token_hex(12)}"

        claims = DesktopAssetPermitClaims(
            permit_id=permit_id,
            resource_kind=resource_kind,
            account_id=account_id,
            session_id=session_id,
            root_handle=root_handle,
            grant_revision=grant_revision,
            content_id=content_id,
            sha256=sha256,
            size_bytes=size_bytes,
            issued_at=issued_at,
            expires_at=expires_at,
            task_id=task_id,
            asset_id=asset_id,
            owner_kind=owner_kind,
            source_content_id=source_content_id,
            source_sha256=source_sha256,
            node_range=node_range,
            generation=generation,
            tile_coord=tile_coord,
            is_overview=is_overview,
            version_token=version_token,
        )

        payload_dict: dict[str, object] = {
            "permit_id": claims.permit_id,
            "resource_kind": claims.resource_kind,
            "account_id": claims.account_id,
            "session_id": claims.session_id,
            "root_handle": claims.root_handle,
            "grant_revision": claims.grant_revision,
            "content_id": claims.content_id,
            "sha256": claims.sha256,
            "size_bytes": claims.size_bytes,
            "issued_at": claims.issued_at,
            "expires_at": claims.expires_at,
        }
        if claims.task_id is not None:
            payload_dict["task_id"] = claims.task_id
        if claims.asset_id is not None:
            payload_dict["asset_id"] = claims.asset_id
        if claims.owner_kind is not None:
            payload_dict["owner_kind"] = claims.owner_kind
        if claims.source_content_id is not None:
            payload_dict["source_content_id"] = claims.source_content_id
        if claims.source_sha256 is not None:
            payload_dict["source_sha256"] = claims.source_sha256
        if claims.node_range is not None:
            payload_dict["node_range"] = {
                "start": claims.node_range.start,
                "end": claims.node_range.end,
                "node_id": claims.node_range.node_id,
                "node_sha256": claims.node_range.node_sha256,
            }
        if claims.generation is not None:
            payload_dict["generation"] = claims.generation
        if claims.tile_coord is not None:
            payload_dict["tile_coord"] = list(claims.tile_coord)
        if claims.is_overview:
            payload_dict["is_overview"] = True
        if claims.version_token is not None:
            payload_dict["version_token"] = claims.version_token

        payload_bytes = json.dumps(
            payload_dict, sort_keys=True, separators=(",", ":")
        ).encode("utf-8")
        signature = self._sign(payload_bytes)
        token = f"{_b64url_encode(payload_bytes)}.{signature}"
        asset_url = _build_controlled_asset_url(self._host, claims)
        return IssuedDesktopAssetPermit(
            permit_id=permit_id,
            token=token,
            claims=claims,
            asset_url=asset_url,
        )

    def verify_permit(
        self,
        token: str,
        *,
        expected_account_id: str | None = None,
        expected_session_id: str | None = None,
        expected_resource_kind: DesktopAssetResourceKind | None = None,
        expected_root_handle: str | None = None,
        expected_grant_revision: int | None = None,
        expected_range: tuple[int, int] | None = None,
    ) -> DesktopAssetPermitClaims:
        try:
            if not isinstance(token, str) or "." not in token:
                raise DesktopAssetPermitError(
                    "malformed_token", "Malformed permit token", status_code=403
                )
            encoded_payload, provided_sig = token.split(".", 1)
            payload_bytes = _b64url_decode(encoded_payload)
            expected_sig = self._sign(payload_bytes)
            if not hmac.compare_digest(provided_sig, expected_sig):
                raise DesktopAssetPermitError(
                    "invalid_signature", "Permit signature mismatch", status_code=403
                )
            raw = json.loads(payload_bytes.decode("utf-8"))
            if not isinstance(raw, dict):
                raise DesktopAssetPermitError(
                    "malformed_payload",
                    "Permit payload must be an object",
                    status_code=403,
                )
        except DesktopAssetPermitError:
            self.record_rejection()
            raise
        except Exception:
            self.record_rejection()
            raise DesktopAssetPermitError(
                "malformed_token", "Failed to decode permit token", status_code=403
            ) from None

        raw_node_range = raw.get("node_range")
        parsed_node_range: NodeByteRange | None = None
        if isinstance(raw_node_range, dict):
            parsed_node_range = NodeByteRange(
                start=int(raw_node_range["start"]),
                end=int(raw_node_range["end"]),
                node_id=str(raw_node_range["node_id"]),
                node_sha256=str(raw_node_range["node_sha256"]),
            )
        raw_tile_coord = raw.get("tile_coord")
        parsed_tile_coord: tuple[int, int, int] | None = None
        if isinstance(raw_tile_coord, list) and len(raw_tile_coord) == 3:
            parsed_tile_coord = (
                int(raw_tile_coord[0]),
                int(raw_tile_coord[1]),
                int(raw_tile_coord[2]),
            )

        claims = DesktopAssetPermitClaims(
            permit_id=str(raw["permit_id"]),
            resource_kind=raw["resource_kind"],
            account_id=str(raw["account_id"]),
            session_id=str(raw["session_id"]),
            root_handle=str(raw["root_handle"]),
            grant_revision=int(raw["grant_revision"]),
            content_id=str(raw["content_id"]),
            sha256=str(raw["sha256"]),
            size_bytes=int(raw["size_bytes"]),
            issued_at=int(raw["issued_at"]),
            expires_at=int(raw["expires_at"]),
            task_id=str(raw["task_id"]) if raw.get("task_id") is not None else None,
            asset_id=str(raw["asset_id"]) if raw.get("asset_id") is not None else None,
            owner_kind=str(raw["owner_kind"])
            if raw.get("owner_kind") is not None
            else None,
            source_content_id=(
                str(raw["source_content_id"])
                if raw.get("source_content_id") is not None
                else None
            ),
            source_sha256=str(raw["source_sha256"])
            if raw.get("source_sha256") is not None
            else None,
            node_range=parsed_node_range,
            generation=int(raw["generation"])
            if raw.get("generation") is not None
            else None,
            tile_coord=parsed_tile_coord,
            is_overview=bool(raw.get("is_overview", False)),
            version_token=str(raw["version_token"])
            if raw.get("version_token") is not None
            else None,
        )

        try:
            if claims.permit_id in self._revoked_permits:
                raise DesktopAssetPermitError(
                    "permit_revoked", "Permit has been revoked", status_code=403
                )
            if claims.session_id in self._revoked_sessions:
                raise DesktopAssetPermitError(
                    "session_revoked", "Session has been revoked", status_code=403
                )
            if self._now() >= claims.expires_at:
                raise DesktopAssetPermitError(
                    "permit_expired", "Permit has expired", status_code=403
                )
            if (
                self._active_root_revisions.get(claims.root_handle)
                != claims.grant_revision
            ):
                raise DesktopAssetPermitError(
                    "root_grant_revoked_or_stale",
                    "Root handle grant revision is no longer active",
                    status_code=403,
                )
            if (
                expected_account_id is not None
                and claims.account_id != expected_account_id
            ):
                raise DesktopAssetPermitError(
                    "account_mismatch", "Permit account mismatch", status_code=403
                )
            if (
                expected_session_id is not None
                and claims.session_id != expected_session_id
            ):
                raise DesktopAssetPermitError(
                    "session_mismatch", "Permit session mismatch", status_code=403
                )
            if (
                expected_resource_kind is not None
                and claims.resource_kind != expected_resource_kind
            ):
                raise DesktopAssetPermitError(
                    "resource_kind_mismatch",
                    "Permit resource kind mismatch",
                    status_code=403,
                )
            if (
                expected_root_handle is not None
                and claims.root_handle != expected_root_handle
            ):
                raise DesktopAssetPermitError(
                    "root_handle_mismatch",
                    "Permit root handle mismatch",
                    status_code=403,
                )
            if (
                expected_grant_revision is not None
                and claims.grant_revision != expected_grant_revision
            ):
                raise DesktopAssetPermitError(
                    "grant_revision_mismatch",
                    "Permit grant revision mismatch",
                    status_code=403,
                )
            if expected_range is not None:
                req_start, req_end = expected_range
                if claims.resource_kind == "point_cloud_lod_node":
                    if (
                        claims.node_range is None
                        or req_start != claims.node_range.start
                        or req_end != claims.node_range.end
                    ):
                        raise DesktopAssetPermitError(
                            "lod_range_mismatch",
                            "Requested byte range does not match published LOD node",
                            status_code=416,
                        )
                elif claims.resource_kind == "tiff_range":
                    if (
                        req_start < 0
                        or req_end < req_start
                        or req_end >= claims.size_bytes
                    ):
                        raise DesktopAssetPermitError(
                            "tiff_range_out_of_bounds",
                            "Requested TIFF byte range is out of bounds",
                            status_code=416,
                        )
        except DesktopAssetPermitError:
            self.record_rejection()
            raise

        return claims
