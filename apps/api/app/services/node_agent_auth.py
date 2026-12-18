from __future__ import annotations

from dataclasses import dataclass
import hashlib
import hmac
import os
from pathlib import Path
import secrets
import tempfile
import time
from typing import Literal, Mapping

NodePurpose = Literal["deploy", "training", "preview"]
VALID_NODE_PURPOSES: frozenset[str] = frozenset({"deploy", "training", "preview"})
ALLOWED_DEPLOY_ACTIONS: frozenset[str] = frozenset(
    {
        "pull_authorized_job",
        "report_progress",
        "submit_bound_result",
    }
)

_CHILD_STRIP_PREFIXES: tuple[str, ...] = (
    "YOAO_NODE_",
    "YOAO_DEPLOYER_",
    "TRAINING_EXECUTOR_TOKEN",
    "TRAINING_LEASE_SIGNING_KEY",
    "TRAINING_PREVIEW_LEASE_SIGNING_KEY",
    "SECRET_KEY",
    "DATABASE_URL",
    "MIGRATION_DATABASE_URL",
    "MINIO_ACCESS_KEY",
    "MINIO_SECRET_KEY",
    "AWS_ACCESS_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "FORMAT_ADAPTER_ENCRYPTION_KEY",
    "NOTIFICATION_CHANNEL_ENCRYPTION_KEY",
    "INFERENCE_PLUGIN_ENCRYPTION_KEY",
    "CONNECTOR_ENCRYPTION_KEY",
    "GPU_LIFECYCLE_SIGNING_KEYS",
)


class NodeAuthError(PermissionError):
    pass


class NodePairingError(ValueError):
    pass


