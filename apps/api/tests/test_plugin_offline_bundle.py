from __future__ import annotations

import hashlib
import io
import tarfile
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.services.plugin_offline_bundle import (
    BundleWeightSpec,
    OfflineBundleError,
    build_manual_install_plan,
    build_offline_bundle_tar_gz,
    validate_bundle_relpath,
    verify_offline_bundle_tar_gz,
)


def test_manual_plan_shares_artifact_and_parameters_without_secrets():
    digest_img = f"ghcr.io/yoao-labs/rapidocr@sha256:{'a' * 64}"
    plan = build_manual_install_plan(
        plugin_id="rapidocr",
        image_ref=digest_img,
        device="cuda",
        target_arch="amd64",
        host_port=18108,
        container_port=8000,
    )
    assert plan["resolved_image"] == digest_img
    assert plan["contains_platform_secrets"] is False
    assert digest_img in plan["docker_command"]
    assert "18108:8000" in plan["docker_command"]
    assert "--gpus all" in plan["docker_command"]
    assert digest_img in plan["compose_yaml"]
    assert '"18108:8000"' in plan["compose_yaml"]
    assert "driver: nvidia" in plan["compose_yaml"]
    assert "--port 18108" in plan["uv_command"]
    assert "18108" in plan["next_step_hint"]


def test_offline_bundle_verifies_arch_missing_tampered_license_and_path_escapes():
    weight_bytes = b"redistributable-weights-v1"
    weight_sha = hashlib.sha256(weight_bytes).hexdigest()

    restricted = BundleWeightSpec(
        path="models/noncommercial.bin",
        license="NonCommercial-1.0",
        redistributable=False,
    )
    allowed = BundleWeightSpec(
        path="models/det.onnx",
        sha256=weight_sha,
        license="Apache-2.0",
        redistributable=True,
        content=weight_bytes,
    )

    with pytest.raises(OfflineBundleError, match="受许可限制"):
        build_offline_bundle_tar_gz(
            plugin_id="rapidocr",
            image_ref=f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}",
            device="cpu",
            target_arch="amd64",
            host_port=8005,
            weights=[allowed, restricted],
            acknowledge_restricted_weights=False,
        )

    archive_bytes, manifest = build_offline_bundle_tar_gz(
        plugin_id="rapidocr",
        image_ref=f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}",
        device="cpu",
        target_arch="amd64",
        host_port=8005,
        weights=[allowed, restricted],
        acknowledge_restricted_weights=True,
    )
    assert manifest["contains_platform_secrets"] is False
    assert len(manifest["restricted_weights"]) == 1
    assert any(f["path"] == "data/models/det.onnx" for f in manifest["included_files"])
    assert not any("noncommercial" in f["path"] for f in manifest["included_files"])

    verified = verify_offline_bundle_tar_gz(archive_bytes, expected_arch="amd64")
    assert verified["plugin_id"] == "rapidocr"

    with pytest.raises(OfflineBundleError, match="目标架构不匹配"):
        verify_offline_bundle_tar_gz(archive_bytes, expected_arch="arm64")

    def _mutate_tar(raw: bytes, mutator) -> bytes:
        out = io.BytesIO()
        with (
            tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as src,
            tarfile.open(fileobj=out, mode="w:gz") as dst,
        ):
            for member in src.getmembers():
                content = src.extractfile(member).read() if member.isfile() else b""
                action = mutator(member, content)
                if action is None:
                    continue
                new_member, new_content = action
                dst.addfile(new_member, io.BytesIO(new_content))
        return out.getvalue()

    missing_file_tar = _mutate_tar(
        archive_bytes,
        lambda m, c: None if m.name == "start-offline.sh" else (m, c),
    )
    with pytest.raises(OfflineBundleError, match="缺件"):
        verify_offline_bundle_tar_gz(missing_file_tar, expected_arch="amd64")

    def _tamper(m, c):
        if m.name == "docker-compose.yml":
            mutated = c + b"\n# tampered\n"
            m.size = len(mutated)
            return m, mutated
        return m, c

    tampered_tar = _mutate_tar(archive_bytes, _tamper)
    with pytest.raises(OfflineBundleError, match="篡改"):
        verify_offline_bundle_tar_gz(tampered_tar, expected_arch="amd64")

    symlink_buf = io.BytesIO()
    with tarfile.open(fileobj=symlink_buf, mode="w:gz") as tar:
        sym = tarfile.TarInfo(name="evil-link")
        sym.type = tarfile.SYMTYPE
        sym.linkname = "/etc/passwd"
        tar.addfile(sym)
    with pytest.raises(OfflineBundleError, match="符号链接"):
        verify_offline_bundle_tar_gz(symlink_buf.getvalue())

    for bad_path in ("../escape", "/etc/passwd", "a\\b", "foo/../bar"):
        with pytest.raises(OfflineBundleError):
            validate_bundle_relpath(bad_path)

    with pytest.raises(OfflineBundleError, match="敏感平台密钥"):
        build_offline_bundle_tar_gz(
            plugin_id="rapidocr",
            image_ref=f"ghcr.io/yoao-labs/rapidocr@sha256:{'b' * 64}",
            extra_files={"notes.txt": b"SECRET_KEY=super-secret-value"},
        )


@pytest.mark.asyncio
async def test_manual_plan_and_offline_bundle_http_routes(tmp_path, monkeypatch):
    from fastapi import FastAPI
    import httpx
    from app.api.v1.admin_plugin_deployments import router as deploy_router
    from app.config import settings
    from app.db.enums import UserRole
    from app.deps import get_current_user, get_db
    from app.services.identity_contracts import IdentityActorFacts

    monkeypatch.setattr(settings, "plugin_deploy_operations_dir", str(tmp_path / "q"))
    app = FastAPI()
    app.include_router(deploy_router, prefix="/api/v1")

    async def fake_db():
        yield SimpleNamespace()

    app.dependency_overrides[get_db] = fake_db
    app.dependency_overrides[get_current_user] = lambda: IdentityActorFacts(
        id=uuid4(),
        name="admin",
        email="admin@example.com",
        role=UserRole.SUPER_ADMIN,
        is_active=True,
    )

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        plan_resp = await client.post(
            "/api/v1/admin/plugin-deployments/manual-plan",
            json={
                "plugin_id": "rapidocr",
                "device": "cpu",
                "target_arch": "arm64",
                "host_port": 8009,
            },
        )
        assert plan_resp.status_code == 200
        plan_data = plan_resp.json()
        assert plan_data["target_arch"] == "arm64"
        assert "8009:8000" in plan_data["docker_command"]
        assert "--port 8009" in plan_data["uv_command"]

        bundle_resp = await client.post(
            "/api/v1/admin/plugin-deployments/offline-bundle",
            json={
                "plugin_id": "rapidocr",
                "device": "cpu",
                "target_arch": "arm64",
                "host_port": 8009,
            },
        )
        assert bundle_resp.status_code == 200
        assert bundle_resp.headers["content-type"] == "application/gzip"
        manifest = verify_offline_bundle_tar_gz(
            bundle_resp.content, expected_arch="arm64"
        )
        assert manifest["host_port"] == 8009
        assert manifest["contains_platform_secrets"] is False
