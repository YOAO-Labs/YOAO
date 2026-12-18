"""Shared manual install command generator and verifiable offline bundle builder."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import hashlib
import io
import json
from pathlib import PurePosixPath
import re
import shlex
import tarfile
from typing import Any, Literal

TargetArch = Literal["amd64", "arm64"]
InstallDevice = Literal["cpu", "cuda"]

_PLUGIN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
_IMAGE_REF_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{1,511}$")
_ARCH_UNAME_MAP: dict[TargetArch, tuple[str, ...]] = {
    "amd64": ("x86_64", "amd64"),
    "arm64": ("aarch64", "arm64"),
}
_FORBIDDEN_SECRET_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"PLUGIN_DEPLOYER_RUNNER_TOKEN\s*=\s*\S+"),
    re.compile(r"SECRET_KEY\s*=\s*\S+"),
    re.compile(r"DATABASE_URL\s*=\s*postgresql"),
    re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]{16,}"),
)


class OfflineBundleError(ValueError):
    pass


@dataclass(frozen=True)
class BundleWeightSpec:
    path: str
    sha256: str | None = None
    license: str = "Apache-2.0"
    redistributable: bool = True
    preparation_hint: str | None = None
    content: bytes | None = None


def validate_bundle_relpath(raw: str) -> str:
    cleaned = raw.strip()
    if not cleaned or "\x00" in cleaned or "\\" in cleaned:
        raise OfflineBundleError(f"非法离线包路径：{raw!r}")
    if cleaned.startswith("/") or cleaned.startswith("~"):
        raise OfflineBundleError(f"离线包路径禁止使用绝对路径：{raw!r}")
    posix = PurePosixPath(cleaned)
    if posix.is_absolute() or any(part in {"..", "", "."} for part in posix.parts):
        raise OfflineBundleError(f"离线包路径包含路径穿越片段：{raw!r}")
    return posix.as_posix()


def _validate_plugin_id(plugin_id: str) -> str:
    cleaned = plugin_id.strip().lower()
    if not _PLUGIN_ID_RE.fullmatch(cleaned):
        raise OfflineBundleError(f"无效的插件标识：{plugin_id!r}")
    return cleaned


def _validate_image_ref(image_ref: str) -> str:
    cleaned = image_ref.strip()
    if (
        not cleaned
        or not _IMAGE_REF_RE.fullmatch(cleaned)
        or any(ch in cleaned for ch in ("\n", "\r", "\x00", ";", "|", "&", "$", "`"))
    ):
        raise OfflineBundleError(f"无效的容器镜像引用：{image_ref!r}")
    return cleaned


def build_manual_install_plan(
    *,
    plugin_id: str,
    image_ref: str | None,
    device: InstallDevice = "cpu",
    target_arch: TargetArch = "amd64",
    host_port: int = 8005,
    container_port: int = 8000,
    uv_package_dir: str | None = None,
    weights: Sequence[BundleWeightSpec] = (),
) -> dict[str, Any]:
    safe_id = _validate_plugin_id(plugin_id)
    if device not in {"cpu", "cuda"}:
        raise OfflineBundleError(f"不支持的设备类型：{device!r}")
    if target_arch not in {"amd64", "arm64"}:
        raise OfflineBundleError(f"不支持的目标架构：{target_arch!r}")
    if not isinstance(host_port, int) or not (1 <= host_port <= 65535):
        raise OfflineBundleError("host_port 必须为 1..65535 的整数")
    if not isinstance(container_port, int) or not (1 <= container_port <= 65535):
        raise OfflineBundleError("container_port 必须为 1..65535 的整数")

    resolved_image = (
        _validate_image_ref(image_ref)
        if image_ref and image_ref.strip()
        else f"ghcr.io/yoao-labs/{safe_id}:{device}-{target_arch}"
    )

    container_name = f"yoao-manual-{safe_id.replace('.', '-')}"
    docker_parts = [
        "docker",
        "run",
        "-d",
        "--name",
        container_name,
        "--restart",
        "unless-stopped",
        "--platform",
        f"linux/{target_arch}",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "-p",
        f"{host_port}:{container_port}",
        "-e",
        "YOAO_PLUGIN_DATA_DIR=/var/lib/yoao-plugin",
        "-v",
        "./data:/var/lib/yoao-plugin",
    ]
    if device == "cuda":
        docker_parts.extend(["--gpus", "all"])
    docker_parts.append(resolved_image)
    docker_command = " ".join(shlex.quote(part) for part in docker_parts)

    gpu_block = ""
    if device == "cuda":
        gpu_block = (
            "    deploy:\n"
            "      resources:\n"
            "        reservations:\n"
            "          devices:\n"
            "            - driver: nvidia\n"
            "              count: 1\n"
            "              capabilities: [gpu]\n"
        )
    compose_yaml = (
        "services:\n"
        f"  {container_name}:\n"
        f"    image: {resolved_image}\n"
        f"    platform: linux/{target_arch}\n"
        "    restart: unless-stopped\n"
        "    cap_drop:\n"
        "      - ALL\n"
        "    security_opt:\n"
        "      - no-new-privileges:true\n"
        "    ports:\n"
        f'      - "{host_port}:{container_port}"\n'
        "    environment:\n"
        "      YOAO_PLUGIN_DATA_DIR: /var/lib/yoao-plugin\n"
        "    volumes:\n"
        "      - ./data:/var/lib/yoao-plugin\n"
        f"{gpu_block}"
    )

    pkg_dir_label = (
        validate_bundle_relpath(uv_package_dir)
        if uv_package_dir and uv_package_dir.strip()
        else f"plugins/{safe_id}"
    )
    cuda_prefix = "" if device == "cuda" else "CUDA_VISIBLE_DEVICES='' "
    uv_command = (
        f"cd {shlex.quote(pkg_dir_label)} && "
        "uv venv .venv && "
        "uv sync --frozen --no-dev && "
        f"{cuda_prefix}YOAO_PLUGIN_PORT={host_port} "
        f".venv/bin/python -m server --host 0.0.0.0 --port {host_port}"
    )

    restricted_weights: list[dict[str, Any]] = []
    redistributable_weights: list[dict[str, Any]] = []
    for weight in weights:
        rel = validate_bundle_relpath(weight.path)
        item = {
            "path": rel,
            "sha256": weight.sha256,
            "license": weight.license,
            "redistributable": weight.redistributable,
            "preparation_hint": weight.preparation_hint
            or (
                None
                if weight.redistributable
                else "该权重文件受许可协议限制不可再分发，请在目标机按上游许可自行下载后放入 data/ 目录。"
            ),
        }
        if weight.redistributable:
            redistributable_weights.append(item)
        else:
            restricted_weights.append(item)

    return {
        "plugin_id": safe_id,
        "resolved_image": resolved_image,
        "device": device,
        "target_arch": target_arch,
        "host_port": host_port,
        "container_port": container_port,
        "docker_command": docker_command,
        "compose_yaml": compose_yaml,
        "uv_command": uv_command,
        "redistributable_weights": redistributable_weights,
        "restricted_weights": restricted_weights,
        "contains_platform_secrets": False,
        "next_step_hint": (
            f"在目标机启动服务后，回到 YOAO「连接已有服务」直接填写 <目标机IP>:{host_port} 即可完成接入与预标注。"
        ),
    }


def _add_tar_bytes(
    tar: tarfile.TarFile, relpath: str, payload: bytes, mode: int = 0o644
) -> None:
    safe_path = validate_bundle_relpath(relpath)
    info = tarfile.TarInfo(name=safe_path)
    info.size = len(payload)
    info.mode = mode
    info.mtime = 0
    info.uid = 0
    info.gid = 0
    info.uname = ""
    info.gname = ""
    tar.addfile(info, io.BytesIO(payload))


def build_offline_bundle_tar_gz(
    *,
    plugin_id: str,
    image_ref: str | None,
    device: InstallDevice = "cpu",
    target_arch: TargetArch = "amd64",
    host_port: int = 8005,
    container_port: int = 8000,
    uv_package_dir: str | None = None,
    weights: Sequence[BundleWeightSpec] = (),
    acknowledge_restricted_weights: bool = False,
    extra_files: Mapping[str, bytes] | None = None,
) -> tuple[bytes, dict[str, Any]]:
    plan = build_manual_install_plan(
        plugin_id=plugin_id,
        image_ref=image_ref,
        device=device,
        target_arch=target_arch,
        host_port=host_port,
        container_port=container_port,
        uv_package_dir=uv_package_dir,
        weights=weights,
    )
    if plan["restricted_weights"] and not acknowledge_restricted_weights:
        names = ", ".join(item["path"] for item in plan["restricted_weights"])
        raise OfflineBundleError(
            f"离线包包含受许可限制不可再分发的权重（{names}），请确认将另行准备后再导出"
        )

    files_to_pack: dict[str, tuple[bytes, int]] = {}
    compose_bytes = plan["compose_yaml"].encode("utf-8")
    files_to_pack["docker-compose.yml"] = (compose_bytes, 0o644)

    expected_unames = " ".join(_ARCH_UNAME_MAP[target_arch])
    start_script = (
        "#!/usr/bin/env bash\n"
        "set -euo pipefail\n"
        'HOST_ARCH="$(uname -m)"\n'
        f'EXPECTED_ARCHES="{expected_unames}"\n'
        'case " $EXPECTED_ARCHES " in\n'
        '  *" $HOST_ARCH "*) ;;\n'
        f'  *) echo "架构不匹配：离线包目标架构为 {target_arch}（{expected_unames}），当前主机为 $HOST_ARCH" >&2; exit 1 ;;\n'
        "esac\n"
        "sha256sum -c SHA256SUMS\n"
        'if [ -f "image.tar" ]; then\n'
        "  docker load -i image.tar\n"
        "fi\n"
        "docker compose --file docker-compose.yml up -d --no-build --pull never\n"
        f'echo "插件服务已离线启动。请回到 YOAO 填写 <本机IP>:{host_port} 完成连接。"\n'
    ).encode("utf-8")
    files_to_pack["start-offline.sh"] = (start_script, 0o755)

    restricted_section = ""
    if plan["restricted_weights"]:
        lines = [
            f"- `{w['path']}`（许可：{w['license']}）：{w['preparation_hint']}"
            for w in plan["restricted_weights"]
        ]
        restricted_section = "\n## 需另行准备的受限权重\n\n" + "\n".join(lines) + "\n"

    readme_md = (
        f"# YOAO 离线插件交付包：{plan['plugin_id']}\n\n"
        f"- 目标架构：`{target_arch}`\n"
        f"- 目标设备：`{device}`\n"
        f"- 镜像引用：`{plan['resolved_image']}`\n"
        f"- 默认监听端口：`{host_port}`\n"
        "- 不包含任何平台密钥或访问令牌。\n\n"
        "## 启动步骤\n\n"
        "1. 使用 SCP 或移动介质将本压缩包传输到目标机并解压。\n"
        "2. 执行 `bash start-offline.sh`（脚本会自动校验 CPU 架构与全部文件 SHA-256，并在无外网环境下启动）。\n"
        f"3. 回到 YOAO 界面选择「连接已有服务」，直接填写 `<目标机IP>:{host_port}`。\n"
        f"{restricted_section}\n"
        "## 等价 Docker 命令\n\n"
        f"```bash\n{plan['docker_command']}\n```\n\n"
        "## 等价独立 uv 命令\n\n"
        f"```bash\n{plan['uv_command']}\n```\n"
    ).encode("utf-8")
    files_to_pack["README-OFFLINE.md"] = (readme_md, 0o644)

    for weight in weights:
        if not weight.redistributable:
            continue
        if weight.content is None:
            continue
        rel = validate_bundle_relpath(f"data/{validate_bundle_relpath(weight.path)}")
        actual_sha = hashlib.sha256(weight.content).hexdigest()
        if weight.sha256 and actual_sha != weight.sha256.lower():
            raise OfflineBundleError(f"权重文件 {weight.path} 校验和不匹配，已阻止打包")
        files_to_pack[rel] = (weight.content, 0o644)

    if extra_files:
        for raw_rel, content in extra_files.items():
            rel = validate_bundle_relpath(raw_rel)
            if rel in {"bundle-manifest.json", "SHA256SUMS"}:
                raise OfflineBundleError(f"禁止覆盖保留清单文件：{rel}")
            files_to_pack[rel] = (content, 0o644)

    for rel, (content, _mode) in files_to_pack.items():
        text_preview = content.decode("utf-8", errors="ignore")
        for pat in _FORBIDDEN_SECRET_PATTERNS:
            if pat.search(text_preview):
                raise OfflineBundleError(
                    f"检测到离线包文件 {rel} 包含敏感平台密钥，已拒绝导出"
                )

    included_files: list[dict[str, Any]] = []
    sha_lines: list[str] = []
    for rel in sorted(files_to_pack):
        content, _mode = files_to_pack[rel]
        digest = hashlib.sha256(content).hexdigest()
        included_files.append(
            {"path": rel, "sha256": digest, "size_bytes": len(content)}
        )
        sha_lines.append(f"{digest}  {rel}")

    manifest_doc = {
        "schema_version": 1,
        "plugin_id": plan["plugin_id"],
        "target_arch": target_arch,
        "device": device,
        "resolved_image": plan["resolved_image"],
        "host_port": host_port,
        "container_port": container_port,
        "contains_platform_secrets": False,
        "included_files": included_files,
        "restricted_weights": plan["restricted_weights"],
    }
    manifest_bytes = (
        json.dumps(manifest_doc, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    ).encode("utf-8")
    sha_bytes = ("\n".join(sha_lines) + "\n").encode("utf-8")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        _add_tar_bytes(tar, "bundle-manifest.json", manifest_bytes, 0o644)
        _add_tar_bytes(tar, "SHA256SUMS", sha_bytes, 0o644)
        for rel in sorted(files_to_pack):
            content, mode = files_to_pack[rel]
            _add_tar_bytes(tar, rel, content, mode)

    return buf.getvalue(), manifest_doc


def verify_offline_bundle_tar_gz(
    archive_bytes: bytes,
    *,
    expected_arch: TargetArch | None = None,
) -> dict[str, Any]:
    members_data: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:gz") as tar:
        for member in tar.getmembers():
            if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                raise OfflineBundleError(
                    f"离线包禁止包含符号链接或特殊设备节点：{member.name}"
                )
            if not member.isfile():
                continue
            safe_name = validate_bundle_relpath(member.name)
            extracted = tar.extractfile(member)
            if extracted is None:
                raise OfflineBundleError(f"无法读取离线包成员：{safe_name}")
            raw = extracted.read()
            text_preview = raw.decode("utf-8", errors="ignore")
            for pat in _FORBIDDEN_SECRET_PATTERNS:
                if pat.search(text_preview):
                    raise OfflineBundleError(
                        f"离线包文件 {safe_name} 包含未允许的密钥内容"
                    )
            members_data[safe_name] = raw

    if "bundle-manifest.json" not in members_data:
        raise OfflineBundleError("离线包缺少 bundle-manifest.json")
    if "SHA256SUMS" not in members_data:
        raise OfflineBundleError("离线包缺少 SHA256SUMS 校验清单")

    manifest = json.loads(members_data["bundle-manifest.json"].decode("utf-8"))
    if not isinstance(manifest, dict) or manifest.get("schema_version") != 1:
        raise OfflineBundleError("无效的 bundle-manifest.json 格式")
    bundle_arch = manifest.get("target_arch")
    if expected_arch is not None and bundle_arch != expected_arch:
        raise OfflineBundleError(
            f"目标架构不匹配：离线包为 {bundle_arch}，目标机为 {expected_arch}"
        )

    sha_map: dict[str, str] = {}
    for line in members_data["SHA256SUMS"].decode("utf-8").splitlines():
        cleaned = line.strip()
        if not cleaned:
            continue
        parts = cleaned.split(None, 1)
        if len(parts) != 2:
            raise OfflineBundleError(f"SHA256SUMS 格式无效：{line}")
        sha_map[validate_bundle_relpath(parts[1])] = parts[0].lower()

    included = manifest.get("included_files")
    if not isinstance(included, list) or not included:
        raise OfflineBundleError("离线包清单缺少 included_files")

    for entry in included:
        rel = validate_bundle_relpath(str(entry.get("path") or ""))
        expected_sha = str(entry.get("sha256") or "").lower()
        if rel not in members_data:
            raise OfflineBundleError(f"离线包缺件：{rel}")
        actual_sha = hashlib.sha256(members_data[rel]).hexdigest()
        if actual_sha != expected_sha or sha_map.get(rel) != actual_sha:
            raise OfflineBundleError(f"离线包文件校验失败（疑似被篡改）：{rel}")

    return manifest
