"""Compatibility inspection and upgrade approval diff for plugin UI manifests."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
import json
from typing import Any

from pydantic import ValidationError

from .manifest import PluginUiManifestV1
from .rpc import (
    PLUGIN_UI_CONTEXTS,
    PLUGIN_UI_PROPOSAL_PROTOCOL,
    PLUGIN_UI_RENDERERS,
    PLUGIN_UI_RPC_OUTPUT_KINDS,
    PLUGIN_UI_SLOTS,
    PLUGIN_UI_VIEW_PROTOCOL,
)


@dataclass(frozen=True)
class PluginUiCompatibilityReport:
    compatible: bool
    missing_capabilities: tuple[str, ...]
    unsupported_features: tuple[str, ...]
    errors: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "compatible": self.compatible,
            "missing_capabilities": list(self.missing_capabilities),
            "unsupported_features": list(self.unsupported_features),
            "errors": list(self.errors),
        }


def check_plugin_ui_compatibility(raw_ui: Any) -> PluginUiCompatibilityReport:
    """Inspect a candidate manifest's ui block and list exact missing capabilities or errors."""
    if raw_ui is None:
        return PluginUiCompatibilityReport(
            compatible=True,
            missing_capabilities=(),
            unsupported_features=(),
            errors=(),
        )
    missing: list[str] = []
    unsupported: list[str] = []
    errors: list[str] = []
    if not isinstance(raw_ui, Mapping):
        return PluginUiCompatibilityReport(
            compatible=False,
            missing_capabilities=(),
            unsupported_features=(),
            errors=("ui must be an object",),
        )

    for key in raw_ui:
        if key not in {"panels", "rpc_methods"}:
            unsupported.append(f"ui.{key}")
            errors.append(f"unsupported ui field: ui.{key}")

    raw_panels = raw_ui.get("panels")
    if isinstance(raw_panels, list):
        for idx, panel in enumerate(raw_panels):
            if not isinstance(panel, Mapping):
                continue
            slot = panel.get("slot")
            if slot is not None and slot not in PLUGIN_UI_SLOTS:
                missing.append(f"slot:{slot}")
                unsupported.append(f"panels[{idx}].slot={slot}")
            renderer = panel.get("renderer")
            if renderer is not None and renderer not in PLUGIN_UI_RENDERERS:
                missing.append(f"renderer:{renderer}")
                unsupported.append(f"panels[{idx}].renderer={renderer}")
            protocol = panel.get("view_protocol", PLUGIN_UI_VIEW_PROTOCOL)
            if protocol != PLUGIN_UI_VIEW_PROTOCOL:
                missing.append(f"view_protocol:{protocol}")
                unsupported.append(f"panels[{idx}].view_protocol={protocol}")
            contexts = panel.get("contexts")
            if isinstance(contexts, list):
                for ctx in contexts:
                    if ctx not in PLUGIN_UI_CONTEXTS:
                        missing.append(f"context:{ctx}")
                        unsupported.append(f"panels[{idx}].contexts:{ctx}")
            if "required_capabilities" in panel and isinstance(
                panel["required_capabilities"], list
            ):
                for cap in panel["required_capabilities"]:
                    missing.append(f"capability:{cap}")
                    unsupported.append(f"panels[{idx}].required_capabilities:{cap}")

    raw_methods = raw_ui.get("rpc_methods")
    if isinstance(raw_methods, list):
        for idx, method in enumerate(raw_methods):
            if not isinstance(method, Mapping):
                continue
            read_only = method.get("read_only")
            if type(read_only) is not bool:
                missing.append("rpc:invalid_read_only")
                unsupported.append(f"rpc_methods[{idx}].read_only={read_only!r}")
            output_kind = method.get("output_kind")
            if (
                output_kind is not None
                and output_kind not in PLUGIN_UI_RPC_OUTPUT_KINDS
            ):
                missing.append(f"output_kind:{output_kind}")
                unsupported.append(f"rpc_methods[{idx}].output_kind={output_kind}")
            protocol = method.get("view_protocol", PLUGIN_UI_VIEW_PROTOCOL)
            if protocol != PLUGIN_UI_VIEW_PROTOCOL:
                missing.append(f"view_protocol:{protocol}")
                unsupported.append(f"rpc_methods[{idx}].view_protocol={protocol}")
            proposal_protocol = method.get("proposal_protocol")
            if (
                proposal_protocol is not None
                and proposal_protocol != PLUGIN_UI_PROPOSAL_PROTOCOL
            ):
                missing.append(f"proposal_protocol:{proposal_protocol}")
                unsupported.append(
                    f"rpc_methods[{idx}].proposal_protocol={proposal_protocol}"
                )

    try:
        PluginUiManifestV1.model_validate(raw_ui)
    except ValidationError as exc:
        for err in exc.errors():
            loc = ".".join(str(part) for part in err.get("loc") or ())
            msg = err.get("msg") or "invalid ui declaration"
            errors.append(f"{loc}: {msg}" if loc else msg)

    dedup_missing = tuple(dict.fromkeys(missing))
    dedup_unsupported = tuple(dict.fromkeys(unsupported))
    dedup_errors = tuple(dict.fromkeys(errors))
    compatible = not dedup_missing and not dedup_unsupported and not dedup_errors
    return PluginUiCompatibilityReport(
        compatible=compatible,
        missing_capabilities=dedup_missing,
        unsupported_features=dedup_unsupported,
        errors=dedup_errors,
    )


