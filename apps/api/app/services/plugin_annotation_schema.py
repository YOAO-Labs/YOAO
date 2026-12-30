"""Project tool bindings shared by plugin summaries and Labeling proposals."""

from __future__ import annotations

from collections.abc import Mapping
import math
from typing import Any

from fastapi import HTTPException
from pydantic_core import SchemaError, SchemaValidator, ValidationError, core_schema
from yoao.contracts.plugin.ui import FORBIDDEN_ATTRIBUTE_PATCH_KEYS

from app.modules.workspace.configuration_policy import lookup_classes_for_tool_unit


def _fields(binding, label):
    for field in (binding.get("attribute_schema") or {}).get("fields", []):
        applies = field.get("applies_to")
        if applies is not None and applies != "*" and label not in applies:
            continue
        key = field["key"]
        if key.startswith("_") or key in FORBIDDEN_ATTRIBUTE_PATCH_KEYS:
            continue
        if field.get("mutable") is not False:
            yield key, field


def plugin_label_schema(project, *, unit: str | None = None) -> list[dict[str, Any]]:
    bindings = project.tool_bindings or {}
    labels: dict[str, dict[str, dict]] = {}
    for name in bindings if unit is None else (unit,):
        for label in lookup_classes_for_tool_unit(bindings, name):
            fields = dict(_fields(bindings[name], label))
            if label in labels:
                fields = {k: f for k, f in fields.items() if labels[label].get(k) == f}
            labels[label] = fields
    return [
        {
            "name": label,
            "attributes": [
                {
                    "name": key,
                    "type": field["type"],
                    "required": bool(field.get("required")),
                    "options": [o["value"] for o in field.get("options") or []],
                }
                for key, field in fields.items()
            ],
        }
        for label, fields in labels.items()
    ]


def _valid_value(field, value):
    kind = field["type"]
    if kind == "boolean":
        return type(value) is bool
    if kind in {"number", "range"}:
        return (
            type(value) in {int, float}
            and math.isfinite(value)
            and (field.get("min") is None or value >= field["min"])
            and (field.get("max") is None or value <= field["max"])
        )
    if kind in {"select", "multiselect"}:
        options = {o["value"] for o in field["options"]}
        if kind == "select":
            return isinstance(value, str) and value in options
        return isinstance(value, list) and all(
            isinstance(v, str) and v in options for v in value
        )
    if kind != "text" or not isinstance(value, str):
        return False
    if field.get("regex"):
        try:
            SchemaValidator(
                core_schema.str_schema(pattern=field["regex"])
            ).validate_python(value)
        except (SchemaError, ValidationError):
            return False
    return True


class ProposalTools:
    """Resolve each tool/class once per proposal, including large selections."""

    def __init__(self, project):
        self.bindings = project.tool_bindings or {}
        self._specs = {}

    def validate(
        self,
        unit: str,
        label: str,
        attributes: Mapping[str, Any],
        *,
        existing: Mapping[str, Any] | None = None,
        video_mode: str | None = None,
    ) -> None:
        binding = self.bindings.get(unit) or {}
        if video_mode and (binding.get("video_modes") or {}).get(video_mode) is False:
            raise HTTPException(422, detail={"reason": "proposal_video_mode_disabled"})
        identity = (unit, label)
        if identity not in self._specs:
            if label not in lookup_classes_for_tool_unit(self.bindings, unit):
                raise HTTPException(
                    422,
                    detail={
                        "reason": "proposal_unknown_label",
                        "tool_unit_id": unit,
                        "class_name": label,
                    },
                )
            self._specs[identity] = dict(_fields(binding, label))
        fields = self._specs[identity]
        for key, value in attributes.items():
            spec = fields.get(key)
            if spec is None:
                raise HTTPException(
                    422, detail={"reason": "proposal_undeclared_attribute", "key": key}
                )
            rule = spec.get("visible_if")
            if rule:
                dep = rule["key"]
                current = attributes.get(dep, (existing or {}).get(dep))
                expected = rule.get("equals")
                if current != expected or isinstance(current, bool) != isinstance(
                    expected, bool
                ):
                    raise HTTPException(
                        422, detail={"reason": "proposal_hidden_attribute", "key": key}
                    )
            if not _valid_value(spec, value):
                raise HTTPException(
                    422,
                    detail={"reason": "proposal_invalid_attribute_value", "key": key},
                )
