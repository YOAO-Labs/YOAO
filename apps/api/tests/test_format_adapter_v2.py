"""Dual v1+v2 format adapter contracts, registration, directional options, and media_layout."""

from __future__ import annotations

import base64
import copy
import hashlib
import io
import json
import os
import tempfile
import uuid
import zipfile
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from botocore.exceptions import ClientError
from cryptography.fernet import Fernet
from pydantic import ValidationError

from app.api.v1 import format_adapter_plugins as format_adapter_api
from app.config import settings
from app.modules.labeling.format_adapter_contract import (
    FORMAT_ADAPTER_PROTOCOL_V1,
    FORMAT_ADAPTER_PROTOCOL_V2,
    FormatAdapterExportRenderRequest,
    FormatAdapterExportRenderResponse,
    FormatAdapterExportRenderResponseV2,
    FormatAdapterExtensionV1,
    FormatAdapterExtensionV2,
    FormatAdapterImportParseRequest,
    FormatAdapterManifestV1,
    FormatAdapterSetupResponseV1,
    FormatAdapterSetupResponseV2,
    MAX_EXPORT_FILES,
    merge_option_schemas,
    parse_format_adapter_export_render_response,
    parse_format_adapter_setup_response,
    validate_accept_entry,
    validate_group_id,
    validate_manifest_matches_setup,
)
from app.modules.labeling.format_adapter_security import (
    FormatAdapterHttpClient,
    FormatAdapterHttpError,
)
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStoreError,
    FormatAdapterStorePostgresData,
)
from app.schemas.mask_format import (
    FormatExportCapability,
    FormatImportCapability,
)
from app.services import export_media_transfer, jobs_lifecycle_data as async_job_service
from app.services.content_snapshot import ContentError
from app.services.exporting import export_host as export_host_module
from app.services.exporting.export_host import (
    InMemoryImageExportHost,
    SqlAlchemyExportHost,
    ZipExportSink,
)
from app.services.exporting.image_delivery import Delivery
from app.services.exporting.packaging import build_export_zip
from app.services.mask_formats.contracts import (
    ExportFileEntry,
    ExportMediaRef,
    ExportRenderContext,
    FormatDescriptor,
    FormatImportPreviewResult,
    FormatProjectContext,
    ResolvedTaskInfo,
    StagedObject,
)
from app.services.mask_formats.remote_adapter import RemoteFormatAdapter
from app.services.plugin_url_inspector import validate_extension_manifest_v1
from app.services.reference_keys import reference_key
from tests.factory import build_tool_bindings, create_project

SHA = "c" * 64

IMPORT_OPTIONS_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "properties": {
        "ignore_unsupported_shapes": {
            "type": "boolean",
            "title": "忽略不支持形状",
            "default": False,
        }
    },
}

EXPORT_OPTIONS_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "properties": {
        "include_images": {
            "type": "boolean",
            "title": "包含原始图像",
            "default": False,
        }
    },
}


def _v1_setup_payload(format_id: str = "legacy-v1") -> dict[str, Any]:
    return {
        "protocol_version": FORMAT_ADAPTER_PROTOCOL_V1,
        "format_id": format_id,
        "adapter_version": "1.0.0",
        "manifest_version": "1",
        "display_name": "Legacy V1",
        "description": "Legacy v1 adapter",
        "homepage": "https://example.com/legacy-v1",
        "media_types": ["image"],
        "capabilities": ["import", "export"],
        "option_schema": copy.deepcopy(IMPORT_OPTIONS_SCHEMA),
    }


def _v2_setup_payload(format_id: str = "labelme-v2") -> dict[str, Any]:
    return {
        "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
        "format_id": format_id,
        "adapter_version": "2.0.0",
        "manifest_version": "1",
        "display_name": "LabelMe JSON",
        "description": "LabelMe v2 adapter",
        "homepage": "https://example.com/labelme-v2",
        "group": "labelme",
        "group_label": "LabelMe",
        "group_description": "LabelMe JSON 格式族",
        "media_types": ["image"],
        "capabilities": ["import", "export"],
        "import": {
            "accept": [".json"],
            "options": copy.deepcopy(IMPORT_OPTIONS_SCHEMA),
        },
        "export": {
            "options": copy.deepcopy(EXPORT_OPTIONS_SCHEMA),
            "includes_media": True,
        },
    }


def _v2_manifest_payload(
    format_id: str = "labelme-v2",
    *,
    extension_override: dict[str, Any] | None = None,
    capabilities: list[str] | None = None,
) -> dict[str, Any]:
    extension: dict[str, Any] = {
        "format_id": format_id,
        "adapter_version": "2.0.0",
        "manifest_version": "1",
        "media_types": ["image"],
        "group": "labelme",
        "group_label": "LabelMe",
        "group_description": "LabelMe JSON 格式族",
        "import": {
            "accept": [".json"],
            "options": copy.deepcopy(IMPORT_OPTIONS_SCHEMA),
        },
        "export": {
            "options": copy.deepcopy(EXPORT_OPTIONS_SCHEMA),
            "includes_media": True,
        },
    }
    if extension_override is not None:
        extension.update(extension_override)
    return {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "format_adapter",
        "plugin_id": f"yoao.format.{format_id}",
        "version": "2.0.0",
        "display_name": "LabelMe JSON",
        "description": "LabelMe v2 manifest",
        "homepage": "https://example.com/labelme-v2",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
        "entrypoint": ["node", "server.mjs"],
        "capabilities": capabilities or ["import", "export"],
        "resource": {"memory_mb": 256},
        "extension": extension,
    }


def test_setup_response_v1_and_v2_contracts_and_rejections() -> None:
    v1 = parse_format_adapter_setup_response(_v1_setup_payload())
    assert isinstance(v1, FormatAdapterSetupResponseV1)
    assert v1.option_schema == IMPORT_OPTIONS_SCHEMA

    v2 = parse_format_adapter_setup_response(_v2_setup_payload())
    assert isinstance(v2, FormatAdapterSetupResponseV2)
    assert v2.group == "labelme"
    assert v2.group_label == "LabelMe"
    assert v2.import_spec is not None
    assert v2.import_spec.accept == [".json"]
    assert v2.export_spec is not None
    assert v2.export_spec.includes_media is True

    with pytest.raises(ValueError, match="unsupported format adapter protocol_version"):
        parse_format_adapter_setup_response(
            {**_v2_setup_payload(), "protocol_version": "yoao-format-adapter/v3"}
        )

    with pytest.raises(ValidationError):
        parse_format_adapter_setup_response(
            {**_v2_setup_payload(), "option_schema": {}}
        )

    for v2_key, value in (
        ("group", "labelme"),
        ("import", {"accept": [".json"]}),
        ("export", {"includes_media": False}),
    ):
        with pytest.raises(ValidationError):
            parse_format_adapter_setup_response({**_v1_setup_payload(), v2_key: value})

    overwrite_schema = {
        "type": "object",
        "additionalProperties": False,
        "properties": {"overwrite": {"type": "boolean", "default": False}},
    }
    with pytest.raises(ValidationError):
        parse_format_adapter_setup_response(
            {
                **_v2_setup_payload(),
                "import": {"accept": [".json"], "options": overwrite_schema},
            }
        )
    with pytest.raises(ValidationError):
        parse_format_adapter_setup_response(
            {**_v2_setup_payload(), "export": {"options": overwrite_schema}}
        )

    no_group = {**_v2_setup_payload(), "group": None}
    with pytest.raises(ValidationError):
        parse_format_adapter_setup_response(no_group)

    with pytest.raises(ValidationError):
        parse_format_adapter_setup_response(
            {**_v2_setup_payload(), "capabilities": ["export"]}
        )
    with pytest.raises(ValidationError):
        parse_format_adapter_setup_response(
            {**_v2_setup_payload(), "capabilities": ["import"]}
        )

    assert validate_group_id("a") == "a"
    assert validate_group_id("labelme_2-x") == "labelme_2-x"
    for bad_group in ("", "LabelMe", "1group", "-bad", "a" * 65):
        with pytest.raises(ValueError):
            validate_group_id(bad_group)

    for good_accept in (".json", ".tar.gz", "application/json", "image/*"):
        assert validate_accept_entry(good_accept) == good_accept
    for bad_accept in (
        "",
        "json",
        "..json",
        "../a.json",
        "*/*",
        "application/JSON",
        ".json;evil",
        "image/png\n",
    ):
        with pytest.raises(ValueError):
            validate_accept_entry(bad_accept)
        with pytest.raises(ValidationError):
            parse_format_adapter_setup_response(
                {**_v2_setup_payload(), "import": {"accept": [bad_accept]}}
            )
    with pytest.raises(ValidationError):
        parse_format_adapter_setup_response(
            {**_v2_setup_payload(), "import": {"accept": [".json", ".json"]}}
        )


