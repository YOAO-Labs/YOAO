"""Tests for fail-closed CI / Verdict receipt verification."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parents[1] / "ci" / "verify-ci-verdict.py"
SPEC = importlib.util.spec_from_file_location("verify_ci_verdict", MODULE_PATH)
assert SPEC and SPEC.loader
verdict = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(verdict)

RECEIPT = "a" * 40 + "/999/1"


def _make_plan(
    *,
    tier: str = "pr",
    mode: str = "selective",
    enabled: set[str] | None = None,
    pytest_shards: list[int] | None = None,
    pytest_changed: list[str] | None = None,
    vitest_shards: list[int] | None = None,
    plugin_sdk_pythons: list[str] | None = None,
    plugin_sdk_js: bool = False,
    e2e_required: dict | None = None,
) -> dict:
    enabled = enabled or set()
    jobs = {key: (key in enabled) for key in verdict.JOB_KEY_MAP}
    jobs["lint_scope"] = "docs" if mode == "docs-only" else "full"
    jobs["pytest_shard_count"] = len(pytest_shards or [])
    jobs["pytest_mode"] = (
        "full" if tier == "full" else ("pr" if "pytest" in enabled else "none")
    )
    jobs["timeline_layout"] = False
    if e2e_required is None:
        if "e2e_suites" in enabled:
            e2e_required = {
                "classification": "app-code",
                "reason": "smoke",
                "suites": [
                    {"suite": "smoke", "planned": True, "flakyPolicy": "forbid"}
                ],
            }
        else:
            e2e_required = {
                "classification": "docs-only" if mode == "docs-only" else "non-browser",
                "reason": "No browser suites required.",
                "suites": [],
            }
    return {
        "schema_version": 1,
        "receipt": RECEIPT,
        "tier": tier,
        "mode": mode,
        "jobs": jobs,
        "e2e_required": e2e_required,
        "expected_receipts": {
            "vitest_shards": list(vitest_shards or []),
            "pytest_shards": list(pytest_shards or []),
            "pytest_changed_tests": list(pytest_changed or []),
            "plugin_sdk_pythons": list(plugin_sdk_pythons or []),
            "plugin_sdk_js": plugin_sdk_js,
            "e2e_suites": [s["suite"] for s in e2e_required["suites"]],
        },
    }


def _make_jobs(plan: dict, overrides: dict[str, str] | None = None) -> dict:
    result = {"plan": {"result": "success"}}
    for plan_key, gh_key in verdict.JOB_KEY_MAP.items():
        result[gh_key] = {"result": "success" if plan["jobs"][plan_key] else "skipped"}
    for key, val in (overrides or {}).items():
        result[key] = {"result": val}
    return result


def _write_vitest(
    root: Path, shard: int, files: list[str], *, failed: int = 0, passed_each: int = 2
) -> None:
    suites = []
    for file in files:
        assertions = [
            {"fullName": f"{file} case {idx}", "status": "passed"}
            for idx in range(passed_each)
        ]
        if failed > 0:
            assertions.append({"fullName": f"{file} broken", "status": "failed"})
        suites.append(
            {
                "name": file,
                "status": "failed" if failed > 0 else "passed",
                "assertionResults": assertions,
            }
        )
    payload = {
        "success": failed == 0,
        "numFailedTests": failed * len(files),
        "numFailedTestSuites": len(files) if failed > 0 else 0,
        "numPassedTests": passed_each * len(files),
        "testResults": suites,
    }
    target = root / f"vitest-results-{shard}" / f"vitest-results-{shard}.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(payload), encoding="utf-8")


def _write_pytest(root: Path, shard: int, cases: list[tuple[str, str, str]]) -> None:
    failures = sum(1 for _, _, status in cases if status == "failed")
    errors = sum(1 for _, _, status in cases if status == "error")
    lines = [
        f'<testsuite name="pytest" tests="{len(cases)}" failures="{failures}" errors="{errors}">'
    ]
    for module, name, status in cases:
        classname = module.removesuffix(".py").replace("/", ".")
        if status == "passed":
            lines.append(
                f'  <testcase classname="{classname}" file="{module}" name="{name}" time="0.1"/>'
            )
        elif status == "skipped":
            lines.append(
                f'  <testcase classname="{classname}" file="{module}" name="{name}" time="0.0"><skipped/></testcase>'
            )
        elif status == "failed":
            lines.append(
                f'  <testcase classname="{classname}" file="{module}" name="{name}" time="0.1"><failure message="regression"/></testcase>'
            )
        elif status == "error":
            lines.append(
                f'  <testcase classname="{classname}" file="{module}" name="{name}" time="0.1"><error message="boom"/></testcase>'
            )
    lines.append("</testsuite>")
    target = root / f"backend-test-results-{shard}" / "pytest-results.xml"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("\n".join(lines), encoding="utf-8")


def _write_e2e(
    root: Path,
    suite: str,
    *,
    expected: int = 4,
    unexpected: int = 0,
    flaky: int = 0,
    skipped: int = 0,
    outcome: str = "success",
) -> None:
    root.mkdir(parents=True, exist_ok=True)
    (root / f"{suite}.json").write_text(
        json.dumps(
            {
                "suite": suite,
                "outcome": outcome,
                "stats": {
                    "expected": expected,
                    "unexpected": unexpected,
                    "flaky": flaky,
                    "skipped": skipped,
                },
            }
        ),
        encoding="utf-8",
    )


def test_docs_only_verdict_passes_when_only_docs_and_lint_run():
    plan = _make_plan(mode="docs-only", enabled={"docs", "lint"})
    result = verdict.evaluate_verdict(
        plan=plan,
        jobs=_make_jobs(plan),
        expected_receipt=RECEIPT,
        plan_receipt=RECEIPT,
    )
    assert result["ok"] is True, result["problems"]


def test_selective_pr_verdict_passes_with_complete_receipts(tmp_path: Path):
    plan = _make_plan(
        enabled={
            "lint",
            "web",
            "vitest",
            "test_s3",
            "pytest",
            "e2e_build",
            "e2e_suites",
        },
        vitest_shards=[1, 2, 3],
        pytest_shards=[0, 1, 2],
        pytest_changed=["tests/test_changed.py"],
    )
    vitest_dir = tmp_path / "vitest"
    pytest_dir = tmp_path / "pytest"
    e2e_dir = tmp_path / "e2e"
    for shard in (1, 2, 3):
        _write_vitest(vitest_dir, shard, [f"src/a_{shard}.test.ts"])
    _write_pytest(pytest_dir, 0, [("tests/test_a.py", "test_one", "passed")])
    _write_pytest(pytest_dir, 1, [("tests/test_changed.py", "test_two", "passed")])
    _write_pytest(pytest_dir, 2, [("tests/test_c.py", "test_three", "passed")])
    _write_e2e(e2e_dir, "smoke", expected=9)

    result = verdict.evaluate_verdict(
        plan=plan,
        jobs=_make_jobs(plan),
        expected_receipt=RECEIPT,
        plan_receipt=RECEIPT,
        vitest_dir=vitest_dir,
        pytest_dir=pytest_dir,
        e2e_status_dir=e2e_dir,
    )
    assert result["ok"] is True, result["problems"]


def test_missing_reports_fail_closed(tmp_path: Path):
    plan = _make_plan(
        enabled={"lint", "vitest", "test_s3", "pytest", "e2e_build", "e2e_suites"},
        vitest_shards=[1, 2, 3],
        pytest_shards=[0, 1, 2],
    )
    vitest_dir = tmp_path / "vitest"
    pytest_dir = tmp_path / "pytest"
    e2e_dir = tmp_path / "e2e"
    _write_vitest(vitest_dir, 1, ["src/a.test.ts"])
    _write_vitest(vitest_dir, 2, ["src/b.test.ts"])
    _write_pytest(pytest_dir, 0, [("tests/test_a.py", "test_1", "passed")])
    _write_pytest(pytest_dir, 1, [("tests/test_b.py", "test_2", "passed")])

    result = verdict.evaluate_verdict(
        plan=plan,
        jobs=_make_jobs(plan),
        expected_receipt=RECEIPT,
        plan_receipt=RECEIPT,
        vitest_dir=vitest_dir,
        pytest_dir=pytest_dir,
        e2e_status_dir=e2e_dir,
    )
    assert result["ok"] is False
    joined = "\n".join(result["problems"])
    assert "missing Vitest report for shard 3" in joined
    assert "missing Pytest JUnit report for shard 2" in joined
    assert "missing E2E status receipt for suite: smoke" in joined


def test_zero_cases_and_all_skipped_fail_closed(tmp_path: Path):
    plan = _make_plan(
        enabled={"lint", "vitest", "test_s3", "pytest", "e2e_build", "e2e_suites"},
        vitest_shards=[1],
        pytest_shards=[0, 1],
    )
    vitest_dir = tmp_path / "vitest"
    pytest_dir = tmp_path / "pytest"
    e2e_dir = tmp_path / "e2e"
    _write_vitest(vitest_dir, 1, [], passed_each=0)
    _write_pytest(pytest_dir, 0, [])
    _write_pytest(pytest_dir, 1, [("tests/test_skip.py", "test_only_skip", "skipped")])
    _write_e2e(e2e_dir, "smoke", expected=0, skipped=3)

    result = verdict.evaluate_verdict(
        plan=plan,
        jobs=_make_jobs(plan),
        expected_receipt=RECEIPT,
        plan_receipt=RECEIPT,
        vitest_dir=vitest_dir,
        pytest_dir=pytest_dir,
        e2e_status_dir=e2e_dir,
    )
    assert result["ok"] is False
    joined = "\n".join(result["problems"])
    assert "executed zero test suites" in joined
    assert "collected zero test cases" in joined
    assert "executed zero passing cases" in joined
    assert "execute >=1 passing case" in joined


def test_injected_regressions_fail_closed(tmp_path: Path):
    plan = _make_plan(
        enabled={"lint", "vitest", "test_s3", "pytest", "e2e_build", "e2e_suites"},
        vitest_shards=[1],
        pytest_shards=[0],
    )
    vitest_dir = tmp_path / "vitest"
    pytest_dir = tmp_path / "pytest"
    e2e_dir = tmp_path / "e2e"
    _write_vitest(vitest_dir, 1, ["src/ui.test.ts"], failed=1)
    _write_pytest(pytest_dir, 0, [("tests/test_api.py", "test_reg", "failed")])
    _write_e2e(e2e_dir, "smoke", expected=8, unexpected=1)

    result = verdict.evaluate_verdict(
        plan=plan,
        jobs=_make_jobs(plan),
        expected_receipt=RECEIPT,
        plan_receipt=RECEIPT,
        vitest_dir=vitest_dir,
        pytest_dir=pytest_dir,
        e2e_status_dir=e2e_dir,
    )
    assert result["ok"] is False
    joined = "\n".join(result["problems"])
    assert "Vitest shard 1 reported failures" in joined
    assert "Pytest shard 0 reported failures=1" in joined
    assert "0 unexpected failures" in joined


def test_candidate_success_cannot_substitute_for_native_sdk_distribution():
    plan = _make_plan(enabled={"python_sdk_pytest"})
    for result in ("skipped", "cancelled", "failure"):
        jobs = _make_jobs(
            plan, {"python-sdk-pytest": result, "sdk-integration": "success"}
        )
        decision = verdict.evaluate_verdict(
            plan=plan, jobs=jobs, expected_receipt=RECEIPT, plan_receipt=RECEIPT
        )
        assert decision["ok"] is False
        assert (
            f"job python-sdk-pytest expected success, got {result}"
            in decision["problems"]
        )


def test_duplicate_shard_modules_omitted_changed_test_and_stale_receipt_fail(
    tmp_path: Path,
):
    plan = _make_plan(
        enabled={"lint", "test_s3", "pytest"},
        pytest_shards=[0, 1],
        pytest_changed=["tests/test_must_run.py"],
    )
    pytest_dir = tmp_path / "pytest"
    _write_pytest(pytest_dir, 0, [("tests/test_dup.py", "test_a", "passed")])
    _write_pytest(pytest_dir, 1, [("tests/test_dup.py", "test_b", "passed")])

    result = verdict.evaluate_verdict(
        plan=plan,
        jobs=_make_jobs(plan, overrides={"lint": "cancelled"}),
        expected_receipt=RECEIPT,
        plan_receipt="b" * 40 + "/999/2",
        pytest_dir=pytest_dir,
    )
    assert result["ok"] is False
    joined = "\n".join(result["problems"])
    assert "plan receipt mismatch" in joined
    assert "job lint expected success, got cancelled" in joined
    assert "duplicate Pytest module across shards 0 and 1: tests/test_dup.py" in joined
    assert (
        "changed Pytest file missing from shard JUnit reports: tests/test_must_run.py"
        in joined
    )


def _write_plugin_sdk_receipt(
    root: Path,
    py_ver: str,
    *,
    sdk_ver: str = "0.23.2",
    plugin_ver: str = "0.5.0",
    skipped: int = 0,
    run_js: bool = False,
) -> None:
    target = root / f"plugin-sdk-test-results-{py_ver}" / "plugin-sdk-receipt.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schema_version": 1,
        "ok": skipped == 0,
        "python_version": py_ver,
        "packages": {
            "yoao-sdk": {"version": sdk_ver},
            "yoao-plugin-sdk": {"version": plugin_ver},
            "@yoao/plugin-sdk": {"version": plugin_ver},
        },
        "suites": {
            "core": {"passed": 10, "failed": 0, "errors": 0, "skipped": skipped},
            "mask": {"passed": 5, "failed": 0, "errors": 0, "skipped": 0},
            "inference": {"passed": 8, "failed": 0, "errors": 0, "skipped": 0},
            "javascript": (
                {
                    "executed": True,
                    "passed": 25,
                    "failed": 0,
                    "skipped": 0,
                    "sandbox_bridge_tested": True,
                    "cli_validate_tested": True,
                }
                if run_js
                else {"executed": False}
            ),
        },
    }
    target.write_text(json.dumps(payload), encoding="utf-8")


def test_plugin_sdk_verdict_enforces_receipts_versions_and_non_skipped_suites(
    tmp_path: Path,
):
    plan = _make_plan(
        enabled={"plugin_sdk_pytest"},
        plugin_sdk_pythons=["3.10", "3.11", "3.12"],
        plugin_sdk_js=True,
    )
    jobs = _make_jobs(plan)
    ps_dir = tmp_path / "plugin-sdk"
    _write_plugin_sdk_receipt(ps_dir, "3.10")
    _write_plugin_sdk_receipt(ps_dir, "3.11")
    _write_plugin_sdk_receipt(ps_dir, "3.12", run_js=True)

    expected_versions = {
        "yoao-sdk": "0.23.2",
        "yoao-plugin-sdk": "0.5.0",
        "@yoao/plugin-sdk": "0.5.0",
    }
    ok_result = verdict.evaluate_verdict(
        plan=plan,
        jobs=jobs,
        expected_receipt=RECEIPT,
        plan_receipt=RECEIPT,
        plugin_sdk_dir=ps_dir,
        expected_sdk_versions=expected_versions,
    )
    assert ok_result["ok"] is True, ok_result["problems"]

    mismatch = verdict.evaluate_verdict(
        plan=plan,
        jobs=jobs,
        expected_receipt=RECEIPT,
        plan_receipt=RECEIPT,
        plugin_sdk_dir=ps_dir,
        expected_sdk_versions={**expected_versions, "yoao-plugin-sdk": "0.5.1"},
    )
    assert mismatch["ok"] is False
    assert any("version mismatch" in p for p in mismatch["problems"])

    skipped_dir = tmp_path / "plugin-sdk-skipped"
    _write_plugin_sdk_receipt(skipped_dir, "3.10", skipped=1)
    _write_plugin_sdk_receipt(skipped_dir, "3.11")
    skipped_res = verdict.evaluate_verdict(
        plan=plan,
        jobs=jobs,
        expected_receipt=RECEIPT,
        plan_receipt=RECEIPT,
        plugin_sdk_dir=skipped_dir,
        expected_sdk_versions=expected_versions,
    )
    assert skipped_res["ok"] is False
    joined = "\n".join(skipped_res["problems"])
    assert "missing Plugin SDK receipt for Python 3.12" in joined
    assert "suite core invalid counts" in joined
    assert "JS tarball suite receipt missing" in joined
