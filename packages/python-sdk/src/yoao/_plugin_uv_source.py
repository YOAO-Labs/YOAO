"""Source snapshots and locked uv environments, also used on standalone SSH nodes."""

from __future__ import annotations

from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
import hashlib
import json
import logging
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import shutil
import stat
import subprocess
import tempfile
import time
from typing import Any
from urllib.parse import unquote, urlsplit

try:
    import tomllib
except ModuleNotFoundError:
    import tomli as tomllib


class UvPluginError(RuntimeError):
    pass


@dataclass(frozen=True)
class GitPluginSource:
    repo: str
    ref: str
    subdir: str
    commit_sha: str


_IGNORED_DIRS = frozenset(
    {
        ".venv",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        "build",
        "dist",
    }
)
_RUNTIME_DIRS = frozenset({"logs", "data", "models", "checkpoints"})
_SHELL_EXECUTABLES = frozenset({"sh", "bash", "dash", "ash", "zsh", "ksh", "fish"})
_VENV_META_FILENAME = ".yoao-venv-meta.json"
_LOCK_MARKER_FILENAME = ".yoao-lock-sha256"


def _is_redirect(info: os.stat_result) -> bool:
    return stat.S_ISLNK(info.st_mode) or (
        os.name == "nt"
        and bool(info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    )


def _regular_file(path: Path) -> None:
    try:
        st = path.lstat()
    except OSError as exc:
        raise UvPluginError(f"插件源码缺少文件：{path}") from exc
    if _is_redirect(st) or not stat.S_ISREG(st.st_mode):
        raise UvPluginError(f"插件源码必须为普通文件：{path}")


def _source_root(path: Path) -> Path:
    path = path.expanduser().absolute()
    try:
        st = path.lstat()
    except OSError as exc:
        raise UvPluginError(f"插件源码目录不存在：{path}") from exc
    if _is_redirect(st) or not stat.S_ISDIR(st.st_mode):
        raise UvPluginError(f"插件源码路径必须为非符号链接目录：{path}")
    return path


def validate_package_within_allowed_roots(
    package_dir: Path, allowed_roots: Sequence[str | Path]
) -> Path:
    roots = [
        Path(root).expanduser()
        for root in allowed_roots
        if isinstance(root, (str, Path)) and str(root).strip()
    ]
    if not roots:
        raise UvPluginError(
            "未配置受控源码根目录 allowed_build_roots，禁止任意磁盘路径执行"
        )
    source = _source_root(package_dir)
    if ".." in source.parts:
        raise UvPluginError("插件源码路径禁止包含父目录遍历 ..")
    for root in roots:
        if not root.is_absolute() or ".." in root.parts:
            raise UvPluginError(f"受控源码根目录必须为绝对路径：{root}")
        canonical_root = root.resolve()
        if canonical_root.parent == canonical_root:
            raise UvPluginError("受控源码根目录禁止配置为文件系统根目录 /")
        if source.is_relative_to(root):
            base = root
        elif source.is_relative_to(canonical_root):
            base = canonical_root
        else:
            continue
        _source_root(root)
        cursor = base
        for part in source.relative_to(base).parts:
            cursor = _source_root(cursor / part)
        resolved = source.resolve()
        if resolved.is_relative_to(canonical_root):
            return resolved
    raise UvPluginError(f"插件源码目录 {source} 不在受控源码根目录白名单内")


def is_source_tree_input(rel: str) -> bool:
    parts = rel.split("/")
    return not (
        parts[0] in _RUNTIME_DIRS
        and len(parts) > 1
        or any(part in _IGNORED_DIRS for part in parts[:-1])
        or any(
            part == ".git" or part.startswith(".yoao-") or part.endswith(".egg-info")
            for part in parts
        )
        or parts[-1].endswith((".pyc", ".pyo"))
    )


def update_source_tree_digest(
    hasher: Any, rel: str, is_exec: bool, chunks: Iterable[bytes]
) -> None:
    hasher.update(rel.encode("utf-8"))
    hasher.update(b"\x001\x00" if is_exec else b"\x000\x00")
    for chunk in chunks:
        hasher.update(chunk)
    hasher.update(b"\x00")


def _source_files(root: Path, rel_dir: str = "") -> Iterator[tuple[str, bool]]:
    for child in (root / rel_dir).iterdir():
        st = child.lstat()
        rel = child.relative_to(root).as_posix()
        if _is_redirect(st):
            raise UvPluginError(f"插件源码目录禁止包含符号链接：{rel}")
        if stat.S_ISDIR(st.st_mode):
            if is_source_tree_input(rel + "/"):
                yield from _source_files(root, rel)
        elif not stat.S_ISREG(st.st_mode):
            raise UvPluginError(f"插件源码禁止包含特殊文件：{rel}")
        elif is_source_tree_input(rel):
            yield rel, bool(st.st_mode & 0o111)


def compute_source_tree_sha256(source_dir: Path) -> str:
    root = _source_root(source_dir)
    digest = hashlib.sha256()
    for rel, executable in sorted(_source_files(root)):
        with (root / rel).open("rb") as stream:
            update_source_tree_digest(
                digest, rel, executable, iter(lambda: stream.read(1024 * 1024), b"")
            )
    return digest.hexdigest()


def _publish_directory(staging: Path, target: Path) -> None:
    if not target.exists() and not target.is_symlink():
        os.replace(staging, target)
        return
    _source_root(target)
    backup = staging.parent / "previous"
    os.replace(target, backup)
    try:
        os.replace(staging, target)
    except OSError:
        os.replace(backup, target)
        raise


def materialize_local_source_snapshot(
    source_dir: Path,
    snapshot_dir: Path,
    *,
    allowed_roots: Sequence[str | Path],
    expected_source_tree_sha256: str | None = None,
) -> tuple[Path, str]:
    source = validate_package_within_allowed_roots(source_dir, allowed_roots)
    target = snapshot_dir.expanduser().absolute()
    resolved_target = target.resolve()
    if resolved_target.is_relative_to(source) or source.is_relative_to(resolved_target):
        raise UvPluginError("源码快照与原目录不得重叠")
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        staging = Path(tmp) / "source"
        staging.mkdir(mode=0o700)
        for rel, _ in _source_files(source):
            path = staging / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source / rel, path, follow_symlinks=False)
        digest = compute_source_tree_sha256(staging)
        if (
            expected_source_tree_sha256 is not None
            and digest != expected_source_tree_sha256
        ):
            raise UvPluginError(
                f"本地源码快照摘要不匹配（期望 {expected_source_tree_sha256[:12]}，实际 {digest[:12]}）"
            )
        _publish_directory(staging, target)
    return target, digest