def test_merge_option_schemas_is_non_mutating() -> None:
    assert merge_option_schemas(None, {}) == {}
    left = copy.deepcopy(IMPORT_OPTIONS_SCHEMA)
    right = copy.deepcopy(EXPORT_OPTIONS_SCHEMA)
    right["required"] = ["include_images"]
    snapshot_left = copy.deepcopy(left)
    snapshot_right = copy.deepcopy(right)

    merged = merge_option_schemas(left, right)
    assert set(merged["properties"]) == {"ignore_unsupported_shapes", "include_images"}
    assert merged["required"] == ["include_images"]
    merged["properties"]["include_images"]["default"] = True
    assert left == snapshot_left
    assert right == snapshot_right


def test_manifest_v1_v2_and_url_inspector_validation() -> None:
    v1_manifest_raw = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "format_adapter",
        "plugin_id": "yoao.format.legacy-v1",
        "version": "1.0.0",
        "publisher": "YOAO Official",
        "license": "MIT",
        "protocol_version": FORMAT_ADAPTER_PROTOCOL_V1,
        "entrypoint": ["node", "server.mjs"],
        "capabilities": ["import", "export"],
        "resource": {"memory_mb": 256},
        "extension": {
            "format_id": "legacy-v1",
            "adapter_version": "1.0.0",
            "media_types": ["image"],
            "option_schema": IMPORT_OPTIONS_SCHEMA,
        },
    }
    parsed_v1 = FormatAdapterManifestV1.model_validate(v1_manifest_raw)
    assert isinstance(parsed_v1.extension, FormatAdapterExtensionV1)

    parsed_v2 = FormatAdapterManifestV1.model_validate(_v2_manifest_payload())
    assert isinstance(parsed_v2.extension, FormatAdapterExtensionV2)
    assert parsed_v2.extension.group == "labelme"

    minimal_v2 = FormatAdapterManifestV1.model_validate(
        {
            **_v2_manifest_payload(),
            "extension": {
                "format_id": "labelme-v2",
                "adapter_version": "2.0.0",
                "media_types": ["image"],
            },
        }
    )
    assert isinstance(minimal_v2.extension, FormatAdapterExtensionV2)

    with pytest.raises(ValidationError):
        FormatAdapterManifestV1.model_validate(
            {
                **v1_manifest_raw,
                "extension": {**v1_manifest_raw["extension"], "group": "legacy"},
            }
        )
    with pytest.raises(ValidationError):
        FormatAdapterManifestV1.model_validate(
            _v2_manifest_payload(extension_override={"option_schema": {}})
        )
    with pytest.raises(ValidationError):
        FormatAdapterManifestV1.model_validate(
            _v2_manifest_payload(capabilities=["export"])
        )

    v1_setup = parse_format_adapter_setup_response(_v1_setup_payload())
    v2_setup = parse_format_adapter_setup_response(_v2_setup_payload())
    validate_manifest_matches_setup(parsed_v1, v1_setup)
    validate_manifest_matches_setup(parsed_v2, v2_setup)
    validate_manifest_matches_setup(minimal_v2, v2_setup)

    with pytest.raises(ValueError, match="protocol_version"):
        validate_manifest_matches_setup(parsed_v1, v2_setup)
    with pytest.raises(ValueError, match="extension.group does not match"):
        validate_manifest_matches_setup(
            parsed_v2,
            parse_format_adapter_setup_response(
                {**_v2_setup_payload(), "group": "other"}
            ),
        )
    with pytest.raises(ValueError, match="extension.group_label does not match"):
        validate_manifest_matches_setup(
            parsed_v2,
            parse_format_adapter_setup_response(
                {**_v2_setup_payload(), "group_label": "Other"}
            ),
        )
    with pytest.raises(ValueError, match="extension.group_description does not match"):
        validate_manifest_matches_setup(
            parsed_v2,
            parse_format_adapter_setup_response(
                {**_v2_setup_payload(), "group_description": "Other"}
            ),
        )

    assert (
        validate_extension_manifest_v1(v1_manifest_raw).protocol_version
        == FORMAT_ADAPTER_PROTOCOL_V1
    )
    assert (
        validate_extension_manifest_v1(_v2_manifest_payload()).protocol_version
        == FORMAT_ADAPTER_PROTOCOL_V2
    )
    with pytest.raises(ValueError, match="requires protocol_version"):
        validate_extension_manifest_v1(
            {**_v2_manifest_payload(), "protocol_version": "yoao-format-adapter/v3"}
        )


def test_export_render_response_v1_and_v2_media_layout_validation() -> None:
    tid1 = str(uuid.uuid4())
    tid2 = str(uuid.uuid4())
    b64 = base64.b64encode(b"{}").decode("ascii")

    valid_v2 = parse_format_adapter_export_render_response(
        {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
            "files": [{"path": "img_0.json", "content_base64": b64}],
            "media_layout": [{"task_id": tid1, "path": "images/img_0.jpg"}],
        }
    )
    assert isinstance(valid_v2, FormatAdapterExportRenderResponseV2)
    assert len(valid_v2.media_layout) == 1

    with pytest.raises(ValidationError):
        parse_format_adapter_export_render_response(
            {
                "protocol_version": FORMAT_ADAPTER_PROTOCOL_V1,
                "files": [{"path": "img_0.json", "content_base64": b64}],
                "media_layout": [{"task_id": tid1, "path": "images/img_0.jpg"}],
            }
        )

    for bad_payload in (
        {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
            "files": [],
            "media_layout": [
                {"task_id": tid1, "path": "images/a.jpg"},
                {"task_id": tid1, "path": "images/b.jpg"},
            ],
        },
        {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
            "files": [{"path": "images/img_0.jpg", "content_base64": b64}],
            "media_layout": [{"task_id": tid1, "path": "IMAGES/img_0.jpg"}],
        },
        {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
            "files": [{"path": "images", "content_base64": b64}],
            "media_layout": [{"task_id": tid1, "path": "images/img_0.jpg"}],
        },
        {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
            "files": [{"path": "images/img_0.jpg", "content_base64": b64}],
            "media_layout": [{"task_id": tid1, "path": "images"}],
        },
        {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
            "files": [],
            "media_layout": [{"task_id": tid1, "path": "../escape.jpg"}],
        },
        {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
            "files": [],
            "media_layout": [{"task_id": "not-a-uuid", "path": "images/a.jpg"}],
        },
        {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
            "files": [],
            "media_layout": [{"task_id": tid2.upper(), "path": "images/a.jpg"}],
        },
    ):
        with pytest.raises(ValidationError):
            FormatAdapterExportRenderResponseV2.model_validate(bad_payload)

    with pytest.raises(ValidationError):
        FormatAdapterExportRenderResponseV2.model_validate(
            {
                "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
                "files": [
                    {"path": f"f{i}.json", "content_base64": b64}
                    for i in range(MAX_EXPORT_FILES)
                ],
                "media_layout": [{"task_id": tid1, "path": "images/extra.jpg"}],
            }
        )

    v1_ok = parse_format_adapter_export_render_response(
        {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V1,
            "files": [{"path": "a.json", "content_base64": b64}],
        }
    )
    assert isinstance(v1_ok, FormatAdapterExportRenderResponse)


