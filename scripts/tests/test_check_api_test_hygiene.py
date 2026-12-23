"""Unit tests for scripts/checks/check_api_test_hygiene.py using isolated tmp directories."""

from __future__ import annotations

import json
from pathlib import Path
import sys

SCRIPTS_CHECKS = Path(__file__).resolve().parents[1] / "checks"
if str(SCRIPTS_CHECKS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_CHECKS))

import check_api_test_hygiene as hygiene  # noqa: E402


def _write(path: Path, content: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def _seed_minimal_repo(root: Path) -> None:
    _write(root / "apps/api/tests/__init__.py", "")
    _write(root / "apps/api/tests/conftest.py", "")
    _write(
        root / "apps/api/tests/test_annotation_slices.py",
        "def test_slice_polygon_on_s3_preserves_p2_matrix():\n    assert True\n",
    )
    _write(
        root / "apps/api/tests/test_gpu_rollout_control.py",
        "def test_gpu_rollout():\n    assert True\n",
    )
    _write(
        root / "apps/api/tests/ci-shard-plan.json",
        json.dumps(
            {
                "shards": [["tests/test_annotation_slices.py"], [], [], []],
                "pr": {
                    "shard_count": 3,
                    "full_only": ["tests/test_annotation_slices.py"],
                    "shards": [[], [], []],
                },
            }
        ),
    )
    _write(
        root / "scripts/ci/plan-ci.mjs",
        'export const CI_IGNORED_API_TESTS = new Set([\n  "tests/test_gpu_rollout_control.py",\n]);\n',
    )
    _write(
        root / ".github/workflows/ci.yml",
        "pytest --ignore=tests/test_gpu_rollout_control.py\n",
    )
    _write(
        root / "apps/api/tests/test_pytest_sharding.py",
        'CI_IGNORED_MODULES = frozenset({\n    "tests/test_gpu_rollout_control.py",\n})\n',
    )
    _write(
        root / ".github/docs-impact-map.json",
        json.dumps(
            {
                "rules": [
                    {
                        "id": "glob-and-dir",
                        "codeMatchers": [
                            "apps/api/tests/",
                            "apps/api/tests/test_*.py",
                            "apps/api/tests/test_annotation_slices.py",
                        ],
                    }
                ]
            }
        ),
    )


def test_negative_cases_block_dev_coded_names_and_stale_config_paths(tmp_path: Path):
    _seed_minimal_repo(tmp_path)
    _write(
        tmp_path / "apps/api/tests/test_slice2a_example.py",
        "def test_valid_behavior():\n    assert True\n",
    )
    _write(
        tmp_path / "apps/api/tests/test_plugin_behavior.py",
        (
            "def test_p2a_example():\n"
            "    assert True\n\n"
            "class TestNested:\n"
            "    async def test_r9_example(self):\n"
            "        assert True\n"
        ),
    )
    _write(
        tmp_path / "apps/api/tests/ci-shard-plan.json",
        json.dumps(
            {
                "shards": [["tests/test_missing_shard.py"], [], [], []],
                "pr": {
                    "shard_count": 3,
                    "full_only": ["tests/test_missing_full_only.py"],
                    "shards": [["tests/test_missing_pr_shard.py"], [], []],
                },
            }
        ),
    )
    _write(
        tmp_path / ".github/workflows/ci.yml",
        "pytest --ignore=tests/test_missing_ignored.py\n",
    )

    report = hygiene.run_check(tmp_path)
    assert not report.ok
    joined = "\n".join(report.blocking)
    assert "test_slice2a_example.py" in joined
    assert "test_p2a_example" in joined
    assert "TestNested.test_r9_example" in joined
    assert "tests/test_missing_shard.py" in joined
    assert "tests/test_missing_full_only.py" in joined
    assert "tests/test_missing_pr_shard.py" in joined
    assert "tests/test_missing_ignored.py" in joined
    assert hygiene.main(["--repo-root", str(tmp_path)]) == 1


def test_positive_cases_preserve_domain_terms_globs_and_indirect_imports(
    tmp_path: Path,
):
    _seed_minimal_repo(tmp_path)
    _write(
        tmp_path / "apps/api/tests/helper_leaf.py",
        "VALUE = 42\n",
    )
    _write(
        tmp_path / "apps/api/tests/helper_mid.py",
        "from tests.helper_leaf import VALUE\n",
    )
    _write(
        tmp_path / "apps/api/tests/test_kitti_calibration.py",
        (
            "from tests.helper_mid import VALUE\n"
            "def test_kitti_calibration_txt_preserves_p2_projection_translation():\n"
            "    assert VALUE == 42\n"
            "def test_s3_legacy_phase_handoff():\n"
            "    assert True\n"
        ),
    )

    report = hygiene.run_check(tmp_path)
    assert report.ok, report.blocking
    assert report.advisory == []
    assert hygiene.main(["--repo-root", str(tmp_path)]) == 0


def test_suspected_orphan_and_stale_prettierignore_report_advisory_but_exit_zero(
    tmp_path: Path,
):
    _seed_minimal_repo(tmp_path)
    _write(tmp_path / "apps/api/tests/unused_helper.py", "X = 1\n")
    _write(tmp_path / "apps/api/tests/fixtures/unused_fixture.json", "{}\n")
    _write(
        tmp_path / ".prettierignore",
        "apps/api/tests/fixtures/deleted_legacy/samples.json\n",
    )

    report = hygiene.run_check(tmp_path)
    assert report.ok, report.blocking
    joined = "\n".join(report.advisory)
    assert "apps/api/tests/unused_helper.py" in joined
    assert "apps/api/tests/fixtures/unused_fixture.json" in joined
    assert "deleted_legacy/samples.json" in joined
    assert hygiene.main(["--repo-root", str(tmp_path)]) == 0
