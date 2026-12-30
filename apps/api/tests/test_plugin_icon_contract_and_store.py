"""Unit and disposable-PostgreSQL tests for PR-U2a plugin icon contract, sanitizer, store, read route, and migration."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import uuid
from unittest.mock import AsyncMock

from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from PIL import Image
import pytest
from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.engine import make_url
from yoao._plugin_uv import UvPluginError, validate_uv_package_source
from yoao.contracts.inference.plugin import (
    InferenceExtensionManifestV1,
    PluginInstallation,
    PluginInstallationResponse,
    PluginResourceBinding,
    PreparePluginInstallation,
    parse_inference_manifest,
    parse_oci_plugin_manifest,
)
from yoao.contracts.plugin.assets import (
    validate_hosted_plugin_icon_url,
    validate_plugin_icon_path,
)

from app.api.v1 import plugins as plugins_api
from app.deps import get_db
from app.modules.identity.preference_models import CustomThemePluginPreference
from app.modules.labeling.format_adapter_contract import FormatAdapterManifestV1
from app.modules.labeling.format_adapter_store_postgres import (
    FormatAdapterStorePostgresData,
)
from app.schemas.trainer_plugin import RegisterTrainerPluginRequest
from app.services import plugin_catalog_sync
from app.services.custom_plugin_catalog import CustomPluginCatalogStorePostgresData
from app.services.format_adapter_artifacts import (
    FormatAdapterArtifactError,
    load_and_validate_package_manifest,
)
from app.services.inference_topology_data import InferenceTopologyData
from app.services.plugin_catalog_sync import (
    PluginCatalogCacheStore,
    sync_official_plugin_catalog,
)
from app.services.plugin_icon_store import (
    PLUGIN_ICON_CACHE_CONTROL,
    PLUGIN_ICON_CSP,
    PLUGIN_ICON_NOSNIFF,
    PluginIconError,
    PluginIconStore,
    migrate_db_legacy_plugin_icons,
    sanitize_plugin_icon,
)
from app.services.plugin_url_inspector import (
    inspect_plugin_url,
    validate_extension_manifest_v1,
)
from app.services.trainer_plugins import validate_registration_payload
from app.services.trainer_plugins_data import TrainerPluginsPostgresData
from yoao.contracts.training.trainer_plugin import TrainerCapabilitiesV1


def _make_png(
    color: tuple[int, int, int] = (34, 139, 230), size: tuple[int, int] = (8, 8)
) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


def _make_webp(
    color: tuple[int, int, int] = (16, 185, 129), size: tuple[int, int] = (8, 8)
) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="WEBP")
    return buf.getvalue()


def _make_svg(fill: str = "#60a5fa", title: str = "Demo") -> bytes:
    return (
        f'<svg fill="{fill}" role="img" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">'
        f"<title>{title}</title>"
        '<path d="M2 2h20v20H2z"/>'
        "</svg>"
    ).encode("utf-8")


def _sample_inference_manifest(
    *,
    plugin_id: str = "acme.infer.demo",
    execution_mode: str = "container",
    icon: str | None = "icon.svg",
) -> dict:
    doc: dict = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "inference",
        "plugin_id": plugin_id,
        "version": "1.0.0",
        "display_name": "Demo Inference",
        "description": "Demo inference plugin",
        "publisher": "Acme",
        "license": "MIT",
        "protocol_version": "yoao-inference/v2",
        "entrypoint": ["yoao-demo-serve"],
        "capabilities": ["inference", "detection"],
        "resource": {"memory_mb": 1024},
        "extension": {
            "execution_mode": execution_mode,
            "models": [
                {
                    "id": "demo-det",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["full_image"],
                    "supported_inputs": ["image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"default": {"cap": 1}},
            "compute": {"device": "cpu", "gpu_memory_mb": 0},
            **(
                {"asset_manifest_sha256": "a" * 64}
                if execution_mode == "container"
                else {}
            ),
        },
    }
    if icon is not None:
        doc["icon"] = icon
    return doc


def _sample_format_adapter_manifest(*, icon: str | None = "icon.png") -> dict:
    doc: dict = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "format_adapter",
        "plugin_id": "acme.format.demo",
        "version": "1.0.0",
        "display_name": "Demo Format",
        "description": "Demo format adapter",
        "publisher": "Acme",
        "license": "MIT",
        "protocol_version": "yoao-format-adapter/stdio-v1",
        "entrypoint": ["python3", "adapter.py"],
        "capabilities": ["import"],
        "extension": {
            "format_id": "acme-demo-fmt",
            "adapter_version": "1.0.0",
            "manifest_version": "1",
            "media_types": ["image"],
            "import": {"accept": [".zip"]},
        },
    }
    if icon is not None:
        doc["icon"] = icon
    return doc


def _sample_trainer_manifest(*, icon: str | None = "icon.svg") -> dict:
    doc: dict = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "trainer",
        "plugin_id": "acme.trainer.demo",
        "version": "1.0.0",
        "display_name": "Demo Trainer",
        "description": "Demo trainer plugin",
        "publisher": "Acme",
        "license": "MIT",
        "protocol_version": "yoao-trainer/v1",
        "entrypoint": ["yoao-trainer-demo"],
        "capabilities": ["train"],
        "resource": {"memory_mb": 1024, "cpus": 1.0, "pids_limit": 128},
        "extension": {"framework_id": "demo-fw", "requires_gpu": False},
    }
    if icon is not None:
        doc["icon"] = icon
    return doc


def _sample_trainer_caps() -> TrainerCapabilitiesV1:
    return TrainerCapabilitiesV1.model_validate(
        {
            "protocol_version": "yoao-trainer/v1",
            "framework_id": "demo-fw",
            "framework_version": "1.0.0",
            "supported_tasks": ["detect"],
            "supported_dataset_contracts": ["yolo-det/v1"],
            "architectures": [
                {
                    "id": "demo-small",
                    "family": "demo",
                    "tasks": ["detect"],
                }
            ],
        }
    )


def _sample_theme_manifest(*, icon: str | None = "icon.webp") -> dict:
    doc: dict = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "theme",
        "plugin_id": "acme.theme.demo",
        "version": "1.0.0",
        "display_name": "Demo Theme",
        "description": "Demo theme",
        "publisher": "Acme",
        "license": "MIT",
        "protocol_version": "yoao-theme/v1",
        "capabilities": ["dark"],
        "extension": {"tokens_file": "tokens.json"},
    }
    if icon is not None:
        doc["icon"] = icon
    return doc


@pytest.mark.parametrize(
    "valid_path",
    [
        None,
        "icon.png",
        "icon.webp",
        "icon.svg",
        "assets/brand/logo.SVG",
        "a/b/c/mark-1_2.png",
    ],
)
def test_four_extension_point_manifests_accept_valid_icon_paths(valid_path: str | None):
    assert validate_plugin_icon_path(valid_path) == valid_path

    inf_raw = _sample_inference_manifest(icon=valid_path)
    artifact = f"ghcr.io/acme/demo@sha256:{'1' * 64}"
    inf_layered = InferenceExtensionManifestV1.model_validate(inf_raw)
    assert inf_layered.icon == valid_path
    projected = parse_oci_plugin_manifest(json.dumps(inf_raw), artifact=artifact)
    assert projected.icon == valid_path
    if valid_path is None:
        assert "icon" not in projected.model_dump(mode="json")
    else:
        assert projected.model_dump(mode="json")["icon"] == valid_path
    assert parse_inference_manifest(inf_raw, artifact=artifact).icon == valid_path

    fa_manifest = FormatAdapterManifestV1.model_validate(
        _sample_format_adapter_manifest(icon=valid_path)
    )
    assert fa_manifest.icon == valid_path

    trainer_req = RegisterTrainerPluginRequest(
        manifest=_sample_trainer_manifest(icon=valid_path),
        capabilities_snapshot=_sample_trainer_caps(),
        execution_mode="container",
        artifact=artifact,
    )
    reg_payload = validate_registration_payload(trainer_req)
    assert reg_payload["manifest"].get("icon") == valid_path

    theme_summary = validate_extension_manifest_v1(
        _sample_theme_manifest(icon=valid_path)
    )
    assert theme_summary.icon == valid_path


@pytest.mark.parametrize(
    "bad_path",
    [
        "",
        "   ",
        "/icon.png",
        "~/icon.png",
        "https://example.com/icon.png",
        "http://example.com/icon.svg",
        "data:image/png;base64,AAAA",
        "file:icon.png",
        "../icon.png",
        "./icon.png",
        "assets/../icon.png",
        "assets//icon.png",
        "assets\\icon.png",
        "icon.jpg",
        "icon.gif",
        "icon.html",
        ".png",
        "assets/.svg",
        "icon.png?v=1",
        "icon.png#hash",
        "icon.png\n",
        "a" * 126 + ".png",
    ],
)
def test_four_extension_point_manifests_reject_invalid_icon_paths(bad_path: str):
    artifact = f"ghcr.io/acme/demo@sha256:{'2' * 64}"

    with pytest.raises(ValueError):
        validate_plugin_icon_path(bad_path)

    with pytest.raises(ValueError):
        InferenceExtensionManifestV1.model_validate(
            _sample_inference_manifest(icon=bad_path)
        )

    with pytest.raises(ValueError):
        FormatAdapterManifestV1.model_validate(
            _sample_format_adapter_manifest(icon=bad_path)
        )

    with pytest.raises(ValueError):
        validate_registration_payload(
            RegisterTrainerPluginRequest(
                manifest=_sample_trainer_manifest(icon=bad_path),
                capabilities_snapshot=_sample_trainer_caps(),
                execution_mode="container",
                artifact=artifact,
            )
        )

    with pytest.raises(ValueError):
        validate_extension_manifest_v1(_sample_theme_manifest(icon=bad_path))


def test_trainer_and_inference_reject_icon_url_without_manifest_icon():
    artifact = f"ghcr.io/acme/demo@sha256:{'3' * 64}"
    hosted_url = f"/api/v1/plugins/icons/{'a' * 64}.svg"

    with pytest.raises(ValueError, match="manifest.icon"):
        validate_registration_payload(
            RegisterTrainerPluginRequest(
                manifest=_sample_trainer_manifest(icon=None),
                capabilities_snapshot=_sample_trainer_caps(),
                execution_mode="container",
                artifact=artifact,
                icon_url=hosted_url,
            )
        )

    manifest_no_icon = parse_inference_manifest(
        _sample_inference_manifest(icon=None), artifact=artifact
    )
    with pytest.raises(ValueError, match="manifest.icon"):
        PreparePluginInstallation(
            installation_id=uuid.uuid4(),
            name="demo",
            url="http://127.0.0.1:8005",
            auth_token="t" * 32,
            manifest=manifest_no_icon,
            resource=PluginResourceBinding(logical_device="cpu"),
            icon_url=hosted_url,
        )

    manifest_with_icon = parse_inference_manifest(
        _sample_inference_manifest(icon="icon.svg"), artifact=artifact
    )
    inst_id = uuid.uuid4()
    resp = PluginInstallationResponse(
        registry_id=inst_id,
        installation=PluginInstallation(
            installation_id=inst_id,
            manifest=manifest_with_icon,
            status="active",
            revision=1,
            resource=PluginResourceBinding(logical_device="cpu"),
            icon_url=hosted_url,
        ),
    )
    assert resp.summary is not None
    assert resp.summary.icon_url == hosted_url


def test_uv_and_format_adapter_package_validators_reject_symlink_escape_and_oversized(
    tmp_path: Path,
):
    outside_icon = tmp_path / "outside.svg"
    outside_icon.write_bytes(_make_svg())

    fa_dir = tmp_path / "fa-symlink"
    fa_dir.mkdir()
    (fa_dir / "manifest.json").write_text(
        json.dumps(_sample_format_adapter_manifest(icon="icon.svg")), encoding="utf-8"
    )
    (fa_dir / "icon.svg").symlink_to(outside_icon)
    with pytest.raises(FormatAdapterArtifactError) as fa_exc:
        load_and_validate_package_manifest(fa_dir)
    assert fa_exc.value.error_code == "bundle_invalid_icon"

    uv_dir = tmp_path / "uv-pkg"
    uv_dir.mkdir()
    (uv_dir / "pyproject.toml").write_text(
        '[project]\nname = "demo"\nversion = "1.0.0"\nrequires-python = ">=3.10"\n'
    )
    (uv_dir / "uv.lock").write_text(
        'version = 1\nrevision = 3\nrequires-python = ">=3.10"\n\n'
        '[[package]]\nname = "demo"\nversion = "1.0.0"\nsource = { virtual = "." }\n'
    )
    uv_manifest = _sample_inference_manifest(execution_mode="uv_venv", icon="icon.png")
    uv_manifest["extension"]["runtime_targets"] = [
        {
            "execution_mode": "uv_venv",
            "os": "linux",
            "arch": "amd64",
            "device": "cpu",
            "entrypoint": ["python", "-m", "demo"],
        }
    ]
    (uv_dir / "manifest.json").write_text(json.dumps(uv_manifest), encoding="utf-8")
    (uv_dir / "icon.png").write_bytes(_make_png())
    from yoao.plugin_artifact_cache import TargetMachineSpec

    target = TargetMachineSpec(
        os="linux", arch="amd64", device="cpu", execution_mode="uv_venv"
    )
    validated = validate_uv_package_source(
        uv_dir, source_tier="official", target=target
    )
    assert validated.manifest.icon == "icon.png"
    assert validated.icon_path == (uv_dir / "icon.png").resolve()

    (uv_dir / "icon.png").unlink()
    (uv_dir / "icon.png").symlink_to(outside_icon)
    with pytest.raises(UvPluginError, match="符号链接"):
        validate_uv_package_source(uv_dir, source_tier="official", target=target)


def test_sanitizer_accepts_png_webp_svg_and_all_13_official_icons():
    png = _make_png()
    sanitized_png = sanitize_plugin_icon(png, "icon.png")
    assert sanitized_png.ext == "png"
    assert sanitized_png.media_type == "image/png"
    assert sanitized_png.sha256 == hashlib.sha256(png).hexdigest()
    assert sanitized_png.icon_url == f"/api/v1/plugins/icons/{sanitized_png.sha256}.png"

    webp = _make_webp()
    sanitized_webp = sanitize_plugin_icon(webp, "assets/mark.webp")
    assert sanitized_webp.ext == "webp"
    assert sanitized_webp.media_type == "image/webp"
    assert sanitized_webp.sha256 == hashlib.sha256(webp).hexdigest()

    svg = _make_svg()
    sanitized_svg = sanitize_plugin_icon(svg, "icon.svg")
    assert sanitized_svg.ext == "svg"
    assert sanitized_svg.media_type == "image/svg+xml"
    assert sanitized_svg.sha256 == hashlib.sha256(sanitized_svg.content).hexdigest()
    assert b"<svg " in sanitized_svg.content and b"<path " in sanitized_svg.content

    plugins_root = (
        Path(__file__).resolve().parents[3] / "third-party" / "YOAO-Plugins" / "plugins"
    )
    if plugins_root.is_dir():
        manifests = sorted(plugins_root.glob("*/*/manifest.json"))
        assert len(manifests) == 13
        for mpath in manifests:
            doc = json.loads(mpath.read_text(encoding="utf-8"))
            icon_rel = doc.get("icon")
            assert isinstance(icon_rel, str) and icon_rel
            icon_bytes = (mpath.parent / icon_rel).read_bytes()
            res = sanitize_plugin_icon(icon_bytes, icon_rel)
            assert validate_hosted_plugin_icon_url(res.icon_url) == res.icon_url


@pytest.mark.parametrize(
    ("payload", "hint", "expected_code"),
    [
        (b"", "icon.png", "icon_empty"),
        (b"\x89PNG\r\n\x1a\n" + b"\x00" * 65_537, "icon.png", "icon_too_large"),
        (_make_png(), "icon.svg", "invalid_svg_nul"),
        (_make_png(), "icon.webp", "invalid_webp_magic"),
        (_make_webp(), "icon.png", "invalid_png_magic"),
        (_make_svg(), "icon.png", "invalid_png_magic"),
        (b"\x89PNG\r\n\x1a\n" + b"\x00" * 32, "icon.png", "corrupt_raster_icon"),
        (b"RIFF\x04\x00\x00\x00WEBP", "icon.webp", "corrupt_raster_icon"),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
            "icon.svg",
            "forbidden_svg_element",
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg"><ScRiPt>alert(1)</ScRiPt></svg>',
            "icon.svg",
            "forbidden_svg_element",
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg" OnLoAd="alert(1)"><path d="M0 0h1v1z"/></svg>',
            "icon.svg",
            "forbidden_svg_event_attr",
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0" oNcLiCk="alert(1)"/></svg>',
            "icon.svg",
            "forbidden_svg_event_attr",
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg"><style>path{fill:red}</style><path d="M0 0"/></svg>',
            "icon.svg",
            "forbidden_svg_element",
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0" style="fill:red"/></svg>',
            "icon.svg",
            "forbidden_svg_style_attr",
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject></svg>',
            "icon.svg",
            "forbidden_svg_element",
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/a.png"/></svg>',
            "icon.svg",
            "forbidden_svg_element",
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><path d="M0 0" xlink:href="https://evil.example/a"/></svg>',
            "icon.svg",
            "forbidden_svg_attr_namespace",
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0" fill="url(#x)"/></svg>',
            "icon.svg",
            "forbidden_svg_attr_value",
        ),
        (
            b'<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0" fill="&#x75;rl(https://evil.example/x)"/></svg>',
            "icon.svg",
            "forbidden_svg_attr_value",
        ),
        (
            b'<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><title>&xxe;</title></svg>',
            "icon.svg",
            "forbidden_svg_dtd",
        ),
        (
            b'<?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>',
            "icon.svg",
            "forbidden_svg_pi",
        ),
    ],
)
def test_sanitizer_rejects_oversized_spoofed_and_unsafe_svg(
    payload: bytes, hint: str, expected_code: str
):
    with pytest.raises(PluginIconError) as exc:
        sanitize_plugin_icon(payload, hint)
    assert exc.value.code == expected_code


@pytest.mark.asyncio
async def test_url_inspector_and_catalog_sync_do_not_guess_undeclared_icon(
    tmp_path: Path,
):
    png = _make_png()
    manifest_no_icon = _sample_theme_manifest(icon=None)
    tokens = {
        "dark": {
            "--sc-background": "#0d1117",
            "--sc-card": "#161b22",
            "--sc-foreground": "#e6edf3",
        }
    }

    async def fetcher(url: str, _max_bytes: int) -> tuple[int, bytes]:
        if url.endswith("/manifest.json"):
            return 200, json.dumps(manifest_no_icon).encode("utf-8")
        if url.endswith("/tokens.json"):
            return 200, json.dumps(tokens).encode("utf-8")
        if url.endswith("/icon.png"):
            return 200, png
        return 404, b""

    res = await inspect_plugin_url(
        "https://github.com/acme/no-icon-declared", fetcher=fetcher
    )
    assert res.ok is True
    assert res.icon_url is None
    assert not any(f.path == "icon.png" for f in res.files)

    commit_sha = "1" * 40
    tree_sha = "2" * 40
    raw_prefix = (
        f"https://raw.githubusercontent.com/YOAO-Labs/YOAO-Plugins/{commit_sha}/"
    )
    blobs = {
        "plugins/theme/demo/manifest.json": json.dumps(manifest_no_icon).encode(
            "utf-8"
        ),
        "plugins/theme/demo/tokens.json": json.dumps(tokens).encode("utf-8"),
        "plugins/theme/demo/icon.png": png,
    }

    async def jf(url: str):
        if url.endswith("/commits/main"):
            return 200, {"sha": commit_sha, "commit": {"tree": {"sha": tree_sha}}}
        if "/git/trees/" in url:
            return 200, {
                "truncated": False,
                "tree": [{"type": "blob", "path": p} for p in sorted(blobs)],
            }
        return 404, {}

    async def bf(url: str, _max: int):
        rel = url[len(raw_prefix) :]
        if rel in blobs:
            return 200, blobs[rel]
        return 404, b""

    sync_res = await sync_official_plugin_catalog(
        repo="YOAO-Labs/YOAO-Plugins",
        ref="main",
        cache_dir=tmp_path / "catalog",
        json_fetcher=jf,
        bytes_fetcher=bf,
    )
    assert len(sync_res.items) == 1
    assert sync_res.items[0].icon_url is None


def test_custom_theme_preference_validates_hosted_icon_url():
    hosted = f"/api/v1/plugins/icons/{'b' * 64}.png"
    base = {
        "plugin_id": "acme.theme.one",
        "version": "1.0.0",
        "display_name": "One",
        "publisher": "Acme",
        "license": "MIT",
        "source_url": "https://github.com/acme/theme-one",
        "content_hash": "c" * 64,
        "base_appearance": "dark",
        "tokens": {
            "dark": {
                "--sc-background": "#0d1117",
                "--sc-card": "#161b22",
                "--sc-foreground": "#e6edf3",
            }
        },
        "icon_url": hosted,
    }
    pref = CustomThemePluginPreference.model_validate(base)
    assert pref.icon_url == hosted

    for bad in ("https://evil.example/icon.png", "data:image/png;base64,AAAA"):
        with pytest.raises(ValueError):
            CustomThemePluginPreference.model_validate({**base, "icon_url": bad})


def _write_legacy_catalog(store: PluginCatalogCacheStore, **icons: str) -> None:
    store.cache_dir.mkdir(parents=True, exist_ok=True)
    store.snapshot_path.write_text(
        json.dumps(
            {
                "_target_artifacts_source": "layered-v1",
                "source_repo": "YOAO-Labs/YOAO-Plugins",
                "ref": "main",
                "commit_sha": "1" * 40,
                "synced_at": "2026-12-24T00:00:00Z",
                "items": [
                    {
                        "catalog_id": catalog_id,
                        "category": "ui_theme",
                        "extension_point": "theme",
                        "scope_tier": "personal",
                        "display_name": "GitHub",
                        "version": "1.0.0",
                        "publisher": "YOAO",
                        "license": "MIT",
                        "summary": "Theme",
                        "capabilities": ["dark"],
                        "homepage": "https://example.com",
                        "source_url": "https://example.com",
                        "repo_path": "plugins/theme/github",
                        "commit_sha": "1" * 40,
                        "content_hash": "a" * 64,
                        "icon_data_url": data_url,
                    }
                    for catalog_id, data_url in icons.items()
                ],
                "warnings": [],
            }
        ),
        encoding="utf-8",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("portable", [False, True], ids=["native", "path-based"])
async def test_legacy_catalog_readers_do_not_replace_competing_sync(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, portable: bool
):
    if portable:
        monkeypatch.setattr(plugin_catalog_sync, "_HAS_DIR_FD", False)
    store = PluginCatalogCacheStore(tmp_path)
    png = _make_png()
    _write_legacy_catalog(
        store, legacy=f"data:image/png;base64,{base64.b64encode(png).decode()}"
    )

    ready = asyncio.Barrier(3)
    synced = asyncio.Event()

    async def commit():
        await ready.wait()
        await synced.wait()

    monkeypatch.setattr(
        PluginIconStore,
        "publish",
        AsyncMock(return_value=sanitize_plugin_icon(png, "icon.png")),
    )
    monkeypatch.setattr(PluginIconStore, "exists_by_url", AsyncMock(return_value=True))
    monkeypatch.setattr(
        plugin_catalog_sync,
        "_fetch_remote_catalog",
        AsyncMock(return_value=([], [], "2" * 40, {})),
    )

    async with asyncio.timeout(5), asyncio.TaskGroup() as readers:
        pending = [
            readers.create_task(
                PluginCatalogCacheStore(tmp_path).read_with_icon_migration(
                    AsyncMock(spec=AsyncSession, commit=AsyncMock(side_effect=commit))
                )
            )
            for _ in range(2)
        ]
        await ready.wait()
        fresh = await sync_official_plugin_catalog(
            repo="YOAO-Labs/YOAO-Plugins", ref="main", cache_dir=tmp_path
        )
        refreshed_inode = store.snapshot_path.stat().st_ino
        synced.set()

    for task in pending:
        assert task.result().commit_sha == fresh.commit_sha
        assert task.result().items == []
    assert store.read().commit_sha == fresh.commit_sha
    assert store.snapshot_path.stat().st_ino == refreshed_inode


def _test_db_url() -> str | None:
    return os.environ.get("TEST_DATABASE_URL") or os.environ.get("DATABASE_URL")


@pytest.mark.asyncio
async def test_icon_store_http_headers_migration_identity_and_gc(tmp_path: Path):
    db_url = _test_db_url()
    if not db_url:
        pytest.skip("requires disposable PostgreSQL TEST_DATABASE_URL")

    engine = create_async_engine(db_url, echo=False)
    maker = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    png_v1 = _make_png((30, 64, 175))
    png_v2 = _make_png((220, 38, 38))
    svg_v1 = _make_svg("#a78bfa", "Plugin V1")
    san_v1 = sanitize_plugin_icon(png_v1, "icon.png")
    san_v2 = sanitize_plugin_icon(png_v2, "icon.png")
    san_svg = sanitize_plugin_icon(svg_v1, "icon.svg")

    try:
        async with maker() as db:
            pub_png = await PluginIconStore.publish(db, san_v1)
            pub_svg = await PluginIconStore.publish(db, san_svg)
            await db.commit()
            assert pub_png.icon_url == san_v1.icon_url
            assert pub_svg.icon_url == san_svg.icon_url

        app = FastAPI()
        app.include_router(plugins_api.router, prefix="/api/v1/plugins")

        async def _override_db():
            async with maker() as session:
                yield session

        app.dependency_overrides[get_db] = _override_db

        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            r_png = await client.get(pub_png.icon_url)
            assert r_png.status_code == 200
            assert r_png.content == san_v1.content
            assert r_png.headers["content-type"] == "image/png"
            assert r_png.headers["cache-control"] == PLUGIN_ICON_CACHE_CONTROL
            assert r_png.headers["x-content-type-options"] == PLUGIN_ICON_NOSNIFF
            assert r_png.headers["content-security-policy"] == PLUGIN_ICON_CSP
            etag = r_png.headers["etag"]
            assert etag == f'"{san_v1.sha256}"'

            r_304 = await client.get(pub_png.icon_url, headers={"If-None-Match": etag})
            assert r_304.status_code == 304
            assert r_304.headers["cache-control"] == PLUGIN_ICON_CACHE_CONTROL
            assert r_304.headers["content-security-policy"] == PLUGIN_ICON_CSP

            r_svg = await client.get(pub_svg.icon_url)
            assert r_svg.status_code == 200
            assert r_svg.headers["content-type"].startswith("image/svg+xml")
            assert r_svg.content == san_svg.content

            r_wrong_ext = await client.get(f"/api/v1/plugins/icons/{san_v1.sha256}.svg")
            assert r_wrong_ext.status_code == 404
            r_bad = await client.get("/api/v1/plugins/icons/not-a-sha.png")
            assert r_bad.status_code == 404

        spoofed_data_url = "data:image/svg+xml;base64," + base64.b64encode(
            png_v2
        ).decode("ascii")
        corrupt_svg_data_url = "data:image/svg+xml;base64," + base64.b64encode(
            b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
        ).decode("ascii")
        cid_ok = f"acme.mig.ok.{uuid.uuid4().hex[:6]}"
        cid_bad = f"acme.mig.bad.{uuid.uuid4().hex[:6]}"
        user_id = uuid.uuid4()

        async with maker() as db:
            for cid, data_url in (
                (cid_ok, spoofed_data_url),
                (cid_bad, corrupt_svg_data_url),
            ):
                await db.execute(
                    text(
                        "INSERT INTO yoao_settings_v1.custom_plugin_catalog_entries ("
                        "catalog_id, extension_point, source_type, display_name, version, "
                        "publisher, license, icon_data_url, content_hash, has_valid_manifest, "
                        "install_eligible, revision"
                        ") VALUES ("
                        ":cid, 'inference', 'manual', 'Legacy Entry', '1.0.0', "
                        "'Acme', 'MIT', :data_url, :chash, true, true, 1"
                        ")"
                    ),
                    {"cid": cid, "data_url": data_url, "chash": "d" * 64},
                )
            legacy_prefs = {
                "ui": {
                    "custom_url_plugins": [
                        {
                            "plugin_id": "acme.theme.good",
                            "version": "1.0.0",
                            "display_name": "Good Theme",
                            "publisher": "Acme",
                            "license": "MIT",
                            "source_url": "https://github.com/acme/good",
                            "content_hash": "e" * 64,
                            "base_appearance": "dark",
                            "tokens": {
                                "dark": {
                                    "--sc-background": "#0d1117",
                                    "--sc-card": "#161b22",
                                    "--sc-foreground": "#e6edf3",
                                }
                            },
                            "icon_data_url": spoofed_data_url,
                        },
                        {
                            "plugin_id": "acme.theme.corrupt",
                            "version": "1.0.0",
                            "display_name": "Corrupt Theme",
                            "publisher": "Acme",
                            "license": "MIT",
                            "source_url": "https://github.com/acme/corrupt",
                            "content_hash": "f" * 64,
                            "base_appearance": "dark",
                            "tokens": {
                                "dark": {
                                    "--sc-background": "#0d1117",
                                    "--sc-card": "#161b22",
                                    "--sc-foreground": "#e6edf3",
                                }
                            },
                            "icon_data_url": corrupt_svg_data_url,
                        },
                    ]
                }
            }
            await db.execute(
                text(
                    "INSERT INTO public.users (id, name, email, password_hash, role, is_active) "
                    "VALUES (:uid, :uname, :email, 'x', 'employee', true)"
                ),
                {
                    "uid": user_id,
                    "uname": f"mig_{user_id.hex[:8]}",
                    "email": f"mig_{user_id.hex[:8]}@example.test",
                },
            )
            await db.execute(
                text(
                    "INSERT INTO public.identity_account_preferences (user_id, preferences) "
                    "VALUES (:uid, CAST(:prefs AS jsonb)) "
                    "ON CONFLICT (user_id) DO UPDATE SET preferences = EXCLUDED.preferences"
                ),
                {
                    "uid": user_id,
                    "prefs": json.dumps(legacy_prefs),
                },
            )
            await db.commit()

        async with maker() as db:
            report1 = await migrate_db_legacy_plugin_icons(db)
            await db.commit()
            assert report1.custom_catalog_migrated == 1
            assert report1.custom_catalog_corrupt == 1
            assert report1.user_theme_migrated == 1
            assert report1.user_theme_corrupt == 1
            assert any(cid_bad in r for r in report1.corrupt_reasons)
            assert any("acme.theme.corrupt" in r for r in report1.corrupt_reasons)

        async with maker() as db:
            report2 = await migrate_db_legacy_plugin_icons(db)
            await db.commit()
            assert report2.custom_catalog_migrated == 0
            assert report2.custom_catalog_corrupt == 0
            assert report2.user_theme_migrated == 0
            assert report2.user_theme_corrupt == 0

            cat_store = CustomPluginCatalogStorePostgresData(db)
            entry_ok = await cat_store.get_entry(cid_ok)
            entry_bad = await cat_store.get_entry(cid_bad)
            assert entry_ok is not None and entry_ok.icon_url == san_v2.icon_url
            assert entry_ok.has_valid_manifest is True
            assert entry_ok.install_eligible is True
            assert entry_bad is not None and entry_bad.icon_url is None
            assert entry_bad.has_valid_manifest is True

            raw_prefs = (
                await db.execute(
                    text(
                        "SELECT preferences FROM public.identity_account_preferences WHERE user_id = :uid"
                    ),
                    {"uid": user_id},
                )
            ).scalar_one()
            themes = raw_prefs["ui"]["custom_url_plugins"]
            assert all("icon_data_url" not in t for t in themes)
            parsed_good = CustomThemePluginPreference.model_validate(themes[0])
            parsed_bad = CustomThemePluginPreference.model_validate(themes[1])
            assert parsed_good.icon_url == san_v2.icon_url
            assert parsed_bad.icon_url is None

        store = PluginCatalogCacheStore(tmp_path / "snap-migrate")
        snapshot_png = _make_png((7, 9, 11))
        expected_icon = sanitize_plugin_icon(snapshot_png, "icon.png")
        _write_legacy_catalog(
            store,
            github=f"data:image/webp;base64,{base64.b64encode(snapshot_png).decode()}",
            corrupt=corrupt_svg_data_url,
        )
        async with maker() as db:
            migrated = await store.read_with_icon_migration(db)
        assert {item.catalog_id: item.icon_url for item in migrated.items} == {
            "github": expected_icon.icon_url,
            "corrupt": None,
        }
        document = json.loads(store.snapshot_path.read_text(encoding="utf-8"))
        assert document["_target_artifacts_source"] == "layered-v1"
        assert all("icon_data_url" not in item for item in document["items"])
        migrated_inode = store.snapshot_path.stat().st_ino
        async with maker() as db:
            stored = await PluginIconStore.get(
                db, expected_icon.sha256, expected_icon.ext
            )
            assert stored is not None and stored.content == expected_icon.content
            assert await store.read_with_icon_migration(db) == migrated
        assert store.snapshot_path.stat().st_ino == migrated_inode

        inst1_id = uuid.uuid4()
        inst2_id = uuid.uuid4()
        art_v1 = f"ghcr.io/acme/same-id@sha256:{'1' * 64}"
        art_v2 = f"ghcr.io/acme/same-id@sha256:{'2' * 64}"
        m_v1 = parse_inference_manifest(
            _sample_inference_manifest(plugin_id="acme.same", icon="icon.png"),
            artifact=art_v1,
        )
        m_v2 = parse_inference_manifest(
            _sample_inference_manifest(plugin_id="acme.same", icon="icon.svg"),
            artifact=art_v2,
        )

        async with maker() as db:
            topo = InferenceTopologyData(db)
            p1 = await topo.prepare_plugin_installation(
                PreparePluginInstallation(
                    installation_id=inst1_id,
                    name=f"same-v1-{inst1_id.hex}",
                    url=f"http://{inst1_id.hex}.example.test:18101",
                    auth_token="a" * 32,
                    manifest=m_v1,
                    resource=PluginResourceBinding(logical_device="cpu"),
                    icon_url=san_v1.icon_url,
                )
            )
            p2 = await topo.prepare_plugin_installation(
                PreparePluginInstallation(
                    installation_id=inst2_id,
                    name=f"same-v2-{inst2_id.hex}",
                    url=f"http://{inst2_id.hex}.example.test:18102",
                    auth_token="b" * 32,
                    manifest=m_v2,
                    resource=PluginResourceBinding(logical_device="cpu"),
                    icon_url=san_svg.icon_url,
                )
            )
            await db.commit()
            assert p1.installation.icon_url == san_v1.icon_url
            assert p2.installation.icon_url == san_svg.icon_url

            fa_store = FormatAdapterStorePostgresData(db)
            fa_rec = await fa_store.register_plugin(
                {
                    "installation_id": str(uuid.uuid4()),
                    "plugin_id": "acme.format.demo",
                    "format_id": f"acme-fmt-{uuid.uuid4().hex[:6]}",
                    "display_name": "Demo Format",
                    "description": "Demo",
                    "homepage": None,
                    "icon_url": san_v1.icon_url,
                    "source_tier": "third_party",
                    "status": "active",
                    "protocol_version": "yoao-format-adapter/stdio-v1",
                    "adapter_version": "1.0.0",
                    "manifest_version": "1",
                    "media_types": ["image"],
                    "capabilities": ["import"],
                    "option_schema": {},
                    "entrypoint": ["python3", "adapter.py"],
                    "artifact_sha256": f"sha256:{'4' * 64}",
                    "artifact_path": "inst/4444",
                    "manifest": _sample_format_adapter_manifest(icon="icon.png"),
                }
            )
            assert fa_rec.icon_url == san_v1.icon_url

            tr_store = TrainerPluginsPostgresData(db)
            tr_payload = validate_registration_payload(
                RegisterTrainerPluginRequest(
                    manifest=_sample_trainer_manifest(icon="icon.svg"),
                    capabilities_snapshot=_sample_trainer_caps(),
                    execution_mode="container",
                    artifact=art_v2,
                    icon_url=san_svg.icon_url,
                )
            )
            tr_rec = await tr_store.register_plugin(tr_payload)
            assert tr_rec.icon_url == san_svg.icon_url
            await db.commit()

            assert (
                await PluginIconStore.delete_if_unreferenced(db, san_v1.sha256) is False
            )
            assert (
                await PluginIconStore.delete_if_unreferenced(db, san_v2.sha256) is False
            )
            assert (
                await PluginIconStore.delete_if_unreferenced(db, san_svg.sha256)
                is False
            )

            orphan_webp = sanitize_plugin_icon(_make_webp((250, 204, 21)), "icon.webp")
            await PluginIconStore.publish(db, orphan_webp)
            await db.commit()
            assert (
                await PluginIconStore.delete_if_unreferenced(
                    db, orphan_webp.sha256, active_icon_urls=[orphan_webp.icon_url]
                )
                is False
            )
            assert (
                await PluginIconStore.delete_if_unreferenced(db, orphan_webp.sha256)
                is True
            )
            await db.commit()
            assert await PluginIconStore.get(db, orphan_webp.sha256, "webp") is None

            role_name = f"yoao_test_icon_{uuid.uuid4().hex[:8]}"
            role_pwd = f"P_{uuid.uuid4().hex}"
            database = await db.scalar(text("SELECT quote_ident(current_database())"))
            await db.execute(
                text(
                    f"CREATE ROLE {role_name} LOGIN PASSWORD '{role_pwd}' "
                    "NOSUPERUSER NOCREATEDB NOCREATEROLE"
                )
            )
            await db.execute(
                text(f"GRANT CONNECT ON DATABASE {database} TO {role_name}")
            )
            await db.execute(
                text(f"GRANT USAGE ON SCHEMA yoao_settings_v1 TO {role_name}")
            )
            await db.execute(
                text(
                    f"GRANT EXECUTE ON FUNCTION yoao_settings_v1.get_plugin_icon(text, text) TO {role_name}"
                )
            )
            await db.commit()

        restricted_url = make_url(db_url).set(username=role_name, password=role_pwd)
        restricted_engine = create_async_engine(restricted_url, echo=False)
        try:
            restricted_maker = async_sessionmaker(
                restricted_engine, class_=AsyncSession, expire_on_commit=False
            )
            async with restricted_maker() as rdb:
                with pytest.raises(ProgrammingError):
                    await rdb.execute(
                        text("SELECT * FROM yoao_settings_v1.plugin_icons")
                    )
                await rdb.rollback()
                fetched = await PluginIconStore.get(rdb, san_v1.sha256, "png")
                assert fetched is not None and fetched.content == san_v1.content
        finally:
            await restricted_engine.dispose()
            async with maker() as db:
                await db.execute(
                    text(
                        f"REVOKE ALL ON FUNCTION yoao_settings_v1.get_plugin_icon(text, text) FROM {role_name}"
                    )
                )
                await db.execute(
                    text(f"REVOKE USAGE ON SCHEMA yoao_settings_v1 FROM {role_name}")
                )
                await db.execute(
                    text(f"REVOKE CONNECT ON DATABASE {database} FROM {role_name}")
                )
                await db.execute(text(f"DROP ROLE IF EXISTS {role_name}"))
                await db.commit()
    finally:
        await engine.dispose()
