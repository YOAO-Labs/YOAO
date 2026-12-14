"""Unit tests for plugin marketplace preferences, URL manifest inspection, and catalog status."""

from __future__ import annotations

import json
import pytest

from app.api.v1.plugins import PublicPluginCatalogStatusItem
from app.modules.identity.preferences import (
    PreferenceValidationError,
    patch_preferences,
)
from app.services.plugin_url_inspector import (
    inspect_plugin_url,
    resolve_source_layout,
)


def _valid_theme_entry() -> dict:
    return {
        "plugin_id": "community.nord-frost",
        "version": "1.0.3",
        "display_name": "Nord Frost",
        "description": "Arctic dark theme",
        "publisher": "nord-community",
        "license": "MIT",
        "homepage": "https://github.com/nord/yoao-nord-frost",
        "source_url": "https://github.com/nord/yoao-nord-frost@v1.0.3",
        "content_hash": "a" * 64,
        "base_appearance": "dark",
        "tokens": {
            "dark": {
                "--sc-background": "#121720",
                "--sc-card": "#18202c",
                "--sc-foreground": "#eceff4",
            }
        },
        "readme_markdown": "# Nord Frost\n",
    }


def test_ui_preferences_accepts_valid_theme_plugin():
    stored, public = patch_preferences(
        {},
        {
            "ui": {
                "active_theme_plugin": "community.nord-frost",
                "installed_frontend_plugins": ["community.nord-frost"],
                "custom_url_plugins": [_valid_theme_entry()],
            }
        },
    )
    assert stored["ui"]["active_theme_plugin"] == "community.nord-frost"
    assert public["ui"]["active_theme_plugin"] == "community.nord-frost"
    assert len(public["ui"]["custom_url_plugins"]) == 1


@pytest.mark.parametrize(
    "bad_token_name,bad_token_val",
    [
        ("--bg-evil", "#111111"),
        ("--sc-background", "url(https://evil.example/a.png)"),
        ("--sc-background", "#111111; @import 'evil.css'"),
        ("--sc-background", "javascript:alert(1)"),
        ("--sc-background", "#111111 } body { display: none"),
    ],
)
def test_ui_preferences_rejects_css_injection_and_non_sc_tokens(
    bad_token_name: str, bad_token_val: str
):
    entry = _valid_theme_entry()
    entry["tokens"] = {"dark": {bad_token_name: bad_token_val}}
    with pytest.raises(PreferenceValidationError):
        patch_preferences({}, {"ui": {"custom_url_plugins": [entry]}})


def test_resolve_source_layout_handles_github_monorepo_subpath():
    layout = resolve_source_layout(
        "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/format-adapter/labelme-json"
    )
    assert (
        layout.raw_base_urls[0]
        == "https://raw.githubusercontent.com/YOAO-Labs/YOAO-Plugins/main/plugins/format-adapter/labelme-json"
    )
    assert layout.pinned_ref == "main"


@pytest.mark.asyncio
async def test_inspect_url_refuses_embedded_credentials_and_ssrf():
    cred = await inspect_plugin_url("https://ghp_secret@github.com/acme/theme")
    assert cred.ok is False
    assert cred.error_code == "url_credentials_refused"

    local = await inspect_plugin_url("https://127.0.0.1/manifest.json")
    assert local.ok is False
    assert local.error_code == "host_denied"

    priv = await inspect_plugin_url("https://10.0.0.5/manifest.json")
    assert priv.ok is False
    assert priv.error_code == "host_denied"

    http_only = await inspect_plugin_url("http://github.com/acme/theme")
    assert http_only.ok is False
    assert http_only.error_code == "insecure_http_refused"


