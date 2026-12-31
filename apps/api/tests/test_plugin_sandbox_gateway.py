"""Exercise multipart installs, live project scope and signed deployment attachments."""

import base64
import hashlib
import json
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import HTTPException
import pytest
from sqlalchemy import select, text
from yoao.contracts.inference.plugin import (
    InferenceExtensionManifestV1,
    PreparePluginInstallation,
)
from yoao.contracts.plugin import sign_plugin_manifest

from app.config import settings
from app.db.models.annotation import Annotation
from app.db.models.audit_log import AuditLog
from app.db.models.dataset import VideoSegment
from app.services.audit import AuditAction
from app.services.managed_plugin_panels import (
    ManagedPanelBundle,
    bind_managed_panels,
    confirm_managed_panels,
    inspect_managed_panels,
    require_managed_panels,
)
from app.services.plugin_deploy_operations import PluginDeployJobStore
from tests.test_plugin_deployments import _write_heartbeat
from tests.test_plugin_ui_rpc_and_upgrades import (
    _make_installation_response,
    _sample_ui,
)
from tests.test_plugin_ui_rpc_gateway import (
    _seed_installation,
    _video_task,
    gateway as gateway,
)
from tests.test_workbench_plugin_lifecycle import (
    DEFAULT_SCRIPT,
    _make_manifest,
    _pack_signed_bundle,
    _pack_zip,
)

pytestmark = pytest.mark.asyncio


@pytest.fixture
async def summary_panel(gateway, super_admin, monkeypatch):
    monkeypatch.setattr(settings, "plugin_sandbox_web_enabled", True)
    manifest = _make_manifest()
    manifest["ui"]["panels"][0]["contexts"].append("annotate:video")
    raw = _pack_signed_bundle(manifest, Ed25519PrivateKey.generate())
    headers = {"Authorization": f"Bearer {super_admin[1]}"}
    base = "/api/v1/workbench-plugins"
    files = {"bundle": ("lens.zip", raw)}
    preflight = await gateway.client.post(
        f"{base}/preflight", files=files, headers=headers
    )
    installed = await gateway.client.post(
        f"{base}/install",
        files=files,
        headers=headers,
        data={"expected_preflight_digest": preflight.json()["preflight_digest"]},
    )
    assert installed.status_code == 201, installed.text
    ident = installed.json()["installation_id"]
    path = f"{base}/installations/{ident}/projects/{gateway.project.id}"
    bound = await gateway.client.put(path, json={"enabled": True}, headers=headers)
    assert bound.status_code == 200, bound.text
    return (
        f"/api/v1/projects/{gateway.project.id}/plugins/{ident}",
        {
            "task_id": str(gateway.task.id),
            "installation_revision": installed.json()["revision"],
            "panel_id": "text-lens",
        },
        {"Authorization": f"Bearer {gateway.token}"},
    )


