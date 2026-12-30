"""Safe materialization, resumable transfers, and atomic content-addressed local artifacts."""

from __future__ import annotations

from collections.abc import Callable, Mapping
import hashlib
import ipaddress
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import time
from typing import Any
from urllib.parse import urlsplit
from zipfile import ZipFile

import httpx
from yoao.contracts.training.observability import InputMismatchError

from .local_dataset_view import (
    LocalDatasetLoadMetrics as LocalDatasetLoadMetrics,
    LocalViewSecurityError as LocalViewSecurityError,
    LocalViewUnavailableError as LocalViewUnavailableError,
    acquire_view_pin as acquire_view_pin,
    load_frozen_dataset_view as load_frozen_dataset_view,
    release_view_pin as release_view_pin,
    renew_view_pin as renew_view_pin,
    verify_local_dataset_view as verify_local_dataset_view,
)

_CONTENT_RANGE_START_RE = re.compile(r"^bytes (\d+)-(\d+)/(\d+|\*)$")
_CHANNEL_DATA_PREFIXES = ("/training-data/inputs/", "/training-data/uploads/")


def digest_file(path: Path) -> str:
    value = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def sync_directory(path: Path) -> None:
    if os.name == "nt":
        try:
            import yoao_native

            yoao_native.fsync_path(str(path))
        except Exception:
            pass
        return
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def atomic_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    with temporary.open("w", encoding="utf-8") as target:
        json.dump(value, target, ensure_ascii=False, allow_nan=False)
        target.flush()
        os.fsync(target.fileno())
    os.replace(temporary, path)
    sync_directory(path.parent)


def should_trust_proxy_env(url: str) -> bool:
    """Bypass ambient HTTP_PROXY/HTTPS_PROXY on loopback, container DNS, and private LAN hosts."""
    host = (urlsplit(url).hostname or "").strip("[]").rstrip(".").lower()
    if not host:
        return False
    if host == "localhost" or host.endswith(".localhost") or "." not in host:
        return False
    if host.endswith((".internal", ".docker.internal", ".svc", ".cluster.local")):
        return False
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return True
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    return not (
        addr.is_loopback or addr.is_private or addr.is_link_local or addr.is_unspecified
    )


def is_restricted_channel_url(url: str) -> bool:
    parts = urlsplit(url)
    host = (parts.hostname or "").strip("[]").lower()
    if host not in {"127.0.0.1", "localhost", "::1"}:
        return False
    return parts.path.startswith(_CHANNEL_DATA_PREFIXES)


def extract_dataset_archive(
    archive: Path, destination: Path, *, require_data_yaml: bool = True
) -> Path:
    destination.mkdir(parents=True, exist_ok=False)
    total = 0
    with ZipFile(archive) as package:
        entries = package.infolist()
        if len(entries) > 50000:
            raise ValueError("Too many dataset archive entries")
        names = set()
        for entry in entries:
            path = PurePosixPath(entry.filename)
            total += entry.file_size
            mode = entry.external_attr >> 16
            if (
                path.is_absolute()
                or ".." in path.parts
                or "\\" in entry.filename
                or entry.filename in names
                or stat.S_ISLNK(mode)
                or total > 24 * 1024**3
                or entry.flag_bits & 1
            ):
                raise ValueError("Unsafe dataset archive entry")
            names.add(entry.filename)
        for entry in entries:
            target = destination.joinpath(*PurePosixPath(entry.filename).parts)
            if entry.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with package.open(entry) as source, target.open("xb") as output:
                    shutil.copyfileobj(source, output, length=1024 * 1024)
    if require_data_yaml:
        yaml_path = destination / "data.yaml"
        if not yaml_path.is_file():
            raise ValueError("Dataset is missing data.yaml")
        return yaml_path.resolve()
    return destination.resolve()


def immutable_copy(source: Path, destination: Path) -> dict:
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        if destination.is_symlink() or digest_file(source) != digest_file(destination):
            raise ValueError("Immutable checkpoint already has different content")
    else:
        temporary = destination.with_suffix(destination.suffix + ".tmp")
        with source.open("rb") as original, temporary.open("wb") as copy:
            shutil.copyfileobj(original, copy, length=1024 * 1024)
            copy.flush()
            os.fsync(copy.fileno())
        os.replace(temporary, destination)
        sync_directory(destination.parent)
    return {
        "name": destination.name,
        "sha256": digest_file(destination),
        "size_bytes": destination.stat().st_size,
    }


