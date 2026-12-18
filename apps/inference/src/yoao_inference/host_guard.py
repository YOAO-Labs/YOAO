"""SSRF host guard and connection-time IP pinning for external inference plugins."""

from __future__ import annotations

import ipaddress
import json
import os
import re
import socket
from collections.abc import Callable, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Literal
from urllib.parse import urlsplit

import httpx

INFERENCE_PLUGIN_PRIVATE_HOST_ALLOWLIST_ENV = "INFERENCE_PLUGIN_PRIVATE_HOST_ALLOWLIST"
INFERENCE_PLUGIN_LOOPBACK_HOST_ALLOWLIST_ENV = (
    "INFERENCE_PLUGIN_LOOPBACK_HOST_ALLOWLIST"
)

_DOMAIN_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_IPV4_THIS_NETWORK = ipaddress.IPv4Network("0.0.0.0/8")
_CLOUD_METADATA_IPV4 = ipaddress.IPv4Address("100.100.100.200")
_MAX_ALLOWLIST_ENTRIES = 256
_MAX_ALLOWLIST_ENTRY_LENGTH = 253

EgressPurpose = Literal["inference", "observation", "tracking", "control", "weights"]
SecurityProfile = Literal["strict", "lan"]
VALID_EGRESS_PURPOSES: frozenset[str] = frozenset(
    {"inference", "observation", "tracking", "control", "weights"}
)

DnsResolver = Callable[[str], list[str]]


class InferenceHostDenied(Exception):
    """Inference plugin endpoint violates scheme, allowlist, or SSRF guard."""


class InferenceAllowlistInvalid(ValueError):
    """Inference plugin host allowlist contains invalid syntax."""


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
        raise InferenceAllowlistInvalid("allowlist entry is too long")
    if "://" in value:
        raise InferenceAllowlistInvalid("allowlist entries cannot contain a URL scheme")
    if "*" in value:
        raise InferenceAllowlistInvalid("use a leading dot for suffix domains")
    try:
        return str(_unwrap_ip(ipaddress.ip_address(value)))
    except ValueError:
        pass
    if "/" in value:
        try:
            return str(ipaddress.ip_network(value, strict=False))
        except ValueError as exc:
            raise InferenceAllowlistInvalid("invalid CIDR entry") from exc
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
    if len(ascii_domain) > _MAX_ALLOWLIST_ENTRY_LENGTH or any(
        not _DOMAIN_LABEL.fullmatch(label) for label in ascii_domain.split(".")
    ):
        raise InferenceAllowlistInvalid("invalid domain entry")
    return f".{ascii_domain}" if suffix else ascii_domain


def parse_allowlist_env(raw: str | Sequence[str] | None) -> tuple[str, ...]:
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
                raise InferenceAllowlistInvalid("invalid JSON allowlist") from exc
            if not isinstance(loaded, list) or any(
                not isinstance(item, str) for item in loaded
            ):
                raise InferenceAllowlistInvalid("allowlist JSON must be a string list")
            return normalize_inference_allowlist(loaded)
        return normalize_inference_allowlist(text.split(","))
    return normalize_inference_allowlist(raw)


def normalize_inference_allowlist(entries: Sequence[str]) -> tuple[str, ...]:
    if len(entries) > _MAX_ALLOWLIST_ENTRIES:
        raise InferenceAllowlistInvalid("allowlist has too many entries")
    normalized: list[str] = []
    seen: set[str] = set()
    for entry in entries:
        value = _normalize_entry(entry)
        if value and value not in seen:
            seen.add(value)
            normalized.append(value)
    return tuple(normalized)


def env_host_allowlists() -> tuple[tuple[str, ...], tuple[str, ...]]:
    return (
        parse_allowlist_env(
            os.environ.get(INFERENCE_PLUGIN_PRIVATE_HOST_ALLOWLIST_ENV)
        ),
        parse_allowlist_env(
            os.environ.get(INFERENCE_PLUGIN_LOOPBACK_HOST_ALLOWLIST_ENV)
        ),
    )


def is_direct_plugin_extra_params(extra_params: object) -> bool:
    if not isinstance(extra_params, Mapping):
        return False
    plugin = extra_params.get("plugin")
    if not isinstance(plugin, Mapping):
        return False
    manifest = plugin.get("manifest")
    return (
        plugin.get("execution_mode") == "direct"
        and isinstance(manifest, Mapping)
        and manifest.get("execution_mode") == "direct"
    )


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


