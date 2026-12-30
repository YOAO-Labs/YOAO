"""SSRF host guard and connection-time IP pinning for inference plugins."""

from __future__ import annotations

import ipaddress
import json
import os
import re
import socket
from collections.abc import Callable, Mapping, Sequence
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import httpx

PLUGIN_SECURITY_PROFILE_ENV = "PLUGIN_SECURITY_PROFILE"
TRUSTED_INTERNAL_NETWORKS_ENV = "TRUSTED_INTERNAL_NETWORKS"
InferenceSecurityProfile = Literal["default", "strict"]

_DOMAIN_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_IPV4_THIS_NETWORK = ipaddress.IPv4Network("0.0.0.0/8")
_IPV4_RFC1918 = (
    ipaddress.IPv4Network("10.0.0.0/8"),
    ipaddress.IPv4Network("172.16.0.0/12"),
    ipaddress.IPv4Network("192.168.0.0/16"),
)
_IPV4_CGNAT = ipaddress.IPv4Network("100.64.0.0/10")
_CLOUD_METADATA_IPV4 = ipaddress.IPv4Address("100.100.100.200")
_NAT64_WELL_KNOWN = ipaddress.IPv6Network("64:ff9b::/96")
_NAT64_LOCAL_USE = ipaddress.IPv6Network("64:ff9b:1::/48")
_SIIT_TRANSLATED = ipaddress.IPv6Network("::ffff:0:0:0/96")
_MAX_TRUSTED_ENTRIES = 256
_MAX_TRUSTED_ENTRY_LENGTH = 253

DnsResolver = Callable[[str], list[str]]


class InferenceHostDenied(Exception):
    """Inference plugin endpoint violates scheme, security profile, or SSRF guard."""


class InferenceAllowlistInvalid(ValueError):
    """Trusted internal networks list contains invalid syntax."""


