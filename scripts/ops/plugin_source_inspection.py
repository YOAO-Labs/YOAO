"""Inspect source on its owner before an administrator approves a snapshot."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from contextlib import closing
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from typing import Any

from yoao._plugin_offline import verify_and_extract_offline_uv_source_bundle
from yoao._plugin_uv import (
    GitPluginSource,
    UvPluginError,
    materialize_git_source_snapshot,
    materialize_local_source_snapshot,
    validate_git_location,
    validate_package_within_allowed_roots,
    validate_uv_package_source,
)
from yoao.plugin_artifact_cache import TargetMachineSpec


def _resolve_commit(source: Mapping[str, str], hosts: Sequence[str]) -> str:
    url, ref, _ = validate_git_location(
        source["repo"], source["ref"], source["subdir"], allowed_git_hosts=hosts
    )
    names = (
        [ref] if ref.startswith("refs/") else [f"refs/heads/{ref}", f"refs/tags/{ref}"]
    )
    refs = [
        *names,
        *(f"{name}^{{}}" for name in names if name.startswith("refs/tags/")),
    ]
    try:
        result = subprocess.run(
            [
                "git",
                "-c",
                "http.followRedirects=false",
                "ls-remote",
                "--exit-code",
                "--",
                url,
                *refs,
            ],
            env={
                **{
                    k: os.environ[k]
                    for k in ("PATH", "SYSTEMROOT", "SSL_CERT_FILE")
                    if k in os.environ
                },
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": os.devnull,
                "GIT_TERMINAL_PROMPT": "0",
                "GIT_ALLOW_PROTOCOL": "https",
            },
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        )
    except (OSError, subprocess.SubprocessError):
        raise UvPluginError("无法读取 Git 远端引用，请检查仓库、分支或标签。") from None
    advertised = {
        name: sha
        for sha, name in (line.split("\t") for line in result.stdout.splitlines())
    }
    matches = [name for name in names if name in advertised]
    if len(matches) != 1:
        raise UvPluginError(
            "Git 引用未唯一匹配，请填写完整的 refs/heads/ 或 refs/tags/ 引用。"
        )
    name = matches[0]
    return advertised.get(f"{name}^{{}}", advertised[name])


def _describe(package: Any, digest: str, **source: Any) -> dict[str, Any]:
    manifest = package.manifest
    return {
        "plugin_id": manifest.plugin_id,
        "version": manifest.version,
        "permissions": list(manifest.capabilities),
        "models": [model.id for model in manifest.models],
        "asset_manifest_sha256": manifest.asset_manifest_sha256,
        "ui": manifest.ui.model_dump(mode="json") if manifest.ui is not None else None,
        "lockfile_sha256": package.lockfile_sha256,
        "source_tree_sha256": digest,
        **source,
    }


def _local_descriptor(
    path: str, digest: str, archive_digest: str | None
) -> dict[str, str]:
    source = {"path": path, "source_tree_sha256": digest}
    if archive_digest:
        source["offline_bundle_sha256"] = archive_digest
    return source


def inspect_source(runner: Any, job: Mapping[str, Any]) -> dict[str, Any]:
    payload = job["payload"]
    remote_id = payload.get("remote_node_id")
    local = payload.get("local_source")
    git = payload.get("git_source")
    device = payload["device"]
    host_os, arch = runner.host_os, runner.host_arch
    if remote_id:
        import plugin_ssh_deployer as ssh

        cred = runner._fetch_paired_node_credential(job["id"], remote_id)
        try:
            client = runner._open_pinned_ssh_client(
                host=cred["ssh_host"],
                port=int(cred["ssh_port"]),
                username=cred["ssh_username"],
                expected_fingerprint=payload["expected_host_key_fingerprint"],
                cred=cred,
                job_id=job["id"],
                remote_node_id=remote_id,
            )
        finally:
            cred.clear()
        with closing(client):
            host_os, arch, _ = ssh.probe_remote_platform(client)
            if local:
                package = ssh.inspect_remote_uv_local_source(
                    client,
                    local_source={**local, "offline_bundle": payload["offline_bundle"]},
                    allowed_build_roots=runner._remote_build_roots,
                    target=TargetMachineSpec(
                        os=host_os, arch=arch, device=device, execution_mode="uv_venv"
                    ).normalized(),
                )
                digest = package.source_tree_sha256
                return _describe(
                    package,
                    digest,
                    local_source=_local_descriptor(
                        local["path"], digest, package.offline_bundle_sha256
                    ),
                )

    target = TargetMachineSpec(
        os=host_os, arch=arch, device=device, execution_mode="uv_venv"
    ).normalized()
    with TemporaryDirectory(dir=runner.state_root) as root:
        dest = Path(root) / "source"
        if git:
            git = dict(git)
            if not git.get("commit_sha"):
                git["commit_sha"] = _resolve_commit(git, runner.allowed_git_hosts)
            snapshot, digest = materialize_git_source_snapshot(
                GitPluginSource(**git), dest, allowed_git_hosts=runner.allowed_git_hosts
            )
            descriptor = {"git_source": git}
        else:
            path = Path(local["path"])
            archive_digest = None
            if payload["offline_bundle"]:
                validate_package_within_allowed_roots(
                    path.parent, runner.allowed_build_roots
                )
                if path.is_symlink() or not path.is_file():
                    raise UvPluginError("离线归档必须是受控目录中的普通文件。")
                bundle = verify_and_extract_offline_uv_source_bundle(
                    path, dest, target=target
                )
                snapshot = Path(bundle["local_source"]["path"])
                digest = bundle["source_tree_sha256"]
                archive_digest = bundle["local_source"]["offline_bundle_sha256"]
            else:
                snapshot, digest = materialize_local_source_snapshot(
                    path, dest, allowed_roots=runner.allowed_build_roots
                )
            descriptor = {
                "local_source": _local_descriptor(local["path"], digest, archive_digest)
            }
        package = validate_uv_package_source(
            snapshot,
            source_tier="third_party",
            allow_authorized_third_party=True,
            allowed_roots=[root],
            target=target,
        )
        return _describe(package, digest, **descriptor)