@pytest.mark.asyncio
async def test_inspect_url_valid_theme_data_plugin_needs_no_approval():
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "theme",
        "plugin_id": "community.nord-frost",
        "version": "1.0.3",
        "display_name": "Nord 极地暗色主题",
        "description": "低眩光暗色主题",
        "publisher": "nord-community",
        "license": "MIT",
        "protocol_version": "yoao-theme/v1",
        "capabilities": ["dark"],
        "extension": {"theme_id": "nord-frost", "tokens_file": "tokens.json"},
    }
    tokens = {
        "dark": {
            "--sc-background": "#121720",
            "--sc-card": "#18202c",
            "--sc-foreground": "#eceff4",
            "--sc-muted-foreground": "#9aa8bc",
        }
    }
    store = {
        "https://raw.githubusercontent.com/nord/yoao-nord-frost/v1.0.3/manifest.json": json.dumps(
            manifest
        ).encode("utf-8"),
        "https://raw.githubusercontent.com/nord/yoao-nord-frost/v1.0.3/README.zh-CN.md": b"# Nord Frost\n",
        "https://raw.githubusercontent.com/nord/yoao-nord-frost/v1.0.3/LICENSE": b"MIT",
        "https://raw.githubusercontent.com/nord/yoao-nord-frost/v1.0.3/tokens.json": json.dumps(
            tokens
        ).encode("utf-8"),
    }

    async def fake_fetch(url: str, _max_bytes: int) -> tuple[int, bytes]:
        if url in store:
            return 200, store[url]
        return 404, b""

    res = await inspect_plugin_url(
        "https://github.com/nord/yoao-nord-frost@v1.0.3", fetcher=fake_fetch
    )
    assert res.ok is True
    assert res.execution == "data"
    assert res.needs_approval is False
    assert res.approval_fingerprint is None
    assert res.content_hash is not None and len(res.content_hash) == 64
    assert res.theme_tokens == tokens
    assert res.readme_markdown == "# Nord Frost\n"
    assert [f.path for f in res.files] == [
        "manifest.json",
        "README.zh-CN.md",
        "LICENSE",
        "tokens.json",
    ]


@pytest.mark.asyncio
async def test_inspect_url_rejects_low_contrast_theme_and_self_declared_source_tier():
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "theme",
        "plugin_id": "bad.theme",
        "version": "1.0.0",
        "publisher": "acme",
        "license": "MIT",
        "protocol_version": "yoao-theme/v1",
        "capabilities": ["light"],
        "extension": {"theme_id": "bad", "tokens_file": "tokens.json"},
    }
    bad_tokens = {"light": {"--sc-card": "#888888", "--sc-foreground": "#777777"}}

    async def fetch_low_contrast(url: str, _max: int) -> tuple[int, bytes]:
        if url.endswith("/manifest.json"):
            return 200, json.dumps(manifest).encode("utf-8")
        if url.endswith("/tokens.json"):
            return 200, json.dumps(bad_tokens).encode("utf-8")
        return 404, b""

    res = await inspect_plugin_url(
        "https://github.com/acme/bad-theme@v1.0.0", fetcher=fetch_low_contrast
    )
    assert res.ok is False
    assert res.error_code == "theme_contrast_failed"

    manifest_self_tier = {**manifest, "extension": {"source_tier": "official"}}

    async def fetch_self_tier(url: str, _max: int) -> tuple[int, bytes]:
        if url.endswith("/manifest.json"):
            return 200, json.dumps(manifest_self_tier).encode("utf-8")
        return 404, b""

    res2 = await inspect_plugin_url(
        "https://github.com/acme/bad-theme@v1.0.0", fetcher=fetch_self_tier
    )
    assert res2.ok is False
    assert res2.error_code == "manifest_invalid"


@pytest.mark.asyncio
async def test_inspect_url_backend_plugin_requires_superadmin_approval():
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "format_adapter",
        "plugin_id": "yoao.format.labelme-json",
        "version": "1.0.0",
        "display_name": "LabelMe JSON",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": "yoao-format-adapter/v1",
        "entrypoint": ["node", "src/server.mjs"],
        "capabilities": ["import", "export"],
        "resource": {"memory_mb": 128},
        "extension": {"format_id": "labelme-json"},
    }

    async def fake_fetch(url: str, _max: int) -> tuple[int, bytes]:
        if url.endswith("/manifest.json"):
            return 200, json.dumps(manifest).encode("utf-8")
        if url.endswith("/README.md"):
            return 200, b"# LabelMe JSON\n"
        return 404, b""

    res = await inspect_plugin_url(
        "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/format-adapter/labelme-json",
        fetcher=fake_fetch,
    )
    assert res.ok is True
    assert res.execution == "direct"
    assert res.needs_approval is True
    assert res.approval_fingerprint is not None
    assert res.approval_fingerprint.startswith("ap1-")