def _hard_blocked(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    unwrapped = _unwrap_ip(address)
    if unwrapped.is_loopback:
        return False
    if isinstance(unwrapped, ipaddress.IPv4Address) and (
        unwrapped in _IPV4_THIS_NETWORK or unwrapped == _CLOUD_METADATA_IPV4
    ):
        return True
    return (
        unwrapped.is_link_local
        or unwrapped.is_multicast
        or unwrapped.is_unspecified
        or unwrapped.is_reserved
    )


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
    """Validate URL shape and scheme for an inference plugin endpoint."""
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
    return url.rstrip("/")


@dataclass(frozen=True)
class ScopedEgressTarget:
    scheme: Literal["http", "https"]
    host: str
    port: int
    base_path: str = ""
    purposes: tuple[str, ...] = (
        "inference",
        "observation",
        "tracking",
        "control",
        "weights",
    )
    allow_loopback: bool = False
    project_id: str | None = None
    policy_revision: str = ""

    def matches(
        self, *, scheme: str, host: str, port: int, path: str, purpose: str
    ) -> bool:
        if purpose not in self.purposes:
            return False
        if scheme != self.scheme or port != self.port:
            return False
        normalized_host = host.lower().rstrip(".")
        try:
            normalized_host = str(_unwrap_ip(ipaddress.ip_address(normalized_host)))
        except ValueError:
            pass
        if normalized_host != self.host:
            return False
        if not self.base_path:
            return True
        clean_path = path or "/"
        return clean_path == self.base_path or clean_path.startswith(
            f"{self.base_path}/"
        )


@dataclass(frozen=True)
class EgressPolicyContext:
    security_profile: SecurityProfile = "strict"
    policy_revision: str = ""
    expected_policy_revision: str | None = None
    deployment_deny_hosts: tuple[str, ...] = ()
    private_host_allowlist: tuple[str, ...] = ()
    loopback_host_allowlist: tuple[str, ...] = ()
    scoped_targets: tuple[ScopedEgressTarget, ...] = ()
    project_targets: tuple[ScopedEgressTarget, ...] | None = None


def parse_scoped_egress_target(
    url: str,
    *,
    purposes: Sequence[str] = (
        "inference",
        "observation",
        "tracking",
        "control",
        "weights",
    ),
    allow_http: bool = False,
    allow_loopback: bool = False,
    project_id: str | None = None,
    policy_revision: str = "",
) -> ScopedEgressTarget:
    normalized_url = validate_inference_plugin_url(url)
    parsed = urlsplit(normalized_url)
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"}:
        raise InferenceHostDenied("scoped target must use http or https")
    if scheme == "http" and not allow_http:
        raise InferenceHostDenied(
            "plaintext HTTP target requires explicit risk confirmation"
        )
    if project_id is not None and (scheme != "https" or allow_loopback):
        raise InferenceHostDenied(
            "project-scoped targets require HTTPS and forbid loopback"
        )
    raw_host = (parsed.hostname or "").lower().rstrip(".")
    if not raw_host or "/" in raw_host or "*" in raw_host:
        raise InferenceHostDenied(
            "scoped target must name a single host or IP, not a CIDR or wildcard"
        )
    try:
        addr = _unwrap_ip(ipaddress.ip_address(raw_host))
        if _hard_blocked(addr):
            raise InferenceHostDenied(
                "scoped target cannot authorize a hard-blocked address"
            )
        if addr.is_loopback and not allow_loopback:
            raise InferenceHostDenied(
                "loopback target requires explicit loopback authorization"
            )
        host = str(addr)
    except ValueError:
        if _is_loopback_hostname(raw_host) and not allow_loopback:
            raise InferenceHostDenied(
                "loopback hostname requires explicit loopback authorization"
            )
        host = raw_host
    port = (
        parsed.port if parsed.port is not None else (443 if scheme == "https" else 80)
    )
    raw_path = (parsed.path or "").rstrip("/")
    if ".." in raw_path.split("/"):
        raise InferenceHostDenied("scoped target base path cannot contain '..'")
    clean_purposes = tuple(dict.fromkeys(purposes))
    if not clean_purposes or any(
        p not in VALID_EGRESS_PURPOSES for p in clean_purposes
    ):
        raise InferenceHostDenied("scoped target specifies an unsupported purpose")
    return ScopedEgressTarget(
        scheme="https" if scheme == "https" else "http",
        host=host,
        port=port,
        base_path=raw_path,
        purposes=clean_purposes,
        allow_loopback=allow_loopback,
        project_id=project_id,
        policy_revision=policy_revision,
    )


def authorize_inference_egress(
    url: str,
    *,
    purpose: str = "inference",
    policy: EgressPolicyContext,
    resolver: DnsResolver | None = None,
) -> tuple[str, list[str]]:
    if purpose not in VALID_EGRESS_PURPOSES:
        raise InferenceHostDenied(f"unsupported egress purpose: {purpose}")
    if policy.expected_policy_revision is not None:
        if (
            not policy.policy_revision
            or policy.policy_revision != policy.expected_policy_revision
        ):
            raise InferenceHostDenied("egress policy revision is stale or unconfirmed")

    normalized_url = validate_inference_plugin_url(url)
    parsed = urlsplit(normalized_url)
    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower().rstrip(".")
    port = (
        parsed.port if parsed.port is not None else (443 if scheme == "https" else 80)
    )
    path = parsed.path or "/"

    deny_entries = normalize_inference_allowlist(policy.deployment_deny_hosts)
    if _host_matches_entries(host, deny_entries):
        raise InferenceHostDenied("target host is denied by deployment policy")

    if policy.project_targets is not None:
        if scheme != "https":
            raise InferenceHostDenied("project-scoped direct inference requires HTTPS")
        if _is_loopback_hostname(host):
            raise InferenceHostDenied(
                "project-scoped direct inference forbids loopback targets"
            )
        if not any(
            target.matches(
                scheme=scheme, host=host, port=port, path=path, purpose=purpose
            )
            for target in policy.project_targets
        ):
            raise InferenceHostDenied(
                "target is outside the project's pre-authorized exact HTTPS scope"
            )

    matched_scoped = [
        target
        for target in policy.scoped_targets
        if target.matches(
            scheme=scheme, host=host, port=port, path=path, purpose=purpose
        )
    ]

    normalized_private = normalize_inference_allowlist(policy.private_host_allowlist)
    normalized_loopback = normalize_inference_allowlist(policy.loopback_host_allowlist)
    scoped_allows_loopback = any(t.allow_loopback for t in matched_scoped)
    scoped_allows_private = len(matched_scoped) > 0

    private_host_allowed = scoped_allows_private or _host_matches_entries(
        host, normalized_private
    )
    loopback_host_allowed = scoped_allows_loopback or _host_matches_entries(
        host, normalized_loopback
    )

    if _is_loopback_hostname(host) and not loopback_host_allowed:
        raise InferenceHostDenied(
            "inference loopback host requires explicit loopback authorization"
        )

    try:
        raw_ips = [str(_unwrap_ip(ipaddress.ip_address(host)))]
    except ValueError:
        raw_ips = (resolver or _default_dns_resolve)(host)

    pinned: list[str] = []
    for raw_ip in raw_ips:
        try:
            addr = _unwrap_ip(ipaddress.ip_address(raw_ip))
        except ValueError as exc:
            raise InferenceHostDenied(
                "inference endpoint DNS returned an invalid address"
            ) from exc
        if _hard_blocked(addr):
            raise InferenceHostDenied(
                "inference target resolves to a forbidden address (link-local/metadata/multicast/reserved)"
            )
        if _address_matches_entries(addr, deny_entries):
            raise InferenceHostDenied(
                "inference target resolves to a deployment-denied address"
            )
        if addr.is_loopback:
            if policy.project_targets is not None:
                raise InferenceHostDenied(
                    "project-scoped direct inference forbids loopback addresses"
                )
            if not (
                loopback_host_allowed
                or _address_matches_entries(addr, normalized_loopback)
            ):
                raise InferenceHostDenied(
                    "inference target resolves to a loopback address not explicitly authorized"
                )
        elif addr.is_private or not addr.is_global:
            if not (
                private_host_allowed
                or _address_matches_entries(addr, normalized_private)
            ):
                raise InferenceHostDenied(
                    "inference target resolves to a private network not explicitly authorized"
                )
        pinned.append(str(addr))
    if not pinned:
        raise InferenceHostDenied("inference target resolved to no usable addresses")
    return host, pinned


def resolve_pinned_inference_ips(
    host_or_url: str,
    *,
    private_host_allowlist: Sequence[str] = (),
    loopback_host_allowlist: Sequence[str] = (),
    resolver: DnsResolver | None = None,
    enforce_private_and_loopback: bool = True,
) -> tuple[str, list[str]]:
    """Resolve and validate every IP at connection time, returning (host, pinned_ips)."""
    if "://" in host_or_url:
        normalized_url = validate_inference_plugin_url(host_or_url)
        host = urlsplit(normalized_url).hostname or ""
    else:
        host = host_or_url.strip()
        if not host:
            raise InferenceHostDenied("empty inference endpoint host")

    normalized_private = normalize_inference_allowlist(private_host_allowlist)
    normalized_loopback = normalize_inference_allowlist(loopback_host_allowlist)
    private_host_allowed = _host_matches_entries(host, normalized_private)
    loopback_host_allowed = _host_matches_entries(host, normalized_loopback)

    if enforce_private_and_loopback and _is_loopback_hostname(host):
        if not loopback_host_allowed:
            raise InferenceHostDenied(
                "inference loopback host requires explicit INFERENCE_PLUGIN_LOOPBACK_HOST_ALLOWLIST entry"
            )

    try:
        raw_ips = [str(_unwrap_ip(ipaddress.ip_address(host)))]
    except ValueError:
        raw_ips = (resolver or _default_dns_resolve)(host)

    pinned: list[str] = []
    for raw_ip in raw_ips:
        try:
            addr = _unwrap_ip(ipaddress.ip_address(raw_ip))
        except ValueError as exc:
            raise InferenceHostDenied(
                "inference endpoint DNS returned an invalid address"
            ) from exc
        if _hard_blocked(addr):
            raise InferenceHostDenied(
                "inference target resolves to a forbidden address (link-local/metadata/multicast/reserved)"
            )
        if enforce_private_and_loopback:
            if addr.is_loopback:
                if not (
                    loopback_host_allowed
                    or _address_matches_entries(addr, normalized_loopback)
                ):
                    raise InferenceHostDenied(
                        "inference target resolves to a loopback address not in INFERENCE_PLUGIN_LOOPBACK_HOST_ALLOWLIST"
                    )
            elif addr.is_private or not addr.is_global:
                if not (
                    private_host_allowed
                    or _address_matches_entries(addr, normalized_private)
                ):
                    raise InferenceHostDenied(
                        "inference target resolves to a private network not in INFERENCE_PLUGIN_PRIVATE_HOST_ALLOWLIST"
                    )
        pinned.append(str(addr))
    if not pinned:
        raise InferenceHostDenied("inference target resolved to no usable addresses")
    return host, pinned


def build_pinned_network_backend(
    *,
    private_host_allowlist: Sequence[str] = (),
    loopback_host_allowlist: Sequence[str] = (),
    resolver: DnsResolver | None = None,
    enforce_private_and_loopback: bool = True,
):
    """Build an httpcore AsyncNetworkBackend that pins TCP dials to validated IPs."""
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
                private_host_allowlist=private_host_allowlist,
                loopback_host_allowlist=loopback_host_allowlist,
                resolver=resolver,
                enforce_private_and_loopback=enforce_private_and_loopback,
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
    private_host_allowlist: Sequence[str] = (),
    loopback_host_allowlist: Sequence[str] = (),
    resolver: DnsResolver | None = None,
    enforce_private_and_loopback: bool = True,
    policy: EgressPolicyContext | None = None,
    purpose: str = "inference",
) -> httpx.AsyncBaseTransport:
    """Build an httpx AsyncBaseTransport backed by the IP-pinning network backend."""
    import httpcore

    effective_private = (
        policy.private_host_allowlist if policy is not None else private_host_allowlist
    )
    effective_loopback = (
        policy.loopback_host_allowlist
        if policy is not None
        else loopback_host_allowlist
    )
    if policy is not None and policy.scoped_targets:
        scoped_hosts = tuple(t.host for t in policy.scoped_targets)
        effective_private = (*effective_private, *scoped_hosts)
        scoped_loopback = tuple(
            t.host for t in policy.scoped_targets if t.allow_loopback
        )
        effective_loopback = (*effective_loopback, *scoped_loopback)

    backend = build_pinned_network_backend(
        private_host_allowlist=effective_private,
        loopback_host_allowlist=effective_loopback,
        resolver=resolver,
        enforce_private_and_loopback=enforce_private_and_loopback,
    )
    pool = httpcore.AsyncConnectionPool(
        network_backend=backend,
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
            if policy is not None:
                authorize_inference_egress(
                    str(request.url),
                    purpose=purpose,
                    policy=policy,
                    resolver=resolver,
                )
            extensions = dict(request.extensions)
            if request.url.scheme == "https" and "sni_hostname" not in extensions:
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
            with _map_httpcore_exceptions():
                resp = await pool.handle_async_request(req)
            return httpx.Response(
                status_code=resp.status,
                headers=resp.headers,
                stream=_PinnedResponseStream(resp.stream),
                extensions=resp.extensions,
            )

        async def aclose(self) -> None:
            await pool.aclose()

    return _PinnedInferenceTransport()
