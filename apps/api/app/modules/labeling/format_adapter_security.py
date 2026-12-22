"""Fail-closed token encryption, SSRF IP pinning, and bounded HTTP client for format adapters."""

from __future__ import annotations

import hashlib
import ipaddress
import json
import re
import socket
from collections.abc import Callable, Sequence
from contextlib import contextmanager
from typing import Any, Literal
from urllib.parse import urlsplit

import httpx
from cryptography.fernet import Fernet, InvalidToken, MultiFernet
from yoao_inference.host_guard import (
    _embedded_ipv4_targets,
    _hard_blocked as _guard_hard_blocked,
    _is_loopback_hostname,
    is_loopback_url,
    is_running_in_container,
)

from app.modules.labeling.format_adapter_contract import (
    FormatAdapterExportRenderRequest,
    FormatAdapterExportRenderResponse,
    FormatAdapterExportRenderResponseV2,
    FormatAdapterImportParseRequest,
    FormatAdapterImportParseResponse,
    FormatAdapterSetupResponseAny,
    MAX_EXPORT_PAYLOAD_BYTES,
    MAX_EXPORT_RESPONSE_BYTES,
    MAX_HEALTH_RESPONSE_BYTES,
    MAX_IMPORT_PAYLOAD_BYTES,
    MAX_IMPORT_RESPONSE_BYTES,
    MAX_SETUP_RESPONSE_BYTES,
    parse_format_adapter_export_render_response,
    parse_format_adapter_setup_response,
)

_DOMAIN_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_MAX_ALLOWLIST_ENTRIES = 256
_MAX_ALLOWLIST_ENTRY_LENGTH = 253

DnsResolver = Callable[[str], list[str]]
EffectiveSecurityProfile = Literal["strict", "lan"]


class FormatAdapterKeyNotConfigured(RuntimeError):
    """FORMAT_ADAPTER_ENCRYPTION_KEY is absent or invalid."""


class FormatAdapterCryptoError(RuntimeError):
    """Format adapter token ciphertext is malformed or cannot be decrypted."""


class FormatAdapterHostDenied(Exception):
    """Format adapter endpoint violates scheme, allowlist, or SSRF guard."""


class FormatAdapterAllowlistInvalid(ValueError):
    """Format adapter host allowlist contains invalid syntax."""