def test_public_catalog_status_schema_has_no_sensitive_fields():
    fields = set(PublicPluginCatalogStatusItem.model_fields.keys())
    for forbidden in (
        "endpoint_url",
        "auth_token",
        "auth_token_ciphertext",
        "container_id",
        "boot_id",
    ):
        assert forbidden not in fields


@pytest.mark.asyncio
async def test_inspect_url_extracts_safe_png_icon_and_blocks_unsafe_svg():
    valid_png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    manifest_bytes = json.dumps(
        {
            "manifest_schema": "yoao-extension-manifest/v1",
            "extension_point": "theme",
            "plugin_id": "acme.theme.icon-ok",
            "version": "1.0.0",
            "display_name": "Icon OK Theme",
            "description": "Valid icon theme",
            "publisher": "Acme",
            "license": "MIT",
            "protocol_version": "yoao-theme/v1",
            "capabilities": ["dark"],
            "icon": "icon.png",
            "extension": {"tokens_file": "tokens.json"},
        }
    ).encode("utf-8")
    tokens_bytes = json.dumps(
        {
            "dark": {
                "--sc-background": "#0d1117",
                "--sc-card": "#161b22",
                "--sc-foreground": "#e6edf3",
            }
        }
    ).encode("utf-8")

    async def ok_fetcher(url: str, max_bytes: int) -> tuple[int, bytes]:
        if url.endswith("/manifest.json"):
            return 200, manifest_bytes
        if url.endswith("/tokens.json"):
            return 200, tokens_bytes
        if url.endswith("/icon.png"):
            return 200, valid_png
        return 404, b""

    res = await inspect_plugin_url(
        "https://github.com/acme/icon-ok", fetcher=ok_fetcher
    )
    assert res.ok is True
    assert res.icon_data_url is not None
    assert res.icon_data_url.startswith("data:image/png;base64,")

    svg_manifest = json.dumps(
        {
            "manifest_schema": "yoao-extension-manifest/v1",
            "extension_point": "theme",
            "plugin_id": "acme.theme.icon-xss",
            "version": "1.0.0",
            "display_name": "Icon XSS Theme",
            "description": "Unsafe svg icon theme",
            "publisher": "Acme",
            "license": "MIT",
            "protocol_version": "yoao-theme/v1",
            "capabilities": ["dark"],
            "icon": "icon.svg",
            "extension": {"tokens_file": "tokens.json"},
        }
    ).encode("utf-8")
    evil_svg = (
        b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    )

    async def xss_fetcher(url: str, max_bytes: int) -> tuple[int, bytes]:
        if url.endswith("/manifest.json"):
            return 200, svg_manifest
        if url.endswith("/tokens.json"):
            return 200, tokens_bytes
        if url.endswith("/icon.svg"):
            return 200, evil_svg
        return 404, b""

    res_xss = await inspect_plugin_url(
        "https://github.com/acme/icon-xss", fetcher=xss_fetcher
    )
    assert res_xss.ok is True
    assert res_xss.icon_data_url is None
    assert any(f.path == "icon.svg" and f.status == "invalid" for f in res_xss.files)

    huge_png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 70_000

    async def huge_fetcher(url: str, max_bytes: int) -> tuple[int, bytes]:
        if url.endswith("/manifest.json"):
            return 200, manifest_bytes
        if url.endswith("/tokens.json"):
            return 200, tokens_bytes
        if url.endswith("/icon.png"):
            return 200, huge_png
        return 404, b""

    res_huge = await inspect_plugin_url(
        "https://github.com/acme/icon-huge", fetcher=huge_fetcher
    )
    assert res_huge.ok is True
    assert res_huge.icon_data_url is None
    assert any(f.path == "icon.png" and f.status == "invalid" for f in res_huge.files)
