"""Classify model input locators against the selected backend's network position.

A remote backend cannot resolve the platform's loopback, container DNS, link-local
addresses or filesystem paths. These helpers let both the API (which rewrites
platform-owned inputs per target) and the Inference service (which fails closed
before the HTTP call) apply the same rules.
"""

from __future__ import annotations

import ipaddress
import re
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Literal
from urllib.parse import urlsplit

HostClass = Literal["loopback", "link_local", "unspecified", "container", "addressable"]

CHANNEL_PATH_PREFIX = "/inference-inputs/"
_CHANNEL_GRANT_PATH = re.compile(CHANNEL_PATH_PREFIX + r"[A-Za-z0-9_-]{16,128}")
_INLINE_IMAGE_DATA_RE = re.compile(
    r"^data:image/[a-z0-9.+-]{1,32};base64,[A-Za-z0-9+/=]+$"
)
_LOCATOR_KEYS = frozenset({"file_path", "path", "url", "uri"})
_LOCATOR_SUFFIXES = ("_url", "_uri", "_path", "_urls", "_paths")
_CONTAINER_SUFFIXES = (".docker.internal", ".svc", ".cluster.local", ".internal")


class LocatorRejected(ValueError):
    """An input locator would not be reachable, or would leak a local address."""

    def __init__(self, reason: str, locator: str) -> None:
        self.reason = reason
        self.locator = redact_locator(locator)
        super().__init__(f"{reason}: {self.locator}")


def redact_locator(value: str) -> str:
    """Keep scheme, host and path shape; drop query strings that carry signatures."""
    try:
        parts = urlsplit(value)
    except ValueError:
        return "<invalid>"
    if parts.scheme and parts.netloc:
        return f"{parts.scheme}://{parts.netloc}{parts.path[:96]}"
    return value[:96]


def classify_host(host: str | None) -> HostClass:
    if not host:
        return "unspecified"
    name = host.strip("[]").rstrip(".").lower()
    try:
        address = ipaddress.ip_address(name)
    except ValueError:
        if name == "localhost" or name.endswith(".localhost"):
            return "loopback"
        if "." not in name or name.endswith(_CONTAINER_SUFFIXES):
            return "container"
        return "addressable"
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    if address.is_unspecified:
        return "unspecified"
    if address.is_loopback:
        return "loopback"
    if address.is_link_local:
        return "link_local"
    return "addressable"


def endpoint_is_colocated(url: str) -> bool:
    """True when the backend shares the platform's host or container network."""
    return classify_host(urlsplit(url).hostname) in {"loopback", "container"}


def _is_locator_key(key: object) -> bool:
    return isinstance(key, str) and (
        key in _LOCATOR_KEYS or key.endswith(_LOCATOR_SUFFIXES)
    )


def map_locators(value: Any, transform: Callable[[str], str], *, keyed=False) -> Any:
    """Return a copy with every locator string passed through ``transform``.

    A locator is any string under a locator-named key, or any string containing a
    URL scheme separator. Other values are returned unchanged.
    """
    if isinstance(value, Mapping):
        return {
            key: map_locators(item, transform, keyed=_is_locator_key(key))
            for key, item in value.items()
        }
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        return [map_locators(item, transform, keyed=keyed) for item in value]
    if isinstance(value, str) and (keyed or "://" in value):
        return transform(value)
    return value


def check_remote_locator(
    value: str,
    *,
    allow_channel: bool,
    channel_port: int | None = None,
) -> str:
    """Reject locators a remote backend cannot resolve or must not receive."""
    if _INLINE_IMAGE_DATA_RE.fullmatch(value):
        return value
    try:
        parts = urlsplit(value)
        host = parts.hostname
        port = parts.port
    except ValueError:
        raise LocatorRejected("invalid_locator", value) from None
    if parts.scheme not in {"http", "https"} or not host:
        raise LocatorRejected("local_or_unsupported_locator", value)
    host_class = classify_host(host)
    if host_class == "addressable":
        return value
    if (
        allow_channel
        and host_class == "loopback"
        and parts.scheme == "http"
        and port
        and parts.username is None
        and parts.password is None
        and _CHANNEL_GRANT_PATH.fullmatch(parts.path)
        and not parts.query
        and not parts.fragment
        and (channel_port is None or port == channel_port)
    ):
        return value
    raise LocatorRejected(f"{host_class}_locator", value)


def guard_remote_inputs(task_inputs: Sequence[Any], endpoint_url: str) -> None:
    """Fail closed before an HTTP call hands local locators to a remote backend."""
    if endpoint_is_colocated(endpoint_url):
        return
    map_locators(
        list(task_inputs),
        lambda value: check_remote_locator(value, allow_channel=True),
    )