def _https_host(url: str, label: str) -> str:
    if "\\" in url or any(c.isspace() or ord(c) < 32 for c in url):
        raise UvPluginError(f"{label} URL 无效")
    try:
        parsed = urlsplit(url)
        host = parsed.hostname
        port = parsed.port
    except ValueError as exc:
        raise UvPluginError(f"{label} URL 无效") from exc
    if parsed.scheme != "https" or not host or port == 0:
        raise UvPluginError(f"{label} 仅允许 https:// 协议")
    if parsed.username is not None or parsed.password is not None:
        raise UvPluginError(f"{label} 禁止内嵌凭据")
    return host.lower().rstrip(".")


def _validate_repo_url(url: str, allowed_git_hosts: Sequence[str]) -> None:
    host = _https_host(url, "git_source.repo")
    if host not in {
        h.strip().lower().rstrip(".") for h in allowed_git_hosts if h.strip()
    }:
        raise UvPluginError(f"git_source 仓库主机 {host!r} 不在允许列表内")
    parsed = urlsplit(url)
    if parsed.query or parsed.fragment or not parsed.path.strip("/"):
        raise UvPluginError("git_source.repo 格式无效")


def validate_git_location(
    repo: str,
    ref: str,
    subdir: str,
    *,
    allowed_git_hosts: Sequence[str] = ("github.com",),
) -> tuple[str, str, str]:
    repo, ref, subdir = repo.strip(), ref.strip(), subdir.strip()
    if "://" not in repo:
        if not re.fullmatch(r"[\w-][\w.-]*/[\w.-]+", repo) or repo.split("/")[1] in {
            ".",
            "..",
        }:
            raise UvPluginError("git_source.repo 格式无效")
        repo = f"https://github.com/{repo}"
    _validate_repo_url(repo, allowed_git_hosts)
    if (
        not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._/-]{0,127}", ref)
        or ".." in ref
        or ref.endswith(".")
        or any(
            not p or p.startswith(".") or p.endswith(".lock") for p in ref.split("/")
        )
    ):
        raise UvPluginError(f"git_source.ref 非法：{ref!r}")
    if (
        not subdir
        or any(c in subdir for c in "\\:\r\n\x00")
        or any(p in {"", ".", "..", ".git"} for p in subdir.split("/"))
    ):
        raise UvPluginError(f"git_source.subdir 必须为安全的相对子目录：{subdir!r}")
    return repo, ref, subdir


def validate_git_source(
    git_source: GitPluginSource, *, allowed_git_hosts: Sequence[str] = ("github.com",)
) -> tuple[str, str, str, str]:
    location = validate_git_location(
        git_source.repo,
        git_source.ref,
        git_source.subdir,
        allowed_git_hosts=allowed_git_hosts,
    )
    if not re.fullmatch(r"[0-9a-f]{40}", git_source.commit_sha):
        raise UvPluginError("git_source.commit_sha 必须为 40 位小写十六进制完整提交号")
    return (*location, git_source.commit_sha)


def _clean_env(*allow: str) -> dict[str, str]:
    keys = (
        "PATH",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "SYSTEMROOT",
        "WINDIR",
        "TEMP",
        "TMP",
        *allow,
    )
    return {key: os.environ[key] for key in keys if key in os.environ}


