"""In-memory single-use TTL vault for ephemeral SSH credentials (never persisted to disk)."""

from __future__ import annotations

import base64
from dataclasses import dataclass
import hashlib
import re
import socket
import threading
import time
from typing import Any
import uuid

import paramiko

_SSH_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,253}$")


def probe_ssh_host_fingerprint(
    host: str, port: int = 22, *, timeout: float = 8.0
) -> dict[str, Any]:
    cleaned_host = host.strip()
    if not _SSH_HOST_RE.fullmatch(cleaned_host):
        raise ValueError(f"无效的 SSH 目标主机：{host!r}")
    if not isinstance(port, int) or not (1 <= port <= 65535):
        raise ValueError("SSH 端口必须为 1..65535 之间的整数")
    sock = socket.create_connection((cleaned_host, port), timeout=timeout)
    transport = paramiko.Transport(sock)
    try:
        transport.start_client(timeout=timeout)
        key = transport.get_remote_server_key()
        if key is None:
            raise ValueError("目标主机未返回有效的 SSH 主机密钥")
        digest = hashlib.sha256(key.asbytes()).digest()
        fingerprint = f"SHA256:{base64.b64encode(digest).decode('ascii').rstrip('=')}"
        return {
            "host": cleaned_host,
            "port": port,
            "key_type": key.get_name(),
            "fingerprint": fingerprint,
        }
    finally:
        transport.close()


@dataclass(frozen=True)
class EphemeralSshCredential:
    auth_method: str
    password: str | None = None
    private_key: str | None = None
    passphrase: str | None = None

    def __repr__(self) -> str:
        return f"EphemeralSshCredential(auth_method={self.auth_method!r}, secret=[REDACTED])"

    def __str__(self) -> str:
        return self.__repr__()


@dataclass(frozen=True)
class _VaultEntry:
    credential: EphemeralSshCredential
    expires_at: float
    deployment: str
    action: str | None = None
    installation_id: str | None = None


class EphemeralSshVault:
    def __init__(self, *, default_ttl_seconds: float = 180.0) -> None:
        self._default_ttl = float(default_ttl_seconds)
        self._lock = threading.Lock()
        self._entries: dict[str, _VaultEntry] = {}

    def _prune_unlocked(self, now: float) -> None:
        expired = [k for k, v in self._entries.items() if v.expires_at <= now]
        for key in expired:
            self._entries.pop(key, None)

    def put(
        self,
        credential: EphemeralSshCredential,
        *,
        deployment: str,
        action: str | None = None,
        installation_id: str | None = None,
        ttl_seconds: float | None = None,
    ) -> str:
        now = time.monotonic()
        ttl = self._default_ttl if ttl_seconds is None else max(1.0, float(ttl_seconds))
        cred_id = str(uuid.uuid4())
        with self._lock:
            self._prune_unlocked(now)
            self._entries[cred_id] = _VaultEntry(
                credential=credential,
                expires_at=now + ttl,
                deployment=deployment,
                action=action,
                installation_id=installation_id,
            )
        return cred_id

    def consume(
        self,
        credential_id: str,
        *,
        deployment: str | None = None,
        action: str | None = None,
        installation_id: str | None = None,
    ) -> EphemeralSshCredential | None:
        now = time.monotonic()
        with self._lock:
            self._prune_unlocked(now)
            entry = self._entries.get(credential_id)
            if entry is None:
                return None
            if deployment is not None and entry.deployment != deployment:
                return None
            if (
                action is not None
                and entry.action is not None
                and entry.action != action
            ):
                return None
            if (
                installation_id is not None
                and entry.installation_id is not None
                and entry.installation_id != installation_id
            ):
                return None
            self._entries.pop(credential_id, None)
            return entry.credential

    def revoke(self, credential_id: str) -> None:
        with self._lock:
            self._entries.pop(credential_id, None)


ssh_ephemeral_vault = EphemeralSshVault()
