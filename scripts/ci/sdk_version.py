"""Check pushed or CI-tested YOAO SDK and Plugin-SDK packages against published tags."""

from __future__ import annotations

import ast
from dataclasses import dataclass
import json
import os
from pathlib import PurePosixPath
import re
import subprocess
import sys
import tomllib

PLATFORM_SDK = "packages/python-sdk"
PLATFORM_VERSION_FILE = f"{PLATFORM_SDK}/src/yoao/_version.py"
PLATFORM_PROJECT = f"{PLATFORM_SDK}/pyproject.toml"
VERSION_FILE = PLATFORM_VERSION_FILE
SOURCE_DIRS = {"src", "contracts"}

PLUGIN_PY_SDK = "packages/plugin-sdk-python"
PLUGIN_PY_VERSION_FILE = f"{PLUGIN_PY_SDK}/src/yoao_plugin_sdk/_version.py"
PLUGIN_PY_PROJECT = f"{PLUGIN_PY_SDK}/pyproject.toml"

PLUGIN_JS_SDK = "packages/plugin-sdk-js"
PLUGIN_JS_PACKAGE = f"{PLUGIN_JS_SDK}/package.json"

STABLE_RE = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
PY_VERSION_RE = re.compile(
    r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:rc([1-9][0-9]*))?$"
)
JS_VERSION_RE = re.compile(
    r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-rc\.([1-9][0-9]*))?$"
)

HISTORICAL_PLUGIN_SDK_CEILING = (0, 4, 0)
HISTORICAL_PLUGIN_SDK_VERSIONS = frozenset(
    {"0.1.0", "0.2.0", "0.2.1", "0.3.0", "0.3.1", "0.4.0"}
)

PLATFORM_PUBLISHED_ENTRIES = frozenset(
    {"src", "contracts", "MANIFEST.in", "LICENSE", "README.md"}
)
PLUGIN_PY_PUBLISHED_ENTRIES = frozenset(
    {"src", "MANIFEST.in", "LICENSE", "README.md", "README.zh-CN.md"}
)
JS_ALWAYS_PUBLISHED_ENTRIES = frozenset({"LICENSE", "README.md"})

JS_PUBLISHED_METADATA_KEYS = (
    "name",
    "version",
    "description",
    "license",
    "homepage",
    "repository",
    "bugs",
    "publishConfig",
    "files",
    "type",
    "engines",
    "exports",
    "bin",
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "main",
    "module",
    "types",
)


@dataclass(frozen=True)
class ParsedVersion:
    major: int
    minor: int
    patch: int
    rc: int | None

    @property
    def core(self) -> tuple[int, int, int]:
        return (self.major, self.minor, self.patch)

    @property
    def base(self) -> str:
        return f"{self.major}.{self.minor}.{self.patch}"

    @property
    def pep440(self) -> str:
        return f"{self.base}rc{self.rc}" if self.rc is not None else self.base

    @property
    def semver(self) -> str:
        return f"{self.base}-rc.{self.rc}" if self.rc is not None else self.base


def parse_python_version(raw: object, path: str, *, allow_rc: bool) -> ParsedVersion:
    pattern = PY_VERSION_RE if allow_rc else STABLE_RE
    if not isinstance(raw, str) or not (match := pattern.fullmatch(raw)):
        expected = "X.Y.Z or X.Y.ZrcN" if allow_rc else "a stable X.Y.Z"
        raise ValueError(f"{path}: expected {expected} SDK version, got {raw!r}")
    rc = int(match.group(4)) if allow_rc and match.group(4) is not None else None
    return ParsedVersion(
        int(match.group(1)), int(match.group(2)), int(match.group(3)), rc
    )


def parse_js_version(raw: object, path: str) -> ParsedVersion:
    if not isinstance(raw, str) or not (match := JS_VERSION_RE.fullmatch(raw)):
        raise ValueError(f"{path}: expected X.Y.Z or X.Y.Z-rc.N version, got {raw!r}")
    rc = int(match.group(4)) if match.group(4) is not None else None
    return ParsedVersion(
        int(match.group(1)), int(match.group(2)), int(match.group(3)), rc
    )