@pytest.mark.asyncio
async def test_register_v1_and_v2_plugins_and_directional_formats_and_options(
    db_session, super_admin, httpx_client, monkeypatch
) -> None:
    user, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    encryption_key = Fernet.generate_key().decode("ascii")
    monkeypatch.setattr(settings, "format_adapter_encryption_key", encryption_key)
    monkeypatch.setattr(
        settings,
        "format_adapter_host_allowlist",
        ["v1.plugin.test", "v2.plugin.test", "v2nomani.plugin.test"],
    )
    monkeypatch.setattr(
        settings,
        "format_adapter_allow_insecure_http_hosts",
        ["v1.plugin.test", "v2.plugin.test", "v2nomani.plugin.test"],
    )

    setups = {
        "v1.plugin.test": _v1_setup_payload("legacy-v1"),
        "v2.plugin.test": _v2_setup_payload("labelme-v2"),
        "v2nomani.plugin.test": {
            **_v2_setup_payload("labelme-v2-plain"),
            "group": "labelme",
            "group_label": None,
            "group_description": None,
        },
    }

    def handler(request: httpx.Request) -> httpx.Response:
        host = request.headers.get("Host", "").split(":", 1)[0]
        assert request.url.path == "/setup"
        return httpx.Response(200, json=setups[host])

    monkeypatch.setattr(
        format_adapter_api,
        "evaluate_adapter_endpoint",
        lambda url, **_kw: ("http", "v1.plugin.test", 80, "", ["93.184.216.34"], False),
    )
    monkeypatch.setattr(
        format_adapter_api,
        "build_format_adapter_http_client",
        lambda **kw: FormatAdapterHttpClient(
            host_allowlist=kw.get("host_allowlist") or (),
            allow_insecure_http_hosts=kw.get("allow_insecure_http_hosts") or (),
            dns_resolver=lambda _host: ["93.184.216.34"],
            transport=httpx.MockTransport(handler),
        ),
    )

    resp_v1 = await httpx_client.post(
        "/api/v1/admin/format-adapters",
        json={
            "endpoint_url": "http://v1.plugin.test",
            "auth_token": "tok-v1-secret-1234567890",
            "source_tier": "third_party",
            "mode": "direct",
        },
        headers=headers,
    )
    assert resp_v1.status_code == 201, resp_v1.text
    v1_body = resp_v1.json()
    assert v1_body["protocol_version"] == FORMAT_ADAPTER_PROTOCOL_V1
    assert v1_body["group"] is None
    assert v1_body["import_spec"] is None
    assert v1_body["export_spec"] is None
    assert v1_body["option_schema"] == IMPORT_OPTIONS_SCHEMA

    resp_v2 = await httpx_client.post(
        "/api/v1/admin/format-adapters",
        json={
            "endpoint_url": "http://v2.plugin.test",
            "auth_token": "tok-v2-secret-1234567890",
            "source_tier": "official",
            "mode": "direct",
            "manifest": _v2_manifest_payload("labelme-v2"),
        },
        headers=headers,
    )
    assert resp_v2.status_code == 201, resp_v2.text
    v2_body = resp_v2.json()
    assert v2_body["protocol_version"] == FORMAT_ADAPTER_PROTOCOL_V2
    assert v2_body["group"] == "labelme"
    assert v2_body["group_label"] == "LabelMe"
    assert v2_body["group_description"] == "LabelMe JSON 格式族"
    assert v2_body["import_spec"] == {
        "accept": [".json"],
        "options": IMPORT_OPTIONS_SCHEMA,
    }
    assert v2_body["export_spec"] == {
        "options": EXPORT_OPTIONS_SCHEMA,
        "includes_media": True,
    }
    assert set(v2_body["option_schema"]["properties"]) == {
        "ignore_unsupported_shapes",
        "include_images",
    }

    resp_v2_plain = await httpx_client.post(
        "/api/v1/admin/format-adapters",
        json={
            "endpoint_url": "http://v2nomani.plugin.test",
            "auth_token": "tok-v2-plain-1234567890",
            "source_tier": "third_party",
            "mode": "direct",
        },
        headers=headers,
    )
    assert resp_v2_plain.status_code == 201, resp_v2_plain.text
    assert resp_v2_plain.json()["group"] == "labelme"
    assert resp_v2_plain.json()["group_label"] is None

    store = FormatAdapterStorePostgresData(db_session)
    secret = await store.open_secret("labelme-v2")
    assert secret is not None
    assert secret.protocol_version == FORMAT_ADAPTER_PROTOCOL_V2
    assert secret.group == "labelme"
    assert secret.import_spec == {
        "accept": [".json"],
        "options": IMPORT_OPTIONS_SCHEMA,
    }
    assert secret.export_spec == {
        "options": EXPORT_OPTIONS_SCHEMA,
        "includes_media": True,
    }

    disabled = await store.transition_plugin(
        {
            "format_id": "labelme-v2-plain",
            "expected_revision": 1,
            "target_status": "disabled",
            "group_label": "LabelMe Updated",
        }
    )
    assert disabled.group == "labelme"
    assert disabled.group_label == "LabelMe Updated"
    assert disabled.export_spec == {
        "options": EXPORT_OPTIONS_SCHEMA,
        "includes_media": True,
    }

    project = await create_project(db_session, owner_id=user.id)
    await db_session.flush()

    imp_resp = await httpx_client.get(
        f"/api/v1/projects/{project.id}/formats",
        params={"direction": "import", "target": "annotations"},
        headers=headers,
    )
    assert imp_resp.status_code == 200, imp_resp.text
    imp_by_id = {row["format_id"]: row for row in imp_resp.json()}

    v2_imp = imp_by_id["labelme-v2"]
    assert v2_imp["group"] == "labelme"
    assert v2_imp["group_label"] == "LabelMe"
    assert v2_imp["group_description"] == "LabelMe JSON 格式族"
    assert v2_imp["import_capability"]["accept"] == [".json"]
    assert list(v2_imp["import_capability"]["options"]["properties"]) == [
        "ignore_unsupported_shapes"
    ]
    assert list(v2_imp["export_capability"]["options"]["properties"]) == [
        "include_images"
    ]
    assert v2_imp["export_capability"]["includes_media"] is True

    v1_imp = imp_by_id["legacy-v1"]
    assert v1_imp["group"] is None
    assert v1_imp["import_capability"]["accept"] == []
    assert v1_imp["import_capability"]["options"] == IMPORT_OPTIONS_SCHEMA
    assert v1_imp["export_capability"]["options"] == IMPORT_OPTIONS_SCHEMA

    exp_resp = await httpx_client.get(
        f"/api/v1/projects/{project.id}/formats",
        params={"direction": "export"},
        headers=headers,
    )
    assert exp_resp.status_code == 200, exp_resp.text
    exp_by_id = {row["format_id"]: row for row in exp_resp.json()}
    assert list(
        exp_by_id["labelme-v2"]["export_capability"]["options"]["properties"]
    ) == ["include_images"]
    assert (
        "ignore_unsupported_shapes"
        not in exp_by_id["labelme-v2"]["export_capability"]["options"]["properties"]
    )

    async def fake_create_export_job(
        db, proj, *, actor_id, payload, batch_id, targets, opts, task_ids=None
    ):
        del batch_id, targets, opts, task_ids
        job = await async_job_service.create_job(
            db,
            kind="export",
            user_id=actor_id,
            project_id=proj.id,
            payload=payload,
        )
        return job, None

    monkeypatch.setattr(
        "app.services.exporting.media_jobs.create_export_job",
        fake_create_export_job,
    )
    monkeypatch.setattr(
        "app.services.jobs_queue.dispatch_job",
        lambda *_args, **kwargs: kwargs["execution_id"],
    )

    ok_preflight = await httpx_client.post(
        f"/api/v1/projects/{project.id}/mask-formats/exports:preflight",
        json={
            "targets": ["labelme-v2"],
            "format_options": {"labelme-v2": {"include_images": True}},
        },
        headers=headers,
    )
    assert ok_preflight.status_code == 200, ok_preflight.text

    bad_preflight = await httpx_client.post(
        f"/api/v1/projects/{project.id}/mask-formats/exports:preflight",
        json={
            "targets": ["labelme-v2"],
            "format_options": {"labelme-v2": {"ignore_unsupported_shapes": False}},
        },
        headers=headers,
    )
    assert bad_preflight.status_code == 422, bad_preflight.text

    ok_export = await httpx_client.post(
        f"/api/v1/projects/{project.id}/export",
        params={"targets": ["labelme-v2"]},
        json={"format_options": {"labelme-v2": {"include_images": True}}},
        headers=headers,
    )
    assert ok_export.status_code == 202, ok_export.text

    bad_export = await httpx_client.post(
        f"/api/v1/projects/{project.id}/export",
        params={"targets": ["labelme-v2"]},
        json={"format_options": {"labelme-v2": {"ignore_unsupported_shapes": False}}},
        headers=headers,
    )
    assert bad_export.status_code == 422, bad_export.text


