#!/usr/bin/env python3
"""Release candidate verification receipt builder and isolated release gate."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
from typing import Any
from urllib.parse import urlencode
from urllib.request import Request, urlopen

HEX_64 = re.compile(r"^[0-9a-f]{64}$")
HEX_40 = re.compile(r"^[0-9a-f]{40}$")
SHA256_DIGEST = re.compile(r"^(?:sha256:)?([0-9a-f]{64})$")
NIGHTLY_LABEL = "ci-nightly"

REQUIRED_CHECKS: tuple[str, ...] = (
    "fresh_install",
    "upgrade_migration",
    "permission_check",
    "restore_check",
    "business_smoke",
    "sdk_distribution",
    "web_artifact_check",
    "tui_package",
)


def _normalize_sha256(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    match = SHA256_DIGEST.fullmatch(value.strip().lower())
    return match.group(1) if match else None


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    tmp.write_text(
        json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    tmp.replace(path)


def _github_get(api_base: str, path: str, token: str) -> Any:
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "yoao-release-gate",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = Request(f"{api_base.rstrip('/')}{path}", headers=headers, method="GET")
    with urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def evaluate_weekly_gate(
    open_issues: list[dict[str, Any]],
    scheduled_runs: list[dict[str, Any]] | None = None,
    *,
    checked_at: str | None = None,
) -> dict[str, Any]:
    blocking_issues = [
        {
            "number": int(issue["number"]),
            "title": str(issue.get("title", "")),
            "url": str(issue.get("html_url", "")),
            "state": str(issue.get("state", "open")),
        }
        for issue in open_issues
        if isinstance(issue, dict)
        and "pull_request" not in issue
        and issue.get("state", "open") == "open"
    ]
    latest_run = None
    completed = [
        run
        for run in (scheduled_runs or [])
        if isinstance(run, dict)
        and (run.get("status") == "completed" or run.get("conclusion") is not None)
    ]
    completed.sort(
        key=lambda r: (str(r.get("created_at", "")), int(r.get("id") or 0)),
        reverse=True,
    )
    if completed:
        run = completed[0]
        latest_run = {
            "id": run.get("id"),
            "event": run.get("event", "schedule"),
            "head_sha": run.get("head_sha"),
            "conclusion": run.get("conclusion"),
            "html_url": run.get("html_url", ""),
            "created_at": run.get("created_at", ""),
        }
    reasons: list[str] = []
    if blocking_issues:
        nums = ", ".join(f"#{i['number']}" for i in blocking_issues)
        reasons.append(f"Open weekly full CI regression issue(s): {nums}")
    if latest_run is not None and latest_run.get("conclusion") != "success":
        reasons.append(
            f"Latest completed weekly full run {latest_run['id']} concluded {latest_run['conclusion']!r}"
        )
    status = "blocked" if reasons else "passed"
    return {
        "schema_version": 1,
        "status": status,
        "checked_at": checked_at
        or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "open_blocking_issues": blocking_issues,
        "latest_scheduled_run": latest_run,
        "reasons": reasons,
        "gate_isolation": {
            "blocks_release": True,
            "blocks_pr_or_dev_merge": False,
        },
    }


def _validate_artifacts(artifacts: dict[str, Any]) -> tuple[list[str], dict[str, Any]]:
    problems: list[str] = []
    normalized: dict[str, Any] = {}

    api = artifacts.get("api_image") if isinstance(artifacts, dict) else None
    if not isinstance(api, dict):
        problems.append("missing api_image artifact record")
    else:
        digest = _normalize_sha256(api.get("digest_sha256"))
        ref = str(api.get("ref", "")).strip()
        version = str(api.get("app_version", "")).strip()
        if not ref:
            problems.append("api_image.ref is required")
        if not digest:
            problems.append(
                "api_image.digest_sha256 must be a valid SHA-256 hex digest"
            )
        if not version:
            problems.append("api_image.app_version is required")
        normalized["api_image"] = {
            "ref": ref,
            "digest_sha256": f"sha256:{digest}" if digest else "",
            "app_version": version,
        }

    web = artifacts.get("web_artifact") if isinstance(artifacts, dict) else None
    if not isinstance(web, dict):
        problems.append("missing web_artifact record")
    else:
        img_digest = _normalize_sha256(web.get("image_digest_sha256"))
        dist_digest = _normalize_sha256(web.get("dist_manifest_sha256"))
        img_ref = str(web.get("image_ref", "")).strip()
        web_ver = str(web.get("web_version", "")).strip()
        asset_count = web.get("asset_count")
        if not img_ref:
            problems.append("web_artifact.image_ref is required")
        if not img_digest:
            problems.append(
                "web_artifact.image_digest_sha256 must be a valid SHA-256 hex digest"
            )
        if not dist_digest:
            problems.append(
                "web_artifact.dist_manifest_sha256 must be a valid SHA-256 hex digest"
            )
        if not web_ver:
            problems.append("web_artifact.web_version is required")
        if type(asset_count) is not int or asset_count < 1:
            problems.append("web_artifact.asset_count must be a positive integer")
        normalized["web_artifact"] = {
            "image_ref": img_ref,
            "image_digest_sha256": f"sha256:{img_digest}" if img_digest else "",
            "dist_manifest_sha256": f"sha256:{dist_digest}" if dist_digest else "",
            "asset_count": asset_count if type(asset_count) is int else 0,
            "web_version": web_ver,
        }

    sdk = artifacts.get("python_sdk") if isinstance(artifacts, dict) else None
    if not isinstance(sdk, dict):
        problems.append("missing python_sdk artifact record")
    else:
        wheel_sha = _normalize_sha256(sdk.get("wheel_sha256"))
        sdist_sha = _normalize_sha256(sdk.get("sdist_sha256"))
        wheel_name = str(sdk.get("wheel_name", "")).strip()
        sdist_name = str(sdk.get("sdist_name", "")).strip()
        sdk_ver = str(sdk.get("sdk_version", "")).strip()
        target_ver = str(sdk.get("platform_target_version", "")).strip()
        if not wheel_name.endswith(".whl"):
            problems.append("python_sdk.wheel_name must be a .whl filename")
        if not wheel_sha:
            problems.append(
                "python_sdk.wheel_sha256 must be a valid SHA-256 hex digest"
            )
        if not sdist_name.endswith(".tar.gz"):
            problems.append("python_sdk.sdist_name must be a .tar.gz filename")
        if not sdist_sha:
            problems.append(
                "python_sdk.sdist_sha256 must be a valid SHA-256 hex digest"
            )
        if not sdk_ver:
            problems.append("python_sdk.sdk_version is required")
        if not target_ver:
            problems.append("python_sdk.platform_target_version is required")
        normalized["python_sdk"] = {
            "wheel_name": wheel_name,
            "wheel_sha256": f"sha256:{wheel_sha}" if wheel_sha else "",
            "sdist_name": sdist_name,
            "sdist_sha256": f"sha256:{sdist_sha}" if sdist_sha else "",
            "sdk_version": sdk_ver,
            "platform_target_version": target_ver,
        }

    tui = artifacts.get("tui_artifact") if isinstance(artifacts, dict) else None
    if not isinstance(tui, dict):
        problems.append("missing tui_artifact record")
    else:
        archive_name = str(tui.get("archive_name", "")).strip()
        archive_sha = _normalize_sha256(tui.get("archive_sha256"))
        bundle_sha = _normalize_sha256(tui.get("bundle_sha256"))
        platform = str(tui.get("platform", "")).strip()
        tui_ver = str(tui.get("version", "")).strip()
        if not archive_name.endswith(".tar.gz"):
            problems.append("tui_artifact.archive_name must be a .tar.gz filename")
        if not archive_sha:
            problems.append(
                "tui_artifact.archive_sha256 must be a valid SHA-256 hex digest"
            )
        if not bundle_sha:
            problems.append(
                "tui_artifact.bundle_sha256 must be a valid SHA-256 hex digest"
            )
        if not platform:
            problems.append("tui_artifact.platform is required")
        if not tui_ver:
            problems.append("tui_artifact.version is required")
        normalized["tui_artifact"] = {
            "archive_name": archive_name,
            "archive_sha256": f"sha256:{archive_sha}" if archive_sha else "",
            "bundle_sha256": f"sha256:{bundle_sha}" if bundle_sha else "",
            "platform": platform,
            "version": tui_ver,
        }

    return problems, normalized


def evaluate_rc_verdict(
    *,
    rc_version: str,
    git_sha: str,
    run_id: str,
    run_attempt: str,
    artifacts: dict[str, Any],
    weekly_gate: dict[str, Any],
    checks: dict[str, dict[str, Any]],
    generated_at: str | None = None,
) -> dict[str, Any]:
    problems: list[str] = []
    if not rc_version or not rc_version.strip():
        problems.append("rc_version is required")
    if not HEX_40.fullmatch(git_sha.strip().lower()):
        problems.append(f"git_sha must be a 40-char hex SHA, got {git_sha!r}")

    artifact_problems, normalized_artifacts = _validate_artifacts(artifacts)
    problems.extend(artifact_problems)

    if not isinstance(weekly_gate, dict) or weekly_gate.get("status") != "passed":
        reasons = (
            weekly_gate.get("reasons")
            if isinstance(weekly_gate, dict)
            and isinstance(weekly_gate.get("reasons"), list)
            else []
        )
        if reasons:
            for r in reasons:
                problems.append(f"weekly full gate blocked: {r}")
        else:
            problems.append("weekly full gate did not report status=passed")

    normalized_checks: dict[str, dict[str, Any]] = {}
    for name in REQUIRED_CHECKS:
        entry = checks.get(name) if isinstance(checks, dict) else None
        if not isinstance(entry, dict):
            problems.append(f"missing required RC check receipt: {name}")
            normalized_checks[name] = {"status": "missing", "details": {}}
            continue
        status = str(entry.get("status", "missing"))
        normalized_checks[name] = {
            "status": status,
            "details": entry.get("details")
            if isinstance(entry.get("details"), dict)
            else {},
        }
        if status != "passed":
            problems.append(
                f"required RC check {name} did not pass (status={status!r})"
            )

    conclusion = "approved" if not problems else "blocked"
    return {
        "schema_version": 1,
        "generated_at": generated_at
        or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "rc_version": rc_version.strip(),
        "git_sha": git_sha.strip().lower(),
        "run_id": str(run_id),
        "run_attempt": str(run_attempt),
        "artifacts": normalized_artifacts,
        "weekly_full_gate": weekly_gate
        if isinstance(weekly_gate, dict)
        else {"status": "missing"},
        "checks": normalized_checks,
        "gate_isolation": {
            "blocks_release": True,
            "blocks_pr_or_dev_merge": False,
        },
        "conclusion": conclusion,
        "problems": problems,
    }


def validate_receipt(
    receipt: dict[str, Any],
    *,
    expected_sha: str | None = None,
    expected_version: str | None = None,
) -> list[str]:
    if not isinstance(receipt, dict):
        return ["receipt must be a JSON object"]
    recomputed = evaluate_rc_verdict(
        rc_version=str(receipt.get("rc_version", "")),
        git_sha=str(receipt.get("git_sha", "")),
        run_id=str(receipt.get("run_id", "")),
        run_attempt=str(receipt.get("run_attempt", "")),
        artifacts=receipt.get("artifacts") or {},
        weekly_gate=receipt.get("weekly_full_gate") or {},
        checks=receipt.get("checks") or {},
        generated_at=str(receipt.get("generated_at", "")),
    )
    problems = list(recomputed["problems"])
    if receipt.get("conclusion") != recomputed["conclusion"]:
        problems.append(
            f"receipt conclusion={receipt.get('conclusion')!r} disagrees with evaluated conclusion={recomputed['conclusion']!r}"
        )
    if receipt.get("conclusion") != "approved":
        if not problems:
            problems.append("receipt is not approved")
    isolation = receipt.get("gate_isolation")
    if (
        not isinstance(isolation, dict)
        or isolation.get("blocks_release") is not True
        or isolation.get("blocks_pr_or_dev_merge") is not False
    ):
        problems.append(
            "receipt gate_isolation must bind blocks_release=true and blocks_pr_or_dev_merge=false"
        )
    if expected_sha:
        want_sha = expected_sha.strip().lower()
        got_sha = str(receipt.get("git_sha", "")).strip().lower()
        if got_sha != want_sha:
            problems.append(
                f"receipt git_sha={got_sha!r} does not match expected SHA {want_sha!r}"
            )
    if expected_version:
        want_ver = expected_version.strip().removeprefix("v")
        rc_ver = str(receipt.get("rc_version", "")).strip().removeprefix("v")
        if rc_ver != want_ver and not rc_ver.startswith(f"{want_ver}-"):
            problems.append(
                f"receipt rc_version={rc_ver!r} does not correspond to release {want_ver!r}"
            )
        artifacts = receipt.get("artifacts") or {}
        api_ver = str((artifacts.get("api_image") or {}).get("app_version", "")).strip()
        web_ver = str(
            (artifacts.get("web_artifact") or {}).get("web_version", "")
        ).strip()
        if api_ver != want_ver:
            problems.append(
                f"receipt api_image.app_version={api_ver!r} != expected {want_ver!r}"
            )
        if web_ver != want_ver:
            problems.append(
                f"receipt web_artifact.web_version={web_ver!r} != expected {want_ver!r}"
            )
    return problems


def format_receipt_markdown(receipt: dict[str, Any]) -> str:
    artifacts = receipt.get("artifacts") or {}
    api = artifacts.get("api_image") or {}
    web = artifacts.get("web_artifact") or {}
    sdk = artifacts.get("python_sdk") or {}
    weekly = receipt.get("weekly_full_gate") or {}
    lines = [
        f"## Release Candidate Verification ({receipt.get('rc_version')})",
        "",
        f"- Conclusion: **`{receipt.get('conclusion')}`**",
        f"- Git SHA: `{receipt.get('git_sha')}`",
        f"- Gate isolation: blocks release = `{receipt['gate_isolation']['blocks_release']}`, blocks PR/`dev` merge = `{receipt['gate_isolation']['blocks_pr_or_dev_merge']}`",
        f"- Weekly full gate: `{weekly.get('status')}` (open `ci-nightly` issues: `{len(weekly.get('open_blocking_issues') or [])}`)",
        "",
        "### Verified artifacts",
        "",
        "| Artifact | Version / Name | Digest |",
        "| --- | --- | --- |",
        f"| API image | `{api.get('app_version')}` (`{api.get('ref')}`) | `{api.get('digest_sha256')}` |",
        f"| Web image + dist | `{web.get('web_version')}` ({web.get('asset_count')} assets) | `{web.get('image_digest_sha256')}` / `{web.get('dist_manifest_sha256')}` |",
        f"| Python SDK | `{sdk.get('sdk_version')}` (`{sdk.get('wheel_name')}`, `{sdk.get('sdist_name')}`) | `{sdk.get('wheel_sha256')}` / `{sdk.get('sdist_sha256')}` |",
        "",
        "### Verification checks",
        "",
        "| Check | Status |",
        "| --- | --- |",
    ]
    for name in REQUIRED_CHECKS:
        status = (receipt.get("checks") or {}).get(name, {}).get("status", "missing")
        lines.append(f"| `{name}` | `{status}` |")
    if receipt.get("problems"):
        lines.extend(["", "### Release blockers"])
        for problem in receipt["problems"]:
            lines.append(f"- {problem}")
    lines.append("")
    return "\n".join(lines)


def _cmd_check_weekly(args: argparse.Namespace) -> int:
    if args.snapshot is not None:
        raw = json.loads(args.snapshot.read_text(encoding="utf-8"))
        open_issues = raw.get("open_issues") or []
        scheduled_runs = raw.get("scheduled_runs") or []
    else:
        if not args.repo:
            print(
                "error: --repo is required unless --snapshot is supplied",
                file=sys.stderr,
            )
            return 2
        token = os.environ.get(args.token_env) or os.environ.get("GITHUB_TOKEN") or ""
        issue_q = urlencode(
            {"state": "open", "labels": NIGHTLY_LABEL, "per_page": "100"}
        )
        open_issues = _github_get(
            args.api_base, f"/repos/{args.repo}/issues?{issue_q}", token
        )
        run_q = urlencode(
            {"event": "schedule", "branch": args.branch, "per_page": "10"}
        )
        runs_payload = _github_get(
            args.api_base,
            f"/repos/{args.repo}/actions/workflows/{args.workflow_file}/runs?{run_q}",
            token,
        )
        scheduled_runs = list(runs_payload.get("workflow_runs") or [])

        dispatch_q = urlencode(
            {"event": "workflow_dispatch", "branch": args.branch, "per_page": "10"}
        )
        dispatch_payload = _github_get(
            args.api_base,
            f"/repos/{args.repo}/actions/workflows/{args.workflow_file}/runs?{dispatch_q}",
            token,
        )
        for run in dispatch_payload.get("workflow_runs") or []:
            if run.get("status") != "completed" and run.get("conclusion") is None:
                continue
            run_id = run.get("id")
            if not run_id:
                continue
            jobs_payload = _github_get(
                args.api_base,
                f"/repos/{args.repo}/actions/runs/{run_id}/jobs?per_page=100",
                token,
            )
            has_full_report = any(
                job.get("name") == "Report"
                and job.get("conclusion") not in (None, "skipped", "cancelled")
                for job in (jobs_payload.get("jobs") or [])
            )
            if has_full_report:
                scheduled_runs.append(run)
                break
    result = evaluate_weekly_gate(open_issues, scheduled_runs)
    if args.out is not None:
        _atomic_write_json(args.out, result)
    sys.stdout.write(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
    return 0 if result["status"] == "passed" else 1


def _cmd_evaluate(args: argparse.Namespace) -> int:
    artifacts = json.loads(args.artifacts.read_text(encoding="utf-8"))
    weekly_gate = (
        json.loads(args.weekly_gate.read_text(encoding="utf-8"))
        if args.weekly_gate.is_file()
        else {"status": "missing", "reasons": ["weekly gate receipt missing"]}
    )
    checks: dict[str, dict[str, Any]] = {}
    if args.checks_dir.exists():
        for name in REQUIRED_CHECKS:
            candidate = args.checks_dir / f"{name}.json"
            if candidate.is_file():
                try:
                    checks[name] = json.loads(candidate.read_text(encoding="utf-8"))
                except ValueError as exc:
                    checks[name] = {
                        "status": "unreadable",
                        "details": {"error": str(exc)},
                    }
    receipt = evaluate_rc_verdict(
        rc_version=args.rc_version,
        git_sha=args.git_sha,
        run_id=args.run_id,
        run_attempt=args.run_attempt,
        artifacts=artifacts,
        weekly_gate=weekly_gate,
        checks=checks,
    )
    if args.receipt_out is not None:
        _atomic_write_json(args.receipt_out, receipt)
    markdown = format_receipt_markdown(receipt)
    if args.summary_out is not None:
        args.summary_out.parent.mkdir(parents=True, exist_ok=True)
        args.summary_out.write_text(markdown, encoding="utf-8")
    sys.stdout.write(markdown)
    if receipt["conclusion"] != "approved":
        for problem in receipt["problems"]:
            print(f"::error::{problem}", file=sys.stderr)
        return 1
    return 0


def _cmd_validate_receipt(args: argparse.Namespace) -> int:
    receipt = json.loads(args.receipt.read_text(encoding="utf-8"))
    problems = validate_receipt(
        receipt,
        expected_sha=args.expected_sha,
        expected_version=args.expected_version,
    )
    if problems:
        for problem in problems:
            print(f"INVALID: {problem}", file=sys.stderr)
        return 1
    print(
        f"VALID RC RECEIPT: {receipt['rc_version']} ({receipt['git_sha'][:12]}) -> {receipt['conclusion']}"
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_weekly = sub.add_parser("check-weekly")
    p_weekly.add_argument("--repo", default="")
    p_weekly.add_argument("--branch", default="dev")
    p_weekly.add_argument("--workflow-file", default="ci.yml")
    p_weekly.add_argument(
        "--api-base", default=os.environ.get("GITHUB_API_URL", "https://api.github.com")
    )
    p_weekly.add_argument("--token-env", default="GH_TOKEN")
    p_weekly.add_argument("--snapshot", type=Path, default=None)
    p_weekly.add_argument("--out", type=Path, default=None)

    p_eval = sub.add_parser("evaluate")
    p_eval.add_argument("--rc-version", required=True)
    p_eval.add_argument("--git-sha", required=True)
    p_eval.add_argument("--run-id", default="local")
    p_eval.add_argument("--run-attempt", default="1")
    p_eval.add_argument("--artifacts", required=True, type=Path)
    p_eval.add_argument("--weekly-gate", required=True, type=Path)
    p_eval.add_argument("--checks-dir", required=True, type=Path)
    p_eval.add_argument("--receipt-out", required=True, type=Path)
    p_eval.add_argument("--summary-out", type=Path, default=None)

    p_val = sub.add_parser("validate-receipt")
    p_val.add_argument("receipt", type=Path)
    p_val.add_argument("--expected-sha", default=None)
    p_val.add_argument("--expected-version", default=None)

    args = parser.parse_args(argv)
    if args.command == "check-weekly":
        return _cmd_check_weekly(args)
    if args.command == "evaluate":
        return _cmd_evaluate(args)
    if args.command == "validate-receipt":
        return _cmd_validate_receipt(args)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
