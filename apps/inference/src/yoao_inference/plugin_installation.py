"""Validation at the Inference-owned plugin installation command boundary.

The Native adapter executes each command in its caller's transaction.  In
particular a quiescence result must be committed before it authorizes a stop;
external endpoint checks must never be performed while holding that transaction.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping
from typing import Any


_ACTIONS_WITH_EVIDENCE = frozenset(
    {
        "configure_scheduling",
        "record_launch",
        "approve_qualification",
        "record_activation_phase",
        "activate",
        "quiesce",
        "set_desired_state",
    }
)
_ACTIVATION_SAGA_PHASES = frozenset(
    {
        "endpoint_observed",
        "routing_authorized",
        "routing_reconciled",
        "gpu_activated",
    }
)
_ACTIONS_WITHOUT_EVIDENCE = frozenset({"retire", "cancel_prepared"})
_ACTIONS_OPTIONAL_EVIDENCE = frozenset({"disable"})


def validate_installation_command(
    expected_revision: int, action: str, evidence: Mapping[str, Any] | None
) -> None:
    """Reject malformed calls before entering the Native transition boundary.

    Native SQL independently enforces revision, evidence binding and state; this
    validation is not an authorization mechanism.
    """
    if type(expected_revision) is not int or expected_revision < 1:
        raise ValueError("invalid plugin installation revision")
    if action in _ACTIONS_WITH_EVIDENCE:
        if not isinstance(evidence, Mapping):
            raise ValueError("plugin installation evidence is required")
        if action == "approve_qualification":
            report = evidence.get("report")
            if set(evidence) != {"report", "sha256"} or not isinstance(report, dict):
                raise ValueError("invalid plugin qualification evidence")
            try:
                canonical = json.dumps(
                    report,
                    sort_keys=True,
                    separators=(",", ":"),
                    ensure_ascii=True,
                    allow_nan=False,
                ).encode("utf-8")
            except (TypeError, ValueError) as error:
                raise ValueError("invalid plugin qualification report") from error
            if evidence.get("sha256") != hashlib.sha256(canonical).hexdigest():
                raise ValueError("plugin qualification report digest mismatch")
        elif action == "record_activation_phase":
            if (
                not set(evidence) <= {"phase", "context"}
                or evidence.get("phase") not in _ACTIVATION_SAGA_PHASES
                or (
                    "context" in evidence
                    and evidence["context"] is not None
                    and not isinstance(evidence["context"], Mapping)
                )
            ):
                raise ValueError("invalid plugin activation phase update")
        elif action == "set_desired_state":
            if (
                not set(evidence) <= {"desired_state", "expected_intent_revision"}
                or evidence.get("desired_state") not in {"running", "stopped"}
                or (
                    "expected_intent_revision" in evidence
                    and evidence["expected_intent_revision"] is not None
                    and (
                        type(evidence["expected_intent_revision"]) is not int
                        or evidence["expected_intent_revision"] < 1
                    )
                )
            ):
                raise ValueError("invalid plugin desired state update")
    elif action in _ACTIONS_OPTIONAL_EVIDENCE:
        if evidence is not None:
            if (
                not isinstance(evidence, Mapping)
                or not set(evidence) <= {"desired_state"}
                or evidence.get("desired_state") not in {"running", "stopped"}
            ):
                raise ValueError("invalid plugin disable evidence")
    elif action in _ACTIONS_WITHOUT_EVIDENCE:
        if evidence is not None:
            raise ValueError("unexpected plugin installation evidence")
    else:
        raise ValueError("unknown plugin installation command")