@pytest.mark.asyncio
async def test_remote_adapter_v2_import_parse_options_and_protocol_enforcement(
    tmp_path: Path,
) -> None:
    captured_requests: list[dict[str, Any]] = []
    response_protocol = FORMAT_ADAPTER_PROTOCOL_V2

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/import/parse"
        body = json.loads(request.content)
        captured_requests.append(body)
        return httpx.Response(
            200,
            json={
                "protocol_version": response_protocol,
                "items": [
                    {
                        "media_path": "img_0.jpg",
                        "width": 200,
                        "height": 100,
                        "annotations": [
                            {
                                "class_name": "car",
                                "tool_unit_id": "bbox",
                                "geometry": {
                                    "type": "bbox",
                                    "x": 0.1,
                                    "y": 0.1,
                                    "w": 0.2,
                                    "h": 0.2,
                                },
                            }
                        ],
                    }
                ],
            },
        )

    client = FormatAdapterHttpClient(
        allow_insecure_http_hosts=["labelme-v2.test"],
        dns_resolver=lambda _host: ["93.184.216.34"],
        transport=httpx.MockTransport(handler),
    )
    descriptor = FormatDescriptor(
        format_id="labelme-v2",
        label="LabelMe JSON",
        group="labelme",
        group_label="LabelMe",
        source_tier="official",
        runtime="remote",
        adapter_version="2.0.0",
        manifest_version="1",
        media_types=frozenset({"image"}),
        import_capability=FormatImportCapability(
            targets=["annotations"],
            accept=[".json"],
            options=IMPORT_OPTIONS_SCHEMA,
        ),
        export_capability=FormatExportCapability(
            options=EXPORT_OPTIONS_SCHEMA,
            includes_media=True,
        ),
    )
    adapter = RemoteFormatAdapter(
        descriptor,
        endpoint_url="http://labelme-v2.test",
        auth_token="token-v2",
        client=client,
        protocol_version=FORMAT_ADAPTER_PROTOCOL_V2,
    )

    payload_bytes = b'{"shapes": []}'
    staged_file = tmp_path / "sample.json"
    staged_file.write_bytes(payload_bytes)
    staged = StagedObject(
        object_key="mask-formats/p/u/sample.json",
        sha256=hashlib.sha256(payload_bytes).hexdigest(),
        local_path=str(staged_file),
        size_bytes=len(payload_bytes),
    )
    project = FormatProjectContext(project_id=uuid.uuid4(), data_type="image")
    preview_overwrites: list[bool] = []
    task_id = uuid.uuid4()

    class _ImportHost:
        async def resolve_image_task(
            self, media_path: str, *, stem_only: bool = False
        ) -> ResolvedTaskInfo | None:
            del stem_only
            return ResolvedTaskInfo(
                task_id=task_id,
                display_id="T-0",
                file_path=media_path,
                width=200,
                height=100,
            )

        async def preview_native_json(
            self, _payload: bytes, *, overwrite: bool
        ) -> FormatImportPreviewResult:
            preview_overwrites.append(overwrite)
            return FormatImportPreviewResult(errors=())

    plan = await adapter.preflight_import(
        _ImportHost(),
        project=project,
        staged=staged,
        mapping={},
        options={"overwrite": True, "ignore_unsupported_shapes": True},
    )
    assert plan.loss_class == "lossless"
    assert preview_overwrites == [True]
    assert len(captured_requests) == 1
    assert captured_requests[0]["protocol_version"] == FORMAT_ADAPTER_PROTOCOL_V2
    assert captured_requests[0]["options"] == {"ignore_unsupported_shapes": True}

    with pytest.raises(ValueError, match="unknown options"):
        await adapter.preflight_import(
            _ImportHost(),
            project=project,
            staged=staged,
            mapping={},
            options={"overwrite": False, "include_images": True},
        )
    assert len(captured_requests) == 1

    response_protocol = FORMAT_ADAPTER_PROTOCOL_V1
    with pytest.raises(
        FormatAdapterHttpError, match="protocol_version mismatch"
    ) as exc:
        await adapter.preflight_import(
            _ImportHost(),
            project=project,
            staged=staged,
            mapping={},
            options={"overwrite": False},
        )
    assert exc.value.status_code == 502

    direct_req = FormatAdapterImportParseRequest(
        protocol_version=FORMAT_ADAPTER_PROTOCOL_V1,
        format_id="legacy-v1",
        media_type="image",
        staged_sha256=staged.sha256,
        content_base64=base64.b64encode(payload_bytes).decode("ascii"),
    )
    ok_v1_resp = await client.parse_import(
        "http://labelme-v2.test", "token-v1", direct_req
    )
    assert ok_v1_resp.protocol_version == FORMAT_ADAPTER_PROTOCOL_V1


def _v2_snapshot(
    targets: list[str],
    *,
    plugin_id: str = "labelme-v2",
    reference_indices: set[int] | None = None,
) -> dict[str, Any]:
    project_id = str(uuid.uuid4())
    dataset_id = str(uuid.uuid4())
    created = "2026-01-01T00:00:00+00:00"
    ref_set = reference_indices or set()
    tasks, items, annotations, media = [], [], [], []
    references: dict[str, Any] = {}
    for index in range(2):
        task_id, item_id = str(uuid.uuid4()), str(uuid.uuid4())
        is_ref = index in ref_set
        file_path = (
            reference_key(item_id, SHA[:-1] + str(index))
            if is_ref
            else f"ds/img_{index}.jpg"
        )
        items.append(
            {
                "id": item_id,
                "dataset_id": dataset_id,
                "file_name": f"img_{index}.jpg",
                "file_path": file_path,
                "file_type": "image",
                "content_hash": None,
                "width": 200,
                "height": 100,
                "scene_id": None,
                "metadata_": {"storage_relative_path": None},
            }
        )
        tasks.append(
            {
                "id": task_id,
                "project_id": project_id,
                "batch_id": None,
                "dataset_item_id": item_id,
                "original_id": None,
                "display_id": f"T-{index}",
                "file_name": f"img_{index}.jpg",
                "file_path": file_path,
                "file_type": "image",
                "sequence_order": index,
                "created_at": created,
                "version": 1,
            }
        )
        if is_ref:
            references[task_id] = {
                "dataset_id": dataset_id,
                "asset_id": str(uuid.uuid4()),
                "sha256": SHA[:-1] + str(index),
                "size": 12,
                "width": 200,
                "height": 100,
            }
        else:
            media.append(
                {
                    "task_id": task_id,
                    "role": "image",
                    "link_id": None,
                    "source_key": SHA[:-1] + str(index),
                    "source": {"item_id": item_id},
                }
            )
        annotations.append(
            {
                "id": str(uuid.uuid4()),
                "task_id": task_id,
                "project_id": project_id,
                "source": "manual",
                "tool_unit_id": "bbox",
                "class_name": "car",
                "geometry": {"type": "bbox", "x": 0.1, "y": 0.1, "w": 0.3, "h": 0.4},
                "attributes": {},
                "is_active": True,
                "was_cancelled": False,
                "created_at": created,
            }
        )
    snap: dict[str, Any] = {
        "schema": 3,
        "project_id": project_id,
        "batch_id": None,
        "task_ids": None,
        "targets": list(targets),
        "options": {"include_attributes": True},
        "project": {
            "id": project_id,
            "display_id": "P-V2",
            "name": "v2 export",
            "type_key": "image-det",
            "type_label": "检测",
            "data_type": "image",
            "tool_bindings": build_tool_bindings(["car"]),
            "rendering_config": {},
            "annotation_guide": None,
        },
        "tasks": tasks,
        "batch": None,
        "links": [],
        "datasets": [
            {
                "id": dataset_id,
                "name": "ds",
                "display_id": "D-1",
                "metadata_": {"axis_convention": None},
            }
        ],
        "items": items,
        "annotations": annotations,
        "predictions": [],
        "scenes": [],
        "tracks": [],
        "intervals": [],
        "references": references,
        "media": media,
    }
    if plugin_id in targets:
        snap["format_adapters"] = {
            plugin_id: {
                "format_id": plugin_id,
                "adapter_version": "2.0.0",
                "manifest_version": "1",
                "installation_id": "22222222-2222-4222-8222-222222222222",
                "revision": 1,
            }
        }
    return snap


def _managed_delivery(
    snapshot: dict[str, Any],
    media_bytes: dict[str, bytes],
    monkeypatch,
    read_calls: list[str],
) -> Delivery:
    async def guard(_db):
        return None

    delivery = Delivery(
        SimpleNamespace(
            input_snapshot=snapshot,
            expires_at=datetime(2030, 1, 1, tzinfo=UTC),
        ),
        db=object(),
        guard=guard,
    )
    for binding in snapshot["media"]:
        task_id = uuid.UUID(binding["task_id"])
        raw = media_bytes[binding["task_id"]]
        relative = f"copies/{binding['task_id']}.jpg"
        delivery._receipts[task_id] = SimpleNamespace(
            url=f"https://signed.example/{task_id}",
            original_sha=hashlib.sha256(raw).hexdigest(),
            size=len(raw),
        )
        delivery._relatives[task_id] = relative

    async def fake_read_copy(_db, _bundle, *, relative, guard, read):
        del guard
        read_calls.append(relative)
        task_key = relative.removeprefix("copies/").removesuffix(".jpg")
        raw = media_bytes[task_key]
        with tempfile.TemporaryFile() as tmp:
            tmp.write(raw)
            tmp.seek(0)
            return read(tmp)

    monkeypatch.setattr(export_media_transfer, "read_copy", fake_read_copy)
    return delivery


