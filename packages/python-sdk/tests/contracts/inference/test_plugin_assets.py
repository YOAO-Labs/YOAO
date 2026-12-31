from copy import deepcopy
import hashlib
from uuid import uuid4

import pytest
from pydantic import ValidationError

from yoao.contracts.inference.plugin_assets import (
    PluginAssetApprovalState,
    PluginAssetApprovalUpdate,
    PluginAssetDescriptor,
    PluginWeightPlan,
    PluginWeightRequest,
    plugin_asset_reason,
    resolve_plugin_selection,
)


@pytest.mark.parametrize(
    "repo,filename", [("sam3", "sam3.pt"), ("sam3.1", "sam3.1_multiplex.pt")]
)
def test_sam_local_consent_is_bound_to_license_and_pinned_origin(repo, filename):
    asset = {"path": f"models/{filename}", "sha256": "f" * 64, "size_bytes": 12}
    origin = f"https://huggingface.co/facebook/{repo}/blob/"
    choice = {"model_id": "detect", "variants": {"model_variant": repo}}

    def resolve(**overrides):
        spec = dict(
            asset,
            id=filename,
            license="SAM License",
            auth_scope="gated:huggingface",
            redistributable=False,
            source_url=origin + "a" * 40 + "/" + filename,
            license_terms=origin + "main/LICENSE",
        )
        plan = PluginWeightPlan(
            weights=[{**spec, **overrides}],
            selections=[dict(choice, asset_free=False, assets=[asset])],
        )
        descriptor = plan.descriptor("sam3", "1")
        state = PluginAssetApprovalState(
            revision=1,
            decision=PluginAssetApprovalUpdate(
                expected_revision=0,
                expected_installation_revision=2,
                descriptor=descriptor,
                descriptor_sha256=descriptor.sha256(),
                approved=[],
                inventory=[],
                runtime_instance_id="boot",
            ),
        )
        return PluginWeightRequest(
            expected_asset_revision=1,
            descriptor_sha256=descriptor.sha256(),
            approved=[choice],
            accepted_licenses=["SAM License"],
        ).resolve(plan, state)

    assert [weight.path for weight in resolve()] == [asset["path"]]
    for patch in (
        {"redistributable": True},
        {"auth_scope": "public"},
        {"source_url": origin + "main/" + filename},
        {"license_terms": "https://example.org/license"},
    ):
        with pytest.raises(ValueError, match="许可"):
            resolve(**patch)


