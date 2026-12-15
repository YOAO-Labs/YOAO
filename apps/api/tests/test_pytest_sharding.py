"""Tests for full/PR backend sharding, 3-shard completeness, and pre-collection skipping."""

from __future__ import annotations

from decimal import Decimal
import json
from pathlib import Path
import subprocess
import sys

import pytest

from tests import plan_shards, pytest_sharding

API_ROOT = Path(__file__).resolve().parents[1]
PLAN_PATH = Path(__file__).resolve().with_name("ci-shard-plan.json")
CI_IGNORED_MODULES = frozenset(
    {
        "tests/test_gpu_membership_activation.py",
        "tests/test_gpu_backend_fence.py",
        "tests/test_gpu_rollout_control.py",
        "tests/test_gpu_plugin_admission_native.py",
        "tests/test_gpu_arbiter_proof_recovery.py",
        "tests/test_project_role_audit.py",
    }
)


def _active_api_test_modules() -> list[str]:
    return sorted(
        path.relative_to(API_ROOT).as_posix()
        for path in (API_ROOT / "tests").glob("test_*.py")
        if path.relative_to(API_ROOT).as_posix() not in CI_IGNORED_MODULES
    )


def test_parse_shard_selection_rejects_invalid_combinations():
    assert pytest_sharding.parse_shard_selection(None, None, "full") is None
    with pytest.raises(pytest.UsageError):
        pytest_sharding.parse_shard_selection(0, None, "full")
    with pytest.raises(pytest.UsageError):
        pytest_sharding.parse_shard_selection(None, 3, "full")
    with pytest.raises(pytest.UsageError):
        pytest_sharding.parse_shard_selection(0, 0, "full")
    with pytest.raises(pytest.UsageError):
        pytest_sharding.parse_shard_selection(3, 3, "pr")
    with pytest.raises(pytest.UsageError):
        pytest_sharding.parse_shard_selection(-1, 3, "pr")
    with pytest.raises(pytest.UsageError):
        pytest_sharding.parse_shard_selection(0, 3, "nightly")


def test_real_ci_shard_plan_three_pr_shards_have_no_omissions_or_duplicates():
    modules = _active_api_test_modules()
    assert len(modules) > 50
    plan = pytest_sharding.load_shard_plan(PLAN_PATH, count=3, tier="pr")
    for heavy in plan.full_only:
        assert (API_ROOT / heavy).is_file(), f"missing full_only file: {heavy}"

    audit = pytest_sharding.verify_partition_completeness(
        modules,
        count=3,
        tier="pr",
        assigned=plan.assigned,
        full_only=plan.full_only,
    )
    assert audit["ok"] is True, audit
    assert audit["missing"] == []
    assert audit["extra"] == []
    assert audit["duplicates"] == []
    assert audit["empty_shards"] == []
    assert audit["selected_count"] + audit["skipped_full_only_count"] == len(modules)
    assert all(size > 0 for size in audit["shard_sizes"])

    pulled = sorted(plan.full_only)[0]
    pullback_audit = pytest_sharding.verify_partition_completeness(
        modules,
        count=3,
        tier="pr",
        assigned=plan.assigned,
        full_only=plan.full_only,
        include_tests=[f"apps/api/{pulled}"],
    )
    assert pullback_audit["ok"] is True, pullback_audit
    assert pullback_audit["pulled_back"] == [pulled]
    assert pullback_audit["missing_pulled_back"] == []
    assert pullback_audit["selected_count"] == audit["selected_count"] + 1
    assert sum(pulled in shard for shard in pullback_audit["shards"]) == 1


def test_real_ci_shard_plan_four_full_shards_have_no_omissions_or_duplicates():
    modules = _active_api_test_modules()
    plan = pytest_sharding.load_shard_plan(PLAN_PATH, count=4, tier="full")
    audit = pytest_sharding.verify_partition_completeness(
        modules,
        count=4,
        tier="full",
        assigned=plan.assigned,
    )
    assert audit["ok"] is True, audit
    assert audit["selected_count"] == len(modules)
    assert audit["skipped_full_only_count"] == 0
    assert audit["missing"] == []
    assert audit["duplicates"] == []
    assert audit["empty_shards"] == []