class FormatAdapterHttpError(RuntimeError):
    """External format adapter returned an invalid or failed HTTP response."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int = 502,
        error_code: str | None = None,
        upstream_status: int | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.error_code = error_code
        self.upstream_status = upstream_status


def _fernet(key: str | bytes) -> MultiFernet:
    if not key:
        raise FormatAdapterKeyNotConfigured("FORMAT_ADAPTER_ENCRYPTION_KEY is required")
    try:
        raw_text = key.decode("ascii") if isinstance(key, bytes) else key
        parts = [item.strip() for item in raw_text.split(",") if item.strip()]
        if not parts:
            raise FormatAdapterKeyNotConfigured(
                "FORMAT_ADAPTER_ENCRYPTION_KEY is required"
            )
        return MultiFernet([Fernet(part.encode("ascii")) for part in parts])
    except FormatAdapterKeyNotConfigured:
        raise
    except (ValueError, TypeError, UnicodeError) as exc:
        raise FormatAdapterKeyNotConfigured(
            "FORMAT_ADAPTER_ENCRYPTION_KEY is invalid"
        ) from exc


def reencrypt_adapter_token(ciphertext: str, key: str | bytes) -> str:
    plaintext = decrypt_adapter_token(ciphertext, key)
    return encrypt_adapter_token(plaintext, key)


def validate_adapter_token_plaintext(token: str) -> str:
    if (
        type(token) is not str
        or not token
        or len(token) > 4096
        or token != token.strip()
        or any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in token)
    ):
        raise ValueError(
            "format adapter auth_token must be 1..4096 printable ASCII characters"
        )
    return token


def encrypt_adapter_token(plaintext: str, key: str | bytes) -> str:
    validated = validate_adapter_token_plaintext(plaintext)
    return _fernet(key).encrypt(validated.encode("ascii")).decode("ascii")


def decrypt_adapter_token(ciphertext: str, key: str | bytes) -> str:
    if type(ciphertext) is not str or not ciphertext:
        raise FormatAdapterCryptoError("format adapter auth token ciphertext is empty")
    try:
        raw = ciphertext.encode("ascii")
        plaintext = _fernet(key).decrypt(raw).decode("ascii")
    except FormatAdapterKeyNotConfigured:
        raise
    except (InvalidToken, UnicodeError, ValueError) as exc:
        raise FormatAdapterCryptoError(
            "format adapter auth token could not be decrypted"
        ) from exc
    try:
        return validate_adapter_token_plaintext(plaintext)
    except ValueError as exc:
        raise FormatAdapterCryptoError(
            "decrypted format adapter auth token is malformed"
        ) from exc


def adapter_token_sha256(plaintext: str) -> str:
    validated = validate_adapter_token_plaintext(plaintext)
    return hashlib.sha256(validated.encode("ascii")).hexdigest()


def _unwrap_ip(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped
    return address


def _normalize_entry(entry: str) -> str:
    value = entry.strip()
    if not value:
        return ""
    if len(value) > _MAX_ALLOWLIST_ENTRY_LENGTH:
        raise FormatAdapterAllowlistInvalid("allowlist entry is too long")
    if "://" in value:
        raise FormatAdapterAllowlistInvalid(
            "allowlist entries cannot contain a URL scheme"
        )
    if "*" in value:
        raise FormatAdapterAllowlistInvalid("use a leading dot for suffix domains")
    try:
        return str(_unwrap_ip(ipaddress.ip_address(value)))
    except ValueError:
        pass
    if "/" in value:
        try:
            return str(ipaddress.ip_network(value, strict=False))
        except ValueError as exc:
            raise FormatAdapterAllowlistInvalid("invalid CIDR entry") from exc
    if ":" in value or "\\" in value:
        raise FormatAdapterAllowlistInvalid(
            "domain entries cannot contain ports or paths"
        )
    suffix = value.startswith(".")
    domain = (value[1:] if suffix else value).rstrip(".")
    if not domain:
        raise FormatAdapterAllowlistInvalid("domain suffix cannot be empty")
    try:
        ascii_domain = domain.encode("idna").decode("ascii").lower()
    except UnicodeError as exc:
        raise FormatAdapterAllowlistInvalid("invalid domain entry") from exc
    if len(ascii_domain) > _MAX_ALLOWLIST_ENTRY_LENGTH or any(
        not _DOMAIN_LABEL.fullmatch(label) for label in ascii_domain.split(".")
    ):
        raise FormatAdapterAllowlistInvalid("invalid domain entry")
    return f".{ascii_domain}" if suffix else ascii_domain


def normalize_adapter_allowlist(entries: Sequence[str]) -> tuple[str, ...]:
    if len(entries) > _MAX_ALLOWLIST_ENTRIES:
        raise FormatAdapterAllowlistInvalid("allowlist has too many entries")
    normalized: list[str] = []
    seen: set[str] = set()
    for entry in entries:
        value = _normalize_entry(entry)
        if value and value not in seen:
            seen.add(value)
            normalized.append(value)
    return tuple(normalized)


def _host_matches_entries(host: str, entries: Sequence[str]) -> bool:
    candidate = host.lower().rstrip(".")
    try:
        candidate_ip = _unwrap_ip(ipaddress.ip_address(candidate))
    except ValueError:
        candidate_ip = None

    for entry in entries:
        if not entry:
            continue
        if candidate_ip is not None:
            try:
                net = ipaddress.ip_network(entry, strict=False)
            except ValueError:
                continue
            if candidate_ip.version == net.version and candidate_ip in net:
                return True
            continue
        if "/" in entry:
            continue
        try:
            ipaddress.ip_address(entry)
            continue
        except ValueError:
            pass
        if entry.startswith("."):
            if candidate == entry[1:] or candidate.endswith(entry):
                return True
        elif candidate == entry:
            return True
    return False


def _address_matches_entries(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
    entries: Sequence[str],
) -> bool:
    for entry in entries:
        try:
            network = ipaddress.ip_network(entry, strict=False)
        except ValueError:
            continue
        if address.version == network.version and address in network:
            return True
    return False


def _default_dns_resolve(host: str) -> list[str]:
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    except socket.gaierror as exc:
        raise FormatAdapterHostDenied("format adapter DNS lookup failed") from exc
    results: list[str] = []
    seen: set[str] = set()
    for info in infos:
        addr = info[4][0]
        if addr not in seen:
            seen.add(addr)
            results.append(addr)
    if not results:
        raise FormatAdapterHostDenied("format adapter DNS returned no addresses")
    return results


def normalize_adapter_address(raw: str) -> str:
    if type(raw) is not str:
        raise FormatAdapterHostDenied("endpoint_url must be a valid URL string")
    trimmed = raw.strip()
    if not trimmed:
        raise FormatAdapterHostDenied("endpoint_url cannot be empty")
    candidate = trimmed if "://" in trimmed else f"http://{trimmed}"
    if len(candidate) > 512 or any(
        ord(ch) < 0x21 or ord(ch) > 0x7E for ch in candidate
    ):
        raise FormatAdapterHostDenied(
            "endpoint_url contains invalid characters or exceeds 512 chars"
        )
    try:
        parsed = urlsplit(candidate)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError as exc:
        raise FormatAdapterHostDenied("endpoint_url is malformed") from exc
    if (
        parsed.scheme not in {"http", "https"}
        or not hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or "?" in candidate
        or "#" in candidate
        or parsed.netloc.endswith(":")
    ):
        raise FormatAdapterHostDenied(
            "endpoint_url must be http(s) without credentials, query, or fragment"
        )
    if port is not None and not 1 <= port <= 65535:
        raise FormatAdapterHostDenied("endpoint_url port is out of range")
    return candidate.rstrip("/")


def _classify_target_addresses(
    hostname: str,
    resolved: Sequence[str],
) -> tuple[list[str], bool, bool]:
    pinned_ips: list[str] = []
    all_local_or_private = True
    any_loopback = _is_loopback_hostname(hostname)
    for raw_ip in resolved:
        try:
            parsed_ip = ipaddress.ip_address(raw_ip)
            addr = _unwrap_ip(parsed_ip)
        except ValueError as exc:
            raise FormatAdapterHostDenied("DNS returned invalid IP") from exc
        if _guard_hard_blocked(parsed_ip):
            raise FormatAdapterHostDenied(
                f"endpoint IP {parsed_ip} is blocked (link-local/metadata/multicast/reserved)"
            )
        targets = (
            (addr, *_embedded_ipv4_targets(parsed_ip))
            if isinstance(parsed_ip, ipaddress.IPv6Address)
            else (addr,)
        )
        for target_addr in targets:
            if target_addr.is_loopback:
                any_loopback = True
            elif target_addr.is_private or not target_addr.is_global:
                pass
            else:
                all_local_or_private = False
        pinned_ips.append(str(addr))
    if not pinned_ips:
        raise FormatAdapterHostDenied("no valid IP address resolved for endpoint")
    return pinned_ips, all_local_or_private, any_loopback


def evaluate_adapter_endpoint(
    url: str,
    *,
    host_allowlist: Sequence[str] = (),
    loopback_host_allowlist: Sequence[str] = (),
    allow_insecure_http_hosts: Sequence[str] = (),
    security_profile: str = "strict",
    dns_resolver: DnsResolver | None = None,
) -> tuple[str, str, int, str, list[str], bool]:
    if type(url) is not str or not url or url != url.strip() or len(url) > 512:
        raise FormatAdapterHostDenied(
            "endpoint_url must be a valid URL up to 512 chars"
        )
    if any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in url):
        raise FormatAdapterHostDenied("endpoint_url contains invalid characters")
    try:
        parsed = urlsplit(url)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError as exc:
        raise FormatAdapterHostDenied("endpoint_url is malformed") from exc
    if (
        parsed.scheme not in {"http", "https"}
        or not hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or "?" in url
        or "#" in url
        or parsed.netloc.endswith(":")
    ):
        raise FormatAdapterHostDenied(
            "endpoint_url must be http(s) without credentials, query, or fragment"
        )
    if port is not None and not 1 <= port <= 65535:
        raise FormatAdapterHostDenied("endpoint_url port is out of range")

    normalized_profile = str(security_profile or "strict").strip().lower()
    if normalized_profile not in {"strict", "lan"}:
        raise FormatAdapterHostDenied(
            f"unsupported security profile: {security_profile!r}"
        )

    private_allowlist = normalize_adapter_allowlist(host_allowlist)
    loopback_allowlist = normalize_adapter_allowlist(loopback_host_allowlist)
    insecure_hosts = normalize_adapter_allowlist(allow_insecure_http_hosts)

    resolver = dns_resolver or _default_dns_resolve
    try:
        literal = ipaddress.ip_address(hostname)
        resolved = [
            hostname if isinstance(literal, ipaddress.IPv6Address) else str(literal)
        ]
    except ValueError:
        resolved = resolver(hostname)

    pinned_ips, all_local_or_private, any_loopback = _classify_target_addresses(
        hostname, resolved
    )
    lan_exempt = normalized_profile == "lan" and all_local_or_private

    if not lan_exempt:
        private_host_allowed = _host_matches_entries(hostname, private_allowlist)
        loopback_host_allowed = _host_matches_entries(hostname, loopback_allowlist)
        if _is_loopback_hostname(hostname) and not loopback_host_allowed:
            raise FormatAdapterHostDenied(
                "loopback endpoint requires FORMAT_ADAPTER_LOOPBACK_HOST_ALLOWLIST"
            )
        for raw_ip in resolved:
            parsed_ip = ipaddress.ip_address(raw_ip)
            addr = _unwrap_ip(parsed_ip)
            targets = (
                (addr, *_embedded_ipv4_targets(parsed_ip))
                if isinstance(parsed_ip, ipaddress.IPv6Address)
                else (addr,)
            )
            for target_addr in targets:
                if target_addr.is_loopback:
                    if not (
                        loopback_host_allowed
                        or _address_matches_entries(target_addr, loopback_allowlist)
                    ):
                        raise FormatAdapterHostDenied(
                            "loopback endpoint IP requires FORMAT_ADAPTER_LOOPBACK_HOST_ALLOWLIST"
                        )
                elif target_addr.is_private or not target_addr.is_global:
                    if not (
                        private_host_allowed
                        or _address_matches_entries(target_addr, private_allowlist)
                    ):
                        raise FormatAdapterHostDenied(
                            "private endpoint IP requires FORMAT_ADAPTER_HOST_ALLOWLIST"
                        )
        if parsed.scheme == "http" and not _host_matches_entries(
            hostname, insecure_hosts
        ):
            raise FormatAdapterHostDenied(
                "http:// endpoint requires explicit insecure-http host allowlist"
            )

    effective_port = port or (443 if parsed.scheme == "https" else 80)
    base_path = parsed.path.rstrip("/")
    return (
        parsed.scheme,
        hostname,
        effective_port,
        base_path,
        pinned_ips,
        lan_exempt,
    )


def validate_adapter_endpoint_url(
    url: str,
    *,
    host_allowlist: Sequence[str] = (),
    loopback_host_allowlist: Sequence[str] = (),
    allow_insecure_http_hosts: Sequence[str] = (),
    security_profile: str = "strict",
    dns_resolver: DnsResolver | None = None,
) -> tuple[str, str, int, str, str]:
    scheme, hostname, effective_port, base_path, pinned_ips, _lan_exempt = (
        evaluate_adapter_endpoint(
            url,
            host_allowlist=host_allowlist,
            loopback_host_allowlist=loopback_host_allowlist,
            allow_insecure_http_hosts=allow_insecure_http_hosts,
            security_profile=security_profile,
            dns_resolver=dns_resolver,
        )
    )
    return scheme, hostname, effective_port, base_path, pinned_ips[0]


def endpoint_allows_unauthenticated_lan(
    url: str,
    *,
    host_allowlist: Sequence[str] = (),
    loopback_host_allowlist: Sequence[str] = (),
    allow_insecure_http_hosts: Sequence[str] = (),
    security_profile: str = "strict",
    dns_resolver: DnsResolver | None = None,
) -> bool:
    _, _, _, _, _, lan_exempt = evaluate_adapter_endpoint(
        url,
        host_allowlist=host_allowlist,
        loopback_host_allowlist=loopback_host_allowlist,
        allow_insecure_http_hosts=allow_insecure_http_hosts,
        security_profile=security_profile,
        dns_resolver=dns_resolver,
    )
    return lan_exempt


def _pinned_target(
    scheme: str,
    hostname: str,
    port: int,
    base_path: str,
    pinned_ip: str,
    suffix: str,
) -> tuple[str, dict[str, str], dict[str, Any]]:
    ip_host = f"[{pinned_ip}]" if ":" in pinned_ip else pinned_ip
    header_host = f"[{hostname}]" if ":" in hostname else hostname
    default_port = 443 if scheme == "https" else 80
    host_header = header_host if port == default_port else f"{header_host}:{port}"
    url = f"{scheme}://{ip_host}:{port}{base_path}{suffix}"
    headers = {"Host": host_header}
    extensions = {"sni_hostname": hostname} if scheme == "https" else {}
    return url, headers, extensions


@contextmanager
def _map_httpcore_errors():
    import httpcore

    mapping = {
        httpcore.TimeoutException: httpx.TimeoutException,
        httpcore.ConnectTimeout: httpx.ConnectTimeout,
        httpcore.ReadTimeout: httpx.ReadTimeout,
        httpcore.WriteTimeout: httpx.WriteTimeout,
        httpcore.PoolTimeout: httpx.PoolTimeout,
        httpcore.NetworkError: httpx.NetworkError,
        httpcore.ConnectError: httpx.ConnectError,
        httpcore.ReadError: httpx.ReadError,
        httpcore.WriteError: httpx.WriteError,
        httpcore.ProxyError: httpx.ProxyError,
        httpcore.UnsupportedProtocol: httpx.UnsupportedProtocol,
        httpcore.ProtocolError: httpx.ProtocolError,
        httpcore.LocalProtocolError: httpx.LocalProtocolError,
        httpcore.RemoteProtocolError: httpx.RemoteProtocolError,
    }
    try:
        yield
    except FormatAdapterHostDenied:
        raise
    except Exception as exc:
        mapped = None
        for from_exc, to_exc in mapping.items():
            if isinstance(exc, from_exc):
                mapped = to_exc
        if mapped is None:
            raise
        raise mapped(str(exc)) from exc


def _build_dial_pinned_transport(
    *,
    scheme: str,
    hostname: str,
    base_path: str,
    host_allowlist: Sequence[str],
    loopback_host_allowlist: Sequence[str],
    allow_insecure_http_hosts: Sequence[str],
    security_profile: str,
    dns_resolver: DnsResolver | None,
) -> httpx.AsyncBaseTransport:
    import httpcore

    class _PinnedFormatBackend(httpcore.AsyncNetworkBackend):
        def __init__(self) -> None:
            self._inner = httpcore.AnyIOBackend()

        async def connect_tcp(
            self,
            host: str,
            port: int,
            timeout: float | None = None,
            local_address: str | None = None,
            socket_options=None,
        ):
            target_host = f"[{hostname}]" if ":" in hostname else hostname
            probe_url = f"{scheme}://{target_host}:{port}{base_path}"
            _, _, _, _, pinned_ips, _ = evaluate_adapter_endpoint(
                probe_url,
                host_allowlist=host_allowlist,
                loopback_host_allowlist=loopback_host_allowlist,
                allow_insecure_http_hosts=allow_insecure_http_hosts,
                security_profile=security_profile,
                dns_resolver=dns_resolver,
            )
            last_error: Exception | None = None
            for ip in pinned_ips:
                try:
                    return await self._inner.connect_tcp(
                        ip,
                        port,
                        timeout=timeout,
                        local_address=local_address,
                        socket_options=socket_options,
                    )
                except Exception as exc:
                    last_error = exc
            if last_error is not None:
                raise last_error
            raise FormatAdapterHostDenied("format adapter target could not be reached")

        async def connect_unix_socket(
            self,
            path: str,
            timeout: float | None = None,
            socket_options=None,
        ):
            raise FormatAdapterHostDenied(
                "unix sockets are forbidden for format adapters"
            )

        async def sleep(self, seconds: float) -> None:
            await self._inner.sleep(seconds)

    pool = httpcore.AsyncConnectionPool(
        network_backend=_PinnedFormatBackend(), retries=0
    )

    class _PinnedStream(httpx.AsyncByteStream):
        def __init__(self, stream) -> None:
            self._stream = stream

        async def __aiter__(self):
            with _map_httpcore_errors():
                async for part in self._stream:
                    yield part

        async def aclose(self) -> None:
            if hasattr(self._stream, "aclose"):
                with _map_httpcore_errors():
                    await self._stream.aclose()

    class _PinnedFormatTransport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            extensions = dict(request.extensions)
            if request.url.scheme == "https" and "sni_hostname" not in extensions:
                extensions["sni_hostname"] = hostname
            req = httpcore.Request(
                method=request.method.encode("ascii"),
                url=httpcore.URL(
                    scheme=request.url.scheme.encode("ascii"),
                    host=request.url.raw_host,
                    port=request.url.port,
                    target=request.url.raw_path,
                ),
                headers=request.headers.raw,
                content=request.stream,
                extensions=extensions,
            )
            with _map_httpcore_errors():
                resp = await pool.handle_async_request(req)
            return httpx.Response(
                status_code=resp.status,
                headers=resp.headers,
                stream=_PinnedStream(resp.stream),
                extensions=resp.extensions,
            )

        async def aclose(self) -> None:
            await pool.aclose()

    return _PinnedFormatTransport()


def _format_connect_error_message(
    endpoint_url: str, exc: Exception, action: str
) -> str:
    if (
        isinstance(exc, httpx.ConnectError)
        and is_loopback_url(endpoint_url)
        and is_running_in_container()
    ):
        return (
            f"无法连接 {endpoint_url}（{action}）：平台当前运行在容器内，容器内的 127.0.0.1 / localhost "
            "指向容器自身而非宿主机；请改填宿主机局域网 IP、docker 网桥地址或 host.docker.internal。"
        )
    return f"format adapter {action} request failed: {exc}"


async def _read_bounded_body(response: httpx.Response, *, max_bytes: int) -> bytes:
    buf = bytearray()
    async for chunk in response.aiter_bytes():
        buf.extend(chunk)
        if len(buf) > max_bytes:
            raise FormatAdapterHttpError(
                f"format adapter response exceeded {max_bytes} bytes",
                status_code=502,
            )
    return bytes(buf)


class FormatAdapterHttpClient:
    def __init__(
        self,
        *,
        host_allowlist: Sequence[str] = (),
        loopback_host_allowlist: Sequence[str] = (),
        allow_insecure_http_hosts: Sequence[str] = (),
        security_profile: str = "strict",
        dns_resolver: DnsResolver | None = None,
        connect_timeout: float = 3.0,
        setup_timeout: float = 10.0,
        execute_timeout: float = 30.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._host_allowlist = tuple(host_allowlist)
        self._loopback_host_allowlist = tuple(loopback_host_allowlist)
        self._allow_insecure_http_hosts = tuple(allow_insecure_http_hosts)
        self._security_profile = str(security_profile or "strict").strip().lower()
        self._dns_resolver = dns_resolver
        self._connect_timeout = connect_timeout
        self._setup_timeout = setup_timeout
        self._execute_timeout = execute_timeout
        self._transport = transport

    def _client(
        self,
        *,
        read_timeout: float,
        scheme: str,
        hostname: str,
        base_path: str,
    ) -> httpx.AsyncClient:
        timeout = httpx.Timeout(
            connect=self._connect_timeout,
            read=read_timeout,
            write=read_timeout,
            pool=self._connect_timeout,
        )
        transport = (
            self._transport
            if self._transport is not None
            else _build_dial_pinned_transport(
                scheme=scheme,
                hostname=hostname,
                base_path=base_path,
                host_allowlist=self._host_allowlist,
                loopback_host_allowlist=self._loopback_host_allowlist,
                allow_insecure_http_hosts=self._allow_insecure_http_hosts,
                security_profile=self._security_profile,
                dns_resolver=self._dns_resolver,
            )
        )
        return httpx.AsyncClient(
            timeout=timeout,
            follow_redirects=False,
            trust_env=False,
            transport=transport,
        )

    def _resolve(
        self, endpoint_url: str, suffix: str
    ) -> tuple[str, dict[str, str], dict[str, Any], str, str, str]:
        scheme, hostname, port, base_path, pinned_ips, _lan_exempt = (
            evaluate_adapter_endpoint(
                endpoint_url,
                host_allowlist=self._host_allowlist,
                loopback_host_allowlist=self._loopback_host_allowlist,
                allow_insecure_http_hosts=self._allow_insecure_http_hosts,
                security_profile=self._security_profile,
                dns_resolver=self._dns_resolver,
            )
        )
        url, headers, extensions = _pinned_target(
            scheme, hostname, port, base_path, pinned_ips[0], suffix
        )
        return url, headers, extensions, scheme, hostname, base_path

    async def check_health(self, endpoint_url: str) -> bool:
        url, headers, extensions, scheme, hostname, base_path = self._resolve(
            endpoint_url, "/health"
        )
        try:
            async with self._client(
                read_timeout=self._setup_timeout,
                scheme=scheme,
                hostname=hostname,
                base_path=base_path,
            ) as client:
                async with client.stream(
                    "GET", url, headers=headers, extensions=extensions
                ) as response:
                    if response.status_code != 200:
                        return False
                    body = await _read_bounded_body(
                        response, max_bytes=MAX_HEALTH_RESPONSE_BYTES
                    )
            data = json.loads(body.decode("utf-8"))
            return isinstance(data, dict) and data.get("status") == "ok"
        except FormatAdapterHostDenied:
            raise
        except Exception:
            return False

    async def fetch_setup(
        self, endpoint_url: str, auth_token: str | None = None
    ) -> FormatAdapterSetupResponseAny:
        url, headers, extensions, scheme, hostname, base_path = self._resolve(
            endpoint_url, "/setup"
        )
        if auth_token is not None:
            headers["Authorization"] = f"Bearer {auth_token}"
        try:
            async with self._client(
                read_timeout=self._setup_timeout,
                scheme=scheme,
                hostname=hostname,
                base_path=base_path,
            ) as client:
                async with client.stream(
                    "GET", url, headers=headers, extensions=extensions
                ) as response:
                    body = await _read_bounded_body(
                        response, max_bytes=MAX_SETUP_RESPONSE_BYTES
                    )
                    status_code = response.status_code
        except (FormatAdapterHttpError, FormatAdapterHostDenied):
            raise
        except httpx.HTTPError as exc:
            raise FormatAdapterHttpError(
                _format_connect_error_message(endpoint_url, exc, "/setup"),
                status_code=502,
            ) from exc
        if status_code in {401, 403}:
            error_code = (
                "plugin_auth_required" if auth_token is None else "plugin_auth_failed"
            )
            message = (
                "格式适配器要求提供访问令牌（Bearer Token）"
                if auth_token is None
                else "格式适配器拒绝访问令牌，请核对 Bearer Token 后重试"
            )
            raise FormatAdapterHttpError(
                message,
                status_code=status_code,
                error_code=error_code,
                upstream_status=status_code,
            )
        if status_code in {301, 302, 303, 307, 308}:
            raise FormatAdapterHttpError(
                f"format adapter /setup redirect rejected (HTTP {status_code})",
                status_code=502,
            )
        if status_code != 200:
            raise FormatAdapterHttpError(
                f"format adapter /setup returned HTTP {status_code}", status_code=502
            )
        try:
            payload = json.loads(body.decode("utf-8"))
            return parse_format_adapter_setup_response(payload)
        except Exception as exc:
            raise FormatAdapterHttpError(
                f"format adapter /setup returned invalid payload: {exc}",
                status_code=422,
            ) from exc

    async def parse_import(
        self,
        endpoint_url: str,
        auth_token: str | None,
        request: FormatAdapterImportParseRequest,
    ) -> FormatAdapterImportParseResponse:
        encoded = request.model_dump_json().encode("utf-8")
        if len(encoded) > MAX_IMPORT_PAYLOAD_BYTES:
            raise ValueError(
                "resource_budget_exceeded:max_external_import_payload_bytes"
            )
        url, headers, extensions, scheme, hostname, base_path = self._resolve(
            endpoint_url, "/import/parse"
        )
        if auth_token is not None:
            headers["Authorization"] = f"Bearer {auth_token}"
        headers["Content-Type"] = "application/json"
        try:
            async with self._client(
                read_timeout=self._execute_timeout,
                scheme=scheme,
                hostname=hostname,
                base_path=base_path,
            ) as client:
                async with client.stream(
                    "POST",
                    url,
                    headers=headers,
                    content=encoded,
                    extensions=extensions,
                ) as response:
                    body = await _read_bounded_body(
                        response, max_bytes=MAX_IMPORT_RESPONSE_BYTES
                    )
                    status_code = response.status_code
        except (FormatAdapterHttpError, FormatAdapterHostDenied):
            raise
        except httpx.HTTPError as exc:
            raise FormatAdapterHttpError(
                _format_connect_error_message(endpoint_url, exc, "/import/parse"),
                status_code=502,
            ) from exc
        if status_code in {401, 403}:
            raise FormatAdapterHttpError(
                "format adapter /import/parse rejected credentials",
                status_code=502,
                error_code=(
                    "plugin_auth_required"
                    if auth_token is None
                    else "plugin_auth_failed"
                ),
                upstream_status=status_code,
            )
        if status_code in {400, 422}:
            detail = ""
            try:
                parsed = json.loads(body.decode("utf-8"))
                if isinstance(parsed, dict):
                    detail = str(parsed.get("error") or parsed.get("detail") or "")
            except Exception:
                detail = ""
            raise ValueError(
                detail or f"format adapter rejected input (HTTP {status_code})"
            )
        if status_code != 200:
            raise FormatAdapterHttpError(
                f"format adapter /import/parse returned HTTP {status_code}",
                status_code=502,
            )
        try:
            payload = json.loads(body.decode("utf-8"))
            parsed = FormatAdapterImportParseResponse.model_validate(payload)
        except Exception as exc:
            raise FormatAdapterHttpError(
                f"format adapter /import/parse returned invalid payload: {exc}",
                status_code=502,
            ) from exc
        if parsed.protocol_version != request.protocol_version:
            raise FormatAdapterHttpError(
                "format adapter /import/parse protocol_version mismatch",
                status_code=502,
            )
        return parsed

    async def render_export(
        self,
        endpoint_url: str,
        auth_token: str | None,
        request: FormatAdapterExportRenderRequest,
    ) -> FormatAdapterExportRenderResponse | FormatAdapterExportRenderResponseV2:
        encoded = request.model_dump_json().encode("utf-8")
        if len(encoded) > MAX_EXPORT_PAYLOAD_BYTES:
            raise ValueError(
                "resource_budget_exceeded:max_external_export_payload_bytes"
            )
        url, headers, extensions, scheme, hostname, base_path = self._resolve(
            endpoint_url, "/export/render"
        )
        if auth_token is not None:
            headers["Authorization"] = f"Bearer {auth_token}"
        headers["Content-Type"] = "application/json"
        try:
            async with self._client(
                read_timeout=self._execute_timeout,
                scheme=scheme,
                hostname=hostname,
                base_path=base_path,
            ) as client:
                async with client.stream(
                    "POST",
                    url,
                    headers=headers,
                    content=encoded,
                    extensions=extensions,
                ) as response:
                    body = await _read_bounded_body(
                        response, max_bytes=MAX_EXPORT_RESPONSE_BYTES
                    )
                    status_code = response.status_code
        except (FormatAdapterHttpError, FormatAdapterHostDenied):
            raise
        except httpx.HTTPError as exc:
            raise FormatAdapterHttpError(
                _format_connect_error_message(endpoint_url, exc, "/export/render"),
                status_code=502,
            ) from exc
        if status_code in {401, 403}:
            raise FormatAdapterHttpError(
                "format adapter /export/render rejected credentials",
                status_code=502,
                error_code=(
                    "plugin_auth_required"
                    if auth_token is None
                    else "plugin_auth_failed"
                ),
                upstream_status=status_code,
            )
        if status_code != 200:
            raise FormatAdapterHttpError(
                f"format adapter /export/render returned HTTP {status_code}",
                status_code=502,
            )
        try:
            payload = json.loads(body.decode("utf-8"))
            parsed = parse_format_adapter_export_render_response(payload)
        except Exception as exc:
            raise FormatAdapterHttpError(
                f"format adapter /export/render returned invalid payload: {exc}",
                status_code=502,
            ) from exc
        if parsed.protocol_version != request.protocol_version:
            raise FormatAdapterHttpError(
                "format adapter /export/render protocol_version mismatch",
                status_code=502,
            )
        return parsed