def version_literal(source: str, path: str) -> object:
    assignments = [
        node.value
        for node in ast.parse(source, filename=path).body
        if isinstance(node, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id == "__version__" for t in node.targets)
    ]
    if len(assignments) != 1 or not isinstance(assignments[0], ast.Constant):
        raise ValueError(f"{path}: expected one literal __version__")
    return assignments[0].value


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], text=True).rstrip("\n")


def ref_has_path(ref: str, path: str) -> bool:
    result = subprocess.run(
        ["git", "cat-file", "-e", f"{ref}:{path}"],
        capture_output=True,
        text=True,
        check=False,
    )
    return result.returncode == 0


def published_pyproject_metadata(toml_text: str) -> tuple[object, object, object]:
    config = tomllib.loads(toml_text)
    return (
        config["project"],
        config.get("build-system"),
        config.get("tool", {}).get("setuptools"),
    )


def pyproject_metadata(ref: str, project_path: str) -> tuple[object, object, object]:
    return published_pyproject_metadata(git("show", f"{ref}:{project_path}"))


def js_manifest(ref: str) -> dict[str, object]:
    loaded = json.loads(git("show", f"{ref}:{PLUGIN_JS_PACKAGE}"))
    if not isinstance(loaded, dict):
        raise ValueError(f"{PLUGIN_JS_PACKAGE}: expected JSON object")
    return loaded


def js_published_metadata(manifest: dict[str, object]) -> dict[str, object]:
    return {key: manifest[key] for key in JS_PUBLISHED_METADATA_KEYS if key in manifest}


def js_packaged_prefixes(manifest: dict[str, object]) -> list[str] | None:
    files = manifest.get("files")
    if not isinstance(files, list) or not files:
        return None
    prefixes: list[str] = []
    for entry in files:
        if not isinstance(entry, str) or not entry.strip():
            return None
        cleaned = entry.strip().removeprefix("./").rstrip("/")
        if (
            not cleaned
            or cleaned.startswith(("!", "/"))
            or any(char in cleaned for char in "*?[]{}")
        ):
            return None
        parts = PurePosixPath(cleaned).parts
        if any(part in {"", ".", ".."} for part in parts):
            return None
        prefixes.append(cleaned)
    return prefixes


def _js_packaged_prefixes(manifest: dict[str, object]) -> list[str] | None:
    return js_packaged_prefixes(manifest)


def _assert_no_tree_symlinks(entries: dict[str, tuple[str, str]], label: str) -> None:
    for name, (mode, _sha) in entries.items():
        if mode == "120000":
            raise ValueError(f"Unexpected symlink {name!r} in {label}")


def platform_published_tree_fingerprint(
    entries: dict[str, tuple[str, str]],
    pyproject_text: str,
) -> tuple[dict[str, tuple[str, str]], tuple[object, object, object]]:
    _assert_no_tree_symlinks(entries, "platform package tree")
    if (
        entries.get("src", (None,))[0] != "040000"
        or entries.get("contracts", (None,))[0] != "040000"
        or entries.get("pyproject.toml", (None,))[0] != "100644"
    ):
        raise ValueError("Invalid platform package tree")
    published = {
        name: value
        for name, value in entries.items()
        if name in PLATFORM_PUBLISHED_ENTRIES
    }
    return published, published_pyproject_metadata(pyproject_text)


def plugin_python_published_tree_fingerprint(
    entries: dict[str, tuple[str, str]],
    pyproject_text: str,
) -> tuple[dict[str, tuple[str, str]], tuple[object, object, object]]:
    _assert_no_tree_symlinks(entries, "plugin Python package tree")
    if (
        entries.get("src", (None,))[0] != "040000"
        or entries.get("pyproject.toml", (None,))[0] != "100644"
    ):
        raise ValueError("Invalid plugin Python package tree")
    published = {
        name: value
        for name, value in entries.items()
        if name in PLUGIN_PY_PUBLISHED_ENTRIES
    }
    return published, published_pyproject_metadata(pyproject_text)


