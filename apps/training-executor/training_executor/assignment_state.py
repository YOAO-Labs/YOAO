"""Explicit discriminated-union schema for training-executor assignment.json."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal, Mapping, Union

ASSIGNMENT_SCHEMA_VERSION = 2

AssignmentStage = Literal[
    "Claimed",
    "Spawning",
    "Running",
    "Uploading",
    "Finishing",
    "PublicationBlocked",
]

VALID_STAGES = frozenset(
    {
        "Claimed",
        "Spawning",
        "Running",
        "Uploading",
        "Finishing",
        "PublicationBlocked",
    }
)


@dataclass(frozen=True, slots=True)
class Claimed:
    claim: dict[str, Any]
    assignment: dict[str, Any] | None = None
    stage: Literal["Claimed"] = "Claimed"
    schema_version: Literal[2] = ASSIGNMENT_SCHEMA_VERSION


@dataclass(frozen=True, slots=True)
class Spawning:
    claim: dict[str, Any]
    assignment: dict[str, Any]
    execution_mode: str | None = None
    container_name: str | None = None
    stage: Literal["Spawning"] = "Spawning"
    schema_version: Literal[2] = ASSIGNMENT_SCHEMA_VERSION


@dataclass(frozen=True, slots=True)
class Running:
    claim: dict[str, Any]
    assignment: dict[str, Any]
    process: dict[str, Any]
    execution_mode: str | None = None
    container_id: str | None = None
    stage: Literal["Running"] = "Running"
    schema_version: Literal[2] = ASSIGNMENT_SCHEMA_VERSION


@dataclass(frozen=True, slots=True)
class Uploading:
    claim: dict[str, Any]
    assignment: dict[str, Any]
    artifacts: list[dict[str, Any]]
    outcome: str | None = None
    stage: Literal["Uploading"] = "Uploading"
    schema_version: Literal[2] = ASSIGNMENT_SCHEMA_VERSION


@dataclass(frozen=True, slots=True)
class Finishing:
    claim: dict[str, Any]
    assignment: dict[str, Any]
    finish_body: dict[str, Any]
    outcome: str | None = None
    publication_rejection: dict[str, Any] | None = None
    stage: Literal["Finishing"] = "Finishing"
    schema_version: Literal[2] = ASSIGNMENT_SCHEMA_VERSION


@dataclass(frozen=True, slots=True)
class PublicationBlocked:
    claim: dict[str, Any]
    assignment: dict[str, Any]
    finish_body: dict[str, Any]
    publication_rejection: dict[str, Any]
    blocked_status_code: int | None = None
    stage: Literal["PublicationBlocked"] = "PublicationBlocked"
    schema_version: Literal[2] = ASSIGNMENT_SCHEMA_VERSION


AssignmentState = Union[
    Claimed,
    Spawning,
    Running,
    Uploading,
    Finishing,
    PublicationBlocked,
]


def infer_stage(journal: Mapping[str, Any]) -> AssignmentStage:
    """Derive the canonical discriminated stage from either v2 or legacy v1 journals."""
    explicit = journal.get("stage")
    if isinstance(explicit, str) and explicit in VALID_STAGES:
        return explicit  # type: ignore[return-value]
    if journal.get("publication_blocked") or (
        journal.get("phase") == "publication_blocked"
    ):
        return "PublicationBlocked"
    if "finish_body" in journal:
        return "Finishing"
    if "artifacts" in journal or journal.get("phase") == "uploading":
        return "Uploading"
    if journal.get("process") is not None or journal.get("container_id") is not None:
        return "Running"
    if journal.get("spawn_intent") or journal.get("phase") == "training":
        return "Spawning"
    return "Claimed"


def parse_assignment_state(raw: Mapping[str, Any]) -> AssignmentState:
    """Parse a raw assignment.json dict (v1 or v2) into an explicit discriminated union."""
    if not isinstance(raw, Mapping) or not isinstance(raw.get("claim"), Mapping):
        raise ValueError("assignment.json requires a claim mapping")
    stage = infer_stage(raw)
    claim = dict(raw["claim"])
    assignment = (
        dict(raw["assignment"]) if isinstance(raw.get("assignment"), Mapping) else None
    )
    if stage == "Claimed":
        return Claimed(claim=claim, assignment=assignment)
    if assignment is None:
        return Claimed(claim=claim, assignment=None)
    if stage == "Spawning":
        return Spawning(
            claim=claim,
            assignment=assignment,
            execution_mode=raw.get("execution_mode"),
            container_name=raw.get("container_name"),
        )
    if stage == "Running":
        return Running(
            claim=claim,
            assignment=assignment,
            process=dict(raw.get("process") or {}),
            execution_mode=raw.get("execution_mode"),
            container_id=raw.get("container_id"),
        )
    if stage == "Uploading":
        return Uploading(
            claim=claim,
            assignment=assignment,
            artifacts=list(raw.get("artifacts") or []),
            outcome=raw.get("outcome"),
        )
    if stage == "Finishing":
        return Finishing(
            claim=claim,
            assignment=assignment,
            finish_body=dict(raw.get("finish_body") or {}),
            outcome=raw.get("outcome"),
            publication_rejection=(
                dict(raw["publication_rejection"])
                if isinstance(raw.get("publication_rejection"), Mapping)
                else None
            ),
        )
    return PublicationBlocked(
        claim=claim,
        assignment=assignment,
        finish_body=dict(raw.get("finish_body") or {}),
        publication_rejection=dict(raw.get("publication_rejection") or {}),
        blocked_status_code=raw.get("blocked_status_code"),
    )


def normalize_journal(journal: dict[str, Any]) -> dict[str, Any]:
    """Upgrade a journal dict in-place with explicit schema_version=2 and stage."""
    journal["schema_version"] = ASSIGNMENT_SCHEMA_VERSION
    journal["stage"] = infer_stage(journal)
    return journal
