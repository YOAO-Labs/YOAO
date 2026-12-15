"""Tests for two-week CI latency, resource usage, and scheduled escape statistics."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import importlib.util
import json
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parents[1] / "ci" / "ci-metrics.py"
SPEC = importlib.util.spec_from_file_location("ci_metrics", MODULE_PATH)
assert SPEC and SPEC.loader
metrics = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(metrics)


def _ts(base: datetime, seconds: int) -> str:
    return (base + timedelta(seconds=seconds)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _make_run(
    run_id: int,
    *,
    event: str,
    conclusion: str,
    queue_s: int,
    exec_s: int,
    jobs: list[tuple[str, str, int]],
    attempt: int = 1,
) -> dict:
    base = datetime(2026, 12, 1, 8, 0, 0, tzinfo=timezone.utc) + timedelta(hours=run_id)
    job_entries = []
    for name, job_conclusion, duration_s in jobs:
        job_entries.append(
            {
                "name": name,
                "conclusion": job_conclusion,
                "started_at": _ts(base, queue_s),
                "completed_at": _ts(base, queue_s + duration_s),
            }
        )
    return {
        "id": run_id,
        "event": event,
        "conclusion": conclusion,
        "run_attempt": attempt,
        "created_at": _ts(base, 0),
        "run_started_at": _ts(base, queue_s),
        "completed_at": _ts(base, queue_s + exec_s),
        "jobs": job_entries,
    }


def test_metrics_computes_first_attempt_wall_queue_resources_and_escapes():
    runs = [
        _make_run(
            1,
            event="pull_request",
            conclusion="success",
            queue_s=60,
            exec_s=540,
            jobs=[
                ("Plan", "success", 20),
                ("Lint", "success", 120),
                ("Web", "success", 180),
                ("Vitest 1", "success", 180),
                ("E2E smoke", "success", 300),
                ("Pytest 1", "skipped", 0),
                ("Verdict", "success", 20),
            ],
        ),
        _make_run(
            2,
            event="pull_request",
            conclusion="success",
            queue_s=120,
            exec_s=900,
            jobs=[
                ("Plan", "success", 20),
                ("Pytest 1", "success", 480),
                ("Pytest 2", "success", 480),
                ("Pytest 3", "success", 480),
                ("Verdict", "success", 20),
            ],
        ),
        _make_run(
            3,
            event="pull_request",
            conclusion="success",
            queue_s=30,
            exec_s=120,
            jobs=[
                ("Plan", "success", 15),
                ("Docs", "success", 30),
                ("Lint", "success", 60),
                ("Pytest 1", "skipped", 0),
                ("Verdict", "success", 15),
            ],
        ),
        _make_run(
            4,
            event="pull_request",
            conclusion="cancelled",
            queue_s=10,
            exec_s=20,
            jobs=[("Plan", "cancelled", 10)],
        ),
        _make_run(
            5,
            event="pull_request",
            conclusion="success",
            attempt=2,
            queue_s=10,
            exec_s=60,
            jobs=[("Plan", "success", 10), ("Web", "success", 50)],
        ),
        _make_run(
            6,
            event="push",
            conclusion="success",
            queue_s=45,
            exec_s=495,
            jobs=[
                ("Plan", "success", 20),
                ("Pytest 1", "success", 420),
                ("Verdict", "success", 15),
            ],
        ),
        _make_run(
            7,
            event="schedule",
            conclusion="failure",
            queue_s=60,
            exec_s=3000,
            jobs=[
                ("Plan", "success", 30),
                ("Pytest 4", "failure", 1200),
                ("E2E layout-stress", "success", 900),
            ],
        ),
    ]
    issues = [
        {
            "number": 301,
            "title": "[CI] Weekly full regression on dev",
            "state": "closed",
            "failed_jobs": [{"name": "Pytest 4", "result": "failure"}],
        }
    ]
    report = metrics.compute_metrics(runs, issues, window_days=14)

    assert report["policy"]["ten_minute_hard_gate"] == "cancelled"
    assert report["policy"]["merge_queue"] == "cancelled"
    assert report["policy"]["schedule_cadence"] == "weekly"

    acct = report["sample_accounting"]
    assert acct["non_docs_pr_first_attempt"] == 2
    assert acct["docs_pr_first_attempt"] == 1
    assert acct["pr_cancelled_first_attempt_excluded"] == 1
    assert acct["pr_retry_attempts_excluded"] == 1
    assert acct["push_dev_completed"] == 1
    assert acct["scheduled_full_completed"] == 1

    assert report["non_docs_pr"]["total_minutes_p50"] == 13.5
    assert report["non_docs_pr"]["total_minutes_p95"] == 16.65
    assert report["non_docs_pr"]["queue_minutes_p50"] == 1.5
    assert report["non_docs_pr"]["job_minutes_total"] == round((820 + 1480) / 60.0, 2)

    assert report["docs_pr"]["total_minutes_p95"] == 2.5
    assert report["targets"]["non_docs_pr_p50"]["status"] == "breached"
    assert report["targets"]["non_docs_pr_p95"]["status"] == "met"
    assert report["targets"]["docs_pr_p95"]["status"] == "met"

    assert report["scheduled_escapes"]["total_nightly_issues"] == 1
    assert report["scheduled_escapes"]["escape_count"] == 1


def test_metrics_cli_emits_json_and_markdown(tmp_path: Path):
    snapshot = tmp_path / "runs.json"
    snapshot.write_text(
        json.dumps(
            {
                "runs": [
                    _make_run(
                        10,
                        event="pull_request",
                        conclusion="success",
                        queue_s=60,
                        exec_s=480,
                        jobs=[("Plan", "success", 20), ("Web", "success", 400)],
                    ),
                    _make_run(
                        11,
                        event="pull_request",
                        conclusion="success",
                        queue_s=20,
                        exec_s=100,
                        jobs=[
                            ("Plan", "success", 10),
                            ("Docs", "success", 30),
                            ("Lint", "success", 50),
                        ],
                    ),
                ],
                "issues": [],
            }
        ),
        encoding="utf-8",
    )
    json_out = tmp_path / "metrics.json"
    md_out = tmp_path / "metrics.md"
    rc = metrics.main(
        [
            "--input",
            str(snapshot),
            "--days",
            "14",
            "--json-out",
            str(json_out),
            "--markdown-out",
            str(md_out),
        ]
    )
    assert rc == 0
    parsed = json.loads(json_out.read_text(encoding="utf-8"))
    assert parsed["targets"]["non_docs_pr_p50"]["status"] == "met"
    assert parsed["targets"]["non_docs_pr_p95"]["status"] == "met"
    assert parsed["targets"]["docs_pr_p95"]["status"] == "met"
    md_text = md_out.read_text(encoding="utf-8")
    assert "ten-minute hard gate **cancelled**" in md_text
    assert "merge queue **cancelled**" in md_text
    assert "Non-docs PR p50" in md_text