def test_load_shard_plan_rejects_overlap_between_pr_shards_and_full_only(
    tmp_path: Path,
):
    bad = tmp_path / "bad-plan.json"
    bad.write_text(
        json.dumps(
            {
                "shards": [[], [], [], []],
                "pr": {
                    "shard_count": 3,
                    "full_only": ["tests/test_a.py"],
                    "shards": [["tests/test_a.py"], [], []],
                },
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(pytest.UsageError, match="both pr.shards and pr.full_only"):
        pytest_sharding.load_shard_plan(bad, count=3, tier="pr")


def test_subprocess_pr_tier_skips_full_only_import_and_pulls_back_changed_tests(
    tmp_path: Path,
):
    tests_dir = tmp_path / "tests"
    tests_dir.mkdir()
    (tests_dir / "conftest.py").write_text(
        f"""
import sys
sys.path.insert(0, {str(API_ROOT)!r})
from tests import pytest_sharding

def pytest_addoption(parser):
    pytest_sharding.pytest_addoption(parser)

def pytest_configure(config):
    pytest_sharding.pytest_configure(config)

def pytest_ignore_collect(collection_path, config):
    return pytest_sharding.pytest_ignore_collect(collection_path, config)

def pytest_collection_modifyitems(config, items):
    pytest_sharding.pytest_collection_modifyitems(config, items)
""".strip()
        + "\n",
        encoding="utf-8",
    )
    for idx in range(9):
        (tests_dir / f"test_fast_{idx}.py").write_text(
            f"def test_ok_{idx}():\n    assert True\n", encoding="utf-8"
        )
    (tests_dir / "test_heavy_never_import.py").write_text(
        "raise RuntimeError('full_only module must not be imported in PR tier')\n",
        encoding="utf-8",
    )
    (tests_dir / "test_heavy_changed.py").write_text(
        "def test_pulled_back():\n    assert 1 + 1 == 2\n", encoding="utf-8"
    )
    plan_file = tests_dir / "plan.json"
    plan_file.write_text(
        json.dumps(
            {
                "shards": [[], [], [], []],
                "pr": {
                    "shard_count": 3,
                    "budget_seconds": 60,
                    "full_only": [
                        "tests/test_heavy_never_import.py",
                        "tests/test_heavy_changed.py",
                    ],
                    "shards": [[], [], []],
                },
            }
        ),
        encoding="utf-8",
    )

    executed_per_shard: list[set[str]] = []
    for shard_index in range(3):
        result = subprocess.run(
            [
                sys.executable,
                "-m",
                "pytest",
                "-v",
                "--shard-index",
                str(shard_index),
                "--shard-count",
                "3",
                "--shard-tier",
                "pr",
                "--shard-plan",
                str(plan_file),
                "--include-tests",
                "apps/api/tests/test_heavy_changed.py",
            ],
            cwd=tmp_path,
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 0, result.stdout + result.stderr
        passed_nodes = {
            line.split(" ", 1)[0]
            for line in result.stdout.splitlines()
            if " PASSED" in line
        }
        assert passed_nodes, f"shard {shard_index} ran zero tests"
        executed_per_shard.append(passed_nodes)

    all_executed = [node for group in executed_per_shard for node in group]
    assert len(all_executed) == len(set(all_executed)), (
        "duplicate execution across shards"
    )
    expected_nodes = {
        f"tests/test_fast_{idx}.py::test_ok_{idx}" for idx in range(9)
    } | {"tests/test_heavy_changed.py::test_pulled_back"}
    assert set(all_executed) == expected_nodes


def test_plan_shards_builds_valid_full_and_pr_partitions():
    seconds = {
        f"tests/test_mod_{idx:02d}.py": Decimal(str(50 + idx * 35)) for idx in range(20)
    }
    plan, full_loads, pr_loads = plan_shards.build_plan(
        "https://example.invalid/run/1",
        seconds,
        full_shards=4,
        longest=10,
        pr_shards=3,
        pr_budget_seconds=1260,
    )
    assert len(plan["shards"]) == 4
    assert len(full_loads) == 4
    assert plan["pr"]["shard_count"] == 3
    assert len(plan["pr"]["shards"]) == 3
    assert len(pr_loads) == 3
    assert sum(pr_loads) <= Decimal("1260")
    assert len(plan["pr"]["full_only"]) > 0
    assert not (
        set(plan["pr"]["full_only"])
        & {m for group in plan["pr"]["shards"] for m in group}
    )
