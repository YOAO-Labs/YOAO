#!/usr/bin/env python3
"""Compute two-week CI latency (incl. queue), resource usage, and weekly escape statistics."""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import json
import math
import os
from pathlib import Path
import sys
from typing import Any
from urllib.parse import urlencode
from urllib.request import Request, urlopen

TARGETS_SECONDS = {
    "non_docs_pr_p50": 12 * 60,
    "non_docs_pr_p95": 20 * 60,
    "docs_pr_p95": 4 * 60,
}

POLICY_METADATA = {
    "ten_minute_hard_gate": "cancelled",
    "merge_queue": "cancelled",
    "schedule_cadence": "weekly",
    "dev_push_tier": "pr-selective",
}

DOCS_ONLY_JOBS = frozenset({"Plan", "Docs", "Lint", "Verdict"})
PR_EXCLUDED_JOB_PATTERNS = (
    "Pytest 4",
    "E2E default-",
    "E2E layout-stress",
)


def parse_iso8601(value: str | None) -> datetime | None:
    if not value:
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    rank = (pct / 100.0) * (len(ordered) - 1)
    low = math.floor(rank)
    high = math.ceil(rank)
    if low == high:
        return float(ordered[low])
    weight = rank - low
    return float(ordered[low] * (1.0 - weight) + ordered[high] * weight)


def classify_pr_kind(run: dict[str, Any]) -> str:
    explicit = run.get("pr_kind")
    if explicit in {"docs-only", "non-docs"}:
        return explicit
    jobs = run.get("jobs") or []
    executed_names = {
        str(job.get("name", ""))
        for job in jobs
        if job.get("conclusion") not in {None, "skipped"}
    }
    if executed_names and executed_names.issubset(DOCS_ONLY_JOBS):
        return "docs-only"
    return "non-docs"


def summarize_run_timings(run: dict[str, Any]) -> dict[str, Any] | None:
    created = parse_iso8601(run.get("event_created_at") or run.get("created_at"))
    completed = parse_iso8601(run.get("completed_at") or run.get("updated_at"))
    if created is None or completed is None or completed < created:
        return None
    jobs = run.get("jobs") or []
    started_times: list[datetime] = []
    job_seconds = 0.0
    executed_jobs = 0
    for job in jobs:
        if job.get("conclusion") == "skipped":
            continue
        s = parse_iso8601(job.get("started_at"))
        c = parse_iso8601(job.get("completed_at"))
        if s is not None:
            started_times.append(s)
        if s is not None and c is not None and c >= s:
            job_seconds += (c - s).total_seconds()
            executed_jobs += 1
    first_started = (
        min(started_times)
        if started_times
        else parse_iso8601(run.get("run_started_at"))
    )
    total_seconds = (completed - created).total_seconds()
    queue_seconds = (
        max(0.0, (first_started - created).total_seconds())
        if first_started is not None
        else 0.0
    )
    execution_seconds = max(0.0, total_seconds - queue_seconds)
    return {
        "id": run.get("id"),
        "event": run.get("event"),
        "conclusion": run.get("conclusion"),
        "run_attempt": int(run.get("run_attempt", 1)),
        "pr_kind": classify_pr_kind(run)
        if run.get("event") == "pull_request"
        else None,
        "total_seconds": round(total_seconds, 2),
        "queue_seconds": round(queue_seconds, 2),
        "execution_seconds": round(execution_seconds, 2),
        "job_seconds": round(job_seconds, 2),
        "job_minutes": round(job_seconds / 60.0, 2),
        "executed_jobs": executed_jobs,
    }


