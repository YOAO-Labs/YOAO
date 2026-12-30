"""Select installation artifacts and freeze update candidates at check time."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from yoao.plugin_artifact_cache import TargetMachineSpec

from app.services import plugin_catalog_sync as catalogs
from app.services import plugin_image_resolver as images
from app.services.plugin_image_resolver import (
    ImageResolveError,
    TargetUnsupportedImageError,
)


def _entry(catalog: catalogs.RemotePluginCatalogResponse, plugin_id: str):
    matches = [
        item
        for item in catalog.items
        if item.extension_point == "inference"
        and item.source_tier == "official"
        and plugin_id.lower()
        in {
            item.catalog_id.lower(),
            *(alias.lower() for alias in item.match_plugin_ids),
        }
    ]
    if len(matches) > 1:
        raise ImageResolveError(f"官方目录存在多个匹配 {plugin_id} 的条目。")
    return matches[0] if matches else None


def _target(facts: Mapping[str, Any], device: str, mode: str) -> TargetMachineSpec:
    if not facts.get("host_os") or not facts.get("host_arch"):
        raise TargetUnsupportedImageError(
            "尚未收到目标机系统和架构，请先刷新部署节点信息。"
        )
    return TargetMachineSpec(
        os=facts["host_os"],
        arch=facts["host_arch"],
        device=device,
        python_version=None if mode == "uv_venv" else facts.get("python_version"),
        execution_mode=mode,
    ).normalized()


def _image_refs(entry: catalogs.RemoteCatalogPluginItemOut) -> set[str]:
    refs = {target.artifact for target in entry.target_artifacts if target.artifact}
    if entry.artifact:
        refs.add(entry.artifact)
    return refs


def _reject_other_plugin(
    catalog: catalogs.RemotePluginCatalogResponse,
    entry: catalogs.RemoteCatalogPluginItemOut | None,
    image: str,
) -> None:
    for other in catalog.items:
        if other is entry or other.extension_point != "inference":
            continue
        for ref in _image_refs(other):
            if ref == image or (
                "@sha256:" in ref and image.endswith("@" + ref.split("@", 1)[1])
            ):
                raise ImageResolveError(
                    f"该镜像属于官方插件 {other.catalog_id}，与所选插件不匹配。"
                )


def _matches_catalog_source(
    catalog: catalogs.RemotePluginCatalogResponse,
    entry: catalogs.RemoteCatalogPluginItemOut | None,
    source: Mapping[str, Any],
) -> bool:
    return bool(
        entry
        and source["repo"]
        in {catalog.source_repo, f"https://github.com/{catalog.source_repo}"}
        and source["ref"] == catalog.ref
        and source["subdir"] == entry.repo_path
        and source["commit_sha"] == entry.commit_sha
    )


async def bind_install_source(
    payload: dict[str, Any], *, mode: str, ssh: bool, node: Mapping[str, Any]
) -> None:
    catalog_id = str(payload.get("catalog_id") or "").strip()
    has_cuda_binding = any(
        payload.get(key) for key in ("gpu_resource_id", "physical_gpu_uuid", "gpu_uuid")
    )
    raw_device = str(payload.get("device") or "").strip().lower()
    if raw_device == "mps":
        if has_cuda_binding:
            raise ImageResolveError("MPS 部署不能绑定 CUDA GPU 资源或物理 UUID。")
        if mode == "container":
            raise ImageResolveError(
                "容器模式不支持 Apple Silicon MPS，请使用 uv_venv 模式。"
            )
        device = "mps"
    elif raw_device == "cpu":
        if has_cuda_binding:
            raise ImageResolveError("CPU 部署不能绑定 CUDA GPU 资源或物理 UUID。")
        device = "cpu"
    elif raw_device == "cuda" or has_cuda_binding:
        device = "cuda"
    else:
        device = "cpu"
    payload["catalog_verified_official"] = False
    payload["source_tier"] = "third_party"
    image = str(payload.get("image") or "").strip()
    git_source = payload.get("git_source")
    local_source = payload.get("local_source")
    if mode == "uv_venv":
        if image or (git_source and local_source):
            raise ImageResolveError("只能选择一种插件源码来源。")
        if not (git_source or local_source or catalog_id):
            raise ImageResolveError("请选择官方目录插件、Git 源码或受控源码目录。")
    elif git_source or local_source:
        raise ImageResolveError("容器部署不能指定源码快照。")

    catalog = catalogs.get_cached_official_plugin_catalog()
    entry = _entry(catalog, catalog_id) if catalog_id else None
    if mode == "uv_venv":
        if not local_source and not git_source and entry is None:
            raise ImageResolveError("官方目录没有该插件的可验证源码条目。")
        if local_source or (
            git_source and not _matches_catalog_source(catalog, entry, git_source)
        ):
            if not payload.get("approved_source_snapshot"):
                raise ImageResolveError("非官方源码快照需要管理员明确授权。")
            if not catalog_id:
                raise ImageResolveError("请先检查源码快照并提交清单中的插件 ID。")
            payload["manual_catalog_id"] = payload.pop("catalog_id")
            payload["catalog_expected_identity"] = {
                "expected_plugin_ids": sorted(
                    {entry.catalog_id, *entry.match_plugin_ids}
                )
                if entry
                else [catalog_id],
                "expected_target_device": device,
                "expected_execution_mode": mode,
            }
            return
    else:
        refs = _image_refs(entry) if entry else ()
        if not ssh and image and "@sha256:" not in image and image not in refs:
            resolved = await images.resolve_oci_image_reference(
                image,
                allowed_image_hosts=node["allowed_image_hosts"],
                cached_images=node.get("catalog_images", ()),
                target_os=node.get("host_os") or "linux",
                target_arch=node.get("host_arch"),
                target_device=device,
            )
            image = payload["image"] = resolved["resolved_image"]
        if catalog_id:
            _reject_other_plugin(catalog, entry, image)
        if entry is None:
            return
        if image not in refs:
            repository, separator, _ = image.partition("@")
            prefixes = (repository + ":", repository + "@")
            if not separator or not any(ref.startswith(prefixes) for ref in refs):
                return

    assert entry is not None
    if ssh:
        identities = await images.resolve_ssh_install_candidates(
            catalog=catalog,
            entry=entry,
            device=device,
            execution_mode=mode,
            allowed_image_hosts=node["allowed_image_hosts"],
        )
    else:
        identities = [
            await images.resolve_official_candidate(
                catalog=catalog,
                entry=entry,
                target=_target(node, device, mode),
                allowed_image_hosts=node["allowed_image_hosts"],
                cached_images=node.get("catalog_images", ()),
            )
        ]
    if mode == "container":
        chosen = next(
            (
                proof
                for proof in identities
                if image in {proof["expected_image"], proof["image_ref"]}
            ),
            None,
        )
        if not chosen:
            raise ImageResolveError("镜像与目标机对应的官方目录制品不一致。")
        payload["image"] = chosen["expected_image"]
    else:
        chosen = identities[0]
        payload["git_source"] = chosen["expected_git_source"]
    payload["catalog_verified_official"] = True
    payload["source_tier"] = "official"
    if len(identities) == 1:
        payload["catalog_expected_identity"] = chosen
    else:
        payload["catalog_expected_identities"] = identities


async def check_update_candidate(
    *,
    catalog: catalogs.RemotePluginCatalogResponse,
    catalog_error: str | None,
    plugin_id: str,
    mode: str,
    device: str,
    node: Mapping[str, Any] | None,
    ssh_facts: Mapping[str, Any] | None,
    tracked_ref: str | None,
    checked_at: str,
    tracked_source: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    fields: dict[str, Any] = {
        "last_checked_at": checked_at,
        "last_check_error": catalog_error,
        "tracked_image_ref": tracked_ref,
        "offline": bool(catalog_error),
        "target_supported": True,
        "target_unsupported_reason": None,
        "supported_targets": [],
    }
    if catalog_error:
        return fields
    try:
        entry = _entry(catalog, plugin_id)
        if mode == "direct":
            if entry:
                fields["upstream_version"] = entry.version
        else:
            if not node:
                raise ImageResolveError("纳管该实例的部署节点当前离线。")
            target = _target(ssh_facts if ssh_facts is not None else node, device, mode)
            hosts = node["allowed_image_hosts"]
            cached = node.get("catalog_images", ()) if ssh_facts is None else ()
            if (
                mode == "container"
                and tracked_ref
                and (not entry or tracked_ref not in _image_refs(entry))
            ):
                resolved = await images.resolve_oci_image_reference(
                    tracked_ref,
                    allowed_image_hosts=hosts,
                    cached_images=cached,
                    target_os=target.os,
                    target_arch=target.arch,
                    target_device=target.device,
                )
                image = resolved["resolved_image"]
                _reject_other_plugin(catalog, entry, image)
                fields.update(
                    upstream_image_ref=tracked_ref,
                    upstream_artifact=image,
                    upstream_version=resolved.get("version"),
                    upstream_permissions=resolved.get("permissions") or [],
                    upstream_models=resolved.get("models") or [],
                    upstream_device=resolved.get("device"),
                    upstream_asset_manifest_sha256=resolved.get(
                        "asset_manifest_sha256"
                    ),
                )
                if "ui" in resolved:
                    fields.update(
                        upstream_ui=resolved["ui"],
                        upstream_ui_digest=image.split("@", 1)[1],
                    )
            else:
                if mode == "container" and (
                    entry is None
                    or not any(
                        t.execution_mode == "container" for t in entry.target_artifacts
                    )
                ):
                    raise ImageResolveError(
                        "官方目录不再预发容器镜像；请在下方配置自建或本地仓库的「跟踪镜像引用」（例如 127.0.0.1:5050/yoao/<插件>:latest）后再检查更新。"
                    )
                if entry is None:
                    raise ImageResolveError(f"官方目录未发布 {plugin_id} 的目标制品。")
                if mode == "uv_venv" and tracked_source:
                    origin = tracked_source.get("git_source")
                    if not origin or not _matches_catalog_source(
                        catalog, entry, {**origin, "commit_sha": entry.commit_sha}
                    ):
                        raise ImageResolveError(
                            "官方目录的仓库、引用或插件目录已变更，请重新确认来源。"
                        )
                proof = await images.resolve_official_candidate(
                    catalog=catalog,
                    entry=entry,
                    target=target,
                    allowed_image_hosts=hosts,
                    cached_images=cached,
                )
                fields.update(
                    upstream_identity=proof,
                    upstream_source_tier="official",
                    upstream_content_hash=proof["content_hash"],
                    upstream_source_tree_sha256=proof.get(
                        "expected_source_tree_sha256"
                    ),
                    upstream_commit_sha=proof["commit_sha"]
                    if mode == "uv_venv"
                    else None,
                    upstream_git_source=proof.get("expected_git_source"),
                    upstream_lockfile_sha256=proof.get("expected_lockfile_sha256"),
                    upstream_version=proof["expected_version"],
                    upstream_artifact=proof.get("expected_image"),
                    upstream_image_ref=proof.get("image_ref"),
                    upstream_permissions=proof["permissions"],
                    upstream_models=sorted(
                        set(entry.models).union(proof.get("models") or [])
                    ),
                    upstream_device=proof["expected_target_device"],
                    upstream_asset_manifest_sha256=proof.get("asset_manifest_sha256"),
                    supported_targets=proof["supported_targets"],
                )
                if "ui" in proof:
                    fields.update(
                        upstream_ui=proof["ui"],
                        upstream_ui_digest=(
                            proof["expected_source_tree_sha256"]
                            if mode == "uv_venv"
                            else proof["expected_image"].split("@", 1)[1]
                        ),
                    )
    except TargetUnsupportedImageError as exc:
        fields.update(
            target_supported=False,
            target_unsupported_reason=str(exc),
            supported_targets=list(exc.supported_targets),
            last_check_error=str(exc),
        )
    except ImageResolveError as exc:
        fields["last_check_error"] = str(exc)
    else:
        fields["last_successful_check_at"] = checked_at
    return fields