def plugin_js_published_tree_fingerprint(
    entries: dict[str, tuple[str, str]],
    package_json_text: str,
) -> tuple[dict[str, tuple[str, str]], dict[str, object]]:
    _assert_no_tree_symlinks(entries, "npm package tree")
    if (
        entries.get("src", (None,))[0] != "040000"
        or entries.get("package.json", (None,))[0] != "100644"
    ):
        raise ValueError("Invalid npm package tree")
    manifest = json.loads(package_json_text)
    if not isinstance(manifest, dict):
        raise ValueError("Invalid npm package.json")
    prefixes = js_packaged_prefixes(manifest)
    if prefixes is None:
        published = {
            name: value for name, value in entries.items() if name != "package.json"
        }
    else:
        allowed = JS_ALWAYS_PUBLISHED_ENTRIES | {
            PurePosixPath(prefix).parts[0] for prefix in prefixes
        }
        published = {name: value for name, value in entries.items() if name in allowed}
    return published, js_published_metadata(manifest)


def _is_js_path_published(rel_path: str, manifest: dict[str, object]) -> bool:
    prefixes = js_packaged_prefixes(manifest)
    if prefixes is None:
        return True
    if rel_path in JS_ALWAYS_PUBLISHED_ENTRIES or rel_path == "package.json":
        return True
    return any(
        rel_path == prefix or rel_path.startswith(f"{prefix}/") for prefix in prefixes
    )


def platform_sdk_changed(base: str, target: str) -> bool:
    paths = git(
        "diff",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        base,
        target,
        "--",
        *(f"{PLATFORM_SDK}/{entry}" for entry in sorted(PLATFORM_PUBLISHED_ENTRIES)),
        PLATFORM_PROJECT,
    )
    if paths == PLATFORM_PROJECT:
        return pyproject_metadata(base, PLATFORM_PROJECT) != pyproject_metadata(
            target, PLATFORM_PROJECT
        )
    return bool(paths)


def plugin_python_changed(base: str, target: str) -> bool:
    if not ref_has_path(base, PLUGIN_PY_PROJECT):
        return True
    paths = git(
        "diff",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        base,
        target,
        "--",
        *(f"{PLUGIN_PY_SDK}/{entry}" for entry in sorted(PLUGIN_PY_PUBLISHED_ENTRIES)),
        PLUGIN_PY_PROJECT,
    )
    if paths == PLUGIN_PY_PROJECT:
        return pyproject_metadata(base, PLUGIN_PY_PROJECT) != pyproject_metadata(
            target, PLUGIN_PY_PROJECT
        )
    return bool(paths)


def plugin_js_changed(base: str, target: str) -> bool:
    if not ref_has_path(base, PLUGIN_JS_PACKAGE):
        return True
    diff = git(
        "diff",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        base,
        target,
        "--",
        PLUGIN_JS_SDK,
    )
    if not diff:
        return False
    base_manifest = js_manifest(base)
    target_manifest = js_manifest(target)
    prefix = f"{PLUGIN_JS_SDK}/"
    for path in diff.splitlines():
        if not path.startswith(prefix):
            continue
        rel = path[len(prefix) :]
        if rel == "package.json":
            if js_published_metadata(base_manifest) != js_published_metadata(
                target_manifest
            ):
                return True
            continue
        if _is_js_path_published(rel, base_manifest) or _is_js_path_published(
            rel, target_manifest
        ):
            return True
    return False


def plugin_sdk_changed(base: str, target: str) -> bool:
    return plugin_python_changed(base, target) or plugin_js_changed(base, target)


