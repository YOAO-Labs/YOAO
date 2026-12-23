from __future__ import annotations

import hashlib
import json
import uuid
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.services import custom_plugin_catalog as cpc
from app.services.custom_plugin_catalog import CustomPluginCatalogStorePostgresData
from app.services.plugin_catalog_sync import (
    RemoteCatalogPluginItemOut,
    RemotePluginCatalogSyncResponse,
)
from app.services.plugin_url_inspector import (
    DetectedPluginFileOut,
    InspectedManifestSummaryOut,
    PluginUrlInspectResponse,
    inspect_plugin_url,
)


def _fake_inspect_ok(
    *,
    source_url: str = "https://github.com/acme/yoao-custom-voc",
    plugin_id: str = "acme.format.custom-voc",
    format_id: str = "custom-voc",
    version: str = "1.2.0",
    display_name: str = "ACME VOC Adapter",
    extension_point: str = "format_adapter",
    extra_extension: dict[str, Any] | None = None,
    artifact: str | None = None,
) -> PluginUrlInspectResponse:
    ext: dict[str, Any] = {}
    if extension_point == "format_adapter":
        ext["format_id"] = format_id
        ext["media_types"] = ["image"]
    if extra_extension:
        ext.update(extra_extension)
    protocol = {
        "format_adapter": "yoao-format-adapter/stdio-v1",
        "inference": "yoao-inference/v2",
        "trainer": "yoao-trainer/v1",
        "theme": "yoao-theme/v1",
    }[extension_point]
    capabilities = {
        "format_adapter": ["import", "export"],
        "inference": ["detection"],
        "trainer": ["train"],
        "theme": ["dark"],
    }[extension_point]
    manifest = InspectedManifestSummaryOut(
        manifest_schema="yoao-extension-manifest/v1",
        extension_point=extension_point,
        plugin_id=plugin_id,
        version=version,
        display_name=display_name,
        description="Custom format adapter for ACME",
        homepage="https://github.com/acme/yoao-custom-voc",
        publisher="acme",
        license="MIT",
        protocol_version=protocol,
        capabilities=capabilities,
        artifact=artifact,
        extension=ext,
    )
    digest = hashlib.sha256(
        f"{source_url}:{plugin_id}:{format_id}:{version}".encode("utf-8")
    ).hexdigest()
    return PluginUrlInspectResponse(
        ok=True,
        source_url=source_url,
        normalized_source=f"github:acme/{plugin_id}@main",
        pinned_ref="main",
        content_hash=digest,
        execution="data" if extension_point == "theme" else "direct",
        needs_approval=extension_point != "theme",
        approval_fingerprint=None
        if extension_point == "theme"
        else f"ap1-{digest[:16]}",
        execution_summary="summary",
        grants=["grant-1"],
        can_install=bool(artifact or extension_point in ("theme", "format_adapter")),
        required_permissions=["grant-1"],
        artifact_identity=artifact,
        runtime_format_id=format_id if extension_point == "format_adapter" else None,
        files=[
            DetectedPluginFileOut(
                path="manifest.json",
                role_label="扩展主清单",
                required=True,
                status="valid",
                size_bytes=256,
                detail="valid",
            )
        ],
        manifest=manifest,
        raw_manifest_json=json.dumps(manifest.model_dump(mode="json")),
        readme_markdown="# ACME VOC\n",
    )


@pytest.mark.asyncio
async def test_inspect_url_refuses_sensitive_query_and_fragments():
    q = await inspect_plugin_url(
        "https://github.com/acme/plugin?access_token=supersecret"
    )
    assert q.ok is False
    assert q.error_code == "url_sensitive_query_refused"

    frag = await inspect_plugin_url("https://github.com/acme/plugin#readme")
    assert frag.ok is False
    assert frag.error_code == "url_fragment_refused"


