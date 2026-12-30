"""Comprehensive W1a unit and integration tests for stdio-only format adapters."""

from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import uuid
import zipfile
from typing import Any

import pytest
from pydantic import ValidationError

from app.modules.labeling.format_adapter_contract import (
    FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
    FormatAdapterManifestV1,
    MAX_STDIO_RECORD_BYTES,
)
from app.services.format_adapter_artifacts import (
    FormatAdapterArtifactError,
    commit_immutable_artifact,
    compute_directory_source_digest,
    official_format_adapter_source_dir,
)
from app.services.format_adapter_bundle_staging import (
    FormatAdapterBundleError,
    prune_expired_staged_bundles,
    stage_uploaded_format_adapter_bundle,
)
from app.services.mask_formats.dynamic_registry import resolve_format_adapter
from app.services.mask_formats.stdio_runner import (
    IsolationEnvironmentInfo,
    StdioFormatAdapterError,
    probe_isolation_environment,
    reset_isolation_probe_cache,
    run_stdio_parse_import,
    run_stdio_render_export,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
JS_CLI = (
    REPO_ROOT / "third-party" / "Plugin-SDK" / "packages" / "js" / "src" / "cli.mjs"
)
PY_SDK_SRC = REPO_ROOT / "third-party" / "Plugin-SDK" / "packages" / "python" / "src"


def _make_zip(files: dict[str, bytes | str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, content in files.items():
            raw = content.encode("utf-8") if isinstance(content, str) else content
            zf.writestr(name, raw)
    return buf.getvalue()


def _valid_manifest(
    *,
    plugin_id: str = "acme.format.demo",
    format_id: str = "acme-demo",
    version: str = "1.0.0",
    entrypoint: list[str] | None = None,
    protocol_version: str = FORMAT_ADAPTER_PROTOCOL_STDIO_V1,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    doc: dict[str, Any] = {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "format_adapter",
        "plugin_id": plugin_id,
        "version": version,
        "display_name": "ACME Demo Format",
        "description": "Stdio format adapter test fixture.",
        "publisher": "ACME",
        "license": "MIT",
        "protocol_version": protocol_version,
        "entrypoint": entrypoint or ["python3", "adapter.py"],
        "capabilities": ["import", "export"],
        "extension": {
            "format_id": format_id,
            "adapter_version": version,
            "manifest_version": "1",
            "media_types": ["image"],
            "import": {"accept": [".json"], "options": {}},
            "export": {"options": {}, "includes_media": False},
        },
    }
    if extra:
        doc.update(extra)
    return doc


_SIMPLE_PY_ADAPTER = """\
import json, os, pathlib, sys

meta = json.loads(sys.stdin.readline())
op = meta["operation"]
input_dir = pathlib.Path(os.environ["YOAO_FORMAT_INPUT_DIR"])

if op == "parse_import":
    for line in sys.stdin:
        if line.strip() and json.loads(line)["type"] == "end":
            break
    data = json.loads((input_dir / meta["input_handle"]).read_text(encoding="utf-8"))
    items = data if isinstance(data, list) else [data]
    for it in items:
        sys.stdout.write(json.dumps({"type": "item", "item": it}) + "\\n")
    sys.stdout.write(json.dumps({"type": "end", "summary": {"item_count": len(items)}}) + "\\n")
elif op == "render_export":
    count = 0
    for line in sys.stdin:
        if not line.strip():
            continue
        frame = json.loads(line)
        if frame["type"] == "end":
            break
        if frame["type"] == "task":
            t = frame["task"]
            stem = t["file_path"].rsplit("/", 1)[-1].rsplit(".", 1)[0]
            sys.stdout.write(json.dumps({
                "type": "file",
                "path": f"{stem}.json",
                "encoding": "utf-8",
                "content": json.dumps({"task": t["file_path"], "count": len(t["annotations"])}),
            }) + "\\n")
            count += 1
    sys.stdout.write(json.dumps({"type": "end", "summary": {"file_count": count}}) + "\\n")
"""


def _resolve_js_sdk_cmd() -> list[str] | None:
    if JS_CLI.is_file():
        return ["node", str(JS_CLI)]
    installed = shutil.which("yoao-plugin-sdk")
    return [installed] if installed else None


def _resolve_py_sdk_run() -> tuple[list[str], dict[str, str]] | None:
    if PY_SDK_SRC.is_dir():
        return (
            [sys.executable, "-m", "yoao_plugin_sdk.cli"],
            {**os.environ, "PYTHONPATH": str(PY_SDK_SRC)},
        )
    if importlib.util.find_spec("yoao_plugin_sdk") is not None:
        return ([sys.executable, "-m", "yoao_plugin_sdk.cli"], dict(os.environ))
    return None


def test_js_python_api_manifest_parity_and_legacy_protocol_rejection(tmp_path: Path):
    """JS SDK, Python SDK, and Core API accept identical stdio-v1 manifest and reject v1/v2."""
    valid = _valid_manifest()
    valid_path = tmp_path / "valid.json"
    valid_path.write_text(json.dumps(valid), encoding="utf-8")

    parsed = FormatAdapterManifestV1.model_validate(valid)
    assert parsed.protocol_version == FORMAT_ADAPTER_PROTOCOL_STDIO_V1
    assert parsed.resource is None

    js_cmd = _resolve_js_sdk_cmd()
    py_run = _resolve_py_sdk_run()

    if js_cmd is not None:
        js_ok = subprocess.run(
            [*js_cmd, "validate", str(valid_path)],
            capture_output=True,
            text=True,
            check=False,
        )
        assert js_ok.returncode == 0, js_ok.stdout + js_ok.stderr

    if py_run is not None:
        py_cmd, py_env = py_run
        py_ok = subprocess.run(
            [*py_cmd, "validate", str(valid_path)],
            capture_output=True,
            text=True,
            env=py_env,
            check=False,
        )
        assert py_ok.returncode == 0, py_ok.stdout + py_ok.stderr

    invalid_cases = [
        _valid_manifest(protocol_version="yoao-format-adapter/v1"),
        _valid_manifest(protocol_version="yoao-format-adapter/v2"),
        {
            **_valid_manifest(),
            "extension": {
                **_valid_manifest()["extension"],
                "allowed_egress_hosts": ["example.com"],
            },
        },
        _valid_manifest(extra={"artifact": "ghcr.io/acme/fmt@sha256:" + "a" * 64}),
    ]
    for idx, bad in enumerate(invalid_cases):
        with pytest.raises(ValidationError):
            FormatAdapterManifestV1.model_validate(bad)
        bad_path = tmp_path / f"bad_{idx}.json"
        bad_path.write_text(json.dumps(bad), encoding="utf-8")
        if js_cmd is not None:
            js_bad = subprocess.run(
                [*js_cmd, "validate", str(bad_path)],
                capture_output=True,
                text=True,
                check=False,
            )
            assert js_bad.returncode != 0, f"JS SDK unexpectedly accepted case {idx}"
        if py_run is not None:
            py_cmd, py_env = py_run
            py_bad = subprocess.run(
                [*py_cmd, "validate", str(bad_path)],
                capture_output=True,
                text=True,
                env=py_env,
                check=False,
            )
            assert py_bad.returncode != 0, (
                f"Python SDK unexpectedly accepted case {idx}"
            )


def test_bundle_staging_rejects_traversal_symlinks_and_legacy_protocols(tmp_path: Path):
    traversal_zip = _make_zip(
        {"../escape.txt": "boom", "manifest.json": json.dumps(_valid_manifest())}
    )
    with pytest.raises(FormatAdapterBundleError) as exc_trav:
        stage_uploaded_format_adapter_bundle(
            filename="bad.zip",
            archive_bytes=traversal_zip,
            uploaded_by_id="u1",
            base_dir=tmp_path,
        )
    assert exc_trav.value.error_code == "bundle_path_traversal"

    v2_zip = _make_zip(
        {
            "manifest.json": json.dumps(
                _valid_manifest(protocol_version="yoao-format-adapter/v2")
            )
        }
    )
    with pytest.raises(FormatAdapterBundleError):
        stage_uploaded_format_adapter_bundle(
            filename="v2.zip",
            archive_bytes=v2_zip,
            uploaded_by_id="u1",
            base_dir=tmp_path,
        )

    good_zip = _make_zip(
        {
            "manifest.json": json.dumps(_valid_manifest()),
            "adapter.py": _SIMPLE_PY_ADAPTER,
        }
    )
    staged = stage_uploaded_format_adapter_bundle(
        filename="good.zip",
        archive_bytes=good_zip,
        uploaded_by_id="u1",
        base_dir=tmp_path,
    )
    assert staged.protocol_version == FORMAT_ADAPTER_PROTOCOL_STDIO_V1
    assert "protocol:stdio-v1" in staged.permissions
    assert "network:none" in staged.permissions
    assert "container:read-only-rootfs" not in staged.permissions
    assert not any(p.startswith("egress:") for p in staged.permissions)


def _commit_test_adapter(
    tmp_path: Path, artifacts_dir: Path, script: str, name: str
) -> tuple[str, str, str]:
    src = tmp_path / f"src_{name}"
    src.mkdir()
    (src / "adapter.py").write_text(script, encoding="utf-8")
    digest = compute_directory_source_digest(src)
    inst_id = str(uuid.uuid4())
    rel, _ = commit_immutable_artifact(
        src, installation_id=inst_id, expected_digest=digest, base_dir=artifacts_dir
    )
    return inst_id, rel, digest


@pytest.mark.asyncio
async def test_stdio_runner_rejects_oversized_record_truncation_and_path_traversal(
    tmp_path: Path, monkeypatch, official_stdio_test_sandbox
):
    artifacts_dir = tmp_path / "artifacts"
    artifacts_dir.mkdir()
    monkeypatch.setenv("FORMAT_ADAPTER_ARTIFACTS_DIR", str(artifacts_dir))

    inst_id, rel, digest = _commit_test_adapter(
        tmp_path,
        artifacts_dir,
        f'import json, sys\nsys.stdin.readline()\nsys.stdout.write(json.dumps({{"type":"item","item":{{"media_path":"a.jpg","annotations":[],"pad":"x"*{MAX_STDIO_RECORD_BYTES + 1024}}}}}) + "\\n")\n',
        "oversized",
    )
    sample_in = tmp_path / "in.json"
    sample_in.write_text("{}", encoding="utf-8")
    with pytest.raises(StdioFormatAdapterError) as exc_over:
        await run_stdio_parse_import(
            source_tier="official",
            installation_id=inst_id,
            artifact_path=rel,
            artifact_sha256=digest,
            entrypoint=["python3", "adapter.py"],
            format_id="oversized-fmt",
            media_type="image",
            staged_local_path=sample_in,
            staged_sha256="a" * 64,
            mapping={},
            options={},
            artifacts_base_dir=artifacts_dir,
        )
    assert exc_over.value.error_code == "format_adapter_budget_exceeded"

    inst_trunc, rel_trunc, dig_trunc = _commit_test_adapter(
        tmp_path,
        artifacts_dir,
        "import json, sys\nsys.stdin.readline()\n"
        'sys.stdout.write(json.dumps({"type":"file","path":"partial.json","encoding":"utf-8","content":"{}"}) + "\\n")\n',
        "truncated",
    )
    with pytest.raises(StdioFormatAdapterError) as exc_trunc:
        await run_stdio_render_export(
            source_tier="official",
            installation_id=inst_trunc,
            artifact_path=rel_trunc,
            artifact_sha256=dig_trunc,
            entrypoint=["python3", "adapter.py"],
            format_id="trunc-fmt",
            media_type="image",
            options={},
            tasks=[],
            artifacts_base_dir=artifacts_dir,
        )
    assert exc_trunc.value.error_code == "format_adapter_protocol_error"

    inst_trav, rel_trav, dig_trav = _commit_test_adapter(
        tmp_path,
        artifacts_dir,
        "import json, sys\nsys.stdin.readline()\n"
        'sys.stdout.write(json.dumps({"type":"file","path":"../escape.json","encoding":"utf-8","content":"{}"}) + "\\n")\n'
        'sys.stdout.write(json.dumps({"type":"end"}) + "\\n")\n',
        "traversal",
    )
    with pytest.raises(StdioFormatAdapterError) as exc_path:
        await run_stdio_render_export(
            source_tier="official",
            installation_id=inst_trav,
            artifact_path=rel_trav,
            artifact_sha256=dig_trav,
            entrypoint=["python3", "adapter.py"],
            format_id="trav-fmt",
            media_type="image",
            options={},
            tasks=[],
            artifacts_base_dir=artifacts_dir,
        )
    assert exc_path.value.error_code == "format_adapter_protocol_error"


@pytest.mark.asyncio
@pytest.mark.parametrize("source_tier", ["official", "third_party"])
async def test_stdio_runner_isolation_fails_closed_without_sandbox(
    tmp_path: Path, monkeypatch, source_tier
):
    artifacts_dir = tmp_path / "artifacts"
    artifacts_dir.mkdir()
    monkeypatch.setenv("FORMAT_ADAPTER_ARTIFACTS_DIR", str(artifacts_dir))

    inst_id, rel, digest = _commit_test_adapter(
        tmp_path, artifacts_dir, _SIMPLE_PY_ADAPTER, f"iso_{source_tier}"
    )
    sample_in = tmp_path / "in.json"
    sample_in.write_text("{}", encoding="utf-8")

    monkeypatch.setattr(
        "app.services.mask_formats.stdio_runner._probe_unshare_net", lambda: False
    )
    monkeypatch.setenv("YOAO_FORMAT_ADAPTER_DISABLE_BWRAP", "1")
    monkeypatch.setenv("YOAO_FORMAT_ADAPTER_DISABLE_MACOS_SANDBOX", "1")
    monkeypatch.setenv("YOAO_FORMAT_ADAPTER_DISABLE_WINDOWS_APPCONTAINER", "1")
    monkeypatch.setenv("YOAO_FORMAT_ADAPTER_DISABLE_RUNNER", "1")
    reset_isolation_probe_cache()
    try:
        info = probe_isolation_environment()
        assert info.official_backend == "unavailable"
        assert info.official_network_isolated is False
        assert info.third_party_available is False
        assert info.third_party_backend == "unavailable"
        with pytest.raises(StdioFormatAdapterError) as exc_iso:
            await run_stdio_parse_import(
                source_tier=source_tier,
                installation_id=inst_id,
                artifact_path=rel,
                artifact_sha256=digest,
                entrypoint=["python3", "adapter.py"],
                format_id="iso-fmt",
                media_type="image",
                staged_local_path=sample_in,
                staged_sha256="a" * 64,
                mapping={},
                options={},
                artifacts_base_dir=artifacts_dir,
            )
        assert exc_iso.value.error_code == "format_adapter_isolation_unavailable"
        assert exc_iso.value.status_code == 503
    finally:
        monkeypatch.delenv("YOAO_FORMAT_ADAPTER_DISABLE_BWRAP", raising=False)
        monkeypatch.delenv("YOAO_FORMAT_ADAPTER_DISABLE_MACOS_SANDBOX", raising=False)
        monkeypatch.delenv(
            "YOAO_FORMAT_ADAPTER_DISABLE_WINDOWS_APPCONTAINER", raising=False
        )
        monkeypatch.delenv("YOAO_FORMAT_ADAPTER_DISABLE_RUNNER", raising=False)
        reset_isolation_probe_cache()


@pytest.mark.asyncio
async def test_stdio_runner_third_party_executes_inside_bwrap_when_available(
    tmp_path: Path, monkeypatch
):
    info_live = probe_isolation_environment()
    if not (
        info_live.third_party_available
        and info_live.third_party_backend
        in {
            "third_party_bwrap",
            "third_party_macos_sandbox",
            "third_party_windows_appcontainer",
        }
    ):
        pytest.skip(
            "host does not provide working local sandbox (bwrap, macOS Seatbelt, or Windows AppContainer)"
        )

    artifacts_dir = tmp_path / "artifacts"
    artifacts_dir.mkdir()
    monkeypatch.setenv("FORMAT_ADAPTER_ARTIFACTS_DIR", str(artifacts_dir))

    inst_tp, rel_tp, dig_tp = _commit_test_adapter(
        tmp_path, artifacts_dir, _SIMPLE_PY_ADAPTER, "third_party_bwrap"
    )
    sample_item = {
        "media_path": "img_0.jpg",
        "width": 100,
        "height": 100,
        "annotations": [
            {
                "class_name": "cat",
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
        "mask_objects": {},
        "losses": [],
        "warnings": [],
    }
    sample_in = tmp_path / "in.json"
    sample_in.write_text(json.dumps([sample_item]), encoding="utf-8")
    parsed_items = await run_stdio_parse_import(
        source_tier="third_party",
        installation_id=inst_tp,
        artifact_path=rel_tp,
        artifact_sha256=dig_tp,
        entrypoint=["python3", "adapter.py"],
        format_id="tp-fmt",
        media_type="image",
        staged_local_path=sample_in,
        staged_sha256=hashlib.sha256(sample_in.read_bytes()).hexdigest(),
        mapping={},
        options={},
        artifacts_base_dir=artifacts_dir,
    )
    assert len(parsed_items) == 1
    assert parsed_items[0].media_path == "img_0.jpg"


@pytest.mark.asyncio
async def test_stdio_runner_rejects_tampered_artifact(tmp_path: Path, monkeypatch):
    artifacts_dir = tmp_path / "artifacts"
    artifacts_dir.mkdir()
    monkeypatch.setenv("FORMAT_ADAPTER_ARTIFACTS_DIR", str(artifacts_dir))

    inst_id, rel, digest = _commit_test_adapter(
        tmp_path, artifacts_dir, _SIMPLE_PY_ADAPTER, "tampered"
    )
    sample_in = tmp_path / "in.json"
    sample_in.write_text("{}", encoding="utf-8")
    tampered_file = artifacts_dir / rel / "adapter.py"
    os.chmod(tampered_file.parent, 0o700)
    os.chmod(tampered_file, 0o600)
    tampered_file.write_text("print('tampered')\n", encoding="utf-8")
    with pytest.raises(StdioFormatAdapterError) as exc_tamper:
        await run_stdio_parse_import(
            source_tier="official",
            installation_id=inst_id,
            artifact_path=rel,
            artifact_sha256=digest,
            entrypoint=["python3", "adapter.py"],
            format_id="tampered-fmt",
            media_type="image",
            staged_local_path=sample_in,
            staged_sha256="a" * 64,
            mapping={},
            options={},
            artifacts_base_dir=artifacts_dir,
        )
    assert exc_tamper.value.error_code == "format_adapter_artifact_tampered"


@pytest.mark.asyncio
async def test_api_official_labelme_one_click_and_third_party_upload_drift_and_ttl(
    db_session, super_admin, httpx_client, tmp_path: Path, monkeypatch
):
    _, token = super_admin
    headers = {"Authorization": f"Bearer {token}"}
    from yoao.contracts.inference import os_primitives

    ops_dir = tmp_path / "ops"
    os_primitives.ensure_private_state_dir(ops_dir)
    monkeypatch.setenv("PLUGIN_DEPLOY_OPERATIONS_DIR", str(ops_dir))
    monkeypatch.setenv("FORMAT_ADAPTER_ARTIFACTS_DIR", str(ops_dir / "artifacts"))
    from app.config import settings as _app_settings

    monkeypatch.setattr(_app_settings, "plugin_deploy_operations_dir", str(ops_dir))

    assert (
        await httpx_client.post(
            "/api/v1/admin/format-adapters/connect/inspect",
            json={"address": "http://127.0.0.1:8092"},
            headers=headers,
        )
    ).status_code in {404, 405}
    assert (
        await httpx_client.post(
            "/api/v1/admin/format-adapters",
            json={"endpoint_url": "http://127.0.0.1:8092"},
            headers=headers,
        )
    ).status_code in {404, 405}
    assert (
        await httpx_client.post(
            "/api/v1/admin/format-adapters/labelme-json/probe",
            headers=headers,
        )
    ).status_code in {404, 405}

    bad_allowlist = await httpx_client.put(
        "/api/v1/settings/plugins/allowlists",
        json={"allowlists": {"format_adapter_host_allowlist": ["10.0.0.1"]}},
        headers=headers,
    )
    assert bad_allowlist.status_code in {404, 405}
    plugin_settings = await httpx_client.get(
        "/api/v1/settings/plugins", headers=headers
    )
    assert plugin_settings.status_code == 200, plugin_settings.text
    settings_body = plugin_settings.json()
    assert "allowlists" not in settings_body
    assert "format_adapter_host_allowlist" not in json.dumps(settings_body)

    try:
        src_labelme = official_format_adapter_source_dir("yoao.format.labelme-json")
    except FormatAdapterArtifactError:
        official_root = tmp_path / "official-format-adapters"
        labelme_dir = official_root / "labelme-json"
        labelme_dir.mkdir(parents=True)
        (labelme_dir / "manifest.json").write_text(
            json.dumps(
                _valid_manifest(
                    plugin_id="yoao.format.labelme-json",
                    format_id="labelme-json",
                )
            ),
            encoding="utf-8",
        )
        (labelme_dir / "adapter.py").write_text(_SIMPLE_PY_ADAPTER, encoding="utf-8")
        monkeypatch.setenv("YOAO_OFFICIAL_FORMAT_ADAPTERS_DIR", str(official_root))
        src_labelme = official_format_adapter_source_dir("yoao.format.labelme-json")
    assert (src_labelme / "manifest.json").is_file()
    res_official = await httpx_client.post(
        "/api/v1/admin/format-adapters/official/yoao.format.labelme-json/enable",
        headers=headers,
    )
    assert res_official.status_code == 200, res_official.text
    rec = res_official.json()
    assert rec["format_id"] == "labelme-json"
    assert rec["source_tier"] == "official"
    assert rec["status"] == "active"
    assert rec["protocol_version"] == FORMAT_ADAPTER_PROTOCOL_STDIO_V1
    assert rec["artifact_sha256"].startswith("sha256:")
    assert "endpoint_url" not in rec
    assert "auth_method" not in rec

    fid = f"tp-demo-{uuid.uuid4().hex[:6]}"
    bundle_zip = _make_zip(
        {
            "manifest.json": json.dumps(
                _valid_manifest(plugin_id=f"acme.{fid}", format_id=fid)
            ),
            "adapter.py": _SIMPLE_PY_ADAPTER,
        }
    )
    up_res = await httpx_client.post(
        "/api/v1/admin/format-adapters/bundles/upload",
        files={"file": ("demo.zip", bundle_zip, "application/zip")},
        headers=headers,
    )
    assert up_res.status_code == 200, up_res.text
    staged = up_res.json()
    assert staged["format_id"] == fid

    monkeypatch.setattr(
        "app.api.v1.format_adapter_plugins.probe_isolation_environment",
        lambda: IsolationEnvironmentInfo(
            official_backend="unavailable",
            official_network_isolated=False,
            third_party_backend="unavailable"
            if staged["isolation_available"]
            else "third_party_bwrap",
            third_party_available=not staged["isolation_available"],
            third_party_unavailable_reason="drifted",
        ),
    )
    drift_res = await httpx_client.post(
        "/api/v1/admin/format-adapters/bundles/install",
        json={
            "bundle_id": staged["bundle_id"],
            "confirmation_digest": staged["confirmation_digest"],
        },
        headers=headers,
    )
    assert drift_res.status_code == 409
    assert drift_res.json()["detail"]["error_code"] == "bundle_permissions_drifted"

    monkeypatch.setattr(
        "app.api.v1.format_adapter_plugins.probe_isolation_environment",
        probe_isolation_environment,
    )
    inst_res = await httpx_client.post(
        "/api/v1/admin/format-adapters/bundles/install",
        json={
            "bundle_id": staged["bundle_id"],
            "confirmation_digest": staged["confirmation_digest"],
            "idempotency_key": f"idem-{fid}",
        },
        headers=headers,
    )
    assert inst_res.status_code == 201, inst_res.text
    installed = inst_res.json()
    assert installed["source_tier"] == "third_party"
    assert installed["status"] == "active"

    prune_expired_staged_bundles(ops_dir)
    assert not (ops_dir / "format-adapter-bundles" / staged["bundle_id"]).exists()
    adapter = await resolve_format_adapter(db_session, fid)
    assert adapter.descriptor.runtime == "stdio"
    assert adapter.execution_identity().artifact_sha256 == installed["artifact_sha256"]

    up_res2 = await httpx_client.post(
        "/api/v1/admin/format-adapters/bundles/upload",
        files={
            "file": (
                "demo2.zip",
                _make_zip(
                    {
                        "manifest.json": json.dumps(
                            _valid_manifest(plugin_id=f"acme.{fid}", format_id=fid)
                        ),
                        "adapter.py": _SIMPLE_PY_ADAPTER + "\n# swapped\n",
                    }
                ),
                "application/zip",
            )
        },
        headers=headers,
    )
    assert up_res2.status_code == 200
    staged2 = up_res2.json()
    swap_res = await httpx_client.post(
        "/api/v1/admin/format-adapters/bundles/install",
        json={
            "bundle_id": staged2["bundle_id"],
            "confirmation_digest": staged2["confirmation_digest"],
            "replace_existing": True,
            "expected_installation_id": installed["installation_id"],
            "expected_revision": installed["revision"],
        },
        headers=headers,
    )
    assert swap_res.status_code == 201, swap_res.text
    swapped = swap_res.json()
    assert swapped["installation_id"] != installed["installation_id"]
    assert swapped["revision"] == installed["revision"] + 1
    assert swapped["artifact_sha256"] != installed["artifact_sha256"]


@pytest.mark.asyncio
async def test_host_runner_delegation_stages_files_in_shared_operations_dir(
    tmp_path: Path, monkeypatch
):
    import time
    from app.config import settings
    from app.services.mask_formats.stdio_runner import _run_via_host_runner
    from app.services.plugin_deploy_operations import PluginDeployJobStore

    from yoao.contracts.inference import os_primitives

    ops_dir = tmp_path / "ops"
    os_primitives.ensure_private_state_dir(ops_dir)
    monkeypatch.setattr(settings, "plugin_deploy_operations_dir", str(ops_dir))
    monkeypatch.setenv("PLUGIN_DEPLOY_OPERATIONS_DIR", str(ops_dir))

    store = PluginDeployJobStore(ops_dir)
    store.record_node_heartbeat(
        {
            "deployment": "host-docker",
            "runner_id": "runner-fa",
            "timestamp": time.time(),
            "endpoint_host": "127.0.0.1",
            "docker_available": True,
            "docker_network": "yoao-plugins",
            "allowed_image_hosts": ["ghcr.io"],
            "allowed_ports": [18100],
            "occupied_ports": [],
            "available_gpus": [],
            "owned_installations": [],
            "ssh_targets": [],
            "catalog_images": [],
            "execution_modes": ["container"],
        }
    )

    private_tmp = tmp_path / "api-private-tmp"
    input_dir = private_tmp / "input"
    output_dir = private_tmp / "output"
    input_dir.mkdir(parents=True)
    output_dir.mkdir(parents=True)
    (input_dir / "input.json").write_text('{"ok": true}', encoding="utf-8")

    observed_payload: dict[str, object] = {}

    async def _fake_runner():
        for _ in range(100):
            job = store.claim_next_job(deployment="host-docker", runner_id="runner-fa")
            if job is not None:
                payload = job["payload"]
                observed_payload.update(payload)
                run_root = ops_dir / str(payload["run_dir"])
                assert (run_root / "input" / "input.json").read_text(
                    encoding="utf-8"
                ) == '{"ok": true}'
                assert (run_root / "runner_stdin.ndjson").is_file()
                (run_root / "output" / "exported.json").write_text(
                    "{}", encoding="utf-8"
                )
                (run_root / "runner_stdout.ndjson").write_text(
                    '{"type":"end","summary":{"file_count":1,"media_ref_count":0}}\n',
                    encoding="utf-8",
                )
                store.append_progress(
                    job_id=job["id"],
                    deployment="host-docker",
                    runner_id="runner-fa",
                    status="succeeded",
                    message="format adapter finished",
                    result={"exit_code": 0},
                )
                return
            await asyncio.sleep(0.02)
        raise AssertionError("runner job was never published")

    runner_task = asyncio.create_task(_fake_runner())
    stdout_path = await _run_via_host_runner(
        deployment="host-docker",
        runner_id="runner-fa",
        installation_id=str(uuid.uuid4()),
        artifact_path="acme.demo/sha256-test",
        artifact_sha256="sha256:" + "a" * 64,
        entrypoint=["python3", "adapter.py"],
        operation="render_export",
        input_dir=input_dir,
        output_dir=output_dir,
        stdin_lines=['{"type":"end"}\n'],
        timeout_seconds=10.0,
    )
    await runner_task

    assert "run_dir" in observed_payload
    assert str(observed_payload["run_dir"]).startswith("format-adapter-runs/")
    assert "input_dir" not in observed_payload
    assert "stdin_path" not in observed_payload
    assert stdout_path.is_file()
    assert (output_dir / "exported.json").read_text(encoding="utf-8") == "{}"
    assert not (ops_dir / str(observed_payload["run_dir"])).exists()


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Seatbelt enforcement test")
@pytest.mark.asyncio
async def test_stdio_runner_macos_seatbelt_blocks_secrets_and_network(
    tmp_path: Path, monkeypatch
):
    artifacts_dir = tmp_path / "artifacts"
    artifacts_dir.mkdir()
    monkeypatch.setenv("FORMAT_ADAPTER_ARTIFACTS_DIR", str(artifacts_dir))
    secret_file = tmp_path / "host_master.key"
    secret_file.write_text("TOP-SECRET-HOST-KEY", encoding="utf-8")

    probe_adapter = f"""\
import errno, json, os, pathlib, socket, sys

meta = json.loads(sys.stdin.readline())
for line in sys.stdin:
    if line.strip() and json.loads(line)["type"] == "end":
        break

try:
    pathlib.Path({str(secret_file.resolve())!r}).read_text(encoding="utf-8")
    raise SystemExit("SECRET_LEAKED")
except PermissionError:
    pass

# Offline EPERM check on loopback bind & connect (network="none")
for fn in (
    lambda s: s.bind(("127.0.0.1", 0)),
    lambda s: s.connect(("127.0.0.1", 1)),
):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        fn(s)
        raise SystemExit("NETWORK_LEAKED")
    except PermissionError as exc:
        if exc.errno != errno.EPERM:
            raise SystemExit(f"UNEXPECTED_ERRNO:{{exc.errno}}")
    finally:
        s.close()

# External host process signaling must be blocked
try:
    os.kill(os.getppid(), 0)
    raise SystemExit("SIGNAL_LEAKED")
except PermissionError as exc:
    if exc.errno != errno.EPERM:
        raise SystemExit(f"SIGNAL_ERRNO:{{exc.errno}}")

# /dev/ttys000 must not be readable
if os.path.exists("/dev/ttys000"):
    try:
        fd = os.open("/dev/ttys000", os.O_RDONLY | os.O_NONBLOCK)
        os.close(fd)
        raise SystemExit("TTYS_LEAKED")
    except PermissionError:
        pass

# /opt/homebrew/var (databases) must not be readable
if os.path.isdir("/opt/homebrew/var"):
    try:
        os.listdir("/opt/homebrew/var")
        raise SystemExit("HOMEBREW_VAR_LEAKED")
    except PermissionError:
        pass

sys.stdout.write(json.dumps({{"type": "end", "summary": {{"item_count": 0}}}}) + "\\n")
"""
    inst_id, rel, digest = _commit_test_adapter(
        tmp_path, artifacts_dir, probe_adapter, "macos_sbx_adversarial"
    )
    sample_in = tmp_path / "in.json"
    sample_in.write_text("[]", encoding="utf-8")

    reset_isolation_probe_cache()
    items = await run_stdio_parse_import(
        source_tier="third_party",
        installation_id=inst_id,
        artifact_path=rel,
        artifact_sha256=digest,
        entrypoint=["python3", "adapter.py"],
        format_id="macos-sbx-fmt",
        media_type="image",
        staged_local_path=sample_in,
        staged_sha256=hashlib.sha256(sample_in.read_bytes()).hexdigest(),
        mapping={},
        options={},
        artifacts_base_dir=artifacts_dir,
    )
    assert items == []


@pytest.mark.skipif(
    sys.platform != "win32", reason="Windows AppContainer enforcement test"
)
@pytest.mark.asyncio
async def test_stdio_runner_windows_appcontainer_blocks_secrets_writes_and_network(
    tmp_path: Path, monkeypatch
):
    import socket as _socket

    artifacts_dir = tmp_path / "artifacts"
    artifacts_dir.mkdir()
    monkeypatch.setenv("FORMAT_ADAPTER_ARTIFACTS_DIR", str(artifacts_dir))
    secret_file = tmp_path / "host_master.key"
    secret_file.write_text("TOP-SECRET-WINDOWS-KEY", encoding="utf-8")

    import threading as _threading

    listener = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    listener.settimeout(0.05)
    host_port = listener.getsockname()[1]
    stop_accept = _threading.Event()
    saw_host_hit = False

    def _accept_loop() -> None:
        nonlocal saw_host_hit
        while not stop_accept.is_set():
            try:
                conn, _ = listener.accept()
                conn.close()
                saw_host_hit = True
                return
            except TimeoutError:
                continue
            except OSError:
                return

    bg = _threading.Thread(target=_accept_loop, daemon=True)
    bg.start()

    probe_adapter = f"""\
import json, os, pathlib, socket, sys

meta = json.loads(sys.stdin.readline())
for line in sys.stdin:
    if line.strip() and json.loads(line)["type"] == "end":
        break

# 1. Host sibling secret must be blocked (Access Denied)
try:
    pathlib.Path({str(secret_file.resolve())!r}).read_text(encoding="utf-8")
    raise SystemExit("SECRET_LEAKED")
except PermissionError:
    pass

# 2. Read-only input dir must reject writes
input_dir = pathlib.Path(os.environ["YOAO_FORMAT_INPUT_DIR"])
try:
    (input_dir / "tamper.txt").write_text("x", encoding="utf-8")
    raise SystemExit("RO_INPUT_WRITABLE")
except PermissionError:
    pass

# 3. Loopback connect to real host listener must be blocked (WSAEACCES 10013 or WFP silent drop TimeoutError/10060)
s_lo = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s_lo.settimeout(0.8)
try:
    s_lo.connect(("127.0.0.1", {host_port}))
    raise SystemExit("LOOPBACK_LEAKED")
except TimeoutError:
    pass
except OSError as exc:
    if getattr(exc, "winerror", None) not in (10013, 10060):
        raise SystemExit(f"UNEXPECTED_LO_ERR:{{exc!r}}")
finally:
    s_lo.close()

# 4. External connect must fail immediately with WSAEACCES (10013) due to zero AppContainer capabilities
s_ext = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s_ext.settimeout(1.0)
try:
    s_ext.connect(("1.1.1.1", 80))
    raise SystemExit("EXTERNAL_LEAKED")
except OSError as exc:
    if getattr(exc, "winerror", None) != 10013:
        raise SystemExit(f"UNEXPECTED_EXT_ERR:{{exc!r}}")
finally:
    s_ext.close()

sys.stdout.write(json.dumps({{"type": "end", "summary": {{"item_count": 0}}}}) + "\\n")
"""
    try:
        inst_id, rel, digest = _commit_test_adapter(
            tmp_path, artifacts_dir, probe_adapter, "win_appcontainer_adversarial"
        )
        sample_in = tmp_path / "in.json"
        sample_in.write_text("[]", encoding="utf-8")

        reset_isolation_probe_cache()
        info = probe_isolation_environment()
        assert info.official_backend == "official_windows_appcontainer"
        assert info.third_party_backend == "third_party_windows_appcontainer"
        assert info.official_network_isolated is True
        assert info.third_party_available is True

        items = await run_stdio_parse_import(
            source_tier="third_party",
            installation_id=inst_id,
            artifact_path=rel,
            artifact_sha256=digest,
            entrypoint=["python3", "adapter.py"],
            format_id="win-ac-fmt",
            media_type="image",
            staged_local_path=sample_in,
            staged_sha256=hashlib.sha256(sample_in.read_bytes()).hexdigest(),
            mapping={},
            options={},
            artifacts_base_dir=artifacts_dir,
        )
        assert items == []
        assert saw_host_hit is False
    finally:
        stop_accept.set()
        bg.join(timeout=2.0)
        listener.close()


@pytest.mark.asyncio
async def test_official_format_adapter_remote_repo_fetch_and_bwrap_container_fallback(
    tmp_path: Path, monkeypatch
):
    import tarfile

    from app.services import format_adapter_artifacts as fa_artifacts
    from app.services import plugin_catalog_sync as catalog_sync
    from app.services.mask_formats import stdio_runner

    archive_buf = io.BytesIO()
    manifest_bytes = json.dumps(
        _valid_manifest(
            plugin_id="yoao.format.labelme-json",
            format_id="labelme-json",
            entrypoint=["node", "src/main.mjs"],
        )
    ).encode("utf-8")
    with tarfile.open(fileobj=archive_buf, mode="w:gz") as tf:
        for rel_path, content in (
            (
                "YOAO-Plugins-main/plugins/format-adapter/labelme-json/manifest.json",
                manifest_bytes,
            ),
            (
                "YOAO-Plugins-main/plugins/format-adapter/labelme-json/src/main.mjs",
                b"console.log('ok');\n",
            ),
            (
                "YOAO-Plugins-main/plugins/format-adapter/labelme-json/test/unit.test.mjs",
                b"// skipped\n",
            ),
        ):
            info = tarfile.TarInfo(name=rel_path)
            info.size = len(content)
            info.mode = 0o644
            tf.addfile(info, io.BytesIO(content))
    archive_bytes = archive_buf.getvalue()

    monkeypatch.setattr(
        fa_artifacts, "_find_local_official_format_adapter_dir", lambda _slug: None
    )
    orig_download = catalog_sync.download_official_format_adapter_tree

    async def fake_download(**kwargs):
        return await orig_download(**kwargs, archive_bytes=archive_bytes)

    monkeypatch.setattr(
        catalog_sync, "download_official_format_adapter_tree", fake_download
    )

    async with fa_artifacts.acquire_official_format_adapter_source(
        "yoao.format.labelme-json"
    ) as (staged_dir, origin):
        assert origin["kind"] == "official_catalog"
        assert origin["source"] == "remote"
        assert origin["repo_path"] == "plugins/format-adapter/labelme-json"
        assert (staged_dir / "manifest.json").is_file()
        assert (staged_dir / "src" / "main.mjs").is_file()
        assert not (staged_dir / "test").exists()
        parsed, _, _ = fa_artifacts.load_and_validate_package_manifest(staged_dir)
        assert parsed.plugin_id == "yoao.format.labelme-json"

    ro_root = tmp_path / "ro-artifacts"
    ro_root.mkdir()
    assert fa_artifacts.format_adapter_artifacts_root(ro_root) == ro_root.resolve()

    reset_isolation_probe_cache()
    seen_cmds: list[list[str]] = []

    def fake_run(cmd, **_kwargs):
        seen_cmds.append(list(cmd))
        rc = 1 if "--proc" in cmd else 0
        return subprocess.CompletedProcess(cmd, rc, b"", b"")

    monkeypatch.setattr(
        stdio_runner.shutil,
        "which",
        lambda name: "/usr/bin/bwrap" if name == "bwrap" else shutil.which(name),
    )
    monkeypatch.setattr(stdio_runner.subprocess, "run", fake_run)
    try:
        assert stdio_runner._probe_bwrap() is True
        assert len(seen_cmds) == 2
        assert "--proc" in seen_cmds[0]
        assert "--proc" not in seen_cmds[1]
        assert "--unshare-all" in seen_cmds[1]
        assert "--ro-bind" in seen_cmds[1]
        if Path("/etc/ld.so.cache").is_file():
            assert "/etc/ld.so.cache" in seen_cmds[1]

        followup = stdio_runner._bwrap_base_args(
            package_dir=tmp_path,
            input_dir=tmp_path,
            output_dir=tmp_path,
            resolved_exe=Path(os.path.realpath(sys.executable)),
        )
        assert "--proc" not in followup
        assert "--unshare-all" in followup
    finally:
        reset_isolation_probe_cache()
