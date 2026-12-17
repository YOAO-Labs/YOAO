"""Run with python3 scripts/tests/test-orca-worktree-setup.py (no installs or services)."""

import hashlib
import json
import os
import runpy
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import tomllib


script = (Path(__file__).resolve().parents[1] / "orca-worktree-setup.sh").resolve()
artifact_script = script.parent / "ci" / "fetch-python-artifacts.py"
pinned_manifest = runpy.run_path(str(artifact_script))["PLUGIN_MANIFEST_SHA256"]
for lock_path, dependencies in (
    (script.parent.parent / "apps/api/uv.lock", {"numpy", "shapely"}),
    (
        script.parent / "ci" / "verify-nuscenes-devkit.py.lock",
        {"matplotlib", "numpy", "shapely"},
    ),
):
    packages = tomllib.loads(lock_path.read_text())["package"]
    for name in sorted(dependencies):
        package = next(pkg for pkg in packages if pkg["name"] == name)
        assert any(
            "cp312-cp312-macosx_" in wheel["url"]
            and wheel["url"].endswith(("_arm64.whl", "_universal2.whl"))
            for wheel in package["wheels"]
        ), (
            f"{lock_path.name} has no Python 3.12 macOS ARM64 wheel for {name} {package['version']}"
        )


THIRD_PARTY_REPOS = ("YOAO-Docs", "YOAO-Plugins", "Plugin-SDK")


def git_env():
    env = os.environ.copy()
    for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"):
        env.pop(key, None)
    return env


def run_git(cwd, *args):
    return subprocess.run(
        ["git", *args],
        cwd=cwd,
        env=git_env(),
        check=True,
        capture_output=True,
        text=True,
    )


def commit_file(repo, filename, content, message):
    (repo / filename).write_text(content)
    run_git(repo, "add", filename)
    run_git(
        repo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        message,
    )


def create_bare_remote(remotes, staging, name):
    source = staging / name
    source.mkdir(parents=True)
    run_git(source, "init", "-b", "main")
    commit_file(source, "README.md", f"{name} v1\n", "initial commit")
    commit_file(source, "README.md", f"{name} v2\n", "second commit")
    bare = remotes / f"{name}.git"
    run_git(staging, "clone", "--bare", str(source), str(bare))
    return bare


def assert_shallow_checkouts(third_party):
    assert third_party.is_dir() and not third_party.is_symlink()
    for repo in THIRD_PARTY_REPOS:
        checkout = third_party / repo
        assert checkout.is_dir() and not checkout.is_symlink()
        assert not (checkout / ".git").is_symlink()
        assert (checkout / "README.md").read_text() == f"{repo} v2\n"
        assert (
            run_git(checkout, "rev-parse", "--is-shallow-repository").stdout.strip()
            == "true"
        )
        assert run_git(checkout, "rev-list", "--count", "HEAD").stdout.strip() == "1"


