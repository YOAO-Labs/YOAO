import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

import sdk_version


def _add_plugin_sdk(
    *, py_version: str = "0.5.0", js_version: str = "0.5.0"
) -> tuple[Path, Path]:
    py_dir = Path("packages/plugin-sdk-python")
    (py_dir / "src/yoao_plugin_sdk").mkdir(parents=True, exist_ok=True)
    (py_dir / "tests").mkdir(parents=True, exist_ok=True)
    (py_dir / "src/yoao_plugin_sdk/_version.py").write_text(
        f'__version__ = "{py_version}"\n'
    )
    (py_dir / "pyproject.toml").write_text(
        '[project]\nname = "yoao-plugin-sdk"\ndynamic = ["version"]\n'
    )
    (py_dir / "LICENSE").write_text("MIT\n")
    (py_dir / "README.md").write_text("Plugin SDK\n")
    (py_dir / "README.zh-CN.md").write_text("插件 SDK\n")
    (py_dir / "tests/test_smoke.py").write_text("def test_ok(): pass\n")

    js_dir = Path("packages/plugin-sdk-js")
    (js_dir / "src").mkdir(parents=True, exist_ok=True)
    (js_dir / "examples").mkdir(parents=True, exist_ok=True)
    (js_dir / "test").mkdir(parents=True, exist_ok=True)
    (js_dir / "package.json").write_text(
        json.dumps(
            {
                "name": "@yoao/plugin-sdk",
                "version": js_version,
                "files": ["src", "examples", "README.md", "README.zh-CN.md", "LICENSE"],
                "scripts": {"test": "node --test test/*.test.mjs"},
                "devDependencies": {"esbuild": "^0.25.12"},
            },
            indent=2,
        )
        + "\n"
    )
    (js_dir / "src/index.mjs").write_text("export const ok = true;\n")
    (js_dir / "examples/demo.mjs").write_text("export const demo = 1;\n")
    (js_dir / "test/sdk.test.mjs").write_text("export const tested = true;\n")
    (js_dir / "LICENSE").write_text("MIT\n")
    (js_dir / "README.md").write_text("JS SDK\n")
    (js_dir / "README.zh-CN.md").write_text("JS 插件 SDK\n")
    return py_dir, js_dir


