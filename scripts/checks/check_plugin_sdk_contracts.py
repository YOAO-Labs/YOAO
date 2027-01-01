#!/usr/bin/env python3
"""Verify cross-language parity across host contracts, Python/JS Plugin-SDK, and Web consumers."""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
from typing import get_args

ROOT = Path(__file__).resolve().parents[2]


def _sample_workbench_manifest(
    protocol: str, capabilities: tuple[str, ...]
) -> dict[str, object]:
    return {
        "manifest_schema": "yoao-extension-manifest/v1",
        "extension_point": "workbench",
        "plugin_id": "yoao.workbench.parity",
        "version": "1.0.0",
        "display_name": "Parity Lens",
        "publisher": "YOAO",
        "license": "MIT",
        "protocol_version": protocol,
        "capabilities": list(capabilities),
        "ui": {
            "panels": [
                {
                    "id": "lens",
                    "title": "Parity Lens",
                    "slot": "workbench.inspector",
                    "renderer": "webview",
                    "contexts": ["annotate:image"],
                    "sandbox": {
                        "entry": "panel.worker.js",
                        "media_type": "application/javascript",
                        "sha256": "a" * 64,
                        "size_bytes": 128,
                        "targets": ["web", "desktop"],
                        "bridge_version": "1.0",
                        "required_capabilities": [
                            "summary.read",
                            "action.focus_annotation",
                        ],
                        "data_source": "task_summary",
                        "summary_fields": {"fields": ["label"], "attributes": ["text"]},
                        "allowed_actions": ["focus_annotation"],
                    },
                }
            ],
            "rpc_methods": [],
        },
    }


def _valid_workbench_cases(
    protocol: str, capabilities: tuple[str, ...]
) -> list[tuple[str, dict[str, object]]]:
    base = _sample_workbench_manifest(protocol, capabilities)
    explicit_null_optionals = {
        **base,
        "display_name": None,
        "description": None,
        "homepage": None,
        "icon": None,
    }
    omitted_optionals = {
        k: v
        for k, v in base.items()
        if k not in {"display_name", "description", "homepage", "icon"}
    }
    cases: list[tuple[str, dict[str, object]]] = [
        ("base", base),
        ("explicit_null_optionals", explicit_null_optionals),
        ("omitted_optionals", omitted_optionals),
    ]
    for field, limit in (
        ("version", 64),
        ("publisher", 128),
        ("license", 128),
        ("display_name", 128),
        ("description", 512),
    ):
        cases.append((f"{field}_at_max_{limit}", {**base, field: "a" * limit}))
    return cases


def _invalid_workbench_manifests(
    protocol: str, capabilities: tuple[str, ...]
) -> list[tuple[str, dict[str, object]]]:
    missing_sandbox = _sample_workbench_manifest(protocol, capabilities)
    missing_sandbox["ui"]["panels"][0]["sandbox"] = None  # type: ignore[index]

    with_rpc = _sample_workbench_manifest(protocol, capabilities)
    with_rpc["ui"]["panels"][0]["methods"] = ["inspect"]  # type: ignore[index]
    with_rpc["ui"]["panels"][0]["initial_method"] = "inspect"  # type: ignore[index]

    wrong_source = _sample_workbench_manifest(protocol, capabilities)
    wrong_source["ui"]["panels"][0]["sandbox"]["data_source"] = "backend_rpc"  # type: ignore[index]
    wrong_source["ui"]["panels"][0]["sandbox"]["required_capabilities"] = [  # type: ignore[index]
        "rpc.read_only"
    ]
    wrong_source["ui"]["panels"][0]["sandbox"]["summary_fields"] = None  # type: ignore[index]

    unknown_cap = _sample_workbench_manifest(protocol, capabilities)
    unknown_cap["ui"]["panels"][0]["sandbox"]["required_capabilities"] = [  # type: ignore[index]
        "summary.read",
        "overlay.heatmap_2d",
    ]

    cases: list[tuple[str, dict[str, object]]] = [
        ("missing_sandbox", missing_sandbox),
        ("with_rpc", with_rpc),
        ("wrong_source", wrong_source),
        ("unknown_cap", unknown_cap),
    ]
    for key, val in (
        ("extension", {}),
        ("extension", None),
        ("entrypoint", None),
        ("resource", None),
        ("artifact", None),
    ):
        bad = _sample_workbench_manifest(protocol, capabilities)
        bad[key] = val
        cases.append((f"forbidden_{key}_{type(val).__name__}", bad))
    for field, limit in (
        ("version", 64),
        ("publisher", 128),
        ("license", 128),
        ("display_name", 128),
        ("description", 512),
    ):
        bad = _sample_workbench_manifest(protocol, capabilities)
        bad[field] = "a" * (limit + 1)
        cases.append((f"{field}_over_max_{limit}", bad))
    return cases


