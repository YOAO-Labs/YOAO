"""Offline archive verification shared by the API, runner and standalone SSH bootstrap."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from contextlib import nullcontext
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tarfile
import tempfile
from typing import TYPE_CHECKING, Any, BinaryIO
import zlib

if TYPE_CHECKING:
    from yoao.plugin_artifact_cache import TargetMachineSpec

STREAM_CHUNK_BYTES = 256 * 1024
_SECRET_SCAN_OVERLAP_BYTES = 512
_MAX_METADATA_MEMBER_BYTES = 4 * 1024 * 1024
_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
_METADATA = {
    "SHA256SUMS",
    "bundle-manifest.json",
    "package/manifest.json",
    "wheels/metadata.json",
}
_FORBIDDEN_SECRET_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"PLUGIN_DEPLOYER_RUNNER_TOKEN\s*=\s*\S+"),
    re.compile(r"TRAINING_EXECUTOR_TOKEN\s*=\s*\S+"),
    re.compile(r"YOAO_PLUGIN_AUTH_TOKEN\s*=\s*\S+"),
    re.compile(r"ROUTE_CONTROL_TOKEN\s*=\s*\S+"),
    re.compile(r"SECRET_KEY\s*=\s*\S+"),
    re.compile(r"DATABASE_URL\s*=\s*postgresql"),
    re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]{16,}"),
    re.compile(r"yoao_tn_[A-Za-z0-9_-]{16,}"),
)


class OfflineBundleError(ValueError):
    """Raised when offline bundle parameters, contents, or security invariants fail."""


def validate_bundle_relpath(raw: str) -> str:
    if (
        not isinstance(raw, str)
        or not raw
        or raw != raw.strip()
        or "\\" in raw
        or any(ord(c) < 32 or c == ":" for c in raw)
    ):
        raise OfflineBundleError(f"非法离线包路径：{raw!r}")
    if raw.startswith(("/", "~")) or any(
        part in {"..", "", "."} for part in raw.split("/")
    ):
        raise OfflineBundleError(f"离线包路径包含绝对路径或路径穿越片段：{raw!r}")
    return raw


def _scan_text_for_secrets(text: str, *, relpath_label: str) -> None:
    for pattern in _FORBIDDEN_SECRET_PATTERNS:
        if pattern.search(text):
            raise OfflineBundleError(
                f"检测到离线包文件 {relpath_label} 包含敏感平台凭据或密钥，已拒绝导出"
            )


class _ArchiveReader:
    def __init__(self, stream: BinaryIO) -> None:
        self.stream = stream
        self.digest = hashlib.sha256()

    def read(self, size: int = -1) -> bytes:
        data = self.stream.read(size)
        self.digest.update(data)
        return data


def _read_bundle(
    archive_path: Path,
    *,
    expected_arch: str | None = None,
    dest: Path | None = None,
) -> tuple[dict[str, Any], str]:
    if not stat.S_ISREG(archive_path.lstat().st_mode):
        raise OfflineBundleError(
            f"离线包路径必须为非符号链接的普通文件：{archive_path}"
        )
    with open(
        archive_path,
        "rb",
        opener=lambda path, flags: os.open(path, flags | getattr(os, "O_NOFOLLOW", 0)),
    ) as stream:
        reader = _ArchiveReader(stream)
        with gzip.GzipFile(fileobj=reader) as unpacked:
            with tarfile.open(fileobj=unpacked, mode="r|") as tar:
                manifest = _verify_members(tar, expected_arch, dest)
            while unpacked.read(STREAM_CHUNK_BYTES):
                pass
        return manifest, reader.digest.hexdigest()


def _verify_members(
    tar: tarfile.TarFile,
    expected_arch: str | None,
    dest: Path | None,
) -> dict[str, Any]:
    member_digests: dict[str, tuple[str, int]] = {}
    small_meta_texts: dict[str, str] = {}
    tree = hashlib.sha256()
    last_source = ""
    for member in tar:
        if member.isdir():
            validate_bundle_relpath(member.name.rstrip("/"))
            continue
        if not member.isfile():
            raise OfflineBundleError(
                f"离线包禁止包含符号链接或特殊设备节点：{member.name}"
            )
        name = validate_bundle_relpath(member.name)
        if name in member_digests:
            raise OfflineBundleError(f"离线包存在重复成员路径：{name}")
        if member.size > _MAX_METADATA_MEMBER_BYTES and name in _METADATA:
            raise OfflineBundleError(f"离线包清单文件过大：{name}")
        source = name.startswith("package/")
        executable = bool(member.mode & 0o111)
        if source:
            if name <= last_source:
                raise OfflineBundleError("离线源码快照文件必须按路径排序")
            last_source = name
            tree.update(name.removeprefix("package/").encode("utf-8"))
            tree.update(b"\x001\x00" if executable else b"\x000\x00")
        out = None
        if dest is not None and (source or name.startswith(("wheels/", "data/"))):
            out = dest / name
            out.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        extracted = tar.extractfile(member)
        if extracted is None:
            raise OfflineBundleError(f"无法读取离线包成员：{name}")
        digest = hashlib.sha256()
        size = 0
        tail = b""
        metadata = bytearray() if name in _METADATA else None
        with extracted, out.open("xb") if out else nullcontext() as dst:
            for chunk in iter(lambda: extracted.read(STREAM_CHUNK_BYTES), b""):
                digest.update(chunk)
                size += len(chunk)
                if source:
                    tree.update(chunk)
                if dst is not None:
                    dst.write(chunk)
                if metadata is not None:
                    metadata.extend(chunk)
                _scan_text_for_secrets(
                    (tail + chunk).decode("utf-8", errors="ignore"),
                    relpath_label=name,
                )
                tail = chunk[-_SECRET_SCAN_OVERLAP_BYTES:]
        if source:
            tree.update(b"\x00")
        if out is not None:
            out.chmod(0o755 if source and executable else 0o644)
        member_digests[name] = digest.hexdigest(), size
        if metadata is not None:
            small_meta_texts[name] = metadata.decode("utf-8")

    if "bundle-manifest.json" not in small_meta_texts:
        raise OfflineBundleError("离线包缺少 bundle-manifest.json")
    if "SHA256SUMS" not in small_meta_texts:
        raise OfflineBundleError("离线包缺少 SHA256SUMS 校验清单")

    try:
        manifest = json.loads(small_meta_texts["bundle-manifest.json"])
    except ValueError as exc:
        raise OfflineBundleError(f"无效的 bundle-manifest.json JSON：{exc}") from exc
    if not isinstance(manifest, dict) or manifest.get("schema_version") != 1:
        raise OfflineBundleError("无效的 bundle-manifest.json 格式")
    if manifest.get("contains_platform_secrets") is not False:
        raise OfflineBundleError("离线包清单必须声明 contains_platform_secrets=false")

    bundle_arch = manifest.get("target_arch")
    if bundle_arch not in {"amd64", "arm64"}:
        raise OfflineBundleError(f"离线包清单 target_arch 无效：{bundle_arch!r}")
    if expected_arch is not None and bundle_arch != expected_arch:
        raise OfflineBundleError(
            f"目标架构不匹配：离线包为 {bundle_arch}，目标机为 {expected_arch}"
        )

    execution_mode = manifest.get("execution_mode")
    if execution_mode not in {"container", "uv_venv"}:
        raise OfflineBundleError(f"离线包清单 execution_mode 无效：{execution_mode!r}")

    prereqs = manifest.get("runtime_prerequisites")
    if (
        not isinstance(prereqs, Mapping)
        or prereqs.get("target_arch") != bundle_arch
        or prereqs.get("execution_mode") != execution_mode
        or prereqs.get("network_access_required") is not False
    ):
        raise OfflineBundleError("离线包清单缺少有效的 runtime_prerequisites")

    restricted_weights = manifest.get("restricted_weights")
    if not isinstance(restricted_weights, list):
        raise OfflineBundleError("离线包清单缺少 restricted_weights 列表")
    complete_flag = manifest.get("complete")
    if not isinstance(complete_flag, bool):
        raise OfflineBundleError("离线包清单缺少布尔字段 complete")
    if restricted_weights and complete_flag is True:
        raise OfflineBundleError(
            "包含未随包分发的受限许可权重时，离线包严禁标记为完整包（complete=true）"
        )
    expected_status = "complete" if complete_flag else "incomplete_restricted_weights"
    if manifest.get("completeness_status") != expected_status:
        raise OfflineBundleError(
            "离线包清单 completeness_status 与 complete 标记不一致"
        )

    sha_map: dict[str, str] = {}
    for line in small_meta_texts["SHA256SUMS"].splitlines():
        cleaned = line.strip()
        if not cleaned:
            continue
        parts = cleaned.split(None, 1)
        if len(parts) != 2:
            raise OfflineBundleError(f"SHA256SUMS 格式无效：{line}")
        rel_key = validate_bundle_relpath(parts[1])
        digest_val = parts[0].strip().lower()
        if not _SHA256_HEX_RE.fullmatch(digest_val):
            raise OfflineBundleError(f"SHA256SUMS 摘要格式无效：{line}")
        if rel_key in sha_map:
            raise OfflineBundleError(f"SHA256SUMS 重复条目：{rel_key}")
        sha_map[rel_key] = digest_val

    if sha_map.get("bundle-manifest.json") != member_digests["bundle-manifest.json"][0]:
        raise OfflineBundleError(
            "离线包文件校验失败（疑似被篡改）：bundle-manifest.json"
        )

    included = manifest.get("included_files")
    if not isinstance(included, list) or not included:
        raise OfflineBundleError("离线包清单缺少 included_files")

    listed_paths: set[str] = set()
    for entry in included:
        if not isinstance(entry, Mapping):
            raise OfflineBundleError("离线包 included_files 条目格式无效")
        rel = validate_bundle_relpath(str(entry.get("path") or ""))
        expected_sha = str(entry.get("sha256") or "").strip().lower()
        expected_size = entry.get("size_bytes")
        lic = entry.get("license")
        if not _SHA256_HEX_RE.fullmatch(expected_sha):
            raise OfflineBundleError(f"离线包清单文件缺少合法 sha256：{rel}")
        if (
            isinstance(expected_size, bool)
            or not isinstance(expected_size, int)
            or expected_size < 0
        ):
            raise OfflineBundleError(f"离线包清单文件缺少合法 size_bytes：{rel}")
        if not isinstance(lic, str) or not lic.strip():
            raise OfflineBundleError(f"离线包清单文件缺少许可声明 license：{rel}")
        if rel not in member_digests:
            raise OfflineBundleError(f"离线包缺件：{rel}")
        actual_sha, actual_size = member_digests[rel]
        if (
            actual_sha != expected_sha
            or actual_size != expected_size
            or sha_map.get(rel) != actual_sha
        ):
            raise OfflineBundleError(f"离线包文件校验失败（疑似被篡改）：{rel}")
        if rel in listed_paths or rel in {"SHA256SUMS", "bundle-manifest.json"}:
            raise OfflineBundleError(f"离线包清单文件条目重复或保留：{rel}")
        listed_paths.add(rel)
    if set(sha_map) != listed_paths | {"bundle-manifest.json"}:
        raise OfflineBundleError("SHA256SUMS 与离线包清单不一致")

    extra_unlisted = (
        set(member_digests) - listed_paths - {"bundle-manifest.json", "SHA256SUMS"}
    )
    if extra_unlisted:
        raise OfflineBundleError(
            f"离线包存在未登记到清单的未知文件：{', '.join(sorted(extra_unlisted))}"
        )

    for required_common in ("start-offline.sh", "README-OFFLINE.md"):
        if required_common not in listed_paths:
            raise OfflineBundleError(f"离线包缺件：{required_common}")

    if execution_mode == "container":
        for required_container in ("image.tar", "docker-compose.yml"):
            if required_container not in listed_paths:
                raise OfflineBundleError(f"容器离线包缺件：{required_container}")
    else:
        _verify_uv_metadata(
            manifest, member_digests, small_meta_texts, tree.hexdigest()
        )

    for r_weight in restricted_weights:
        if not isinstance(r_weight, Mapping) or not r_weight.get("path"):
            continue
        r_rel = validate_bundle_relpath(str(r_weight["path"]))
        for bad_candidate in (
            r_rel,
            f"data/{r_rel}",
            f"package/{r_rel}",
            f"package/data/{r_rel}",
        ):
            if bad_candidate in listed_paths:
                raise OfflineBundleError(
                    f"受限许可权重严禁包含在离线包内：{bad_candidate}"
                )

    for declared_weight in manifest.get("redistributable_weights") or []:
        if not isinstance(declared_weight, Mapping):
            continue
        raw_w_rel = declared_weight.get("path")
        target_rel = validate_bundle_relpath(
            str(declared_weight.get("target_path") or f"data/{raw_w_rel or ''}")
        )
        if target_rel not in listed_paths:
            raise OfflineBundleError(f"离线包缺少声明的可分发权重文件：{target_rel}")
        digest, size = member_digests[target_rel]
        if (
            declared_weight.get("redistributable") is not True
            or declared_weight.get("sha256") not in (None, digest)
            or declared_weight.get("size_bytes") not in (None, size)
        ):
            raise OfflineBundleError(f"离线权重授权或内容不符：{target_rel}")
        if isinstance(raw_w_rel, str) and raw_w_rel.strip():
            clean_w_rel = validate_bundle_relpath(raw_w_rel)
            for dup_candidate in (
                f"package/{clean_w_rel}",
                f"package/data/{clean_w_rel}",
            ):
                if dup_candidate in listed_paths:
                    raise OfflineBundleError(
                        f"离线包权重文件重复打包在 package/ 下：{dup_candidate}"
                    )

    return manifest


def verify_uv_weight_policy(
    manifest: Mapping[str, Any], declared: Iterable[Mapping[str, Any]]
) -> None:
    by_path = {}
    for key, allowed in (
        ("redistributable_weights", True),
        ("restricted_weights", False),
    ):
        items = manifest.get(key, [])
        if not isinstance(items, list):
            raise OfflineBundleError(f"离线包权重列表无效：{key}")
        for item in items:
            if not isinstance(item, dict) or item.get("redistributable") is not allowed:
                raise OfflineBundleError(f"离线包权重授权与分组不符：{key}")
            path = validate_bundle_relpath(item.get("path"))
            if path in by_path or item.get("target_path") != f"data/{path}":
                raise OfflineBundleError(f"离线包权重路径重复或不匹配：{path}")
            by_path[path] = item
    for spec in declared:
        if not isinstance(spec, Mapping):
            raise OfflineBundleError("离线源码权重声明无效")
        path = validate_bundle_relpath(
            spec.get("path") or spec.get("filename") or spec.get("id")
        )
        item = by_path.get(path)
        license_name = spec.get("license") or "Apache-2.0"
        if isinstance(license_name, Mapping):
            license_name = (
                license_name.get("identifier")
                or license_name.get("status")
                or "unverified"
            )
        allowed = spec.get(
            "redistributable",
            str(license_name).lower()
            not in {"restricted", "unverified", "proprietary"},
        )
        if (
            item is None
            or item.get("license") != license_name
            or item.get("redistributable") is not allowed
            or item.get("auth_scope") != spec.get("auth_scope")
            or item.get("sha256")
            != str(spec.get("sha256")).lower().removeprefix("sha256:")
            or (
                spec.get("size_bytes") is not None
                and item.get("size_bytes") != spec["size_bytes"]
            )
        ):
            raise OfflineBundleError(f"离线权重与源码清单授权或内容不符：{path}")


def _verify_uv_metadata(
    manifest: dict[str, Any],
    files: dict[str, tuple[str, int]],
    texts: dict[str, str],
    tree: str,
) -> None:
    for path in (
        "package/manifest.json",
        "package/pyproject.toml",
        "package/uv.lock",
        "wheels/metadata.json",
        "runtime/_plugin_uv_source.py",
    ):
        if path not in files:
            raise OfflineBundleError(f"uv_venv 离线包缺件：{path}")
    if manifest.get("source_tree_sha256") != tree:
        raise OfflineBundleError("离线源码快照摘要不匹配：source_tree_sha256")
    origin = manifest.get("source_origin")
    if not isinstance(origin, dict) or set(origin) not in (
        {"local_source"},
        {"git_source"},
    ):
        raise OfflineBundleError("离线包缺少固定的源码来源")
    if "local_source" in origin:
        local = origin["local_source"]
        if (
            not isinstance(local, dict)
            or not local.get("path")
            or local.get("source_tree_sha256") != tree
        ):
            raise OfflineBundleError("离线包本地来源与源码快照摘要不匹配")
    else:
        git = origin["git_source"]
        if (
            not isinstance(git, dict)
            or not all(git.get(field) for field in ("repo", "ref", "subdir"))
            or not re.fullmatch(r"[0-9a-f]{40}", str(git.get("commit_sha")))
        ):
            raise OfflineBundleError("离线包 Git 来源未固定完整提交")
    if (
        manifest.get("uv_lockfile") != "package/uv.lock"
        or manifest.get("uv_lockfile_sha256") != files["package/uv.lock"][0]
    ):
        raise OfflineBundleError("离线源码锁文件摘要不匹配：uv.lock")
    source = json.loads(texts["package/manifest.json"])
    wheels = json.loads(texts["wheels/metadata.json"])
    if not isinstance(source, dict) or not isinstance(wheels, dict):
        raise OfflineBundleError("离线源码或依赖元数据格式无效")
    if (
        source.get("manifest_schema") != "yoao-extension-manifest/v1"
        or not source.get("plugin_id")
        or not source.get("version")
        or source["plugin_id"] != manifest.get("plugin_id")
        or source["version"] != manifest.get("plugin_version")
    ):
        raise OfflineBundleError("离线源码插件身份或版本不匹配")
    prereqs = manifest["runtime_prerequisites"]
    if (
        manifest.get("target_os") != "linux"
        or prereqs.get("os") != "linux"
        or manifest.get("device") not in ("cpu", "cuda")
        or prereqs.get("device") != manifest["device"]
    ):
        raise OfflineBundleError("离线源码运行目标不匹配")
    extension = source.get("extension")
    targets = extension.get("runtime_targets") if isinstance(extension, dict) else None
    matches = [
        item
        for item in (targets or [])
        if isinstance(item, dict)
        and item.get("execution_mode") == "uv_venv"
        and item.get("os", "linux") == manifest["target_os"]
        and item.get("arch") == manifest["target_arch"]
        and item.get("device") == manifest["device"]
    ]
    if len(matches) != 1:
        raise OfflineBundleError("离线源码清单未唯一声明选定的 runtime_targets 目标")
    target = matches[0]
    plan = target.get("weight_plan") or extension.get("weight_plan")
    if plan is not None:
        if not isinstance(plan, dict) or not isinstance(plan.get("weights"), list):
            raise OfflineBundleError("离线源码权重计划无效")
        declared = plan["weights"]
    else:
        assets = source.get("assets") or {}
        declared = (
            source.get("weights")
            or extension.get("weights")
            or assets.get("weights")
            or assets.get("files")
            or []
        )
    verify_uv_weight_policy(manifest, declared)
    restricted = {
        item["sha256"] for item in manifest["restricted_weights"] if item.get("sha256")
    }
    if any(digest in restricted for digest, _ in files.values()):
        raise OfflineBundleError("受限许可权重严禁包含在离线包内")
    if (
        not target.get("entrypoint")
        or target["entrypoint"] != manifest.get("uv_entrypoint")
        or target.get("extras", []) != manifest.get("selected_extras")
        or target.get("system_dependencies", []) != manifest.get("system_dependencies")
    ):
        raise OfflineBundleError("离线源码运行入口、extras 或系统依赖不匹配")
    if not manifest.get("python_requirement") or not re.fullmatch(
        r"3\.\d+\.\d+", str(manifest.get("target_python_version"))
    ):
        raise OfflineBundleError("离线包缺少有效的目标 Python 版本")
    for key in (
        "target_os",
        "target_arch",
        "device",
        "target_python_version",
        "selected_extras",
        "uv_lockfile_sha256",
        "source_tree_sha256",
    ):
        if wheels.get(key) != manifest[key]:
            raise OfflineBundleError(f"离线依赖与运行目标不匹配：{key}")
    actual_wheels = {
        rel.removeprefix("wheels/"): info[0]
        for rel, info in files.items()
        if rel.startswith("wheels/") and rel != "wheels/metadata.json"
    }
    if actual_wheels != wheels.get("wheels") or any(
        "/" in name or not name.endswith(".whl") for name in actual_wheels
    ):
        raise OfflineBundleError("离线 wheelhouse 文件或摘要不匹配")


_ARCHIVE_ERRORS = (
    OSError,
    EOFError,
    tarfile.TarError,
    UnicodeError,
    json.JSONDecodeError,
    zlib.error,
    TypeError,
)


def verify_offline_bundle_tar_gz_path(
    archive_path: Path,
    *,
    expected_arch: str | None = None,
) -> dict[str, Any]:
    try:
        return _read_bundle(archive_path, expected_arch=expected_arch)[0]
    except _ARCHIVE_ERRORS as exc:
        raise OfflineBundleError(f"读取离线包失败：{exc}") from exc


def extract_offline_uv_source(
    archive_path: Path,
    dest_dir: Path,
    *,
    target: Mapping[str, Any] | None,
    expected_archive_sha256: str | None = None,
) -> dict[str, Any]:
    """Stage a single pass over the exact archive bytes and publish only verified files."""
    dest = dest_dir.absolute()
    if dest.is_symlink() or (
        dest.exists() and (not dest.is_dir() or any(dest.iterdir()))
    ):
        raise OfflineBundleError("离线包必须解压至全新私有目录")
    dest.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".uv-import-", dir=dest.parent))
    try:
        manifest, digest = _read_bundle(archive_path, dest=staging)
        if expected_archive_sha256 is not None and digest != expected_archive_sha256:
            raise OfflineBundleError("离线包归档摘要不匹配：offline_bundle_sha256")
        if manifest["execution_mode"] != "uv_venv":
            raise OfflineBundleError("仅 uv_venv 离线包支持导入为 local_source")
        if target is not None:
            if (
                target.get("execution_mode") not in (None, "uv_venv")
                or target["os"] != manifest["target_os"]
                or target["arch"] != manifest["target_arch"]
                or target["device"] != manifest["device"]
            ):
                raise OfflineBundleError("离线包与请求的操作系统、架构或设备不匹配")
            python = target.get("python_version")
            if python and not (manifest["target_python_version"] + ".").startswith(
                python + "."
            ):
                raise OfflineBundleError("离线包与目标 Python 版本不匹配")
        os.replace(staging, dest)
    except _ARCHIVE_ERRORS as exc:
        raise OfflineBundleError(f"读取离线包失败：{exc}") from exc
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    tree = manifest["source_tree_sha256"]
    return {
        "local_source": {
            "path": str(dest / "package"),
            "source_tree_sha256": tree,
            "offline_bundle_sha256": digest,
        },
        "source_tree_sha256": tree,
        "offline_bundle_sha256": digest,
        "wheels_dir": str(dest / "wheels"),
        "plugin_id": manifest["plugin_id"],
        "plugin_version": manifest["plugin_version"],
        "lockfile_sha256": manifest["uv_lockfile_sha256"],
        "selected_extras": manifest["selected_extras"],
        "python_requirement": manifest["python_requirement"],
        "target_python_version": manifest["target_python_version"],
        "system_dependencies": manifest["system_dependencies"],
        "offline": True,
        "manifest": manifest,
    }


def verify_and_extract_offline_uv_source_bundle(
    archive_path: Path,
    dest_dir: Path,
    *,
    target: TargetMachineSpec | None = None,
    expected_archive_sha256: str | None = None,
) -> dict[str, Any]:
    """Verify the archive and re-project its source with the SDK before deployment."""
    from yoao._plugin_uv import (
        UvPluginError,
        compute_source_tree_sha256,
        validate_uv_package_source,
    )
    from yoao.plugin_artifact_cache import TargetMachineSpec, UnsupportedTargetError

    result = extract_offline_uv_source(
        archive_path,
        dest_dir,
        target=target.to_dict() if target is not None else None,
        expected_archive_sha256=expected_archive_sha256,
    )
    manifest = result["manifest"]
    source = Path(result["local_source"]["path"])
    try:
        validated = validate_uv_package_source(
            source,
            source_tier="manual",
            allow_authorized_third_party=True,
            allowed_roots=[source.parent],
            target=TargetMachineSpec(
                os=manifest["target_os"],
                arch=manifest["target_arch"],
                device=manifest["device"],
                execution_mode="uv_venv",
                python_version=manifest["target_python_version"],
            ),
        )
        if (
            compute_source_tree_sha256(source) != result["source_tree_sha256"]
            or validated.lockfile_sha256 != result["lockfile_sha256"]
            or validated.python_requirement != result["python_requirement"]
            or list(validated.selected_extras) != result["selected_extras"]
            or list(validated.system_dependencies) != result["system_dependencies"]
            or list(validated.manifest.entrypoint or []) != manifest["uv_entrypoint"]
        ):
            raise OfflineBundleError("离线源码快照或目标运行条件与清单不匹配")
    except (OSError, ValueError, UvPluginError, UnsupportedTargetError) as exc:
        shutil.rmtree(dest_dir, ignore_errors=True)
        raise OfflineBundleError(str(exc)) from exc
    return result