def _prepare_part_file(
    part_path: Path,
    meta_path: Path,
    *,
    expected_sha: str,
    exact_size: int | None,
) -> int:
    expected_meta = {"expected_sha256": expected_sha, "exact_size": exact_size}
    if part_path.is_symlink() or meta_path.is_symlink():
        part_path.unlink(missing_ok=True)
        meta_path.unlink(missing_ok=True)
        return 0
    if part_path.is_file() and meta_path.is_file():
        try:
            recorded = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            recorded = None
        if recorded == expected_meta:
            current_size = part_path.stat().st_size
            if exact_size is None or current_size <= exact_size:
                return current_size
    part_path.unlink(missing_ok=True)
    atomic_json(meta_path, expected_meta)
    return 0


def resumable_download(
    url: str,
    path: Path,
    expected_sha: str,
    maximum: int,
    *,
    exact_size: int | None = None,
    executor_token: str | None = None,
    on_abort_check: Callable[[], None] | None = None,
    max_retries: int = 4,
    retry_backoff_seconds: float = 0.25,
    timeout: float = 60.0,
    transport: httpx.BaseTransport | None = None,
) -> int:
    """Download ``url`` with HTTP Range resume, strict SHA-256 verification, and atomic commit.

    Returns the number of bytes transferred over HTTP during this call.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    if (
        path.is_file()
        and not path.is_symlink()
        and (exact_size is None or path.stat().st_size == exact_size)
        and digest_file(path) == expected_sha
    ):
        return 0

    part_path = path.with_name(path.name + ".part")
    meta_path = path.with_name(path.name + ".part.meta")
    bytes_transferred = 0
    trust_env = should_trust_proxy_env(url)
    base_headers: dict[str, str] = {}
    if executor_token and is_restricted_channel_url(url):
        base_headers["X-Training-Executor-Token"] = executor_token

    attempt = 0
    while True:
        if on_abort_check is not None:
            on_abort_check()
        offset = _prepare_part_file(
            part_path,
            meta_path,
            expected_sha=expected_sha,
            exact_size=exact_size,
        )
        if exact_size is not None and offset == exact_size and part_path.is_file():
            if digest_file(part_path) == expected_sha:
                os.replace(part_path, path)
                meta_path.unlink(missing_ok=True)
                sync_directory(path.parent)
                return bytes_transferred
            part_path.unlink(missing_ok=True)
            offset = 0

        req_headers = dict(base_headers)
        if offset > 0:
            req_headers["Range"] = f"bytes={offset}-"

        client_kwargs: dict[str, Any] = {
            "timeout": timeout,
            "trust_env": trust_env,
        }
        if transport is not None:
            client_kwargs["transport"] = transport

        try:
            with httpx.Client(**client_kwargs) as client:
                with client.stream("GET", url, headers=req_headers) as response:
                    if response.status_code == 416 and offset > 0:
                        part_path.unlink(missing_ok=True)
                        attempt += 1
                        if attempt > max_retries:
                            response.raise_for_status()
                        continue
                    response.raise_for_status()
                    append_mode = False
                    if offset > 0 and response.status_code == 206:
                        cr = response.headers.get("Content-Range", "")
                        match = _CONTENT_RANGE_START_RE.fullmatch(cr.strip())
                        if match is not None and int(match.group(1)) == offset:
                            append_mode = True
                    if not append_mode:
                        offset = 0
                    mode = "ab" if append_mode else "wb"
                    size = offset
                    with part_path.open(mode) as target:
                        for chunk in response.iter_bytes(1024 * 1024):
                            if on_abort_check is not None:
                                on_abort_check()
                            if not chunk:
                                continue
                            size += len(chunk)
                            bytes_transferred += len(chunk)
                            if size > maximum or (
                                exact_size is not None and size > exact_size
                            ):
                                part_path.unlink(missing_ok=True)
                                meta_path.unlink(missing_ok=True)
                                raise InputMismatchError(
                                    "Downloaded input exceeds its frozen size limit"
                                )
                            target.write(chunk)
                        target.flush()
                        os.fsync(target.fileno())
            if exact_size is not None and part_path.stat().st_size < exact_size:
                raise httpx.ReadError("Incomplete download stream before exact_size")
            actual_size = part_path.stat().st_size
            actual_sha = digest_file(part_path)
            if actual_sha != expected_sha or (
                exact_size is not None and actual_size != exact_size
            ):
                part_path.unlink(missing_ok=True)
                meta_path.unlink(missing_ok=True)
                raise InputMismatchError(
                    "Downloaded input digest or size differs from the frozen configuration"
                )
            os.replace(part_path, path)
            meta_path.unlink(missing_ok=True)
            sync_directory(path.parent)
            return bytes_transferred
        except (httpx.TransportError, OSError) as exc:
            if isinstance(exc, InputMismatchError):
                raise
            attempt += 1
            if attempt > max_retries:
                raise
            if retry_backoff_seconds > 0:
                time.sleep(retry_backoff_seconds * min(attempt, 4))


def resumable_upload(
    path: Path,
    spec: Mapping[str, Any],
    target: Mapping[str, Any],
    *,
    executor_token: str | None = None,
    chunk_bytes: int = 2 * 1024 * 1024,
    timeout: float = 120.0,
    max_retries: int = 4,
    retry_backoff_seconds: float = 0.25,
    on_abort_check: Callable[[], None] | None = None,
    transport: httpx.BaseTransport | None = None,
) -> tuple[httpx.Response, int]:
    """Upload an immutable artifact with chunked offset resumption when supported."""
    expected_sha = str(spec["sha256"])
    total_size = int(spec["size_bytes"])
    if (
        not path.is_file()
        or path.is_symlink()
        or path.stat().st_size != total_size
        or digest_file(path) != expected_sha
    ):
        raise ValueError("Local immutable artifact changed or is missing")

    url = str(target["url"])
    trust_env = should_trust_proxy_env(url)
    target_headers = dict(target.get("headers") or {})
    if executor_token and is_restricted_channel_url(url):
        target_headers.setdefault("X-Training-Executor-Token", executor_token)

    client_kwargs: dict[str, Any] = {
        "timeout": timeout,
        "trust_env": trust_env,
    }
    if transport is not None:
        client_kwargs["transport"] = transport

    if not target.get("resumable"):
        if on_abort_check is not None:
            on_abort_check()
        if transport is None:
            with path.open("rb") as source:
                response = httpx.put(
                    url,
                    content=source,
                    headers={**target_headers, "Content-Length": str(total_size)},
                    timeout=timeout,
                    trust_env=trust_env,
                )
            return response, total_size
        with httpx.Client(**client_kwargs) as client, path.open("rb") as source:
            response = client.put(
                url,
                content=source,
                headers={**target_headers, "Content-Length": str(total_size)},
            )
        return response, total_size

    def confirmed(response: httpx.Response) -> bool:
        return (
            response.headers.get("X-YOAO-Upload-Confirmed", "").lower() == "true"
            and response.headers.get("Upload-Offset") == str(total_size)
            and response.headers.get("Upload-Length") == str(total_size)
        )

    bytes_sent = 0
    attempt = 0
    effective_chunk = max(64 * 1024, int(chunk_bytes))
    with httpx.Client(**client_kwargs) as client:
        while True:
            if on_abort_check is not None:
                on_abort_check()
            try:
                head_resp = client.head(url, headers=target_headers)
                if head_resp.status_code >= 400:
                    return head_resp, bytes_sent
                if confirmed(head_resp):
                    return head_resp, bytes_sent
                raw_offset = head_resp.headers.get("Upload-Offset", "")
                if (
                    not raw_offset.isdecimal()
                    or int(raw_offset) >= total_size
                    or head_resp.headers.get("Upload-Length") != str(total_size)
                ):
                    raise httpx.RemoteProtocolError(
                        "Upload offset lacks a matching receipt"
                    )
                offset = int(raw_offset)

                last_resp: httpx.Response = head_resp
                with path.open("rb") as source:
                    source.seek(offset)
                    while offset < total_size:
                        if on_abort_check is not None:
                            on_abort_check()
                        to_read = min(effective_chunk, total_size - offset)
                        piece = source.read(to_read)
                        if len(piece) != to_read:
                            raise ValueError("Unexpected short read on local artifact")
                        end = offset + to_read - 1
                        put_headers = {
                            **target_headers,
                            "Content-Length": str(to_read),
                            "Content-Range": f"bytes {offset}-{end}/{total_size}",
                        }
                        last_resp = client.put(url, content=piece, headers=put_headers)
                        if (
                            last_resp.status_code == 409
                            and "Upload-Offset" in last_resp.headers
                        ):
                            server_off = int(last_resp.headers["Upload-Offset"])
                            if not offset < server_off < total_size:
                                raise httpx.RemoteProtocolError(
                                    "Upload offset requires reconciliation"
                                )
                            offset = server_off
                            source.seek(offset)
                            continue
                        if last_resp.status_code >= 400:
                            return last_resp, bytes_sent
                        bytes_sent += to_read
                        offset = end + 1
                if not confirmed(last_resp):
                    raise httpx.RemoteProtocolError(
                        "Upload publication was not confirmed"
                    )
                return last_resp, bytes_sent
            except (httpx.TransportError, OSError):
                attempt += 1
                if attempt > max_retries:
                    raise
                if retry_backoff_seconds > 0:
                    time.sleep(retry_backoff_seconds * min(attempt, 4))
