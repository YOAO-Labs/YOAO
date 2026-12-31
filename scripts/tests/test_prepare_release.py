"""Tests for scripts/ops/prepare-release.py and release-publish.yml integration."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sys

import yaml

ROOT = Path(__file__).resolve().parents[2]


def _load_module(name: str, rel_path: str):
    path = ROOT / rel_path
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


prepare = _load_module("prepare_release", "scripts/ops/prepare-release.py")
gate = _load_module("release_gate_pub", "scripts/ci/release-gate.py")


def _seed_fake_repo(root: Path, *, current_version: str = "0.26.2") -> None:
    (root / "docs" / "changelogs").mkdir(parents=True)
    (root / "apps" / "api" / "app").mkdir(parents=True)
    (root / "apps" / "web").mkdir(parents=True)
    (root / "apps" / "desktop").mkdir(parents=True)
    (root / "packages" / "python-sdk" / "src" / "yoao").mkdir(parents=True)

    (root / "CHANGELOG.md").write_text(
        "# Changelog\n\n"
        "| 版本组 | 文件 |\n"
        "| ------ | ---- |\n"
        "| 0.25.x | [docs/changelogs/0.25.x.md](docs/changelogs/0.25.x.md) |\n\n"
        "---\n\n"
        "## [Unreleased]\n\n"
        "### Added\n\n"
        "- New release automation.\n\n"
        f"## [{current_version}] - 2026-10-28\n\n"
        "### Fixed\n\n"
        "- Prior patch fix.\n",
        encoding="utf-8",
    )
    (root / "apps" / "api" / "app" / "config.py").write_text(
        f'class Settings:\n    app_version: str = "{current_version}"\n',
        encoding="utf-8",
    )
    (root / "apps" / "api" / "pyproject.toml").write_text(
        '[project]\nname = "api"\n'
        f'version = "{current_version}"\n'
        'dependencies = ["fastapi>=0.115.0"]\n\n'
        '[tool.ruff]\ntarget-version = "py311"\n',
        encoding="utf-8",
    )
    (root / "apps" / "web" / "package.json").write_text(
        json.dumps({"name": "web", "version": current_version}, indent=2) + "\n",
        encoding="utf-8",
    )
    (root / "apps" / "desktop" / "package.json").write_text(
        json.dumps({"name": "@yoao/desktop", "version": current_version}, indent=2)
        + "\n",
        encoding="utf-8",
    )
    (root / "apps" / "api" / "uv.lock").write_text(
        'version = 1\n\n[[package]]\nname = "api"\n'
        f'version = "{current_version}"\nsource = {{ virtual = "." }}\n',
        encoding="utf-8",
    )
    (root / "apps" / "api" / "openapi.snapshot.json").write_text(
        json.dumps({"openapi": "3.1.0", "info": {"version": current_version}}) + "\n",
        encoding="utf-8",
    )
    (
        root
        / "packages"
        / "python-sdk"
        / "src"
        / "yoao"
        / "_operation_catalog.generated.json"
    ).write_text(
        json.dumps({"schema_version": 1, "openapi_version": current_version}) + "\n",
        encoding="utf-8",
    )


def test_prepare_release_same_minor_promotes_unreleased_and_updates_versions(
    tmp_path: Path,
):
    _seed_fake_repo(tmp_path, current_version="0.26.2")

    rc = prepare.main(
        [
            "v0.26.3",
            "--date",
            "2026-12-23",
            "--skip-regen",
            "--repo-root",
            str(tmp_path),
        ]
    )
    assert rc == 0

    changelog = (tmp_path / "CHANGELOG.md").read_text(encoding="utf-8")
    assert "## [Unreleased]\n\n## [0.26.3] - 2026-12-23\n" in changelog
    assert "## [0.26.2] - 2026-10-28" in changelog
    assert not (tmp_path / "docs" / "changelogs" / "0.26.x.md").exists()

    assert 'app_version: str = "0.26.3"' in (
        tmp_path / "apps" / "api" / "app" / "config.py"
    ).read_text(encoding="utf-8")
    assert 'version = "0.26.3"' in (
        tmp_path / "apps" / "api" / "pyproject.toml"
    ).read_text(encoding="utf-8")
    assert (
        json.loads((tmp_path / "apps" / "web" / "package.json").read_text())["version"]
        == "0.26.3"
    )
    assert (
        json.loads((tmp_path / "apps" / "desktop" / "package.json").read_text())[
            "version"
        ]
        == "0.26.3"
    )

    notes = prepare.extract_changelog_notes(tmp_path, prepare.parse_version("0.26.3"))
    assert "New release automation." in notes
    assert "Prior patch fix." not in notes


def test_prepare_release_new_minor_archives_previous_minor_line(tmp_path: Path):
    _seed_fake_repo(tmp_path, current_version="0.26.2")

    rc = prepare.main(
        [
            "1.0.0",
            "--date",
            "2026-12-24",
            "--skip-regen",
            "--repo-root",
            str(tmp_path),
        ]
    )
    assert rc == 0

    changelog = (tmp_path / "CHANGELOG.md").read_text(encoding="utf-8")
    assert (
        "| 0.26.x | [docs/changelogs/0.26.x.md](docs/changelogs/0.26.x.md) |"
        in changelog
    )
    assert "## [1.0.0] - 2026-12-24" in changelog
    assert "## [0.26.2]" not in changelog

    archive = (tmp_path / "docs" / "changelogs" / "0.26.x.md").read_text(
        encoding="utf-8"
    )
    assert archive.startswith("# Changelog · 0.26.x\n")
    assert "## [0.26.2] - 2026-10-28" in archive
    assert "Prior patch fix." in archive


def test_prepare_release_dry_run_does_not_modify_files(tmp_path: Path):
    _seed_fake_repo(tmp_path, current_version="0.26.2")
    before = (tmp_path / "CHANGELOG.md").read_text(encoding="utf-8")

    rc = prepare.main(
        ["1.0.0", "--dry-run", "--date", "2026-12-24", "--repo-root", str(tmp_path)]
    )
    assert rc == 0
    assert (tmp_path / "CHANGELOG.md").read_text(encoding="utf-8") == before
    assert not (tmp_path / "docs" / "changelogs" / "0.26.x.md").exists()


def test_prepare_release_check_detects_drift_and_passes_when_synced(tmp_path: Path):
    _seed_fake_repo(tmp_path, current_version="0.26.2")
    assert prepare.main(["0.26.2", "--check", "--repo-root", str(tmp_path)]) == 0

    assert prepare.main(["0.26.3", "--check", "--repo-root", str(tmp_path)]) == 1


def test_prepare_release_rejects_empty_unreleased_and_invalid_semver(tmp_path: Path):
    _seed_fake_repo(tmp_path, current_version="0.26.2")
    (tmp_path / "CHANGELOG.md").write_text(
        "# Changelog\n\n## [Unreleased]\n\n## [0.26.2] - 2026-10-28\n\n- Old\n",
        encoding="utf-8",
    )
    assert prepare.main(["0.26.3", "--skip-regen", "--repo-root", str(tmp_path)]) == 1
    assert prepare.main(["not-a-version", "--repo-root", str(tmp_path)]) == 2


def test_validate_receipt_enforces_expected_sha_and_version():
    weekly = gate.evaluate_weekly_gate(
        [], [{"id": 1, "status": "completed", "conclusion": "success"}]
    )
    receipt = gate.evaluate_rc_verdict(
        rc_version="1.0.0-rc.1",
        git_sha="a" * 40,
        run_id="9001",
        run_attempt="1",
        artifacts={
            "api_image": {
                "ref": "yoao-api-rc:1.0.0-rc.1",
                "digest_sha256": "sha256:" + "1" * 64,
                "app_version": "1.0.0",
            },
            "web_artifact": {
                "image_ref": "yoao-web-rc:1.0.0-rc.1",
                "image_digest_sha256": "sha256:" + "2" * 64,
                "dist_manifest_sha256": "sha256:" + "3" * 64,
                "asset_count": 10,
                "web_version": "1.0.0",
            },
            "python_sdk": {
                "wheel_name": "yoao_sdk-0.20.0-py3-none-any.whl",
                "wheel_sha256": "sha256:" + "4" * 64,
                "sdist_name": "yoao_sdk-0.20.0.tar.gz",
                "sdist_sha256": "sha256:" + "5" * 64,
                "sdk_version": "0.20.0",
                "platform_target_version": "1.0.0",
            },
            "tui_artifact": {
                "archive_name": "yoao-tui-1.0.0-rc.1-linux-x86_64.tar.gz",
                "archive_sha256": "sha256:" + "6" * 64,
                "bundle_sha256": "sha256:" + "7" * 64,
                "platform": "linux-x86_64",
                "version": "1.0.0-rc.1",
            },
        },
        weekly_gate=weekly,
        checks={name: {"status": "passed"} for name in gate.REQUIRED_CHECKS},
    )

    assert (
        gate.validate_receipt(receipt, expected_sha="a" * 40, expected_version="v1.0.0")
        == []
    )
    sha_problems = gate.validate_receipt(
        receipt, expected_sha="b" * 40, expected_version="1.0.0"
    )
    assert any("git_sha" in item for item in sha_problems)

    ver_problems = gate.validate_receipt(
        receipt, expected_sha="a" * 40, expected_version="1.0.1"
    )
    assert any("rc_version" in item for item in ver_problems)
    assert any("app_version" in item for item in ver_problems)


def test_release_publish_workflow_enforces_version_sync_and_rc_receipt():
    wf_path = ROOT / ".github" / "workflows" / "release-publish.yml"
    wf = yaml.safe_load(wf_path.read_text(encoding="utf-8"))
    assert wf["name"] == "Release publish"
    on_block = wf.get("on", wf.get(True))
    assert "v[0-9]+.[0-9]+.[0-9]+" in on_block["push"]["tags"]
    assert "workflow_dispatch" in on_block
    raw = wf_path.read_text(encoding="utf-8")
    assert "prepare-release.py" in raw
    assert "validate-receipt" in raw
    assert "apps/api/openapi.snapshot.json" in raw
    assert "rc-verification-receipt.json" in raw
    assert "SHA256SUMS" in raw
    assert "ghcr.io/yoao-labs/yoao-api" in raw
    assert "package-tui" in wf["jobs"]
    assert "yoao-tui-" in raw
    assert "YOAO-RELEASE-KEY.asc" in raw
    assert "gh release create" in raw