def _install_v2_export_plugin(
    monkeypatch,
    *,
    format_id: str = "labelme-v2",
    protocol_version: str = FORMAT_ADAPTER_PROTOCOL_V2,
    response_protocol: str | None = None,
    response_builder=None,
) -> list[dict[str, Any]]:
    requests: list[dict[str, Any]] = []

    def default_response(body: dict[str, Any]) -> dict[str, Any]:
        files = []
        media_layout = []
        include_images = bool((body.get("options") or {}).get("include_images"))
        for index, task in enumerate(body["tasks"]):
            stem = f"img_{index}"
            image_rel = f"images/{stem}.jpg"
            doc = {
                "imagePath": image_rel if include_images else task["file_path"],
                "shapes": task["annotations"],
            }
            files.append(
                {
                    "path": f"{stem}.json",
                    "content_base64": base64.b64encode(
                        json.dumps(doc).encode("utf-8")
                    ).decode("ascii"),
                }
            )
            if include_images and "task_id" in task:
                media_layout.append({"task_id": task["task_id"], "path": image_rel})
        payload: dict[str, Any] = {
            "protocol_version": response_protocol or protocol_version,
            "files": files,
        }
        if (response_protocol or protocol_version) == FORMAT_ADAPTER_PROTOCOL_V2:
            payload["media_layout"] = media_layout
        return payload

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        requests.append(body)
        payload = (
            response_builder(body)
            if response_builder is not None
            else default_response(body)
        )
        return httpx.Response(200, json=payload)

    adapter = RemoteFormatAdapter(
        FormatDescriptor(
            format_id=format_id,
            label="LabelMe JSON",
            group="labelme",
            group_label="LabelMe",
            source_tier="official",
            runtime="remote",
            adapter_version="2.0.0",
            manifest_version="1",
            media_types=frozenset({"image"}),
            import_capability=FormatImportCapability(
                targets=["annotations"],
                accept=[".json"],
                options=IMPORT_OPTIONS_SCHEMA,
            ),
            export_capability=FormatExportCapability(
                options=EXPORT_OPTIONS_SCHEMA,
                includes_media=True,
            ),
        ),
        endpoint_url="http://labelme-v2.test",
        auth_token="token-v2",
        client=FormatAdapterHttpClient(
            allow_insecure_http_hosts=["labelme-v2.test"],
            dns_resolver=lambda _host: ["93.184.216.34"],
            transport=httpx.MockTransport(handler),
        ),
        protocol_version=protocol_version,
        installation_id="22222222-2222-4222-8222-222222222222",
        installation_revision=1,
    )

    async def resolve(_db, requested_id: str):
        assert requested_id == format_id
        return adapter

    monkeypatch.setattr(
        "app.services.mask_formats.dynamic_registry.resolve_format_adapter", resolve
    )
    return requests


@pytest.mark.asyncio
async def test_v2_export_embeds_managed_and_reference_media_single_and_multi_target(
    monkeypatch,
) -> None:
    snap = _v2_snapshot(["labelme-v2"])
    t0, t1 = snap["tasks"][0]["id"], snap["tasks"][1]["id"]
    media_bytes = {t0: b"\xff\xd8\xffIMG0", t1: b"\xff\xd8\xffIMG1"}
    read_calls: list[str] = []
    delivery = _managed_delivery(snap, media_bytes, monkeypatch, read_calls)
    requests = _install_v2_export_plugin(monkeypatch)

    zip_path, _count, _size = await build_export_zip(
        None,
        delivery.project_id,
        batch_id=None,
        targets=["labelme-v2"],
        include_attributes=True,
        video_frame_mode="keyframes",
        format_options={"format_options": {"labelme-v2": {"include_images": True}}},
        image_media=delivery,
    )
    try:
        with zipfile.ZipFile(zip_path) as zf:
            names = set(zf.namelist())
            assert {
                "img_0.json",
                "img_1.json",
                "images/img_0.jpg",
                "images/img_1.jpg",
            } <= names
            assert zf.read("images/img_0.jpg") == media_bytes[t0]
            assert zf.read("images/img_1.jpg") == media_bytes[t1]
            contract = json.loads(zf.read("data_contract.json"))
            assert (
                contract["format_adapters"]["labelme-v2"]["embedded_media_files"] == 2
            )
            assert (
                contract["format_adapters"]["labelme-v2"]["skipped_mask_annotations"]
                == 0
            )
    finally:
        os.unlink(zip_path)

    assert len(read_calls) == 2
    assert requests[0]["protocol_version"] == FORMAT_ADAPTER_PROTOCOL_V2
    assert [t["task_id"] for t in requests[0]["tasks"]] == [t0, t1]

    multi_snap = _v2_snapshot(["coco", "labelme-v2"])
    mt0, mt1 = multi_snap["tasks"][0]["id"], multi_snap["tasks"][1]["id"]
    multi_bytes = {mt0: b"BYTES-A", mt1: b"BYTES-B"}
    multi_reads: list[str] = []
    multi_delivery = _managed_delivery(
        multi_snap, multi_bytes, monkeypatch, multi_reads
    )
    _install_v2_export_plugin(monkeypatch)

    multi_zip, _mcount, _msize = await build_export_zip(
        None,
        multi_delivery.project_id,
        batch_id=None,
        targets=["coco", "labelme-v2"],
        include_attributes=True,
        video_frame_mode="keyframes",
        format_options={"format_options": {"labelme-v2": {"include_images": True}}},
        image_media=multi_delivery,
    )
    try:
        with zipfile.ZipFile(multi_zip) as zf:
            names = set(zf.namelist())
            assert {
                "coco/annotations.json",
                "labelme-v2/img_0.json",
                "labelme-v2/img_1.json",
                "labelme-v2/images/img_0.jpg",
                "labelme-v2/images/img_1.jpg",
            } <= names
            assert zf.read("labelme-v2/images/img_0.jpg") == b"BYTES-A"
            assert zf.read("labelme-v2/images/img_1.jpg") == b"BYTES-B"
    finally:
        os.unlink(multi_zip)

    ref_snap = _v2_snapshot(["labelme-v2"], reference_indices={0})
    rt0, rt1 = ref_snap["tasks"][0]["id"], ref_snap["tasks"][1]["id"]
    ref_bytes = b"REF-IMAGE-00"
    managed_bytes = {rt1: b"MGD-IMAGE-01"}
    ref_reads: list[str] = []
    ref_delivery = _managed_delivery(ref_snap, managed_bytes, monkeypatch, ref_reads)
    ref_snapshot_calls: list[uuid.UUID] = []

    class _FakeReferenceMedia:
        def __init__(self) -> None:
            rt0_uuid = uuid.UUID(rt0)
            self.paths = {rt0_uuid: ref_delivery.paths[rt0_uuid]}
            self.bindings = {
                rt0_uuid: {"reference": ref_snap["references"][rt0]},
            }

        def archive_path(self, tid: uuid.UUID) -> str:
            return f"images/{self.paths[tid]}"

        async def snapshot(self, task):
            ref_snapshot_calls.append(task.id)
            tmp = tempfile.TemporaryFile()
            tmp.write(ref_bytes)
            tmp.seek(0)
            return SimpleNamespace(
                file=tmp,
                size=len(ref_bytes),
                sha256=hashlib.sha256(ref_bytes).hexdigest(),
                close=tmp.close,
            )

    _install_v2_export_plugin(monkeypatch)
    ref_zip, _rcount, _rsize = await build_export_zip(
        None,
        ref_delivery.project_id,
        batch_id=None,
        targets=["labelme-v2"],
        include_attributes=True,
        video_frame_mode="keyframes",
        format_options={"format_options": {"labelme-v2": {"include_images": True}}},
        image_media=ref_delivery,
        reference_media=_FakeReferenceMedia(),
    )
    try:
        with zipfile.ZipFile(ref_zip) as zf:
            assert zf.read("images/img_0.jpg") == ref_bytes
            assert zf.read("images/img_1.jpg") == b"MGD-IMAGE-01"
    finally:
        os.unlink(ref_zip)
    assert ref_snapshot_calls.count(uuid.UUID(rt0)) >= 2
    assert len(ref_reads) == 1


@pytest.mark.asyncio
async def test_v1_export_keeps_four_task_keys_without_task_id(monkeypatch) -> None:
    snap = _v2_snapshot(["legacy-v1"], plugin_id="legacy-v1")
    t0, t1 = snap["tasks"][0]["id"], snap["tasks"][1]["id"]
    delivery = _managed_delivery(snap, {t0: b"0", t1: b"1"}, monkeypatch, [])
    requests = _install_v2_export_plugin(
        monkeypatch,
        format_id="legacy-v1",
        protocol_version=FORMAT_ADAPTER_PROTOCOL_V1,
    )
    zip_path, _count, _size = await build_export_zip(
        None,
        delivery.project_id,
        batch_id=None,
        targets=["legacy-v1"],
        include_attributes=True,
        video_frame_mode="keyframes",
        image_media=delivery,
    )
    os.unlink(zip_path)
    assert requests[0]["protocol_version"] == FORMAT_ADAPTER_PROTOCOL_V1
    assert set(requests[0]["tasks"][0]) == {
        "file_path",
        "width",
        "height",
        "annotations",
    }