def _aggregate_bucket(samples: list[dict[str, Any]]) -> dict[str, Any]:
    totals = [s["total_seconds"] for s in samples]
    queues = [s["queue_seconds"] for s in samples]
    job_secs = [s["job_seconds"] for s in samples]
    job_counts = [float(s["executed_jobs"]) for s in samples]
    return {
        "count": len(samples),
        "passed": sum(1 for s in samples if s["conclusion"] == "success"),
        "failed": sum(1 for s in samples if s["conclusion"] == "failure"),
        "total_minutes_p50": round((percentile(totals, 50) or 0.0) / 60.0, 2)
        if totals
        else None,
        "total_minutes_p95": round((percentile(totals, 95) or 0.0) / 60.0, 2)
        if totals
        else None,
        "total_minutes_max": round(max(totals) / 60.0, 2) if totals else None,
        "queue_minutes_p50": round((percentile(queues, 50) or 0.0) / 60.0, 2)
        if queues
        else None,
        "queue_minutes_p95": round((percentile(queues, 95) or 0.0) / 60.0, 2)
        if queues
        else None,
        "job_minutes_p50": round((percentile(job_secs, 50) or 0.0) / 60.0, 2)
        if job_secs
        else None,
        "job_minutes_p95": round((percentile(job_secs, 95) or 0.0) / 60.0, 2)
        if job_secs
        else None,
        "job_minutes_total": round(sum(job_secs) / 60.0, 2),
        "executed_jobs_p50": round(percentile(job_counts, 50) or 0.0, 1)
        if job_counts
        else None,
    }


def _classify_escape(issue: dict[str, Any]) -> dict[str, Any]:
    failed_jobs = issue.get("failed_jobs") or []
    job_names = [
        j.get("name", "") if isinstance(j, dict) else str(j) for j in failed_jobs
    ]
    explicit_escape = issue.get("pr_tier_escape")
    if isinstance(explicit_escape, bool):
        is_escape = explicit_escape
    else:
        is_escape = any(
            any(pattern in name for pattern in PR_EXCLUDED_JOB_PATTERNS)
            for name in job_names
        ) or bool(job_names)
    return {
        "number": issue.get("number"),
        "title": issue.get("title", ""),
        "state": issue.get("state", "open"),
        "failed_jobs": job_names,
        "pr_tier_escape": is_escape,
        "routing_followup": issue.get("routing_followup", ""),
    }


def compute_metrics(
    runs: list[dict[str, Any]],
    issues: list[dict[str, Any]] | None = None,
    *,
    window_days: int = 14,
) -> dict[str, Any]:
    issues = issues or []
    pr_non_docs: list[dict[str, Any]] = []
    pr_docs: list[dict[str, Any]] = []
    pr_cancelled_first_attempt = 0
    pr_retries_excluded = 0
    push_dev: list[dict[str, Any]] = []
    scheduled_full: list[dict[str, Any]] = []

    for run in runs:
        event = run.get("event")
        attempt = int(run.get("run_attempt", 1))
        conclusion = run.get("conclusion")
        if event == "pull_request":
            if attempt != 1:
                pr_retries_excluded += 1
                continue
            if conclusion == "cancelled":
                pr_cancelled_first_attempt += 1
                continue
            if conclusion not in {"success", "failure"}:
                continue
            summary = summarize_run_timings(run)
            if summary is None:
                continue
            if summary["pr_kind"] == "docs-only":
                pr_docs.append(summary)
            else:
                pr_non_docs.append(summary)
        elif event == "push":
            if conclusion not in {"success", "failure"}:
                continue
            summary = summarize_run_timings(run)
            if summary is not None:
                push_dev.append(summary)
        elif event == "schedule":
            if conclusion not in {"success", "failure"}:
                continue
            summary = summarize_run_timings(run)
            if summary is not None:
                scheduled_full.append(summary)

    non_docs_stats = _aggregate_bucket(pr_non_docs)
    docs_stats = _aggregate_bucket(pr_docs)
    push_stats = _aggregate_bucket(push_dev)
    schedule_stats = _aggregate_bucket(scheduled_full)

    escape_items = [_classify_escape(issue) for issue in issues]
    escape_count = sum(1 for item in escape_items if item["pr_tier_escape"])

    def _check_target(actual_min: float | None, limit_sec: int) -> dict[str, Any]:
        limit_min = round(limit_sec / 60.0, 2)
        if actual_min is None:
            return {
                "target_minutes": limit_min,
                "actual_minutes": None,
                "status": "insufficient_samples",
            }
        return {
            "target_minutes": limit_min,
            "actual_minutes": actual_min,
            "status": "met" if actual_min <= limit_min else "breached",
        }

    targets = {
        "non_docs_pr_p50": _check_target(
            non_docs_stats["total_minutes_p50"], TARGETS_SECONDS["non_docs_pr_p50"]
        ),
        "non_docs_pr_p95": _check_target(
            non_docs_stats["total_minutes_p95"], TARGETS_SECONDS["non_docs_pr_p95"]
        ),
        "docs_pr_p95": _check_target(
            docs_stats["total_minutes_p95"], TARGETS_SECONDS["docs_pr_p95"]
        ),
    }

    return {
        "schema_version": 1,
        "window_days": window_days,
        "policy": POLICY_METADATA,
        "sample_accounting": {
            "non_docs_pr_first_attempt": len(pr_non_docs),
            "docs_pr_first_attempt": len(pr_docs),
            "pr_cancelled_first_attempt_excluded": pr_cancelled_first_attempt,
            "pr_retry_attempts_excluded": pr_retries_excluded,
            "push_dev_completed": len(push_dev),
            "scheduled_full_completed": len(scheduled_full),
        },
        "non_docs_pr": non_docs_stats,
        "docs_pr": docs_stats,
        "push_dev": push_stats,
        "scheduled_full": schedule_stats,
        "scheduled_escapes": {
            "total_nightly_issues": len(escape_items),
            "escape_count": escape_count,
            "items": escape_items,
        },
        "targets": targets,
    }


