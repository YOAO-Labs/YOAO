"""Check the pushed or CI-tested Python SDK against its published Git tag."""

import ast
import os
import re
import subprocess
import sys
import tomllib


SDK = "packages/python-sdk"
VERSION_FILE = f"{SDK}/src/yoao/_version.py"
SOURCE_DIRS = {"src", "contracts"}
PROJECT = f"{SDK}/pyproject.toml"


def version_literal(source, path):
    assignments = [
        node.value
        for node in ast.parse(source, filename=path).body
        if isinstance(node, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id == "__version__" for t in node.targets)
    ]
    if len(assignments) != 1 or not isinstance(assignments[0], ast.Constant):
        raise ValueError(f"{path}: expected one literal __version__")
    return assignments[0].value


def git(*args):
    return subprocess.check_output(["git", *args], text=True).rstrip("\n")


def package_metadata(ref):
    config = tomllib.loads(git("show", f"{ref}:{PROJECT}"))
    return (
        config["project"],
        config.get("build-system"),
        config.get("tool", {}).get("setuptools"),
    )


def sdk_changed(base, target):
    paths = git(
        "diff",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        base,
        target,
        "--",
        *(f"{SDK}/{name}" for name in SOURCE_DIRS),
        f"{SDK}/MANIFEST.in",
        f"{SDK}/LICENSE",
        PROJECT,
    )
    if paths == PROJECT:
        return package_metadata(base) != package_metadata(target)
    return bool(paths)


def check():
    target = (
        os.getenv("PRE_COMMIT_TO_REF") or os.getenv("PRE_COMMIT_LOCAL_BRANCH") or "HEAD"
    )
    version = version_literal(git("show", f"{target}:{VERSION_FILE}"), VERSION_FILE)
    if not isinstance(version, str) or not re.fullmatch(
        r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version
    ):
        raise ValueError(f"{VERSION_FILE}: expected a stable X.Y.Z SDK version")
    tag = f"sdk-v{version}"
    ref = f"refs/tags/{tag}"
    if git("tag", "--list", tag):
        if sdk_changed(ref, target):
            raise ValueError(
                f"yoao-sdk {version} 已发布，SDK 内容与 {tag} 不同。"
                f"请将 {VERSION_FILE} 的 __version__ 改为未发布的版本，"
                "可与其他分支共用同一候选版本。"
            )
        return

    remote = os.getenv("PRE_COMMIT_REMOTE_NAME")
    base = os.getenv("PRE_COMMIT_FROM_REF")
    if remote and (not base or sdk_changed(base, target)):
        if git("ls-remote", "--refs", "--", remote, ref):
            raise ValueError(f"远端已有 {tag}，请先运行 git fetch --tags 再推送。")


if __name__ == "__main__":
    try:
        check()
    except subprocess.CalledProcessError as error:
        sys.exit(f"Python SDK version check failed: git {error.cmd[1]} failed")
    except (SyntaxError, ValueError) as error:
        sys.exit(f"Python SDK version check failed: {error}")