@pytest.mark.asyncio
async def test_v2_export_security_negative_cases(monkeypatch) -> None:
    b64 = base64.b64encode(b"{}").decode("ascii")

    snap = _v2_snapshot(["labelme-v2"])
    t0, t1 = snap["tasks"][0]["id"], snap["tasks"][1]["id"]
    media_bytes = {t0: b"A", t1: b"B"}
    read_calls: list[str] = []
    delivery = _managed_delivery(snap, media_bytes, monkeypatch, read_calls)

    _install_v2_export_plugin(
        monkeypatch,
        response_builder=lambda _body: {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
            "files": [{"path": "img_0.json", "content_base64": b64}],
            "media_layout": [
                {"task_id": str(uuid.uuid4()), "path": "images/img_0.jpg"}
            ],
        },
    )
    with pytest.raises(ContentError) as unknown_err:
        await build_export_zip(
            None,
            delivery.project_id,
            batch_id=None,
            targets=["labelme-v2"],
            include_attributes=True,
            video_frame_mode="keyframes",
            image_media=delivery,
        )
    assert (unknown_err.value.code, unknown_err.value.status) == (
        "image_export_format_adapter_failed",
        502,
    )
    assert read_calls == []

    for conflict_path in (
        "data.yaml",
        "fetch_images.py",
        "data_contract.json",
        f"images/tasks/{t0}/img_0.jpg",
        f"images/tasks/{t0}",
    ):
        read_calls.clear()
        _install_v2_export_plugin(
            monkeypatch,
            response_builder=lambda _body, p=conflict_path: {
                "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
                "files": [{"path": "img_0.json", "content_base64": b64}],
                "media_layout": [{"task_id": t0, "path": p}],
            },
        )
        with pytest.raises(ContentError) as conflict_err:
            await build_export_zip(
                None,
                delivery.project_id,
                batch_id=None,
                targets=["labelme-v2"],
                include_attributes=True,
                video_frame_mode="keyframes",
                image_media=delivery,
            )
        assert (conflict_err.value.code, conflict_err.value.status) == (
            "image_export_archive_path_conflict",
            422,
        )
        assert read_calls == []

    read_calls.clear()
    _install_v2_export_plugin(
        monkeypatch,
        response_builder=lambda _body: {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
            "files": [{"path": "images/img_0.jpg", "content_base64": b64}],
            "media_layout": [{"task_id": t0, "path": "IMAGES/img_0.jpg"}],
        },
    )
    with pytest.raises(ContentError) as file_collision_err:
        await build_export_zip(
            None,
            delivery.project_id,
            batch_id=None,
            targets=["labelme-v2"],
            include_attributes=True,
            video_frame_mode="keyframes",
            image_media=delivery,
        )
    assert (file_collision_err.value.code, file_collision_err.value.status) == (
        "image_export_format_adapter_failed",
        502,
    )
    assert read_calls == []

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as plain_zf:
        sink = ZipExportSink(
            plain_zf,
            target="labelme-v2",
            multi_target=False,
            strict_collision=True,
        )
        sink.write_file(ExportFileEntry(path="images/img_0.jpg", content=b"json"))
        host = SqlAlchemyExportHost(
            delivery.service(None),
            project_id=delivery.project_id,
            batch_id=None,
            include_attributes=True,
            video_frame_mode="keyframes",
            axis_frame="iso",
            paths=delivery.media_paths,
            image_media=delivery,
        )
        with pytest.raises(ContentError) as sink_conflict:
            await host.copy_task_media(
                ExportMediaRef(path="IMAGES/img_0.jpg", task_id=uuid.UUID(t0)), sink
            )
        assert (sink_conflict.value.code, sink_conflict.value.status) == (
            "image_export_archive_path_conflict",
            422,
        )
        assert read_calls == []

        sink.write_stream("images/ok.jpg", io.BytesIO(b"hello"), 5)
    with zipfile.ZipFile(io.BytesIO(buf.getvalue())) as plain_check:
        assert plain_check.read("images/ok.jpg") == b"hello"

    _install_v2_export_plugin(
        monkeypatch,
        protocol_version=FORMAT_ADAPTER_PROTOCOL_V2,
        response_protocol=FORMAT_ADAPTER_PROTOCOL_V1,
    )
    with pytest.raises(ContentError) as v2_mismatch:
        await build_export_zip(
            None,
            delivery.project_id,
            batch_id=None,
            targets=["labelme-v2"],
            include_attributes=True,
            video_frame_mode="keyframes",
            image_media=delivery,
        )
    assert (v2_mismatch.value.code, v2_mismatch.value.status) == (
        "image_export_format_adapter_failed",
        502,
    )

    v1_snap = _v2_snapshot(["legacy-v1"], plugin_id="legacy-v1")
    vt0, vt1 = v1_snap["tasks"][0]["id"], v1_snap["tasks"][1]["id"]
    v1_delivery = _managed_delivery(v1_snap, {vt0: b"0", vt1: b"1"}, monkeypatch, [])
    _install_v2_export_plugin(
        monkeypatch,
        format_id="legacy-v1",
        protocol_version=FORMAT_ADAPTER_PROTOCOL_V1,
        response_builder=lambda _body: {
            "protocol_version": FORMAT_ADAPTER_PROTOCOL_V1,
            "files": [{"path": "img_0.json", "content_base64": b64}],
            "media_layout": [{"task_id": vt0, "path": "images/img_0.jpg"}],
        },
    )
    with pytest.raises(ContentError) as v1_media_err:
        await build_export_zip(
            None,
            v1_delivery.project_id,
            batch_id=None,
            targets=["legacy-v1"],
            include_attributes=True,
            video_frame_mode="keyframes",
            image_media=v1_delivery,
        )
    assert (v1_media_err.value.code, v1_media_err.value.status) == (
        "image_export_format_adapter_failed",
        502,
    )

    with pytest.raises(NotImplementedError):
        await InMemoryImageExportHost([], {}).copy_task_media(
            ExportMediaRef(path="images/a.jpg", task_id=uuid.uuid4()),
            SimpleNamespace(),
        )


@pytest.mark.asyncio
async def test_legacy_unowned_original_copy_task_media_streams_and_enforces_budget(
    monkeypatch,
) -> None:
    task_id = uuid.uuid4()
    fake_task = SimpleNamespace(id=task_id, file_path="legacy-ds/img.jpg")
    legacy_bytes = b"LEGACY-JPEG-PAYLOAD"

    async def fake_require_unowned(_db, key: str, bucket: str) -> None:
        assert key == "legacy-ds/img.jpg"
        assert bucket == export_host_module.storage_service.datasets_bucket

    monkeypatch.setattr(
        export_host_module, "require_unowned_legacy_original", fake_require_unowned
    )

    class _FakeS3Body:
        def __init__(self, payload: bytes) -> None:
            self._stream = io.BytesIO(payload)
            self.closed = False

        def read(self, size: int = -1) -> bytes:
            return self._stream.read(size)

        def close(self) -> None:
            self.closed = True

    bodies: list[_FakeS3Body] = []

    def fake_get_object(*, Bucket: str, Key: str) -> dict[str, Any]:
        assert Key == "legacy-ds/img.jpg"
        body = _FakeS3Body(legacy_bytes)
        bodies.append(body)
        return {"Body": body, "ContentLength": len(legacy_bytes)}

    monkeypatch.setattr(
        export_host_module.storage_service.client, "get_object", fake_get_object
    )

    host = SqlAlchemyExportHost(
        SimpleNamespace(db=None),
        project_id=uuid.uuid4(),
        batch_id=None,
        include_attributes=True,
        video_frame_mode="keyframes",
        axis_frame="iso",
        paths={},
    )
    host._tasks_by_id[task_id] = fake_task

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        sink = ZipExportSink(
            zf, target="labelme-v2", multi_target=False, strict_collision=True
        )
        await host.copy_task_media(
            ExportMediaRef(path="images/img.jpg", task_id=task_id), sink
        )
    assert bodies[-1].closed is True
    with zipfile.ZipFile(io.BytesIO(buf.getvalue())) as zf:
        assert zf.read("images/img.jpg") == legacy_bytes

    monkeypatch.setattr(export_host_module.settings, "mask_format_max_entry_bytes", 4)
    with zipfile.ZipFile(io.BytesIO(), "w") as zf:
        sink = ZipExportSink(
            zf, target="labelme-v2", multi_target=False, strict_collision=True
        )
        with pytest.raises(ContentError) as over_budget:
            await host.copy_task_media(
                ExportMediaRef(path="images/img.jpg", task_id=task_id), sink
            )
        assert over_budget.value.code == "resource_budget_exceeded:max_entry_bytes"
    assert bodies[-1].closed is True