def format_metrics_markdown(report: dict[str, Any]) -> str:
    nd = report["non_docs_pr"]
    dc = report["docs_pr"]
    pd = report["push_dev"]
    sf = report["scheduled_full"]
    tg = report["targets"]
    esc = report["scheduled_escapes"]
    acct = report["sample_accounting"]

    def _fmt(val: float | None, unit: str = "min") -> str:
        return f"{val:.2f} {unit}" if val is not None else "N/A"

    lines = [
        f"## Two-Week CI Observation Report ({report['window_days']} days)",
        "",
        "- Policy: ten-minute hard gate **cancelled**, merge queue **cancelled**, scheduled full **weekly**, `push: dev` **PR-selective**.",
        f"- Sample accounting: non-docs PR first-attempt `{acct['non_docs_pr_first_attempt']}`, docs PR first-attempt `{acct['docs_pr_first_attempt']}`, cancelled first-attempt excluded `{acct['pr_cancelled_first_attempt_excluded']}`, retry attempts excluded `{acct['pr_retry_attempts_excluded']}`.",
        "",
        "| Segment | Samples | Wall p50 (incl. queue) | Wall p95 (incl. queue) | Queue p50 / p95 | Job-min p50 / total |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
        f"| Non-docs PR (attempt 1) | {nd['count']} | {_fmt(nd['total_minutes_p50'])} | {_fmt(nd['total_minutes_p95'])} | {_fmt(nd['queue_minutes_p50'])} / {_fmt(nd['queue_minutes_p95'])} | {_fmt(nd['job_minutes_p50'], 'jm')} / {_fmt(nd['job_minutes_total'], 'jm')} |",
        f"| Docs-only PR (attempt 1) | {dc['count']} | {_fmt(dc['total_minutes_p50'])} | {_fmt(dc['total_minutes_p95'])} | {_fmt(dc['queue_minutes_p50'])} / {_fmt(dc['queue_minutes_p95'])} | {_fmt(dc['job_minutes_p50'], 'jm')} / {_fmt(dc['job_minutes_total'], 'jm')} |",
        f"| Push `dev` (PR-tier) | {pd['count']} | {_fmt(pd['total_minutes_p50'])} | {_fmt(pd['total_minutes_p95'])} | {_fmt(pd['queue_minutes_p50'])} / {_fmt(pd['queue_minutes_p95'])} | {_fmt(pd['job_minutes_p50'], 'jm')} / {_fmt(pd['job_minutes_total'], 'jm')} |",
        f"| Weekly full (`schedule`) | {sf['count']} | {_fmt(sf['total_minutes_p50'])} | {_fmt(sf['total_minutes_p95'])} | {_fmt(sf['queue_minutes_p50'])} / {_fmt(sf['queue_minutes_p95'])} | {_fmt(sf['job_minutes_p50'], 'jm')} / {_fmt(sf['job_minutes_total'], 'jm')} |",
        "",
        "### Target evaluation",
        "",
        "| Metric | Target | Actual | Status |",
        "| --- | ---: | ---: | --- |",
        f"| Non-docs PR p50 (incl. queue) | <= {tg['non_docs_pr_p50']['target_minutes']:.0f} min | {_fmt(tg['non_docs_pr_p50']['actual_minutes'])} | `{tg['non_docs_pr_p50']['status']}` |",
        f"| Non-docs PR p95 (incl. queue) | <= {tg['non_docs_pr_p95']['target_minutes']:.0f} min | {_fmt(tg['non_docs_pr_p95']['actual_minutes'])} | `{tg['non_docs_pr_p95']['status']}` |",
        f"| Docs-only PR p95 (incl. queue) | <= {tg['docs_pr_p95']['target_minutes']:.0f} min | {_fmt(tg['docs_pr_p95']['actual_minutes'])} | `{tg['docs_pr_p95']['status']}` |",
        "",
        "### Scheduled full escapes",
        "",
        f"- Total `ci-nightly` issues in window: `{esc['total_nightly_issues']}`",
        f"- PR-tier escapes caught by weekly full: `{esc['escape_count']}`",
    ]
    for item in esc["items"]:
        jobs_text = ", ".join(item["failed_jobs"]) or "(none)"
        lines.append(
            f"  - #{item['number']} `{item['state']}` ({'escape' if item['pr_tier_escape'] else 'non-escape'}): {item['title']} — failed jobs: {jobs_text}"
        )
    lines.append("")
    return "\n".join(lines)


