"""Pure-frontend workbench plugin bundle verification, lifecycle and script authorization."""

from __future__ import annotations

import hashlib
import io
import json
import tarfile
from types import SimpleNamespace
import uuid
import zipfile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import FastAPI, HTTPException
import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker
from yoao.contracts.plugin import (
    compute_ed25519_key_fingerprint,
    encode_ed25519_public_key_b64u,
    sign_plugin_manifest,
)

from app.api.v1.workbench_plugins import router
from app.config import settings
from app.db.models.audit_log import AuditLog
from app.deps import get_current_user, get_db
from app.services.identity_contracts import IdentityActorFacts
from app.services.plugin_bundle_verifier import verify_workbench_plugin_bundle
from app.services.workbench_plugin_service import (
    WorkbenchPluginStore,
    compute_workbench_update_preflight,
    install_workbench_bundle,
    load_authorized_workbench_script,
    rollback_workbench_plugin,
    update_workbench_bundle,
)
from tests.factory import create_project, create_user

DEFAULT_SCRIPT = b"self.addEventListener('message', () => {});"


@pytest.fixture(autouse=True)
def _independent_plugin_policy(monkeypatch):
    monkeypatch.setattr(settings, "plugin_allow_unverified_third_party", True)
    monkeypatch.setattr(settings, "plugin_trusted_publisher_keys_json", "")
    monkeypatch.setattr(settings, "plugin_revoked_key_fingerprints", "")
    monkeypatch.setattr(settings, "plugin_sandbox_web_enabled", True)


def _make_manifest(
    *,
    plugin_id: str = "demo.text-lens",
    version: str = "1.0.0",
    publisher: str = "community-dev",
    script_bytes: bytes = DEFAULT_SCRIPT,
    attributes: list[str] | None = None,
    allowed_actions: list[str] | None = None,
    targets: list[str] | None = None,
) -> dict:
    actions = allowed_actions if allowed_actions is not None else ["focus_annotation"]
    caps = ["summary.read"] + [f"action.{a}" for a in actions]
    return {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "workbench",
        "plugin_id": plugin_id,
        "version": version,
        "display_name": "Text Lens",
        "publisher": publisher,
        "license": "MIT",
        "protocol_version": "yoao-workbench/v1",
        "capabilities": ["workbench_panel"],
        "ui": {
            "panels": [
                {
                    "id": "text-lens",
                    "title": "Text Lens",
                    "slot": "workbench.inspector",
                    "renderer": "webview",
                    "contexts": ["annotate:image", "review:image"],
                    "sandbox": {
                        "entry": "panel.worker.js",
                        "media_type": "application/javascript",
                        "sha256": hashlib.sha256(script_bytes).hexdigest(),
                        "size_bytes": len(script_bytes),
                        "targets": targets or ["web", "desktop"],
                        "bridge_version": "1.0",
                        "required_capabilities": caps,
                        "data_source": "task_summary",
                        "summary_fields": {
                            "fields": ["label"],
                            "attributes": attributes
                            if attributes is not None
                            else ["text", "ocr_text"],
                        },
                        "allowed_actions": actions,
                    },
                }
            ],
            "rpc_methods": [],
        },
    }