@pytest.mark.asyncio
async def test_custom_catalog_rbac_crud_revision_and_idempotency(
    httpx_client: AsyncClient,
    auth_headers: dict[str, str],
    project_admin,
    annotator,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
):
    from tests.conftest import _create_user

    _, pm_tok = project_admin
    _, anno_tok = annotator
    _, viewer_tok = await _create_user(
        db_session, "viewer", f"viewer-{uuid.uuid4().hex[:6]}@test.local", "Viewer"
    )
    admin_headers = auth_headers
    pm_headers = {"Authorization": f"Bearer {pm_tok}"}
    anno_headers = {"Authorization": f"Bearer {anno_tok}"}
    viewer_headers = {"Authorization": f"Bearer {viewer_tok}"}
    client = httpx_client
    uid = uuid.uuid4().hex[:8]
    plugin_id = f"acme.format.voc-{uid}"
    fmt_id = f"acme-voc-{uid}"
    src_url = f"https://github.com/acme/voc-{uid}"
    current_version = {"v": "1.0.0"}

    async def _fake_inspect(raw_url: str, **_kwargs):
        return _fake_inspect_ok(
            source_url=raw_url,
            plugin_id=plugin_id,
            format_id=fmt_id,
            version=current_version["v"],
            extra_extension={"unknown_extra": "must-not-persist"},
        )

    monkeypatch.setattr(cpc, "inspect_plugin_url", _fake_inspect)

    for forbidden_headers in (pm_headers, anno_headers, viewer_headers):
        res_post = await client.post(
            "/api/v1/admin/plugins/custom-catalog",
            headers=forbidden_headers,
            json={"source_type": "url", "source_url": src_url},
        )
        assert res_post.status_code == 403

        res_del = await client.delete(
            f"/api/v1/admin/plugins/custom-catalog/{plugin_id}?expected_revision=1",
            headers=forbidden_headers,
        )
        assert res_del.status_code == 403

    created = await client.post(
        "/api/v1/admin/plugins/custom-catalog",
        headers=admin_headers,
        json={"source_type": "url", "source_url": src_url},
    )
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["outcome"] == "created"
    entry = body["entry"]
    assert entry["catalog_id"] == plugin_id
    assert entry["manifest_plugin_id"] == plugin_id
    assert entry["runtime_format_id"] == fmt_id
    assert entry["source_tier"] == "third_party"
    assert entry["revision"] == 1
    assert entry["has_valid_manifest"] is True
    assert entry["match_plugin_ids"][0] == fmt_id
    assert plugin_id in entry["match_plugin_ids"]
    assert "unknown_extra" not in json.dumps(entry["projected_manifest"])

    for reader_headers in (admin_headers, pm_headers, anno_headers, viewer_headers):
        listed = await client.get(
            "/api/v1/plugins/custom-catalog", headers=reader_headers
        )
        assert listed.status_code == 200
        found = [x for x in listed.json() if x["catalog_id"] == plugin_id]
        assert len(found) == 1
        assert found[0]["source_tier"] == "third_party"

    replay = await client.post(
        "/api/v1/admin/plugins/custom-catalog",
        headers=admin_headers,
        json={"source_type": "url", "source_url": src_url},
    )
    assert replay.status_code == 200
    assert replay.json()["outcome"] == "unchanged"
    assert replay.json()["entry"]["revision"] == 1

    current_version["v"] = "1.1.0"
    conflict_no_rev = await client.post(
        "/api/v1/admin/plugins/custom-catalog",
        headers=admin_headers,
        json={"source_type": "url", "source_url": src_url},
    )
    assert conflict_no_rev.status_code == 409
    assert (
        conflict_no_rev.json()["detail"]["error_code"]
        == "custom_catalog_already_exists"
    )

    conflict_stale = await client.post(
        "/api/v1/admin/plugins/custom-catalog",
        headers=admin_headers,
        json={"source_type": "url", "source_url": src_url, "expected_revision": 99},
    )
    assert conflict_stale.status_code == 409
    assert (
        conflict_stale.json()["detail"]["error_code"]
        == "custom_catalog_revision_conflict"
    )

    updated = await client.post(
        "/api/v1/admin/plugins/custom-catalog",
        headers=admin_headers,
        json={"source_type": "url", "source_url": src_url, "expected_revision": 1},
    )
    assert updated.status_code == 200
    assert updated.json()["outcome"] == "updated"
    assert updated.json()["entry"]["version"] == "1.1.0"
    assert updated.json()["entry"]["revision"] == 2

    del_conflict = await client.delete(
        f"/api/v1/admin/plugins/custom-catalog/{plugin_id}?expected_revision=1",
        headers=admin_headers,
    )
    assert del_conflict.status_code == 409

    deleted = await client.delete(
        f"/api/v1/admin/plugins/custom-catalog/{plugin_id}?expected_revision=2",
        headers=admin_headers,
    )
    assert deleted.status_code == 200
    assert deleted.json()["catalog_id"] == plugin_id

    listed_after = await client.get(
        "/api/v1/plugins/custom-catalog", headers=admin_headers
    )
    assert not any(x["catalog_id"] == plugin_id for x in listed_after.json())