def materialize_git_source_snapshot(
    git_source: GitPluginSource,
    snapshot_dir: Path,
    *,
    allowed_git_hosts: Sequence[str] = ("github.com",),
    git_bin: str | None = None,
    run_fn: Any = subprocess.run,
) -> tuple[Path, str]:
    repo_url, _, subdir, commit_sha = validate_git_source(
        git_source, allowed_git_hosts=allowed_git_hosts
    )
    git = git_bin or shutil.which("git")
    if not git:
        raise UvPluginError("当前主机未安装 git，无法拉取插件源码快照")
    target = snapshot_dir.expanduser().absolute()
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        checkout = Path(tmp) / "repo"
        checkout.mkdir()
        env = {
            **_clean_env("HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE"),
            "HOME": tmp,
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_ALLOW_PROTOCOL": "https",
            "GIT_LITERAL_PATHSPECS": "1",
        }

        def run(*args: str) -> str:
            proc = run_fn(
                [git, "-c", "http.followRedirects=false", "-C", str(checkout), *args],
                capture_output=True,
                text=True,
                env=env,
                timeout=300,
                check=False,
            )
            if proc.returncode:
                raise UvPluginError(
                    f"拉取固定 Git 提交 {commit_sha[:12]} 失败：{(proc.stderr or proc.stdout or '').strip()[-400:]}"
                )
            return proc.stdout

        run("init", "--quiet")
        run("remote", "add", "origin", repo_url)
        run("fetch", "--depth=1", "origin", commit_sha)
        run("checkout", "--detach", commit_sha)
        if run("rev-parse", "HEAD").strip() != commit_sha:
            raise UvPluginError(f"Git 快照提交校验失败：{commit_sha}")
        source = validate_package_within_allowed_roots(checkout / subdir, [checkout])
        modules = checkout / ".gitmodules"
        if modules.exists() or modules.is_symlink():
            _regular_file(modules)
            entries = run(
                "config",
                "--null",
                "--file",
                ".gitmodules",
                "--get-regexp",
                r"^submodule\..*\.url$",
            )
            for entry in entries.rstrip("\x00").split("\x00"):
                _validate_repo_url(entry.partition("\n")[2], allowed_git_hosts)
            for row in run("ls-files", "--stage", "-z", "--", subdir).split("\x00"):
                if not row.startswith("160000 "):
                    continue
                metadata, _, rel = row.partition("\t")
                run("submodule", "update", "--init", "--depth=1", "--", rel)
                module = validate_package_within_allowed_roots(checkout / rel, [source])
                if run("-C", rel, "rev-parse", "HEAD").strip() != metadata.split()[1]:
                    raise UvPluginError(f"Git 子模块提交不匹配：{rel}")
                for entry in run("-C", rel, "ls-files", "--stage", "-z").split("\x00"):
                    if not entry.startswith("120000 "):
                        continue
                    alias = module / entry.partition("\t")[2]
                    resolved = alias.resolve(strict=True)
                    if (
                        not alias.is_symlink()
                        or alias.readlink().is_absolute()
                        or not resolved.is_relative_to(module)
                        or not resolved.is_file()
                        or ".git" in resolved.relative_to(module).parts
                    ):
                        raise UvPluginError(
                            f"Git 子模块包含不安全的文件链接：{alias.name}"
                        )
                    alias.unlink()
                    shutil.copy2(resolved, alias)
        return materialize_local_source_snapshot(
            source, target, allowed_roots=[checkout.resolve()]
        )


def _read_toml(path: Path) -> dict[str, Any]:
    _regular_file(path)
    try:
        with path.open("rb") as stream:
            return tomllib.load(stream)
    except (OSError, ValueError) as exc:
        raise UvPluginError(f"无法解析 {path.name}：{exc}") from exc


def _validate_local_path(root: Path, base: Path, raw: str, label: str) -> None:
    path = unquote(raw)
    if (
        not path
        or path.startswith(("/", "~"))
        or PureWindowsPath(path).drive
        or any(c in path for c in "\\:\x00$")
        or ".." in PurePosixPath(path).parts
    ):
        raise UvPluginError(f"{label} 引用了插件快照目录之外的路径：{raw}")
    cursor = base
    for part in PurePosixPath(path).parts:
        cursor /= part
        if cursor.is_symlink() or (cursor.exists() and _is_redirect(cursor.lstat())):
            raise UvPluginError(f"{label} 禁止引用符号链接：{raw}")
    if not cursor.resolve().is_relative_to(root):
        raise UvPluginError(f"{label} 引用了插件快照目录之外的路径：{raw}")


