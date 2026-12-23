"""Restricted SSH sessions and the inference grant gate for host and container loopback."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
import hashlib
import ipaddress
import json
import math
import re
import shlex
import socket
import threading
import time
import urllib.error
from urllib.parse import urlsplit
import urllib.request

import paramiko

_GRANT_PATH_RE = re.compile(r"^/inference-inputs/([A-Za-z0-9_-]{16,128})$")
_MAX_REQUEST_HEADER_BYTES = 4096
_READ_CHUNK = 64 * 1024


class RestrictedDataChannelError(RuntimeError):
    pass


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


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


def open_channel_request(req: urllib.request.Request, timeout: float):
    handlers: list[urllib.request.BaseHandler] = [_NoRedirect()]
    if _bypass_proxy_for_url(req.full_url):
        handlers.append(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener(*handlers).open(req, timeout=timeout)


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
    try:
        with open_channel_request(req, timeout_seconds) as resp:
            data = resp.read()
            ctype = resp.headers.get("Content-Type") or "application/octet-stream"
            return UpstreamInputFetchResult(int(resp.status), ctype, data)
    except urllib.error.HTTPError as err:
        return UpstreamInputFetchResult(int(err.code), "application/json", b"")
    except Exception:
        return UpstreamInputFetchResult(502, "application/json", b"")


def _input_response(
    raw: bytes,
    fetcher: Callable[[str], UpstreamInputFetchResult],
    stats: dict[str, int] | None,
) -> tuple[bytes, bytes]:
    head, separator, rest = raw.partition(b"\r\n\r\n")
    token = parse_restricted_input_request(head) if separator and not rest else None
    if token is None:
        if stats is not None:
            stats["rejected_requests"] = stats.get("rejected_requests", 0) + 1
        return (
            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            b"",
        )

    result = fetcher(token)
    if result.status_code != 200:
        if stats is not None:
            stats["denied_grants"] = stats.get("denied_grants", 0) + 1
        status_text = {403: "Forbidden", 404: "Not Found", 409: "Conflict"}.get(
            result.status_code, "Bad Gateway"
        )
        return (
            f"HTTP/1.1 {result.status_code} {status_text}\r\n"
            "Content-Length: 0\r\nConnection: close\r\n\r\n".encode("ascii"),
            b"",
        )

    header = (
        "HTTP/1.1 200 OK\r\n"
        f"Content-Type: {result.content_type}\r\n"
        f"Content-Length: {len(result.body)}\r\n"
        "Cache-Control: no-store\r\n"
        "X-Content-Type-Options: nosniff\r\n"
        "Connection: close\r\n\r\n"
    ).encode("ascii")
    return header, result.body


def _send_input(
    chan: socket.socket | paramiko.Channel,
    header: bytes,
    body: bytes,
    stats: dict[str, int] | None,
) -> None:
    chan.sendall(header)
    view = memoryview(body)
    for offset in range(0, len(view), _READ_CHUNK):
        chan.sendall(view[offset : offset + _READ_CHUNK])
    if stats is not None and header.startswith(b"HTTP/1.1 200 "):
        stats["served_requests"] = stats.get("served_requests", 0) + 1
        stats["served_bytes"] = stats.get("served_bytes", 0) + len(body)


def handle_forwarded_stream(
    chan: socket.socket | paramiko.Channel,
    *,
    fetcher: Callable[[str], UpstreamInputFetchResult],
    stats: dict[str, int] | None = None,
) -> None:
    """Serve exactly one granted GET, never forward a URL chosen by the consumer."""
    try:
        chan.settimeout(10.0)
        buf = bytearray()
        while b"\r\n\r\n" not in buf and len(buf) < _MAX_REQUEST_HEADER_BYTES:
            chunk = chan.recv(min(1024, _MAX_REQUEST_HEADER_BYTES - len(buf)))
            if not chunk:
                break
            buf.extend(chunk)
        header, body = _input_response(bytes(buf), fetcher, stats)
        _send_input(chan, header, body, stats)
    except (OSError, EOFError):
        return
    finally:
        chan.close()


_CONSUMER_PROBE = """
import http.client, json, pathlib, sys
port, token, node, slot, control = json.loads(sys.stdin.readline())
headers = {}
if node:
    path = pathlib.Path.home() / '.local' / 'share' / 'yoao' / 'training' / 'slots' / node / (node + '-' + slot + '.token')
    headers['X-Training-Executor-Token'] = path.read_text().strip()
