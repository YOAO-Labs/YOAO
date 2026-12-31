"""Installation-scoped pretrained selection descriptors and approval facts."""

from __future__ import annotations

import hashlib
import json
from pathlib import PurePosixPath
import re
from typing import Literal
from uuid import UUID

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictStr,
    model_validator,
)


class PluginAsset(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    size_bytes: int = Field(gt=0, strict=True)
    path: StrictStr = Field(min_length=1, max_length=1024)

    @model_validator(mode="after")
    def canonical_path(self):
        path = PurePosixPath(self.path)
        if (
            "\\" in self.path
            or "\x00" in self.path
            or path.is_absolute()
            or any(part in {"", ".", ".."} for part in self.path.split("/"))
            or str(path) != self.path
        ):
            raise ValueError("asset path must be canonical and data-directory relative")
        return self


class PluginAssetSelection(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    model_id: StrictStr = Field(min_length=1, max_length=128)
    variants: dict[StrictStr, StrictStr]
    asset_free: StrictBool
    assets: list[PluginAsset]

    @model_validator(mode="after")
    def validate_selection(self):
        strings = [self.model_id, *self.variants.keys(), *self.variants.values()]
        if any(not item or item.strip() != item for item in strings):
            raise ValueError("model and variant strings must be canonical")
        if self.asset_free != (not self.assets):
            raise ValueError(
                "asset-free selection must contain no assets and vice versa"
            )
        if len({item.path for item in self.assets}) != len(self.assets):
            raise ValueError("duplicate asset path")
        return self


class PluginAssetDescriptor(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    schema_version: Literal[1]
    plugin_id: StrictStr = Field(min_length=1)
    plugin_version: StrictStr = Field(min_length=1)
    artifact: StrictStr | None = Field(min_length=1)
    asset_manifest_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    selections: list[PluginAssetSelection] = Field(min_length=1)

    @model_validator(mode="after")
    def unique_selections(self):
        keys = [
            (item.model_id, tuple(sorted(item.variants.items())))
            for item in self.selections
        ]
        if len(keys) != len(set(keys)):
            raise ValueError("duplicate model selection")
        paths = {}
        for selection in self.selections:
            for asset in selection.assets:
                identity = (asset.sha256, asset.size_bytes)
                if asset.path in paths and paths[asset.path] != identity:
                    raise ValueError("asset path has conflicting identities")
                paths[asset.path] = identity
        return self

    def sha256(self) -> str:
        canonical = json.dumps(
            self.model_dump(mode="json"),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=True,
            allow_nan=False,
        ).encode("utf-8")
        return hashlib.sha256(canonical).hexdigest()


class PluginSelectionKey(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    model_id: StrictStr = Field(min_length=1, max_length=128)
    variants: dict[StrictStr, StrictStr]


class PluginAssetChoices(BaseModel):
    model_config = ConfigDict(extra="forbid")

    approved: list[PluginSelectionKey]


class PluginAssetApprovalUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    expected_revision: int = Field(ge=0, strict=True)
    expected_installation_revision: int = Field(ge=1, strict=True)
    descriptor: PluginAssetDescriptor
    descriptor_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    approved: list[PluginSelectionKey]
    inventory: list[PluginAsset]
    weight_job_id: UUID | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    container_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    image_id: str | None = Field(default=None, pattern=r"^sha256:[0-9a-f]{64}$")
    runtime_instance_id: StrictStr | None = Field(
        default=None, min_length=1, max_length=128
    )

    @model_validator(mode="after")
    def validate_update(self):
        container_bound = (
            self.container_id is not None
            and self.image_id is not None
            and self.descriptor.artifact is not None
            and self.runtime_instance_id is None
        )
        direct_bound = (
            self.runtime_instance_id is not None
            and self.runtime_instance_id.strip() == self.runtime_instance_id
            and self.container_id is None
            and self.image_id is None
            and self.descriptor.artifact is None
        )
        if not (container_bound or direct_bound):
            raise ValueError(
                "asset approval must bind either container launch identity or direct runtime_instance_id"
            )
        if self.descriptor.sha256() != self.descriptor_sha256:
            raise ValueError("descriptor digest differs")
        selections = {
            (item.model_id, tuple(sorted(item.variants.items())))
            for item in self.descriptor.selections
        }
        approved = [
            (item.model_id, tuple(sorted(item.variants.items())))
            for item in self.approved
        ]
        if len(approved) != len(set(approved)) or not set(approved) <= selections:
            raise ValueError("approved selections must be unique descriptor entries")
        expected = {
            asset.path: asset
            for selection in self.descriptor.selections
            for asset in selection.assets
        }
        paths = [asset.path for asset in self.inventory]
        if len(paths) != len(set(paths)) or any(
            expected.get(asset.path) != asset for asset in self.inventory
        ):
            raise ValueError(
                "inventory must contain unique measured descriptor identities"
            )
        return self


class PluginAssetApprovalState(BaseModel):
    model_config = ConfigDict(extra="forbid")

    revision: int = Field(ge=0, strict=True)
    decision: PluginAssetApprovalUpdate | None


class PluginWeight(PluginAsset):
    id: StrictStr = Field(min_length=1, max_length=256)
    license: StrictStr = Field(min_length=1, max_length=128)
    auth_scope: StrictStr = Field(min_length=1, max_length=128)
    redistributable: StrictBool
    license_terms: StrictStr | None = Field(default=None, max_length=2048)
    source_url: StrictStr = Field(min_length=1, max_length=2048)
    acquisition_instructions: StrictStr | None = Field(default=None, max_length=2048)

    def asset(self) -> PluginAsset:
        return PluginAsset(
            path=self.path, size_bytes=self.size_bytes, sha256=self.sha256
        )


class PluginWeightPlan(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    weights: list[PluginWeight] = Field(min_length=1, max_length=512)
    selections: list[PluginAssetSelection] = Field(min_length=1, max_length=1024)

    @model_validator(mode="after")
    def validate_inventory(self):
        inventory = {w.path: w.asset() for w in self.weights}
        if len(inventory) != len(self.weights) or len(
            {w.id for w in self.weights}
        ) != len(self.weights):
            raise ValueError("duplicate weight path or id")
        for weight in self.weights:
            if not weight.path.startswith("models/"):
                raise ValueError("weights must reside under models/")
        referenced = set()
        for selection in self.selections:
            if selection.asset_free:
                raise ValueError("weight plan selections must reference weights")
            for asset in selection.assets:
                if inventory.get(asset.path) != asset:
                    raise ValueError("selection does not match pinned weight")
                referenced.add(asset.path)
        if referenced != inventory.keys():
            raise ValueError("unreferenced weight")
        return self

    def selected_weights(
        self, approved: list[PluginSelectionKey]
    ) -> list[PluginWeight]:
        keys = {
            (item.model_id, tuple(sorted(item.variants.items()))) for item in approved
        }
        selected = [
            s
            for s in self.selections
            if (s.model_id, tuple(sorted(s.variants.items()))) in keys
        ]
        if len(selected) != len(approved):
            raise ValueError("所选模型规格重复或不在安装清单内")
        paths = {a.path for s in selected for a in s.assets}
        return [w for w in self.weights if w.path in paths]

    def descriptor(self, plugin_id: str, version: str) -> PluginAssetDescriptor:
        canonical = json.dumps(
            self.model_dump(mode="json", exclude_none=True),
            sort_keys=True,
            separators=(",", ":"),
        ).encode()
        return PluginAssetDescriptor(
            schema_version=1,
            plugin_id=plugin_id,
            plugin_version=version,
            artifact=None,
            asset_manifest_sha256=hashlib.sha256(canonical).hexdigest(),
            selections=self.selections,
        )


class PluginWeightRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    expected_asset_revision: int = Field(ge=1, strict=True)
    descriptor_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    approved: list[PluginSelectionKey] = Field(max_length=1024)
    accepted_licenses: list[StrictStr] = Field(max_length=128)

    @classmethod
    def for_update(
        cls,
        plan: PluginWeightPlan,
        previous: PluginAssetApprovalState,
        expected_asset_revision: int,
        candidate: PluginAssetApprovalState,
    ) -> PluginWeightRequest:
        source = previous.decision
        target = candidate.decision
        if (
            previous.revision != expected_asset_revision
            or source is None
            or not source.approved
            or source.weight_job_id is None
            or candidate.revision != 1
            or target is None
            or target.approved
            or target.inventory
            or source.descriptor.plugin_id != target.descriptor.plugin_id
            or source.descriptor.asset_manifest_sha256
            != target.descriptor.asset_manifest_sha256
        ):
            raise ValueError("权重清单或授权已变化，无法沿用原实例授权")
        weights = plan.selected_weights(source.approved)
        return cls(
            expected_asset_revision=candidate.revision,
            descriptor_sha256=target.descriptor_sha256,
            approved=source.approved,
            accepted_licenses=sorted({w.license for w in weights}),
        )

    def resolve(
        self, plan: PluginWeightPlan, state: PluginAssetApprovalState
    ) -> list[PluginWeight]:
        decision = state.decision
        if (
            decision is None
            or state.revision != self.expected_asset_revision
            or decision.descriptor_sha256 != self.descriptor_sha256
            or decision.descriptor
            != plan.descriptor(
                decision.descriptor.plugin_id, decision.descriptor.plugin_version
            )
        ):
            raise ValueError("权重清单或授权已变更，请刷新实例后重新确认")
        weights = plan.selected_weights(self.approved)
        licenses = {w.license for w in weights}
        if licenses != set(self.accepted_licenses) or len(licenses) != len(
            self.accepted_licenses
        ):
            raise ValueError("请逐项确认所选权重的许可和使用权限")
        for weight in weights:
            policy = (decision.descriptor.plugin_id, weight.license, weight.auth_scope)
            if policy == ("rapidocr", "Apache-2.0", "public"):
                source = r"https://www\.modelscope\.cn/models/RapidAI/RapidOCR/resolve/v\d+\.\d+\.\d+/onnx/"
            elif (
                policy == ("yolo", "AGPL-3.0-only", "license:agpl-3.0")
                and not weight.redistributable
            ):
                source = r"https://github\.com/ultralytics/assets/releases/download/v\d+\.\d+\.\d+/"
            elif (
                policy == ("sam3", "SAM License", "gated:huggingface")
                and not weight.redistributable
                and weight.path in {"models/sam3.pt", "models/sam3.1_multiplex.pt"}
            ):
                repo = "sam3" if weight.path == "models/sam3.pt" else "sam3.1"
                origin = f"https://huggingface.co/facebook/{repo}/blob/"
                if weight.license_terms != origin + "main/LICENSE":
                    raise ValueError(f"权重 {weight.id} 的许可条款与来源不符")
                source = re.escape(origin) + r"[0-9a-f]{40}/"
            else:
                raise ValueError(f"权重 {weight.id} 的许可或授权范围尚未核实")
            if not re.fullmatch(
                source + re.escape(weight.path.removeprefix("models/")),
                weight.source_url,
            ):
                raise ValueError(f"权重 {weight.id} 的下载来源与许可不符")
        return weights

    def approval(
        self,
        state: PluginAssetApprovalState,
        weights: list[PluginWeight],
        installation_revision: int,
        job_id: UUID,
    ) -> PluginAssetApprovalUpdate:
        prior = state.decision
        assert prior is not None
        inventory = {asset.path: asset for asset in prior.inventory}
        inventory.update((w.path, w.asset()) for w in weights)
        return PluginAssetApprovalUpdate(
            expected_revision=state.revision,
            expected_installation_revision=installation_revision,
            descriptor=prior.descriptor,
            descriptor_sha256=self.descriptor_sha256,
            runtime_instance_id=prior.runtime_instance_id,
            approved=self.approved,
            inventory=list(inventory.values()),
            weight_job_id=job_id,
        )


def resolve_plugin_selection(health_meta, context):
    """Resolve advertised defaults without inventing a model or variant."""
    from collections.abc import Mapping
    from .execution import thaw_json

    meta = thaw_json(health_meta or {})
    context = thaw_json(context or {})
    capabilities = meta.get("capabilities") or {}
    models = capabilities.get("models") or []
    if not isinstance(models, list):
        return None, {}
    model_id = context.get("model_id")
    candidates = [
        model
        for model in models
        if isinstance(model, dict)
        and (
            model.get("id") == model_id
            if model_id
            else not context.get("task") or model.get("task") == context.get("task")
        )
    ]
    if len(candidates) > 1 and not model_id and context.get("type") == "text":
        output = context.get("output", "mask")
        candidates = [
            model
            for model in candidates
            if output in (model.get("supported_text_outputs") or [])
        ]
    if len(candidates) != 1 or not isinstance(candidates[0].get("id"), str):
        return None, {}
    model = candidates[0]
    axes = model.get("supported_variants") or []
    supplied = context.get("model_variants") or {}
    if not isinstance(axes, list) or not isinstance(supplied, Mapping):
        return None, {}
    defaults = capabilities.get("default_variants") or {}
    model_defaults = model.get("default_variants") or {}
    if not isinstance(defaults, Mapping) or not isinstance(model_defaults, Mapping):
        return None, {}
    values = {**defaults, **model_defaults, **supplied}
    valid = {}
    for axis in axes:
        if not isinstance(axis, dict) or not isinstance(axis.get("key"), str):
            return None, {}
        key = axis["key"]
        if key in valid or not isinstance(axis.get("variants"), list):
            return None, {}
        valid[key] = [
            item.get("value") for item in axis["variants"] if isinstance(item, dict)
        ]
    if set(supplied) - set(valid) or any(
        values.get(key) not in choices for key, choices in valid.items()
    ):
        return None, {}
    variants = {key: values[key] for key in valid}
    combinations = model.get("variant_combinations") or []
    if combinations and [variants[key] for key in valid] not in combinations:
        return None, {}
    return model["id"], variants


def plugin_requires_asset_approval(extra_params) -> bool:
    """Return False for non-plugin rows and direct plugins without an asset manifest."""
    from collections.abc import Mapping
    from .execution import thaw_json

    if not isinstance(extra_params, Mapping) or "plugin" not in extra_params:
        return False
    plugin = thaw_json(extra_params["plugin"])
    if not isinstance(plugin, Mapping):
        return True
    manifest = plugin.get("manifest")
    if (
        plugin.get("execution_mode") in {"direct", "uv_venv"}
        and isinstance(manifest, Mapping)
        and manifest.get("execution_mode") in {"direct", "uv_venv"}
        and manifest.get("asset_manifest_sha256") is None
    ):
        return False
    return True


def plugin_asset_reason(extra_params, state, model_id, variants):
    """Evaluate one exact selection against current owner state; legacy backends pass."""
    from collections.abc import Mapping
    from pydantic import ValidationError
    from .execution import thaw_json

    if not plugin_requires_asset_approval(extra_params):
        return None
    try:
        decision = PluginAssetApprovalState.model_validate(thaw_json(state)).decision
        if decision is None:
            return "plugin_asset_unapproved"
        plugin = extra_params["plugin"]
        manifest = plugin["manifest"]
        descriptor = decision.descriptor
        uses_runtime_instance = plugin.get("execution_mode") in {"direct", "uv_venv"}
        if (
            descriptor.plugin_id != manifest["plugin_id"]
            or descriptor.plugin_version != manifest["version"]
            or manifest.get("asset_manifest_sha256") is None
            or descriptor.asset_manifest_sha256 != manifest["asset_manifest_sha256"]
        ):
            return "plugin_asset_unavailable"
        if uses_runtime_instance:
            activation = extra_params["plugin_lifecycle"]["activation"]
            if (
                descriptor.artifact is not None
                or manifest.get("artifact") is not None
                or decision.container_id is not None
                or decision.image_id is not None
                or not isinstance(activation.get("boot_id"), str)
                or not activation["boot_id"]
                or decision.runtime_instance_id != activation["boot_id"]
            ):
                return "plugin_asset_unavailable"
        else:
            launch = extra_params["plugin_lifecycle"]["launch"]
            if (
                descriptor.artifact != manifest["artifact"]
                or decision.container_id != launch["container_id"]
                or decision.image_id != launch["image_id"]
                or decision.runtime_instance_id is not None
            ):
                return "plugin_asset_unavailable"
        if not isinstance(model_id, str) or not isinstance(variants, Mapping):
            return "plugin_asset_unapproved"
        selection = next(
            (
                item
                for item in descriptor.selections
                if item.model_id == model_id and item.variants == variants
            ),
            None,
        )
        if selection is None or not any(
            item.model_id == model_id and item.variants == variants
            for item in decision.approved
        ):
            return "plugin_asset_unapproved"
        inventory = {item.path: item for item in decision.inventory}
        if any(inventory.get(item.path) != item for item in selection.assets):
            return "plugin_asset_unavailable"
        return None
    except (KeyError, TypeError, ValidationError):
        return "plugin_asset_unapproved"
