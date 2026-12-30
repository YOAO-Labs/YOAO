"""Unit tests for plugin marketplace preferences, URL manifest inspection, and catalog status."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys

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

from tests.plugin_catalog_fixtures import (
    inference_manifest_bytes,
    inference_source_files,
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
        "protocol_version": "yoao-format-adapter/stdio-v1",
        "entrypoint": ["node", "src/main.mjs"],
        "capabilities": ["import", "export"],
        "icon": "icon.png",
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
    assert res.execution == "stdio"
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
    import io as _io
    from PIL import Image as _Image

    _buf = _io.BytesIO()
    _Image.new("RGB", (4, 4), (34, 139, 230)).save(_buf, format="PNG")
    valid_png = _buf.getvalue()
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
    assert res.icon_url is not None
    assert res.icon_url.startswith("/api/v1/plugins/icons/")
    assert res.icon_url.endswith(".png")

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
    assert res_xss.icon_url is None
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
    assert res_huge.icon_url is None
    assert any(f.path == "icon.png" and f.status == "invalid" for f in res_huge.files)


@pytest.mark.asyncio
async def test_inspect_url_enforces_security_profile_and_hard_blocks_link_local():
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "format_adapter",
        "plugin_id": "corp.format.custom",
        "version": "1.0.0",
        "display_name": "Corp Format",
        "publisher": "Corp",
        "license": "MIT",
        "protocol_version": "yoao-format-adapter/stdio-v1",
        "entrypoint": ["node", "main.mjs"],
        "capabilities": ["import"],
        "extension": {"format_id": "corp-custom"},
    }

    async def fake_fetch(url: str, _max_bytes: int) -> tuple[int, bytes]:
        if url.endswith("/manifest.json"):
            return 200, json.dumps(manifest).encode("utf-8")
        return 404, b""

    ok_default = await inspect_plugin_url(
        "http://10.24.8.15/plugins/corp/manifest.json",
        allow_internal=True,
        security_profile="default",
        fetcher=fake_fetch,
    )
    assert ok_default.ok is True
    assert ok_default.manifest is not None
    assert ok_default.manifest.plugin_id == "corp.format.custom"

    ok_strict_trusted = await inspect_plugin_url(
        "https://git.internal.corp/plugins/corp/manifest.json",
        allow_internal=True,
        security_profile="strict",
        trusted_internal_networks=(".internal.corp",),
        fetcher=fake_fetch,
    )
    assert ok_strict_trusted.ok is True

    blocked_ll = await inspect_plugin_url(
        "http://169.254.169.254/latest/meta-data/manifest.json",
        allow_internal=True,
        security_profile="default",
        trusted_internal_networks=("169.254.169.254",),
        fetcher=fake_fetch,
    )
    assert blocked_ll.ok is False
    assert blocked_ll.error_code in {"host_denied", "insecure_http_refused"}


def test_normalize_trusted_internal_networks_enforces_ssrf_rules():
    from yoao_inference.host_guard import (
        normalize_trusted_internal_networks,
        resolve_inference_security_profile,
    )

    assert resolve_inference_security_profile("default") == "default"
    assert resolve_inference_security_profile("strict") == "strict"
    with pytest.raises(ValueError):
        resolve_inference_security_profile("lan")

    assert normalize_trusted_internal_networks(
        [" 10.0.1.0/24 ", ".Corp.Local", "10.0.1.0/24"]
    ) == ("10.0.1.0/24", ".corp.local")

    with pytest.raises(ValueError):
        normalize_trusted_internal_networks(["169.254.169.254"])

    with pytest.raises(ValueError):
        normalize_trusted_internal_networks(["https://gitlab.internal.corp"])


def test_manageable_plugin_instance_schema_has_no_sensitive_fields():
    from app.api.v1.plugins import ManageablePluginInstanceOut

    fields = set(ManageablePluginInstanceOut.model_fields.keys())
    for forbidden in (
        "endpoint_url",
        "auth_token",
        "auth_token_sha256",
        "auth_token_ciphertext",
        "container_id",
        "boot_id",
        "gpu_resource_id",
        "physical_gpu_uuid",
    ):
        assert forbidden not in fields


@pytest.mark.asyncio
async def test_project_admin_instances_and_start_rbac_and_gates(monkeypatch):
    from types import SimpleNamespace
    from uuid import uuid4

    from httpx import ASGITransport, AsyncClient

    from app.api.v1 import plugins as plugins_api
    from app.deps import get_current_user, get_db
    from app.main import app
    from app.services.audit import AuditService
    from app.services.identity_contracts import IdentityActorFacts

    direct_id = uuid4()
    container_id = uuid4()
    audit_calls: list[dict] = []

    class FakeDB:
        async def commit(self):
            return None

        async def rollback(self):
            return None

    async def fake_audit_log(_db, **kwargs):
        audit_calls.append(kwargs)

    monkeypatch.setattr(AuditService, "log", fake_audit_log)
    monkeypatch.setattr(
        plugins_api, "_get_runner_owned_installations", lambda: (False, frozenset())
    )

    def _make_inst(inst_uuid, *, mode, status, rev, asset_sha=None):
        return SimpleNamespace(
            registry_id=inst_uuid,
            installation=SimpleNamespace(
                installation_id=inst_uuid,
                execution_mode=mode,
                status=status,
                revision=rev,
                source_tier="official",
                endpoint_url="http://10.0.0.99:9000/secret",
                auth_token="super-secret-token-value",
                container_id="deadbeefcontainer1234",
                boot_id="boot-secret-9999",
                manifest=SimpleNamespace(
                    plugin_id=f"yoao.infer.{mode}",
                    version="1.0.0",
                    display_name=f"Inference {mode}",
                    description="desc",
                    homepage=None,
                    capabilities=["detect"],
                    asset_manifest_sha256=asset_sha,
                ),
            ),
        )

    direct_inst = _make_inst(direct_id, mode="direct", status="disabled", rev=2)
    container_inst = _make_inst(
        container_id, mode="container", status="disabled", rev=3, asset_sha="a" * 64
    )
    asset_approvals: dict = {container_id: {"revision": 1, "decision": None}}

    class FakeTopology:
        def __init__(self, _db):
            pass

        async def list_plugin_installations(self):
            return [direct_inst, container_inst]

        async def get_plugin_installation(self, uid):
            if uid == direct_id:
                return direct_inst
            if uid == container_id:
                return container_inst
            return None

        async def get_plugin_asset_approval(self, uid):
            return asset_approvals.get(uid)

    trainer_records = {
        "tr.unqualified": SimpleNamespace(
            plugin_id="tr.unqualified",
            version="1.0.0",
            display_name="Unqualified Trainer",
            description=None,
            homepage=None,
            source_tier="third_party",
            execution_mode="container",
            status="registered",
            revision=1,
            capabilities=["train"],
        ),
        "tr.qualified": SimpleNamespace(
            plugin_id="tr.qualified",
            version="1.0.0",
            display_name="Qualified Trainer",
            description=None,
            homepage=None,
            source_tier="official",
            execution_mode="container",
            status="qualified",
            revision=2,
            capabilities=["train"],
        ),
        "tr.retired": SimpleNamespace(
            plugin_id="tr.retired",
            version="1.0.0",
            display_name="Retired Trainer",
            description=None,
            homepage=None,
            source_tier="official",
            execution_mode="container",
            status="retired",
            revision=4,
            capabilities=["train"],
        ),
    }

    class FakeTrainerStore:
        def __init__(self, _db):
            pass

        async def list_plugins(self, include_retired=False):
            return [
                r
                for r in trainer_records.values()
                if include_retired or r.status != "retired"
            ]

        async def get_plugin(self, plugin_id):
            return trainer_records.get(plugin_id)

        async def transition_plugin(self, payload):
            rec = trainer_records[payload["plugin_id"]]
            rec.status = payload["target_status"]
            rec.revision += 1
            return rec

    fmt_record = SimpleNamespace(
        format_id="labelme-json",
        adapter_version="1.0.0",
        display_name="LabelMe JSON",
        description=None,
        homepage=None,
        source_tier="official",
        status="disabled",
        revision=2,
        media_types=["image"],
        capabilities=["import", "export"],
    )
    builtin_fmt_states: dict[str, SimpleNamespace] = {}

    class FakeFormatStore:
        def __init__(self, _db):
            pass

        async def list_plugins(self, include_retired=False):
            return [fmt_record]

        async def get_plugin(self, fmt_id):
            return fmt_record if fmt_id == "labelme-json" else None

        async def transition_plugin(self, payload):
            fmt_record.status = payload["target_status"]
            fmt_record.revision += 1
            return fmt_record

        async def list_builtin_states(self):
            return list(builtin_fmt_states.values())

        async def get_builtin_state(self, fmt_id):
            return builtin_fmt_states.get(fmt_id)

        async def transition_builtin_state(self, payload):
            from datetime import datetime, timezone

            fmt_id = payload["format_id"]
            now = datetime.now(timezone.utc)
            existing = builtin_fmt_states.get(fmt_id)
            rev = existing.revision if existing else 1
            target_status = payload["target_status"]
            state = SimpleNamespace(
                format_id=fmt_id,
                status=target_status,
                revision=rev + 1,
                updated_at=now,
                disabled_at=now if target_status == "disabled" else None,
            )
            builtin_fmt_states[fmt_id] = state
            return state

    ch_record = {
        "id": str(uuid4()),
        "channel_id": "feishu_dm",
        "version": "1.0.0",
        "display_name": "飞书私信",
        "description": None,
        "homepage": None,
        "source_tier": "official",
        "mode": "builtin_org",
        "builtin_driver": "feishu_dm",
        "status": "disabled",
        "revision": 1,
        "has_config": True,
        "config_hint": "App ID: cli_****1234",
        "needs_reauth": False,
        "capabilities": ["deliver", "verify_address"],
    }

    class FakeChannelStore:
        def __init__(self, _db):
            pass

        async def list_channels(self, include_retired=False):
            return [ch_record]

        async def get_channel(self, channel_id):
            return ch_record if channel_id == "feishu_dm" else None

        async def transition_channel(self, payload):
            ch_record["status"] = "active"
            ch_record["revision"] += 1
            return {"ok": True, "channel": ch_record}

    async def fake_activate_direct(
        *, db, actor, request, installation_id, expected_revision, existing=None
    ):
        direct_inst.installation.status = "active"
        direct_inst.installation.revision += 1
        return direct_inst

    monkeypatch.setattr(plugins_api, "InferenceTopologyData", FakeTopology)
    monkeypatch.setattr(plugins_api, "TrainerPluginsPostgresData", FakeTrainerStore)
    monkeypatch.setattr(plugins_api, "FormatAdapterStorePostgresData", FakeFormatStore)
    monkeypatch.setattr(
        plugins_api, "NotificationChannelStorePostgresData", FakeChannelStore
    )
    monkeypatch.setattr(
        plugins_api, "activate_direct_inference_installation", fake_activate_direct
    )

    current_role = {"role": "employee"}

    async def fake_user():
        return IdentityActorFacts(
            id=uuid4(),
            name="tester",
            email="tester@example.com",
            role=current_role["role"],
            is_active=True,
        )

    async def fake_db_dep():
        yield FakeDB()

    app.dependency_overrides[get_current_user] = fake_user
    app.dependency_overrides[get_db] = fake_db_dep
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as client:
            for denied_role in ("employee", "viewer"):
                current_role["role"] = denied_role
                r_list = await client.get("/api/v1/plugins/instances")
                assert r_list.status_code == 403
                r_start = await client.post(
                    "/api/v1/plugins/instances/trainer/tr.qualified/start",
                    json={"expected_revision": 2},
                )
                assert r_start.status_code == 403

            current_role["role"] = "project_admin"
            assert (
                await client.post(
                    "/api/v1/admin/trainer-plugins/tr.qualified/disable",
                    json={"expected_revision": 2},
                )
            ).status_code == 403
            assert (
                await client.post(
                    "/api/v1/admin/format-adapters/labelme-json/retire",
                    json={"expected_revision": 2},
                )
            ).status_code == 403

            resp = await client.get("/api/v1/plugins/instances")
            assert resp.status_code == 200
            raw_text = resp.text
            for secret in (
                "10.0.0.99",
                "10.0.0.88",
                "10.0.0.77",
                "super-secret-token-value",
                "deadbeefcontainer1234",
                "boot-secret-9999",
            ):
                assert secret not in raw_text
            rows = {
                (item["extension_point"], item["instance_id"]): item
                for item in resp.json()
            }
            assert rows[("trainer", "tr.unqualified")]["can_start"] is False
            assert "qualify" in (
                rows[("trainer", "tr.unqualified")]["start_blocker_reason"] or ""
            )
            assert rows[("trainer", "tr.qualified")]["can_start"] is True
            assert rows[("inference", str(direct_id))]["can_start"] is True
            assert rows[("inference", str(container_id))]["can_start"] is False
            assert "资产" in (
                rows[("inference", str(container_id))]["start_blocker_reason"] or ""
            )
            assert rows[("format_adapter", "labelme-json")]["can_start"] is True
            assert rows[("notification_channel", "feishu_dm")]["can_start"] is True

            r_unqual = await client.post(
                "/api/v1/plugins/instances/trainer/tr.unqualified/start",
                json={"expected_revision": 1},
            )
            assert r_unqual.status_code == 422
            assert (
                r_unqual.json()["detail"]["error_code"]
                == "trainer_plugin_not_qualified"
            )

            r_retired = await client.post(
                "/api/v1/plugins/instances/trainer/tr.retired/start",
                json={"expected_revision": 4},
            )
            assert r_retired.status_code == 409

            r_unapproved_assets = await client.post(
                f"/api/v1/plugins/instances/inference/{container_id}/start",
                json={"expected_revision": 3},
            )
            assert r_unapproved_assets.status_code == 422
            assert (
                r_unapproved_assets.json()["detail"]["error_code"]
                == "inference_assets_not_approved"
            )

            def approval(manifest_sha, approved):
                return {
                    "revision": 2,
                    "decision": {
                        "descriptor": {"asset_manifest_sha256": manifest_sha},
                        "descriptor_sha256": "b" * 64,
                        "approved": approved,
                    },
                }

            selected = [{"model_id": "m1", "variants": {}}]
            for invalid in (approval("c" * 64, selected), approval("a" * 64, [])):
                asset_approvals[container_id] = invalid
                blocked = await client.post(
                    f"/api/v1/plugins/instances/inference/{container_id}/start",
                    json={"expected_revision": 3},
                )
                assert blocked.status_code == 422
                assert (
                    blocked.json()["detail"]["error_code"]
                    == "inference_assets_not_approved"
                )

            asset_approvals[container_id] = approval("a" * 64, selected)
            r_no_runner = await client.post(
                f"/api/v1/plugins/instances/inference/{container_id}/start",
                json={"expected_revision": 3},
            )
            assert r_no_runner.status_code == 503
            assert (
                r_no_runner.json()["detail"]["error_code"] == "host_runner_unavailable"
            )

            r_tr = await client.post(
                "/api/v1/plugins/instances/trainer/tr.qualified/start",
                json={"expected_revision": 2},
            )
            assert r_tr.status_code == 200
            assert r_tr.json()["status"] == "enabled"

            r_inf = await client.post(
                f"/api/v1/plugins/instances/inference/{direct_id}/start",
                json={"expected_revision": 2},
            )
            assert r_inf.status_code == 200
            assert r_inf.json()["status"] == "active"

            r_fmt = await client.post(
                "/api/v1/plugins/instances/format_adapter/labelme-json/start",
                json={"expected_revision": 2},
            )
            assert r_fmt.status_code == 200
            assert r_fmt.json()["status"] == "active"

            r_ch = await client.post(
                "/api/v1/plugins/instances/notification_channel/feishu_dm/start",
                json={"expected_revision": 1},
            )
            assert r_ch.status_code == 200
            assert r_ch.json()["status"] == "active"

            assert len(audit_calls) == 3
            assert all(
                c["detail"]["actor_role"] == "project_admin" for c in audit_calls
            )
    finally:
        app.dependency_overrides.pop(get_current_user, None)
        app.dependency_overrides.pop(get_db, None)


@pytest.mark.asyncio
async def test_inspect_url_accepts_official_yoao_plugins_theme_capabilities():
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "theme",
        "plugin_id": "yoao.theme.github",
        "version": "1.0.0",
        "display_name": "GitHub",
        "description": "GitHub Primer Light & Dark semantic theme.",
        "homepage": "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/github",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": "yoao-theme/v1",
        "capabilities": ["theme.light", "theme.dark", "wcag-aa"],
        "extension": {"tokens_file": "tokens.json", "modes": ["light", "dark"]},
        "icon": "icon.svg",
    }
    tokens = {
        "light": {
            "--sc-background": "#ffffff",
            "--sc-card": "#f6f8fa",
            "--sc-foreground": "#1f2328",
        },
        "dark": {
            "--sc-background": "#0d1117",
            "--sc-card": "#161b22",
            "--sc-foreground": "#e6edf3",
        },
    }
    svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>'

    async def fake_fetch(url: str, _max_bytes: int) -> tuple[int, bytes]:
        if url.endswith("/manifest.json"):
            return 200, json.dumps(manifest).encode("utf-8")
        if url.endswith("/tokens.json"):
            return 200, json.dumps(tokens).encode("utf-8")
        if url.endswith("/icon.svg"):
            return 200, svg
        return 404, b""

    res = await inspect_plugin_url(
        "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/github",
        fetcher=fake_fetch,
    )
    assert res.ok is True
    assert res.manifest is not None
    assert res.manifest.capabilities == ["theme.light", "theme.dark", "wcag-aa"]
    assert res.theme_tokens == tokens
    assert res.icon_url is not None
    assert res.icon_url.startswith("/api/v1/plugins/icons/")
    assert res.icon_url.endswith(".svg")


def _build_fake_remote_repo(
    *,
    commit_sha: str,
    tree_sha: str,
    blob_files: dict[str, bytes],
    executable: str | None = None,
    owner: str = "YOAO-Labs",
    repo: str = "YOAO-Plugins",
    ref: str = "main",
):
    commit_url = f"https://api.github.com/repos/{owner}/{repo}/commits/{ref}"
    tree_url = (
        f"https://api.github.com/repos/{owner}/{repo}/git/trees/{tree_sha}?recursive=1"
    )
    raw_prefix = f"https://raw.githubusercontent.com/{owner}/{repo}/{commit_sha}/"

    async def json_fetcher(url: str):
        if url == commit_url:
            return 200, {"sha": commit_sha, "commit": {"tree": {"sha": tree_sha}}}
        if url == tree_url:
            return 200, {
                "sha": tree_sha,
                "truncated": False,
                "tree": [
                    {
                        "path": path,
                        "type": "blob",
                        "mode": "100755" if path == executable else "100644",
                        "size": len(body),
                    }
                    for path, body in blob_files.items()
                ],
            }
        return 404, {"message": "Not Found"}

    async def bytes_fetcher(url: str, max_bytes: int) -> tuple[int, bytes]:
        if not url.startswith(raw_prefix):
            return 404, b""
        from urllib.parse import unquote

        rel = unquote(url[len(raw_prefix) :])
        body = blob_files.get(rel)
        if body is None:
            return 404, b""
        if len(body) > max_bytes:
            return 413, b""
        return 200, body

    return json_fetcher, bytes_fetcher


def _sample_five_kind_blobs() -> dict[str, bytes]:
    import io as _io
    from PIL import Image as _Image

    _buf = _io.BytesIO()
    _Image.new("RGB", (4, 4), (34, 139, 230)).save(_buf, format="PNG")
    valid_png = _buf.getvalue()
    valid_svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>'

    theme_manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "theme",
        "plugin_id": "yoao.theme.github",
        "version": "1.0.0",
        "display_name": "GitHub",
        "description": "GitHub Primer theme",
        "homepage": "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/github",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": "yoao-theme/v1",
        "capabilities": ["theme.light", "theme.dark", "wcag-aa"],
        "extension": {"tokens_file": "tokens.json"},
        "icon": "icon.svg",
    }
    theme_tokens = {
        "light": {
            "--sc-background": "#ffffff",
            "--sc-card": "#f6f8fa",
            "--sc-foreground": "#1f2328",
        },
        "dark": {
            "--sc-background": "#0d1117",
            "--sc-card": "#161b22",
            "--sc-foreground": "#e6edf3",
        },
    }
    trainer_manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "trainer",
        "plugin_id": "yoao.trainer.libreyolo",
        "version": "1.0.0",
        "display_name": "LibreYOLO Trainer",
        "description": "MIT LibreYOLO trainer",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": "yoao-trainer/v1",
        "entrypoint": ["yoao-trainer-libreyolo"],
        "capabilities": ["train", "evaluate", "export_weights"],
        "icon": "icon.png",
        "extension": {"framework_id": "libreyolo"},
    }
    format_manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "format_adapter",
        "plugin_id": "yoao.format.labelme-json",
        "version": "1.0.0",
        "display_name": "LabelMe JSON",
        "description": "LabelMe adapter",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": "yoao-format-adapter/stdio-v1",
        "entrypoint": ["node", "src/main.mjs"],
        "capabilities": ["import", "export"],
        "icon": "icon.png",
        "extension": {"format_id": "labelme-json"},
    }
    yolo_manifest = inference_manifest_bytes(
        "yolo",
        "0.2.0",
        display_name="Ultralytics YOLO 推理插件",
        description="目标检测服务",
        license="AGPL-3.0-only",
    )
    yolo_readme = (
        "# Ultralytics YOLO 推理插件\n\n"
        "[English](README.md) | 简体中文\n\n"
        "`yoao-yolo-plugin` 提供目标检测与实例分割推理能力，支持受管训练模型。\n\n"
        "## 能力\n"
    ).encode("utf-8")

    return {
        "plugins/theme/github/manifest.json": json.dumps(theme_manifest).encode(
            "utf-8"
        ),
        "plugins/theme/github/tokens.json": json.dumps(theme_tokens).encode("utf-8"),
        "plugins/theme/github/README.zh-CN.md": b"# GitHub Theme\n",
        "plugins/theme/github/icon.svg": valid_svg,
        "plugins/inference/yolo/manifest.json": yolo_manifest,
        "plugins/inference/yolo/README.zh-CN.md": yolo_readme,
        "plugins/inference/yolo/LICENSE": b"MIT License\n",
        "plugins/inference/yolo/AGPL-3.0.txt": b"GNU AFFERO GENERAL PUBLIC LICENSE\n",
        "plugins/inference/yolo/icon.svg": valid_svg,
        "plugins/trainer/libreyolo/manifest.json": json.dumps(trainer_manifest).encode(
            "utf-8"
        ),
        "plugins/trainer/libreyolo/README.md": b"# LibreYOLO Trainer\n",
        "plugins/trainer/libreyolo/LICENSE": b"MIT License\n",
        "plugins/trainer/libreyolo/icon.png": valid_png,
        "plugins/format-adapter/labelme-json/manifest.json": json.dumps(
            format_manifest
        ).encode("utf-8"),
        "plugins/format-adapter/labelme-json/README.zh-CN.md": b"# LabelMe\n",
        "plugins/format-adapter/labelme-json/icon.png": valid_png,
    }


@pytest.mark.asyncio
async def test_sync_official_plugin_catalog_discovers_all_five_kinds_and_diffs(
    tmp_path,
):
    from app.services.plugin_catalog_sync import (
        get_cached_official_plugin_catalog,
        sync_official_plugin_catalog,
    )

    cache_dir = tmp_path / "plugin-catalog"
    empty_cached = get_cached_official_plugin_catalog(cache_dir=cache_dir)
    assert empty_cached.cached is False
    assert empty_cached.items == []

    blobs_v1 = _sample_five_kind_blobs()
    blobs_v1["plugins/inference/not-a-plugin/pyproject.toml"] = (
        b'[project]\nname = "legacy"\nversion = "1"\n'
    )
    jf1, bf1 = _build_fake_remote_repo(
        commit_sha="1" * 40,
        tree_sha="a" * 40,
        blob_files=blobs_v1,
    )
    res1 = await sync_official_plugin_catalog(
        repo="https://github.com/YOAO-Labs/YOAO-Plugins.git",
        ref="main",
        cache_dir=cache_dir,
        json_fetcher=jf1,
        bytes_fetcher=bf1,
    )

    assert res1.source_repo == "YOAO-Labs/YOAO-Plugins"
    assert res1.ref == "main"
    assert res1.commit_sha == "1" * 40
    assert res1.cached is True
    assert res1.removed_ids == []
    assert res1.updated_ids == []
    assert res1.unchanged_count == 0
    assert len(res1.items) == 4
    assert set(res1.added_ids) == {
        "yoao.theme.github",
        "yolo",
        "yoao.trainer.libreyolo",
        "yoao.format.labelme-json",
    }

    by_id = {item.catalog_id: item for item in res1.items}
    assert by_id["yoao.theme.github"].category == "ui_theme"
    assert by_id["yoao.theme.github"].scope_tier == "personal"
    assert by_id["yoao.theme.github"].theme_tokens is not None
    assert by_id["yoao.theme.github"].icon_url is not None
    assert by_id["yoao.theme.github"].icon_url.startswith("/api/v1/plugins/icons/")
    assert by_id["yoao.theme.github"].icon_url.endswith(".svg")
    assert by_id["yoao.theme.github"].raw_manifest_json is not None

    yolo_item = by_id["yolo"]
    assert yolo_item.category == "inference"
    assert yolo_item.extension_point == "inference"
    assert yolo_item.scope_tier == "project"
    assert yolo_item.display_name == "Ultralytics YOLO 推理插件"
    assert yolo_item.summary == "目标检测服务"
    assert yolo_item.version == "0.2.0"
    assert yolo_item.license == "AGPL-3.0-only"
    assert yolo_item.publisher == "YOAO Official"
    assert json.loads(yolo_item.raw_manifest_json)["plugin_id"] == "yolo"
    assert yolo_item.match_plugin_ids == ["yolo"]
    assert any(
        "not-a-plugin" in warning and "manifest.json" in warning
        for warning in res1.warnings
    )
    assert any(
        f.path == "manifest.json" and f.status == "valid" for f in yolo_item.files
    )
    assert len(yolo_item.content_hash) == 64

    assert by_id["yoao.format.labelme-json"].match_plugin_ids == [
        "yoao.format.labelme-json",
        "labelme-json",
    ]
    assert by_id["yoao.trainer.libreyolo"].icon_url is not None
    assert by_id["yoao.trainer.libreyolo"].icon_url.startswith("/api/v1/plugins/icons/")
    assert by_id["yoao.trainer.libreyolo"].icon_url.endswith(".png")

    cached_after = get_cached_official_plugin_catalog(cache_dir=cache_dir)
    assert cached_after.cached is True
    assert cached_after.commit_sha == "1" * 40
    assert len(cached_after.items) == 4

    blobs_v2 = {
        k: v
        for k, v in blobs_v1.items()
        if not k.startswith("plugins/format-adapter/labelme-json/")
    }
    blobs_v2["plugins/inference/yolo/manifest.json"] = inference_manifest_bytes(
        "yolo", "0.3.0"
    )
    blobs_v2["plugins/inference/rapidocr/manifest.json"] = inference_manifest_bytes(
        "rapidocr", "0.1.0"
    )
    blobs_v2["plugins/inference/rapidocr/README.zh-CN.md"] = (
        "# RapidOCR 推理插件\n\n[English](README.md) | 简体中文\n\n轻量 OCR 推理插件。\n"
    ).encode("utf-8")
    blobs_v2["plugins/inference/rapidocr/LICENSE"] = b"Apache License\nVersion 2.0\n"

    jf2, bf2 = _build_fake_remote_repo(
        commit_sha="2" * 40,
        tree_sha="b" * 40,
        blob_files=blobs_v2,
    )
    res2 = await sync_official_plugin_catalog(
        repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        cache_dir=cache_dir,
        json_fetcher=jf2,
        bytes_fetcher=bf2,
    )
    assert res2.added_ids == ["rapidocr"]
    assert res2.updated_ids == ["yolo"]
    assert res2.removed_ids == ["yoao.format.labelme-json"]
    assert res2.unchanged_count == 2
    rapidocr = next(i for i in res2.items if i.catalog_id == "rapidocr")
    assert rapidocr.license == "Apache-2.0"


@pytest.mark.asyncio
async def test_sync_official_plugin_catalog_isolates_invalid_entries_and_preserves_cache_on_outage(
    tmp_path,
):
    from app.services.plugin_catalog_sync import (
        PluginCatalogSyncError,
        get_cached_official_plugin_catalog,
        sync_official_plugin_catalog,
    )

    cache_dir = tmp_path / "catalog-outage"
    blobs = _sample_five_kind_blobs()
    bad_theme_manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "theme",
        "plugin_id": "yoao.theme.lowcontrast",
        "version": "1.0.0",
        "display_name": "Low Contrast",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": "yoao-theme/v1",
        "capabilities": ["theme.light"],
        "extension": {"tokens_file": "tokens.json"},
    }
    blobs["plugins/theme/lowcontrast/manifest.json"] = json.dumps(
        bad_theme_manifest
    ).encode("utf-8")
    blobs["plugins/theme/lowcontrast/tokens.json"] = json.dumps(
        {"light": {"--sc-card": "#888888", "--sc-foreground": "#777777"}}
    ).encode("utf-8")
    blobs["plugins/trainer/broken/manifest.json"] = b"{not-valid-json"

    jf, bf = _build_fake_remote_repo(
        commit_sha="3" * 40,
        tree_sha="c" * 40,
        blob_files=blobs,
    )
    res = await sync_official_plugin_catalog(
        repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        cache_dir=cache_dir,
        json_fetcher=jf,
        bytes_fetcher=bf,
    )
    assert len(res.items) == 4
    assert len(res.warnings) == 2
    assert any("lowcontrast" in w and "WCAG" in w for w in res.warnings)
    assert any("trainer/broken" in w for w in res.warnings)

    async def failing_json_fetcher(_url: str):
        return 503, {"message": "Service Unavailable"}

    with pytest.raises(PluginCatalogSyncError) as exc_info:
        await sync_official_plugin_catalog(
            repo="YOAO-Labs/YOAO-Plugins",
            ref="main",
            cache_dir=cache_dir,
            json_fetcher=failing_json_fetcher,
            bytes_fetcher=bf,
        )
    assert exc_info.value.status_code == 502
    assert exc_info.value.error_code == "catalog_upstream_unavailable"

    preserved = get_cached_official_plugin_catalog(cache_dir=cache_dir)
    assert preserved.cached is True
    assert preserved.commit_sha == "3" * 40
    assert len(preserved.items) == 4


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad_ref",
    ["../main", "main branch", "/main", "main/", "a//b", "..", "", "x" * 65],
)
async def test_sync_official_plugin_catalog_rejects_invalid_ref(tmp_path, bad_ref: str):
    from app.services.plugin_catalog_sync import (
        PluginCatalogSyncError,
        sync_official_plugin_catalog,
    )

    with pytest.raises(PluginCatalogSyncError) as exc_info:
        await sync_official_plugin_catalog(
            repo="YOAO-Labs/YOAO-Plugins",
            ref=bad_ref,
            cache_dir=tmp_path / "catalog",
        )
    assert exc_info.value.status_code == 422
    assert exc_info.value.error_code == "invalid_catalog_ref"


def test_plugin_catalog_router_imports_without_fcntl():
    subprocess.run(
        [
            sys.executable,
            "-c",
            'import subprocess, sys; sys.modules["fcntl"] = None; '
            "from app.api.v1.plugins import router; "
            'assert any(route.path == "/catalog-status" for route in router.routes)',
        ],
        check=True,
        timeout=10,
    )


@pytest.mark.parametrize("portable", [False, True], ids=["native", "path-based"])
def test_catalog_cache_holds_lock_for_snapshot_check_and_replace(
    tmp_path, monkeypatch, portable
):
    from pathlib import Path

    from app.services import plugin_catalog_sync as catalog
    from yoao.contracts.inference.os_primitives import acquire_file_lock

    if portable:
        monkeypatch.setattr(catalog, "_HAS_DIR_FD", False)
    store = catalog.PluginCatalogCacheStore(tmp_path)
    lock = tmp_path / ".official-catalog.lock"
    original = {"ref": "old"}
    newer = {"ref": "new"}
    store._write_document_atomic(original)

    native_stat = os.stat
    native_lstat = Path.lstat
    native_replace = os.replace

    def assert_lock_held():
        with pytest.raises(BlockingIOError):
            with acquire_file_lock(lock, blocking=False):
                pytest.fail("the catalog write lock was not held")

    def guard_stat(path, *args, **kwargs):
        if path == catalog.CACHE_FILENAME and kwargs.get("dir_fd") is not None:
            assert_lock_held()
        return native_stat(path, *args, **kwargs)

    def guard_lstat(path):
        if path == store.snapshot_path:
            assert_lock_held()
        return native_lstat(path)

    def guard_replace(source, target, **kwargs):
        assert_lock_held()
        return native_replace(source, target, **kwargs)

    expected = (
        store.snapshot_path.stat()
        if catalog._HAS_DIR_FD
        else store.snapshot_path.read_text(encoding="utf-8")
    )
    with monkeypatch.context() as patch:
        patch.setattr(os, "stat", guard_stat)
        patch.setattr(Path, "lstat", guard_lstat)
        patch.setattr(os, "replace", guard_replace)
        assert store._write_document_atomic(newer, expected=expected)

    assert json.loads(store.snapshot_path.read_text(encoding="utf-8")) == newer
    assert not list(tmp_path.glob(".official-catalog.*.tmp"))
    if os.name == "posix":
        assert stat.S_IMODE(store.snapshot_path.stat().st_mode) == 0o600
        assert not stat.S_IMODE(lock.stat().st_mode) & 0o077


@pytest.mark.parametrize(
    "filename", ["official-catalog.json", ".official-catalog.lock"]
)
def test_catalog_cache_rejects_symlinked_files(tmp_path, filename):
    from app.services.plugin_catalog_sync import (
        PluginCatalogCacheStore,
        PluginCatalogSyncError,
    )

    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()
    target = tmp_path / "target"
    target.write_text("outside", encoding="utf-8")
    link = cache_dir / filename
    link.symlink_to(target)

    store = PluginCatalogCacheStore(cache_dir)
    with pytest.raises(PluginCatalogSyncError):
        store._write_document_atomic({"ref": "main"})

    assert target.read_text(encoding="utf-8") == "outside"
    assert link.is_symlink()
    assert not store.read().cached
    assert not list(cache_dir.glob(".official-catalog.*.tmp"))


@pytest.mark.asyncio
async def test_catalog_cache_store_refuses_symlinks(tmp_path):
    from app.services.plugin_catalog_sync import (
        PluginCatalogCacheStore,
        PluginCatalogSyncError,
    )

    real_dir = tmp_path / "real"
    real_dir.mkdir()
    link_dir = tmp_path / "linked"
    link_dir.symlink_to(real_dir)

    store = PluginCatalogCacheStore(link_dir)
    assert store.read().cached is False

    jf, bf = _build_fake_remote_repo(
        commit_sha="4" * 40,
        tree_sha="d" * 40,
        blob_files=_sample_five_kind_blobs(),
    )
    with pytest.raises(PluginCatalogSyncError) as exc_info:
        await store.sync(
            repo="YOAO-Labs/YOAO-Plugins",
            ref="main",
            json_fetcher=jf,
            bytes_fetcher=bf,
        )
    assert exc_info.value.error_code == "catalog_cache_unsafe"


@pytest.mark.asyncio
async def test_catalog_cache_store_maps_mkdir_permission_error(monkeypatch, tmp_path):
    from pathlib import Path

    from app.services.plugin_catalog_sync import (
        PluginCatalogCacheStore,
        PluginCatalogSyncError,
    )

    store = PluginCatalogCacheStore(tmp_path / "unwritable" / "plugin-catalog")
    jf, bf = _build_fake_remote_repo(
        commit_sha="4" * 40,
        tree_sha="d" * 40,
        blob_files=_sample_five_kind_blobs(),
    )

    def _deny_mkdir(self, *args, **kwargs):
        raise PermissionError(13, "Permission denied", str(self))

    monkeypatch.setattr(Path, "mkdir", _deny_mkdir)
    with pytest.raises(PluginCatalogSyncError) as exc_info:
        await store.sync(
            repo="YOAO-Labs/YOAO-Plugins",
            ref="main",
            json_fetcher=jf,
            bytes_fetcher=bf,
        )
    assert exc_info.value.status_code == 500
    assert exc_info.value.error_code == "catalog_cache_write_failed"


def test_plugin_catalog_cache_dir_defaults_to_xdg_cache_and_honors_override(
    monkeypatch, tmp_path
):
    from app.config import Settings

    xdg_root = tmp_path / "xdg-cache"
    monkeypatch.setenv("XDG_CACHE_HOME", str(xdg_root))
    monkeypatch.delenv("YOAO_CACHE_DIR", raising=False)
    monkeypatch.delenv("PLUGIN_CATALOG_CACHE_DIR", raising=False)

    default_settings = Settings(_env_file=None)
    expected = str(xdg_root / "yoao" / "plugin-catalog")
    assert default_settings.plugin_catalog_cache_dir == expected

    monkeypatch.setenv("PLUGIN_CATALOG_CACHE_DIR", "   ")
    blank_settings = Settings(_env_file=None)
    assert blank_settings.plugin_catalog_cache_dir == expected

    explicit_dir = tmp_path / "custom-catalog-cache"
    monkeypatch.setenv("PLUGIN_CATALOG_CACHE_DIR", str(explicit_dir))
    explicit_settings = Settings(_env_file=None)
    assert explicit_settings.plugin_catalog_cache_dir == str(explicit_dir)


@pytest.mark.asyncio
async def test_plugin_catalog_endpoints_rbac_audit_and_error_mapping(
    monkeypatch, tmp_path
):
    from uuid import uuid4

    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from slowapi import _rate_limit_exceeded_handler
    from slowapi.errors import RateLimitExceeded

    from app.api.v1 import plugins as plugins_api
    from app.core.ratelimit import limiter
    from app.deps import get_current_user, get_db
    from app.services.audit import AuditAction, AuditService
    from app.services.identity_contracts import IdentityActorFacts
    from app.services.plugin_catalog_sync import (
        PluginCatalogCacheStore,
        PluginCatalogSyncError,
        RemotePluginCatalogResponse,
        RemotePluginCatalogSyncResponse,
    )

    test_app = FastAPI()
    test_app.state.limiter = limiter
    test_app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)
    test_app.include_router(plugins_api.router, prefix="/api/v1/plugins")

    audit_calls: list[dict] = []
    commit_calls = {"count": 0}
    current_role = {"role": "employee"}

    class FakeDB:
        async def execute(self, *_args, **_kwargs):
            pytest.fail("A modern catalog GET must not issue SQL")

        async def commit(self):
            commit_calls["count"] += 1

        async def rollback(self):
            return None

    async def fake_audit_log(_db, **kwargs):
        audit_calls.append(kwargs)

    async def fake_user():
        return IdentityActorFacts(
            id=uuid4(),
            name="catalog-tester",
            email="catalog-tester@example.com",
            role=current_role["role"],
            is_active=True,
        )

    async def fake_db_dep():
        yield FakeDB()

    cached_resp = RemotePluginCatalogResponse(
        source_repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        commit_sha="5" * 40,
        synced_at="2026-12-15T00:00:00+00:00",
        cached=True,
        items=[],
        warnings=[],
    )

    store = PluginCatalogCacheStore(tmp_path)
    store._write_atomic(cached_resp)
    snapshot_text = store.snapshot_path.read_text(encoding="utf-8")
    snapshot_stat = store.snapshot_path.stat()
    loads = json.loads
    snapshot_reads = 0

    def count_snapshot_reads(value, *args, **kwargs):
        nonlocal snapshot_reads
        if value == snapshot_text:
            snapshot_reads += 1
        return loads(value, *args, **kwargs)

    monkeypatch.setattr(AuditService, "log", fake_audit_log)
    monkeypatch.setattr(plugins_api, "plugin_catalog_cache_directory", lambda: tmp_path)

    async def fake_sync(*, ref=None):
        if ref == "bad-ref":
            raise PluginCatalogSyncError(422, "invalid_catalog_ref", "invalid ref")
        return RemotePluginCatalogSyncResponse(
            source_repo="YOAO-Labs/YOAO-Plugins",
            ref=ref or "main",
            commit_sha="6" * 40,
            synced_at="2026-12-15T00:01:00+00:00",
            cached=True,
            items=[],
            warnings=[],
            added_ids=["yolo"],
            updated_ids=[],
            removed_ids=[],
            unchanged_count=0,
        )

    monkeypatch.setattr(plugins_api, "sync_official_plugin_catalog", fake_sync)

    test_app.dependency_overrides[get_current_user] = fake_user
    test_app.dependency_overrides[get_db] = fake_db_dep
    try:
        async with AsyncClient(
            transport=ASGITransport(app=test_app), base_url="http://test"
        ) as client:
            with monkeypatch.context() as catalog_read:
                catalog_read.setattr(json, "loads", count_snapshot_reads)
                r_get = await client.get("/api/v1/plugins/catalog")
            assert r_get.status_code == 200
            assert r_get.json()["cached"] is True
            assert r_get.json()["commit_sha"] == "5" * 40
            assert snapshot_reads == 1
            current_stat = store.snapshot_path.stat()
            assert current_stat.st_ino == snapshot_stat.st_ino
            assert current_stat.st_mtime_ns == snapshot_stat.st_mtime_ns
            assert commit_calls["count"] == 0

            for denied_role in ("employee", "viewer"):
                current_role["role"] = denied_role
                r_denied = await client.post("/api/v1/plugins/catalog/sync")
                assert r_denied.status_code == 403

            current_role["role"] = "project_admin"
            r_extra = await client.post(
                "/api/v1/plugins/catalog/sync", json={"ref": "main", "extra": 1}
            )
            assert r_extra.status_code == 422

            r_bad = await client.post(
                "/api/v1/plugins/catalog/sync", json={"ref": "bad-ref"}
            )
            assert r_bad.status_code == 422
            assert r_bad.json()["detail"]["error_code"] == "invalid_catalog_ref"

            r_ok = await client.post("/api/v1/plugins/catalog/sync")
            assert r_ok.status_code == 200
            assert r_ok.json()["added_ids"] == ["yolo"]
            assert commit_calls["count"] == 1
            assert len(audit_calls) == 1
            assert audit_calls[0]["action"] == AuditAction.PLUGIN_CATALOG_SYNCED
            assert audit_calls[0]["detail"]["actor_role"] == "project_admin"

            current_role["role"] = "super_admin"
            r_super = await client.post(
                "/api/v1/plugins/catalog/sync", json={"ref": "release"}
            )
            assert r_super.status_code == 200
            assert r_super.json()["ref"] == "release"
            assert commit_calls["count"] == 2
            assert len(audit_calls) == 2
    finally:
        test_app.dependency_overrides.pop(get_current_user, None)
        test_app.dependency_overrides.pop(get_db, None)


@pytest.mark.asyncio
async def test_sync_official_plugin_catalog_fetches_bilingual_docs_and_loads_legacy_cache(
    tmp_path,
):
    from app.services.plugin_catalog_sync import (
        PluginCatalogCacheStore,
        sync_official_plugin_catalog,
    )

    cache_dir = tmp_path / "bilingual-catalog"
    theme_manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "theme",
        "plugin_id": "yoao.theme.en-only",
        "version": "1.0.0",
        "display_name": "English Only Theme",
        "description": "English docs theme",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": "yoao-theme/v1",
        "capabilities": ["theme.dark"],
        "extension": {"tokens_file": "tokens.json"},
    }
    bare_manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "format_adapter",
        "plugin_id": "yoao.format.nodocs",
        "version": "1.0.0",
        "display_name": "No Docs Adapter",
        "description": "Adapter without markdown files",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": "yoao-format-adapter/stdio-v1",
        "entrypoint": ["node", "src/main.mjs"],
        "capabilities": ["import"],
        "extension": {"format_id": "nodocs"},
    }
    tokens = {
        "dark": {
            "--sc-background": "#0d1117",
            "--sc-card": "#161b22",
            "--sc-foreground": "#e6edf3",
        }
    }
    yolo_manifest = inference_manifest_bytes(
        "yolo",
        "0.2.0",
        display_name="Ultralytics YOLO 推理插件",
        description="目标检测服务",
        license="AGPL-3.0-only",
    )
    zh_readme = "# YOLO 推理插件\n\n支持目标检测。\n" + ("说明内容。\n" * 900)
    en_readme = "# YOLO Inference Plugin\n\nSupports video tracking and OCR.\n"
    zh_install = "# 安装指南\n\n运行 `docker compose up`。\n"
    en_install = "# Installation\n\nRun `docker compose up`.\n"

    blobs = {
        "plugins/inference/yolo/manifest.json": yolo_manifest,
        "plugins/inference/yolo/README.zh-CN.md": zh_readme.encode("utf-8"),
        "plugins/inference/yolo/README.md": en_readme.encode("utf-8"),
        "plugins/inference/yolo/INSTALL.zh-CN.md": zh_install.encode("utf-8"),
        "plugins/inference/yolo/INSTALL.md": en_install.encode("utf-8"),
        "plugins/theme/en-only/manifest.json": json.dumps(theme_manifest).encode(
            "utf-8"
        ),
        "plugins/theme/en-only/tokens.json": json.dumps(tokens).encode("utf-8"),
        "plugins/theme/en-only/README.md": b"# English Theme\n",
        "plugins/theme/en-only/INSTALL.md": b"# Install Theme\n",
        "plugins/format-adapter/nodocs/manifest.json": json.dumps(bare_manifest).encode(
            "utf-8"
        ),
    }

    jf, bf = _build_fake_remote_repo(
        commit_sha="7" * 40, tree_sha="e" * 40, blob_files=blobs
    )
    res = await sync_official_plugin_catalog(
        repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        cache_dir=cache_dir,
        json_fetcher=jf,
        bytes_fetcher=bf,
    )
    by_id = {item.catalog_id: item for item in res.items}

    yolo = by_id["yolo"]
    assert yolo.readme_markdown == zh_readme
    assert yolo.readme_markdown_zh_cn == zh_readme
    assert yolo.readme_markdown_en == en_readme
    assert yolo.install_markdown == zh_install
    assert yolo.install_markdown_zh_cn == zh_install
    assert yolo.install_markdown_en == en_install
    assert yolo.capabilities == ["inference", "detection"]
    yolo_files = {f.path: f for f in yolo.files}
    assert yolo_files["README.zh-CN.md"].status == "valid"
    assert yolo_files["README.zh-CN.md"].role_label == "详情页说明文档（中文）"
    assert yolo_files["README.md"].status == "valid"
    assert yolo_files["README.md"].role_label == "详情页说明文档（English）"
    assert yolo_files["INSTALL.zh-CN.md"].status == "valid"
    assert yolo_files["INSTALL.zh-CN.md"].role_label == "安装与部署文档（中文）"
    assert yolo_files["INSTALL.md"].status == "valid"
    assert yolo_files["INSTALL.md"].role_label == "安装与部署文档（English）"

    en_only = by_id["yoao.theme.en-only"]
    assert en_only.readme_markdown == "# English Theme\n"
    assert en_only.readme_markdown_zh_cn is None
    assert en_only.readme_markdown_en == "# English Theme\n"
    assert en_only.install_markdown == "# Install Theme\n"
    assert en_only.install_markdown_zh_cn is None
    assert en_only.install_markdown_en == "# Install Theme\n"
    assert [f.path for f in en_only.files if f.status == "missing"] == []

    nodocs = by_id["yoao.format.nodocs"]
    assert nodocs.readme_markdown == ""
    assert nodocs.readme_markdown_zh_cn is None
    assert nodocs.readme_markdown_en is None
    assert nodocs.install_markdown == ""
    assert nodocs.install_markdown_zh_cn is None
    assert nodocs.install_markdown_en is None
    assert [(f.path, f.status) for f in nodocs.files if f.status == "missing"] == [
        ("README.md", "missing")
    ]

    store = PluginCatalogCacheStore(cache_dir)
    persisted = {item.catalog_id: item for item in store.read().items}
    assert persisted["yolo"].readme_markdown_en == en_readme
    assert persisted["yolo"].install_markdown_zh_cn == zh_install
    assert persisted["yolo"].install_markdown_en == en_install

    updated_blobs = {
        **blobs,
        "plugins/inference/yolo/INSTALL.md": b"# Installation\n\nUpdated steps.\n",
    }
    jf2, bf2 = _build_fake_remote_repo(
        commit_sha="8" * 40, tree_sha="f" * 40, blob_files=updated_blobs
    )
    res2 = await sync_official_plugin_catalog(
        repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        cache_dir=cache_dir,
        json_fetcher=jf2,
        bytes_fetcher=bf2,
    )
    assert res2.updated_ids == ["yolo"]

    legacy_dir = tmp_path / "legacy-catalog"
    legacy_dir.mkdir()
    legacy_payload = {
        "source_repo": "YOAO-Labs/YOAO-Plugins",
        "ref": "main",
        "commit_sha": "9" * 40,
        "synced_at": "2026-12-01T00:00:00+00:00",
        "cached": True,
        "warnings": [],
        "items": [
            {
                "catalog_id": "yoao.theme.legacy",
                "category": "ui_theme",
                "extension_point": "theme",
                "scope_tier": "personal",
                "display_name": "Legacy Theme",
                "version": "1.0.0",
                "publisher": "YOAO Official",
                "license": "MIT",
                "source_tier": "official",
                "summary": "Cached before bilingual docs",
                "capabilities": ["theme.dark"],
                "homepage": "https://github.com/YOAO-Labs/YOAO-Plugins",
                "source_url": "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/legacy",
                "repo_path": "plugins/theme/legacy",
                "commit_sha": "9" * 40,
                "content_hash": "b" * 64,
                "readme_markdown": "# Legacy README\n",
            }
        ],
    }
    (legacy_dir / "official-catalog.json").write_text(
        json.dumps(legacy_payload), encoding="utf-8"
    )
    legacy_loaded = PluginCatalogCacheStore(legacy_dir).read()
    assert legacy_loaded.cached is True
    assert len(legacy_loaded.items) == 1
    legacy_item = legacy_loaded.items[0]
    assert legacy_item.readme_markdown == "# Legacy README\n"
    assert legacy_item.readme_markdown_zh_cn is None
    assert legacy_item.readme_markdown_en is None
    assert legacy_item.install_markdown == ""
    assert legacy_item.install_markdown_zh_cn is None
    assert legacy_item.install_markdown_en is None


@pytest.mark.asyncio
async def test_inspect_url_fetches_and_hashes_bilingual_readme_and_install_docs():
    import hashlib

    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "theme",
        "plugin_id": "community.bilingual-theme",
        "version": "1.2.0",
        "display_name": "Bilingual Theme",
        "description": "Theme with bilingual docs",
        "publisher": "community",
        "license": "MIT",
        "protocol_version": "yoao-theme/v1",
        "capabilities": ["dark"],
        "extension": {"theme_id": "bilingual", "tokens_file": "tokens.json"},
    }
    tokens = {
        "dark": {
            "--sc-background": "#121720",
            "--sc-card": "#18202c",
            "--sc-foreground": "#eceff4",
        }
    }
    base = "https://raw.githubusercontent.com/acme/bilingual-theme/v1.2.0"
    manifest_raw = json.dumps(manifest).encode("utf-8")
    tokens_raw = json.dumps(tokens).encode("utf-8")
    zh_readme = b"# \xe4\xb8\xad\xe6\x96\x87\xe8\xaf\xb4\xe6\x98\x8e\n"
    en_readme = b"# English README\n"
    zh_install = b"# \xe4\xb8\xad\xe6\x96\x87\xe5\xae\x89\xe8\xa3\x85\n"
    en_install = b"# English Install\n"
    license_raw = b"MIT License\n"

    full_store = {
        f"{base}/manifest.json": manifest_raw,
        f"{base}/README.zh-CN.md": zh_readme,
        f"{base}/README.md": en_readme,
        f"{base}/INSTALL.zh-CN.md": zh_install,
        f"{base}/INSTALL.md": en_install,
        f"{base}/LICENSE": license_raw,
        f"{base}/tokens.json": tokens_raw,
    }

    async def fetch_full(url: str, _max_bytes: int) -> tuple[int, bytes]:
        if url in full_store:
            return 200, full_store[url]
        return 404, b""

    res = await inspect_plugin_url(
        "https://github.com/acme/bilingual-theme@v1.2.0", fetcher=fetch_full
    )
    assert res.ok is True
    assert res.readme_markdown == zh_readme.decode("utf-8")
    assert res.readme_markdown_zh_cn == zh_readme.decode("utf-8")
    assert res.readme_markdown_en == en_readme.decode("utf-8")
    assert res.install_markdown == zh_install.decode("utf-8")
    assert res.install_markdown_zh_cn == zh_install.decode("utf-8")
    assert res.install_markdown_en == en_install.decode("utf-8")
    assert [f.path for f in res.files] == [
        "manifest.json",
        "README.zh-CN.md",
        "README.md",
        "INSTALL.zh-CN.md",
        "INSTALL.md",
        "LICENSE",
        "tokens.json",
    ]
    assert all(f.status == "valid" for f in res.files)

    expected_hasher = hashlib.sha256()
    for name, body in (
        ("manifest.json", manifest_raw),
        ("README.zh-CN.md", zh_readme),
        ("README.md", en_readme),
        ("INSTALL.zh-CN.md", zh_install),
        ("INSTALL.md", en_install),
        ("LICENSE", license_raw),
        ("tokens.json", tokens_raw),
    ):
        expected_hasher.update(name.encode("utf-8") + b"\0")
        expected_hasher.update(body)
    assert res.content_hash == expected_hasher.hexdigest()

    en_only_store = {
        f"{base}/manifest.json": manifest_raw,
        f"{base}/README.md": en_readme,
        f"{base}/tokens.json": tokens_raw,
    }

    async def fetch_en_only(url: str, _max_bytes: int) -> tuple[int, bytes]:
        if url in en_only_store:
            return 200, en_only_store[url]
        return 404, b""

    res_en = await inspect_plugin_url(
        "https://github.com/acme/bilingual-theme@v1.2.0", fetcher=fetch_en_only
    )
    assert res_en.ok is True
    assert res_en.readme_markdown == "# English README\n"
    assert res_en.readme_markdown_zh_cn is None
    assert res_en.readme_markdown_en == "# English README\n"
    assert res_en.install_markdown is None
    assert res_en.install_markdown_zh_cn is None
    assert res_en.install_markdown_en is None
    assert [f.path for f in res_en.files] == [
        "manifest.json",
        "README.md",
        "tokens.json",
    ]
    assert all(f.status == "valid" for f in res_en.files)

    install_only_store = {
        f"{base}/manifest.json": manifest_raw,
        f"{base}/INSTALL.md": en_install,
        f"{base}/tokens.json": tokens_raw,
    }

    async def fetch_install_only(url: str, _max_bytes: int) -> tuple[int, bytes]:
        if url in install_only_store:
            return 200, install_only_store[url]
        return 404, b""

    res_install_only = await inspect_plugin_url(
        "https://github.com/acme/bilingual-theme@v1.2.0", fetcher=fetch_install_only
    )
    assert res_install_only.ok is True
    assert res_install_only.readme_markdown == ""
    assert res_install_only.install_markdown == "# English Install\n"
    assert [(f.path, f.status) for f in res_install_only.files] == [
        ("manifest.json", "valid"),
        ("README.md", "missing"),
        ("INSTALL.md", "valid"),
        ("tokens.json", "valid"),
    ]


def test_custom_theme_plugin_preference_accepts_bilingual_docs_and_legacy_payloads():
    legacy_entry = _valid_theme_entry()
    stored_legacy, public_legacy = patch_preferences(
        {}, {"ui": {"custom_url_plugins": [legacy_entry]}}
    )
    legacy_out = public_legacy["ui"]["custom_url_plugins"][0]
    assert (
        stored_legacy["ui"]["custom_url_plugins"][0]["readme_markdown"]
        == "# Nord Frost\n"
    )
    assert legacy_out["readme_markdown"] == "# Nord Frost\n"
    assert legacy_out["readme_markdown_zh_cn"] is None
    assert legacy_out["readme_markdown_en"] is None
    assert legacy_out["install_markdown"] is None
    assert legacy_out["install_markdown_zh_cn"] is None
    assert legacy_out["install_markdown_en"] is None

    bilingual_entry = {
        **_valid_theme_entry(),
        "readme_markdown": "# 极地暗色\n",
        "readme_markdown_zh_cn": "# 极地暗色\n",
        "readme_markdown_en": "# Nord Frost\n",
        "install_markdown": "# 安装指引\n",
        "install_markdown_zh_cn": "# 安装指引\n",
        "install_markdown_en": "# Install Guide\n",
    }
    stored, public = patch_preferences(
        {}, {"ui": {"custom_url_plugins": [bilingual_entry]}}
    )
    for target in (
        stored["ui"]["custom_url_plugins"][0],
        public["ui"]["custom_url_plugins"][0],
    ):
        assert target["readme_markdown"] == "# 极地暗色\n"
        assert target["readme_markdown_zh_cn"] == "# 极地暗色\n"
        assert target["readme_markdown_en"] == "# Nord Frost\n"
        assert target["install_markdown"] == "# 安装指引\n"
        assert target["install_markdown_zh_cn"] == "# 安装指引\n"
        assert target["install_markdown_en"] == "# Install Guide\n"

    oversized = {**_valid_theme_entry(), "install_markdown_en": "x" * 65537}
    with pytest.raises(PreferenceValidationError):
        patch_preferences({}, {"ui": {"custom_url_plugins": [oversized]}})


@pytest.mark.asyncio
async def test_notification_channel_delivery_worker_uses_builtin_dispatchers(
    monkeypatch,
):
    from contextlib import asynccontextmanager
    from app.services import notification_channel_delivery as delivery_mod
    from app.services.system_settings_service import SystemSettingsService

    captured: dict[str, object] = {}

    @asynccontextmanager
    async def fake_session_factory():
        yield object()

    async def fake_frontend_base(_db):
        return "https://yoao.example.com"

    class FakeWorker:
        def __init__(
            self,
            data,
            *,
            encryption_key,
            org_dispatcher=None,
            personal_dispatcher=None,
        ):
            captured["encryption_key"] = encryption_key
            captured["org_public_base"] = (
                org_dispatcher._public_base_url if org_dispatcher is not None else None
            )
            captured["personal_public_base"] = (
                personal_dispatcher._public_base_url
                if personal_dispatcher is not None
                else None
            )

        async def run_once(self):
            return {"claimed": 0, "delivered": 0}

    monkeypatch.setattr(SystemSettingsService, "frontend_base_url", fake_frontend_base)
    monkeypatch.setattr(delivery_mod, "NotificationChannelDeliveryWorker", FakeWorker)
    monkeypatch.setattr(
        delivery_mod, "optional_notification_secret", lambda *_args: None
    )

    result = await delivery_mod.run_notification_channel_deliveries(
        session_factory=fake_session_factory
    )
    assert result == {"claimed": 0, "delivered": 0}
    assert captured["org_public_base"] == "https://yoao.example.com"
    assert captured["personal_public_base"] == "https://yoao.example.com"


@pytest.mark.asyncio
async def test_list_user_notification_channels_includes_enabled_event_counts(
    monkeypatch,
):
    from types import SimpleNamespace
    import uuid
    from app.api.v1 import notification_channels as nc_api

    class FakeStore:
        def __init__(self, _db):
            pass

        async def list_user_bindings(self, _user_id):
            return [
                {
                    "channel_id": "feishu_dm",
                    "display_name": "飞书私信",
                    "description": None,
                    "homepage": None,
                    "source_tier": "official",
                    "mode": "builtin_org",
                    "builtin_driver": "feishu_dm",
                    "status": "active",
                    "capabilities": ["deliver", "verify_address"],
                    "address_schema": {
                        "type": "object",
                        "properties": {
                            "open_id": {"type": "string", "title": "Open ID"}
                        },
                        "required": ["open_id"],
                        "additionalProperties": False,
                    },
                    "bound": True,
                    "address": {"open_id": "ou_12345"},
                    "locale": "zh-CN",
                    "verified_at": None,
                    "updated_at": None,
                }
            ]

    class FakeNotificationService:
        def __init__(self, _db):
            pass

        async def get_preferences(self, _user_id):
            return [
                {"type": "task.rejected", "external_channels": {"feishu_dm": True}},
                {"type": "batch.rejected", "external_channels": {"feishu_dm": True}},
                {"type": "export.ready", "external_channels": {"feishu_dm": False}},
                {"type": "user.deactivation_requested", "external_channels": {}},
            ]

    monkeypatch.setattr(nc_api, "NotificationChannelStorePostgresData", FakeStore)
    monkeypatch.setattr(nc_api, "NotificationService", FakeNotificationService)

    out = await nc_api.list_user_notification_channels(
        db=object(), user=SimpleNamespace(id=uuid.uuid4())
    )
    assert len(out.items) == 1
    assert out.items[0].channel_id == "feishu_dm"
    assert out.items[0].enabled_event_count == 2
    assert out.items[0].total_event_count == 3


def _build_git_smart_http_payload(lines: list[str]) -> bytes:
    parts: list[bytes] = []
    header = b"# service=git-upload-pack\n"
    parts.append(f"{len(header) + 4:04x}".encode("ascii") + header)
    parts.append(b"0000")
    for line in lines:
        raw = (line + "\n").encode("utf-8")
        parts.append(f"{len(raw) + 4:04x}".encode("ascii") + raw)
    parts.append(b"0000")
    return b"".join(parts)


def _build_plugin_tarball(
    prefix: str,
    files: dict[str, bytes],
    *,
    symlinks: dict[str, str] | None = None,
    executable: str | None = None,
) -> bytes:
    import io
    import tarfile

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for rel_path, content in files.items():
            info = tarfile.TarInfo(name=f"{prefix}/{rel_path}")
            info.mode = 0o755 if rel_path == executable else 0o644
            info.size = len(content)
            tf.addfile(info, io.BytesIO(content))
        for rel_path, target in (symlinks or {}).items():
            info = tarfile.TarInfo(name=f"{prefix}/{rel_path}")
            info.type = tarfile.SYMTYPE
            info.linkname = target
            tf.addfile(info)
    return buf.getvalue()


def test_parse_git_smart_http_refs_resolves_branches_and_peeled_tags():
    from app.services.plugin_catalog_sync import (
        _parse_git_smart_http_refs,
        _select_commit_sha_from_refs,
    )

    main_sha = "a" * 40
    tag_obj_sha = "b" * 40
    tag_commit_sha = "c" * 40
    light_tag_sha = "d" * 40
    payload = _build_git_smart_http_payload(
        [
            f"{main_sha} HEAD\x00multi_ack symref=HEAD:refs/heads/main",
            f"{main_sha} refs/heads/main",
            f"{tag_obj_sha} refs/tags/v1.0.0",
            f"{tag_commit_sha} refs/tags/v1.0.0^{{}}",
            f"{light_tag_sha} refs/tags/v0.9.0",
        ]
    )

    refs = _parse_git_smart_http_refs(payload)
    assert _select_commit_sha_from_refs(refs, "main") == main_sha
    assert _select_commit_sha_from_refs(refs, "refs/heads/main") == main_sha
    assert _select_commit_sha_from_refs(refs, "v1.0.0") == tag_commit_sha
    assert _select_commit_sha_from_refs(refs, "v0.9.0") == light_tag_sha
    assert _select_commit_sha_from_refs(refs, "nonexistent") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", ["symlink", "traversal", "corrupt"])
async def test_catalog_archive_rejects_unsafe_or_incomplete_input(
    tmp_path, monkeypatch, invalid
):
    from functools import partial

    import httpx

    from app.services.plugin_catalog_sync import (
        PluginCatalogSyncError,
        sync_official_plugin_catalog,
    )

    commit = "1" * 40
    prefix = "plugins/inference/yolo"
    files = {f"{prefix}/manifest.json": inference_manifest_bytes("yolo", "1.0.0")}
    links = {}
    if invalid == "symlink":
        links[f"{prefix}/link"] = "/etc/passwd"
    elif invalid == "traversal":
        files[f"{prefix}/../escape"] = b"escape"
    body = _build_plugin_tarball(f"repo-{commit}", files, symlinks=links)
    if invalid == "corrupt":
        body = b"not-a-gzip-stream"
    transport = httpx.MockTransport(lambda _: httpx.Response(200, content=body))
    monkeypatch.setattr(
        httpx, "AsyncClient", partial(httpx.AsyncClient, transport=transport)
    )
    with pytest.raises(PluginCatalogSyncError) as exc_info:
        await sync_official_plugin_catalog(
            cache_dir=tmp_path, ref=commit, github_token=""
        )
    assert exc_info.value.status_code == 502
    assert exc_info.value.error_code == "catalog_upstream_unavailable"


def _source_files():
    return inference_source_files(
        "rapidocr",
        "1.0.0",
        [
            {
                "execution_mode": "uv_venv",
                "os": "linux",
                "arch": "amd64",
                "device": "cpu",
                "entrypoint": ["python", "serve.py"],
            }
        ],
    )


@pytest.mark.asyncio
async def test_catalog_matches_sdk_snapshot_for_tree_token_and_archive(
    tmp_path, monkeypatch
):
    from functools import partial

    import httpx
    from yoao._plugin_uv import compute_source_tree_sha256

    from app.services.plugin_catalog_sync import sync_official_plugin_catalog

    commit = "4" * 40
    prefix = "plugins/inference/rapidocr/"
    script = "vendor/build #1.py"
    source = _source_files()
    source.update(
        {
            script: b"#" * (2 * 1024 * 1024 + 1),
            "vendor/patch.diff": b"",
            "vendor/.venv/lib.py": b"ignore",
            "logs/log": b"ignore",
            ".yoao-state": b"ignore",
            "module/__pycache__/cache.pyc": b"ignore",
            "models/model.bin": b"ignore",
        }
    )
    root = tmp_path / "source"
    for name, data in source.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    (root / script).chmod(0o755)
    expected = compute_source_tree_sha256(root)
    files = {prefix + name: body for name, body in source.items()}
    files["plugins/inference/other/file.py"] = b"not part of rapidocr"
    jf, bf = _build_fake_remote_repo(
        commit_sha=commit,
        tree_sha="a" * 40,
        blob_files=files,
        executable=prefix + script,
    )
    tree = await sync_official_plugin_catalog(
        cache_dir=tmp_path / "tree", json_fetcher=jf, bytes_fetcher=bf
    )
    assert tree.items[0].source_tree_sha256 == expected

    archive = _build_plugin_tarball(f"repo-{commit}", files, executable=prefix + script)

    async def respond(request):
        url = str(request.url)
        if request.url.host == "codeload.github.com":
            return httpx.Response(200, content=archive)
        if request.url.host == "api.github.com":
            status, obj = await jf(url)
            return httpx.Response(status, json=obj)
        status, data = await bf(url, 32 * 1024 * 1024)
        return httpx.Response(status, content=data)

    transport = httpx.MockTransport(respond)
    monkeypatch.setattr(
        httpx, "AsyncClient", partial(httpx.AsyncClient, transport=transport)
    )
    for ref, token in (("main", "catalog-test-token"), (commit, "")):
        result = await sync_official_plugin_catalog(
            ref=ref, github_token=token, cache_dir=tmp_path / "http"
        )
        assert result.items[0].source_tree_sha256 == expected
    files[prefix + script] += b"x"
    changed = await sync_official_plugin_catalog(
        cache_dir=tmp_path / "tree", json_fetcher=jf, bytes_fetcher=bf
    )
    assert changed.items[0].content_hash == tree.items[0].content_hash
    assert changed.items[0].source_tree_sha256 != expected
    assert changed.updated_ids == ["rapidocr"]


@pytest.mark.asyncio
async def test_submodule_snapshot_requires_matching_gitlink_and_base_tree(tmp_path):
    from app.services.plugin_catalog_sync import (
        PluginCatalogSyncError,
        sync_official_plugin_catalog,
    )
    from yoao._plugin_uv import compute_source_tree_sha256

    prefix = "plugins/inference/rapidocr"
    source = _source_files()
    for name, data in source.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    base = compute_source_tree_sha256(tmp_path)
    vendor = tmp_path / "vendor/core"
    vendor.mkdir(parents=True)
    (vendor / "core.py").write_text("VERSION = 2")
    full = compute_source_tree_sha256(tmp_path)
    proof = {
        "gitlinks": {"vendor/core": "a" * 40},
        "base_sha256": base,
        "source_tree_sha256": full,
    }
    files = {f"{prefix}/{key}": body for key, body in source.items()}
    files["catalog-index.json"] = json.dumps(
        {"plugins": [{"repo_path": prefix, "submodule_snapshot": proof}]}
    ).encode()
    jf, bf = _build_fake_remote_repo(
        commit_sha="c" * 40, tree_sha="d" * 40, blob_files=files
    )
    link = {
        "type": "commit",
        "mode": "160000",
        "path": f"{prefix}/vendor/core",
        "sha": "a" * 40,
    }

    async def fetch(url):
        status, body = await jf(url)
        if "tree" in body:
            body["tree"].append(link)
        return status, body

    async def sync():
        return await sync_official_plugin_catalog(
            cache_dir=tmp_path / "cache", json_fetcher=fetch, bytes_fetcher=bf
        )

    result = await sync()
    assert result.items[0].source_tree_sha256 == full != base
    link["sha"] = "b" * 40
    with pytest.raises(PluginCatalogSyncError, match="子模块"):
        await sync()
    link["sha"] = "a" * 40
    files[f"{prefix}/serve.py"] = b"VERSION = 3"
    with pytest.raises(PluginCatalogSyncError, match="子模块"):
        await sync()


@pytest.mark.asyncio
@pytest.mark.parametrize("missing", ["pyproject.toml", "uv.lock", "matching_version"])
async def test_catalog_does_not_offer_incomplete_uv_projects(tmp_path, missing):
    from app.services.plugin_catalog_sync import sync_official_plugin_catalog

    source = _source_files()
    if missing == "matching_version":
        source["pyproject.toml"] = source["pyproject.toml"].replace(b"1.0.0", b"1.0.1")
    else:
        del source[missing]
    jf, bf = _build_fake_remote_repo(
        commit_sha="5" * 40,
        tree_sha="b" * 40,
        blob_files={f"plugins/inference/rapidocr/{k}": v for k, v in source.items()},
    )
    result = await sync_official_plugin_catalog(
        cache_dir=tmp_path, json_fetcher=jf, bytes_fetcher=bf
    )
    assert not result.items[0].target_artifacts
    assert any("uv.lock" in warning for warning in result.warnings)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fault", ["truncated", "unreadable", "short", "symlink", "missing_mode"]
)
async def test_catalog_rejects_partial_trees_without_replacing_snapshot(
    tmp_path, fault
):
    from app.services.plugin_catalog_sync import (
        PluginCatalogCacheStore,
        PluginCatalogSyncError,
    )

    files = {f"plugins/inference/rapidocr/{k}": v for k, v in _source_files().items()}
    jf, bf = _build_fake_remote_repo(
        commit_sha="5" * 40, tree_sha="b" * 40, blob_files=files
    )
    store = PluginCatalogCacheStore(tmp_path)
    first = await store.sync(json_fetcher=jf, bytes_fetcher=bf)

    async def fetch_tree(url):
        status, obj = await jf(url)
        if "/git/trees/" in url:
            obj["truncated"] = fault == "truncated"
            if fault == "symlink":
                obj["tree"][-1]["mode"] = "120000"
            if fault == "missing_mode":
                del obj["tree"][-1]["mode"]
        return status, obj

    async def fetch_blob(url, limit):
        if url.endswith("/serve.py"):
            if fault == "unreadable":
                return 503, b""
            if fault == "short":
                return 200, b"print"
        return await bf(url, limit)

    with pytest.raises(PluginCatalogSyncError):
        await store.sync(json_fetcher=fetch_tree, bytes_fetcher=fetch_blob)
    assert store.read().items == first.items


@pytest.mark.asyncio
async def test_sync_official_plugin_catalog_unauthenticated_uses_git_archive_without_github_api(
    monkeypatch, tmp_path
):
    import httpx

    from app.services import plugin_catalog_sync as sync_mod

    commit_sha = "e" * 40
    tarball = _build_plugin_tarball(
        f"YOAO-Plugins-{commit_sha}", _sample_five_kind_blobs()
    )
    info_refs_payload = _build_git_smart_http_payload(
        [
            f"{commit_sha} HEAD\x00symref=HEAD:refs/heads/main",
            f"{commit_sha} refs/heads/main",
        ]
    )
    requested_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        requested_urls.append(url)
        if url.startswith("https://api.github.com/"):
            raise AssertionError(
                f"Unauthenticated sync must not call api.github.com: {url}"
            )
        if (
            url
            == "https://github.com/YOAO-Labs/YOAO-Plugins.git/info/refs?service=git-upload-pack"
        ):
            return httpx.Response(200, content=info_refs_payload)
        if (
            url
            == f"https://codeload.github.com/YOAO-Labs/YOAO-Plugins/tar.gz/{commit_sha}"
        ):
            return httpx.Response(200, content=tarball)
        return httpx.Response(404)

    transport = httpx.MockTransport(handler)
    real_async_client = httpx.AsyncClient
    monkeypatch.setattr(
        sync_mod.httpx,
        "AsyncClient",
        lambda *args, **kwargs: real_async_client(*args, transport=transport, **kwargs),
    )

    res = await sync_mod.sync_official_plugin_catalog(
        repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        github_token="",
        cache_dir=tmp_path / "archive-sync",
    )
    assert res.commit_sha == commit_sha
    assert len(res.items) == 4
    assert requested_urls == [
        "https://github.com/YOAO-Labs/YOAO-Plugins.git/info/refs?service=git-upload-pack",
        f"https://codeload.github.com/YOAO-Labs/YOAO-Plugins/tar.gz/{commit_sha}",
    ]

    requested_urls.clear()
    res_sha = await sync_mod.sync_official_plugin_catalog(
        repo="YOAO-Labs/YOAO-Plugins",
        ref=commit_sha,
        github_token="",
        cache_dir=tmp_path / "archive-sync-sha",
    )
    assert res_sha.commit_sha == commit_sha
    assert requested_urls == [
        f"https://codeload.github.com/YOAO-Labs/YOAO-Plugins/tar.gz/{commit_sha}",
    ]


@pytest.mark.asyncio
async def test_sync_official_plugin_catalog_falls_back_to_archive_when_token_rate_limited(
    monkeypatch, tmp_path
):
    import httpx

    from app.services import plugin_catalog_sync as sync_mod

    commit_sha = "f" * 40
    tarball = _build_plugin_tarball(
        f"YOAO-Plugins-{commit_sha}", _sample_five_kind_blobs()
    )
    info_refs_payload = _build_git_smart_http_payload([f"{commit_sha} refs/heads/main"])
    requested_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        requested_urls.append(url)
        if url.startswith("https://api.github.com/"):
            return httpx.Response(
                403,
                headers={"X-RateLimit-Remaining": "0"},
                json={"message": "API rate limit exceeded"},
            )
        if (
            url
            == "https://github.com/YOAO-Labs/YOAO-Plugins.git/info/refs?service=git-upload-pack"
        ):
            return httpx.Response(200, content=info_refs_payload)
        if (
            url
            == f"https://codeload.github.com/YOAO-Labs/YOAO-Plugins/tar.gz/{commit_sha}"
        ):
            return httpx.Response(200, content=tarball)
        return httpx.Response(404)

    transport = httpx.MockTransport(handler)
    real_async_client = httpx.AsyncClient
    monkeypatch.setattr(
        sync_mod.httpx,
        "AsyncClient",
        lambda *args, **kwargs: real_async_client(*args, transport=transport, **kwargs),
    )

    res = await sync_mod.sync_official_plugin_catalog(
        repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        github_token="ghp_test_token",
        cache_dir=tmp_path / "fallback-sync",
    )
    assert res.commit_sha == commit_sha
    assert len(res.items) == 4
    assert requested_urls[0].startswith("https://api.github.com/")
    assert (
        f"https://codeload.github.com/YOAO-Labs/YOAO-Plugins/tar.gz/{commit_sha}"
        in requested_urls
    )


@pytest.mark.asyncio
async def test_catalog_sync_reads_source_runtime_targets_without_catalog_artifacts(
    tmp_path,
):
    import hashlib

    from app.services import plugin_catalog_sync as sync_mod

    commit_sha = "c" * 40
    weight = {
        "id": "det.onnx",
        "path": "models/det.onnx",
        "size_bytes": 1234,
        "sha256": "1" * 64,
        "license": "Apache-2.0",
        "redistributable": True,
        "auth_scope": "public",
        "source_url": "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.9.0/onnx/det.onnx",
    }
    plan = {
        "weights": [weight],
        "selections": [
            {
                "model_id": "ocr-det",
                "variants": {"version": "PP-OCRv5"},
                "asset_free": False,
                "assets": [
                    {
                        "path": weight["path"],
                        "size_bytes": weight["size_bytes"],
                        "sha256": weight["sha256"],
                    }
                ],
            }
        ],
    }
    plan_sha = hashlib.sha256(
        json.dumps(plan, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    manifest_bytes = json.dumps(
        {
            "manifest_schema": "yoao-extension-manifest/v1",
            "extension_point": "inference",
            "plugin_id": "rapidocr",
            "version": "1.0.0",
            "display_name": "RapidOCR",
            "description": "RapidOCR source-native inference plugin",
            "publisher": "YOAO Official",
            "license": "Apache-2.0",
            "protocol_version": "yoao-inference/v2",
            "entrypoint": ["python3", "-m", "uvicorn", "main:app", "--port", "8005"],
            "capabilities": ["inference", "ocr"],
            "resource": {"memory_mb": 2048},
            "extension": {
                "execution_mode": "container",
                "models": [
                    {
                        "id": "ocr-det",
                        "task": "detect",
                        "is_interactive": False,
                        "supported_prompts": ["none"],
                        "supported_inputs": ["full_image"],
                        "supported_geometric_outputs": ["polygon"],
                    }
                ],
                "pools": {"engines": {"cap": 2}},
                "compute": {"device": "cpu", "gpu_memory_mb": 0},
                "asset_manifest_sha256": "2" * 64,
                "allowed_asset_sources": [],
                "managed_model_compatibility": [],
                "weight_plan": plan,
                "runtime_targets": [
                    {
                        "execution_mode": "uv_venv",
                        "os": "linux",
                        "arch": "amd64",
                        "device": "cpu",
                        "entrypoint": [
                            "python",
                            "-m",
                            "uvicorn",
                            "main:app",
                            "--host",
                            "0.0.0.0",
                        ],
                        "gpu_memory_mb": 0,
                        "extras": ["cpu"],
                        "system_dependencies": ["libglib2.0-0"],
                        "asset_manifest_sha256": plan_sha,
                    }
                ],
            },
        }
    ).encode("utf-8")
    pyproject_bytes = (
        b'[project]\nname = "yoao-rapidocr-plugin"\nversion = "1.0.0"\n'
        b'requires-python = ">=3.10"\n[project.optional-dependencies]\ncpu = []\n'
    )
    uv_lock_bytes = (
        b'version = 1\nrevision = 3\nrequires-python = ">=3.10"\n'
        b'[[package]]\nname = "yoao-rapidocr-plugin"\nversion = "1.0.0"\n'
        b'source = { virtual = "." }\n[package.metadata]\nprovides-extras = ["cpu"]\n'
    )
    uv_lock_sha = hashlib.sha256(uv_lock_bytes).hexdigest()
    jf, bf = _build_fake_remote_repo(
        commit_sha=commit_sha,
        tree_sha=commit_sha,
        blob_files={
            "plugins/inference/rapidocr/manifest.json": manifest_bytes,
            "plugins/inference/rapidocr/pyproject.toml": pyproject_bytes,
            "plugins/inference/rapidocr/uv.lock": uv_lock_bytes,
            "plugins/inference/rapidocr/main.py": b"app = None\n",
        },
    )
    res = await sync_mod.sync_official_plugin_catalog(
        repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        cache_dir=tmp_path / "source-sync",
        json_fetcher=jf,
        bytes_fetcher=bf,
    )
    assert len(res.items) == 1
    item = res.items[0]
    assert item.catalog_id == "rapidocr"
    assert item.version == "1.0.0"
    assert item.python_version == ">=3.10"
    assert item.lockfile == "uv.lock"
    assert item.lockfile_sha256 == uv_lock_sha
    assert len(item.weights) == 1
    assert item.weights[0].path == "models/det.onnx"
    assert len(item.target_artifacts) == 1
    target = item.target_artifacts[0]
    assert target.execution_mode == "uv_venv"
    assert target.device == "cpu"
    assert target.python_version == ">=3.10"
    assert target.lockfile == "uv.lock"
    assert target.lockfile_sha256 == uv_lock_sha
    assert target.extras == ["cpu"]
    assert target.system_dependencies == ["libglib2.0-0"]
    assert target.weights[0].sha256 == weight["sha256"]
    assert target.entrypoint == [
        "python",
        "-m",
        "uvicorn",
        "main:app",
        "--host",
        "0.0.0.0",
    ]