def _validate_dependency_paths(root: Path, file: Path, doc: Mapping[str, Any]) -> None:
    def visit(key: str, value: Any) -> None:
        if isinstance(value, Mapping):
            for child_key, child in value.items():
                visit(child_key, child)
        elif isinstance(value, list):
            for child in value:
                visit(key, child)
        elif isinstance(value, str):
            if key in {
                "path",
                "directory",
                "editable",
                "virtual",
                "backend-path",
                "subdirectory",
                "members",
                "file",
            }:
                _validate_local_path(root, file.parent, value, file.name)
            elif key in {
                "registry",
                "find-links",
                "index-url",
                "extra-index-url",
                "default-index",
            }:
                if "://" in value:
                    _https_host(value, file.name)
                else:
                    _validate_local_path(root, file.parent, value, file.name)
            elif key in {"url", "git"}:
                _https_host(value, file.name)
            elif re.match(r"^[\w.-]+\s*(?:\[[^]]+\])?\s*@", value.strip()):
                url = value.partition("@")[2].partition(";")[0].strip()
                if url.startswith("git+"):
                    repo, _, commit = url[4:].rpartition("@")
                    if not re.fullmatch(r"[0-9a-f]{40}", commit):
                        raise UvPluginError(f"{file.name} Git 依赖必须固定完整提交号")
                    url = repo
                _https_host(url, file.name)

    if file.name == "pyproject.toml":
        project = doc.get("project", {})
        tool = doc.get("tool", {})
        if not isinstance(project, dict) or not isinstance(tool, dict):
            raise UvPluginError(f"无效的 pyproject.toml：{file}")
        for key in ("dependencies", "optional-dependencies"):
            visit(key, project.get(key))
        for key in ("build-system", "dependency-groups"):
            visit(key, doc.get(key))
        visit("uv", tool.get("uv", {}))
    else:
        visit("", doc)


def _validate_device_extras(device: str | None, extras: Sequence[str]) -> None:
    devices = {"cpu", "cuda", "mps", "rocm"}.intersection(extras)
    if len(devices) > 1 or (devices and device is not None and device not in devices):
        raise UvPluginError(
            f"目标设备 {device} 与所选 extra 不一致：{', '.join(extras)}"
        )


def validate_uv_lockfile_freshness(
    package_dir: Path,
    lockfile_path: Path,
    *,
    required_extras: Sequence[str] = (),
    expected_version: str | None = None,
) -> str:
    """Check source metadata without executing it. uv enforces the full lock at sync."""
    if lockfile_path != package_dir / "uv.lock":
        raise UvPluginError("插件源码只支持项目根目录的 uv.lock")
    root = _source_root(package_dir).resolve()
    pyproject = _read_toml(root / "pyproject.toml")
    lock = _read_toml(root / "uv.lock")
    project = pyproject.get("project")
    if not isinstance(project, dict):
        raise UvPluginError("pyproject.toml 缺少 [project] 段")
    for key in ("name", "version", "requires-python"):
        if not isinstance(project.get(key), str) or not project[key].strip():
            raise UvPluginError(f"pyproject.toml 缺少 project.{key}")
    if expected_version is not None and expected_version != project["version"]:
        raise UvPluginError("pyproject.toml 项目版本与 manifest.json 不一致")
    requirement = project["requires-python"].strip()
    if not isinstance(lock.get("requires-python"), str):
        raise UvPluginError("uv.lock 缺少 requires-python")
    packages = lock.get("package")
    if (
        not isinstance(packages, list)
        or not packages
        or not all(isinstance(p, dict) for p in packages)
    ):
        raise UvPluginError("uv.lock 缺少 [[package]] 锁定记录")
    name = re.sub(r"[-_.]+", "-", project["name"]).lower()
    roots = [
        p
        for p in packages
        if p.get("name") == name
        and p.get("source") in ({"editable": "."}, {"virtual": "."})
    ]
    if len(roots) != 1 or roots[0].get("version") != project["version"]:
        raise UvPluginError("uv.lock 已过期：项目名或版本不一致")
    optional = project.get("optional-dependencies", {})
    locked_extras = roots[0].get("optional-dependencies", {})
    if not isinstance(optional, dict) or not isinstance(locked_extras, dict):
        raise UvPluginError("项目或锁文件的 optional-dependencies 格式无效")
    for extra in required_extras:
        if extra not in optional:
            raise UvPluginError(f"pyproject.toml 未声明目标所需的 extra：{extra}")
        if optional[extra] and extra not in locked_extras:
            raise UvPluginError(
                f"uv.lock 已过期：缺少目标所需的 extra {extra!r} 锁定记录"
            )
    _validate_dependency_paths(root, root / "uv.lock", lock)
    for rel, _ in _source_files(root):
        file = root / rel
        if file.name in {"pyproject.toml", "uv.toml"}:
            doc = pyproject if rel == "pyproject.toml" else _read_toml(file)
            _validate_dependency_paths(root, file, doc)
        elif file.name == ".python-version":
            for version in file.read_text(encoding="utf-8").splitlines():
                if any(c in version for c in "/\\:"):
                    raise UvPluginError(".python-version 禁止引用解释器路径")
    return requirement


def venv_python_path(venv_dir: Path) -> Path:
    return venv_dir / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def _interpreter_identity(venv: Path, destination: Path) -> dict[str, str] | None:
    python = venv_python_path(venv)
    try:
        result = subprocess.run(
            [
                str(python),
                "-I",
                "-S",
                "-c",
                "import sys;print('.'.join(map(str,sys.version_info[:3])))",
            ],
            capture_output=True,
            text=True,
            env=_clean_env(),
            timeout=10,
            check=False,
        )
        if result.returncode or not re.fullmatch(
            r"\d+\.\d+\.\d+", result.stdout.strip()
        ):
            return None
        resolved = python.resolve(strict=True)
        if resolved.is_relative_to(venv):
            resolved = destination / resolved.relative_to(venv)
        return {"interpreter": str(resolved), "pyvenv_version": result.stdout.strip()}
    except (OSError, subprocess.TimeoutExpired):
        return None