@pytest.mark.asyncio
async def test_http_client_render_export_protocol_mismatch() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
                "files": [],
                "media_layout": [],
            },
        )

    client = FormatAdapterHttpClient(
        allow_insecure_http_hosts=["plugin.test"],
        dns_resolver=lambda _host: ["93.184.216.34"],
        transport=httpx.MockTransport(handler),
    )
    req = FormatAdapterExportRenderRequest(
        protocol_version=FORMAT_ADAPTER_PROTOCOL_V1,
        format_id="legacy-v1",
        media_type="image",
    )
    with pytest.raises(
        FormatAdapterHttpError, match="protocol_version mismatch"
    ) as exc:
        await client.render_export("http://plugin.test", "token", req)
    assert exc.value.status_code == 502


def test_review_fixes_manifest_spec_parity_reserved_group_and_version_validation() -> (
    None
):
    v2_setup = parse_format_adapter_setup_response(_v2_setup_payload())
    matching_manifest = FormatAdapterManifestV1.model_validate(_v2_manifest_payload())
    validate_manifest_matches_setup(matching_manifest, v2_setup)

    omitted_specs_manifest = FormatAdapterManifestV1.model_validate(
        {
            **_v2_manifest_payload(),
            "extension": {
                "format_id": "labelme-v2",
                "adapter_version": "2.0.0",
                "manifest_version": "1",
                "media_types": ["image"],
                "group": "labelme",
                "group_label": "LabelMe",
                "group_description": "LabelMe JSON 格式族",
            },
        }
    )
    validate_manifest_matches_setup(omitted_specs_manifest, v2_setup)

    mismatched_import = FormatAdapterManifestV1.model_validate(
        _v2_manifest_payload(
            extension_override={
                "import": {
                    "accept": [".json", ".zip"],
                    "options": copy.deepcopy(IMPORT_OPTIONS_SCHEMA),
                }
            }
        )
    )
    with pytest.raises(ValueError, match="manifest extension.import does not match"):
        validate_manifest_matches_setup(mismatched_import, v2_setup)

    mismatched_export = FormatAdapterManifestV1.model_validate(
        _v2_manifest_payload(
            extension_override={
                "export": {
                    "options": copy.deepcopy(EXPORT_OPTIONS_SCHEMA),
                    "includes_media": False,
                }
            }
        )
    )
    with pytest.raises(ValueError, match="manifest extension.export does not match"):
        validate_manifest_matches_setup(mismatched_export, v2_setup)

    for group in ("yolo", "coco", "mot", "native-json", "png-mask"):
        with pytest.raises(ValueError, match="built-in format group"):
            validate_group_id(group)
    with pytest.raises(ValidationError):
        parse_format_adapter_setup_response(
            {**_v2_setup_payload(), "group": "yolo", "group_label": "YOLO"}
        )

    for bad_version in ("   ", "1.0.0\n", "1.0\x00"):
        with pytest.raises(ValidationError):
            parse_format_adapter_setup_response(
                {**_v1_setup_payload(), "adapter_version": bad_version}
            )
        with pytest.raises(ValidationError):
            parse_format_adapter_setup_response(
                {**_v1_setup_payload(), "manifest_version": bad_version}
            )
        with pytest.raises(ValidationError):
            parse_format_adapter_setup_response(
                {**_v2_setup_payload(), "adapter_version": bad_version}
            )
        with pytest.raises(ValidationError):
            parse_format_adapter_setup_response(
                {**_v2_setup_payload(), "manifest_version": bad_version}
            )
        with pytest.raises(ValidationError):
            FormatAdapterManifestV1.model_validate(
                _v2_manifest_payload(
                    extension_override={"adapter_version": bad_version}
                )
            )
        with pytest.raises(ValidationError):
            FormatAdapterManifestV1.model_validate(
                _v2_manifest_payload(
                    extension_override={"manifest_version": bad_version}
                )
            )


@pytest.mark.asyncio
async def test_db_rejects_reserved_yolo_group_and_handles_jsonb_nulls(
    db_session,
) -> None:
    store = FormatAdapterStorePostgresData(db_session)
    base_payload = {
        "format_id": "custom-v2",
        "display_name": "Custom V2",
        "description": None,
        "homepage": None,
        "source_tier": "third_party",
        "mode": "direct",
        "status": "active",
        "endpoint_url": "http://custom.test",
        "auth_token_ciphertext": "ciphertext",
        "auth_token_sha256": SHA,
        "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
        "adapter_version": "2.0.0",
        "manifest_version": "1",
        "media_types": ["image"],
        "capabilities": ["export"],
        "option_schema": None,
        "group": "yolo",
        "group_label": "YOLO",
        "group_description": None,
        "import_spec": None,
        "export_spec": {"options": {}, "includes_media": False},
        "manifest": None,
    }
    with pytest.raises(FormatAdapterStoreError) as exc:
        async with db_session.begin_nested():
            await store.register_plugin(base_payload)
    assert exc.value.status_code == 422

    registered = await store.register_plugin(
        {**base_payload, "group": "custom", "group_label": "Custom"}
    )
    assert registered.option_schema == {}
    assert registered.group == "custom"

    updated = await store.transition_plugin(
        {
            "format_id": "custom-v2",
            "expected_revision": 1,
            "target_status": "disabled",
            "group": "custom_two",
            "group_label": "Custom Two",
            "option_schema": None,
            "media_types": None,
            "capabilities": None,
        }
    )
    assert updated.group == "custom_two"
    assert updated.group_label == "Custom Two"
    assert updated.media_types == ["image"]
    assert updated.capabilities == ["export"]
    assert updated.option_schema == {}


@pytest.mark.asyncio
async def test_v2_render_export_applies_non_false_defaults_and_prevalidates_before_writes(
    monkeypatch,
) -> None:
    requests: list[dict[str, Any]] = []
    b64 = base64.b64encode(b"{}").decode("ascii")
    task_id = uuid.uuid4()

    export_schema_with_defaults = {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "include_images": {"type": "boolean", "default": True},
            "layout_style": {
                "type": "string",
                "enum": ["flat", "nested"],
                "default": "nested",
            },
        },
    }
    response_mode = "ok"

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        requests.append(body)
        if response_mode == "over_archive_budget":
            return httpx.Response(
                200,
                json={
                    "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
                    "files": [
                        {"path": "a.json", "content_base64": b64},
                        {"path": "b.json", "content_base64": b64},
                    ],
                    "media_layout": [{"task_id": str(task_id), "path": "images/a.jpg"}],
                },
            )
        if response_mode == "media_conflict":
            return httpx.Response(
                200,
                json={
                    "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
                    "files": [{"path": "a.json", "content_base64": b64}],
                    "media_layout": [{"task_id": str(task_id), "path": "data.yaml"}],
                },
            )
        return httpx.Response(
            200,
            json={
                "protocol_version": FORMAT_ADAPTER_PROTOCOL_V2,
                "files": [{"path": "a.json", "content_base64": b64}],
                "media_layout": [],
            },
        )

    adapter = RemoteFormatAdapter(
        FormatDescriptor(
            format_id="labelme-v2",
            label="LabelMe JSON",
            group="labelme",
            group_label="LabelMe",
            source_tier="official",
            runtime="remote",
            adapter_version="2.0.0",
            manifest_version="1",
            media_types=frozenset({"image"}),
            export_capability=FormatExportCapability(
                options=export_schema_with_defaults,
                includes_media=True,
            ),
        ),
        endpoint_url="http://labelme-v2.test",
        auth_token="token-v2",
        client=FormatAdapterHttpClient(
            allow_insecure_http_hosts=["labelme-v2.test"],
            dns_resolver=lambda _host: ["93.184.216.34"],
            transport=httpx.MockTransport(handler),
        ),
        protocol_version=FORMAT_ADAPTER_PROTOCOL_V2,
    )

    copy_calls: list[ExportMediaRef] = []

    class _TaskHost:
        async def iter_image_tasks(self):
            yield [
                SimpleNamespace(
                    task_id=task_id,
                    file_path="images/a.jpg",
                    width=100,
                    height=100,
                    annotations=(),
                )
            ]

        async def check_cancel(self) -> None:
            return None

        async def copy_task_media(self, ref: ExportMediaRef, _sink) -> None:
            copy_calls.append(ref)

    ctx = ExportRenderContext(
        project_id=uuid.uuid4(),
        batch_id=None,
        media_type="image",
        classes=("car",),
        include_attributes=True,
        video_frame_mode="keyframes",
        axis_frame="iso",
        options={},
        multi_target=False,
    )

    with zipfile.ZipFile(io.BytesIO(), "w") as zf:
        sink = ZipExportSink(
            zf,
            target="labelme-v2",
            multi_target=False,
            strict_collision=True,
            reserved_zip_members=["data.yaml"],
        )
        await adapter.render_export(_TaskHost(), ctx, sink)
        assert requests[-1]["options"] == {
            "include_images": True,
            "layout_style": "nested",
        }
        assert sink.written_members == {"a.json"}

    response_mode = "media_conflict"
    with zipfile.ZipFile(io.BytesIO(), "w") as zf:
        sink = ZipExportSink(
            zf,
            target="labelme-v2",
            multi_target=False,
            strict_collision=True,
            reserved_zip_members=["data.yaml"],
        )
        with pytest.raises(ContentError) as conflict:
            await adapter.render_export(_TaskHost(), ctx, sink)
        assert conflict.value.code == "image_export_archive_path_conflict"
        assert sink.written_members == set()
        assert zf.namelist() == []
        assert copy_calls == []

    response_mode = "over_archive_budget"
    monkeypatch.setattr(export_host_module.settings, "mask_format_max_archive_files", 3)
    with zipfile.ZipFile(io.BytesIO(), "w") as zf:
        sink = ZipExportSink(
            zf,
            target="labelme-v2",
            multi_target=False,
            strict_collision=True,
            reserved_zip_members=["data.yaml"],
        )
        with pytest.raises(ContentError) as budget_err:
            await adapter.render_export(_TaskHost(), ctx, sink)
        assert budget_err.value.code == "resource_budget_exceeded:max_archive_files"
        assert sink.written_members == set()
        assert zf.namelist() == []
        assert copy_calls == []