def _rocm_catalog_manifest() -> dict[str, object]:
    return {
        "schema_version": 1,
        "target_artifacts": [
            {
                "os": "linux",
                "arch": "amd64",
                "device": "rocm",
                "execution_mode": "uv_venv",
                "lockfile": "uv.lock",
                "lockfile_sha256": "a" * 64,
                "entrypoint": ["demo-plugin"],
            }
        ],
    }


def _check_js_parity(
    *,
    valid_cases: list[tuple[str, dict[str, object]]],
    invalid_wb: list[tuple[str, dict[str, object]]],
    host_outputs: dict[str, dict[str, object]],
    host_devices: tuple[str, ...],
    host_bridge_version: str,
    host_sandbox_caps: tuple[str, ...],
    host_sandbox_actions: tuple[str, ...],
    host_forbidden_attr_keys: frozenset[str],
    host_max_candidates: int,
    host_max_polygon_points: int,
    host_format_protocol: str,
) -> list[str]:
    script = """
import * as rootSdk from "./packages/plugin-sdk-js/src/index.mjs";
import * as contracts from "./packages/plugin-sdk-js/src/contracts.mjs";
const payload = JSON.parse(process.argv[1]);
const outputs = {};
for (const [entryLabel, mod] of [["js-root", rootSdk], ["js-contracts", contracts]]) {
  outputs[entryLabel] = {};
  for (const [name, doc] of payload.validCases) {
    const parsed = mod.validateManifest(doc);
    outputs[entryLabel][name] = {
      plugin_id: parsed.plugin_id,
      extension_point: parsed.extension_point,
      version: parsed.version,
      protocol_version: parsed.protocol_version,
      panel_count: parsed.ui.panels.length,
      sandbox_entry: parsed.ui.panels[0].sandbox.entry,
    };
  }
  for (const [name, bad] of payload.invalidWorkbench) {
    let rejected = false;
    try {
      mod.validateManifest(bad);
    } catch {
      rejected = true;
    }
    if (!rejected) {
      throw new Error(`${entryLabel} validateManifest unexpectedly accepted ${name}`);
    }
  }
}
let rocmRejected = false;
try {
  contracts.validateCatalogArtifacts(payload.rocmCatalog);
} catch {
  rocmRejected = true;
}
if (!rocmRejected) {
  throw new Error("JS validateCatalogArtifacts unexpectedly accepted rocm");
}
process.stdout.write(JSON.stringify({
  outputs,
  devices: contracts.TARGET_DEVICE_VALUES,
  bridgeVersion: contracts.PLUGIN_UI_SANDBOX_BRIDGE_VERSION,
  sandboxCaps: contracts.PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES,
  sandboxActions: contracts.PLUGIN_UI_SANDBOX_ALLOWED_ACTIONS,
  forbiddenAttrKeys: [...contracts.FORBIDDEN_ATTRIBUTE_PATCH_KEYS].sort(),
  maxCandidates: contracts.PLUGIN_UI_PROPOSAL_MAX_CANDIDATES,
  maxPolygonPoints: contracts.PLUGIN_UI_PROPOSAL_MAX_POLYGON_POINTS,
  formatProtocol: contracts.FORMAT_ADAPTER_PROTOCOL_VERSION,
}));
"""
    raw = subprocess.check_output(
        [
            "node",
            "--input-type=module",
            "-e",
            script,
            json.dumps(
                {
                    "validCases": valid_cases,
                    "invalidWorkbench": invalid_wb,
                    "rocmCatalog": _rocm_catalog_manifest(),
                }
            ),
        ],
        cwd=ROOT,
        text=True,
    )
    js = json.loads(raw)
    errors: list[str] = []
    for entry_label in ("js-root", "js-contracts"):
        if js["outputs"][entry_label] != host_outputs:
            errors.append(
                f"{entry_label} normalized workbench outputs diverge from host"
            )
    if js["devices"] != list(host_devices):
        errors.append(f"JS devices {js['devices']} != host {list(host_devices)}")
    if js["bridgeVersion"] != host_bridge_version:
        errors.append(
            f"JS bridgeVersion {js['bridgeVersion']} != host {host_bridge_version}"
        )
    if tuple(js["sandboxCaps"]) != host_sandbox_caps:
        errors.append("JS sandbox capabilities diverge from host")
    if tuple(js["sandboxActions"]) != host_sandbox_actions:
        errors.append("JS sandbox actions diverge from host")
    if js["forbiddenAttrKeys"] != sorted(host_forbidden_attr_keys):
        errors.append("JS forbidden attribute patch keys diverge from host")
    if js["maxCandidates"] != host_max_candidates:
        errors.append("JS proposal max candidates diverges from host")
    if js["maxPolygonPoints"] != host_max_polygon_points:
        errors.append("JS proposal max polygon points diverges from host")
    if js["formatProtocol"] != host_format_protocol:
        errors.append("JS format adapter protocol diverges from host")
    return errors