def _pack_zip(files: dict[str, bytes], *, exec_paths: set[str] | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for path, data in files.items():
            info = zipfile.ZipInfo(path)
            if exec_paths and path in exec_paths:
                info.external_attr = 0o100755 << 16
            else:
                info.external_attr = 0o100644 << 16
            zf.writestr(info, data)
    return buf.getvalue()


def _pack_signed_bundle(
    manifest: dict,
    priv_key: Ed25519PrivateKey | None,
    *,
    script_bytes: bytes = DEFAULT_SCRIPT,
    key_id: str = "k1",
    extra_files: dict[str, bytes] | None = None,
    as_tar_gz: bool = False,
) -> bytes:
    files: dict[str, bytes] = {
        "manifest.json": json.dumps(manifest, ensure_ascii=False).encode("utf-8"),
        "panel.worker.js": script_bytes,
    }
    if priv_key is not None:
        sig = sign_plugin_manifest(manifest, private_key=priv_key, key_id=key_id)
        files["manifest.sig.json"] = sig.model_dump_json(by_alias=True).encode("utf-8")
    if extra_files:
        files.update(extra_files)
    if not as_tar_gz:
        return _pack_zip(files)
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for path, data in files.items():
            ti = tarfile.TarInfo(name=path)
            ti.size = len(data)
            ti.mode = 0o644
            tf.addfile(ti, io.BytesIO(data))
    return buf.getvalue()


def test_bundle_verifier_accepts_signed_zip_and_tar_gz_and_generates_single_confirm_prompt() -> (
    None
):
    priv = Ed25519PrivateKey.generate()
    pub_b64u = encode_ed25519_public_key_b64u(priv.public_key())
    manifest = _make_manifest(publisher="community-dev")

    raw_zip = _pack_signed_bundle(manifest, priv)
    res = verify_workbench_plugin_bundle(
        raw_zip, "text-lens.zip", allow_unverified_third_party=True
    )
    assert res.can_install is True
    assert res.verification.status == "unverified_confirmable"
    assert res.confirmation["requires_backend_node"] is False
    assert "发布者身份未经核实" in res.confirmation["trust_notice"]
    assert "属性 text" in res.confirmation["data_access_items"]
    assert "属性 ocr_text" in res.confirmation["data_access_items"]
    assert res.confirmation["technical_details"][
        "key_fingerprint"
    ] == compute_ed25519_key_fingerprint(pub_b64u)

    official_manifest = _make_manifest(publisher="yoao-official")
    raw_tar = _pack_signed_bundle(official_manifest, priv, as_tar_gz=True)
    res_official = verify_workbench_plugin_bundle(
        raw_tar,
        "text-lens.tar.gz",
        trusted_publishers={"yoao-official": {pub_b64u}},
        allow_unverified_third_party=False,
    )
    assert res_official.can_install is True
    assert res_official.verification.status == "verified"
    assert res_official.confirmation["publisher_verified"] is True


def test_bundle_verifier_hard_blocks_security_violations() -> None:
    priv = Ed25519PrivateKey.generate()
    pub_b64u = encode_ed25519_public_key_b64u(priv.public_key())
    fp = compute_ed25519_key_fingerprint(pub_b64u)

    m = _make_manifest()
    res_missing = verify_workbench_plugin_bundle(
        _pack_signed_bundle(m, None), "nosig.zip"
    )
    assert res_missing.can_install is False
    assert res_missing.block_reason == "missing_signature"

    imp_m = _make_manifest(publisher="yoao-official")
    res_imp = verify_workbench_plugin_bundle(
        _pack_signed_bundle(imp_m, priv),
        "imp.zip",
        trusted_publishers={},
        allow_unverified_third_party=True,
    )
    assert res_imp.can_install is False
    assert res_imp.block_reason == "publisher_impersonation"

    res_rev = verify_workbench_plugin_bundle(
        _pack_signed_bundle(m, priv),
        "rev.zip",
        revoked_key_fingerprints={fp},
    )
    assert res_rev.can_install is False
    assert res_rev.block_reason == "key_revoked"

    res_pol = verify_workbench_plugin_bundle(
        _pack_signed_bundle(m, priv),
        "pol.zip",
        allow_unverified_third_party=False,
    )
    assert res_pol.can_install is False
    assert res_pol.block_reason == "policy_forbidden"

    bad_zip = _pack_zip({"../escape.js": b"x"})
    res_trav = verify_workbench_plugin_bundle(bad_zip, "trav.zip")
    assert res_trav.can_install is False
    assert res_trav.block_reason == "invalid_bundle"

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        sym = tarfile.TarInfo("panel.worker.js")
        sym.type = tarfile.SYMTYPE
        sym.linkname = "/etc/passwd"
        tf.addfile(sym)
    res_sym = verify_workbench_plugin_bundle(buf.getvalue(), "sym.tar.gz")
    assert res_sym.can_install is False
    assert res_sym.block_reason == "invalid_bundle"

    res_exe = verify_workbench_plugin_bundle(
        _pack_signed_bundle(m, priv, extra_files={"helper.sh": b"#!/bin/sh\necho hi"}),
        "exe.zip",
    )
    assert res_exe.can_install is False
    assert res_exe.block_reason == "invalid_bundle"

    bad_utf8 = b"\xff\xfe\xfd"
    m_utf8 = _make_manifest(script_bytes=bad_utf8)
    res_utf8 = verify_workbench_plugin_bundle(
        _pack_signed_bundle(m_utf8, priv, script_bytes=bad_utf8),
        "utf8.zip",
    )
    assert res_utf8.can_install is False
    assert res_utf8.block_reason == "invalid_script_encoding"

    big_script = b"a" * (131_072 + 10)
    m_big = _make_manifest(script_bytes=DEFAULT_SCRIPT)
    res_big = verify_workbench_plugin_bundle(
        _pack_signed_bundle(m_big, priv, script_bytes=big_script),
        "big.zip",
    )
    assert res_big.can_install is False
    assert res_big.block_reason == "script_size_exceeded"


def test_rejects_oversized_compressed_members_and_malformed_ui() -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("README.md", b"x" * (4 * 1024 * 1024 + 1))
    assert (
        verify_workbench_plugin_bundle(buf.getvalue(), "large.zip").block_reason
        == "invalid_bundle"
    )
    malformed = _pack_zip({"manifest.json": b'{"ui":{"panels":[null]}}'})
    assert (
        verify_workbench_plugin_bundle(malformed, "bad.zip").block_reason
        == "invalid_manifest"
    )


def test_publisher_keyring_cannot_silently_downgrade_to_unverified(monkeypatch) -> None:
    bundle = _pack_signed_bundle(_make_manifest(), Ed25519PrivateKey.generate())
    monkeypatch.setattr(
        settings, "plugin_trusted_publisher_keys_json", '{"community-dev":[]}'
    )
    result = verify_workbench_plugin_bundle(bundle, "reserved.zip")
    assert result.block_reason == "publisher_impersonation"
    monkeypatch.setattr(settings, "plugin_trusted_publisher_keys_json", "{")
    with pytest.raises(HTTPException) as invalid:
        verify_workbench_plugin_bundle(bundle, "policy.zip")
    assert invalid.value.status_code == 503


@pytest.mark.asyncio
async def test_install_swap_protection_upgrade_diff_anti_downgrade_and_verified_rollback(
    monkeypatch,
) -> None:
    """Exercise full pure-frontend install, swap detection, upgrade, downgrade block, rollback, and script gate."""
    records: dict[str, dict] = {}
    assets: dict[tuple[str, int, str], dict] = {}
    bindings: dict[tuple[str, str], bool] = {}

    class FakeStore:
        def __init__(self, _db) -> None:
            pass

        async def get_installation(self, installation_id: uuid.UUID):
            return records.get(str(installation_id))

        async def upsert_installation(self, payload: dict):
            records[str(payload["installation_id"])] = dict(payload)
            return dict(payload)

        async def put_asset(
            self,
            *,
            installation_id,
            revision,
            panel_id,
            entry_path,
            media_type,
            sha256,
            script_bytes,
        ):
            assets[(str(installation_id), int(revision), panel_id)] = {
                "entry_path": entry_path,
                "media_type": media_type,
                "sha256": sha256,
                "size_bytes": len(script_bytes),
                "script_bytes": script_bytes,
            }

        async def get_asset(self, *, installation_id, revision, panel_id):
            return assets.get((str(installation_id), int(revision), panel_id))

        async def get_project_script(self, *, project_id, installation_id, panel_id):
            inst_id = str(installation_id)
            rec = records[inst_id]
            if rec["status"] != "active" or not bindings.get(
                (str(project_id), inst_id)
            ):
                return None
            return {
                "record": rec,
                **assets[inst_id, rec["artifact_revision"], panel_id],
            }

    async def _noop_audit(*_args, **_kwargs):
        return None

    monkeypatch.setattr(
        "app.services.workbench_plugin_service.WorkbenchPluginStore", FakeStore
    )
    monkeypatch.setattr(
        "app.services.workbench_plugin_service.AuditService.log", _noop_audit
    )
    priv1 = Ed25519PrivateKey.generate()
    priv2 = Ed25519PrivateKey.generate()
    fp1 = compute_ed25519_key_fingerprint(
        encode_ed25519_public_key_b64u(priv1.public_key())
    )
    actor = IdentityActorFacts(
        uuid.uuid4(), "Admin", "admin@test.local", "super_admin", True
    )
    project_id = uuid.uuid4()

    m_v1 = _make_manifest(version="1.0.0", attributes=["text"])
    b_v1 = _pack_signed_bundle(m_v1, priv1)
    pre_v1 = verify_workbench_plugin_bundle(b_v1, "v1.zip")

    m_swapped = _make_manifest(version="1.0.0", attributes=["text", "extra"])
    b_swapped = _pack_signed_bundle(m_swapped, priv1)
    with pytest.raises(HTTPException) as swap_exc:
        await install_workbench_bundle(
            SimpleNamespace(),
            actor=actor,
            raw_bytes=b_swapped,
            filename="v1.zip",
            expected_preflight_digest=pre_v1.preflight_digest,
        )
    assert swap_exc.value.status_code == 409
    assert swap_exc.value.detail["error_code"] == "preflight_package_swapped"

    with pytest.raises(HTTPException) as source_exc:
        await install_workbench_bundle(
            SimpleNamespace(),
            actor=actor,
            raw_bytes=b_v1,
            filename="v1.zip",
            install_source="https://example.org/plugin.zip",
            expected_preflight_digest=pre_v1.preflight_digest,
        )
    assert source_exc.value.detail["error_code"] == "preflight_package_swapped"

    inst = await install_workbench_bundle(
        SimpleNamespace(),
        actor=actor,
        raw_bytes=b_v1,
        filename="v1.zip",
        expected_preflight_digest=pre_v1.preflight_digest,
    )
    inst_id = uuid.UUID(inst["installation_id"])
    assert inst["revision"] == 1
    with pytest.raises(HTTPException) as not_enabled_exc:
        await load_authorized_workbench_script(
            SimpleNamespace(),
            project_id=project_id,
            installation_id=inst_id,
            installation_revision=1,
            panel_id="text-lens",
            target="web",
        )
    assert (
        not_enabled_exc.value.detail["error_code"] == "plugin_not_enabled_for_project"
    )

    bindings[(str(project_id), str(inst_id))] = True
    monkeypatch.setattr(settings, "plugin_sandbox_web_enabled", False)
    with pytest.raises(HTTPException) as disabled_target_exc:
        await load_authorized_workbench_script(
            SimpleNamespace(),
            project_id=project_id,
            installation_id=inst_id,
            installation_revision=1,
            panel_id="text-lens",
            target="web",
        )
    assert (
        disabled_target_exc.value.detail["error_code"]
        == "plugin_sandbox_disabled_on_target"
    )

    monkeypatch.setattr(settings, "plugin_sandbox_web_enabled", True)
    _mt, sha, content = await load_authorized_workbench_script(
        SimpleNamespace(),
        project_id=project_id,
        installation_id=inst_id,
        installation_revision=1,
        panel_id="text-lens",
        target="web",
    )
    assert content == DEFAULT_SCRIPT
    assert sha == hashlib.sha256(DEFAULT_SCRIPT).hexdigest()

    for policy, value, reason in (
        ("plugin_allow_unverified_third_party", False, "plugin_policy_forbidden"),
        ("plugin_revoked_key_fingerprints", fp1, "plugin_key_revoked"),
        (
            "plugin_trusted_publisher_keys_json",
            '{"community-dev":[]}',
            "plugin_publisher_impersonation",
        ),
    ):
        with monkeypatch.context() as scoped:
            scoped.setattr(settings, policy, value)
            with pytest.raises(HTTPException) as blocked:
                await load_authorized_workbench_script(
                    SimpleNamespace(),
                    project_id=project_id,
                    installation_id=inst_id,
                    installation_revision=1,
                    panel_id="text-lens",
                    target="web",
                )
            assert blocked.value.detail["error_code"] == reason

    script_v2 = b"self.addEventListener('message', () => { /* v2 */ });"
    m_v2 = _make_manifest(
        version="2.0.0", script_bytes=script_v2, attributes=["text", "ocr_text"]
    )
    b_v2 = _pack_signed_bundle(m_v2, priv2, script_bytes=script_v2)
    pre_v2, _, _ = await compute_workbench_update_preflight(
        SimpleNamespace(), installation_id=inst_id, raw_bytes=b_v2, filename="v2.zip"
    )
    other = await install_workbench_bundle(
        SimpleNamespace(),
        actor=actor,
        raw_bytes=b_v1,
        filename="v1.zip",
        expected_preflight_digest=pre_v1.preflight_digest,
    )
    with pytest.raises(HTTPException) as wrong_target:
        await update_workbench_bundle(
            SimpleNamespace(),
            actor=actor,
            installation_id=uuid.UUID(other["installation_id"]),
            raw_bytes=b_v2,
            filename="v2.zip",
            confirm_changes=True,
            expected_preflight_digest=pre_v2.preflight_digest,
        )
    assert wrong_target.value.detail["error_code"] == "preflight_package_swapped"
    with pytest.raises(HTTPException) as reconfirm_exc:
        await update_workbench_bundle(
            SimpleNamespace(),
            actor=actor,
            installation_id=inst_id,
            raw_bytes=b_v2,
            filename="v2.zip",
            expected_preflight_digest=pre_v2.preflight_digest,
            confirm_changes=False,
        )
    assert reconfirm_exc.value.status_code == 409
    assert reconfirm_exc.value.detail["error_code"] == "update_confirmation_required"

    inst_v2 = await update_workbench_bundle(
        SimpleNamespace(),
        actor=actor,
        installation_id=inst_id,
        raw_bytes=b_v2,
        filename="v2.zip",
        expected_preflight_digest=pre_v2.preflight_digest,
        confirm_changes=True,
    )
    assert inst_v2["revision"] == 2
    assert inst_v2["version"] == "2.0.0"

    with pytest.raises(HTTPException) as down_exc:
        await update_workbench_bundle(
            SimpleNamespace(),
            actor=actor,
            installation_id=inst_id,
            raw_bytes=b_v1,
            filename="v1.zip",
            expected_preflight_digest=pre_v1.preflight_digest,
            confirm_changes=True,
        )
    assert down_exc.value.status_code == 409
    assert down_exc.value.detail["error_code"] == "plugin_version_downgrade_blocked"

    monkeypatch.setattr(settings, "plugin_revoked_key_fingerprints", fp1)
    with pytest.raises(HTTPException) as rb_revoked_exc:
        await rollback_workbench_plugin(
            SimpleNamespace(), actor=actor, installation_id=inst_id
        )
    assert rb_revoked_exc.value.status_code == 409
    assert "key_revoked" in rb_revoked_exc.value.detail["error_code"]

    monkeypatch.setattr(settings, "plugin_revoked_key_fingerprints", "")
    rolled = await rollback_workbench_plugin(
        SimpleNamespace(), actor=actor, installation_id=inst_id
    )
    assert rolled["version"] == "1.0.0"
    assert rolled["revision"] == 3

    for candidate, expected_error in (
        ("2.0.0+repacked", "plugin_bundle_replay_blocked"),
        ("2.0.0-rc.1", "plugin_version_downgrade_blocked"),
        ("1.5.0", "plugin_version_downgrade_blocked"),
        ("latest", "plugin_version_unordered"),
    ):
        bundle = _pack_signed_bundle(_make_manifest(version=candidate), priv2)
        preflight, _, _ = await compute_workbench_update_preflight(
            SimpleNamespace(),
            installation_id=inst_id,
            raw_bytes=bundle,
            filename="update.zip",
        )
        assert not preflight.can_install and not preflight.confirmation["can_install"]
        with pytest.raises(HTTPException) as blocked:
            await update_workbench_bundle(
                SimpleNamespace(),
                actor=actor,
                installation_id=inst_id,
                raw_bytes=bundle,
                filename="update.zip",
                confirm_changes=True,
                expected_preflight_digest=preflight.preflight_digest,
            )
        assert blocked.value.detail["error_code"] == expected_error


@pytest.mark.asyncio
async def test_committed_workbench_lifecycle(managed_database, monkeypatch) -> None:
    """Each request and each script read sees only independently committed transactions."""
    monkeypatch.setattr(settings, "yoao_edition", "team")
    key = Ed25519PrivateKey.generate()
    manifest = _make_manifest()
    manifest["icon"] = "icon.svg"
    icon = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M1 1L5 5"/></svg>'
    first = {
        "bundle": (
            "v1.zip",
            _pack_signed_bundle(manifest, key, extra_files={"icon.svg": icon}),
        )
    }
    script_v2 = b"self.postMessage('updated');"
    v2 = _make_manifest(version="2.0.0", script_bytes=script_v2)
    second = {
        "bundle": ("v2.zip", _pack_signed_bundle(v2, key, script_bytes=script_v2))
    }

    async with managed_database() as engine:
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        async with sessions.begin() as db:
            admin = await create_user(db, "super_admin", "admin@test.local", "Admin")
            owner = await create_user(db, "project_admin", "owner@test.local", "Owner")
            employee = await create_user(db, "employee", "staff@test.local", "Staff")
            project = await create_project(db, owner_id=owner.id)
            other = await create_project(db, owner_id=admin.id)

        async def request_db():
            async with sessions() as db:
                yield db

        def current_actor():
            return IdentityActorFacts(
                actor.id, actor.name, actor.email, actor.role, True
            )

        app = FastAPI()
        app.include_router(router, prefix="/workbench-plugins")
        app.dependency_overrides[get_db] = request_db
        app.dependency_overrides[get_current_user] = current_actor

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test/workbench-plugins/",
        ) as client:
            actor = owner
            assert (await client.post("preflight", files=first)).status_code == 403
            with monkeypatch.context() as scoped:
                scoped.setattr(settings, "yoao_edition", "personal")
                assert (await client.post("preflight", files=first)).json()[
                    "can_install"
                ]

            actor = admin
            preflight = (await client.post("preflight", files=first)).json()
            installed = await client.post(
                "install",
                files=first,
                data={"expected_preflight_digest": preflight["preflight_digest"]},
            )
            assert installed.status_code == 201, installed.text
            initial = installed.json()
            installation_id = uuid.UUID(initial["installation_id"])
            path = f"installations/{installation_id}"
            assert initial["icon_url"].endswith(".svg")
            assert (await client.get(path)).json()["approved_by"] == str(admin.id)

            async def script_at(revision):
                async with sessions() as reader:
                    _, _, content = await load_authorized_workbench_script(
                        reader,
                        project_id=project.id,
                        installation_id=installation_id,
                        installation_revision=revision,
                        panel_id="text-lens",
                        target="web",
                    )
                    return content

            other_binding = f"{path}/projects/{other.id}"
            binding = f"{path}/projects/{project.id}"
            assert (
                await client.put(other_binding, json={"enabled": True})
            ).status_code == 200
            actor = employee
            assert (await client.get("installations")).status_code == 403
            assert (await client.get(path)).status_code == 403
            actor = owner
            available = (await client.get("installations")).json()["installations"]
            assert [item["installation_id"] for item in available] == [
                str(installation_id)
            ]
            assert available[0]["project_bindings"] == []
            assert available[0]["approved_by"] is None
            assert (
                await client.put(binding, json={"enabled": True})
            ).status_code == 200
            assert (
                await client.put(other_binding, json={"enabled": False})
            ).status_code == 404
            visible = (await client.get(path)).json()["project_bindings"]
            assert [item["project_id"] for item in visible] == [str(project.id)]
            assert await script_at(initial["revision"]) == DEFAULT_SCRIPT

            actor = admin
            update_check = f"{path}/update-preflight"
            stale = (await client.post(update_check, files=second)).json()
            async with sessions() as reader:
                prior = await WorkbenchPluginStore(reader).get_installation(
                    installation_id
                )
            disabled = (await client.post(f"{path}/disable")).json()
            assert disabled["status"] == "disabled"
            async with sessions() as writer:
                with pytest.raises(HTTPException) as conflict:
                    await WorkbenchPluginStore(writer).upsert_installation(
                        {**prior, "revision": prior["revision"] + 1}
                    )
            assert conflict.value.status_code == 409
            with monkeypatch.context() as scoped:
                scoped.setattr(settings, "plugin_allow_unverified_third_party", False)
                assert (await client.post(f"{path}/enable")).status_code == 403
            assert (await client.get(path)).json()["status"] == "disabled"
            enabled = (await client.post(f"{path}/enable")).json()
            assert enabled["revision"] > disabled["revision"]
            assert await script_at(enabled["revision"]) == DEFAULT_SCRIPT
            with pytest.raises(HTTPException) as old:
                await script_at(initial["revision"])
            assert old.value.status_code == 409

            async def update(check):
                return await client.post(
                    f"{path}/update",
                    files=second,
                    data={
                        "expected_preflight_digest": check["preflight_digest"],
                        "confirm_changes": "true",
                    },
                )

            assert (await update(stale)).status_code == 409
            current = (await client.post(update_check, files=second)).json()
            updated = (await update(current)).json()
            assert updated["icon_url"] is None
            assert await script_at(updated["revision"]) == script_v2
            assert (await client.post(f"{path}/disable")).status_code == 200
            restored = (await client.post(f"{path}/rollback")).json()
            assert restored["status"] == "disabled"
            assert restored["icon_url"] == initial["icon_url"]
            assert not restored["rollback_available"]
            with pytest.raises(HTTPException) as inactive:
                await script_at(restored["revision"])
            assert inactive.value.status_code == 403
            resumed = (await client.post(f"{path}/enable")).json()
            assert await script_at(resumed["revision"]) == DEFAULT_SCRIPT
            assert (await update(current)).status_code == 409
            assert (
                await client.put(binding, json={"enabled": False})
            ).status_code == 200
            with pytest.raises(HTTPException) as revoked:
                await script_at(resumed["revision"])
            assert revoked.value.status_code == 403
            assert (await client.delete(path)).status_code == 204
            assert (await client.get(path)).status_code == 404

        async with sessions() as reader:
            audit = list(
                await reader.scalars(
                    select(AuditLog)
                    .where(AuditLog.target_id == str(installation_id))
                    .order_by(AuditLog.id)
                )
            )
            assert [(row.action, row.actor_id) for row in audit] == [
                ("plugin_workbench.install", admin.id),
                ("plugin_workbench.project_bind", admin.id),
                ("plugin_workbench.project_bind", owner.id),
                ("plugin_workbench.status", admin.id),
                ("plugin_workbench.status", admin.id),
                ("plugin_workbench.update", admin.id),
                ("plugin_workbench.status", admin.id),
                ("plugin_workbench.rollback", admin.id),
                ("plugin_workbench.status", admin.id),
                ("plugin_workbench.project_bind", admin.id),
                ("plugin_workbench.uninstall", admin.id),
            ]
            assert audit[5].detail_json["permissions"] == updated["permissions_json"]
            assert audit[5].actor_role == "super_admin"