@pytest.mark.asyncio
async def test_copy_task_media_checks_budget_before_reading_managed_and_reference_and_handles_errors(
    monkeypatch,
) -> None:
    snap = _v2_snapshot(["labelme-v2"])
    t0, t1 = snap["tasks"][0]["id"], snap["tasks"][1]["id"]
    read_calls: list[str] = []
    delivery = _managed_delivery(
        snap, {t0: b"0123456789", t1: b"ab"}, monkeypatch, read_calls
    )
    host = SqlAlchemyExportHost(
        delivery.service(None),
        project_id=delivery.project_id,
        batch_id=None,
        include_attributes=True,
        video_frame_mode="keyframes",
        axis_frame="iso",
        paths=delivery.media_paths,
        image_media=delivery,
    )

    monkeypatch.setattr(export_host_module.settings, "mask_format_max_entry_bytes", 5)
    with zipfile.ZipFile(io.BytesIO(), "w") as zf:
        sink = ZipExportSink(
            zf, target="labelme-v2", multi_target=False, strict_collision=True
        )
        with pytest.raises(ContentError) as entry_err:
            await host.copy_task_media(
                ExportMediaRef(path="images/img_0.jpg", task_id=uuid.UUID(t0)), sink
            )
        assert entry_err.value.code == "resource_budget_exceeded:max_entry_bytes"
    assert read_calls == []

    monkeypatch.setattr(
        export_host_module.settings, "mask_format_max_entry_bytes", 1024
    )
    monkeypatch.setattr(export_host_module.settings, "mask_format_temp_quota_bytes", 5)
    with zipfile.ZipFile(io.BytesIO(), "w") as zf:
        sink = ZipExportSink(
            zf, target="labelme-v2", multi_target=False, strict_collision=True
        )
        with pytest.raises(ContentError) as temp_err:
            await host.copy_task_media(
                ExportMediaRef(path="images/img_0.jpg", task_id=uuid.UUID(t0)), sink
            )
        assert temp_err.value.code == "resource_budget_exceeded:temp_quota_bytes"
    assert read_calls == []

    ref_snap = _v2_snapshot(["labelme-v2"], reference_indices={0})
    rt0 = ref_snap["tasks"][0]["id"]
    rt0_uuid = uuid.UUID(rt0)
    ref_calls: list[uuid.UUID] = []

    class _SpyReferenceMedia:
        def __init__(self, *, fail_close: bool = False) -> None:
            self.paths = {rt0_uuid: "ds/item/task/img_0.jpg"}
            self.bindings = {rt0_uuid: {"reference": {"size": 12}}}
            self._fail_close = fail_close

        async def snapshot(self, task):
            ref_calls.append(task.id)
            fail_close = self._fail_close

            class _Snap:
                file = io.BytesIO(b"0123456789ab")
                size = 12

                def close(self) -> None:
                    if fail_close:
                        raise OSError("close failed")

            return _Snap()

    ref_delivery = Delivery(
        SimpleNamespace(
            input_snapshot=ref_snap,
            expires_at=datetime(2030, 1, 1, tzinfo=UTC),
        )
    )
    ref_host = SqlAlchemyExportHost(
        ref_delivery.service(None),
        project_id=ref_delivery.project_id,
        batch_id=None,
        include_attributes=True,
        video_frame_mode="keyframes",
        axis_frame="iso",
        paths=ref_delivery.media_paths,
        image_media=ref_delivery,
        reference_media=_SpyReferenceMedia(),
    )
    monkeypatch.setattr(export_host_module.settings, "mask_format_max_entry_bytes", 5)
    with zipfile.ZipFile(io.BytesIO(), "w") as zf:
        sink = ZipExportSink(
            zf, target="labelme-v2", multi_target=False, strict_collision=True
        )
        with pytest.raises(ContentError) as ref_budget_err:
            await ref_host.copy_task_media(
                ExportMediaRef(path="images/img_0.jpg", task_id=rt0_uuid), sink
            )
        assert ref_budget_err.value.code == "resource_budget_exceeded:max_entry_bytes"
    assert ref_calls == []

    monkeypatch.setattr(
        export_host_module.settings, "mask_format_max_entry_bytes", 1024 * 1024
    )
    monkeypatch.setattr(
        export_host_module.settings,
        "mask_format_temp_quota_bytes",
        1024 * 1024 * 1024,
    )
    failing_ref_host = SqlAlchemyExportHost(
        ref_delivery.service(None),
        project_id=ref_delivery.project_id,
        batch_id=None,
        include_attributes=True,
        video_frame_mode="keyframes",
        axis_frame="iso",
        paths=ref_delivery.media_paths,
        image_media=ref_delivery,
        reference_media=_SpyReferenceMedia(fail_close=True),
    )

    class _FailingWriteSink:
        def validate_path(self, _path: str) -> None:
            return None

        def check_media_budget(
            self, _size_bytes: int, *, extra_temp_bytes: int = 0
        ) -> None:
            del extra_temp_bytes
            return None

        def write_stream(self, *_args, **_kwargs) -> None:
            raise RuntimeError("write boom")

    with pytest.raises(BaseExceptionGroup) as group_err:
        await failing_ref_host.copy_task_media(
            ExportMediaRef(path="images/img_0.jpg", task_id=rt0_uuid),
            _FailingWriteSink(),
        )
    assert len(group_err.value.exceptions) == 2

    legacy_task_id = uuid.uuid4()

    async def fake_require_unowned(_db, _key: str, _bucket: str) -> None:
        return None

    def failing_get_object(*, Bucket: str, Key: str):
        del Bucket, Key
        raise ClientError(
            {"Error": {"Code": "NoSuchKey", "Message": "missing"}}, "GetObject"
        )

    monkeypatch.setattr(
        export_host_module, "require_unowned_legacy_original", fake_require_unowned
    )
    monkeypatch.setattr(
        export_host_module.storage_service.client, "get_object", failing_get_object
    )
    legacy_host = SqlAlchemyExportHost(
        SimpleNamespace(db=None),
        project_id=uuid.uuid4(),
        batch_id=None,
        include_attributes=True,
        video_frame_mode="keyframes",
        axis_frame="iso",
        paths={},
    )
    legacy_host._tasks_by_id[legacy_task_id] = SimpleNamespace(
        id=legacy_task_id, file_path="legacy-ds/missing.jpg"
    )
    with zipfile.ZipFile(io.BytesIO(), "w") as zf:
        sink = ZipExportSink(
            zf, target="labelme-v2", multi_target=False, strict_collision=True
        )
        with pytest.raises(ContentError) as s3_err:
            await legacy_host.copy_task_media(
                ExportMediaRef(path="images/missing.jpg", task_id=legacy_task_id), sink
            )
        assert (s3_err.value.code, s3_err.value.status) == (
            "image_export_original_unavailable",
            503,
        )