@pytest.mark.asyncio
async def test_custom_catalog_rejects_official_aliases_secrets_themes_and_keeps_manual_info_only(
    httpx_client: AsyncClient,
    auth_headers: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
):
    client = httpx_client
    admin_headers = auth_headers
    for reserved in (
        "yoao.format.labelme-json",
        "labelme-json",
        "coco",
        "yolo",
        "feishu_dm",
    ):
        res = await client.post(
            "/api/v1/admin/plugins/custom-catalog",
            headers=admin_headers,
            json={
                "source_type": "manual",
                "catalog_id": reserved,
                "extension_point": "format_adapter",
                "display_name": "Shadow Attempt",
            },
        )
        assert res.status_code == 409, (reserved, res.text)
        assert (
            res.json()["detail"]["error_code"] == "custom_catalog_official_id_conflict"
        )

    async def _fake_theme(raw_url: str, **_kwargs):
        return _fake_inspect_ok(
            source_url=raw_url,
            plugin_id="acme.theme.dark",
            extension_point="theme",
        )

    monkeypatch.setattr(cpc, "inspect_plugin_url", _fake_theme)
    res_theme = await client.post(
        "/api/v1/admin/plugins/custom-catalog",
        headers=admin_headers,
        json={"source_type": "url", "source_url": "https://github.com/acme/theme"},
    )
    assert res_theme.status_code == 422
    assert (
        res_theme.json()["detail"]["error_code"] == "custom_catalog_theme_personal_only"
    )

    res_secret_hp = await client.post(
        "/api/v1/admin/plugins/custom-catalog",
        headers=admin_headers,
        json={
            "source_type": "manual",
            "catalog_id": f"acme.inf.{uuid.uuid4().hex[:6]}",
            "extension_point": "inference",
            "display_name": "Secret Homepage",
            "homepage": "https://github.com/acme/repo?token=ghp_secret",
        },
    )
    assert res_secret_hp.status_code == 422
    assert res_secret_hp.json()["detail"]["error_code"] == "url_sensitive_query_refused"

    res_secret_manifest = await client.post(
        "/api/v1/admin/plugins/custom-catalog",
        headers=admin_headers,
        json={
            "source_type": "manual",
            "catalog_id": f"acme.inf.{uuid.uuid4().hex[:6]}",
            "extension_point": "inference",
            "display_name": "Secret Manifest",
            "raw_manifest_json": json.dumps(
                {
                    "manifest_schema": "yoao-extension-manifest/v1",
                    "extension_point": "inference",
                    "plugin_id": f"acme.inf.{uuid.uuid4().hex[:6]}",
                    "version": "1.0.0",
                    "display_name": "Secret Manifest",
                    "publisher": "acme",
                    "license": "MIT",
                    "protocol_version": "yoao-inference/v2",
                    "capabilities": ["detection"],
                    "extension": {"api_token": "secret123"},
                }
            ),
        },
    )
    assert res_secret_manifest.status_code == 422
    assert (
        res_secret_manifest.json()["detail"]["error_code"]
        == "custom_catalog_sensitive_field_refused"
    )

    uid = uuid.uuid4().hex[:8]
    manual_id = f"acme.manual.{uid}"
    res_manual = await client.post(
        "/api/v1/admin/plugins/custom-catalog",
        headers=admin_headers,
        json={
            "source_type": "manual",
            "catalog_id": manual_id,
            "extension_point": "format_adapter",
            "display_name": "Manual Info Only",
            "homepage": "https://github.com/acme/manual-docs",
        },
    )
    assert res_manual.status_code == 201, res_manual.text
    manual_entry = res_manual.json()["entry"]
    assert manual_entry["source_type"] == "manual"
    assert manual_entry["source_url"] is None
    assert manual_entry["homepage"] == "https://github.com/acme/manual-docs"
    assert manual_entry["has_valid_manifest"] is False
    assert manual_entry["install_eligible"] is False
    assert manual_entry["source_tier"] == "third_party"

    del_manual = await client.delete(
        f"/api/v1/admin/plugins/custom-catalog/{manual_id}?expected_revision={manual_entry['revision']}",
        headers=admin_headers,
    )
    assert del_manual.status_code == 200