def _can_reuse_existing_venv(venv: Path, inputs: dict[str, Any]) -> bool:
    if not venv.is_dir() or _is_redirect(venv.lstat()):
        return False
    marker = venv / _LOCK_MARKER_FILENAME
    metadata = venv / _VENV_META_FILENAME
    if marker.is_symlink() or metadata.is_symlink():
        return False
    try:
        if marker.read_text(encoding="utf-8").strip() != inputs["lockfile_sha256"]:
            return False
        saved = json.loads(metadata.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(saved, dict) or any(saved.get(k) != v for k, v in inputs.items()):
        return False
    python = venv_python_path(venv)
    if not python.is_file() or saved.get("interpreter") != str(python.resolve()):
        return False
    if python.is_symlink() and python.readlink().is_absolute():
        if str(python.readlink()) != saved["interpreter"]:
            return False
    identity = _interpreter_identity(venv, venv)
    return identity is not None and saved == {**inputs, **identity}


def _offline_python(wheels: Path) -> str:
    _source_root(wheels)
    for path in wheels.iterdir():
        _regular_file(path)
        if path.name != "metadata.json" and path.suffix != ".whl":
            raise UvPluginError(f"离线依赖目录包含非 wheel 文件：{path.name}")
    metadata = wheels / "metadata.json"
    _regular_file(metadata)
    try:
        version = json.loads(metadata.read_text(encoding="utf-8"))[
            "target_python_version"
        ]
    except (OSError, ValueError, TypeError, KeyError) as exc:
        raise UvPluginError("离线依赖缺少有效的目标 Python 版本") from exc
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise UvPluginError("离线依赖目标 Python 版本必须为 X.Y.Z")
    return version


_PYPI = "https://pypi.org/simple"
_PYPI_MIRROR = "https://mirrors.tuna.tsinghua.edu.cn/pypi/web"
PYPI_MIRROR_INDEX = _PYPI_MIRROR + "/simple"
_TORCH_MIRROR = "https://mirror.nju.edu.cn/pytorch"


def configured_pip_index() -> str | None:
    """None selects automatic mirrors. Never ship credentials in a runner request."""
    index = (
        os.getenv("YOAO_PIP_INDEX_URL") or os.getenv("PIP_INDEX_URL") or ""
    ).strip()
    if index:
        _https_host(index, "PyPI 索引")
        return index
    if os.getenv("YOAO_AUTO_PIP_MIRROR", "1").strip().lower() in {
        "0",
        "false",
        "no",
        "off",
    }:
        return _PYPI
    return None


def _wheel_mirror(url: str) -> str | None:
    parts = urlsplit(url)
    if parts.scheme != "https" or parts.query or parts.fragment:
        return None
    if not parts.path.endswith(".whl") or ".." in unquote(parts.path).split("/"):
        return None
    if parts.netloc == "files.pythonhosted.org" and parts.path.startswith("/packages/"):
        return _PYPI_MIRROR + parts.path
    if parts.netloc in {
        "download.pytorch.org",
        "download-r2.pytorch.org",
    } and re.fullmatch(r"/whl/(?:cu[0-9]+|cpu)/[^/]+\.whl", parts.path):
        return _TORCH_MIRROR + parts.path
    return None


def wheel_download_urls(url: str) -> tuple[str, ...]:
    """Ordered sources for a hash-pinned public wheel, never a private index."""
    mirror = _wheel_mirror(url)
    return (mirror, url) if mirror and configured_pip_index() is None else (url,)


def _prefetch_mirrored_wheels(
    uv: str,
    package: Path,
    work: Path,
    env: dict[str, str],
    options: Sequence[str],
    run_fn: Any,
) -> None:
    lock = (package / "uv.lock").read_text(encoding="utf-8")
    replacements: dict[str, str] = {}
    groups: dict[str, set[str]] = {}
    for item in tomllib.loads(lock)["package"]:
        if not item.get("source", {}).get("registry"):
            continue
        for wheel in item.get("wheels", ()):
            url = wheel.get("url")
            if not url or not re.fullmatch(
                r"sha256:[a-f0-9]{64}", wheel.get("hash", "")
            ):
                continue
            mirror = _wheel_mirror(url)
            if mirror:
                replacements[url] = mirror
                groups.setdefault(urlsplit(mirror).netloc, set()).add(item["name"])
    if not replacements:
        return
    plan = work / "download"
    plan.mkdir()
    shutil.copyfile(package / "pyproject.toml", plan / "pyproject.toml")
    (plan / "uv.lock").write_text(
        re.sub(
            r'"(https://[^"]+\.whl)"',
            lambda m: json.dumps(replacements[m[1]]) if m[1] in replacements else m[0],
            lock,
        ),
        encoding="utf-8",
    )
    deadline = time.monotonic() + 240
    for i, (host, names) in enumerate(groups.items()):
        remaining = (deadline - time.monotonic()) / (len(groups) - i)
        if remaining <= 0:
            break
        try:
            result = run_fn(
                [
                    uv,
                    "sync",
                    "--project",
                    str(plan),
                    "--frozen",
                    "--no-build",
                    "--inexact",
                    *options,
                    *(
                        arg
                        for name in sorted(names)
                        for arg in ("--only-install-package", name)
                    ),
                ],
                cwd=str(plan),
                env={**env, "UV_HTTP_RETRIES": "0", "UV_HTTP_TIMEOUT": "15"},
                timeout=remaining,
                capture_output=True,
                text=True,
                check=False,
            )
        except subprocess.TimeoutExpired:
            reason = "超时"
        else:
            if not result.returncode:
                continue
            reason = f"uv 退出码 {result.returncode}"
        logging.getLogger(__name__).warning(
            "插件依赖镜像 %s 预取未完成（%s），将从原始锁定来源补齐", host, reason
        )


def _offline_requirements(requirements: str, wheels_dir: Path) -> str:
    def local_wheel(match: re.Match[str]) -> str:
        name = Path(unquote(urlsplit(match[2]).path)).name
        if not name.endswith(".whl"):
            return match[0]
        return match[1] + (wheels_dir / name).as_uri()

    return re.sub(r"^(\S+ @ )(https://\S+)", local_wheel, requirements, flags=re.M)


def ensure_isolated_venv(
    venv_dir: Path,
    package_dir: Path,
    lockfile_path: Path,
    lockfile_sha256: str,
    *,
    uv_bin: str | None = None,
    run_fn: Any = subprocess.run,
    extras: Sequence[str] = (),
    device: str | None = None,
    source_tree_sha256: str | None = None,
    uv_cache_dir: Path | None = None,
    offline: bool = False,
    pip_index_url: str | None = None,
    wheels_dir: Path | None = None,
) -> tuple[Path, bool]:
    if os.name == "posix" and os.geteuid() == 0:
        raise UvPluginError("uv_venv 插件必须以非 root 受限用户身份运行")
    if wheels_dir is not None and not offline:
        raise UvPluginError("指定离线依赖目录时必须启用 offline")
    normalized_extras = sorted(set(extras))
    _validate_device_extras(device, normalized_extras)
    if lockfile_path != package_dir / "uv.lock":
        raise UvPluginError("插件源码只支持项目根目录的 uv.lock")
    _regular_file(lockfile_path)
    if hashlib.sha256(lockfile_path.read_bytes()).hexdigest() != lockfile_sha256:
        raise UvPluginError("uv.lock SHA-256 校验失败")
    digest = compute_source_tree_sha256(package_dir)
    if source_tree_sha256 is not None and source_tree_sha256 != digest:
        raise UvPluginError("插件源码快照摘要不匹配")
    inputs = {
        "source_tree_sha256": digest,
        "lockfile_sha256": lockfile_sha256,
        "extras": normalized_extras,
        "device": device,
    }
    venv_dir = venv_dir.absolute()
    package_dir = package_dir.absolute()
    if venv_dir.is_symlink() or package_dir.resolve().is_relative_to(
        venv_dir.resolve()
    ):
        raise UvPluginError("虚拟环境必须是独立目录，不能覆盖插件源码")
    if _can_reuse_existing_venv(venv_dir, inputs):
        return venv_python_path(venv_dir), False
    validate_uv_lockfile_freshness(
        package_dir, package_dir / "uv.lock", required_extras=normalized_extras
    )
    uv = uv_bin or shutil.which("uv")
    if not uv:
        raise UvPluginError("当前主机未安装 uv，无法创建独立 Python 虚拟环境")
    venv_dir.parent.mkdir(parents=True, exist_ok=True)
    env = _clean_env(
        "XDG_CACHE_HOME", "XDG_DATA_HOME", "UV_CACHE_DIR", "UV_PYTHON_INSTALL_DIR"
    )
    env.setdefault("XDG_DATA_HOME", str(Path.home() / ".local" / "share"))
    env.setdefault("XDG_CACHE_HOME", str(Path.home() / ".cache"))
    env.update(
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_TERMINAL_PROMPT="0",
        GIT_ALLOW_PROTOCOL="https",
    )
    if uv_cache_dir is not None:
        env["UV_CACHE_DIR"] = str(uv_cache_dir.absolute())
    if offline:
        env.update(UV_OFFLINE="1", UV_PYTHON_DOWNLOADS="never")
    else:
        env.update(_clean_env("HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE"))
        if pip_index_url is None:
            pip_index_url = configured_pip_index()
        if pip_index_url and pip_index_url != _PYPI:
            _https_host(pip_index_url, "PyPI 镜像")
            env["UV_INDEX"] = pip_index_url
    if wheels_dir is not None:
        wheels_dir = wheels_dir.absolute()
        env["UV_PYTHON"] = _offline_python(wheels_dir)
    project = ["--project", str(package_dir)]
    options = ["--no-dev", "--no-default-groups"]
    for extra in normalized_extras:
        options.extend(("--extra", extra))
    locked = [*project, "--locked", *options]

    def run(*args: str) -> str:
        cmd = [uv, *args]
        if offline:
            cmd.append("--offline")
        result = run_fn(
            cmd,
            cwd=str(package_dir),
            capture_output=True,
            text=True,
            env=env,
            timeout=600,
            check=False,
        )
        if result.returncode:
            detail = (result.stderr or result.stdout or "").strip()[-1200:]
            raise UvPluginError(f"安装锁定依赖失败（uv {args[0]}）：{detail}")
        return result.stdout

    with tempfile.TemporaryDirectory(prefix=".yoao-venv-", dir=venv_dir.parent) as tmp:
        staging = Path(tmp) / "venv"
        env.update(HOME=tmp, UV_PROJECT_ENVIRONMENT=str(staging))
        run("venv", *project, "--relocatable", str(staging))
        if wheels_dir is None:
            if not offline and not pip_index_url:
                _prefetch_mirrored_wheels(
                    uv, package_dir, Path(tmp), env, options, run_fn
                )
            run("sync", *locked)
        else:
            requirements = run("export", *locked, "--no-emit-local", "--no-header")
            links = ["--find-links", str(wheels_dir)]
            if requirements:
                exported = Path(tmp) / "locked.txt"
                exported.write_text(
                    _offline_requirements(requirements, wheels_dir), encoding="utf-8"
                )
                run(
                    "pip",
                    "install",
                    "--python",
                    str(venv_python_path(staging)),
                    "--no-index",
                    *links,
                    "--no-deps",
                    "--require-hashes",
                    "-r",
                    str(exported),
                )
            run("sync", *locked, *links, "--only-install-local", "--inexact")
        if compute_source_tree_sha256(package_dir) != digest:
            raise UvPluginError("同步期间插件源码快照已发生变化")
        python = venv_python_path(staging)
        if python.is_symlink():
            link = python.readlink()
            if link.is_absolute() and link != (resolved := python.resolve(strict=True)):
                if python.parent.is_symlink() or resolved.is_relative_to(staging):
                    raise UvPluginError("独立虚拟环境的解释器链接无效")
                cfg = staging / "pyvenv.cfg"
                _regular_file(cfg)
                config = cfg.read_text(encoding="utf-8")
                config = re.sub(
                    r"^home\s*=.*$",
                    lambda _: f"home = {resolved.parent}",
                    config,
                    count=1,
                    flags=re.MULTILINE,
                )
                cfg.write_text(config, encoding="utf-8")
                python.unlink()
                python.symlink_to(resolved)
        identity = _interpreter_identity(staging, venv_dir)
        if identity is None:
            raise UvPluginError("独立虚拟环境缺少可用的 Python 解释器")
        if wheels_dir is not None and identity["pyvenv_version"] != env["UV_PYTHON"]:
            raise UvPluginError("离线依赖与实际 Python 版本不一致")
        (staging / _LOCK_MARKER_FILENAME).write_text(
            lockfile_sha256 + "\n", encoding="utf-8"
        )
        (staging / _VENV_META_FILENAME).write_text(
            json.dumps({**inputs, **identity}, sort_keys=True) + "\n", encoding="utf-8"
        )
        _publish_directory(staging, venv_dir)
    return venv_python_path(venv_dir), True


def _validate_entrypoint_argv(package_dir: Path, entrypoint: Sequence[str]) -> None:
    if not entrypoint:
        raise UvPluginError("uv_venv 插件必须声明非空启动入口 entrypoint")
    if Path(entrypoint[0]).name.lower() in _SHELL_EXECUTABLES:
        raise UvPluginError(f"uv_venv 启动入口禁止使用 shell：{entrypoint[0]}")
    if Path(entrypoint[0]).name != entrypoint[0] or "\\" in entrypoint[0]:
        raise UvPluginError("uv_venv 启动入口必须是独立环境内的命令名")
    if any(arg in {"-c", "-e", "--eval"} for arg in entrypoint[1:]):
        raise UvPluginError("uv_venv 启动入口禁止内联脚本执行参数")
    for token in entrypoint:
        if any(c in token for c in "\x00\n\r"):
            raise UvPluginError("uv_venv 启动入口包含非法控制字符")
        if not token.startswith("-") and (
            "/" in token or "\\" in token or (package_dir / token).exists()
        ):
            _validate_local_path(
                package_dir.resolve(), package_dir, token, "uv_venv 启动入口"
            )


def _compute_entrypoint_sha256(package_dir: Path, entrypoint: Sequence[str]) -> str:
    hasher = hashlib.sha256()
    hasher.update(json.dumps(list(entrypoint), separators=(",", ":")).encode("utf-8"))
    for token in entrypoint:
        if token.startswith("-"):
            continue
        candidate = package_dir / token
        if candidate.is_file():
            hasher.update(b"\x00")
            hasher.update(str(candidate.relative_to(package_dir)).encode("utf-8"))
            hasher.update(b"\x00")
            hasher.update(candidate.read_bytes())
    return hasher.hexdigest()


def _build_command_for_venv(
    py_exe: Path,
    venv_dir: Path,
    entrypoint: Sequence[str],
    *,
    host_port: int,
    host: str = "127.0.0.1",
) -> list[str]:
    first, *rest = entrypoint
    if first in {"python", "python3"}:
        executable = py_exe
    else:
        executable = venv_dir / "bin" / first
        _regular_file(executable)
    argv = [str(executable), *rest]
    overrides = {"--host": host, "--port": str(host_port)}
    seen = set()
    for i, arg in enumerate(argv):
        flag, separator, _ = arg.partition("=")
        if flag not in overrides:
            continue
        if separator:
            argv[i] = f"{flag}={overrides[flag]}"
        elif i + 1 < len(argv) and not argv[i + 1].startswith("-"):
            argv[i + 1] = overrides[flag]
        else:
            raise UvPluginError(f"{flag} 缺少参数")
        seen.add(flag)
    if "--port" not in seen:
        argv.extend(["--port", str(host_port)])
    if "--host" not in seen and (first == "uvicorn" or rest[:2] == ["-m", "uvicorn"]):
        argv.extend(["--host", host])
    return argv


def sandbox_python(package: Path, venv: Path, data: Path) -> Path:
    for directory in (package, venv, data):
        if (
            directory.is_symlink()
            or not directory.is_absolute()
            or directory == Path("/")
        ):
            raise UvPluginError("uv 插件需要独立的绝对路径目录")
    executable = venv_python_path(venv)
    python = executable.resolve(strict=True)
    if not python.is_relative_to("/usr") and not python.is_relative_to(venv):
        if python.parent.name != "bin" or python.parent.parent == Path("/"):
            raise UvPluginError("uv 插件解释器缺少独立的运行目录")
    if executable.is_symlink():
        target = executable.readlink()
        if target.is_absolute() and target.parent != python.parent:
            alias = target.parent.parent
            if alias.resolve(strict=True) != python.parent.parent:
                raise UvPluginError("uv 插件解释器链接不属于其 Python 安装目录")
    return python


def linux_sandbox_pid(pid: int, start_ticks: str, python: Path) -> int:
    """Bind the host bwrap supervisor to its PID-namespace Python child."""
    proc = Path("/proc")
    supervisor = proc / str(pid)
    executable = python.resolve(strict=True)
    deadline = time.monotonic() + 5
    while True:
        try:
            parent = supervisor
            for _ in range(2):
                children = (
                    (parent / "task" / parent.name / "children").read_text().split()
                )
                if len(children) != 1:
                    break
                parent = proc / children[0]
            else:
                if (parent / "exe").resolve(strict=True) == executable:
                    status = (parent / "status").read_text()
                    ns = next(
                        line.split()[1:]
                        for line in status.splitlines()
                        if line.startswith("NSpid:")
                    )
                    ticks = (
                        (supervisor / "stat").read_text().rsplit(")", 1)[1].split()[19]
                    )
                    if (
                        ticks != start_ticks
                        or len(ns) < 2
                        or ns[0] != parent.name
                        or os.getpgid(int(parent.name)) != pid
                        or (parent / "ns/pid").readlink()
                        == (supervisor / "ns/pid").readlink()
                    ):
                        raise UvPluginError("uv 插件沙箱进程身份与启动收据不一致")
                    return int(ns[-1])
        except (FileNotFoundError, ProcessLookupError) as exc:
            raise UvPluginError("uv 插件沙箱进程在核验期间退出") from exc
        if time.monotonic() >= deadline:
            raise UvPluginError("无法核实 uv 插件沙箱内的 Python 进程")
        time.sleep(0.02)


def linux_sandbox_uv_command(
    argv: list[str], package: Path, venv: Path, data: Path, *, gpu: bool
) -> list[str]:
    python = sandbox_python(package, venv, data)
    bwrap = shutil.which("bwrap")
    if not bwrap:
        raise UvPluginError("本机 uv 插件需要 bubblewrap 隔离部署凭据，未找到 bwrap")
    command = [
        bwrap,
        "--unshare-user",
        "--unshare-pid",
        "--unshare-ipc",
        "--cap-drop",
        "ALL",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
    ]
    for system_path in ("/usr", "/bin", "/lib", "/lib64", "/etc/alternatives"):
        path = Path(system_path)
        if path.is_symlink():
            command.extend(["--symlink", os.readlink(path), system_path])
        elif path.is_dir():
            command.extend(["--ro-bind", system_path, system_path])
    for path in (
        "/etc/ld.so.cache",
        "/etc/hosts",
        "/etc/resolv.conf",
        "/etc/ssl/certs",
    ):
        command.extend(["--ro-bind-try", path, path])
    if gpu:
        command.extend(["--ro-bind", "/sys", "/sys"])
        for device in Path("/dev").glob("nvidia*"):
            command.extend(["--dev-bind", str(device), str(device)])
    if not python.is_relative_to("/usr") and not python.is_relative_to(venv):
        prefix = str(python.parent.parent)
        command.extend(["--ro-bind", prefix, prefix])
    executable = venv_python_path(venv)
    if executable.is_symlink():
        target = executable.readlink()
        if target.is_absolute() and target.parent != python.parent:
            alias = target.parent.parent
            command.extend(["--symlink", str(python.parent.parent), str(alias)])
    for directory in (package, venv, data):
        command.extend(
            [
                "--bind" if directory == data else "--ro-bind",
                str(directory),
                str(directory),
            ]
        )
    return [*command, "--chdir", str(package), "--", *argv]