def _check_tag_immutability(
    *,
    label: str,
    version_text: str,
    tag: str,
    version_location: str,
    changed_fn,
    target: str,
) -> None:
    ref = f"refs/tags/{tag}"
    if git("tag", "--list", tag):
        if changed_fn(ref, target):
            raise ValueError(
                f"{label} {version_text} 已发布，SDK 内容与 {tag} 不同。"
                f"请将 {version_location} 改为未发布的版本，"
                "可与其他分支共用同一候选版本。"
            )
        return

    remote = os.getenv("PRE_COMMIT_REMOTE_NAME")
    base = os.getenv("PRE_COMMIT_FROM_REF")
    if remote and (not base or changed_fn(base, target)):
        if git("ls-remote", "--refs", "--", remote, ref):
            raise ValueError(f"远端已有 {tag}，请先运行 git fetch --tags 再推送。")


def check_platform_sdk(target: str) -> None:
    raw = version_literal(
        git("show", f"{target}:{PLATFORM_VERSION_FILE}"), PLATFORM_VERSION_FILE
    )
    parsed = parse_python_version(raw, PLATFORM_VERSION_FILE, allow_rc=True)
    _check_tag_immutability(
        label="yoao-sdk",
        version_text=parsed.pep440,
        tag=f"sdk-v{parsed.pep440}",
        version_location=f"{PLATFORM_VERSION_FILE} 的 __version__",
        changed_fn=platform_sdk_changed,
        target=target,
    )


def check_plugin_sdk(target: str) -> None:
    has_py = ref_has_path(target, PLUGIN_PY_VERSION_FILE)
    has_js = ref_has_path(target, PLUGIN_JS_PACKAGE)
    if not has_py and not has_js:
        return
    if has_py != has_js:
        raise ValueError(
            f"Plugin-SDK Python ({PLUGIN_PY_VERSION_FILE}) and JS ({PLUGIN_JS_PACKAGE}) must both exist."
        )

    py_raw = version_literal(
        git("show", f"{target}:{PLUGIN_PY_VERSION_FILE}"), PLUGIN_PY_VERSION_FILE
    )
    py_ver = parse_python_version(py_raw, PLUGIN_PY_VERSION_FILE, allow_rc=True)
    manifest = js_manifest(target)
    js_ver = parse_js_version(manifest.get("version"), PLUGIN_JS_PACKAGE)

    if py_ver != js_ver:
        raise ValueError(
            f"Plugin-SDK version mismatch: {PLUGIN_PY_VERSION_FILE}={py_ver.pep440} "
            f"does not match {PLUGIN_JS_PACKAGE}={js_ver.semver}."
        )

    if (
        js_ver.base in HISTORICAL_PLUGIN_SDK_VERSIONS
        or js_ver.core <= HISTORICAL_PLUGIN_SDK_CEILING
    ):
        raise ValueError(
            f"Plugin-SDK version {js_ver.semver} was already published in YOAO-Labs/Plugin-SDK "
            f"(historical versions <= 0.4.0 cannot be reused in YOAO)."
        )

    _check_tag_immutability(
        label="yoao-plugin-sdk / @yoao/plugin-sdk",
        version_text=js_ver.semver,
        tag=f"plugin-sdk-v{js_ver.semver}",
        version_location=f"{PLUGIN_PY_VERSION_FILE} 与 {PLUGIN_JS_PACKAGE} 的版本",
        changed_fn=plugin_sdk_changed,
        target=target,
    )


def check() -> None:
    target = (
        os.getenv("PRE_COMMIT_TO_REF") or os.getenv("PRE_COMMIT_LOCAL_BRANCH") or "HEAD"
    )
    check_platform_sdk(target)
    check_plugin_sdk(target)


if __name__ == "__main__":
    try:
        check()
    except subprocess.CalledProcessError as error:
        sys.exit(f"Python SDK version check failed: git {error.cmd[1]} failed")
    except (SyntaxError, ValueError, json.JSONDecodeError) as error:
        sys.exit(f"Python SDK version check failed: {error}")