@pytest.mark.asyncio
async def test_official_catalog_sync_preserves_custom_catalog_entries(
    httpx_client: AsyncClient,
    auth_headers: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
):
    client = httpx_client
    admin_headers = auth_headers
    uid = uuid.uuid4().hex[:8]
    cid = f"acme.keep.{uid}"
    created = await client.post(
        "/api/v1/admin/plugins/custom-catalog",
        headers=admin_headers,
        json={
            "source_type": "manual",
            "catalog_id": cid,
            "extension_point": "format_adapter",
            "display_name": "Survives Official Sync",
        },
    )
    assert created.status_code == 201
    rev = created.json()["entry"]["revision"]

    from app.api.v1 import plugins as plugins_api

    async def _fake_sync(*, ref=None):
        return RemotePluginCatalogSyncResponse(
            source_repo="YOAO-Labs/YOAO-Plugins",
            ref=ref or "main",
            commit_sha="a" * 40,
            synced_at="2026-12-22T00:00:00Z",
            cached=True,
            items=[
                RemoteCatalogPluginItemOut(
                    catalog_id="yoao.format.labelme-json",
                    category="format_adapter",
                    extension_point="format_adapter",
                    scope_tier="project",
                    display_name="LabelMe JSON",
                    version="0.2.0",
                    publisher="YOAO Official",
                    license="MIT",
                    source_tier="official",
                    summary="Official LabelMe",
                    capabilities=["import", "export"],
                    homepage="https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/format-adapter/labelme-json",
                    source_url="https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/format-adapter/labelme-json",
                    repo_path="plugins/format-adapter/labelme-json",
                    commit_sha="a" * 40,
                    content_hash="b" * 64,
                    match_plugin_ids=["labelme-json", "yoao.format.labelme-json"],
                )
            ],
            warnings=[],
            added_ids=[],
            updated_ids=["yoao.format.labelme-json"],
            removed_ids=[],
            unchanged_count=0,
        )

    monkeypatch.setattr(plugins_api, "sync_official_plugin_catalog", _fake_sync)
    sync_res = await client.post(
        "/api/v1/plugins/catalog/sync", headers=admin_headers, json={}
    )
    assert sync_res.status_code == 200
    assert any(
        item["catalog_id"] == "yoao.format.labelme-json"
        and "labelme-json" in item["match_plugin_ids"]
        for item in sync_res.json()["items"]
    )

    listed = await client.get("/api/v1/plugins/custom-catalog", headers=admin_headers)
    assert listed.status_code == 200
    assert any(x["catalog_id"] == cid for x in listed.json())

    await client.delete(
        f"/api/v1/admin/plugins/custom-catalog/{cid}?expected_revision={rev}",
        headers=admin_headers,
    )