def _unwrap_ip(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped
    return address


def _is_rfc1918(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return isinstance(address, ipaddress.IPv4Address) and any(
        address in net for net in _IPV4_RFC1918
    )


def _normalize_trusted_entry(entry: str) -> str:
    value = entry.strip()
    if not value:
        return ""
    if len(value) > _MAX_TRUSTED_ENTRY_LENGTH:
        raise InferenceAllowlistInvalid("trusted network entry is too long")
    if "://" in value:
        raise InferenceAllowlistInvalid(
            "trusted network entries cannot contain a URL scheme"
        )
    if "*" in value:
        raise InferenceAllowlistInvalid("use a leading dot for suffix domains")
    try:
        addr = _unwrap_ip(ipaddress.ip_address(value))
        if _hard_blocked(addr):
            raise InferenceAllowlistInvalid(
                "trusted internal networks cannot include link-local, metadata, or reserved addresses"
            )
        return str(addr)
    except ValueError as exc:
        if "cannot include" in str(exc):
            raise
    if "/" in value:
        try:
            net = ipaddress.ip_network(value, strict=False)
        except ValueError as exc:
            raise InferenceAllowlistInvalid("invalid CIDR entry") from exc
        if (
            (
                isinstance(net, ipaddress.IPv4Network)
                and (net.overlaps(_IPV4_THIS_NETWORK) or _CLOUD_METADATA_IPV4 in net)
            )
            or net.is_link_local
            or net.is_multicast
            or net.is_unspecified
            or net.is_reserved
        ):
            raise InferenceAllowlistInvalid(
                "trusted internal networks cannot include link-local, metadata, or reserved CIDRs"
            )
        return str(net)
    if ":" in value or "\\" in value:
        raise InferenceAllowlistInvalid("domain entries cannot contain ports or paths")
    suffix = value.startswith(".")
    domain = (value[1:] if suffix else value).rstrip(".")
    if not domain:
        raise InferenceAllowlistInvalid("domain suffix cannot be empty")
    try:
        ascii_domain = domain.encode("idna").decode("ascii").lower()
    except UnicodeError as exc:
        raise InferenceAllowlistInvalid("invalid domain entry") from exc
    if len(ascii_domain) > _MAX_TRUSTED_ENTRY_LENGTH or any(
        not _DOMAIN_LABEL.fullmatch(label) for label in ascii_domain.split(".")
    ):
        raise InferenceAllowlistInvalid("invalid domain entry")
    return f".{ascii_domain}" if suffix else ascii_domain


def parse_trusted_internal_networks(
    raw: str | Sequence[str] | None,
) -> tuple[str, ...]:
    if raw is None:
        return ()
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return ()
        if text.startswith("["):
            try:
                loaded = json.loads(text)
            except json.JSONDecodeError as exc:
                raise InferenceAllowlistInvalid(
                    "invalid JSON trusted_internal_networks"
                ) from exc
            if not isinstance(loaded, list) or any(
                not isinstance(item, str) for item in loaded
            ):
                raise InferenceAllowlistInvalid(
                    "trusted_internal_networks JSON must be a string list"
                )
            return normalize_trusted_internal_networks(loaded)
        return normalize_trusted_internal_networks(text.split(","))
    return normalize_trusted_internal_networks(raw)


def normalize_trusted_internal_networks(entries: Sequence[str]) -> tuple[str, ...]:
    if len(entries) > _MAX_TRUSTED_ENTRIES:
        raise InferenceAllowlistInvalid(
            "trusted_internal_networks has too many entries"
        )
    return _normalize_trusted_entries(tuple(entries))


@lru_cache(maxsize=16)
def _normalize_trusted_entries(entries: tuple[str, ...]) -> tuple[str, ...]:
    normalized: list[str] = []
    seen: set[str] = set()
    for entry in entries:
        value = _normalize_trusted_entry(entry)
        if value and value not in seen:
            seen.add(value)
            normalized.append(value)
    return tuple(normalized)


def env_trusted_internal_networks(
    environ: Mapping[str, str] | None = None,
) -> tuple[str, ...]:
    source = os.environ if environ is None else environ
    return parse_trusted_internal_networks(source.get(TRUSTED_INTERNAL_NETWORKS_ENV))


def resolve_inference_security_profile(
    profile: str | None = None,
    *,
    environ: Mapping[str, str] | None = None,
) -> InferenceSecurityProfile:
    source = os.environ if environ is None else environ
    raw_profile = (
        profile
        if profile is not None
        else source.get(PLUGIN_SECURITY_PROFILE_ENV, "default")
    )
    normalized = str(raw_profile or "default").strip().lower()
    if normalized not in {"default", "strict"}:
        raise InferenceAllowlistInvalid(
            f"unsupported {PLUGIN_SECURITY_PROFILE_ENV}: {raw_profile!r} "
            "(allowed: 'default', 'strict')"
        )
    return normalized  # type: ignore[return-value]


def is_running_in_container() -> bool:
    if Path("/.dockerenv").exists() or Path("/run/.containerenv").exists():
        return True
    return bool(os.environ.get("KUBERNETES_SERVICE_HOST"))


def is_loopback_url(url: str) -> bool:
    try:
        host = (urlsplit(url).hostname or "").strip().lower().rstrip(".")
    except ValueError:
        return False
    if not host:
        return False
    if _is_loopback_hostname(host):
        return True
    try:
        return _unwrap_ip(ipaddress.ip_address(host)).is_loopback
    except ValueError:
        return False


def normalize_inference_address(raw: str) -> str:
    if type(raw) is not str:
        raise InferenceHostDenied("invalid inference plugin endpoint URL")
    trimmed = raw.strip()
    if not trimmed:
        raise InferenceHostDenied("inference endpoint address cannot be empty")
    candidate = trimmed if "://" in trimmed else f"http://{trimmed}"
    return validate_inference_plugin_url(candidate)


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


def _embedded_ipv4_targets(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> tuple[ipaddress.IPv4Address, ...]:
    if not isinstance(address, ipaddress.IPv6Address):
        return ()
    embedded: list[ipaddress.IPv4Address] = []
    if address.ipv4_mapped is not None:
        embedded.append(address.ipv4_mapped)
    if address.sixtofour is not None:
        embedded.append(address.sixtofour)
    if address.teredo is not None:
        embedded.extend(address.teredo)
    if (
        address in _NAT64_WELL_KNOWN
        or address in _NAT64_LOCAL_USE
        or address in _SIIT_TRANSLATED
    ):
        embedded.append(ipaddress.IPv4Address(int(address) & 0xFFFFFFFF))
    return tuple(embedded)


def _hard_blocked_single(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> bool:
    if address.is_loopback:
        return False
    if isinstance(address, ipaddress.IPv4Address) and (
        address in _IPV4_THIS_NETWORK or address == _CLOUD_METADATA_IPV4
    ):
        return True
    return (
        address.is_link_local
        or address.is_multicast
        or address.is_unspecified
        or address.is_reserved
    )


def _hard_blocked(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    unwrapped = _unwrap_ip(address)
    if _hard_blocked_single(unwrapped):
        return True
    if isinstance(address, ipaddress.IPv6Address):
        return any(_hard_blocked_single(v4) for v4 in _embedded_ipv4_targets(address))
    return False


def _is_loopback_hostname(host: str) -> bool:
    lowered = host.lower().rstrip(".")
    return lowered == "localhost" or lowered.endswith(".localhost")


def _default_dns_resolve(host: str) -> list[str]:
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    except socket.gaierror as exc:
        raise InferenceHostDenied("inference endpoint DNS lookup failed") from exc
    results: list[str] = []
    seen: set[str] = set()
    for info in infos:
        addr = info[4][0]
        if addr not in seen:
            seen.add(addr)
            results.append(addr)
    if not results:
        raise InferenceHostDenied("inference endpoint DNS returned no addresses")
    return results


def validate_inference_plugin_url(url: str) -> str:
    if type(url) is not str or not url or url != url.strip() or len(url) > 512:
        raise InferenceHostDenied("invalid inference plugin endpoint URL")
    if any(ord(ch) < 0x21 or ord(ch) > 0x7E for ch in url):
        raise InferenceHostDenied("inference plugin URL contains illegal characters")
    try:
        parsed = urlsplit(url)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError as exc:
        raise InferenceHostDenied("invalid inference plugin endpoint URL") from exc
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
        or (port is not None and not 1 <= port <= 65535)
    ):
        raise InferenceHostDenied(
            "inference plugin endpoint must be an HTTP(S) base URL without credentials, query, or fragment"
        )
    try:
        literal_raw = ipaddress.ip_address(hostname)
    except ValueError:
        literal_raw = None
    if literal_raw is not None and _hard_blocked(literal_raw):
        raise InferenceHostDenied(
            "inference target resolves to a forbidden address (link-local/metadata/multicast/reserved)"
        )
    return url.rstrip("/")


def _classify_address(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> Literal["loopback", "rfc1918", "other_private", "public"]:
    if address.is_loopback:
        return "loopback"
    if _is_rfc1918(address):
        return "rfc1918"
    if isinstance(address, ipaddress.IPv4Address) and address in _IPV4_CGNAT:
        return "other_private"
    if address.is_private or not address.is_global:
        return "other_private"
    return "public"


def resolve_pinned_inference_ips(
    host_or_url: str,
    *,
    scheme: str | None = None,
    security_profile: str | None = None,
    trusted_internal_networks: Sequence[str] | None = None,
    resolver: DnsResolver | None = None,
    is_managed_local: bool = False,
) -> tuple[str, list[str]]:
    if "://" in host_or_url:
        normalized_url = validate_inference_plugin_url(host_or_url)
        parsed = urlsplit(normalized_url)
        host = parsed.hostname or ""
        effective_scheme = (scheme or parsed.scheme).lower()
    else:
        host = host_or_url.strip()
        if not host:
            raise InferenceHostDenied("empty inference endpoint host")
        effective_scheme = (scheme or "").lower()

    profile = resolve_inference_security_profile(security_profile)
    trusted = (
        normalize_trusted_internal_networks(trusted_internal_networks)
        if trusted_internal_networks is not None
        else env_trusted_internal_networks()
    )
    trusted_host_match = _host_matches_entries(host, trusted)

    try:
        raw_ips = [
            host
            if isinstance(ipaddress.ip_address(host), ipaddress.IPv6Address)
            else str(ipaddress.ip_address(host))
        ]
    except ValueError:
        raw_ips = (resolver or _default_dns_resolve)(host)

    pinned: list[str] = []
    saw_public = False
    saw_internal = False

    for raw_ip in raw_ips:
        try:
            parsed_ip = ipaddress.ip_address(raw_ip)
            addr = _unwrap_ip(parsed_ip)
        except ValueError as exc:
            raise InferenceHostDenied(
                "inference endpoint DNS returned an invalid address"
            ) from exc
        if _hard_blocked(parsed_ip):
            raise InferenceHostDenied(
                "inference target resolves to a forbidden address (link-local/metadata/multicast/reserved)"
            )
        if isinstance(parsed_ip, ipaddress.IPv6Address) and (
            parsed_ip.ipv4_mapped is not None
            or parsed_ip in _NAT64_WELL_KNOWN
            or parsed_ip in _NAT64_LOCAL_USE
            or parsed_ip in _SIIT_TRANSLATED
            or parsed_ip.sixtofour is not None
            or parsed_ip.teredo is not None
        ):
            raise InferenceHostDenied(
                "IPv6-translated or IPv4-mapped inference targets are forbidden"
            )

        kind = _classify_address(addr)
        if kind == "public":
            saw_public = True
        else:
            saw_internal = True

        if kind == "other_private":
            if not (
                is_managed_local
                or (
                    profile == "strict"
                    and (trusted_host_match or _address_matches_entries(addr, trusted))
                )
            ):
                raise InferenceHostDenied(
                    "inference target resolves to a non-RFC1918 private network"
                )
        elif kind in {"loopback", "rfc1918"}:
            if profile == "strict" and not is_managed_local:
                if not (trusted_host_match or _address_matches_entries(addr, trusted)):
                    raise InferenceHostDenied(
                        "strict security profile blocks internal targets outside TRUSTED_INTERNAL_NETWORKS"
                    )

        pinned.append(str(addr))

    if saw_public and saw_internal:
        raise InferenceHostDenied("mixed public and internal DNS results are forbidden")
    if saw_public and effective_scheme == "http":
        raise InferenceHostDenied("public inference endpoints must use https://")
    if not pinned:
        raise InferenceHostDenied("inference target resolved to no usable addresses")
    return host, pinned


def build_pinned_network_backend(
    *,
    scheme: str | None = None,
    security_profile: str | None = None,
    trusted_internal_networks: Sequence[str] | None = None,
    resolver: DnsResolver | None = None,
    is_managed_local: bool = False,
):
    import httpcore

    class _PinnedInferenceBackend(httpcore.AsyncNetworkBackend):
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
            _, ips = resolve_pinned_inference_ips(
                host,
                scheme=scheme,
                security_profile=security_profile,
                trusted_internal_networks=trusted_internal_networks,
                resolver=resolver,
                is_managed_local=is_managed_local,
            )
            last_error: Exception | None = None
            for ip in ips:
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
            raise InferenceHostDenied("inference target could not be reached")

        async def connect_unix_socket(
            self,
            path: str,
            timeout: float | None = None,
            socket_options=None,
        ):
            raise InferenceHostDenied(
                "unix sockets are forbidden for inference plugin endpoints"
            )

        async def sleep(self, seconds: float) -> None:
            await self._inner.sleep(seconds)

    return _PinnedInferenceBackend()


@contextmanager
def _map_httpcore_exceptions():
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
    except InferenceHostDenied:
        raise
    except Exception as exc:
        mapped_exc = None
        for from_exc, to_exc in mapping.items():
            if isinstance(exc, from_exc):
                mapped_exc = to_exc
        if mapped_exc is None:
            raise
        raise mapped_exc(str(exc)) from exc


def build_pinned_http_transport(
    *,
    security_profile: str | None = None,
    trusted_internal_networks: Sequence[str] | None = None,
    resolver: DnsResolver | None = None,
    is_managed_local: bool = False,
) -> httpx.AsyncBaseTransport:
    import httpcore

    http_pool = httpcore.AsyncConnectionPool(
        network_backend=build_pinned_network_backend(
            scheme="http",
            security_profile=security_profile,
            trusted_internal_networks=trusted_internal_networks,
            resolver=resolver,
            is_managed_local=is_managed_local,
        ),
        retries=0,
    )
    https_pool = httpcore.AsyncConnectionPool(
        network_backend=build_pinned_network_backend(
            scheme="https",
            security_profile=security_profile,
            trusted_internal_networks=trusted_internal_networks,
            resolver=resolver,
            is_managed_local=is_managed_local,
        ),
        retries=0,
    )

    class _PinnedResponseStream(httpx.AsyncByteStream):
        def __init__(self, stream) -> None:
            self._stream = stream

        async def __aiter__(self):
            with _map_httpcore_exceptions():
                async for part in self._stream:
                    yield part

        async def aclose(self) -> None:
            if hasattr(self._stream, "aclose"):
                with _map_httpcore_exceptions():
                    await self._stream.aclose()

    class _PinnedInferenceTransport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            scheme = request.url.scheme.lower()
            if scheme not in {"http", "https"}:
                raise InferenceHostDenied(
                    f"unsupported inference endpoint scheme: {scheme!r}"
                )
            extensions = dict(request.extensions)
            if scheme == "https" and "sni_hostname" not in extensions:
                extensions["sni_hostname"] = request.url.raw_host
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
            pool = https_pool if scheme == "https" else http_pool
            with _map_httpcore_exceptions():
                resp = await pool.handle_async_request(req)
            if 300 <= resp.status < 400:
                if hasattr(resp.stream, "aclose"):
                    await resp.stream.aclose()
                raise InferenceHostDenied("inference endpoint redirect is forbidden")
            return httpx.Response(
                status_code=resp.status,
                headers=resp.headers,
                stream=_PinnedResponseStream(resp.stream),
                extensions=resp.extensions,
            )

        async def aclose(self) -> None:
            await http_pool.aclose()
            await https_pool.aclose()

    return _PinnedInferenceTransport()