conn = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
if control:
    headers['Content-Type'] = 'application/json'
    conn.request('POST', '/api/v1/internal/training/channel/probe',
                 json.dumps({'probe_token': token}), headers)
else:
    prefix = '/training-data/inputs/' if node else '/inference-inputs/'
    conn.request('GET', prefix + token, headers=headers)
response = conn.getresponse()
if response.status != 200:
    sys.exit(1)
sys.stdout.buffer.write(response.read(65537))
"""


class RestrictedSshChannelSession:
    """Own one dedicated SSH connection, including all streams opened on it."""

    def __init__(
        self,
        *,
        client: paramiko.SSHClient,
        channel_epoch: int,
        remote_bind_port: int,
        expires_at_monotonic: float,
    ) -> None:
        if (
            isinstance(remote_bind_port, bool)
            or not isinstance(remote_bind_port, int)
            or (remote_bind_port != 0 and not 1024 <= remote_bind_port <= 65535)
        ):
            raise RestrictedDataChannelError("无效的受限转发端口")
        self.client = client
        self.channel_epoch = channel_epoch
        self.remote_bind_port = remote_bind_port
        self.bound_port: int = remote_bind_port
        self.expires_at_monotonic = expires_at_monotonic
        self.closed = threading.Event()
        self.close_reason = ""
        self._close_lock = threading.Lock()
        self._relay_channel: paramiko.Channel | None = None
        self._listening = False
        self._transport = client.get_transport()
        if self._transport is None or not self._transport.is_active():
            raise RestrictedDataChannelError("SSH 传输层未激活")
        self._transport.set_keepalive(10)
        self.stats: dict[str, int] = {
            "served_requests": 0,
            "served_bytes": 0,
            "rejected_requests": 0,
            "denied_grants": 0,
        }

    @property
    def is_active(self) -> bool:
        return (
            not self.closed.is_set()
            and self._transport.is_active()
            and time.monotonic() < self.expires_at_monotonic
        )

    def _listen(self, handler: Callable[[paramiko.Channel], None]) -> None:
        allocated = self._transport.request_port_forward(
            "127.0.0.1", self.remote_bind_port
        )
        resolved = (
            int(allocated)
            if isinstance(allocated, int)
            and not isinstance(allocated, bool)
            and allocated > 0
            else self.remote_bind_port
        )
        if not 1 <= resolved <= 65535:
            raise RestrictedDataChannelError("无法确认远端受限转发绑定端口")
        self.bound_port = resolved
        self._listening = True

        def accept_loop() -> None:
            try:
                while self.is_active:
                    chan = self._transport.accept(timeout=1)
                    if chan is None:
                        continue
                    if not self.is_active:
                        chan.close()
                        break
                    origin = getattr(chan, "origin_addr", None) or chan.getpeername()
                    if origin[0] not in {"127.0.0.1", "::1"}:
                        chan.close()
                        continue
                    threading.Thread(target=handler, args=(chan,), daemon=True).start()
            finally:
                self.close(reason="transport_disconnected")

        threading.Thread(target=accept_loop, daemon=True).start()

    def probe(
        self,
        token: str,
        expected_sha256: str,
        *,
        container_id: str | None = None,
        node: str | None = None,
        slot: str | None = None,
        control: bool = False,
    ) -> None:
        cmd = ["python3", "-I", "-c", _CONSUMER_PROBE]
        if container_id:
            cmd = ["docker", "exec", "-i", container_id, *cmd]
        stdin, stdout, _ = self.client.exec_command(shlex.join(cmd), timeout=15)
        args = [self.bound_port, token, node, slot, control]
        stdin.write((json.dumps(args) + "\n").encode())
        stdin.flush()
        stdin.channel.shutdown_write()
        data = stdout.read(65537)
        if (
            not data
            or len(data) > 65536
            or stdout.channel.recv_exit_status() != 0
            or hashlib.sha256(data).hexdigest() != expected_sha256
        ):
            raise RestrictedDataChannelError("消费端字节校验失败")

    def stop(self, *, reason: str = "stopped") -> None:
        self.close(reason=reason)

    def close(self, *, reason: str) -> None:
        with self._close_lock:
            if self.closed.is_set():
                return
            self.close_reason = (
                "expired" if time.monotonic() >= self.expires_at_monotonic else reason
            )
            if (
                self._listening
                and self._relay_channel is None
                and self.bound_port > 0
                and self._transport.is_active()
            ):
                with suppress(Exception):
                    self._transport.cancel_port_forward("127.0.0.1", self.bound_port)
            if self._relay_channel is not None:
                with suppress(OSError, EOFError):
                    self._relay_channel.shutdown_write()
            try:
                self.client.close()
            finally:
                self.closed.set()


_CONTAINER_RELAY = r"""
import select, signal, socket, sys
signal.alarm(int(sys.argv[2]))
listener = socket.socket()
listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
listener.bind(('127.0.0.1', int(sys.argv[1])))
listener.listen()
actual_port = listener.getsockname()[1]
source, sink = sys.stdin.buffer, sys.stdout.buffer
sink.write(f'R{actual_port}\n'.encode('ascii'))
sink.flush()
while source not in select.select([source, listener], [], [])[0]:
    conn, _ = listener.accept()
    with conn:
        conn.settimeout(10)
        head = bytearray()
        try:
            while b'\r\n\r\n' not in head and len(head) < 4096:
                chunk = conn.recv(4096 - len(head))
                if not chunk:
                    break
                head.extend(chunk)
        except OSError:
            continue
        sink.write(len(head).to_bytes(2, 'big'))
        sink.write(head)
        sink.flush()
        size = source.read(8)
        if len(size) != 8:
            break
        left = int.from_bytes(size, 'big')
        while left:
            data = source.read(min(left, 65536))
            if not data:
                sys.exit(1)
            left -= len(data)
            try:
                conn.sendall(data)
            except OSError:
                conn.close()
