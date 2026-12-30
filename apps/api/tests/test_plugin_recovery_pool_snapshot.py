"""PR3 API tests: recovery pool.enabled and member.traffic_state snapshot preservation."""

from __future__ import annotations

import hashlib
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.admin_plugin_installations import _restore_pool_snapshot_after_recovery
from app.services.inference_topology_data import InferenceTopologyData
from yoao.contracts.inference.plugin import (
    PluginManifest,
    PluginResourceBinding,
    PreparePluginInstallation,
)

pytestmark = pytest.mark.asyncio


def _cpu_manifest() -> PluginManifest:
    return PluginManifest.model_validate(
        {
            "plugin_id": "pool-snap-cpu",
            "version": "1.0.0",
            "publisher": "yoao",
            "license": "MIT",
            "artifact": "registry.example/pool-snap@sha256:" + "a" * 64,
            "sdk_compatibility": ">=1",
            "entrypoint": ["python3", "-m", "plugin"],
            "capabilities": ["inference", "detection"],
            "models": [
                {
                    "id": "detect",
                    "task": "detect",
                    "is_interactive": False,
                    "supported_prompts": ["none"],
                    "supported_inputs": ["full_image"],
                    "supported_geometric_outputs": ["bbox"],
                }
            ],
            "pools": {"models": {"cap": 1}},
            "resource": {"device": "cpu", "memory_mb": 512, "gpu_memory_mb": 0},
            "asset_manifest_sha256": "b" * 64,
            "allowed_asset_sources": ["https://example.com"],
            "managed_model_compatibility": [],
        }
    )


async def _prepare_with_singleton_pool(
    db_session: AsyncSession,
    *,
    pool_enabled: bool,
    member_draining: bool,
):
    topology = InferenceTopologyData(db_session)
    inst_id = uuid4()
    prep = PreparePluginInstallation(
        installation_id=inst_id,
        name=f"PoolSnap-{inst_id.hex[:6]}",
        url=f"http://127.0.0.1:18300/{inst_id.hex[:8]}",
        auth_token="s" * 48,
        manifest=_cpu_manifest(),
        resource=PluginResourceBinding(logical_device="cpu"),
    )
    prepared = await topology.prepare_plugin_installation(prep)
    existing_pool = await topology.pool_for_registry(inst_id)
    if existing_pool is not None:
        pool_id = existing_pool.id
        if existing_pool.capability_fingerprint is None:
            await db_session.execute(
                text(
                    "UPDATE public.ml_backend_service_pools "
                    "SET capability_fingerprint = :fp WHERE id = :pid"
                ),
                {"fp": "fp-" + "a" * 61, "pid": pool_id},
            )
            await db_session.flush()
    else:
        pool_id = uuid4()
        await topology.create_singleton_pool(
            inst_id,
            pool_id,
            f"pool-{inst_id.hex[:6]}",
            {"models": [{"id": "detect"}]},
            "fp-" + "a" * 61,
        )
        await topology.create_singleton_member(inst_id, pool_id, uuid4())
    await topology.patch_pool(pool_id, {"enabled": pool_enabled})
    if member_draining:
        await topology.drain_member(pool_id, inst_id)
    return topology, prepared, pool_id


@pytest.mark.parametrize(
    ("pre_enabled", "pre_draining"),
    [
        (True, True),
        (
            False,
            False,
        ),
        (
            True,
            False,
        ),
    ],
)
async def test_recovery_restores_exact_pool_enabled_and_member_traffic_state(
    db_session: AsyncSession, pre_enabled: bool, pre_draining: bool
):
    topology, prepared, pool_id = await _prepare_with_singleton_pool(
        db_session, pool_enabled=pre_enabled, member_draining=pre_draining
    )
    inst_id = prepared.registry_id

    pool_before = await topology.pool_for_registry(inst_id)
    assert pool_before is not None
    member_before = (await topology.pool_members(pool_id))[0]
    snapshot = {
        "pool_id": str(pool_before.id),
        "pool_enabled": bool(pool_before.enabled),
        "member_traffic_state": str(member_before.traffic_state),
    }

    await topology.drain_member(pool_id, inst_id)

    await _restore_pool_snapshot_after_recovery(topology, inst_id, snapshot)

    pool_after = await topology.pool_for_registry(inst_id)
    member_after = (await topology.pool_members(pool_id))[0]
    assert pool_after is not None
    assert pool_after.enabled is pre_enabled
    assert member_after.traffic_state == ("draining" if pre_draining else "active")