async def test_summary_scope_actions_and_audit(gateway, summary_panel):
    url, payload, headers = summary_panel
    selected, other = [
        Annotation(
            task_id=gateway.task.id,
            project_id=gateway.project.id,
            user_id=gateway.user.id,
            tool_unit_id="bbox",
            annotation_type="bbox",
            class_name=label,
            geometry={"type": "bbox", "x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2},
            attributes={"text": "sample", "private": "hidden"},
        )
        for label in ("selected", "other")
    ]
    gateway.db.add_all([selected, other])
    await gateway.db.flush()
    script = await gateway.client.get(
        f"{url}/panels/text-lens/script?installation_revision=1", headers=headers
    )
    assert script.content == DEFAULT_SCRIPT, script.text
    refs = set()
    for annotation in (selected, other):
        response = await gateway.client.post(
            f"{url}/summary",
            headers=headers,
            json={**payload, "selected_annotation_ids": [str(annotation.id)]},
        )
        assert response.status_code == 200, response.text
        summary = response.json()["summary"]
        assert not summary["truncated"] and summary["total_count"] == 1
        (item,) = summary["items"]
        (target,) = response.json()["action_targets"]
        assert (
            item["attributes"] == {"text": "sample"}
            and item["label"] == annotation.class_name
        )
        assert target["ref"] == item["action_ref"] and target["annotation_id"] == str(
            annotation.id
        )
        assert target["ref"] not in refs
        refs.add(target["ref"])
    actions = set(
        await gateway.db.scalars(
            select(AuditLog.action).where(AuditLog.actor_id == gateway.user.id)
        )
    )
    assert {
        AuditAction.PLUGIN_UI_SUMMARY_READ.value,
        AuditAction.PLUGIN_UI_SCRIPT_LOAD.value,
    } <= actions
    gateway.task.assignee_id = gateway.project.owner_id
    denied = await gateway.client.post(f"{url}/summary", headers=headers, json=payload)
    assert denied.status_code == 404, denied.text
    assert not gateway.transport.calls


async def test_summary_checks_live_video_segments_and_frame_bounds(
    gateway, summary_panel
):
    url, payload, headers = summary_panel
    item = await _video_task(gateway)
    segment = VideoSegment(
        dataset_item_id=item.id, segment_index=0, start_frame=1, end_frame=6
    )
    gateway.db.add(segment)
    await gateway.db.flush()
    for frame, ident, expected in (
        (0, segment.id, 422),
        (1, uuid4(), 404),
        (5, None, 422),
        (4, segment.id, 200),
    ):
        res = await gateway.client.post(
            f"{url}/summary",
            headers=headers,
            json={
                **payload,
                "frame_index": frame,
                "video_segment_id": str(ident) if ident else None,
            },
        )
        assert res.status_code == expected, res.text
    item.media_materialized_generation = 0
    stale = await gateway.client.post(
        f"{url}/summary", headers=headers, json={**payload, "frame_index": 4}
    )
    assert stale.status_code == 503


def _managed_bundle(mode):
    ui = _sample_ui()
    ui["panels"][0].update(
        renderer="webview",
        sandbox={
            "entry": "panel.worker.js",
            "sha256": hashlib.sha256(DEFAULT_SCRIPT).hexdigest(),
            "size_bytes": len(DEFAULT_SCRIPT),
            "targets": ["web"],
            "data_source": "backend_rpc",
            "required_capabilities": ["rpc.read_only"],
        },
    )
    response = _make_installation_response(ui=ui)
    template = response.installation.manifest
    raw = template.model_dump(
        mode="json",
        include={
            "manifest_schema",
            "plugin_id",
            "version",
            "display_name",
            "publisher",
            "license",
            "protocol_version",
            "entrypoint",
            "capabilities",
            "ui",
        },
        exclude_none=True,
    )
    raw.update(
        extension_point="inference",
        resource={"memory_mb": 256},
        extension={
            "execution_mode": mode,
            "compute": {"device": "cpu", "gpu_memory_mb": 0},
            "models": [m.model_dump(mode="json") for m in template.models],
            "pools": {k: v.model_dump(mode="json") for k, v in template.pools.items()},
        },
    )
    if mode == "container":
        raw["extension"]["asset_manifest_sha256"] = template.asset_manifest_sha256
        binding = {"execution_mode": mode, "image_digest": template.artifact}
        manifest = InferenceExtensionManifestV1.model_validate(raw).to_plugin_manifest(
            artifact=template.artifact
        )
    else:
        raw["extension"]["runtime_targets"] = [
            {
                "os": "linux",
                "arch": "amd64",
                "device": "cpu",
                "execution_mode": mode,
                "entrypoint": template.entrypoint,
                "gpu_memory_mb": 0,
            }
        ]
        binding = {
            "execution_mode": mode,
            "source_tree_sha256": "a" * 64,
            "lockfile_sha256": "b" * 64,
        }
        manifest = InferenceExtensionManifestV1.model_validate(
            raw
        ).resolve_runtime_manifest(
            execution_mode=mode,
            device="cpu",
            lockfile_sha256=binding["lockfile_sha256"],
        )
    signature = sign_plugin_manifest(
        raw,
        private_key=Ed25519PrivateKey.generate(),
        key_id="test",
        backend_artifact=binding,
    )
    bundle = _pack_zip(
        {
            "manifest.json": json.dumps(raw).encode(),
            "manifest.sig.json": signature.model_dump_json(by_alias=True).encode(),
            "backend-artifact.json": json.dumps(binding).encode(),
            "panel.worker.js": DEFAULT_SCRIPT,
        }
    )
    inst = response.installation.model_copy(
        update={"manifest": manifest, "execution_mode": mode}
    )
    return bundle, response.model_copy(update={"installation": inst}), binding


@pytest.mark.parametrize("mode", ["container", "uv_venv"])
async def test_signed_deployment_job_and_project_delivery(
    gateway, super_admin, monkeypatch, tmp_path, mode
):
    from app.api.v1 import admin_plugin_deployments as deployments

    monkeypatch.setattr(settings, "plugin_sandbox_web_enabled", True)
    raw, response, binding = _managed_bundle(mode)
    inst = response.installation
    iid = inst.installation_id
    author = {"Authorization": f"Bearer {super_admin[1]}"}
    user = {"Authorization": f"Bearer {gateway.token}"}
    base = "/api/v1/admin/plugin-deployments"
    preflight = await gateway.client.post(
        f"{base}/panel-preflight", files={"bundle": ("panels.zip", raw)}, headers=author
    )
    assert preflight.status_code == 200, preflight.text
    bundle = ManagedPanelBundle(
        bundle_b64=base64.b64encode(raw).decode(),
        preflight_digest=preflight.json()["preflight_digest"],
    )
    with pytest.raises(HTTPException, match="409"):
        confirm_managed_panels(
            bundle.model_copy(update={"preflight_digest": "0" * 64}),
            {"image": inst.manifest.artifact},
            updating=False,
        )
    source = {"image": inst.manifest.artifact} if mode == "container" else {}
    wrong_plugin = {"expected_plugin_ids": ["unrelated"]}
    wrong_version = {
        "expected_plugin_ids": [inst.manifest.plugin_id],
        "expected_version": "9.0.0",
    }
    with pytest.raises(HTTPException, match="422"):
        confirm_managed_panels(
            bundle,
            {**source, "catalog_expected_identity": wrong_plugin},
            updating=False,
        )
    with pytest.raises(HTTPException, match="422"):
        confirm_managed_panels(
            bundle,
            {**source, "catalog_expected_identities": [wrong_plugin, wrong_version]},
            updating=False,
        )
    alias = {"expected_plugin_ids": ["catalog-alias", inst.manifest.plugin_id]}
    resolved = {**source, "catalog_expected_identities": [wrong_plugin, alias]}
    confirm_managed_panels(bundle, resolved, updating=False)
    assert resolved["panel_digest"] == bundle.preflight_digest
    if mode == "container":
        store = PluginDeployJobStore(tmp_path / "private")
        _write_heartbeat(store)
        monkeypatch.setattr(deployments, "get_plugin_deploy_store", lambda: store)
        submitted = await gateway.client.post(
            f"{base}/jobs",
            headers=author,
            json={
                "action": "deploy_inference_container",
                "expected_deployment": "host-a",
                "expected_runner_id": "runner-1",
                "deploy_inference": {
                    "name": "signed",
                    "image": inst.manifest.artifact,
                    "host_port": 18100,
                    "cpus": 2,
                },
                "panel_bundle": bundle.model_dump(),
            },
        )
        assert submitted.status_code == 202, submitted.text
        job = store.claim_next_job(deployment="host-a", runner_id="runner-1")
        assert job["id"] == submitted.json()["id"] and "bundle_b64" not in json.dumps(
            job
        )
    else:
        job = {"id": str(uuid4()), "deployment": "host-a", "payload": {}}
        approved = confirm_managed_panels(bundle, job["payload"], updating=True)
        await approved.save(gateway.db, job, super_admin[0].id)
    prep = PreparePluginInstallation(
        installation_id=iid,
        name="managed",
        url="http://127.0.0.1:18100",
        auth_token="t" * 48,
        resource=inst.resource,
        manifest=inst.manifest,
        panel_source_tree_sha256=binding.get("source_tree_sha256"),
    )
    await bind_managed_panels(gateway.db, prep, job)
    with pytest.raises(HTTPException, match="403"):
        await bind_managed_panels(
            gateway.db, prep.model_copy(update={"installation_id": uuid4()}), job
        )
    await _seed_installation(gateway.db, gateway.project.id, response)
    url = f"/api/v1/projects/{gateway.project.id}/plugins/{iid}/panels/inspect/script?installation_revision=1"
    assert (await gateway.client.get(url, headers=user)).status_code == 409
    launch = (
        {"installation_id": str(iid), "artifact": inst.manifest.artifact}
        if mode == "container"
        else {
            "installation_id": str(iid),
            "lockfile_sha256": binding["lockfile_sha256"],
            "source_tree_sha256": binding["source_tree_sha256"],
        }
    )
    with pytest.raises(HTTPException, match="409"):
        await require_managed_panels(
            gateway.db,
            inst,
            launch={
                **launch,
                ("artifact" if mode == "container" else "source_tree_sha256"): "c" * 64,
            },
        )
    await gateway.db.execute(
        text(
            "UPDATE public.ml_backend_registry SET extra_params = extra_params || CAST(:extra AS jsonb) WHERE id=:id"
        ),
        {"extra": json.dumps({"plugin_lifecycle": {"launch": launch}}), "id": iid},
    )
    delivered = await gateway.client.get(url, headers=user)
    assert delivered.content == DEFAULT_SCRIPT, delivered.text
    assert (
        await gateway.client.get(url + "&target=desktop", headers=user)
    ).status_code == 403
    assert str(iid) in {
        p["installation_id"] for p in (await gateway.panels()).json()["panels"]
    }
    with pytest.raises(HTTPException, match="403"):
        await require_managed_panels(gateway.db, inst, job_id=uuid4())
    monkeypatch.setattr(
        settings,
        "plugin_revoked_key_fingerprints",
        inspect_managed_panels(raw).approval["key_fingerprint"],
    )
    assert (await gateway.client.get(url, headers=user)).status_code == 403
    assert str(iid) not in {
        p["installation_id"] for p in (await gateway.panels()).json()["panels"]
    }