def _github_get(api_base: str, path: str, token: str) -> Any:
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "yoao-ci-metrics",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = Request(f"{api_base.rstrip('/')}{path}", headers=headers, method="GET")
    with urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_github_window(
    *, api_base: str, repo: str, workflow: str, days: int, token: str
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    since = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%d")
    runs: list[dict[str, Any]] = []
    for page in range(1, 11):
        query = urlencode(
            {"created": f">={since}", "per_page": "100", "page": str(page)}
        )
        payload = _github_get(
            api_base, f"/repos/{repo}/actions/workflows/{workflow}/runs?{query}", token
        )
        batch = payload.get("workflow_runs") or []
        if not batch:
            break
        for run in batch:
            run_id = run["id"]
            attempt = run.get("run_attempt", 1)
            jobs_payload = _github_get(
                api_base,
                f"/repos/{repo}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100",
                token,
            )
            run["jobs"] = jobs_payload.get("jobs") or []
            runs.append(run)
        if len(batch) < 100:
            break

    issue_query = urlencode(
        {
            "state": "all",
            "labels": "ci-nightly",
            "since": f"{since}T00:00:00Z",
            "per_page": "100",
        }
    )
    raw_issues = _github_get(api_base, f"/repos/{repo}/issues?{issue_query}", token)
    issues = [i for i in raw_issues if isinstance(i, dict) and "pull_request" not in i]
    return runs, issues


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, default=None)
    parser.add_argument("--repo", default="")
    parser.add_argument("--workflow", default="ci.yml")
    parser.add_argument("--days", type=int, default=14)
    parser.add_argument(
        "--api-base", default=os.environ.get("GITHUB_API_URL", "https://api.github.com")
    )
    parser.add_argument("--token-env", default="GH_TOKEN")
    parser.add_argument("--json-out", type=Path, default=None)
    parser.add_argument("--markdown-out", type=Path, default=None)
    args = parser.parse_args(argv)

    if args.input is not None:
        raw = json.loads(args.input.read_text(encoding="utf-8"))
        runs = raw.get("runs") or []
        issues = raw.get("issues") or []
    elif args.repo:
        token = os.environ.get(args.token_env) or os.environ.get("GITHUB_TOKEN") or ""
        runs, issues = fetch_github_window(
            api_base=args.api_base,
            repo=args.repo,
            workflow=args.workflow,
            days=args.days,
            token=token,
        )
    else:
        parser.error("supply either --input <snapshot.json> or --repo <owner/repo>")

    report = compute_metrics(runs, issues, window_days=args.days)
    markdown = format_metrics_markdown(report)
    if args.json_out is not None:
        args.json_out.write_text(
            json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
    if args.markdown_out is not None:
        args.markdown_out.write_text(markdown, encoding="utf-8")
    else:
        sys.stdout.write(markdown)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