def _sha256_hex(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def _atomic_write_secret(path: Path, value: str) -> None:
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    os.chmod(path.parent, 0o700)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    tmp = Path(tmp_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write((value + "\n").encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
        os.chmod(path, 0o600)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


@dataclass
class NodePairingTicket:
    deployment_id: str
    node_id: str
    purposes: tuple[NodePurpose, ...]
    allowed_slots: tuple[str, ...]
    code_sha256: str
    expires_at: int
    consumed: bool = False


@dataclass
class NodeCredentialRecord:
    deployment_id: str
    node_id: str
    purpose: NodePurpose
    allowed_slots: tuple[str, ...]
    token_sha256: str
    version: int
    revoked: bool = False
    inflight_only: bool = False
    migration_window_only: bool = False


@dataclass
class NodeAuthDecision:
    deployment_id: str
    node_id: str
    purpose: NodePurpose
    allowed_slots: tuple[str, ...]
    version: int
    inflight_only: bool


class NodeAgentAuthRegistry:
    def __init__(self) -> None:
        self._pairing_tickets: dict[str, NodePairingTicket] = {}
        self._credentials: dict[str, NodeCredentialRecord] = {}
        self._versions: dict[tuple[str, str], int] = {}
        self.audit_log: list[dict[str, object]] = []

    def _next_version(self, node_id: str, purpose: NodePurpose) -> int:
        key = (node_id, purpose)
        ver = self._versions.get(key, 0) + 1
        self._versions[key] = ver
        return ver

    def _mint_credential(
        self,
        *,
        deployment_id: str,
        node_id: str,
        purpose: NodePurpose,
        allowed_slots: tuple[str, ...],
        migration_window_only: bool = False,
    ) -> tuple[str, NodeCredentialRecord]:
        if purpose not in VALID_NODE_PURPOSES:
            raise NodePairingError(f"Unsupported node purpose: {purpose}")
        raw_token = f"yn_{purpose}_{secrets.token_urlsafe(36)}"
        digest = _sha256_hex(raw_token)
        rec = NodeCredentialRecord(
            deployment_id=deployment_id,
            node_id=node_id,
            purpose=purpose,
            allowed_slots=tuple(allowed_slots),
            token_sha256=digest,
            version=self._next_version(node_id, purpose),
            migration_window_only=migration_window_only,
        )
        self._credentials[digest] = rec
        return raw_token, rec

    def provision_local_node(
        self,
        *,
        deployment_id: str,
        node_id: str,
        purposes: tuple[NodePurpose, ...],
        allowed_slots: tuple[str, ...],
        private_dir: Path,
    ) -> dict[str, Path]:
        private_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        os.chmod(private_dir, 0o700)
        written: dict[str, Path] = {}
        for purpose in purposes:
            token, _ = self._mint_credential(
                deployment_id=deployment_id,
                node_id=node_id,
                purpose=purpose,
                allowed_slots=allowed_slots,
            )
            file_path = private_dir / f"{purpose}.token"
            _atomic_write_secret(file_path, token)
            written[purpose] = file_path
        return written

    def issue_pairing_code(
        self,
        *,
        deployment_id: str,
        node_id: str,
        purposes: tuple[NodePurpose, ...],
        allowed_slots: tuple[str, ...],
        ttl_seconds: int = 300,
        now: int | None = None,
    ) -> str:
        if not purposes or any(p not in VALID_NODE_PURPOSES for p in purposes):
            raise NodePairingError("Invalid pairing purposes")
        current = int(time.time()) if now is None else int(now)
        code = f"ypair1.{secrets.token_urlsafe(32)}"
        digest = _sha256_hex(code)
        self._pairing_tickets[digest] = NodePairingTicket(
            deployment_id=deployment_id,
            node_id=node_id,
            purposes=tuple(purposes),
            allowed_slots=tuple(allowed_slots),
            code_sha256=digest,
            expires_at=current + max(30, min(ttl_seconds, 900)),
        )
        return code

    def redeem_pairing_code(
        self,
        code: str,
        *,
        deployment_id: str,
        node_id: str,
        tls_verified: bool = True,
        now: int | None = None,
    ) -> dict[NodePurpose, str]:
        if not tls_verified:
            raise NodePairingError(
                "Remote node pairing requires an authenticated encrypted TLS connection"
            )
        digest = _sha256_hex(code)
        ticket = self._pairing_tickets.get(digest)
        if ticket is None:
            raise NodePairingError("Unknown pairing code")
        current = int(time.time()) if now is None else int(now)
        if ticket.consumed:
            raise NodePairingError("Pairing code has already been used")
        if current > ticket.expires_at:
            raise NodePairingError("Pairing code has expired")
        if ticket.deployment_id != deployment_id or ticket.node_id != node_id:
            raise NodePairingError("Pairing code does not match deployment or node")
        ticket.consumed = True
        issued: dict[NodePurpose, str] = {}
        for purpose in ticket.purposes:
            token, _ = self._mint_credential(
                deployment_id=ticket.deployment_id,
                node_id=ticket.node_id,
                purpose=purpose,
                allowed_slots=ticket.allowed_slots,
            )
            issued[purpose] = token
        return issued

    def rotate_purpose(
        self,
        *,
        deployment_id: str,
        node_id: str,
        purpose: NodePurpose,
        allowed_slots: tuple[str, ...],
    ) -> str:
        for rec in self._credentials.values():
            if (
                rec.deployment_id == deployment_id
                and rec.node_id == node_id
                and rec.purpose == purpose
                and not rec.revoked
            ):
                rec.inflight_only = True
        new_token, _ = self._mint_credential(
            deployment_id=deployment_id,
            node_id=node_id,
            purpose=purpose,
            allowed_slots=allowed_slots,
        )
        return new_token

    def revoke_purpose(self, *, node_id: str, purpose: NodePurpose) -> int:
        count = 0
        for rec in self._credentials.values():
            if rec.node_id == node_id and rec.purpose == purpose and not rec.revoked:
                rec.revoked = True
                count += 1
        return count

    def authenticate(
        self,
        token: str,
        *,
        deployment_id: str,
        node_id: str,
        purpose: NodePurpose,
        slot_id: str | None = None,
        is_new_claim: bool = True,
        bound_job_exists: bool = False,
        migration_window_open: bool = False,
    ) -> NodeAuthDecision:
        digest = _sha256_hex(token)
        rec = self._credentials.get(digest)
        if rec is None or not hmac.compare_digest(rec.token_sha256, digest):
            self.audit_log.append(
                {"event": "auth_denied", "reason": "unknown_token", "node_id": node_id}
            )
            raise NodeAuthError("Invalid node credential")
        if rec.deployment_id != deployment_id or rec.node_id != node_id:
            self.audit_log.append(
                {"event": "auth_denied", "reason": "cross_node", "node_id": node_id}
            )
            raise NodeAuthError("Credential does not belong to this deployment/node")
        if rec.purpose != purpose:
            self.audit_log.append(
                {"event": "auth_denied", "reason": "cross_purpose", "node_id": node_id}
            )
            raise NodeAuthError("Credential purpose mismatch")
        if slot_id is not None and slot_id not in rec.allowed_slots:
            self.audit_log.append(
                {
                    "event": "auth_denied",
                    "reason": "cross_slot",
                    "node_id": node_id,
                    "slot_id": slot_id,
                }
            )
            raise NodeAuthError("Slot is outside credential allowed_slots")
        if rec.revoked:
            self.audit_log.append(
                {"event": "auth_denied", "reason": "revoked", "node_id": node_id}
            )
            raise NodeAuthError("Node credential has been revoked")
        if rec.migration_window_only:
            if not migration_window_open or is_new_claim or not bound_job_exists:
                raise NodeAuthError(
                    "Legacy executor credential is restricted to bound jobs during migration window"
                )
        if rec.inflight_only and (is_new_claim or not bound_job_exists):
            self.audit_log.append(
                {
                    "event": "auth_denied",
                    "reason": "rotated_key_new_claim",
                    "node_id": node_id,
                }
            )
            raise NodeAuthError(
                "Rotated credential may only finish existing in-flight jobs"
            )
        return NodeAuthDecision(
            deployment_id=rec.deployment_id,
            node_id=rec.node_id,
            purpose=rec.purpose,
            allowed_slots=rec.allowed_slots,
            version=rec.version,
            inflight_only=rec.inflight_only,
        )


def sanitize_child_subprocess_env(env: Mapping[str, str]) -> dict[str, str]:
    cleaned: dict[str, str] = {}
    for key, value in env.items():
        if any(key.startswith(prefix) for prefix in _CHILD_STRIP_PREFIXES):
            continue
        cleaned[key] = value
    return cleaned


def validate_node_job_submission(
    *,
    job_node_id: str,
    caller_node_id: str,
    action: str,
    original_source_tier: str,
    submitted_source_tier: str,
    actor_authorization_valid: bool,
) -> None:
    if not actor_authorization_valid:
        raise NodeAuthError("Original actor authorization is no longer valid")
    if job_node_id != caller_node_id:
        raise NodeAuthError("Node cannot act on a job assigned to another node")
    if action not in ALLOWED_DEPLOY_ACTIONS:
        raise NodeAuthError(f"Node is not allowed to invoke action {action!r}")
    if submitted_source_tier != original_source_tier:
        raise NodeAuthError("Node cannot modify or elevate plugin source_tier")
