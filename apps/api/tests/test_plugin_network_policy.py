"""Plugin network policy default vs strict profiles, database allowlists, and SSRF boundaries."""

from __future__ import annotations

from uuid import uuid4

import pytest

from yoao_inference.host_guard import (
    InferenceAllowlistInvalid,
    InferenceHostDenied,
    resolve_inference_security_profile,
    resolve_pinned_inference_ips,
)
from yoao.contracts.protocol_v2.version import PROTOCOL_VERSION


def _sample_health(challenge: str | None = None) -> dict:
    return {
        "ok": True,
        "ready": True,
        "model_version": "1.2.0",
        "compute": {
            "configured_device": "cpu",
            "effective_device": "cpu",
            "cpu_fallback_supported": False,
        },
        "pool_topology": {"default": {"cap": 1}},
        "residency": {
            "state": "unloaded",
            "gpu_loaded": False,
            "active_requests": 0,
            "builders": 0,
            "borrowers": 0,
            "draining": False,
            "evictable": False,
            "generation": None,
            "pools": {
                "default": {
                    "resident": False,
                    "device": None,
                    "provider": None,
                }
            },
            "boot_id": "boot-w2-unit-001",
            "lifecycle_gate": "legacy",
            "control_epoch": None,
            "identity": None,
        },
    }


def _sample_setup() -> dict:
    return {
        "protocol_version": PROTOCOL_VERSION,
        "plugin_identity": {"plugin_id": "yoao.yolo", "version": "1.2.0"},
        "runtime_info": {"device": "cpu"},
        "pool_topology": {"default": {"cap": 1}},
        "models": [
            {
                "id": "yolo11n",
                "display_name": "YOLO11n",
                "task": "detect",
                "is_interactive": False,
                "supported_prompts": ["none"],
                "supported_inputs": ["full_image"],
                "supported_geometric_outputs": ["bbox"],
                "resource_profile": {"device": "cpu"},
            }
        ],
    }


@pytest.mark.asyncio
async def test_database_allowlists_wiped_and_tokenless_direct_plugin_allowed(
    db_session,
):
    from sqlalchemy import text
    from app.services.inference_topology_data import InferenceTopologyData
    from yoao.contracts.inference.plugin import RegisterDirectPluginRequest

    remaining = (
        await db_session.execute(
            text(
                "SELECT key FROM public.system_settings WHERE key IN ("
                "'inference_plugin_private_host_allowlist',"
                "'inference_plugin_loopback_host_allowlist',"
                "'personal_notification_egress_host_allowlist',"
                "'plugin_catalog_source_host_allowlist'"
                ")"
            )
        )
    ).all()
    assert remaining == []

    topology = InferenceTopologyData(db_session)
    inst_id = uuid4()
    from app.services.plugin_installation_observation import (
        derive_direct_plugin_observation,
    )
    from yoao_inference.backend_transport import GPU_HEALTH_CHALLENGE_ECHO_MARKER

    request = RegisterDirectPluginRequest(
        installation_id=inst_id,
        name="tokenless-local-yolo",
        url=f"http://127.0.0.1:18003/{inst_id}",
    )
    challenge = "b" * 64
    evidence = derive_direct_plugin_observation(
        request,
        endpoint=request.url,
        challenge=challenge,
        healthy=True,
        health={**_sample_health(), GPU_HEALTH_CHALLENGE_ECHO_MARKER: challenge},
        setup=_sample_setup(),
    )
    prepared = await topology.prepare_direct_plugin_installation(
        inst_id, request, evidence
    )
    assert prepared.registry_id == inst_id
    facts = await topology.registry_facts(inst_id)
    assert facts is not None
    assert facts.auth_method == "none"
    assert facts.credential_configured is False

    control = uuid4()
    await db_session.execute(
        text("""
            INSERT INTO yoao_inference_routing_v1.controls
                (id, registry_id, kind, phase, new_epoch, challenge, config_revision, realm)
            SELECT :control, registry_id, 'epoch', 'prepared', gen_random_uuid(),
                   repeat('a', 64), config_revision, realm
            FROM yoao_inference_routing_v1.registry_state WHERE registry_id = :id
        """),
        {"id": inst_id, "control": control},
    )
    cancelled = await topology.command_plugin_installation(
        inst_id, prepared.installation.revision, "cancel_prepared"
    )
    assert cancelled.installation.status == "retired"
    assert await topology.registry_url_owner(request.url) is None
    replacement = await topology.prepare_direct_plugin_installation(
        uuid4(), request, evidence
    )
    assert replacement.registry_id != inst_id
    lifecycle = await topology.get_plugin_installation_evidence(inst_id)
    assert lifecycle["cancelled_control_id"] == str(control)


def test_network_policy_default_vs_strict_and_ssrf_boundaries():
    assert resolve_inference_security_profile("default") == "default"
    assert resolve_inference_security_profile("strict") == "strict"
    with pytest.raises(InferenceAllowlistInvalid):
        resolve_inference_security_profile("lan")

    for ok_default in (
        "http://127.0.0.1:8003",
        "http://[::1]:8003",
        "http://10.0.0.5:8003",
        "http://172.16.2.10:8003",
        "http://192.168.1.9:8003",
    ):
        _, ips = resolve_pinned_inference_ips(ok_default, security_profile="default")
        assert len(ips) == 1

    for denied_strict in (
        "http://127.0.0.1:8003",
        "http://10.0.0.5:8003",
        "http://192.168.1.9:8003",
    ):
        with pytest.raises(InferenceHostDenied):
            resolve_pinned_inference_ips(denied_strict, security_profile="strict")

    assert resolve_pinned_inference_ips(
        "http://10.0.0.5:8003",
        security_profile="strict",
        trusted_internal_networks=("10.0.0.0/24",),
    ) == ("10.0.0.5", ["10.0.0.5"])

    with pytest.raises(InferenceHostDenied):
        resolve_pinned_inference_ips(
            "http://api.example.com",
            security_profile="default",
            resolver=lambda _h: ["93.184.216.34"],
        )
    assert resolve_pinned_inference_ips(
        "https://api.example.com",
        security_profile="default",
        resolver=lambda _h: ["93.184.216.34"],
    ) == ("api.example.com", ["93.184.216.34"])

    with pytest.raises(InferenceHostDenied):
        resolve_pinned_inference_ips(
            "https://rebind.example.com",
            security_profile="default",
            resolver=lambda _h: ["93.184.216.34", "192.168.1.5"],
        )

    for always_blocked in (
        "http://169.254.169.254/latest/meta-data/",
        "http://100.100.100.200/latest/meta-data/",
        "http://100.64.0.10:8000",
        "http://[::ffff:127.0.0.1]:8000",
        "http://[::ffff:169.254.169.254]:8000",
        "http://[64:ff9b::10.0.0.5]:8000",
    ):
        with pytest.raises(InferenceHostDenied):
            resolve_pinned_inference_ips(
                always_blocked,
                security_profile="default",
            )
