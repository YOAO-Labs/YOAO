"""On-demand restricted SSH control+data forwarder for remote training & preview slots (D0d).

Reuses `plugin_data_channel.py` SSH host-key pinning, private-key loading, and proxy bypass
without exposing general API, admin, project, object-storage, database, or host ports:
- Binds strictly to ``127.0.0.1:<remote_bind_port>`` on the remote training host.
- Gatekeeper permits ONLY the executor slot's required operations:
  1. Claim, heartbeat/lease-renewal, upload/checkpoint authorization, finish, and recovery
     under ``/api/v1/internal/training/...`` (with mandatory ``X-Training-Executor-Token``).
  2. Scoped frozen-input reads (``GET /training-data/inputs/<grant_token>``, including ``Range``).
  3. Scoped checkpoint & artifact uploads (``HEAD`` / ``PUT /training-data/uploads/<grant_token>``,
     including ``Content-Range`` resumable chunks).
- All admin, management, project, auth, OpenAPI, S3, or malformed requests yield ``403 Forbidden``
  with ``0`` response payload bytes.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
import hashlib
import re
import secrets
import socket
import threading
import time
from typing import Any, Literal
import urllib.error
import urllib.request

import paramiko

from plugin_data_channel import (
    RestrictedDataChannelError,
    _HOST_RE,
    _PinnedHostKeyPolicy,
    _USER_RE,
    _bypass_proxy_for_url,
    _load_private_key,
)

AllowedSlotPurpose = Literal["training", "preview", "node"]

_UUID_PAT = (
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)
_TRAINING_CONTROL_RE = re.compile(
    rf"^/api/v1/internal/training/(?:claim|attempts/{_UUID_PAT}/(?:heartbeat|uploads|checkpoints|observations|finish|recover)|trials/{_UUID_PAT}/(?:heartbeat|finish|recover))$"
)
_PREVIEW_CONTROL_RE = re.compile(
    rf"^/api/v1/internal/training/previews/(?:claim|{_UUID_PAT}/(?:heartbeat|uploads|finish|recover))$"
)
_INPUT_GRANT_RE = re.compile(r"^/training-data/inputs/([A-Za-z0-9_-]{16,128})$")
_UPLOAD_GRANT_RE = re.compile(r"^/training-data/uploads/([A-Za-z0-9_-]{16,128})$")
_BYTE_RANGE_RE = re.compile(r"^bytes=\d*-\d*$")
_CONTENT_RANGE_RE = re.compile(r"^bytes \d+-\d+/\d+$")

_MAX_HEADER_BYTES = 8192
_MAX_CONTROL_BODY_BYTES = 2 * 1024 * 1024
_MAX_UPLOAD_CHUNK_BYTES = 64 * 1024 * 1024
_STREAM_CHUNK = 64 * 1024

_SAFE_RESPONSE_HEADERS = (
    "Content-Type",
    "Content-Range",
    "Accept-Ranges",
    "Upload-Offset",
    "Upload-Length",
    "X-YOAO-Content-SHA256",
    "X-YOAO-Upload-Confirmed",
)


@dataclass(frozen=True, slots=True)
class ParsedRestrictedTrainingRequest:
    kind: Literal["control", "input_read", "upload_head", "upload_put"]
    method: Literal["GET", "HEAD", "POST", "PUT"]
    upstream_path: str
    content_length: int
    executor_token: str
    range_header: str | None = None
    content_range: str | None = None


@dataclass(frozen=True, slots=True)
class UpstreamForwardResult:
    status_code: int
    headers: dict[str, str]
    body: bytes


def _status_phrase(code: int) -> str:
    return {
        200: "OK",
        202: "Accepted",
        204: "No Content",
        206: "Partial Content",
        400: "Bad Request",
        403: "Forbidden",
        404: "Not Found",
        409: "Conflict",
        416: "Range Not Satisfiable",
        422: "Unprocessable Entity",
        502: "Bad Gateway",
    }.get(code, "Error")


def parse_restricted_training_request(
    raw_head: bytes,
    *,
    allowed_purpose: AllowedSlotPurpose = "node",
    expected_token_sha256: str | None = None,
) -> ParsedRestrictedTrainingRequest | None:
    """Validate that an incoming HTTP/1.1 header belongs strictly to an allowed slot operation."""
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
    if version not in {"HTTP/1.0", "HTTP/1.1"}:
        return None
    if "?" in target or "#" in target or ".." in target or "\\" in target:
        return None

    headers: dict[str, str] = {}
    for line in lines[1:]:
        if not line:
            break
        if ":" not in line:
            return None
        name, _, val = line.partition(":")
        key = name.strip().lower()
        cleaned_val = val.strip()
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned_val):
            return None
        if key == "transfer-encoding":
            return None
        headers[key] = cleaned_val

    raw_len = headers.get("content-length", "0")
    if not raw_len.isdigit():
        return None
    content_length = int(raw_len)
    exec_token = headers.get("x-training-executor-token", "")
    if expected_token_sha256 is not None:
        if len(exec_token) < 32:
            return None
        observed_sha = hashlib.sha256(exec_token.encode("utf-8")).hexdigest()
        if not secrets.compare_digest(observed_sha, expected_token_sha256.lower()):
            return None
    elif exec_token and len(exec_token) < 32:
        return None

    if method == "POST":
        if not exec_token:
            return None
        if content_length > _MAX_CONTROL_BODY_BYTES:
            return None
        training_ok = allowed_purpose in {"training", "node"} and bool(
            _TRAINING_CONTROL_RE.fullmatch(target)
        )
        preview_ok = allowed_purpose in {"preview", "node"} and bool(
            _PREVIEW_CONTROL_RE.fullmatch(target)
        )
        if not (training_ok or preview_ok):
            return None
        return ParsedRestrictedTrainingRequest(
            kind="control",
            method="POST",
            upstream_path=target,
            content_length=content_length,
            executor_token=exec_token,
        )

    if method == "GET":
        if content_length != 0:
            return None
        match = _INPUT_GRANT_RE.fullmatch(target)
        if match is None:
            return None
        range_hdr = headers.get("range")
        if range_hdr is not None and not _BYTE_RANGE_RE.fullmatch(range_hdr):
            return None
        grant_token = match.group(1)
        return ParsedRestrictedTrainingRequest(
            kind="input_read",
            method="GET",
            upstream_path=f"/api/v1/internal/training/channel/inputs/{grant_token}",
            content_length=0,
            executor_token=exec_token,
            range_header=range_hdr,
        )

    if method == "HEAD":
        if content_length != 0:
            return None
        match = _UPLOAD_GRANT_RE.fullmatch(target)
        if match is None:
            return None
        grant_token = match.group(1)
        return ParsedRestrictedTrainingRequest(
            kind="upload_head",
            method="HEAD",
            upstream_path=f"/api/v1/internal/training/channel/uploads/{grant_token}",
            content_length=0,
            executor_token=exec_token,
        )

    if method == "PUT":
        if not (0 < content_length <= _MAX_UPLOAD_CHUNK_BYTES):
            return None
        match = _UPLOAD_GRANT_RE.fullmatch(target)
        if match is None:
            return None
        content_range = headers.get("content-range")
        if content_range is not None and not _CONTENT_RANGE_RE.fullmatch(content_range):
            return None
        grant_token = match.group(1)
        return ParsedRestrictedTrainingRequest(
            kind="upload_put",
            method="PUT",
            upstream_path=f"/api/v1/internal/training/channel/uploads/{grant_token}",
            content_length=content_length,
            executor_token=exec_token,
            content_range=content_range,
        )

    return None


def forward_restricted_training_request_to_api(
    *,
    api_base_url: str,
    parsed: ParsedRestrictedTrainingRequest,
    body: bytes,
    fallback_executor_token: str = "",
    timeout_seconds: float = 60.0,
) -> UpstreamForwardResult:
    """Proxy ONLY an already-validated slot request to the platform internal training API."""
    url = api_base_url.rstrip("/") + parsed.upstream_path
    effective_token = parsed.executor_token or fallback_executor_token
    req_headers: dict[str, str] = {}
    if effective_token:
        req_headers["X-Training-Executor-Token"] = effective_token
    if parsed.kind == "control":
        req_headers["Content-Type"] = "application/json"
    elif parsed.kind == "input_read" and parsed.range_header:
        req_headers["Range"] = parsed.range_header
    elif parsed.kind == "upload_put":
        req_headers["Content-Type"] = "application/octet-stream"
        req_headers["Content-Length"] = str(len(body))
        if parsed.content_range:
            req_headers["Content-Range"] = parsed.content_range

    req = urllib.request.Request(
        url,
        data=body if parsed.method in {"POST", "PUT"} else None,
        method=parsed.method,
        headers=req_headers,
    )
    open_fn = (
        urllib.request.build_opener(urllib.request.ProxyHandler({})).open
        if _bypass_proxy_for_url(api_base_url)
        else urllib.request.urlopen
    )
    try:
        with open_fn(req, timeout=timeout_seconds) as resp:
            payload = b"" if parsed.method == "HEAD" else resp.read()
            out_headers = _extract_safe_headers(resp.headers)
            return UpstreamForwardResult(int(resp.status), out_headers, payload)
    except urllib.error.HTTPError as err:
        err_body = (
            b""
            if parsed.method == "HEAD"
            else (err.read() if parsed.kind == "control" else b"")
        )
        out_headers = _extract_safe_headers(err.headers)
        return UpstreamForwardResult(int(err.code), out_headers, err_body)
    except Exception:
        return UpstreamForwardResult(502, {"Content-Type": "application/json"}, b"")


def _extract_safe_headers(raw_headers: Mapping[str, str] | None) -> dict[str, str]:
    out: dict[str, str] = {}
    if raw_headers is None:
        return out
    lower_map = {k.lower(): v for k, v in raw_headers.items()}
    for canonical in _SAFE_RESPONSE_HEADERS:
        val = lower_map.get(canonical.lower())
        if val and not any(ord(ch) < 32 or ord(ch) == 127 for ch in val):
            out[canonical] = val
    return out


def _recv_exact(chan: socket.socket | paramiko.Channel, remaining: int) -> bytes | None:
    chunks: list[bytes] = []
    left = remaining
    while left > 0:
        piece = chan.recv(min(_STREAM_CHUNK, left))
        if not piece:
            return None
        chunks.append(piece)
        left -= len(piece)
    return b"".join(chunks)


def handle_forwarded_training_stream(
    chan: socket.socket | paramiko.Channel,
    *,
    forwarder: Callable[
        [ParsedRestrictedTrainingRequest, bytes], UpstreamForwardResult
    ],
    allowed_purpose: AllowedSlotPurpose = "node",
    expected_token_sha256: str | None = None,
    stats: dict[str, int] | None = None,
) -> None:
    """Serve at most one restricted training/preview slot request, then close."""
    try:
        chan.settimeout(30.0)
        buf = bytearray()
        while b"\r\n\r\n" not in buf and len(buf) < _MAX_HEADER_BYTES:
            chunk = chan.recv(min(1024, _MAX_HEADER_BYTES - len(buf)))
            if not chunk:
                break
            buf.extend(chunk)
        header_end = buf.find(b"\r\n\r\n")
        parsed = (
            parse_restricted_training_request(
                bytes(buf[:header_end]),
                allowed_purpose=allowed_purpose,
                expected_token_sha256=expected_token_sha256,
            )
            if header_end != -1
            else None
        )
        if parsed is None:
            if stats is not None:
                stats["rejected_requests"] = stats.get("rejected_requests", 0) + 1
            chan.sendall(
                b"HTTP/1.1 403 Forbidden\r\n"
                b"Content-Length: 0\r\n"
                b"Connection: close\r\n\r\n"
            )
            return

        already_body = bytes(buf[header_end + 4 :])
        if len(already_body) > parsed.content_length:
            if stats is not None:
                stats["rejected_requests"] = stats.get("rejected_requests", 0) + 1
            chan.sendall(
                b"HTTP/1.1 403 Forbidden\r\n"
                b"Content-Length: 0\r\n"
                b"Connection: close\r\n\r\n"
            )
            return
        rest_len = parsed.content_length - len(already_body)
        if rest_len > 0:
            rest = _recv_exact(chan, rest_len)
            if rest is None:
                return
            body = already_body + rest
        else:
            body = already_body

        result = forwarder(parsed, body)
        if parsed.kind != "control" and result.status_code not in {200, 204, 206}:
            if stats is not None:
                stats["denied_grants"] = stats.get("denied_grants", 0) + 1
            lines = [
                f"HTTP/1.1 {result.status_code} {_status_phrase(result.status_code)}"
            ]
            for h_key, h_val in result.headers.items():
                if h_key.lower() != "content-type":
                    lines.append(f"{h_key}: {h_val}")
            lines.extend(["Content-Length: 0", "Connection: close", "", ""])
            chan.sendall("\r\n".join(lines).encode("ascii"))
            return

        response_body = b"" if parsed.method == "HEAD" else result.body
        lines = [f"HTTP/1.1 {result.status_code} {_status_phrase(result.status_code)}"]
        for h_key, h_val in result.headers.items():
            lines.append(f"{h_key}: {h_val}")
        lines.extend(
            [
                f"Content-Length: {len(response_body)}",
                "Cache-Control: no-store",
                "X-Content-Type-Options: nosniff",
                "Connection: close",
                "",
                "",
            ]
        )
        chan.sendall("\r\n".join(lines).encode("ascii"))
        if response_body:
            view = memoryview(response_body)
            offset = 0
            while offset < len(view):
                chan.sendall(view[offset : offset + _STREAM_CHUNK])
                offset += _STREAM_CHUNK
        if stats is not None:
            stats["served_requests"] = stats.get("served_requests", 0) + 1
            stats["served_bytes"] = stats.get("served_bytes", 0) + len(response_body)
            stats["received_bytes"] = stats.get("received_bytes", 0) + len(body)
    except Exception:
        pass
    finally:
        try:
            chan.close()
        except Exception:
            pass


class RestrictedSshTrainingChannelSession:
    """Isolated outbound-SSH reverse forward bound strictly to remote ``127.0.0.1:<port>``."""

    def __init__(
        self,
        *,
        node_id: str,
        remote_bind_port: int,
        expires_at_monotonic: float,
        forwarder: Callable[
            [ParsedRestrictedTrainingRequest, bytes], UpstreamForwardResult
        ],
        allowed_purpose: AllowedSlotPurpose = "node",
        expected_token_sha256: str | None = None,
        on_close: Callable[[str], None] | None = None,
    ) -> None:
        if not (1024 <= int(remote_bind_port) <= 65535):
            raise RestrictedDataChannelError("无效的受限训练转发端口")
        self.node_id = node_id
        self.remote_bind_host = "127.0.0.1"
        self.remote_bind_port = int(remote_bind_port)
        self.expires_at_monotonic = expires_at_monotonic
        self._forwarder = forwarder
        self.allowed_purpose: AllowedSlotPurpose = allowed_purpose
        self.expected_token_sha256 = expected_token_sha256
        self._on_close = on_close
        self._client: paramiko.SSHClient | None = None
        self._transport: paramiko.Transport | None = None
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self.stats: dict[str, int] = {
            "served_requests": 0,
            "served_bytes": 0,
            "received_bytes": 0,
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
                f"无法在远端 127.0.0.1:{self.remote_bind_port} 建立受限训练转发：{exc}"
            ) from None

        self._client = client
        self._transport = transport
        self._thread = threading.Thread(
            target=self._accept_loop,
            name=f"yoao-train-channel-{self.node_id[:8]}",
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
                    target=handle_forwarded_training_stream,
                    args=(chan,),
                    kwargs={
                        "forwarder": self._forwarder,
                        "allowed_purpose": self.allowed_purpose,
                        "expected_token_sha256": self.expected_token_sha256,
                        "stats": self.stats,
                    },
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