"""


class RestrictedSshDataChannelSession(RestrictedSshChannelSession):
    def start(
        self,
        fetcher: Callable[[str], UpstreamInputFetchResult],
        *,
        container_id: str | None,
    ) -> None:
        if container_id is None:
            self._listen(
                lambda chan: handle_forwarded_stream(
                    chan, fetcher=fetcher, stats=self.stats
                )
            )
            return

        ttl = math.ceil(self.expires_at_monotonic - time.monotonic())
        if ttl <= 0 or not re.fullmatch("[0-9a-f]{64}", container_id):
            raise RestrictedDataChannelError("容器通道授权或启动身份无效")
        cmd = shlex.join(
            [
                "docker",
                "exec",
                "-i",
                container_id,
                "python3",
                "-I",
                "-c",
                _CONTAINER_RELAY,
                str(self.remote_bind_port),
                str(ttl),
            ]
        )
        stdin, stdout, _ = self.client.exec_command(cmd, timeout=15)
        self._relay_channel = stdin.channel
        first = stdout.read(1)
        if first != b"R":
            raise RestrictedDataChannelError("无法在目标容器回环地址建立受限转发")
        port_buf = bytearray()
        while len(port_buf) < 16:
            ch = stdout.read(1)
            if not ch or ch == b"\n":
                break
            port_buf.extend(ch)
        raw_suffix = port_buf.decode("ascii", errors="ignore").strip()
        resolved_port = (
            int(raw_suffix) if raw_suffix.isdigit() else self.remote_bind_port
        )
        if not 1 <= resolved_port <= 65535:
            raise RestrictedDataChannelError("无法确认目标容器回环转发端口")
        self.bound_port = resolved_port
        stdout.channel.settimeout(None)

        def serve_container() -> None:
            try:
                while self.is_active:
                    size = stdout.read(2)
                    if len(size) != 2:
                        break
                    length = int.from_bytes(size, "big")
                    if length > _MAX_REQUEST_HEADER_BYTES:
                        break
                    head = stdout.read(length)
                    if len(head) != length or not self.is_active:
                        break
                    header, body = _input_response(head, fetcher, self.stats)
                    if not self.is_active:
                        break
                    stdin.channel.sendall((len(header) + len(body)).to_bytes(8, "big"))
                    _send_input(stdin.channel, header, body, self.stats)
            except (OSError, EOFError):
                return
            finally:
                self.close(reason="container_disconnected")

        threading.Thread(target=serve_container, daemon=True).start()
