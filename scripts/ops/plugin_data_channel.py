"""On-demand restricted SSH data forwarder for remote inference inputs (D0c).

Kept strictly separate from one-shot install SSH (`plugin_ssh_deployer.py`):
- Install SSH disconnects immediately once deployment finishes.
- When a remote target has only outbound-SSH reachability (no bidirectional storage return path),
  this module opens an isolated Paramiko reverse forward bound strictly to ``127.0.0.1:<port>``
  on the remote host (never ``0.0.0.0`` and never exposing any management/API/S3/DB port).
- Incoming ``forwarded-tcpip`` streams are parsed locally by a minimal HTTP/1.1 gatekeeper that
  ONLY accepts ``GET /inference-inputs/<grant_token>`` (with no query string, body, or path
  traversal) and proxies ONLY to ``/api/v1/admin/inference-data-channels/inputs/<grant_token>``.
  Any other HTTP method, path, header injection, or protocol yields ``0`` data bytes (immediate
  ``403 Forbidden`` and channel close).
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
import io
import ipaddress
import re
import socket
import threading
import time
from typing import Any, Literal
import urllib.error
from urllib.parse import urlsplit
import urllib.request

import paramiko

_GRANT_PATH_RE = re.compile(r"^/inference-inputs/([A-Za-z0-9_-]{16,128})$")
_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,253}$")
_USER_RE = re.compile(r"^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$")
_FINGERPRINT_RE = re.compile(r"^SHA256:[A-Za-z0-9+/]{43}$")
_MAX_REQUEST_HEADER_BYTES = 4096
_READ_CHUNK = 64 * 1024


class RestrictedDataChannelError(RuntimeError):
    pass


def _compute_fingerprint(key: paramiko.PKey) -> str:
    import base64
    import hashlib

    digest = hashlib.sha256(key.asbytes()).digest()
    return f"SHA256:{base64.b64encode(digest).decode('ascii').rstrip('=')}"


class _PinnedHostKeyPolicy(paramiko.MissingHostKeyPolicy):
    def __init__(self, expected_fingerprint: str) -> None:
        cleaned = expected_fingerprint.strip()
        if not _FINGERPRINT_RE.fullmatch(cleaned):
            raise RestrictedDataChannelError("无效的 SSH 主机指纹格式")
        self.expected_fingerprint = cleaned

    def missing_host_key(
        self, client: paramiko.SSHClient, hostname: str, key: paramiko.PKey
    ) -> None:
        _ = client
        observed = _compute_fingerprint(key)
        if observed != self.expected_fingerprint:
            raise RestrictedDataChannelError(
                f"目标主机 {hostname} SSH 指纹不匹配（期望 {self.expected_fingerprint}，实际 {observed}）"
            )


def _load_private_key(pem: str, passphrase: str | None = None) -> paramiko.PKey:
    for key_cls in (paramiko.Ed25519Key, paramiko.ECDSAKey, paramiko.RSAKey):
        try:
            return key_cls.from_private_key(io.StringIO(pem), password=passphrase)
        except paramiko.SSHException:
            continue
    raise RestrictedDataChannelError("无法解析 SSH 私钥")


def parse_restricted_input_request(raw_head: bytes) -> str | None:
    """Return the ``grant_token`` iff ``raw_head`` is a strict ``GET /inference-inputs/<token>``."""
    try:
        text = raw_head.decode("ascii")
    except UnicodeDecodeError:
        return None
    lines = text.split("\r\n")
    if not lines or not lines[0]:
        return None
    parts = lines[0].split(" ")
    if len(parts) != 3:
        return None
    method, target, version = parts
    if method != "GET" or version not in {"HTTP/1.0", "HTTP/1.1"}:
        return None
    if "?" in target or "#" in target or ".." in target or "\\" in target:
        return None
    match = _GRANT_PATH_RE.fullmatch(target)
    if match is None:
        return None
    for header_line in lines[1:]:
        if not header_line:
            break
        lower = header_line.lower()
        if (
            lower.startswith("content-length:")
            and lower.partition(":")[2].strip() != "0"
        ):
            return None
        if lower.startswith("transfer-encoding:"):
            return None
    return match.group(1)


@dataclass(frozen=True, slots=True)
class UpstreamInputFetchResult:
    status_code: int
    content_type: str
    body: bytes


def _bypass_proxy_for_url(url: str) -> bool:
    host = (urlsplit(url).hostname or "").strip("[]").rstrip(".").lower()
    if not host:
        return False
    if host == "localhost" or host.endswith(".localhost") or "." not in host:
        return True
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    return addr.is_loopback or addr.is_private


def fetch_granted_input_from_api(
    *,
    api_base_url: str,
    runner_token: str,
    registry_id: str,
    grant_token: str,
    timeout_seconds: float = 30.0,
) -> UpstreamInputFetchResult:
    """Fetch ONLY the single granted input endpoint on the platform API."""
    if not _GRANT_PATH_RE.fullmatch(f"/inference-inputs/{grant_token}"):
        return UpstreamInputFetchResult(403, "application/json", b"")
    url = (
        api_base_url.rstrip("/")
        + f"/api/v1/admin/inference-data-channels/inputs/{grant_token}"
    )
    req = urllib.request.Request(
        url,
        method="GET",
        headers={
            "Authorization": f"Bearer {runner_token}",
            "X-YOAO-Channel-Registry": registry_id,
        },
    )
    open_fn = (
        urllib.request.build_opener(urllib.request.ProxyHandler({})).open
        if _bypass_proxy_for_url(api_base_url)
        else urllib.request.urlopen
    )
    try:
        with open_fn(req, timeout=timeout_seconds) as resp:
            data = resp.read()
            ctype = resp.headers.get("Content-Type") or "application/octet-stream"
            return UpstreamInputFetchResult(int(resp.status), ctype, data)
    except urllib.error.HTTPError as err:
        return UpstreamInputFetchResult(int(err.code), "application/json", b"")
    except Exception:
        return UpstreamInputFetchResult(502, "application/json", b"")


def handle_forwarded_stream(
    chan: socket.socket | paramiko.Channel,
    *,
    fetcher: Callable[[str], UpstreamInputFetchResult],
    stats: dict[str, int] | None = None,
) -> None:
    """Serve at most one restricted ``GET /inference-inputs/<token>`` request, then close.

    Out-of-scope requests receive an empty ``403 Forbidden`` response (0 payload bytes).
    """
    try:
        chan.settimeout(10.0)
        buf = bytearray()
        while b"\r\n\r\n" not in buf and len(buf) < _MAX_REQUEST_HEADER_BYTES:
            chunk = chan.recv(min(1024, _MAX_REQUEST_HEADER_BYTES - len(buf)))
            if not chunk:
                break
            buf.extend(chunk)
        header_end = buf.find(b"\r\n\r\n")
        token = (
            parse_restricted_input_request(bytes(buf[:header_end]))
            if header_end != -1
            else None
        )
        if token is None:
            if stats is not None:
                stats["rejected_requests"] = stats.get("rejected_requests", 0) + 1
            chan.sendall(
                b"HTTP/1.1 403 Forbidden\r\n"
                b"Content-Length: 0\r\n"
                b"Connection: close\r\n\r\n"
            )
            return

        result = fetcher(token)
        if result.status_code != 200:
            if stats is not None:
                stats["denied_grants"] = stats.get("denied_grants", 0) + 1
            status_text = (
                "Forbidden"
                if result.status_code == 403
                else "Not Found"
                if result.status_code == 404
                else "Conflict"
                if result.status_code == 409
                else "Bad Gateway"
            )
            chan.sendall(
                f"HTTP/1.1 {result.status_code} {status_text}\r\n"
                "Content-Length: 0\r\n"
                "Connection: close\r\n\r\n".encode("ascii")
            )
            return

        header = (
            "HTTP/1.1 200 OK\r\n"
            f"Content-Type: {result.content_type}\r\n"
            f"Content-Length: {len(result.body)}\r\n"
            "Cache-Control: no-store\r\n"
            "X-Content-Type-Options: nosniff\r\n"
            "Connection: close\r\n\r\n"
        ).encode("ascii")
        chan.sendall(header)
        view = memoryview(result.body)
        offset = 0
        while offset < len(view):
            chan.sendall(view[offset : offset + _READ_CHUNK])
            offset += _READ_CHUNK
        if stats is not None:
            stats["served_requests"] = stats.get("served_requests", 0) + 1
            stats["served_bytes"] = stats.get("served_bytes", 0) + len(result.body)
    except Exception:
        pass
    finally:
        try:
            chan.close()
        except Exception:
            pass


class RestrictedSshDataChannelSession:
    """Isolated SSH reverse-forward session bound strictly to remote ``127.0.0.1:<port>``."""

    def __init__(
        self,
        *,
        registry_id: str,
        remote_bind_port: int,
        expires_at_monotonic: float,
        fetcher: Callable[[str], UpstreamInputFetchResult],
        on_close: Callable[[str], None] | None = None,
    ) -> None:
        if not (1024 <= int(remote_bind_port) <= 65535):
            raise RestrictedDataChannelError("无效的受限数据转发端口")
        self.registry_id = registry_id
        self.remote_bind_host = "127.0.0.1"
        self.remote_bind_port = int(remote_bind_port)
        self.expires_at_monotonic = expires_at_monotonic
        self._fetcher = fetcher
        self._on_close = on_close
        self._client: paramiko.SSHClient | None = None
        self._transport: paramiko.Transport | None = None
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self.stats: dict[str, int] = {
            "served_requests": 0,
            "served_bytes": 0,
            "rejected_requests": 0,
            "denied_grants": 0,
        }

    @property
    def is_active(self) -> bool:
        return (
            not self._stop_event.is_set()
            and self._transport is not None
            and self._transport.is_active()
            and time.monotonic() < self.expires_at_monotonic
        )

    def open_ssh(
        self,
        *,
        host: str,
        port: int,
        username: str,
        expected_fingerprint: str,
        auth_method: Literal["password", "private_key"],
        password: str | None = None,
        private_key_pem: str | None = None,
        passphrase: str | None = None,
        connect_timeout: float = 12.0,
    ) -> None:
        cleaned_host = host.strip()
        cleaned_user = username.strip()
        if not _HOST_RE.fullmatch(cleaned_host) or not _USER_RE.fullmatch(cleaned_user):
            raise RestrictedDataChannelError("无效的 SSH 目标主机或用户名")
        if not (1 <= int(port) <= 65535):
            raise RestrictedDataChannelError("无效的 SSH 端口")

        client = paramiko.SSHClient()
        client.set_missing_host_key_policy(_PinnedHostKeyPolicy(expected_fingerprint))
        kwargs: dict[str, Any] = {
            "hostname": cleaned_host,
            "port": int(port),
            "username": cleaned_user,
            "timeout": connect_timeout,
            "banner_timeout": connect_timeout,
            "auth_timeout": connect_timeout,
            "allow_agent": False,
            "look_for_keys": False,
        }
        if auth_method == "password":
            if not password:
                raise RestrictedDataChannelError("缺少一次性 SSH 密码")
            kwargs["password"] = password
        elif auth_method == "private_key":
            if not private_key_pem:
                raise RestrictedDataChannelError("缺少一次性 SSH 私钥")
            kwargs["pkey"] = _load_private_key(private_key_pem, passphrase)
        else:
            raise RestrictedDataChannelError(f"不支持的认证方式：{auth_method}")

        client.connect(**kwargs)
        kwargs.pop("password", None)
        kwargs.pop("pkey", None)

        transport = client.get_transport()
        if transport is None or not transport.is_active():
            client.close()
            raise RestrictedDataChannelError("SSH 传输层未激活")
        transport.set_keepalive(15)
        try:
            transport.request_port_forward(self.remote_bind_host, self.remote_bind_port)
        except Exception as exc:
            client.close()
            raise RestrictedDataChannelError(
                f"无法在远端 127.0.0.1:{self.remote_bind_port} 建立受限转发：{exc}"
            ) from None

        self._client = client
        self._transport = transport
        self._thread = threading.Thread(
            target=self._accept_loop,
            name=f"yoao-data-channel-{self.registry_id[:8]}",
            daemon=True,
        )
        self._thread.start()

    def _accept_loop(self) -> None:
        reason = "closed"
        try:
            while not self._stop_event.is_set():
                remaining = self.expires_at_monotonic - time.monotonic()
                if remaining <= 0:
                    reason = "expired"
                    break
                if self._transport is None or not self._transport.is_active():
                    reason = "transport_disconnected"
                    break
                chan = self._transport.accept(timeout=min(1.0, max(0.1, remaining)))
                if chan is None:
                    continue
                if time.monotonic() >= self.expires_at_monotonic:
                    chan.close()
                    reason = "expired"
                    break
                worker = threading.Thread(
                    target=handle_forwarded_stream,
                    args=(chan,),
                    kwargs={"fetcher": self._fetcher, "stats": self.stats},
                    daemon=True,
                )
                worker.start()
        finally:
            self.close(reason=reason)

    def close(self, *, reason: str = "operator_disconnected") -> None:
        if self._stop_event.is_set():
            return
        self._stop_event.set()
        if self._transport is not None:
            try:
                self._transport.cancel_port_forward(
                    self.remote_bind_host, self.remote_bind_port
                )
            except Exception:
                pass
        if self._client is not None:
            try:
                self._client.close()
            except Exception:
                pass
        if self._on_close is not None:
            try:
                self._on_close(reason)
            except Exception:
                pass