async def test_recovery_activate_rejects_when_desired_state_stopped_concurrently(
    db_session: AsyncSession,
):
    topology = InferenceTopologyData(db_session)
    node_id = uuid4()
    await topology.register_plugin_deploy_node(
        node_id=node_id,
        deployment=f"rec-node-{uuid4().hex[:6]}",
        token_sha256=hashlib.sha256(b"rec-secret").hexdigest(),
    )
    inst_id = uuid4()
    prep = PreparePluginInstallation(
        installation_id=inst_id,
        name=f"ConcurrentStop-{inst_id.hex[:6]}",
        url=f"http://127.0.0.1:18301/{inst_id.hex[:8]}",
        auth_token="s" * 48,
        manifest=_cpu_manifest(),
        resource=PluginResourceBinding(logical_device="cpu"),
    )
    prepared = await topology.prepare_plugin_installation(prep)
    launch = {
        "installation_id": str(inst_id),
        "registry_id": str(inst_id),
        "artifact": prep.manifest.artifact,
        "image_id": "sha256:" + "1" * 64,
        "container_id": "2" * 64,
        "resource": prep.resource.model_dump(mode="json"),
        "host_boot_id": str(uuid4()),
    }
    rec = await topology.command_plugin_installation(
        inst_id, prepared.installation.revision, "record_launch", launch
    )
    with pytest.raises(ValueError, match="desired_state is not running"):
        await topology.command_plugin_installation(
            inst_id,
            rec.installation.revision,
            "activate",
            {
                **launch,
                "endpoint": prep.url,
                "boot_id": "boot-new",
                "control_epoch": None,
                "owner_node_id": str(node_id),
                "require_desired_running": True,
            },
        )


async def test_activation_clears_recovery_pool_snapshot_for_subsequent_recoveries(
    db_session: AsyncSession,
):
    topology, prepared, pool_id = await _prepare_with_singleton_pool(
        db_session, pool_enabled=True, member_draining=False
    )
    inst_id = prepared.registry_id
    node_id = uuid4()
    await topology.register_plugin_deploy_node(
        node_id=node_id,
        deployment=f"snap-node-{uuid4().hex[:6]}",
        token_sha256=hashlib.sha256(b"snap-secret").hexdigest(),
    )
    launch = {
        "installation_id": str(inst_id),
        "registry_id": str(inst_id),
        "artifact": prepared.installation.manifest.artifact,
        "image_id": "sha256:" + "1" * 64,
        "container_id": "5" * 64,
        "resource": prepared.installation.resource.model_dump(mode="json"),
        "host_boot_id": str(uuid4()),
    }
    rec = await topology.command_plugin_installation(
        inst_id, prepared.installation.revision, "record_launch", launch
    )
    obs = await topology.command_plugin_installation(
        inst_id,
        rec.installation.revision,
        "record_activation_phase",
        {
            "phase": "endpoint_observed",
            "context": {
                "container_id": launch["container_id"],
                "boot_id": "boot-1",
                "endpoint": f"http://127.0.0.1:18300/{inst_id.hex[:8]}",
                "recovery_pool_snapshot": {
                    "operation_id": str(uuid4()),
                    "pool_id": str(pool_id),
                    "pool_enabled": True,
                    "member_traffic_state": "active",
                },
            },
        },
    )
    evidence_mid = await topology.get_plugin_installation_evidence(inst_id)
    assert isinstance(
        evidence_mid["activation_context"].get("recovery_pool_snapshot"), dict
    )
    reg = await topology.registry_facts(inst_id)
    assert reg is not None
    await topology.command_plugin_installation(
        inst_id,
        obs.installation.revision,
        "activate",
        {
            **launch,
            "endpoint": reg.url,
            "boot_id": "boot-1",
            "control_epoch": None,
            "owner_node_id": str(node_id),
        },
    )
    evidence_after = await topology.get_plugin_installation_evidence(inst_id)
    assert "recovery_pool_snapshot" not in evidence_after["activation_context"]