def test_setup(launcher):
    with tempfile.TemporaryDirectory(prefix="worktree setup ") as temporary:
        base = Path(temporary).resolve()
        root, worktree, binaries, remotes, staging = (
            base / name for name in ("primary", "worktree", "bin", "remotes", "staging")
        )
        for directory in (root, worktree, binaries, remotes, staging):
            directory.mkdir()
        for repo in THIRD_PARTY_REPOS:
            create_bare_remote(remotes, staging, repo)
        dependencies = (
            "node_modules",
            "apps/web/node_modules",
        )
        manifests = (
            "pnpm-lock.yaml",
            "pnpm-workspace.yaml",
            "package.json",
            "apps/web/package.json",
        )
        for directory in (root, worktree):
            for name in manifests:
                path = directory / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("same\n")
            (directory / "apps/api").mkdir()
            (directory / "packages/python-sdk").mkdir(parents=True)
        for name in dependencies:
            (root / name).mkdir(exist_ok=True)
        (root / "node_modules/.pnpm").mkdir()
        installed_lock = root / "node_modules/.pnpm/lock.yaml"
        installed_lock.write_text("same\n")
        (root / "apps/api/.venv").mkdir()
        run_git(worktree, "init", "-b", "main")
        commit_file(worktree, ".env.example", "EXAMPLE=preserve\n", "worktree root")
        (worktree / "scripts").mkdir()
        shutil.copy2(script, worktree / "scripts" / script.name)
        shutil.copy2(script.with_name("ensure-api-vendor.sh"), worktree / "scripts")
        trackeval = (
            worktree / "apps/api/app/vendor/TrackEval/trackeval_metrics/metrics.py"
        )
        trackeval.parent.mkdir(parents=True)
        trackeval.write_text("# initialized fixture\n")
        wheel_path = Path(
            ".artifacts/python/plugin-sdk/yoao_plugin_sdk-0.2.0-py3-none-any.whl"
        )
        wheel_bytes = b"locked Plugin-SDK wheel\n"
        wheel_hash = hashlib.sha256(wheel_bytes).hexdigest()
        manifest = json.dumps(
            {"files": [{"file": wheel_path.name, "sha256": wheel_hash}]}
        ).encode()
        (worktree / "scripts" / "ci").mkdir(parents=True)
        (worktree / "scripts" / "ci" / artifact_script.name).write_text(
            artifact_script.read_text().replace(
                pinned_manifest, hashlib.sha256(manifest).hexdigest()
            )
        )
        primary_wheel = root / wheel_path
        local_wheel = worktree / wheel_path
        primary_wheel.parent.mkdir(parents=True)
        primary_wheel.write_bytes(wheel_bytes)
        (primary_wheel.parent / "manifest.json").write_bytes(manifest)
        calls = base / "calls"
        (binaries / "pnpm").write_text(
            '#!/bin/sh\nprintf "pnpm %s\\n" "$*" >> "$CALLS"\n'
        )
        (binaries / "uv").write_text(
            "#!/bin/sh\n"
            'if [ "$1" = run ]; then\n'
            '    while [ "$1" != -- ]; do shift; done\n'
            "    shift 2\n"
            '    exec "$TEST_PYTHON" "$@"\n'
            "fi\n"
            'if [ "$3" = packages/python-sdk ] && [ ! -f "$LOCKED_WHEEL" ]; then\n'
            '    echo "uv sync cannot open locked wheel: $LOCKED_WHEEL" >&2\n'
            "    exit 1\n"
            "fi\n"
            'printf "uv %s\\n" "$*" >> "$CALLS"\n'
        )
        for name in ("pnpm", "uv"):
            (binaries / name).chmod(0o755)
        env = dict(
            os.environ,
            PATH=f"{binaries}:{os.environ['PATH']}",
            ORCA_ROOT_PATH=str(root),
            ORCA_WORKTREE_PATH=str(worktree),
            CALLS=str(calls),
            LOCKED_WHEEL=str(wheel_path),
            TEST_PYTHON=sys.executable,
            CODEX_SOURCE_TREE_PATH=str(root),
            CODEX_WORKTREE_PATH=str(worktree),
            YOAO_THIRD_PARTY_GIT_BASE_URL=remotes.as_uri(),
        )

        def run():
            return subprocess.run(
                (
                    ["bash", str(script)]
                    if launcher == "orca"
                    else ["bash", "-c", config["setup"]["script"]]
                ),
                env=env,
                capture_output=True,
                text=True,
            )

        result = run()
        assert result.returncode == 0, result.stderr
        assert local_wheel.read_bytes() == wheel_bytes
        assert local_wheel.resolve() == local_wheel
        for name in (".env", *dependencies):
            assert (worktree / name).is_symlink()
            assert (worktree / name).resolve() == (root / name).resolve()
        assert calls.read_text().splitlines() == [
            "uv sync --project apps/api --locked --extra test",
            "uv sync --project packages/python-sdk --locked --extra test --extra plugins --extra protocol --group plugin-tests",
            "pnpm codegen",
        ]
        assert not (worktree / "apps/api/.venv").is_symlink()
        assert not (worktree / "packages/python-sdk/.venv").is_symlink()
        third_party = worktree / "third-party"
        assert_shallow_checkouts(third_party)

        docs_checkout = third_party / "YOAO-Docs"
        (docs_checkout / "README.md").write_text("local edit\n")
        (docs_checkout / "untracked.txt").write_text("keep untracked\n")
        env["YOAO_THIRD_PARTY_GIT_BASE_URL"] = (base / "missing-remotes").as_uri()
        (worktree / ".env").write_text("LOCAL_VALUE=preserve\n")
        assert (worktree / ".env.example").read_text() == "EXAMPLE=preserve\n"
        primary_wheel.unlink()
        result = run()
        assert result.returncode == 0, result.stderr
        assert (root / ".env").read_text() == "LOCAL_VALUE=preserve\n"
        assert (docs_checkout / "README.md").read_text() == "local edit\n"
        assert (docs_checkout / "untracked.txt").read_text() == "keep untracked\n"
        env["YOAO_THIRD_PARTY_GIT_BASE_URL"] = remotes.as_uri()

        local_wheel.unlink()
        (local_wheel.parent / "manifest.json").unlink()
        previous_calls = calls.read_text()
        primary_wheel.write_bytes(b"not the locked wheel\n")
        result = run()
        assert result.returncode != 0
        assert "artifact hash mismatch" in result.stderr
        assert not local_wheel.exists()
        assert calls.read_text() == previous_calls
        primary_wheel.write_bytes(wheel_bytes)
        local_wheel.parent.rmdir()
        local_wheel.parent.symlink_to(primary_wheel.parent, target_is_directory=True)
        result = run()
        assert result.returncode != 0
        assert "must be local to this checkout" in result.stderr
        assert calls.read_text() == previous_calls
        local_wheel.parent.unlink()

        (worktree / ".env").unlink()
        (worktree / ".env").write_text("WORKTREE_VALUE=preserve\n")
        assert run().returncode == 0
        assert (worktree / ".env").read_text() == "WORKTREE_VALUE=preserve\n"

        installed_lock.write_text("stale installation\n")
        previous_calls = calls.read_text()
        assert run().returncode != 0, (
            "Do not share an installation from a different lockfile"
        )
        assert calls.read_text() == previous_calls
        for name in dependencies:
            (worktree / name).unlink()
        assert run().returncode == 0
        assert "pnpm install --frozen-lockfile" in calls.read_text()
        assert all(not (worktree / name).is_symlink() for name in dependencies)
        installed_lock.write_text("same\n")
        assert run().returncode == 0

        (worktree / "pnpm-lock.yaml").write_text("different\n")
        previous_calls = calls.read_text()
        assert run().returncode != 0
        assert calls.read_text() == previous_calls
        for name in dependencies:
            (worktree / name).unlink()
        assert run().returncode == 0
        assert "pnpm install --frozen-lockfile" in calls.read_text()

        (worktree / "pnpm-lock.yaml").write_text("same\n")
        (worktree / "apps/api/.venv").symlink_to(root / "apps/api/.venv")
        previous_calls = calls.read_text()
        assert run().returncode != 0
        assert calls.read_text() == previous_calls
        (root / "apps/api/.venv").rmdir()
        assert run().returncode != 0
        assert calls.read_text() == previous_calls
        (worktree / "apps/api/.venv").unlink()

        shutil.rmtree(docs_checkout)
        root_docs = root / "third-party" / "YOAO-Docs"
        root_docs.mkdir(parents=True)
        docs_checkout.symlink_to(root_docs, target_is_directory=True)
        previous_calls = calls.read_text()
        result = run()
        assert result.returncode != 0
        assert "third-party/YOAO-Docs must be local to this worktree" in result.stderr
        assert calls.read_text() == previous_calls
        root_docs.rmdir()
        result = run()
        assert result.returncode != 0
        assert "third-party/YOAO-Docs must be local to this worktree" in result.stderr
        assert calls.read_text() == previous_calls
        docs_checkout.unlink()

        shutil.rmtree(third_party)
        third_party.symlink_to(root / "third-party", target_is_directory=True)
        previous_calls = calls.read_text()
        result = run()
        assert result.returncode != 0
        assert "third-party must be local to this worktree" in result.stderr
        assert calls.read_text() == previous_calls
        (root / "third-party").rmdir()
        result = run()
        assert result.returncode != 0
        assert "third-party must be local to this worktree" in result.stderr
        assert calls.read_text() == previous_calls
        third_party.unlink()

        third_party.write_text("not a directory\n")
        previous_calls = calls.read_text()
        result = run()
        assert result.returncode != 0
        assert "third-party must be a directory." in result.stderr
        assert calls.read_text() == previous_calls
        third_party.unlink()

        docs_checkout.mkdir(parents=True)
        assert run_git(docs_checkout, "rev-parse", "--verify", "HEAD").returncode == 0
        previous_calls = calls.read_text()
        result = run()
        assert result.returncode != 0
        assert (
            "third-party/YOAO-Docs exists and is not a valid git checkout."
            in result.stderr
        )
        assert calls.read_text() == previous_calls
        (docs_checkout / ".git").symlink_to(worktree / ".git")
        result = run()
        assert result.returncode != 0
        assert (
            "third-party/YOAO-Docs exists and is not a valid git checkout."
            in result.stderr
        )
        assert calls.read_text() == previous_calls
        (docs_checkout / ".git").unlink()
        (docs_checkout / ".git").mkdir()
        assert run_git(docs_checkout, "rev-parse", "--verify", "HEAD").returncode == 0
        result = run()
        assert result.returncode != 0
        assert (
            "third-party/YOAO-Docs exists and is not a valid git checkout."
            in result.stderr
        )
        assert calls.read_text() == previous_calls
        shutil.rmtree(third_party)

        missing_remote = remotes / "YOAO-Plugins.git"
        stashed_remote = base / "YOAO-Plugins.git.stashed"
        missing_remote.rename(stashed_remote)
        result = run()
        assert result.returncode != 0
        assert "Failed to clone" in result.stderr
        assert "third-party/YOAO-Plugins" in result.stderr
        assert (third_party / "YOAO-Docs").is_dir()
        assert not (third_party / "YOAO-Plugins").exists()
        assert not list(third_party.glob(".*.tmp.*"))
        stashed_remote.rename(missing_remote)
        env["YOAO_THIRD_PARTY_GIT_BASE_URL"] = f"{remotes.as_uri()}/"
        result = run()
        assert result.returncode == 0, result.stderr
        assert_shallow_checkouts(third_party)
        assert not list(third_party.glob(".*.tmp.*"))

        previous_calls = calls.read_text()
        env["ORCA_WORKTREE_PATH"] = str(root)
        env["CODEX_WORKTREE_PATH"] = str(root)
        (root / "scripts").mkdir()
        shutil.copy2(script, root / "scripts" / script.name)
        assert run().returncode != 0
        assert calls.read_text() == previous_calls


