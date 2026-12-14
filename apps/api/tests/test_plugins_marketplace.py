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


@pytest.mark.asyncio
async def test_inspect_url_allows_intranet_host_when_allowlisted_but_hard_blocks_link_local():
    manifest = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "format_adapter",
        "plugin_id": "corp.format.custom",
        "version": "1.0.0",
        "display_name": "Corp Format",
        "publisher": "Corp",
        "license": "MIT",
        "protocol_version": "yoao-format-adapter/v1",
        "entrypoint": ["node", "server.mjs"],
        "capabilities": ["import"],
        "extension": {"format_id": "corp-custom"},
    }

    async def fake_fetch(url: str, _max_bytes: int) -> tuple[int, bytes]:
        if url.endswith("/manifest.json"):
            return 200, json.dumps(manifest).encode("utf-8")
        return 404, b""

    ok_res = await inspect_plugin_url(
        "http://10.24.8.15/plugins/corp/manifest.json",
        allowlisted_hosts=frozenset({"10.24.0.0/16"}),
        fetcher=fake_fetch,
    )
    assert ok_res.ok is True
    assert ok_res.manifest is not None
    assert ok_res.manifest.plugin_id == "corp.format.custom"

    ok_suffix = await inspect_plugin_url(
        "https://git.internal.corp/plugins/corp/manifest.json",
        allowlisted_hosts=frozenset({".internal.corp"}),
        fetcher=fake_fetch,
    )
    assert ok_suffix.ok is True

    blocked_ll = await inspect_plugin_url(
        "http://169.254.169.254/latest/meta-data/manifest.json",
        allowlisted_hosts=frozenset({"169.254.169.254"}),
        fetcher=fake_fetch,
    )
    assert blocked_ll.ok is False
    assert blocked_ll.error_code in {"host_denied", "insecure_http_refused"}


def test_normalize_plugin_allowlist_enforces_loopback_and_ssrf_rules():
    from app.services.plugin_egress_settings import normalize_plugin_allowlist

    assert normalize_plugin_allowlist(
        "inference_plugin_private_host_allowlist",
        [" 10.0.1.0/24 ", ".Corp.Local.", "10.0.1.0/24"],
    ) == ["10.0.1.0/24", ".corp.local"]

    assert normalize_plugin_allowlist(
        "inference_plugin_loopback_host_allowlist",
        ["127.0.0.1", "localhost", "::1"],
    ) == ["127.0.0.1", "localhost", "::1"]

    with pytest.raises(ValueError, match="回环"):
        normalize_plugin_allowlist(
            "format_adapter_host_allowlist",
            ["127.0.0.1"],
        )

    with pytest.raises(ValueError, match="链路本地"):
        normalize_plugin_allowlist(
            "inference_plugin_private_host_allowlist",
            ["169.254.169.254"],
        )

    with pytest.raises(ValueError, match="URL scheme"):
        normalize_plugin_allowlist(
            "plugin_catalog_source_host_allowlist",
            ["https://gitlab.internal.corp"],
        )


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
        mode="direct",
        status="disabled",
        revision=2,
        capabilities=["import", "export"],
        endpoint_url="http://10.0.0.88:9100",
    )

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

    ch_record = {
        "id": str(uuid4()),
        "channel_id": "feishu_dm",
        "version": "1.0.0",
        "display_name": "飞书私信",
        "description": None,
        "homepage": None,
        "source_tier": "official",
        "mode": "direct",
        "status": "prepared",
        "revision": 1,
        "capabilities": ["deliver"],
        "endpoint_url": "http://10.0.0.77:9200",
        "auth_token_sha256": "f" * 64,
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

            asset_approvals[container_id] = {
                "revision": 2,
                "decision": {
                    "descriptor_sha256": "a" * 64,
                    "approved": [{"model_id": "m1", "variants": {}}],
                },
            }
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
