#!/usr/bin/env python3
"""Fail-closed CI / Verdict evaluator for job outcomes and Vitest/Pytest/E2E receipts."""

from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
import sys
from typing import Any
from xml.etree import ElementTree as ET

JOB_KEY_MAP: dict[str, str] = {
    "docs": "docs",
    "lint": "lint",
    "web": "web",
    "vitest": "vitest",
    "plugin_sdk": "plugin-sdk",
    "test_minio": "test-minio",
    "pytest": "pytest",
    "backend_migration_checks": "backend-migration-checks",
    "backend_script_tests": "backend-script-tests",
    "worktree_tests": "worktree-tests",
    "examples_pytest": "examples-pytest",
    "python_sdk_pytest": "python-sdk-pytest",
    "storage_agent_tests": "storage-agent-tests",
    "training_executor_tests": "training-executor-tests",
    "owner_contract_tests": "owner-contract-tests",
    "ml_cpu": "ml-cpu",
    "e2e_build": "e2e-build",
    "e2e_suites": "e2e-suites",
}

EMPTY_E2E_CLASSIFICATIONS = frozenset({"docs-only", "test-only", "non-browser"})


def _normalize_pytest_module(file_attr: str | None, classname: str) -> str:
    if file_attr:
        cleaned = file_attr.strip().replace("\\", "/")
        if cleaned.startswith("./"):
            cleaned = cleaned[2:]
        if cleaned.startswith("apps/api/"):
            cleaned = cleaned[len("apps/api/") :]
        return cleaned
    parts = [part for part in classname.split(".") if part]
    for idx, part in enumerate(parts):
        if part.startswith("test_") or part.endswith("_test"):
            return "/".join(parts[: idx + 1]) + ".py"
    if parts:
        return "/".join(parts) + ".py"
    return ""


