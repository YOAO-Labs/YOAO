#!/usr/bin/env python3
"""Automated GitHub Issue state machine for weekly nocturnal full CI runs."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
from typing import Any
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

NIGHTLY_LABEL = "ci-nightly"
NIGHTLY_LABEL_COLOR = "b60205"
NIGHTLY_LABEL_DESC = "Weekly nocturnal full CI regression blocking release approval"
STATE_MARKER_RE = re.compile(
    r"<!--\s*yoao-ci-nightly-state:\s*(\{.*?\})\s*-->", re.DOTALL
)


@dataclass(frozen=True)
class RunContext:
    repo: str
    branch: str
    head_sha: str
    run_id: str
    run_attempt: str
    run_url: str
    verdict_result: str
    failed_jobs: tuple[dict[str, str], ...]
    last_green_sha: str | None = None
    drill_mode: str | None = None
    timestamp: str = ""

    @property
    def run_key(self) -> str:
        return f"{self.run_id}/{self.run_attempt}"


def parse_state_marker(body: str | None) -> dict[str, Any]:
    if not body:
        return {}
    match = STATE_MARKER_RE.search(body)
    if not match:
        return {}
    try:
        parsed = json.loads(match.group(1))
    except ValueError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def encode_state_marker(state: dict[str, Any]) -> str:
    payload = json.dumps(state, sort_keys=True, separators=(",", ":"))
    return f"<!-- yoao-ci-nightly-state: {payload} -->"


def _compare_range(ctx: RunContext) -> tuple[str, str | None]:
    short_head = ctx.head_sha[:12]
    if ctx.last_green_sha and ctx.last_green_sha != ctx.head_sha:
        short_base = ctx.last_green_sha[:12]
        return (
            f"{short_base}..{short_head}",
            f"https://github.com/{ctx.repo}/compare/{ctx.last_green_sha}...{ctx.head_sha}",
        )
    return (short_head, None)


def _format_failed_jobs_table(failed_jobs: tuple[dict[str, str], ...]) -> list[str]:
    if not failed_jobs:
        return ["- Failed jobs: `(verdict failed without individual job breakdown)`"]
    lines = ["| Job | Result |", "| --- | --- |"]
    for job in failed_jobs:
        name = job.get("name", "unknown")
        result = job.get("result", "failure")
        url = job.get("url")
        label = f"[{name}]({url})" if url else f"`{name}`"
        lines.append(f"| {label} | `{result}` |")
    return lines


def build_issue_body(
    ctx: RunContext, *, previous_state: dict[str, Any] | None = None
) -> tuple[str, dict[str, Any]]:
    prev = previous_state or {}
    first_failed_sha = prev.get("first_failed_sha") or ctx.head_sha
    recorded_runs = list(prev.get("recorded_runs") or [])
    if ctx.run_key not in recorded_runs:
        recorded_runs.append(ctx.run_key)
    commit_range, compare_url = _compare_range(ctx)
    state = {
        "schema_version": 1,
        "status": "open",
        "branch": ctx.branch,
        "first_failed_sha": first_failed_sha,
        "latest_failed_sha": ctx.head_sha,
        "last_green_sha": ctx.last_green_sha,
        "latest_run_id": ctx.run_id,
        "latest_run_attempt": ctx.run_attempt,
        "latest_run_url": ctx.run_url,
        "recorded_runs": recorded_runs,
        "failed_jobs": [
            {"name": j.get("name", ""), "result": j.get("result", "failure")}
            for j in ctx.failed_jobs
        ],
        "drill_mode": ctx.drill_mode,
        "updated_at": ctx.timestamp,
    }
    range_line = (
        f"[`{commit_range}`]({compare_url})" if compare_url else f"`{commit_range}`"
    )
    lines = [
        f"## Weekly full CI failure on `{ctx.branch}`",
        "",
        f"- Latest run: [{ctx.run_id} (attempt {ctx.run_attempt})]({ctx.run_url})",
        f"- Verdict: `{ctx.verdict_result}`",
        f"- First failing SHA: `{first_failed_sha}`",
        f"- Latest failing SHA: `{ctx.head_sha}`",
        f"- Commit range since last green weekly full run: {range_line}",
        f"- Failures recorded in this incident: {len(recorded_runs)}",
        "",
        "### Failed jobs",
        "",
        *_format_failed_jobs_table(ctx.failed_jobs),
        "",
        "### Gate impact",
        "",
        "- **Blocks release candidate approval** (`Release verify / Weekly full gate`).",
        "- **Does not block daily PR or `dev` merges.**",
        "- This issue closes automatically once a subsequent weekly full run passes.",
    ]
    if ctx.drill_mode:
        lines.extend(
            [
                "",
                f"> Drill run (`simulate_report={ctx.drill_mode}`): generated for incident lifecycle verification.",
            ]
        )
    lines.extend(["", encode_state_marker(state), ""])
    return "\n".join(lines), state


def build_update_comment(ctx: RunContext) -> str:
    commit_range, compare_url = _compare_range(ctx)
    range_line = (
        f"[`{commit_range}`]({compare_url})" if compare_url else f"`{commit_range}`"
    )
    lines = [
        f"Weekly full CI is still failing on `{ctx.branch}`.",
        "",
        f"- Run: [{ctx.run_id} (attempt {ctx.run_attempt})]({ctx.run_url})",
        f"- Head SHA: `{ctx.head_sha}`",
        f"- Commit range since last green run: {range_line}",
        "",
        *_format_failed_jobs_table(ctx.failed_jobs),
    ]
    return "\n".join(lines)


def build_recovery_comment(ctx: RunContext) -> str:
    lines = [
        f"Weekly full CI recovered on `{ctx.branch}` and passed `CI / Verdict`.",
        "",
        f"- Passing run: [{ctx.run_id} (attempt {ctx.run_attempt})]({ctx.run_url})",
        f"- Passing SHA: `{ctx.head_sha}`",
        f"- Recovered at: `{ctx.timestamp}`",
        "",
        "Closing this blocking regression issue automatically.",
    ]
    return "\n".join(lines)


def plan_issue_action(
    ctx: RunContext, open_issues: list[dict[str, Any]]
) -> dict[str, Any]:
    real_issues = sorted(
        (issue for issue in open_issues if "pull_request" not in issue),
        key=lambda item: int(item["number"]),
    )
    is_green = ctx.verdict_result == "success"

    if is_green:
        if not real_issues:
            return {
                "action": "noop",
                "reason": "Weekly full CI passed and no open ci-nightly issue exists.",
                "issue_numbers": [],
            }
        return {
            "action": "close",
            "reason": f"Weekly full CI recovered; closing {len(real_issues)} open ci-nightly issue(s).",
            "issue_numbers": [int(i["number"]) for i in real_issues],
            "comment": build_recovery_comment(ctx),
        }

    if not real_issues:
        body, state = build_issue_body(ctx)
        prefix = "[CI Drill] " if ctx.drill_mode else "[CI] "
        return {
            "action": "create",
            "reason": "Weekly full CI failed with no open ci-nightly issue.",
            "title": f"{prefix}Weekly full regression on {ctx.branch}",
            "labels": [NIGHTLY_LABEL],
            "body": body,
            "state": state,
        }

    primary = real_issues[0]
    previous_state = parse_state_marker(primary.get("body"))
    recorded_runs = set(previous_state.get("recorded_runs") or [])
    if ctx.run_key in recorded_runs:
        return {
            "action": "noop",
            "reason": f"Run {ctx.run_key} already recorded on issue #{primary['number']}.",
            "issue_numbers": [int(primary["number"])],
        }

    body, state = build_issue_body(ctx, previous_state=previous_state)
    return {
        "action": "update",
        "reason": f"Weekly full CI still failing; updating issue #{primary['number']}.",
        "issue_number": int(primary["number"]),
        "duplicate_issue_numbers": [int(i["number"]) for i in real_issues[1:]],
        "body": body,
        "comment": build_update_comment(ctx),
        "state": state,
    }


class GitHubClient:
    def __init__(self, api_base: str, repo: str, token: str) -> None:
        self.api_base = api_base.rstrip("/")
        self.repo = repo
        self.token = token

    def _request(
        self, method: str, path: str, payload: dict[str, Any] | None = None
    ) -> Any:
        url = f"{self.api_base}{path}"
        headers = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "yoao-ci-nightly-report",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        data = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = Request(url, data=data, headers=headers, method=method)
        with urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw.strip() else None

    def ensure_label(self) -> None:
        encoded = quote(NIGHTLY_LABEL, safe="")
        try:
            self._request("GET", f"/repos/{self.repo}/labels/{encoded}")
        except HTTPError as exc:
            if exc.code != 404:
                raise
            self._request(
                "POST",
                f"/repos/{self.repo}/labels",
                {
                    "name": NIGHTLY_LABEL,
                    "color": NIGHTLY_LABEL_COLOR,
                    "description": NIGHTLY_LABEL_DESC,
                },
            )

    def list_open_nightly_issues(self) -> list[dict[str, Any]]:
        query = urlencode({"state": "open", "labels": NIGHTLY_LABEL, "per_page": "100"})
        items = self._request("GET", f"/repos/{self.repo}/issues?{query}")
        return items if isinstance(items, list) else []

    def create_issue(
        self, *, title: str, body: str, labels: list[str]
    ) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/repos/{self.repo}/issues",
            {"title": title, "body": body, "labels": labels},
        )

    def update_issue(self, number: int, *, body: str) -> dict[str, Any]:
        return self._request(
            "PATCH",
            f"/repos/{self.repo}/issues/{number}",
            {"body": body},
        )

    def close_issue(self, number: int) -> dict[str, Any]:
        return self._request(
            "PATCH",
            f"/repos/{self.repo}/issues/{number}",
            {"state": "closed", "state_reason": "completed"},
        )

    def create_comment(self, number: int, *, body: str) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/repos/{self.repo}/issues/{number}/comments",
            {"body": body},
        )

    def find_last_green_scheduled_sha(
        self, workflow_file: str, branch: str, current_run_id: str
    ) -> str | None:
        query = urlencode(
            {
                "event": "schedule",
                "status": "success",
                "branch": branch,
                "per_page": "20",
            }
        )
        try:
            data = self._request(
                "GET",
                f"/repos/{self.repo}/actions/workflows/{workflow_file}/runs?{query}",
            )
        except HTTPError:
            return None
        for run in data.get("workflow_runs") or []:
            if str(run.get("id")) == str(current_run_id):
                continue
            if run.get("conclusion") == "success" and run.get("head_sha"):
                return str(run["head_sha"])
        return None

    def fetch_failed_jobs(self, run_id: str, run_attempt: str) -> list[dict[str, str]]:
        try:
            data = self._request(
                "GET",
                f"/repos/{self.repo}/actions/runs/{run_id}/attempts/{run_attempt}/jobs?per_page=100",
            )
        except HTTPError:
            return []
        failed: list[dict[str, str]] = []
        for job in data.get("jobs") or []:
            conclusion = job.get("conclusion")
            if conclusion in {"failure", "timed_out", "cancelled", "startup_failure"}:
                name = str(job.get("name", ""))
                if name == "Report":
                    continue
                failed.append(
                    {
                        "name": name,
                        "result": str(conclusion),
                        "url": str(job.get("html_url", "")),
                    }
                )
        return failed


def execute_reconciliation(
    ctx: RunContext, client: GitHubClient, *, dry_run: bool = False
) -> dict[str, Any]:
    open_issues = client.list_open_nightly_issues()
    decision = plan_issue_action(ctx, open_issues)
    action = decision["action"]
    if dry_run or action == "noop":
        return {"executed": False, "dry_run": dry_run, **decision}

    if action == "create":
        client.ensure_label()
        created = client.create_issue(
            title=decision["title"],
            body=decision["body"],
            labels=decision["labels"],
        )
        return {
            "executed": True,
            "action": "create",
            "issue_number": int(created["number"]),
            "issue_url": created.get("html_url", ""),
            "reason": decision["reason"],
        }

    if action == "update":
        number = decision["issue_number"]
        client.update_issue(number, body=decision["body"])
        client.create_comment(number, body=decision["comment"])
        return {
            "executed": True,
            "action": "update",
            "issue_number": number,
            "duplicate_issue_numbers": decision["duplicate_issue_numbers"],
            "reason": decision["reason"],
        }

    if action == "close":
        closed_numbers: list[int] = []
        for number in decision["issue_numbers"]:
            client.create_comment(number, body=decision["comment"])
            client.close_issue(number)
            closed_numbers.append(number)
        return {
            "executed": True,
            "action": "close",
            "issue_numbers": closed_numbers,
            "reason": decision["reason"],
        }

    raise ValueError(f"Unsupported issue action: {action!r}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--branch", required=True)
    parser.add_argument("--head-sha", required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--run-attempt", default="1")
    parser.add_argument("--run-url", required=True)
    parser.add_argument("--verdict-result", required=True)
    parser.add_argument("--workflow-file", default="ci.yml")
    parser.add_argument(
        "--api-base", default=os.environ.get("GITHUB_API_URL", "https://api.github.com")
    )
    parser.add_argument("--token-env", default="GH_TOKEN")
    parser.add_argument("--failed-jobs-json", type=Path, default=None)
    parser.add_argument("--last-green-sha", default="")
    parser.add_argument(
        "--simulate",
        choices=("none", "failure", "recovery"),
        default="none",
    )
    parser.add_argument("--allow-drill", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--json-out", type=Path, default=None)
    args = parser.parse_args(argv)

    token = os.environ.get(args.token_env) or os.environ.get("GITHUB_TOKEN") or ""
    client = GitHubClient(args.api_base, args.repo, token)

    verdict_result = args.verdict_result
    drill_mode: str | None = None
    if args.simulate != "none":
        if not args.allow_drill:
            print(
                "::error::--simulate requires --allow-drill (permitted only in workflow_dispatch drills)",
                file=sys.stderr,
            )
            return 2
        drill_mode = args.simulate
        verdict_result = "failure" if args.simulate == "failure" else "success"

    failed_jobs: list[dict[str, str]] = []
    if args.failed_jobs_json is not None and args.failed_jobs_json.is_file():
        loaded = json.loads(args.failed_jobs_json.read_text(encoding="utf-8"))
        if isinstance(loaded, list):
            failed_jobs = [dict(item) for item in loaded]
    elif verdict_result != "success":
        if drill_mode == "failure":
            failed_jobs = [{"name": "Verdict (drill)", "result": "failure"}]
        else:
            failed_jobs = client.fetch_failed_jobs(args.run_id, args.run_attempt)

    last_green_sha = (
        args.last_green_sha.strip()
        or client.find_last_green_scheduled_sha(
            args.workflow_file, args.branch, args.run_id
        )
    )
    ctx = RunContext(
        repo=args.repo,
        branch=args.branch,
        head_sha=args.head_sha,
        run_id=str(args.run_id),
        run_attempt=str(args.run_attempt),
        run_url=args.run_url,
        verdict_result=verdict_result,
        failed_jobs=tuple(failed_jobs),
        last_green_sha=last_green_sha,
        drill_mode=drill_mode,
        timestamp=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    )

    outcome = execute_reconciliation(ctx, client, dry_run=args.dry_run)
    if args.json_out is not None:
        args.json_out.write_text(
            json.dumps(outcome, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
    print(
        f"### Weekly CI Report\n\n- Action: `{outcome['action']}`\n- Reason: {outcome['reason']}\n"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