def test_on_demand_consent_is_bound_to_plan_revision_and_exact_choices():
    asset = {"path": "models/yolo11n.pt", "sha256": "f" * 64, "size_bytes": 12}
    license_id = "AGPL-3.0-only"
    plan = PluginWeightPlan(
        weights=[
            dict(
                asset,
                id="yolo11n",
                license=license_id,
                auth_scope="license:agpl-3.0",
                redistributable=False,
                source_url="https://github.com/ultralytics/assets/releases/download/v8.4.0/yolo11n.pt",
            )
        ],
        selections=[
            dict(
                model_id="detect",
                variants={"size": size},
                asset_free=False,
                assets=[asset],
            )
            for size in ("n", "default")
        ],
    )
    descriptor = plan.descriptor("yolo", "1")
    decision = PluginAssetApprovalUpdate(
        expected_revision=0,
        expected_installation_revision=2,
        descriptor=descriptor,
        descriptor_sha256=descriptor.sha256(),
        approved=[],
        inventory=[],
        runtime_instance_id="boot",
    )
    state = PluginAssetApprovalState(revision=1, decision=decision)
    choices = [
        {"model_id": s.model_id, "variants": s.variants} for s in plan.selections
    ]
    request = PluginWeightRequest(
        expected_asset_revision=1,
        descriptor_sha256=descriptor.sha256(),
        approved=choices,
        accepted_licenses=[license_id],
    )
    files = request.resolve(plan, state)
    assert [f.path for f in files] == ["models/yolo11n.pt"]
    update = request.approval(state, files, 2, uuid4())
    approved = PluginAssetApprovalState(revision=2, decision=update)
    with pytest.raises(ValueError, match="已变更"):
        request.resolve(plan, approved)
    for patch in (
        {"accepted_licenses": []},
        {"approved": [choices[0]] * 2},
        {"approved": [{"model_id": "detect", "variants": {"size": "unknown"}}]},
    ):
        invalid = PluginWeightRequest.model_validate(
            {**request.model_dump(), **patch, "expected_asset_revision": 2}
        )
        with pytest.raises(ValueError):
            invalid.resolve(plan, approved)
    revoke = PluginWeightRequest(
        expected_asset_revision=2,
        descriptor_sha256=descriptor.sha256(),
        approved=[],
        accepted_licenses=[],
    )
    revoked = revoke.approval(approved, revoke.resolve(plan, approved), 2, uuid4())
    assert revoked.inventory == update.inventory and not revoked.approved
    next_descriptor = plan.descriptor("yolo", "2")
    candidate = PluginAssetApprovalState(
        revision=1,
        decision=decision.model_copy(
            update={
                "descriptor": next_descriptor,
                "descriptor_sha256": next_descriptor.sha256(),
                "runtime_instance_id": "new-boot",
            }
        ),
    )
    carry = PluginWeightRequest.for_update(plan, approved, 2, candidate)
    result = carry.approval(candidate, carry.resolve(plan, candidate), 3, uuid4())
    assert result.approved == update.approved
    assert result.runtime_instance_id == "new-boot"
    assert result.descriptor.plugin_version == "2"
    for previous, revision, target in (
        (approved, 1, candidate),
        (PluginAssetApprovalState(revision=3, decision=revoked), 3, candidate),
        (approved, 2, approved),
    ):
        with pytest.raises(ValueError):
            PluginWeightRequest.for_update(plan, previous, revision, target)
    for change in (
        {"license": "unverified"},
        {"redistributable": True},
        {"source_url": "https://example.org/yolo11n.pt"},
    ):
        modified = plan.model_dump()
        modified["weights"][0].update(change)
        other = PluginWeightPlan.model_validate(modified)
        with pytest.raises(ValueError, match="已变更"):
            request.resolve(other, state)
        desc = other.descriptor("yolo", "1")
        changed = decision.model_copy(
            update={"descriptor": desc, "descriptor_sha256": desc.sha256()}
        )
        with pytest.raises(ValueError):
            PluginWeightRequest.for_update(
                other,
                approved,
                2,
                PluginAssetApprovalState(revision=1, decision=changed),
            )
        acknowledged = request.model_copy(
            update={
                "descriptor_sha256": desc.sha256(),
                "accepted_licenses": [other.weights[0].license],
            }
        )
        with pytest.raises(ValueError, match="未核实|来源"):
            acknowledged.resolve(
                other, PluginAssetApprovalState(revision=1, decision=changed)
            )


def example():
    asset = {
        "path": "models/a.bin",
        "sha256": hashlib.sha256(b"asset").hexdigest(),
        "size_bytes": 5,
    }
    descriptor = PluginAssetDescriptor.model_validate(
        {
            "schema_version": 1,
            "plugin_id": "example",
            "plugin_version": "1",
            "artifact": "example/model@sha256:" + "a" * 64,
            "asset_manifest_sha256": "b" * 64,
            "selections": [
                {
                    "model_id": "detect",
                    "variants": {"size": "small"},
                    "asset_free": False,
                    "assets": [asset],
                },
                {
                    "model_id": "detect",
                    "variants": {"size": "large"},
                    "asset_free": False,
                    "assets": [asset],
                },
                {
                    "model_id": "custom",
                    "variants": {},
                    "asset_free": True,
                    "assets": [],
                },
            ],
        }
    )
    update = PluginAssetApprovalUpdate.model_validate(
        {
            "expected_revision": 0,
            "expected_installation_revision": 3,
            "descriptor": descriptor,
            "descriptor_sha256": descriptor.sha256(),
            "approved": [{"model_id": "detect", "variants": {"size": "small"}}],
            "inventory": [asset],
            "container_id": "c" * 64,
            "image_id": "sha256:" + "d" * 64,
        }
    )
    extra = {
        "plugin": {
            "manifest": {
                "plugin_id": "example",
                "version": "1",
                "artifact": descriptor.artifact,
                "asset_manifest_sha256": descriptor.asset_manifest_sha256,
            }
        },
        "plugin_lifecycle": {
            "launch": {"container_id": update.container_id, "image_id": update.image_id}
        },
    }
    return descriptor, update, extra