def _find_vitest_report(vitest_dir: Path | None, shard: int) -> Path | None:
    if vitest_dir is None or not vitest_dir.exists():
        return None
    candidates = [
        vitest_dir / f"vitest-results-{shard}.json",
        vitest_dir / f"vitest-results-{shard}" / f"vitest-results-{shard}.json",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def _find_pytest_report(pytest_dir: Path | None, shard_index: int) -> Path | None:
    if pytest_dir is None or not pytest_dir.exists():
        return None
    candidates = [
        pytest_dir / f"backend-test-results-{shard_index}" / "pytest-results.xml",
        pytest_dir / f"pytest-results-{shard_index}.xml",
        pytest_dir / f"shard-{shard_index}" / "pytest-results.xml",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def _verify_vitest_receipts(
    expected_shards: list[int], vitest_dir: Path | None
) -> tuple[list[str], dict[str, Any]]:
    problems: list[str] = []
    if not expected_shards:
        return ["vitest planned without expected shard list"], {}
    seen_files: dict[str, int] = {}
    shard_stats: dict[str, Any] = {}
    for shard in expected_shards:
        report_path = _find_vitest_report(vitest_dir, shard)
        if report_path is None:
            problems.append(f"missing Vitest report for shard {shard}")
            continue
        try:
            data = json.loads(report_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            problems.append(f"unreadable Vitest report for shard {shard}: {exc}")
            continue
        if not isinstance(data, dict):
            problems.append(f"Vitest report for shard {shard} must be a JSON object")
            continue
        if data.get("success") is not True:
            problems.append(f"Vitest shard {shard} did not report success=true")
        failed_tests = data.get("numFailedTests")
        failed_suites = data.get("numFailedTestSuites")
        passed_tests = data.get("numPassedTests")
        if not all(
            type(v) is int and v >= 0
            for v in (failed_tests, failed_suites, passed_tests)
        ):
            problems.append(f"Vitest shard {shard} has invalid test count fields")
            continue
        if failed_tests > 0 or failed_suites > 0:
            problems.append(
                f"Vitest shard {shard} reported failures (tests={failed_tests}, suites={failed_suites})"
            )
        suites = data.get("testResults")
        if not isinstance(suites, list) or not suites:
            problems.append(f"Vitest shard {shard} executed zero test suites")
            continue
        counted_passed = 0
        counted_failed = 0
        for suite in suites:
            if not isinstance(suite, dict):
                problems.append(f"Vitest shard {shard} has malformed suite entry")
                continue
            name = str(suite.get("name", "")).strip()
            if not name:
                problems.append(f"Vitest shard {shard} has unnamed suite")
                continue
            if name in seen_files and seen_files[name] != shard:
                problems.append(
                    f"duplicate Vitest test file across shards {seen_files[name]} and {shard}: {name}"
                )
            seen_files[name] = shard
            if suite.get("status") != "passed":
                problems.append(
                    f"Vitest shard {shard} suite did not pass: {name} ({suite.get('status')})"
                )
            assertions = suite.get("assertionResults")
            if not isinstance(assertions, list) or not assertions:
                problems.append(
                    f"Vitest shard {shard} suite executed zero cases: {name}"
                )
                continue
            for case in assertions:
                status = case.get("status") if isinstance(case, dict) else None
                if status == "passed":
                    counted_passed += 1
                elif status in {"skipped", "todo", "pending"}:
                    continue
                else:
                    counted_failed += 1
        if counted_failed > 0:
            problems.append(
                f"Vitest shard {shard} has {counted_failed} failed or unfinished assertion(s)"
            )
        if counted_passed == 0 or passed_tests == 0:
            problems.append(f"Vitest shard {shard} executed zero passing cases")
        elif counted_passed != passed_tests:
            problems.append(
                f"Vitest shard {shard} numPassedTests={passed_tests} disagrees with assertionResults={counted_passed}"
            )
        shard_stats[str(shard)] = {
            "suites": len(suites),
            "passed": counted_passed,
            "failed": counted_failed,
        }
    return problems, shard_stats


def _verify_pytest_receipts(
    expected_shards: list[int],
    changed_tests: list[str],
    pytest_dir: Path | None,
) -> tuple[list[str], dict[str, Any]]:
    problems: list[str] = []
    if not expected_shards:
        return ["pytest planned without expected shard list"], {}
    seen_modules: dict[str, int] = {}
    seen_cases: set[tuple[str, str]] = set()
    module_counts: dict[str, Counter[str]] = {}
    shard_stats: dict[str, Any] = {}

    for shard_index in expected_shards:
        report_path = _find_pytest_report(pytest_dir, shard_index)
        if report_path is None:
            problems.append(f"missing Pytest JUnit report for shard {shard_index}")
            continue
        try:
            root = ET.parse(report_path).getroot()
        except (OSError, ET.ParseError) as exc:
            problems.append(
                f"unreadable Pytest JUnit report for shard {shard_index}: {exc}"
            )
            continue
        suites = [root] if root.tag == "testsuite" else root.findall(".//testsuite")
        for suite in suites:
            for attr in ("failures", "errors"):
                try:
                    value = int(suite.get(attr, "0"))
                except ValueError:
                    problems.append(
                        f"Pytest shard {shard_index} has non-integer {attr} attribute"
                    )
                    continue
                if value > 0:
                    problems.append(
                        f"Pytest shard {shard_index} reported {attr}={value}"
                    )
        cases = list(root.iter("testcase"))
        if not cases:
            problems.append(f"Pytest shard {shard_index} collected zero test cases")
            continue
        counts: Counter[str] = Counter()
        for case in cases:
            classname = case.attrib.get("classname", "")
            name = case.attrib.get("name", "")
            if not name:
                problems.append(f"Pytest shard {shard_index} has unnamed testcase")
                continue
            case_key = (classname, name)
            if case_key in seen_cases:
                problems.append(
                    f"duplicate Pytest testcase across reports: {classname}::{name}"
                )
            seen_cases.add(case_key)
            module = _normalize_pytest_module(case.attrib.get("file"), classname)
            if module:
                prev_shard = seen_modules.get(module)
                if prev_shard is not None and prev_shard != shard_index:
                    problems.append(
                        f"duplicate Pytest module across shards {prev_shard} and {shard_index}: {module}"
                    )
                seen_modules[module] = shard_index
            if case.find("error") is not None:
                status = "error"
            elif case.find("failure") is not None:
                status = "failed"
            elif case.find("skipped") is not None:
                status = "skipped"
            else:
                status = "passed"
            counts[status] += 1
            if module:
                module_counts.setdefault(module, Counter())[status] += 1
        if counts["failed"] > 0 or counts["error"] > 0:
            problems.append(
                f"Pytest shard {shard_index} had failed={counts['failed']} error={counts['error']}"
            )
        if counts["passed"] == 0:
            problems.append(f"Pytest shard {shard_index} executed zero passing cases")
        shard_stats[str(shard_index)] = dict(counts)

    for changed in changed_tests:
        normalized = _normalize_pytest_module(changed, "")
        result = module_counts.get(normalized)
        if result is None:
            problems.append(
                f"changed Pytest file missing from shard JUnit reports: {normalized}"
            )
        elif result["passed"] == 0 or result["failed"] > 0 or result["error"] > 0:
            problems.append(
                f"changed Pytest file must have >=1 passed and 0 failed/error: {normalized} ({dict(result)})"
            )

    return problems, shard_stats


def _verify_e2e_receipts(
    e2e_planned: bool,
    e2e_required: dict[str, Any],
    e2e_status_dir: Path | None,
) -> tuple[list[str], dict[str, Any]]:
    problems: list[str] = []
    if not isinstance(e2e_required, dict):
        return ["e2e_required manifest missing or invalid"], {}
    classification = e2e_required.get("classification")
    reason = e2e_required.get("reason")
    suites = e2e_required.get("suites")
    if not isinstance(suites, list):
        return ["e2e_required.suites must be a list"], {}

    if not e2e_planned:
        if classification not in EMPTY_E2E_CLASSIFICATIONS:
            problems.append(
                f"e2e_suites skipped with invalid classification: {classification!r}"
            )
        if not isinstance(reason, str) or not reason.strip():
            problems.append("empty E2E manifest requires a nonblank reason")
        if suites:
            problems.append("skipped e2e_suites cannot carry non-empty required suites")
        return problems, {"classification": classification, "suites": {}}

    if classification != "app-code" or not suites:
        return ["planned e2e_suites requires app-code manifest with >=1 suite"], {}

    suite_states: dict[str, str] = {}
    seen_suites: set[str] = set()
    for entry in suites:
        if not isinstance(entry, dict) or not isinstance(entry.get("suite"), str):
            problems.append("invalid E2E suite entry in required manifest")
            continue
        suite = entry["suite"].strip()
        if not suite or suite in seen_suites:
            problems.append(f"blank or duplicate E2E suite in manifest: {suite!r}")
            continue
        seen_suites.add(suite)
        if entry.get("planned") is not True:
            problems.append(f"required E2E suite must have planned=true: {suite}")
            continue
        if e2e_status_dir is None or not (e2e_status_dir / f"{suite}.json").is_file():
            problems.append(f"missing E2E status receipt for suite: {suite}")
            suite_states[suite] = "missing"
            continue
        status_path = e2e_status_dir / f"{suite}.json"
        try:
            status = json.loads(status_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            problems.append(f"unreadable E2E status receipt for {suite}: {exc}")
            suite_states[suite] = "unreadable"
            continue
        if status.get("suite") != suite:
            problems.append(
                f"E2E receipt suite mismatch for {suite}: got {status.get('suite')!r}"
            )
            suite_states[suite] = "suite-mismatch"
            continue
        outcome = status.get("outcome")
        if outcome != "success":
            problems.append(f"E2E suite {suite} outcome was {outcome!r}")
            suite_states[suite] = str(outcome)
            continue
        stats = status.get("stats")
        if not isinstance(stats, dict) or not all(
            type(stats.get(k)) is int and stats.get(k) >= 0
            for k in ("expected", "unexpected", "flaky", "skipped")
        ):
            problems.append(f"E2E suite {suite} has malformed stats")
            suite_states[suite] = "malformed-success"
            continue
        if stats["expected"] + stats["flaky"] == 0 or stats["unexpected"] > 0:
            problems.append(
                f"E2E suite {suite} must execute >=1 passing case with 0 unexpected failures"
            )
            suite_states[suite] = "malformed-success"
            continue
        if entry.get("flakyPolicy") == "forbid" and stats["flaky"] > 0:
            problems.append(
                f"E2E suite {suite} forbids flaky retries (flaky={stats['flaky']})"
            )
            suite_states[suite] = "core-flaky"
            continue
        suite_states[suite] = "passed"
    return problems, {"classification": classification, "suites": suite_states}


def evaluate_verdict(
    *,
    plan: dict[str, Any],
    jobs: dict[str, Any],
    expected_receipt: str,
    plan_receipt: str,
    vitest_dir: Path | None = None,
    pytest_dir: Path | None = None,
    e2e_status_dir: Path | None = None,
) -> dict[str, Any]:
    problems: list[str] = []
    if not expected_receipt:
        problems.append("expected_receipt is required")
    if plan_receipt != expected_receipt:
        problems.append(
            f"plan receipt mismatch: output={plan_receipt!r}, expected={expected_receipt!r}"
        )
    if plan.get("receipt") != expected_receipt:
        problems.append(
            f"plan artifact receipt mismatch: artifact={plan.get('receipt')!r}, expected={expected_receipt!r}"
        )

    if not isinstance(jobs, dict) or not jobs:
        problems.append("needs job map is empty or invalid")
        jobs = {}

    plan_job = jobs.get("plan")
    if not isinstance(plan_job, dict) or plan_job.get("result") != "success":
        problems.append(
            f"plan job must succeed (got {plan_job.get('result') if isinstance(plan_job, dict) else None!r})"
        )

    planned_jobs = plan.get("jobs")
    if not isinstance(planned_jobs, dict):
        problems.append("plan.jobs missing or invalid")
        planned_jobs = {}

    job_rows: list[dict[str, str]] = [
        {
            "job": "plan",
            "expected": "success",
            "actual": str(
                plan_job.get("result") if isinstance(plan_job, dict) else "missing"
            ),
        }
    ]
    for plan_key, gh_job_id in JOB_KEY_MAP.items():
        should_run = planned_jobs.get(plan_key)
        if type(should_run) is not bool:
            problems.append(f"plan.jobs.{plan_key} must be boolean")
            continue
        expected_result = "success" if should_run else "skipped"
        actual_entry = jobs.get(gh_job_id)
        actual_result = (
            actual_entry.get("result") if isinstance(actual_entry, dict) else "missing"
        )
        job_rows.append(
            {
                "job": gh_job_id,
                "expected": expected_result,
                "actual": str(actual_result),
            }
        )
        if actual_result != expected_result:
            problems.append(
                f"job {gh_job_id} expected {expected_result}, got {actual_result}"
            )

    expected_receipts = plan.get("expected_receipts") or {}
    vitest_stats: dict[str, Any] = {}
    if planned_jobs.get("vitest") is True:
        v_problems, vitest_stats = _verify_vitest_receipts(
            list(expected_receipts.get("vitest_shards") or []), vitest_dir
        )
        problems.extend(v_problems)

    pytest_stats: dict[str, Any] = {}
    if planned_jobs.get("pytest") is True:
        expected_pytest_shards = list(expected_receipts.get("pytest_shards") or [])
        declared_count = planned_jobs.get("pytest_shard_count")
        if declared_count != len(expected_pytest_shards):
            problems.append(
                f"pytest_shard_count={declared_count} disagrees with expected_receipts.pytest_shards={expected_pytest_shards}"
            )
        p_problems, pytest_stats = _verify_pytest_receipts(
            expected_pytest_shards,
            list(expected_receipts.get("pytest_changed_tests") or []),
            pytest_dir,
        )
        problems.extend(p_problems)

    e2e_problems, e2e_stats = _verify_e2e_receipts(
        planned_jobs.get("e2e_suites") is True,
        plan.get("e2e_required") or {},
        e2e_status_dir,
    )
    problems.extend(e2e_problems)

    return {
        "ok": len(problems) == 0,
        "tier": plan.get("tier"),
        "mode": plan.get("mode"),
        "receipt": expected_receipt,
        "jobs": job_rows,
        "vitest": vitest_stats,
        "pytest": pytest_stats,
        "e2e": e2e_stats,
        "problems": problems,
    }


def format_verdict_markdown(result: dict[str, Any]) -> str:
    lines = [
        f"### CI Verdict ({result.get('tier')} / {result.get('mode')})",
        "",
        f"- Receipt: `{result.get('receipt')}`",
        f"- Status: **{'PASS' if result['ok'] else 'FAIL'}**",
        "",
        "| Job | Expected | Actual |",
        "| --- | --- | --- |",
    ]
    for row in result["jobs"]:
        lines.append(f"| `{row['job']}` | `{row['expected']}` | `{row['actual']}` |")
    if result["vitest"]:
        lines.extend(["", "**Vitest shards**"])
        for shard, stats in sorted(result["vitest"].items()):
            lines.append(
                f"- Shard {shard}: {stats['suites']} suites, {stats['passed']} passed, {stats['failed']} failed"
            )
    if result["pytest"]:
        lines.extend(["", "**Pytest shards**"])
        for shard, stats in sorted(result["pytest"].items()):
            lines.append(
                f"- Shard {shard}: passed={stats.get('passed', 0)}, skipped={stats.get('skipped', 0)}, failed={stats.get('failed', 0)}, error={stats.get('error', 0)}"
            )
    if result["problems"]:
        lines.extend(["", "**Blockers**"])
        for problem in result["problems"]:
            lines.append(f"- {problem}")
    lines.append("")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", required=True, type=Path)
    parser.add_argument("--jobs", required=True, type=Path)
    parser.add_argument("--expected-receipt", required=True)
    parser.add_argument("--plan-receipt", required=True)
    parser.add_argument("--vitest-dir", type=Path, default=None)
    parser.add_argument("--pytest-dir", type=Path, default=None)
    parser.add_argument("--e2e-status-dir", type=Path, default=None)
    parser.add_argument("--json-out", type=Path, default=None)
    args = parser.parse_args(argv)

    try:
        plan = json.loads(args.plan.read_text(encoding="utf-8"))
        jobs = json.loads(args.jobs.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"CI Verdict FAIL: cannot load plan/jobs JSON: {exc}", file=sys.stderr)
        return 2

    result = evaluate_verdict(
        plan=plan,
        jobs=jobs,
        expected_receipt=args.expected_receipt,
        plan_receipt=args.plan_receipt,
        vitest_dir=args.vitest_dir,
        pytest_dir=args.pytest_dir,
        e2e_status_dir=args.e2e_status_dir,
    )
    if args.json_out is not None:
        args.json_out.write_text(
            json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
    sys.stdout.write(format_verdict_markdown(result))
    if not result["ok"]:
        for problem in result["problems"]:
            print(f"::error::{problem}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
