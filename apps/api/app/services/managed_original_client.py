"""Same-origin transport for verified managed originals."""

from __future__ import annotations

import threading
from urllib.parse import urlsplit

import boto3
from botocore.config import Config

from app.config import settings
from app.services import storage_access
from app.services.content_snapshot import ContentError

_CLIENT_CACHE: dict[tuple[str, str, str, int], object] = {}
_CLIENT_CACHE_LOCK = threading.Lock()


class _PooledClientProxy:
    """Delegate S3 calls to a warm pooled client while making close() safe per operation."""

    __slots__ = ("_client",)

    def __init__(self, client):
        self._client = client

    def __getattr__(self, name: str):
        return getattr(self._client, name)

    def close(self) -> None:
        return None


def _get_or_create_pooled_client(
    endpoint: str,
    access_key: str,
    secret_key: str,
    read_timeout: int,
):
    key = (endpoint, access_key, secret_key, read_timeout)
    cached = _CLIENT_CACHE.get(key)
    if cached is not None:
        return cached
    with _CLIENT_CACHE_LOCK:
        cached = _CLIENT_CACHE.get(key)
        if cached is not None:
            return cached
        target = urlsplit(endpoint)

        def guard(request, **kwargs):
            destination = urlsplit(request.url)
            if (destination.scheme, destination.netloc) != (
                target.scheme,
                target.netloc,
            ):
                raise ContentError("managed_original_redirect_denied")

        client = boto3.client(
            "s3",
            endpoint_url=endpoint,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            config=Config(
                connect_timeout=2,
                read_timeout=read_timeout,
                retries={"total_max_attempts": 1, "mode": "standard"},
                s3={"addressing_style": "path"},
                proxies={},
                signature_version="s3v4",
                max_pool_connections=32,
            ),
        )
        client.meta.events.register("before-send.s3", guard)
        _CLIENT_CACHE[key] = client
        return client


def create_client(*, timeout_seconds=60):
    """Return a nonretrying, same-origin S3 client backed by a warm connection pool."""
    endpoint = (
        f"{'https' if settings.minio_use_ssl else 'http'}://{settings.minio_endpoint}"
    )
    read_timeout = max(10, min(timeout_seconds, 3600))
    try:
        client = _get_or_create_pooled_client(
            endpoint,
            settings.minio_access_key,
            settings.minio_secret_key,
            read_timeout,
        )
        return _PooledClientProxy(client)
    except BaseException:
        raise storage_access.mark_unsettled(
            ContentError("managed_original_client_unknown", 503)
        ) from None