def test_approval_is_per_exact_selection_and_measured_inventory():
    descriptor, update, extra = example()
    state = {"revision": 1, "decision": update.model_dump(mode="json")}
    assert plugin_asset_reason(extra, state, "detect", {"size": "small"}) is None
    assert (
        plugin_asset_reason(extra, state, "detect", {"size": "large"})
        == "plugin_asset_unapproved"
    )
    assert plugin_asset_reason(extra, state, "custom", {}) == "plugin_asset_unapproved"
    unavailable = deepcopy(state)
    unavailable["decision"]["inventory"] = []
    assert (
        plugin_asset_reason(extra, unavailable, "detect", {"size": "small"})
        == "plugin_asset_unavailable"
    )
    replaced = deepcopy(extra)
    replaced["plugin_lifecycle"]["launch"]["container_id"] = "e" * 64
    assert (
        plugin_asset_reason(replaced, state, "detect", {"size": "small"})
        == "plugin_asset_unavailable"
    )
    assert plugin_asset_reason({}, None, None, {}) is None


def test_invalid_assets_cannot_be_described_or_claimed_as_inventory():
    descriptor, update, _ = example()
    raw = descriptor.model_dump(mode="json")
    raw["selections"][0]["assets"][0]["path"] = "../outside"
    with pytest.raises(ValidationError):
        PluginAssetDescriptor.model_validate(raw)
    raw = descriptor.model_dump(mode="json")
    raw["selections"][0]["asset_free"] = True
    with pytest.raises(ValidationError):
        PluginAssetDescriptor.model_validate(raw)
    body = update.model_dump(mode="json")
    body["inventory"][0]["sha256"] = "f" * 64
    with pytest.raises(ValidationError):
        PluginAssetApprovalUpdate.model_validate(body)


def test_default_variant_resolves_to_the_real_advertised_selection():
    health = {
        "capabilities": {
            "models": [
                {
                    "id": "detect",
                    "task": "detect",
                    "supported_variants": [
                        {
                            "key": "size",
                            "variants": [{"value": "small"}, {"value": "large"}],
                        }
                    ],
                    "default_variants": {"size": "small"},
                }
            ]
        }
    }
    assert resolve_plugin_selection(health, {"task": "detect"}) == (
        "detect",
        {"size": "small"},
    )
    assert resolve_plugin_selection(
        health, {"model_id": "detect", "model_variants": {"size": "large"}}
    ) == ("detect", {"size": "large"})
    assert resolve_plugin_selection(
        health, {"model_id": "detect", "model_variants": {"size": "unknown"}}
    ) == (None, {})


def test_legacy_text_selects_only_the_advertised_output_model():
    health = {
        "capabilities": {
            "models": [
                {
                    "id": "detection",
                    "task": "detect",
                    "supported_text_outputs": ["box"],
                    "supported_variants": [
                        {"key": "dino_variant", "variants": [{"value": "T"}]}
                    ],
                    "default_variants": {"dino_variant": "T"},
                },
                {
                    "id": "segmentation",
                    "task": "segment",
                    "supported_text_outputs": ["mask", "both"],
                    "supported_variants": [
                        {"key": "sam_variant", "variants": [{"value": "tiny"}]},
                        {"key": "dino_variant", "variants": [{"value": "T"}]},
                    ],
                    "default_variants": {"sam_variant": "tiny", "dino_variant": "T"},
                },
            ]
        }
    }
    assert resolve_plugin_selection(health, {"type": "text", "output": "box"}) == (
        "detection",
        {"dino_variant": "T"},
    )
    for output in ("mask", "both"):
        assert resolve_plugin_selection(health, {"type": "text", "output": output}) == (
            "segmentation",
            {"sam_variant": "tiny", "dino_variant": "T"},
        )
    assert resolve_plugin_selection(health, {"type": "text", "output": "unknown"}) == (
        None,
        {},
    )
    health["capabilities"]["models"].append(
        {**health["capabilities"]["models"][1], "id": "another-segmentation"}
    )
    assert resolve_plugin_selection(health, {"type": "text", "output": "mask"}) == (
        None,
        {},
    )