@pytest.mark.asyncio
async def test_custom_catalog_restricted_login_role_blocks_direct_table_allows_functions(
    test_db_url: str,
):
    from sqlalchemy.engine import make_url

    role_name = f"yoao_test_cat_{uuid.uuid4().hex[:8]}"
    role_pwd = f"P_{uuid.uuid4().hex}"
    cid = f"acme.role.{uuid.uuid4().hex[:8]}"

    admin_engine = create_async_engine(test_db_url, echo=False)
    async with admin_engine.begin() as conn:
        database = await conn.scalar(text("SELECT quote_ident(current_database())"))
        await conn.execute(
            text(
                f"CREATE ROLE {role_name} LOGIN PASSWORD '{role_pwd}' "
                "NOSUPERUSER NOCREATEDB NOCREATEROLE"
            )
        )
        await conn.execute(text(f"GRANT CONNECT ON DATABASE {database} TO {role_name}"))
        await conn.execute(
            text(f"GRANT USAGE ON SCHEMA yoao_settings_v1 TO {role_name}")
        )
        for sig in (
            "yoao_settings_v1.list_custom_plugin_catalog_entries()",
            "yoao_settings_v1.get_custom_plugin_catalog_entry(text)",
            "yoao_settings_v1.upsert_custom_plugin_catalog_entry(jsonb)",
            "yoao_settings_v1.delete_custom_plugin_catalog_entry(text, integer)",
        ):
            await conn.execute(text(f"GRANT EXECUTE ON FUNCTION {sig} TO {role_name}"))

    base_url = make_url(test_db_url)
    restricted_url = base_url.set(username=role_name, password=role_pwd)
    engine = create_async_engine(restricted_url, echo=False)
    try:
        maker = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
        async with maker() as restricted_db:
            with pytest.raises(ProgrammingError):
                await restricted_db.execute(
                    text("SELECT * FROM yoao_settings_v1.custom_plugin_catalog_entries")
                )
            await restricted_db.rollback()

            store = CustomPluginCatalogStorePostgresData(restricted_db)
            created = await store.upsert_entry(
                {
                    "catalog_id": cid,
                    "extension_point": "format_adapter",
                    "source_type": "manual",
                    "source_url": None,
                    "normalized_source": None,
                    "pinned_ref": None,
                    "display_name": "Restricted Role Test",
                    "version": "1.0.0",
                    "publisher": "acme",
                    "license": "MIT",
                    "summary": "ok",
                    "homepage": None,
                    "capabilities": ["import"],
                    "match_plugin_ids": [cid],
                    "manifest_plugin_id": None,
                    "runtime_format_id": None,
                    "protocol_version": None,
                    "artifact": None,
                    "icon_data_url": None,
                    "readme_markdown": None,
                    "readme_markdown_zh_cn": None,
                    "readme_markdown_en": None,
                    "install_markdown": None,
                    "install_markdown_zh_cn": None,
                    "install_markdown_en": None,
                    "projected_manifest": None,
                    "files": [],
                    "content_hash": "a" * 64,
                    "has_valid_manifest": False,
                    "install_eligible": False,
                    "expected_revision": None,
                    "actor_id": str(uuid.uuid4()),
                }
            )
            assert created.outcome == "created"
            entries = await store.list_entries()
            assert any(e.catalog_id == cid for e in entries)
            deleted = await store.delete_entry(cid, created.entry.revision)
            assert deleted.catalog_id == cid
            await restricted_db.commit()
    finally:
        await engine.dispose()
        async with admin_engine.begin() as conn:
            await conn.execute(
                text(f"REVOKE ALL ON SCHEMA yoao_settings_v1 FROM {role_name}")
            )
            for sig in (
                "yoao_settings_v1.list_custom_plugin_catalog_entries()",
                "yoao_settings_v1.get_custom_plugin_catalog_entry(text)",
                "yoao_settings_v1.upsert_custom_plugin_catalog_entry(jsonb)",
                "yoao_settings_v1.delete_custom_plugin_catalog_entry(text, integer)",
            ):
                await conn.execute(
                    text(f"REVOKE ALL ON FUNCTION {sig} FROM {role_name}")
                )
            await conn.execute(
                text(f"REVOKE CONNECT ON DATABASE {database} FROM {role_name}")
            )
            await conn.execute(text(f"DROP ROLE IF EXISTS {role_name}"))
        await admin_engine.dispose()


@pytest.mark.asyncio
async def test_custom_catalog_accepts_manifest_aligned_metadata_lengths(
    db_session, super_admin, httpx_client
):
    _, token = super_admin
    long_license = "GPL-2.0-or-later WITH Classpath-exception-2.0"
    long_version = "1.0.0-rc.20261223+" + "a" * 64
    long_publisher = "Acme Vision Research Organization " + "B" * 80
    resp = await httpx_client.post(
        "/api/v1/admin/plugins/custom-catalog",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "source_type": "manual",
            "catalog_id": f"acme.longmeta.{uuid.uuid4().hex[:6]}",
            "extension_point": "inference",
            "display_name": "Long Metadata Plugin",
            "version": long_version,
            "publisher": long_publisher,
            "license": long_license,
        },
    )
    assert resp.status_code == 201, resp.text
    entry = resp.json()["entry"]
    assert entry["version"] == long_version
    assert entry["publisher"] == long_publisher
    assert entry["license"] == long_license