def _canonical_json(value: Any) -> str:
    return json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
        allow_nan=False,
    )


def _schema_scope_expanded(
    old_schema: Mapping[str, Any] | None,
    new_schema: Mapping[str, Any] | None,
) -> bool:
    if old_schema is None:
        return bool(new_schema and (new_schema.get("properties") or {}))
    if new_schema is None:
        return False
    old_props = old_schema.get("properties") or {}
    new_props = new_schema.get("properties") or {}
    if set(new_props) - set(old_props):
        return True
    for key, new_prop in new_props.items():
        if _canonical_json(old_props.get(key)) != _canonical_json(new_prop):
            return True
    return False


def compute_plugin_ui_approval_diff(
    installed_ui: PluginUiManifestV1 | Mapping[str, Any] | None,
    candidate_ui: PluginUiManifestV1 | Mapping[str, Any] | None,
    *,
    installed_artifact_digest: str | None = None,
    candidate_artifact_digest: str | None = None,
    candidate_ui_unverified: bool = False,
) -> dict[str, Any]:
    """Compare installed and candidate UI declarations for update approval gating."""
    compat = (
        PluginUiCompatibilityReport(
            compatible=False,
            missing_capabilities=("ui_manifest_unverified",),
            unsupported_features=(),
            errors=("candidate UI manifest could not be verified",),
        )
        if candidate_ui_unverified
        else (
            PluginUiCompatibilityReport(True, (), (), ())
            if isinstance(candidate_ui, PluginUiManifestV1)
            else check_plugin_ui_compatibility(candidate_ui)
        )
    )

    inst_model = (
        installed_ui
        if isinstance(installed_ui, PluginUiManifestV1)
        else (
            PluginUiManifestV1.model_validate(installed_ui)
            if isinstance(installed_ui, Mapping)
            else None
        )
    )
    cand_model: PluginUiManifestV1 | None = None
    if isinstance(candidate_ui, PluginUiManifestV1):
        cand_model = candidate_ui
    elif isinstance(candidate_ui, Mapping) and compat.compatible:
        cand_model = PluginUiManifestV1.model_validate(candidate_ui)

    inst_panels = {p.id: p for p in (inst_model.panels if inst_model else ())}
    cand_panels = {p.id: p for p in (cand_model.panels if cand_model else ())}
    inst_methods = {m.name: m for m in (inst_model.rpc_methods if inst_model else ())}
    cand_methods = {m.name: m for m in (cand_model.rpc_methods if cand_model else ())}

    panels_added: list[dict[str, Any]] = []
    panels_removed: list[dict[str, Any]] = []
    panels_changed: list[dict[str, Any]] = []
    methods_added: list[dict[str, Any]] = []
    methods_removed: list[dict[str, Any]] = []
    methods_changed: list[dict[str, Any]] = []
    expansion_reasons: list[str] = []

    if not compat.compatible:
        expansion_reasons.append(
            "候选版本 UI 声明不兼容或缺少所需宿主能力："
            + ", ".join(compat.missing_capabilities or compat.errors)
        )

    if cand_model is not None or candidate_ui is None:
        for pid in sorted(set(cand_panels) - set(inst_panels)):
            p = cand_panels[pid]
            panels_added.append(
                {
                    "id": p.id,
                    "title": p.title,
                    "slot": p.slot,
                    "renderer": p.renderer,
                    "contexts": list(p.contexts),
                    "methods": list(p.methods),
                    "proposal_methods": list(p.proposal_methods),
                    "initial_method": p.initial_method,
                }
            )
            expansion_reasons.append(
                f"新增面板 {p.id}（上下文：{', '.join(p.contexts)}）"
            )
            if p.proposal_methods:
                expansion_reasons.append(
                    f"面板 {p.id} 新增写提案方法：{', '.join(p.proposal_methods)}"
                )
        for pid in sorted(set(inst_panels) - set(cand_panels)):
            p = inst_panels[pid]
            panels_removed.append({"id": p.id, "title": p.title})
        for pid in sorted(set(inst_panels) & set(cand_panels)):
            old_p = inst_panels[pid]
            new_p = cand_panels[pid]
            added_ctx = sorted(set(new_p.contexts) - set(old_p.contexts))
            removed_ctx = sorted(set(old_p.contexts) - set(new_p.contexts))
            added_m = sorted(set(new_p.methods) - set(old_p.methods))
            removed_m = sorted(set(old_p.methods) - set(new_p.methods))
            added_pm = sorted(set(new_p.proposal_methods) - set(old_p.proposal_methods))
            removed_pm = sorted(
                set(old_p.proposal_methods) - set(new_p.proposal_methods)
            )
            title_changed = old_p.title != new_p.title
            desc_changed = old_p.description != new_p.description
            init_changed = old_p.initial_method != new_p.initial_method
            if any(
                (
                    added_ctx,
                    removed_ctx,
                    added_m,
                    removed_m,
                    added_pm,
                    removed_pm,
                    title_changed,
                    desc_changed,
                    init_changed,
                )
            ):
                panels_changed.append(
                    {
                        "id": pid,
                        "old_title": old_p.title,
                        "new_title": new_p.title,
                        "contexts_added": added_ctx,
                        "contexts_removed": removed_ctx,
                        "methods_added": added_m,
                        "methods_removed": removed_m,
                        "proposal_methods_added": added_pm,
                        "proposal_methods_removed": removed_pm,
                        "initial_method_changed": init_changed,
                        "copy_only": not any(
                            (
                                added_ctx,
                                removed_ctx,
                                added_m,
                                removed_m,
                                added_pm,
                                removed_pm,
                                init_changed,
                            )
                        ),
                    }
                )
            if added_ctx:
                expansion_reasons.append(
                    f"面板 {pid} 扩大适用上下文：{', '.join(added_ctx)}"
                )
            if added_m:
                expansion_reasons.append(
                    f"面板 {pid} 新增可调用方法：{', '.join(added_m)}"
                )
            if added_pm:
                expansion_reasons.append(
                    f"面板 {pid} 新增写提案方法：{', '.join(added_pm)}"
                )

        for mname in sorted(set(cand_methods) - set(inst_methods)):
            m = cand_methods[mname]
            methods_added.append(
                {
                    "name": m.name,
                    "read_only": m.read_only,
                    "output_kind": m.output_kind,
                    "timeout_ms": m.timeout_ms,
                    "input_fields": sorted(
                        (m.input_schema.get("properties") or {}).keys()
                    ),
                }
            )
            expansion_reasons.append(
                f"新增 RPC 方法 {m.name}（只读：{m.read_only}，输出：{m.output_kind}）"
            )
        for mname in sorted(set(inst_methods) - set(cand_methods)):
            m = inst_methods[mname]
            methods_removed.append({"name": m.name})
        for mname in sorted(set(inst_methods) & set(cand_methods)):
            old_m = inst_methods[mname]
            new_m = cand_methods[mname]
            input_changed = _canonical_json(old_m.input_schema) != _canonical_json(
                new_m.input_schema
            )
            input_expanded = _schema_scope_expanded(
                old_m.input_schema, new_m.input_schema
            )
            timeout_changed = old_m.timeout_ms != new_m.timeout_ms
            desc_changed = old_m.description != new_m.description
            write_intent_changed = (
                old_m.read_only != new_m.read_only
                or old_m.output_kind != new_m.output_kind
            )
            if any(
                (input_changed, timeout_changed, desc_changed, write_intent_changed)
            ):
                methods_changed.append(
                    {
                        "name": mname,
                        "old_read_only": old_m.read_only,
                        "new_read_only": new_m.read_only,
                        "old_output_kind": old_m.output_kind,
                        "new_output_kind": new_m.output_kind,
                        "old_timeout_ms": old_m.timeout_ms,
                        "new_timeout_ms": new_m.timeout_ms,
                        "input_schema_changed": input_changed,
                        "input_scope_expanded": input_expanded,
                        "old_input_fields": sorted(
                            (old_m.input_schema.get("properties") or {}).keys()
                        ),
                        "new_input_fields": sorted(
                            (new_m.input_schema.get("properties") or {}).keys()
                        ),
                    }
                )
            if old_m.read_only is True and new_m.read_only is False:
                expansion_reasons.append(
                    f"RPC 方法 {mname} 从只读扩大为写提案（output_kind={new_m.output_kind}）"
                )
            if input_expanded:
                expansion_reasons.append(
                    f"RPC 方法 {mname} 扩大输入范围（input_schema）"
                )

    has_changes = bool(
        panels_added
        or panels_removed
        or panels_changed
        or methods_added
        or methods_removed
        or methods_changed
        or not compat.compatible
    )
    permissions_expanded = bool(expansion_reasons)
    return {
        "has_changes": has_changes,
        "compatible": compat.compatible,
        "permissions_expanded": permissions_expanded,
        "expansion_reasons": expansion_reasons,
        "missing_capabilities": list(compat.missing_capabilities),
        "unsupported_features": list(compat.unsupported_features),
        "compatibility_errors": list(compat.errors),
        "installed_artifact_digest": installed_artifact_digest,
        "candidate_artifact_digest": candidate_artifact_digest,
        "panels_added": panels_added,
        "panels_removed": panels_removed,
        "panels_changed": panels_changed,
        "methods_added": methods_added,
        "methods_removed": methods_removed,
        "methods_changed": methods_changed,
    }


__all__ = [
    "PluginUiCompatibilityReport",
    "check_plugin_ui_compatibility",
    "compute_plugin_ui_approval_diff",
]
