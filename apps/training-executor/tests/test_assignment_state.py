"""Unit tests for discriminated-union assignment.json schema and legacy migration."""

from __future__ import annotations

from training_executor.assignment_state import (
    ASSIGNMENT_SCHEMA_VERSION,
    Claimed,
    Finishing,
    PublicationBlocked,
    Running,
    Spawning,
    Uploading,
    normalize_journal,
    parse_assignment_state,
)


def _base_claim():
    return {"executor_id": "exec-1", "boot_id": "boot-1", "claim_id": "claim-1"}


def _base_assignment():
    return {"run_id": "r1", "attempt_id": "a1", "lease_token": "tok"}


def test_parse_legacy_v1_journals_into_explicit_discriminated_union():
    assert isinstance(
        parse_assignment_state({"claim": _base_claim(), "phase": "claiming"}), Claimed
    )
    assert isinstance(
        parse_assignment_state(
            {
                "claim": _base_claim(),
                "assignment": _base_assignment(),
                "phase": "training",
                "spawn_intent": True,
                "execution_mode": "container",
            }
        ),
        Spawning,
    )
    assert isinstance(
        parse_assignment_state(
            {
                "claim": _base_claim(),
                "assignment": _base_assignment(),
                "phase": "training",
                "process": {"pid": 123, "started_at": 1.0},
            }
        ),
        Running,
    )
    assert isinstance(
        parse_assignment_state(
            {
                "claim": _base_claim(),
                "assignment": _base_assignment(),
                "phase": "uploading",
                "artifacts": [{"name": "a.pt"}],
            }
        ),
        Uploading,
    )
    assert isinstance(
        parse_assignment_state(
            {
                "claim": _base_claim(),
                "assignment": _base_assignment(),
                "finish_body": {"status": "failed"},
            }
        ),
        Finishing,
    )
    blocked = parse_assignment_state(
        {
            "claim": _base_claim(),
            "assignment": _base_assignment(),
            "finish_body": {"status": "failed"},
            "publication_rejection": {"stage": "finish", "status_code": 422},
            "publication_blocked": True,
            "blocked_status_code": 422,
        }
    )
    assert isinstance(blocked, PublicationBlocked)
    assert blocked.blocked_status_code == 422


def test_normalize_journal_stamps_schema_version_and_stage():
    raw = {
        "claim": _base_claim(),
        "assignment": _base_assignment(),
        "phase": "uploading",
        "artifacts": [],
    }
    normalized = normalize_journal(raw)
    assert normalized["schema_version"] == ASSIGNMENT_SCHEMA_VERSION
    assert normalized["stage"] == "Uploading"