def test_cleanup():
    with tempfile.TemporaryDirectory(prefix="codex cleanup ") as temporary:
        base = Path(temporary)
        worktree = base / "worktree"
        for directory in (base, worktree):
            cache = directory / "apps/api/.pytest_cache"
            cache.mkdir(parents=True)
            (cache / "sentinel").write_text("preserve outside worktree\n")
        env = dict(os.environ, CODEX_WORKTREE_PATH=str(worktree))
        result = subprocess.run(
            ["bash", "-c", config["cleanup"]["script"]],
            cwd=base,
            env=env,
            capture_output=True,
            text=True,
        )
        assert result.returncode == 0, result.stderr
        assert not (worktree / "apps/api/.pytest_cache").exists()
        assert (base / "apps/api/.pytest_cache/sentinel").is_file()
        env.pop("CODEX_WORKTREE_PATH")
        result = subprocess.run(
            ["bash", "-c", config["cleanup"]["script"]],
            cwd=base,
            env=env,
            capture_output=True,
            text=True,
        )
        assert result.returncode != 0
        assert (base / "apps/api/.pytest_cache/sentinel").is_file()


config = tomllib.loads(
    (script.parent.parent / ".codex/environments/environment.toml").read_text()
)
for launcher in ("orca", "codex"):
    test_setup(launcher)
    print(
        f"{launcher} setup: symlinks, repeat runs, local files and dependency isolation passed."
    )

test_cleanup()
print("Codex cleanup: explicit worktree path and API cache removal passed.")
