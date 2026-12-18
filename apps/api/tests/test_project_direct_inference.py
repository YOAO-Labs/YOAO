from __future__ import annotations

from uuid import uuid4

import pytest

from app.services.project_direct_inference import (
    ProjectDirectConnectPolicyError,
    ProjectDirectGrant,
    ProjectScopeDeniedError,
    assert_registry_accessible_for_project,
    assign_primary_pool_if_empty_cas,
    filter_global_visible_registries,
    filter_project_visible_registries,
    project_scoped_setup_cache_key,
    redact_endpoint_for_viewer,
    validate_project_direct_connect_policy,
)


def test_project_scope_isolation_and_global_catalog_exclusion() -> None:
    proj_a = uuid4()
    proj_b = uuid4()
    global_reg = ("global-yolo", None)
    private_a = ("proj-a-yolo", proj_a)
    private_b = ("proj-b-yolo", proj_b)

    all_items = [(scope, name) for name, scope in (global_reg, private_a, private_b)]
    assert filter_global_visible_registries(all_items) == ["global-yolo"]
    assert filter_project_visible_registries(all_items, project_id=proj_a) == [
        "global-yolo",
        "proj-a-yolo",
    ]
    assert filter_project_visible_registries(all_items, project_id=proj_b) == [
        "global-yolo",
        "proj-b-yolo",
    ]

    assert_registry_accessible_for_project(
        registry_scope_project_id=None, target_project_id=proj_a
    )
    assert_registry_accessible_for_project(
        registry_scope_project_id=proj_a, target_project_id=proj_a
    )
    with pytest.raises(ProjectScopeDeniedError) as exc:
        assert_registry_accessible_for_project(
            registry_scope_project_id=proj_a, target_project_id=proj_b
        )
    assert str(proj_a) not in str(exc.value)


def test_project_direct_connect_enforces_profile_https_grant_quota_and_privilege_ceiling() -> (
    None
):
    proj_a = uuid4()
    proj_b = uuid4()
    grant_a = ProjectDirectGrant(
        project_id=proj_a,
        scheme="https",
        host="192.168.10.20",
        port=8443,
        base_path="/v2",
        allowed_data_purposes=("inference",),
        max_instances=2,
    )

    with pytest.raises(ProjectDirectConnectPolicyError, match="disabled"):
        validate_project_direct_connect_policy(
            security_profile="strict",
            allow_project_admin_direct_inference=True,
            project_id=proj_a,
            url="https://192.168.10.20:8443/v2",
            requested_data_purposes=["inference"],
            grants=[grant_a],
            current_private_instance_count=0,
            private_host_allowlist=["192.168.10.20"],
            policy_revision="rev-1",
        )

    for bad_kwargs in (
        {"source_tier": "official"},
        {"approved_managed_evaluation": True},
        {
            "approved_managed_model_compatibility": [
                {"framework": "yolo", "format": "pt", "runtime_device": "cpu"}
            ]
        },
        {"asset_manifest_sha256": "a" * 64},
        {"gpu_resource_id": "node/GPU-1"},
        {"url": "http://192.168.10.20:8443/v2"},
        {"url": "https://127.0.0.1:8443/v2"},
        {"url": "https://192.168.10.20:9000/v2"},
        {"url": "https://192.168.10.20:8443/other"},
        {"requested_data_purposes": ["training"]},
        {"current_private_instance_count": 2},
        {"project_id": proj_b},
        {
            "grants": [
                ProjectDirectGrant(
                    project_id=proj_a,
                    scheme="https",
                    host="192.168.10.20",
                    port=8443,
                    base_path="/v2",
                    revoked=True,
                )
            ]
        },
    ):
        kwargs = {
            "security_profile": "lan",
            "allow_project_admin_direct_inference": True,
            "project_id": proj_a,
            "url": "https://192.168.10.20:8443/v2",
            "requested_data_purposes": ["inference"],
            "grants": [grant_a],
            "current_private_instance_count": 0,
            "private_host_allowlist": ["192.168.10.20"],
            "policy_revision": "rev-1",
            **bad_kwargs,
        }
        with pytest.raises(ProjectDirectConnectPolicyError):
            validate_project_direct_connect_policy(**kwargs)

    host, ips = validate_project_direct_connect_policy(
        security_profile="lan",
        allow_project_admin_direct_inference=True,
        project_id=proj_a,
        url="https://192.168.10.20:8443/v2",
        requested_data_purposes=["inference"],
        grants=[grant_a],
        current_private_instance_count=1,
        private_host_allowlist=["192.168.10.20"],
        policy_revision="rev-1",
    )
    assert host == "192.168.10.20"
    assert ips == ["192.168.10.20"]


def test_primary_pool_cas_redaction_and_cross_project_cache_keys() -> None:
    pool_existing = uuid4()
    pool_new = uuid4()
    assert assign_primary_pool_if_empty_cas(None, pool_new) == (pool_new, True)
    assert assign_primary_pool_if_empty_cas(pool_existing, pool_new) == (
        pool_existing,
        False,
    )

    assert (
        redact_endpoint_for_viewer(
            "https://user:secret@192.168.10.20:8443/v2/", is_project_manager=True
        )
        == "https://192.168.10.20:8443/v2"
    )
    assert (
        redact_endpoint_for_viewer(
            "https://192.168.10.20:8443/v2", is_project_manager=False
        )
        is None
    )

    reg_id = uuid4()
    assert project_scoped_setup_cache_key(
        uuid4(), reg_id
    ) != project_scoped_setup_cache_key(uuid4(), reg_id)
