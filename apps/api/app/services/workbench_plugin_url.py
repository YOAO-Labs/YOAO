"""Download a signed static workbench release, never an executable source tree."""

from __future__ import annotations

import hashlib
import io
import zipfile
from functools import partial
from urllib.parse import quote, urlsplit

from yoao.contracts.plugin.assets import MAX_PLUGIN_ICON_BYTES
from yoao.contracts.plugin.manifest import MAX_MANIFEST_BYTES
from yoao.contracts.plugin.workbench import parse_workbench_manifest

from app.services.plugin_bundle_verifier import (
    MAX_WORKBENCH_BUNDLE_BYTES,
    verify_workbench_plugin_bundle,
)
from app.services.plugin_url_inspector import (
    UrlFetcher,
    default_http_fetcher,
    resolve_source_layout,
)


class WorkbenchDownloadError(Exception):
    def __init__(self, message: str, status: int = 422) -> None:
        super().__init__(message)
        self.status = status


def _check_download(status: int, data: bytes, limit: int, name: str) -> None:
    if status == 413 or len(data) > limit:
        raise WorkbenchDownloadError(f"{name} 超出大小限制，请检查发布文件。", 413)
    if status != 200 or not data:
        raise WorkbenchDownloadError(
            f"无法获取 {name}，请检查文件是否齐全，并使用允许访问且无需跳转的直链。"
        )


async def _package_manifest(
    bases: tuple[str, ...], fetch: UrlFetcher, expected_manifest_sha256: str | None
) -> bytes:
    for base in bases:
        status, raw = await fetch(f"{base}/manifest.json", MAX_MANIFEST_BYTES)
        if status != 404:
            break
    _check_download(status, raw, MAX_MANIFEST_BYTES, "manifest.json")
    if (
        expected_manifest_sha256
        and hashlib.sha256(raw).hexdigest() != expected_manifest_sha256
    ):
        raise WorkbenchDownloadError(
            "远端清单已变更，请重新检测或更新目录后再安装。", 409
        )
    try:
        manifest = parse_workbench_manifest(raw)
    except ValueError as exc:
        raise WorkbenchDownloadError("请提供有效的纯前端工作台插件清单。") from exc

    files = {"manifest.sig.json": 16_384}
    for panel in manifest.ui.panels:
        assert panel.sandbox is not None
        files[panel.sandbox.entry] = panel.sandbox.size_bytes
    if manifest.icon:
        files[manifest.icon] = MAX_PLUGIN_ICON_BYTES

    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        archive.writestr(zipfile.ZipInfo("manifest.json"), raw)
        for name, limit in files.items():
            status, body = await fetch(f"{base}/{quote(name)}", limit)
            _check_download(status, body, limit, name)
            archive.writestr(zipfile.ZipInfo(name), body)
            if output.tell() > MAX_WORKBENCH_BUNDLE_BYTES:
                raise WorkbenchDownloadError("插件包超过大小限制，请精简后再试。", 413)
    return output.getvalue()


async def download_workbench_bundle(
    raw_url: str,
    *,
    expected_manifest_sha256: str | None = None,
    allow_internal: bool = False,
    security_profile: str = "default",
    trusted_internal_networks: tuple[str, ...] = (),
    fetcher: UrlFetcher | None = None,
) -> bytes:
    source = raw_url.strip()
    try:
        layout = resolve_source_layout(
            source,
            allow_internal=allow_internal,
            security_profile=security_profile,
            trusted_internal_networks=trusted_internal_networks,
        )
    except ValueError as exc:
        raise WorkbenchDownloadError(
            "来源地址未通过安全检查，请提供允许访问且不含凭据的 HTTPS 链接。"
        ) from exc
    if "?" in source or "#" in source or "\\" in source or not source.isprintable():
        raise WorkbenchDownloadError("请移除链接中的查询参数、片段或非法字符。")
    fetch = fetcher or partial(
        default_http_fetcher,
        allow_internal=allow_internal,
        security_profile=security_profile,
        trusted_internal_networks=trusted_internal_networks,
    )
    parsed = urlsplit(source)
    if parsed.path.lower().endswith((".zip", ".tar.gz", ".tgz")):
        if expected_manifest_sha256 or parsed.scheme not in ("https", "http"):
            raise WorkbenchDownloadError("请提供插件压缩包的 HTTP(S) 直链。")
        status, bundle = await fetch(source, MAX_WORKBENCH_BUNDLE_BYTES)
        _check_download(status, bundle, MAX_WORKBENCH_BUNDLE_BYTES, "插件包")
        filename = parsed.path
    else:
        bundle = await _package_manifest(
            layout.raw_base_urls, fetch, expected_manifest_sha256
        )
        filename = "plugin.zip"

    checked = verify_workbench_plugin_bundle(bundle, filename, install_source=source)
    if not checked.can_install:
        raise WorkbenchDownloadError(
            " ".join(filter(None, (checked.block_message, checked.remediation)))
        )
    return bundle
