from __future__ import annotations

import hashlib
import io
import zipfile
from types import SimpleNamespace

import httpx
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import FastAPI

from app.api.v1.plugins import router
from app.config import settings
from app.db.enums import UserRole
from app.deps import get_current_user
from app.services.plugin_bundle_verifier import (
    MAX_WORKBENCH_BUNDLE_BYTES,
    verify_workbench_plugin_bundle,
)
from app.services.plugin_url_inspector import default_http_fetcher, inspect_plugin_url
from app.services.workbench_plugin_url import (
    WorkbenchDownloadError,
    download_workbench_bundle,
)
from tests.test_workbench_plugin_lifecycle import _make_manifest, _pack_signed_bundle


@pytest.fixture
def signed_bundle(monkeypatch):
    monkeypatch.setattr(settings, "plugin_allow_unverified_third_party", True)
    monkeypatch.setattr(settings, "plugin_revoked_key_fingerprints", "")
    return _pack_signed_bundle(_make_manifest(), Ed25519PrivateKey.generate())


@pytest.mark.asyncio
async def test_workbench_repo_pins_inspected_manifest_and_fetches_only_its_siblings(
    signed_bundle,
):
    with zipfile.ZipFile(io.BytesIO(signed_bundle)) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}
    base = "https://raw.githubusercontent.com/acme/panels/v1/text"
    fetched = []

    async def fetch(url, limit):
        assert url.startswith(base + "/")
        name = url[len(base) + 1 :]
        fetched.append(name)
        if name not in files:
            return 404, b""
        assert len(files[name]) <= limit
        return 200, files[name]

    source = "https://github.com/acme/panels/tree/v1/text"
    inspected = await inspect_plugin_url(source, fetcher=fetch)
    assert inspected.ok
    assert (
        inspected.manifest_sha256 == hashlib.sha256(files["manifest.json"]).hexdigest()
    )
    fetched.clear()
    bundle = await download_workbench_bundle(
        source, fetcher=fetch, expected_manifest_sha256=inspected.manifest_sha256
    )
    assert sorted(fetched) == sorted(files)
    checked = verify_workbench_plugin_bundle(bundle, "text.zip", install_source=source)
    assert checked.can_install
    assert checked.confirmation["source_label"] == source
    assert checked.scripts["text-lens"][3] == files["panel.worker.js"]

    fetched.clear()
    files["manifest.json"] = files["manifest.json"].replace(b"1.0.0", b"1.1.0")
    with pytest.raises(WorkbenchDownloadError) as changed:
        await download_workbench_bundle(
            source, fetcher=fetch, expected_manifest_sha256=inspected.manifest_sha256
        )
    assert changed.value.status == 409
    assert fetched == ["manifest.json"]


@pytest.mark.asyncio
async def test_workbench_url_refuses_missing_signature_and_wrong_worker(signed_bundle):
    with zipfile.ZipFile(io.BytesIO(signed_bundle)) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}
    source = "https://plugins.example.org/lens/manifest.json"

    async def fetch(url, _limit):
        body = files.get(url.rsplit("/", 1)[1])
        return (200, body) if body else (404, b"")

    signature = files.pop("manifest.sig.json")
    with pytest.raises(WorkbenchDownloadError, match="manifest.sig.json"):
        await download_workbench_bundle(source, fetcher=fetch)
    files["manifest.sig.json"] = signature
    files["panel.worker.js"] = b"x" * len(files["panel.worker.js"])
    with pytest.raises(WorkbenchDownloadError, match="摘要"):
        await download_workbench_bundle(source, fetcher=fetch)


@pytest.mark.asyncio
async def test_workbench_url_checks_archive_size_type_and_internal_egress(
    signed_bundle,
):
    source = "http://10.24.8.15/plugins/lens.zip"
    downloads = []
    response = (200, signed_bundle)

    async def fetch(url, limit):
        downloads.append(url)
        assert limit == MAX_WORKBENCH_BUNDLE_BYTES
        return response

    for bad in (
        source,
        "http://169.254.169.254/archive.zip",
        "https://localhost/archive.zip",
        "https://admin:secret@plugins.example.org/archive.zip",
        "https://plugins.example.org/archive.zip?token=secret",
    ):
        with pytest.raises(WorkbenchDownloadError):
            await download_workbench_bundle(
                bad, allow_internal=bad != source, fetcher=fetch
            )
    with pytest.raises(WorkbenchDownloadError):
        await download_workbench_bundle(
            source, allow_internal=True, security_profile="strict", fetcher=fetch
        )
    assert not downloads
    assert (
        await download_workbench_bundle(source, allow_internal=True, fetcher=fetch)
        == signed_bundle
    )
    assert downloads == [source]
    for response in [
        (302, b""),
        (200, b"not a plugin"),
        (200, b"x" * (MAX_WORKBENCH_BUNDLE_BYTES + 1)),
    ]:
        with pytest.raises(WorkbenchDownloadError):
            await download_workbench_bundle(source, allow_internal=True, fetcher=fetch)


@pytest.mark.asyncio
async def test_workbench_fetch_rejects_loopback_dns_and_stops_at_limit(monkeypatch):
    import asyncio

    host = "plugins.example.org"
    addresses = ["127.0.0.1"]
    streamed = []

    async def resolve(name, *_args, **_kwargs):
        assert name == host
        return [(None, None, None, None, (ip, 443)) for ip in addresses]

    class Stream(httpx.AsyncByteStream):
        async def __aiter__(self):
            for chunk in (b"123", b"456", b"789"):
                streamed.append(chunk)
                yield chunk

    def transport(*, resolver, **_kwargs):
        assert resolver(host) == ["93.184.216.34"]
        return httpx.MockTransport(lambda _: httpx.Response(200, stream=Stream()))

    monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", resolve)
    monkeypatch.setattr(
        "app.services.plugin_url_inspector.build_pinned_http_transport", transport
    )
    source = f"https://{host}/archive.zip"
    assert await default_http_fetcher(source, 4, allow_internal=True) == (403, b"")
    addresses[:] = ["93.184.216.34"]
    assert await default_http_fetcher(source, 4) == (413, b"")
    assert streamed == [b"123", b"456"]


@pytest.mark.asyncio
async def test_workbench_download_route_requires_installer_and_returns_original_bytes(
    monkeypatch, signed_bundle
):
    app = FastAPI()
    app.include_router(router, prefix="/plugins")
    actor = SimpleNamespace(role=UserRole.PROJECT_ADMIN)
    app.dependency_overrides[get_current_user] = lambda: actor
    monkeypatch.setattr(settings, "yoao_edition", "team")
    calls = []

    async def fetch(url, _limit, **options):
        calls.append((url, options["allow_internal"]))
        return 200, signed_bundle

    monkeypatch.setattr("app.services.workbench_plugin_url.default_http_fetcher", fetch)
    source = "https://plugins.example.org/panel.zip"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/plugins/workbench-bundle", json={"source_url": source}
        )
        assert response.status_code == 403
        assert not calls
        monkeypatch.setattr(settings, "yoao_edition", "personal")
        response = await client.post(
            "/plugins/workbench-bundle", json={"source_url": source}
        )
        assert response.status_code == 200
        assert response.content == signed_bundle
        assert response.headers["content-type"] == "application/octet-stream"
        assert response.headers["cache-control"] == "no-store"
        assert calls == [(source, False)]