@pytest.fixture
def repo(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    for key in list(os.environ):
        if key.startswith(("PRE_COMMIT_", "GIT_")):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    git = sdk_version.git
    git("init", "-q", "-b", "dev")
    git("config", "user.name", "Test")
    git("config", "user.email", "test@example.invalid")
    sdk = Path("packages/python-sdk")
    (sdk / "src/yoao").mkdir(parents=True)
    (sdk / "contracts").mkdir()
    (sdk / "src/yoao/_version.py").write_text('__version__ = "1.0.0"\n')
    (sdk / "contracts/schema.json").write_text("{}\n")
    (sdk / "pyproject.toml").write_text('[project]\nname = "yoao-sdk"\n')
    commit_all()
    git("tag", "-a", "sdk-v1.0.0", "-m", "release")
    return sdk


def commit_all():
    sdk_version.git("add", "packages")
    sdk_version.git("commit", "-qm", "SDK snapshot")
    return sdk_version.git("rev-parse", "HEAD")


def check(**env):
    return subprocess.run(
        [sys.executable, sdk_version.__file__],
        env={**os.environ, **env},
        text=True,
        capture_output=True,
    )


@pytest.mark.parametrize(
    "file", ["src/yoao/cli.py", "contracts/schema.json", "MANIFEST.in", "README.md"]
)
def test_published_sdk_rejects_additions_and_deletions(repo, file):
    path = repo / file
    if path.exists():
        path.unlink()
    else:
        path.write_text("changed\n")
    commit_all()
    failed = check()
    assert failed.returncode == 1
    assert "sdk-v1.0.0" in failed.stderr and "__version__" in failed.stderr


def test_only_published_metadata_requires_a_new_version(repo):
    (repo / "tests").mkdir()
    (repo / "tests/test_sdk.py").write_text("pass\n")
    (repo / "NOTES.md").write_text("internal notes\n")
    (repo / "uv.lock").write_text("version = 1\n")
    project = repo / "pyproject.toml"
    project.write_text(
        project.read_text() + '\n[dependency-groups]\nplugin-tests = ["demo"]\n'
    )
    commit_all()
    assert check().returncode == 0
    project.write_text(project.read_text() + '\n[project.scripts]\nyoao = "cli:main"\n')
    commit_all()
    assert "sdk-v1.0.0" in check().stderr


def test_parallel_candidates_can_share_a_version_until_publication(repo):
    git = sdk_version.git
    for branch in ("first", "second"):
        git("switch", "-qc", branch, "dev")
        (repo / "src/yoao/_version.py").write_text('__version__ = "1.0.1"\n')
        (repo / "contracts/schema.json").write_text(f'{{"id":"{branch}"}}\n')
        commit_all()
        assert check().returncode == 0
    (repo / "src/yoao/cli.py").write_text("pass\n")
    commit_all()
    assert check().returncode == 0
    git("tag", "sdk-v1.0.1", "first")
    assert check(PRE_COMMIT_LOCAL_BRANCH="refs/heads/first").returncode == 0
    assert "sdk-v1.0.1" in check().stderr


def test_hook_checks_pushed_commit_not_head_or_worktree(repo):
    (repo / "contracts/schema.json").unlink()
    pushed = commit_all()
    (repo / "src/yoao/_version.py").write_text('__version__ = "1.0.1"\n')
    commit_all()
    assert check().returncode == 0
    assert "sdk-v1.0.0" in check(PRE_COMMIT_TO_REF=pushed).stderr


def test_push_sees_remote_publication_before_local_tag_fetch(repo, tmp_path):
    git = sdk_version.git
    remote = str(tmp_path / "remote.git")
    git("init", "-q", "--bare", remote)
    git("remote", "add", "origin", remote)
    git("push", "-q", "origin", "refs/tags/sdk-v1.0.0")
    git("tag", "-d", "sdk-v1.0.0")
    (repo / "contracts/schema.json").unlink()
    pushed = commit_all()
    failed = check(
        PRE_COMMIT_FROM_REF="HEAD^",
        PRE_COMMIT_TO_REF=pushed,
        PRE_COMMIT_REMOTE_NAME="origin",
    )
    assert failed.returncode == 1 and "git fetch --tags" in failed.stderr
    (repo / "src/yoao/_version.py").write_text('__version__ = "1.0.1"\n')
    commit_all()
    assert check(PRE_COMMIT_REMOTE_NAME="origin").returncode == 0


@pytest.mark.parametrize("version", ["0.1.0", "0.4.0", "0.4.0-rc.1"])
def test_plugin_sdk_rejects_historically_published_versions(repo, version):
    py_ver = version.replace("-rc.", "rc")
    _add_plugin_sdk(py_version=py_ver, js_version=version)
    commit_all()
    failed = check()
    assert failed.returncode == 1
    assert "YOAO-Labs/Plugin-SDK" in failed.stderr


def test_plugin_sdk_rc_mapping_and_mismatch_detection(repo):
    _add_plugin_sdk(py_version="0.5.0rc2", js_version="0.5.0-rc.2")
    commit_all()
    assert check().returncode == 0

    Path("packages/plugin-sdk-python/src/yoao_plugin_sdk/_version.py").write_text(
        '__version__ = "0.5.0rc3"\n'
    )
    commit_all()
    failed = check()
    assert failed.returncode == 1
    assert "mismatch" in failed.stderr


def test_plugin_sdk_tag_immutability_covers_examples_and_exempts_tests(repo):
    py_dir, js_dir = _add_plugin_sdk(py_version="0.5.0", js_version="0.5.0")
    commit_all()
    sdk_version.git("tag", "-a", "plugin-sdk-v0.5.0", "-m", "plugin release")

    (py_dir / "tests/test_smoke.py").write_text("def test_ok(): assert True\n")
    (js_dir / "test/sdk.test.mjs").write_text("export const tested = 2;\n")
    manifest = json.loads((js_dir / "package.json").read_text())
    manifest["scripts"]["lint"] = "true"
    (js_dir / "package.json").write_text(json.dumps(manifest, indent=2) + "\n")
    commit_all()
    assert check().returncode == 0

    (js_dir / "examples/demo.mjs").write_text("export const demo = 2;\n")
    commit_all()
    failed = check()
    assert failed.returncode == 1
    assert "plugin-sdk-v0.5.0" in failed.stderr


def test_plugin_sdk_push_checks_remote_tag(repo, tmp_path):
    git = sdk_version.git
    py_dir, js_dir = _add_plugin_sdk(py_version="0.5.0", js_version="0.5.0")
    commit_all()
    git("tag", "-a", "plugin-sdk-v0.5.0", "-m", "plugin release")
    remote = str(tmp_path / "remote.git")
    git("init", "-q", "--bare", remote)
    git("remote", "add", "origin", remote)
    git("push", "-q", "origin", "refs/tags/plugin-sdk-v0.5.0")
    git("tag", "-d", "plugin-sdk-v0.5.0")

    (py_dir / "src/yoao_plugin_sdk/extra.py").write_text("VALUE = 1\n")
    pushed = commit_all()
    failed = check(
        PRE_COMMIT_FROM_REF="HEAD^",
        PRE_COMMIT_TO_REF=pushed,
        PRE_COMMIT_REMOTE_NAME="origin",
    )
    assert failed.returncode == 1 and "plugin-sdk-v0.5.0" in failed.stderr

    (py_dir / "src/yoao_plugin_sdk/_version.py").write_text('__version__ = "0.5.1"\n')
    manifest = json.loads((js_dir / "package.json").read_text())
    manifest["version"] = "0.5.1"
    (js_dir / "package.json").write_text(json.dumps(manifest, indent=2) + "\n")
    commit_all()
    assert check(PRE_COMMIT_REMOTE_NAME="origin").returncode == 0
