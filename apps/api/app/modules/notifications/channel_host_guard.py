"""Public-only SSRF host guard and connection-time IP pinning for built-in notification drivers."""

from __future__ import annotations

import ipaddress
import re
import socket
from collections.abc import Callable, Sequence
from urllib.parse import urlsplit

_DOMAIN_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_MAX_ALLOWLIST_ENTRIES = 256
_MAX_ALLOWLIST_ENTRY_LENGTH = 253
_CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")

DnsResolver = Callable[[str], list[str]]


class ChannelHostDenied(Exception):
    """Notification target violates public-HTTPS or SSRF guard."""


class ChannelAllowlistInvalid(ValueError):
    """Notification host allowlist contains invalid syntax."""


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
        raise ChannelAllowlistInvalid("allowlist entry is too long")
    if "://" in value:
        raise ChannelAllowlistInvalid("allowlist entries cannot contain a URL scheme")
    if "*" in value:
        raise ChannelAllowlistInvalid("use a leading dot for suffix domains")
    try:
        return str(_unwrap_ip(ipaddress.ip_address(value)))
    except ValueError:
        pass
    if "/" in value:
        try:
            return str(ipaddress.ip_network(value, strict=False))
        except ValueError as exc:
            raise ChannelAllowlistInvalid("invalid CIDR entry") from exc
    if ":" in value or "\\" in value:
        raise ChannelAllowlistInvalid("domain entries cannot contain ports or paths")
    suffix = value.startswith(".")
    domain = (value[1:] if suffix else value).rstrip(".")
    if not domain:
        raise ChannelAllowlistInvalid("domain suffix cannot be empty")
    try:
        ascii_domain = domain.encode("idna").decode("ascii").lower()
    except UnicodeError as exc:
        raise ChannelAllowlistInvalid("invalid domain entry") from exc
    if len(ascii_domain) > _MAX_ALLOWLIST_ENTRY_LENGTH or any(
        not _DOMAIN_LABEL.fullmatch(label) for label in ascii_domain.split(".")
    ):
        raise ChannelAllowlistInvalid("invalid domain entry")
    return f".{ascii_domain}" if suffix else ascii_domain


def normalize_channel_allowlist(entries: Sequence[str]) -> tuple[str, ...]:
    if len(entries) > _MAX_ALLOWLIST_ENTRIES:
        raise ChannelAllowlistInvalid("allowlist has too many entries")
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


def _hard_blocked(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    unwrapped = _unwrap_ip(address)
    if (
        unwrapped.is_loopback
        or unwrapped.is_link_local
        or unwrapped.is_multicast
        or unwrapped.is_unspecified
        or unwrapped.is_reserved
        or unwrapped.is_private
        or not unwrapped.is_global
    ):
        return True
    if unwrapped.version == 4 and unwrapped in _CGNAT_NETWORK:
        return True
    return False


def _default_dns_resolve(host: str) -> list[str]:
    try:
        infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    except socket.gaierror as exc:
        raise ChannelHostDenied("channel DNS lookup failed") from exc
    results: list[str] = []
    seen: set[str] = set()
    for info in infos:
        addr = info[4][0]
        if addr not in seen:
            seen.add(addr)
            results.append(addr)
    if not results:
        raise ChannelHostDenied("channel DNS returned no addresses")
    return results


def resolve_pinned_channel_ips(
    host_or_url: str,
    *,
    allow_insecure_http_hosts: Sequence[str] = (),
    host_allowlist: Sequence[str] = (),
    resolver: DnsResolver | None = None,
) -> tuple[str, list[str]]:
    """Resolve and validate every IP at connection time, enforcing public global IPs only."""
    _ = allow_insecure_http_hosts, host_allowlist
    if "://" in host_or_url:
        parsed = urlsplit(host_or_url)
        if parsed.scheme != "https" or not parsed.hostname:
            raise ChannelHostDenied("notification channels require public HTTPS URLs")
        host = parsed.hostname
    else:
        host = host_or_url.strip()
        if not host:
            raise ChannelHostDenied("empty channel host")

    normalized_host = host.lower().rstrip(".")
    if normalized_host == "localhost" or normalized_host.endswith(".localhost"):
        raise ChannelHostDenied("localhost is forbidden for notification channels")

    try:
        raw_ips = [str(_unwrap_ip(ipaddress.ip_address(normalized_host)))]
    except ValueError:
        raw_ips = (resolver or _default_dns_resolve)(normalized_host)

    pinned: list[str] = []
    for raw_ip in raw_ips:
        try:
            addr = _unwrap_ip(ipaddress.ip_address(raw_ip))
        except ValueError as exc:
            raise ChannelHostDenied("channel DNS returned an invalid address") from exc
        if _hard_blocked(addr):
            raise ChannelHostDenied(
                "notification target resolves to a non-public address"
            )
        pinned.append(str(addr))
    if not pinned:
        raise ChannelHostDenied("channel target resolved to no usable addresses")
    return normalized_host, pinned


def build_pinned_network_backend(
    *,
    host_allowlist: Sequence[str] = (),
    resolver: DnsResolver | None = None,
):
    """Build an httpcore AsyncNetworkBackend that pins TCP dials to validated public IPs."""
    import httpcore

    class _PinnedChannelBackend(httpcore.AsyncNetworkBackend):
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
            _, ips = resolve_pinned_channel_ips(
                host,
                host_allowlist=host_allowlist,
                resolver=resolver,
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
            raise ChannelHostDenied("channel target could not be reached")

        async def connect_unix_socket(
            self,
            path: str,
            timeout: float | None = None,
            socket_options=None,
        ):
            raise ChannelHostDenied(
                "unix sockets are forbidden for notification channels"
            )

        async def sleep(self, seconds: float) -> None:
            await self._inner.sleep(seconds)

    return _PinnedChannelBackend()