def test_direct_plugin_asset_approval_bypass_and_opt_in_manifest():
    from yoao.contracts.inference.plugin_assets import (
        PluginAssetApprovalState,
        PluginAssetApprovalUpdate,
        PluginAssetDescriptor,
        plugin_asset_reason,
        plugin_requires_asset_approval,
    )

    direct_without_assets = {
        "plugin": {
            "execution_mode": "direct",
            "manifest": {
                "plugin_id": "direct.seg",
                "version": "1.0",
                "execution_mode": "direct",
                "artifact": None,
                "asset_manifest_sha256": None,
            },
        }
    }
    assert plugin_requires_asset_approval(direct_without_assets) is False
    assert (
        plugin_asset_reason(
            direct_without_assets,
            PluginAssetApprovalState(revision=0, decision=None).model_dump(mode="json"),
            "seg",
            {},
        )
        is None
    )

    container_plugin = {
        "plugin": {
            "execution_mode": "container",
            "manifest": {
                "plugin_id": "ctr.det",
                "version": "1.0",
                "execution_mode": "container",
                "artifact": "example/det@sha256:" + "a" * 64,
                "asset_manifest_sha256": "b" * 64,
            },
        }
    }
    assert plugin_requires_asset_approval(container_plugin) is True
    assert (
        plugin_asset_reason(
            container_plugin,
            PluginAssetApprovalState(revision=0, decision=None).model_dump(mode="json"),
            "det",
            {},
        )
        == "plugin_asset_unapproved"
    )

    direct_with_manifest = {
        "plugin": {
            "execution_mode": "direct",
            "manifest": {
                "plugin_id": "direct.managed",
                "version": "1.0",
                "execution_mode": "direct",
                "artifact": None,
                "asset_manifest_sha256": "c" * 64,
            },
        },
        "plugin_lifecycle": {
            "activation": {"boot_id": "direct-boot-42"},
        },
    }
    assert plugin_requires_asset_approval(direct_with_manifest) is True
    descriptor = PluginAssetDescriptor.model_validate(
        {
            "schema_version": 1,
            "plugin_id": "direct.managed",
            "plugin_version": "1.0",
            "artifact": None,
            "asset_manifest_sha256": "c" * 64,
            "selections": [
                {
                    "model_id": "seg",
                    "variants": {},
                    "asset_free": True,
                    "assets": [],
                }
            ],
        }
    )
    decision = PluginAssetApprovalUpdate.model_validate(
        {
            "expected_revision": 0,
            "expected_installation_revision": 2,
            "descriptor": descriptor.model_dump(mode="json"),
            "descriptor_sha256": descriptor.sha256(),
            "approved": [{"model_id": "seg", "variants": {}}],
            "inventory": [],
            "runtime_instance_id": "direct-boot-42",
        }
    )
    state = PluginAssetApprovalState(revision=1, decision=decision).model_dump(
        mode="json"
    )
    assert plugin_asset_reason(direct_with_manifest, state, "seg", {}) is None

    stale_boot = {
        **direct_with_manifest,
        "plugin_lifecycle": {"activation": {"boot_id": "direct-boot-99"}},
    }
    assert (
        plugin_asset_reason(stale_boot, state, "seg", {}) == "plugin_asset_unavailable"
    )
