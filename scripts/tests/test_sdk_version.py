import os
from pathlib import Path
import subprocess
import sys

import pytest

import sdk_version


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
    commit_sdk()
    git("tag", "-a", "sdk-v1.0.0", "-m", "release")
    return sdk


def commit_sdk():
    sdk_version.git("add", "packages/python-sdk")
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
    "file", ["src/yoao/cli.py", "contracts/schema.json", "MANIFEST.in"]
)
def test_published_sdk_rejects_additions_and_deletions(repo, file):
    path = repo / file
    if path.exists():
        path.unlink()
    else:
        path.write_text("changed\n")
    commit_sdk()
    failed = check()
    assert failed.returncode == 1
    assert "sdk-v1.0.0" in failed.stderr and "__version__" in failed.stderr


def test_only_published_metadata_requires_a_new_version(repo):
    (repo / "tests").mkdir()
    (repo / "tests/test_sdk.py").write_text("pass\n")
    (repo / "README.md").write_text("docs\n")
    (repo / "uv.lock").write_text("version = 1\n")
    project = repo / "pyproject.toml"
    project.write_text(
        project.read_text() + '\n[dependency-groups]\nplugin-tests = ["demo"]\n'
    )
    commit_sdk()
    assert check().returncode == 0
    project.write_text(project.read_text() + '\n[project.scripts]\nyoao = "cli:main"\n')
    commit_sdk()
    assert "sdk-v1.0.0" in check().stderr


def test_parallel_candidates_can_share_a_version_until_publication(repo):
    git = sdk_version.git
    for branch in ("first", "second"):
        git("switch", "-qc", branch, "dev")
        (repo / "src/yoao/_version.py").write_text('__version__ = "1.0.1"\n')
        (repo / "contracts/schema.json").write_text(f'{{"id":"{branch}"}}\n')
        commit_sdk()
        assert check().returncode == 0
    (repo / "src/yoao/cli.py").write_text("pass\n")
    commit_sdk()
    assert check().returncode == 0
    git("tag", "sdk-v1.0.1", "first")
    assert check(PRE_COMMIT_LOCAL_BRANCH="refs/heads/first").returncode == 0
    assert "sdk-v1.0.1" in check().stderr


def test_hook_checks_pushed_commit_not_head_or_worktree(repo):
    (repo / "contracts/schema.json").unlink()
    pushed = commit_sdk()
    (repo / "src/yoao/_version.py").write_text('__version__ = "1.0.1"\n')
    commit_sdk()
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
    pushed = commit_sdk()
    failed = check(
        PRE_COMMIT_FROM_REF="HEAD^",
        PRE_COMMIT_TO_REF=pushed,
        PRE_COMMIT_REMOTE_NAME="origin",
    )
    assert failed.returncode == 1 and "git fetch --tags" in failed.stderr
    (repo / "src/yoao/_version.py").write_text('__version__ = "1.0.1"\n')
    commit_sdk()
    assert check(PRE_COMMIT_REMOTE_NAME="origin").returncode == 0