def main() -> int:
    for entry in (
        ROOT / "packages/python-sdk/src",
        ROOT / "packages/python-sdk",
        ROOT / "packages/plugin-sdk-python/src",
    ):
        text = str(entry)
        if text not in sys.path:
            sys.path.insert(0, text)

    from contracts.inference.plugin import InferenceComputeDevice
    from contracts.inference.ui_modes import (
        MAX_INFERENCE_UI_MODES,
        WORKBENCH_TOOL_ICON_IDS as host_tool_icon_ids,
    )
    from contracts.plugin.format_adapter import (
        BUILTIN_FORMAT_GROUPS as host_format_groups,
        BUILTIN_FORMAT_IDS as host_format_ids,
        FORMAT_ADAPTER_PROTOCOL_STDIO_V1 as host_format_protocol,
        MAX_EXPORT_FILES as host_max_export_files,
        MAX_PARSED_ITEMS as host_max_parsed_items,
        MAX_STDIO_RECORD_BYTES as host_max_stdio_record_bytes,
    )
    from contracts.plugin.ui.proposals import (
        FORBIDDEN_ATTRIBUTE_PATCH_KEYS as host_forbidden_attr_keys,
        PLUGIN_UI_PROPOSAL_MAX_CANDIDATES as host_max_candidates,
        PLUGIN_UI_PROPOSAL_MAX_POLYGON_POINTS as host_max_polygon_points,
    )
    from contracts.plugin.ui.sandbox import (
        PLUGIN_UI_SANDBOX_ALLOWED_ACTIONS as host_sandbox_actions,
        PLUGIN_UI_SANDBOX_BRIDGE_VERSION as host_bridge_version,
        PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES as host_sandbox_caps,
    )
    from contracts.plugin.workbench import (
        WORKBENCH_CAPABILITIES as host_workbench_caps,
        WORKBENCH_PROTOCOL_VERSION as host_workbench_protocol,
        WorkbenchExtensionManifestV1,
    )
    from yoao_plugin_sdk.format_adapter import (
        BUILTIN_FORMAT_GROUPS as py_format_groups,
        BUILTIN_FORMAT_IDS as py_format_ids,
        FORMAT_ADAPTER_PROTOCOL_STDIO_V1 as py_format_protocol,
        MAX_EXPORT_FILES as py_max_export_files,
        MAX_PARSED_ITEMS as py_max_parsed_items,
        MAX_STDIO_RECORD_BYTES as py_max_stdio_record_bytes,
    )
    from yoao_plugin_sdk.inference.ui_modes import (
        MAX_INFERENCE_UI_MODES as py_max_ui_modes,
        WORKBENCH_TOOL_ICON_IDS as py_tool_icon_ids,
    )
    from yoao_plugin_sdk.manifest import (
        EXTENSION_POINTS as py_extension_points,
        TARGET_DEVICE_VALUES as py_devices,
        validate_catalog_artifacts_dict,
        validate_manifest_dict,
    )
    from yoao_plugin_sdk.proposals import (
        FORBIDDEN_ATTRIBUTE_PATCH_KEYS as py_forbidden_attr_keys,
        PLUGIN_UI_PROPOSAL_MAX_CANDIDATES as py_max_candidates,
        PLUGIN_UI_PROPOSAL_MAX_POLYGON_POINTS as py_max_polygon_points,
    )

    errors: list[str] = []
    host_devices = get_args(InferenceComputeDevice)
    if py_devices != host_devices:
        errors.append(f"Python Plugin-SDK devices {py_devices} != host {host_devices}")
    if "rocm" in py_devices:
        errors.append("Python Plugin-SDK devices must not contain 'rocm'")
    if "workbench" not in py_extension_points:
        errors.append("Python Plugin-SDK EXTENSION_POINTS missing 'workbench'")
    if set(py_forbidden_attr_keys) != set(host_forbidden_attr_keys):
        errors.append("Python Plugin-SDK forbidden attribute keys diverge from host")
    if py_max_candidates != host_max_candidates:
        errors.append("Python Plugin-SDK proposal max candidates diverges from host")
    if py_max_polygon_points != host_max_polygon_points:
        errors.append(
            "Python Plugin-SDK proposal max polygon points diverges from host"
        )
    if (
        py_tool_icon_ids != host_tool_icon_ids
        or py_max_ui_modes != MAX_INFERENCE_UI_MODES
    ):
        errors.append("Python Plugin-SDK ui_modes constants diverge from host")
    if (
        py_format_protocol != host_format_protocol
        or py_format_ids != host_format_ids
        or py_format_groups != host_format_groups
        or py_max_stdio_record_bytes != host_max_stdio_record_bytes
        or py_max_parsed_items != host_max_parsed_items
        or py_max_export_files != host_max_export_files
    ):
        errors.append("Python Plugin-SDK format_adapter constants diverge from host")

    valid_cases = _valid_workbench_cases(host_workbench_protocol, host_workbench_caps)
    host_outputs: dict[str, dict[str, object]] = {}
    for name, doc in valid_cases:
        parsed_host = WorkbenchExtensionManifestV1.model_validate(doc)
        parsed_py = validate_manifest_dict(doc)
        host_summary = {
            "plugin_id": parsed_host.plugin_id,
            "extension_point": parsed_host.extension_point,
            "version": parsed_host.version,
            "protocol_version": parsed_host.protocol_version,
            "panel_count": len(parsed_host.ui.panels),
            "sandbox_entry": parsed_host.ui.panels[0].sandbox.entry,
        }
        py_summary = {
            "plugin_id": parsed_py.plugin_id,
            "extension_point": parsed_py.extension_point,
            "version": parsed_py.version,
            "protocol_version": parsed_py.protocol_version,
            "panel_count": len(parsed_py.ui.panels) if parsed_py.ui else 0,
            "sandbox_entry": (
                parsed_py.ui.panels[0].sandbox["entry"]
                if parsed_py.ui and parsed_py.ui.panels[0].sandbox
                else None
            ),
        }
        if py_summary != host_summary:
            errors.append(
                f"Python Plugin-SDK normalized output diverged from host on {name}: {py_summary} != {host_summary}"
            )
        host_outputs[name] = host_summary

    invalid_wb = _invalid_workbench_manifests(
        host_workbench_protocol, host_workbench_caps
    )
    for name, bad in invalid_wb:
        for label, validator in (
            ("host", WorkbenchExtensionManifestV1.model_validate),
            ("python-sdk", validate_manifest_dict),
        ):
            try:
                validator(bad)
            except Exception:
                continue
            errors.append(
                f"{label} unexpectedly accepted invalid workbench case {name}"
            )

    try:
        validate_catalog_artifacts_dict(_rocm_catalog_manifest())
    except Exception:
        pass
    else:
        errors.append("Python Plugin-SDK unexpectedly accepted rocm device")

    errors.extend(
        _check_js_parity(
            valid_cases=valid_cases,
            invalid_wb=invalid_wb,
            host_outputs=host_outputs,
            host_devices=host_devices,
            host_bridge_version=host_bridge_version,
            host_sandbox_caps=host_sandbox_caps,
            host_sandbox_actions=host_sandbox_actions,
            host_forbidden_attr_keys=host_forbidden_attr_keys,
            host_max_candidates=host_max_candidates,
            host_max_polygon_points=host_max_polygon_points,
            host_format_protocol=host_format_protocol,
        )
    )

    plugin_ui_ts = (ROOT / "apps/web/src/api/pluginUi.ts").read_text(encoding="utf-8")
    if "@yoao/plugin-sdk/contracts" not in plugin_ui_ts:
        errors.append(
            "apps/web/src/api/pluginUi.ts must import from @yoao/plugin-sdk/contracts"
        )
    theme_host_ts = (
        ROOT / "apps/web/src/pages/PluginMarket/ActiveThemePluginHost.tsx"
    ).read_text(encoding="utf-8")
    if "@yoao/plugin-sdk/contracts" not in theme_host_ts:
        errors.append(
            "apps/web/src/pages/PluginMarket/ActiveThemePluginHost.tsx must import from @yoao/plugin-sdk/contracts"
        )

    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    print("Plugin SDK contract parity check passed across host, Python, JS, and Web.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
