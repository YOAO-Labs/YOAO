#!/usr/bin/env python3
"""Restricted host/remote runner for YOAO plugin container deployment and lifecycle.

Supports two transports:
- ``http``: Remote HTTP mode (for any LAN/remote host such as 172.26.1.17). Talks only to the
  YOAO Platform API using a deployer capability or a paired node identity.
- ``local``: Local 0700 file-queue mode on the API host (backward compatible with existing setups).
"""

from __future__ import annotations

import argparse
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from datetime import UTC, datetime
import hashlib
import ipaddress
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
from typing import TYPE_CHECKING, Any, Literal, NamedTuple, Protocol
from urllib.parse import urlparse
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from yoao_runtime_config import (
    bootstrap_runner_imports,
    bootstrap_runner_runtime,
    deployer_cap_path,
)

bootstrap_runner_imports(Path(__file__))

from yoao.contracts.inference import os_primitives  # noqa: E402

if TYPE_CHECKING:
    from plugin_data_channel import RestrictedSshChannelSession


class _ActiveChannel(NamedTuple):
    job_id: str
    session: RestrictedSshChannelSession
    monitor: threading.Thread


_CHANNEL_HEARTBEAT_SECONDS = 5
_CHANNEL_STATE_PATH = "/api/v1/admin/plugin-deployments/runners/channel-state"
_OPEN_CHANNELS = {
    "open_inference_data_channel": "registry_id",
    "open_training_data_channel": "node_id",
}
_CLOSE_CHANNELS = {
    "close_inference_data_channel": "registry_id",
    "close_training_data_channel": "node_id",
}


_NETWORK_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
_DEPLOYMENT_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_OCI_DIGEST_RE = re.compile(r"^[^@\s]+@sha256:[0-9a-f]{64}$")
_GPU_UUID_RE = re.compile(
    r"^GPU-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)
_LOG_REDACT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE), r"\1[REDACTED]"),
    (re.compile(r"(postgresql(?:\+\w+)?://[^:\s]+:)[^@\s]+(@)"), r"\1[REDACTED]\2"),
    (re.compile(r"(redis://:?)[^@\s]+(@)"), r"\1[REDACTED]\2"),
    (
        re.compile(
            r"((?:AUTH_TOKEN|API_KEY|SECRET_KEY|PASSWORD)\s*=\s*)[^\s\"']+",
            re.IGNORECASE,
        ),
        r"\1[REDACTED]",
    ),
)
TERMINAL_STATUSES: frozenset[str] = frozenset({"succeeded", "failed", "interrupted"})
TRAINER_MANIFEST_LABELS = ("io.yoao.plugin.manifest", "io.yoao.extension.manifest")


def _redact_container_log_line(line: str, secret_tokens: Sequence[str] = ()) -> str:
    cleaned = line
    for token in secret_tokens:
        if token and len(token) >= 6:
            cleaned = cleaned.replace(token, "[REDACTED]")
    for pattern, repl in _LOG_REDACT_PATTERNS:
        cleaned = pattern.sub(repl, cleaned)
    return cleaned


def _utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def extract_oci_registry_host_any(image_ref: str) -> str:
    if not isinstance(image_ref, str) or not image_ref.strip():
        raise ValueError("必须提供非空容器镜像引用")
    name_part = image_ref.strip().split("@", 1)[0]
    first, sep, rest = name_part.partition("/")
    if not sep or not rest:
        return "docker.io"
    if "." in first or ":" in first or first == "localhost":
        return first.lower()
    return "docker.io"


def extract_oci_registry_host(image_ref: str) -> str:
    if not isinstance(image_ref, str) or not _OCI_DIGEST_RE.fullmatch(image_ref):
        raise ValueError("容器镜像必须固定为 @sha256:<64位十六进制摘要> 格式")
    return extract_oci_registry_host_any(image_ref)


def validate_digest_pinned_image(
    image_ref: str, allowed_image_hosts: Sequence[str]
) -> str:
    cleaned = image_ref.strip()
    host = extract_oci_registry_host(cleaned)
    normalized_allowed = {
        h.strip().lower()
        for h in allowed_image_hosts
        if isinstance(h, str) and h.strip()
    }
    if not normalized_allowed or host not in normalized_allowed:
        raise ValueError(f"镜像仓库主机 {host!r} 不在部署节点允许的镜像源白名单中")
    return cleaned


def _strip_port_from_hosts(hosts: Sequence[str]) -> list[str]:
    """Strip :port from registry hosts because LocalPluginConfig expects bare hostnames."""
    bare: list[str] = []
    seen: set[str] = set()
    for raw in hosts:
        item = raw.strip().lower()
        if not item:
            continue
        if item.startswith("[") and "]" in item:
            host = item[1 : item.index("]")]
        elif item.count(":") == 1:
            host = item.split(":", 1)[0]
        else:
            host = item
        if host and host not in seen:
            seen.add(host)
            bare.append(host)
    return bare


class DeployerRunnerError(RuntimeError):
    """Expected operational or validation failure recorded cleanly on the job."""

    def __init__(
        self,
        message: str,
        *,
        rolled_back: bool = False,
        result: Mapping[str, Any] | None = None,
        http_status: int | None = None,
        transport_error: bool = False,
    ) -> None:
        super().__init__(message)
        self.rolled_back = rolled_back
        self.result = dict(result) if isinstance(result, Mapping) else None
        self.http_status = http_status
        self.transport_error = transport_error


class _RecoveryDeferError(RuntimeError):
    """Signals a recoverable wait (dependency or backoff) without blocking other installations."""

    def __init__(
        self,
        message: str,
        *,
        consume_attempt: bool,
        delay_seconds: int | None = None,
        waiting_for: Sequence[str] = (),
        recovery_stage: str | None = None,
    ) -> None:
        super().__init__(message)
        self.consume_attempt = consume_attempt
        self.delay_seconds = delay_seconds
        self.waiting_for = [str(x) for x in waiting_for if str(x).strip()]
        self.recovery_stage = recovery_stage


class _RecoveryBlockedError(RuntimeError):
    """Signals a non-retryable recovery blocker requiring installation-scoped inspection."""

    def __init__(
        self,
        message: str,
        *,
        blocker_code: str,
        result: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.blocker_code = blocker_code
        self.result = dict(result) if isinstance(result, Mapping) else None


_DIGEST_ONLY_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
_CATALOG_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_IMAGE_REPO_RE = re.compile(
    r"^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$"
)
_IMAGE_TAG_RE = re.compile(r"^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$")
_GIT_REF_RE = re.compile(r"^[a-zA-Z0-9._/@-]{1,128}$")
_OCI_MANIFEST_ACCEPT = ", ".join(
    (
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    )
)


def _host_without_port(host_port: str) -> str:
    cleaned = host_port.strip().lower()
    if cleaned.startswith("["):
        end = cleaned.find("]")
        return cleaned[1:end] if end != -1 else cleaned
    if cleaned.count(":") == 1:
        return cleaned.split(":", 1)[0]
    return cleaned


def _is_private_or_loopback_host(host_port: str) -> bool:
    host = _host_without_port(host_port)
    if host in {"127.0.0.1", "localhost", "::1"} or host.endswith(".local"):
        return True
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    return addr.is_private or addr.is_loopback


def _extract_plugin_labels(labels: Mapping[str, Any] | None) -> dict[str, Any]:
    if not isinstance(labels, Mapping):
        return {
            "plugin_id": None,
            "version": None,
            "display_name": None,
            "device": None,
            "memory_mb": None,
            "gpu_memory_mb": None,
            "models": [],
            "has_prepare_assets": False,
            "has_qualification": False,
            "asset_manifest_sha256": None,
        }
    manifest: Mapping[str, Any] = {}
    for key in TRAINER_MANIFEST_LABELS:
        raw = labels.get(key)
        if isinstance(raw, str) and raw.strip():
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, Mapping):
                    manifest = parsed
                    break
            except ValueError:
                pass
    resource = (
        manifest.get("resource")
        if isinstance(manifest.get("resource"), Mapping)
        else {}
    )
    extension = (
        manifest.get("extension")
        if isinstance(manifest.get("extension"), Mapping)
        else {}
    )
    compute = (
        extension.get("compute")
        if isinstance(extension.get("compute"), Mapping)
        else {}
    )
    runtime = (
        manifest.get("runtime") if isinstance(manifest.get("runtime"), Mapping) else {}
    )

    def _int_or_none(val: Any) -> int | None:
        if isinstance(val, bool):
            return None
        if isinstance(val, (int, float)):
            return int(val)
        return None

    raw_models = extension.get("models") or manifest.get("models") or []
    models: list[str] = []
    if isinstance(raw_models, list):
        for item in raw_models[:32]:
            if isinstance(item, str) and item.strip():
                models.append(item.strip())
            elif isinstance(item, Mapping):
                mid = item.get("id") or item.get("name") or item.get("model_id")
                if isinstance(mid, str) and mid.strip():
                    models.append(mid.strip())

    plugin_id = manifest.get("plugin_id") or manifest.get("id")
    version = manifest.get("version")
    display_name = manifest.get("display_name") or manifest.get("name")
    device = (
        compute.get("device")
        or resource.get("device")
        or runtime.get("device")
        or manifest.get("device")
    )
    asset_sha = extension.get("asset_manifest_sha256") or labels.get(
        "io.yoao.plugin.asset-manifest-sha256"
    )
    return {
        "plugin_id": str(plugin_id).strip()
        if isinstance(plugin_id, str) and plugin_id.strip()
        else None,
        "version": str(version).strip()
        if isinstance(version, str) and version.strip()
        else None,
        "display_name": str(display_name).strip()
        if isinstance(display_name, str) and display_name.strip()
        else None,
        "device": str(device).strip().lower()
        if isinstance(device, str) and device.strip()
        else None,
        "memory_mb": _int_or_none(
            resource.get("memory_mb") or runtime.get("memory_mb")
        ),
        "gpu_memory_mb": _int_or_none(
            compute.get("gpu_memory_mb")
            or compute.get("vram_mb")
            or resource.get("gpu_memory_mb")
            or runtime.get("gpu_memory_mb")
        ),
        "models": models,
        "has_prepare_assets": bool(labels.get("io.yoao.plugin.prepare-assets-command")),
        "has_qualification": bool(labels.get("io.yoao.plugin.qualification-command")),
        "asset_manifest_sha256": str(asset_sha).strip()
        if isinstance(asset_sha, str) and asset_sha.strip()
        else None,
    }


def probe_occupied_ports(allowed_ports: Sequence[int]) -> list[int]:
    """Probe which allowlisted host TCP ports are currently bound by any local process."""
    occupied: list[int] = []
    for port in sorted({int(p) for p in allowed_ports if 1 <= int(p) <= 65535}):
        busy = False
        sock4 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock4.bind(("0.0.0.0", port))
        except OSError:
            busy = True
        finally:
            sock4.close()
        if not busy and socket.has_ipv6:
            sock6 = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
            try:
                sock6.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                sock6.bind(("::", port))
            except OSError as exc:
                if getattr(exc, "errno", None) == 98:
                    busy = True
            finally:
                sock6.close()
        if busy:
            occupied.append(port)
    return occupied


def probe_docker_insecure_registries() -> list[str]:
    """Read Docker daemon RegistryConfig to report insecure registries and CIDRs."""
    try:
        proc = subprocess.run(
            [
                "docker",
                "--context",
                "default",
                "info",
                "--format",
                "{{json .RegistryConfig}}",
            ],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return []
    if proc.returncode != 0 or not proc.stdout.strip():
        return []
    try:
        cfg = json.loads(proc.stdout)
    except ValueError:
        return []
    if not isinstance(cfg, Mapping):
        return []
    entries: set[str] = set()
    for cidr in cfg.get("InsecureRegistryCIDRs") or []:
        if isinstance(cidr, str) and cidr.strip():
            entries.add(cidr.strip().lower())
    index_configs = cfg.get("IndexConfigs")
    if isinstance(index_configs, Mapping):
        for host, info in index_configs.items():
            if (
                isinstance(host, str)
                and host.strip()
                and isinstance(info, Mapping)
                and info.get("Secure") is False
            ):
                entries.add(host.strip().lower())
    return sorted(entries)


def discover_catalog_images(allowed_image_hosts: Sequence[str]) -> list[dict[str, Any]]:
    """Discover digest-pinned YOAO plugin images from private registries and local Docker."""
    allowed_set = {h.strip().lower() for h in allowed_image_hosts if h and h.strip()}
    by_image: dict[str, dict[str, Any]] = {}

    private_hosts = [h for h in sorted(allowed_set) if _is_private_or_loopback_host(h)]
    if private_hosts:
        try:
            import httpx

            with httpx.Client(timeout=4.0, trust_env=False) as client:
                for host in private_hosts:
                    try:
                        cat_resp = client.get(f"http://{host}/v2/_catalog?n=64")
                    except Exception:
                        continue
                    if cat_resp.status_code != 200:
                        continue
                    repos = (cat_resp.json() or {}).get("repositories") or []
                    for repo in repos[:40]:
                        if not isinstance(repo, str) or not repo.strip():
                            continue
                        try:
                            tags_resp = client.get(f"http://{host}/v2/{repo}/tags/list")
                        except Exception:
                            continue
                        if tags_resp.status_code != 200:
                            continue
                        tags = (tags_resp.json() or {}).get("tags") or []
                        if not isinstance(tags, list):
                            continue
                        preferred = sorted(
                            (str(t) for t in tags if isinstance(t, str) and t.strip()),
                            key=lambda t: (
                                0
                                if any(
                                    k in t.lower()
                                    for k in ("plugin", "cuda", "gpu", "cpu", "latest")
                                )
                                else 1,
                                t,
                            ),
                        )[:8]
                        for tag in preferred:
                            try:
                                m_resp = client.get(
                                    f"http://{host}/v2/{repo}/manifests/{tag}",
                                    headers={"Accept": _OCI_MANIFEST_ACCEPT},
                                )
                            except Exception:
                                continue
                            if m_resp.status_code != 200:
                                continue
                            digest = (
                                m_resp.headers.get("docker-content-digest") or ""
                            ).strip()
                            if not _DIGEST_ONLY_RE.fullmatch(digest):
                                digest = f"sha256:{hashlib.sha256(m_resp.content).hexdigest()}"
                            try:
                                m_doc = m_resp.json()
                            except ValueError:
                                continue
                            cfg_obj = m_doc.get("config")
                            cfg_digest = (
                                cfg_obj.get("digest")
                                if isinstance(cfg_obj, Mapping)
                                else None
                            )
                            labels: Mapping[str, Any] = {}
                            if isinstance(
                                cfg_digest, str
                            ) and _DIGEST_ONLY_RE.fullmatch(cfg_digest):
                                try:
                                    b_resp = client.get(
                                        f"http://{host}/v2/{repo}/blobs/{cfg_digest}"
                                    )
                                    if b_resp.status_code == 200:
                                        cfg_doc = b_resp.json()
                                        inner = cfg_doc.get("config")
                                        if isinstance(inner, Mapping) and isinstance(
                                            inner.get("Labels"), Mapping
                                        ):
                                            labels = inner["Labels"]
                                except Exception:
                                    labels = {}
                            if not any(labels.get(k) for k in TRAINER_MANIFEST_LABELS):
                                continue
                            meta = _extract_plugin_labels(labels)
                            image_ref = f"{host}/{repo}@{digest}"
                            by_image[image_ref] = {
                                "image": image_ref,
                                "repo_tag": f"{host}/{repo}:{tag}",
                                "registry_host": host,
                                "repository": repo,
                                "tag": tag,
                                "digest": digest,
                                "source": "registry",
                                **meta,
                            }
        except Exception:
            pass

    try:
        proc = subprocess.run(
            [
                "docker",
                "--context",
                "default",
                "images",
                "--filter",
                "label=io.yoao.plugin.manifest",
                "--format",
                "{{.ID}}",
            ],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
        if proc.returncode == 0:
            image_ids = sorted(
                {line.strip() for line in proc.stdout.splitlines() if line.strip()}
            )[:40]
            if image_ids:
                insp = subprocess.run(
                    ["docker", "--context", "default", "image", "inspect", *image_ids],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
                if insp.returncode == 0:
                    docs = json.loads(insp.stdout)
                    for doc in docs if isinstance(docs, list) else []:
                        cfg = doc.get("Config") if isinstance(doc, Mapping) else {}
                        labels = cfg.get("Labels") if isinstance(cfg, Mapping) else {}
                        if not isinstance(labels, Mapping) or not any(
                            labels.get(k) for k in TRAINER_MANIFEST_LABELS
                        ):
                            continue
                        meta = _extract_plugin_labels(labels)
                        repo_tags = [
                            str(t)
                            for t in (doc.get("RepoTags") or [])
                            if isinstance(t, str) and "<none>" not in t
                        ]
                        for repo_digest in doc.get("RepoDigests") or []:
                            if (
                                not isinstance(repo_digest, str)
                                or "@" not in repo_digest
                            ):
                                continue
                            try:
                                host = extract_oci_registry_host(repo_digest)
                            except ValueError:
                                continue
                            if host not in allowed_set:
                                continue
                            name_part, digest = repo_digest.split("@", 1)
                            if not _DIGEST_ONLY_RE.fullmatch(digest):
                                continue
                            prefix = f"{host}/"
                            repository = (
                                name_part[len(prefix) :]
                                if name_part.lower().startswith(prefix)
                                else name_part
                            )
                            matched_tag = next(
                                (
                                    rt
                                    for rt in repo_tags
                                    if rt.lower().startswith(f"{name_part.lower()}:")
                                ),
                                None,
                            )
                            tag = (
                                matched_tag.rsplit(":", 1)[1]
                                if matched_tag and ":" in matched_tag
                                else None
                            )
                            by_image.setdefault(
                                repo_digest,
                                {
                                    "image": repo_digest,
                                    "repo_tag": matched_tag,
                                    "registry_host": host,
                                    "repository": repository,
                                    "tag": tag,
                                    "digest": digest,
                                    "source": "local",
                                    **meta,
                                },
                            )
    except Exception:
        pass

    return sorted(
        by_image.values(),
        key=lambda item: (
            item.get("plugin_id") or item["repository"],
            item.get("repo_tag") or item["image"],
        ),
    )[:100]


LogCallback = Callable[[str, str], None]


class JobTransport(Protocol):
    transport_kind: str

    def post_runner_api(
        self, path: str, body: Mapping[str, Any], *, timeout: float | None = None
    ) -> dict[str, Any]: ...

    def report_heartbeat(
        self,
        payload: Mapping[str, Any],
        *,
        recover: bool = False,
        acknowledge_jobs: Sequence[str] = (),
    ) -> dict[str, Any]: ...

    def claim_next_job(
        self, *, deployment: str, runner_id: str
    ) -> dict[str, Any] | None: ...

    def report_progress(
        self,
        job: dict[str, Any],
        *,
        deployment: str,
        runner_id: str,
        phase: str | None = None,
        message: str | None = None,
        kind: str = "info",
        status: str | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        uncertain: bool = False,
        log_lines: Sequence[Mapping[str, Any]] = (),
        requeue: bool = False,
        consume_attempt: bool = False,
        delay_seconds: int | None = None,
        waiting_for: Sequence[str] | None = None,
        blocker_code: str | None = None,
        recovery_stage: str | None = None,
    ) -> dict[str, Any]: ...

    def list_pending_inspection_jobs(
        self, *, deployment: str
    ) -> list[dict[str, Any]]: ...

    def reconcile_job(
        self,
        *,
        job_id: str,
        deployment: str,
        runner_id: str,
        message: str,
        verified_clean: bool,
        result: dict[str, Any] | None = None,
    ) -> dict[str, Any]: ...

    def check_retirement_eligibility(
        self, *, installation_id: str
    ) -> dict[str, Any]: ...

    def check_installation_in_flight(
        self, *, installation_id: str
    ) -> dict[str, Any]: ...

    def run_candidate_fixed_sample_smoke(
        self, *, installation_id: str, previous_installation_id: str | None = None
    ) -> dict[str, Any]: ...

    def cutover_plugin_installation(
        self,
        *,
        previous_installation_id: str,
        candidate_installation_id: str,
        retire_previous_when_quiescent: bool = True,
        job_id: str,
        previous_expected_revision: int | None = None,
        candidate_expected_revision: int | None = None,
    ) -> dict[str, Any]: ...

    def get_cutover_status(
        self,
        *,
        previous_installation_id: str,
        candidate_installation_id: str,
        job_id: str,
        abandon: bool = False,
    ) -> dict[str, Any]: ...


def _valid_cutover_previous(result: Mapping[str, Any]) -> bool:
    status = result.get("previous_status")
    revision = result.get("previous_revision")
    return (
        status in ("active", "disabled", "retired")
        and type(revision) is int
        and revision > 0
        and result.get("previous_retired") is (status == "retired")
    )


class _InstallationControlClient:
    """Authorized platform control-plane client shared by local and HTTP transports."""

    def __init__(
        self,
        api_url: str | None = None,
        api_token: str | None = None,
        *,
        timeout: float = 30.0,
        http_client: Any = None,
    ) -> None:
        self.api_url = (api_url or "").strip().rstrip("/")
        self.api_token = (api_token or "").strip()
        self.timeout = timeout
        self._external_client = http_client

    def _require_configured(self) -> None:
        if self._external_client is not None:
            return
        if not self.api_url or not self.api_token:
            raise DeployerRunnerError(
                "缺少平台部署控制接口地址或授权凭据，拒绝在未核验前执行破坏性操作",
                rolled_back=False,
            )

    def _client(self) -> Any:
        self._require_configured()
        if self._external_client is not None:
            return self._external_client
        import httpx

        parsed_netloc = urlparse(self.api_url).netloc
        use_env_proxy = not _is_private_or_loopback_host(parsed_netloc)
        return httpx.Client(
            base_url=self.api_url,
            headers={
                "Authorization": f"Bearer {self.api_token}",
                "X-Plugin-Deployer-Token": self.api_token,
            },
            timeout=self.timeout,
            trust_env=use_env_proxy,
        )

    def _decode_json_dict(self, resp: Any, *, path: str) -> dict[str, Any]:
        if resp.status_code >= 400:
            raise DeployerRunnerError(
                f"平台部署控制接口返回 HTTP {resp.status_code}: {resp.text[:300]}",
                http_status=int(resp.status_code),
            )
        try:
            payload = resp.json()
        except Exception as exc:
            raise DeployerRunnerError(
                f"平台部署控制接口返回非法 JSON（{path}）：{exc}"
            ) from None
        if not isinstance(payload, Mapping):
            raise DeployerRunnerError(
                f"平台部署控制接口返回不完整响应（{path}）：预期 JSON 对象"
            )
        return dict(payload)

    def get(self, path: str, params: Mapping[str, Any] | None = None) -> dict[str, Any]:
        self._require_configured()
        query = dict(params) if params is not None else None
        try:
            if self._external_client is not None:
                resp = self._external_client.get(path, params=query)
            else:
                with self._client() as client:
                    resp = client.get(path, params=query)
        except DeployerRunnerError:
            raise
        except Exception as exc:
            raise DeployerRunnerError(
                f"平台部署控制接口不可达（GET {path}）：{exc}",
                transport_error=True,
            ) from None
        return self._decode_json_dict(resp, path=path)

    def post(
        self, path: str, body: Mapping[str, Any], *, timeout: float | None = None
    ) -> dict[str, Any]:
        self._require_configured()
        try:
            if self._external_client is not None:
                resp = self._external_client.post(path, json=dict(body))
            else:
                with self._client() as client:
                    resp = client.post(
                        path, json=dict(body), timeout=timeout or self.timeout
                    )
        except DeployerRunnerError:
            raise
        except Exception as exc:
            raise DeployerRunnerError(
                f"平台部署控制接口不可达（POST {path}）：{exc}",
                transport_error=True,
            ) from None
        return self._decode_json_dict(resp, path=path)

    def check_retirement_eligibility(self, *, installation_id: str) -> dict[str, Any]:
        data = self.get(
            f"/api/v1/admin/plugin-deployments/runners/installations/{installation_id}/retirement-check"
        )
        eligible = data.get("eligible")
        returned_id = data.get("installation_id")
        if not isinstance(eligible, bool) or str(returned_id or "") != str(
            installation_id
        ):
            raise DeployerRunnerError(
                f"平台返回的退役资格检查结果不完整（installation_id={installation_id}），已停止卸载"
            )
        if not eligible:
            raise DeployerRunnerError(
                f"平台拒绝实例 {installation_id} 退役，已保留原部署"
            )
        return data

    def check_installation_in_flight(self, *, installation_id: str) -> dict[str, Any]:
        data = self.get(
            f"/api/v1/admin/plugin-deployments/runners/installations/{installation_id}/in-flight"
        )
        returned_id = data.get("installation_id")
        idle = data.get("idle")
        in_flight_jobs = data.get("in_flight_jobs")
        if (
            str(returned_id or "") != str(installation_id)
            or not isinstance(idle, bool)
            or not isinstance(in_flight_jobs, int)
            or isinstance(in_flight_jobs, bool)
            or in_flight_jobs < 0
            or (in_flight_jobs > 0 and idle)
        ):
            raise DeployerRunnerError(
                f"平台返回的在途任务检查结果不完整或不一致（installation_id={installation_id}），已停止破坏性操作"
            )
        return data

    def run_candidate_fixed_sample_smoke(
        self, *, installation_id: str, previous_installation_id: str | None = None
    ) -> dict[str, Any]:
        data = self.post(
            f"/api/v1/admin/plugin-deployments/runners/installations/{installation_id}/fixed-sample-smoke",
            {"previous_installation_id": previous_installation_id},
        )
        returned_id = data.get("installation_id")
        ok = data.get("ok")
        liveness_ok = data.get("liveness_ok")
        fixed_sample_ok = data.get("fixed_sample_ok")
        if (
            str(returned_id or "") != str(installation_id)
            or not isinstance(ok, bool)
            or not isinstance(liveness_ok, bool)
            or not isinstance(fixed_sample_ok, bool)
        ):
            raise DeployerRunnerError(
                f"平台返回的固定样本试跑结果不完整（installation_id={installation_id}），拒绝继续切流"
            )
        return data

    def cutover_plugin_installation(
        self,
        *,
        previous_installation_id: str,
        candidate_installation_id: str,
        retire_previous_when_quiescent: bool = True,
        job_id: str,
        previous_expected_revision: int | None = None,
        candidate_expected_revision: int | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "previous_installation_id": str(previous_installation_id),
            "candidate_installation_id": str(candidate_installation_id),
            "retire_previous_when_quiescent": bool(retire_previous_when_quiescent),
        }
        body["job_id"] = job_id
        if previous_expected_revision is not None:
            body["previous_expected_revision"] = int(previous_expected_revision)
        if candidate_expected_revision is not None:
            body["candidate_expected_revision"] = int(candidate_expected_revision)
        data = self.post(
            "/api/v1/admin/plugin-deployments/runners/installations/cutover",
            body,
        )
        if (
            data.get("job_id") != job_id
            or str(data.get("previous_installation_id") or "")
            != str(previous_installation_id)
            or str(data.get("candidate_installation_id") or "")
            != str(candidate_installation_id)
            or not isinstance(data.get("migrated_project_ids"), list)
            or not isinstance(data.get("replaced_primary_bindings"), int)
            or isinstance(data.get("replaced_primary_bindings"), bool)
            or not _valid_cutover_previous(data)
        ):
            raise DeployerRunnerError(
                "平台返回的切流结果不完整，拒绝基于不完整回执继续清理旧实例"
            )
        return data

    def get_cutover_status(
        self,
        *,
        previous_installation_id: str,
        candidate_installation_id: str,
        job_id: str,
        abandon: bool = False,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {
            "previous_installation_id": str(previous_installation_id),
            "candidate_installation_id": str(candidate_installation_id),
        }
        params["job_id"] = job_id
        if abandon:
            data = self.post(
                "/api/v1/admin/plugin-deployments/runners/installations/cutover-abandon",
                params,
            )
        else:
            data = self.get(
                "/api/v1/admin/plugin-deployments/runners/installations/cutover-status",
                params=params,
            )
        if (
            any(data.get(key) != value for key, value in params.items())
            or not isinstance(data.get("committed"), bool)
            or not isinstance(data.get("abandoned"), bool)
            or not isinstance(data.get("evidence_consistent"), bool)
            or not isinstance(data.get("candidate_referenced_project_ids"), list)
            or not isinstance(data.get("previous_referenced_project_ids"), list)
        ):
            raise DeployerRunnerError(
                "平台返回的切流状态核查结果不完整，保留两侧收据与运行实例"
            )
        return data


class LocalFileJobTransport:
    """Adapter around PluginDeployJobStore for local file-queue deployments.

    Installation control operations (retirement eligibility, in-flight inspection,
    fixed-sample smoke, and cutover) always go through the authorized platform
    control API shared with HttpApiJobTransport.
    """

    transport_kind = "local"

    def __init__(
        self,
        store: Any,
        *,
        api_url: str | None = None,
        api_token: str | None = None,
        timeout: float = 30.0,
        http_client: Any = None,
    ) -> None:
        self.store = store
        self._control = _InstallationControlClient(
            api_url=api_url,
            api_token=api_token,
            timeout=timeout,
            http_client=http_client,
        )

    def post_runner_api(
        self, path: str, body: Mapping[str, Any], *, timeout: float | None = None
    ) -> dict[str, Any]:
        return self._control.post(path, body, timeout=timeout)

    def report_heartbeat(
        self,
        payload: Mapping[str, Any],
        *,
        recover: bool = False,
        acknowledge_jobs: Sequence[str] = (),
    ) -> dict[str, Any]:
        full = dict(payload)
        full["transport"] = "local"
        recorded = self.store.record_node_heartbeat(
            full, recover=recover, acknowledge_jobs=acknowledge_jobs
        )
        if (
            full.get("host_os")
            or full.get("host_arch")
            or full.get("python_version")
            or full.get("ssh_targets")
        ):
            try:
                from app.services.plugin_image_resolver import NodeTargetPlatformStore

                platform_store = NodeTargetPlatformStore(self.store.directory)
                if (
                    full.get("host_os")
                    or full.get("host_arch")
                    or full.get("python_version")
                ):
                    platform_store.write(
                        str(full["deployment"]),
                        host_os=full.get("host_os"),
                        host_arch=full.get("host_arch"),
                        python_version=full.get("python_version"),
                    )
                for ssh_item in full.get("ssh_targets") or []:
                    if not isinstance(ssh_item, Mapping):
                        continue
                    ssh_inst_id = ssh_item.get("installation_id")
                    if not isinstance(ssh_inst_id, str) or not ssh_inst_id.strip():
                        continue
                    if (
                        ssh_item.get("host_os")
                        or ssh_item.get("host_arch")
                        or ssh_item.get("python_version")
                    ):
                        platform_store.write_ssh_target_platform(
                            ssh_inst_id.strip(),
                            host_os=ssh_item.get("host_os"),
                            host_arch=ssh_item.get("host_arch"),
                            python_version=ssh_item.get("python_version"),
                        )
            except Exception:
                pass
        return recorded

    def claim_next_job(
        self, *, deployment: str, runner_id: str
    ) -> dict[str, Any] | None:
        return self.store.claim_next_job(deployment=deployment, runner_id=runner_id)

    def report_progress(
        self,
        job: dict[str, Any],
        *,
        deployment: str,
        runner_id: str,
        phase: str | None = None,
        message: str | None = None,
        kind: str = "info",
        status: str | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        uncertain: bool = False,
        log_lines: Sequence[Mapping[str, Any]] = (),
        requeue: bool = False,
        consume_attempt: bool = False,
        delay_seconds: int | None = None,
        waiting_for: Sequence[str] | None = None,
        blocker_code: str | None = None,
        recovery_stage: str | None = None,
    ) -> dict[str, Any]:
        updated = self.store.append_progress(
            job_id=job["id"],
            deployment=deployment,
            runner_id=runner_id,
            phase=phase,
            message=message,
            kind=kind,
            status=status,
            result=result,
            error=error,
            uncertain=uncertain,
            log_lines=log_lines,
            requeue=requeue,
            consume_attempt=consume_attempt,
            delay_seconds=delay_seconds,
            waiting_for=waiting_for,
            blocker_code=blocker_code,
            recovery_stage=recovery_stage,
        )
        job.clear()
        job.update(updated)
        return job

    def list_pending_inspection_jobs(self, *, deployment: str) -> list[dict[str, Any]]:
        if not hasattr(self.store, "pending_inspection_jobs"):
            return []
        return [
            dict(item)
            for item in self.store.pending_inspection_jobs(deployment=deployment)
        ]

    def reconcile_job(
        self,
        *,
        job_id: str,
        deployment: str,
        runner_id: str,
        message: str,
        verified_clean: bool,
        result: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return self.store.reconcile_job(
            job_id=job_id,
            deployment=deployment,
            runner_id=runner_id,
            message=message,
            verified_clean=verified_clean,
            result=result,
        )

    def check_retirement_eligibility(self, *, installation_id: str) -> dict[str, Any]:
        return self._control.check_retirement_eligibility(
            installation_id=installation_id
        )

    def check_installation_in_flight(self, *, installation_id: str) -> dict[str, Any]:
        return self._control.check_installation_in_flight(
            installation_id=installation_id
        )

    def run_candidate_fixed_sample_smoke(
        self, *, installation_id: str, previous_installation_id: str | None = None
    ) -> dict[str, Any]:
        return self._control.run_candidate_fixed_sample_smoke(
            installation_id=installation_id,
            previous_installation_id=previous_installation_id,
        )

    def cutover_plugin_installation(
        self,
        *,
        previous_installation_id: str,
        candidate_installation_id: str,
        retire_previous_when_quiescent: bool = True,
        job_id: str,
        previous_expected_revision: int | None = None,
        candidate_expected_revision: int | None = None,
    ) -> dict[str, Any]:
        return self._control.cutover_plugin_installation(
            previous_installation_id=previous_installation_id,
            candidate_installation_id=candidate_installation_id,
            retire_previous_when_quiescent=retire_previous_when_quiescent,
            job_id=job_id,
            previous_expected_revision=previous_expected_revision,
            candidate_expected_revision=candidate_expected_revision,
        )

    def get_cutover_status(
        self,
        *,
        previous_installation_id: str,
        candidate_installation_id: str,
        job_id: str,
        abandon: bool = False,
    ) -> dict[str, Any]:
        return self._control.get_cutover_status(
            previous_installation_id=previous_installation_id,
            candidate_installation_id=candidate_installation_id,
            job_id=job_id,
            abandon=abandon,
        )


class HttpApiJobTransport:
    """HTTP transport allowing runners on remote hosts (e.g. 172.26.1.17) to register & run jobs."""

    transport_kind = "http"

    def __init__(
        self,
        api_url: str,
        api_token: str,
        *,
        timeout: float = 30.0,
        http_client: Any = None,
    ) -> None:
        self.api_url = api_url.rstrip("/")
        self.api_token = api_token
        self.timeout = timeout
        self._external_client = http_client
        self._control = _InstallationControlClient(
            api_url=self.api_url,
            api_token=self.api_token,
            timeout=timeout,
            http_client=http_client,
        )

    def _client(self) -> Any:
        return self._control._client()

    def _get(
        self, path: str, params: Mapping[str, Any] | None = None
    ) -> dict[str, Any]:
        return self._control.get(path, params=params)

    def post_runner_api(
        self, path: str, body: Mapping[str, Any], *, timeout: float | None = None
    ) -> dict[str, Any]:
        return self._control.post(path, body, timeout=timeout)

    def report_heartbeat(
        self,
        payload: Mapping[str, Any],
        *,
        recover: bool = False,
        acknowledge_jobs: Sequence[str] = (),
    ) -> dict[str, Any]:
        docker_available = bool(payload.get("docker_available", False))
        uv_available = bool(payload.get("uv_available", False))
        raw_modes = payload.get("execution_modes")
        if raw_modes is not None:
            execution_modes = list(raw_modes)
        else:
            execution_modes = [
                mode
                for mode, ok in (
                    ("container", docker_available),
                    ("uv_venv", uv_available),
                )
                if ok
            ]
        body = {
            "deployment": payload["deployment"],
            "runner_id": payload["runner_id"],
            "runner_session_id": payload.get("runner_session_id")
            or payload["runner_id"],
            "host_boot_id": payload.get("host_boot_id"),
            "kernel_boot_time": payload.get("kernel_boot_time"),
            "observed_containers": list(payload.get("observed_containers") or []),
            "endpoint_host": payload.get("endpoint_host"),
            "hostname": payload.get("hostname"),
            "host_os": payload.get("host_os"),
            "host_arch": payload.get("host_arch"),
            "python_version": payload.get("python_version"),
            "allowed_image_hosts": list(payload["allowed_image_hosts"]),
            "docker_network": payload["docker_network"],
            "allowed_ports": list(payload["allowed_ports"]),
            "occupied_ports": list(payload.get("occupied_ports") or []),
            "available_gpus": list(payload["available_gpus"]),
            "owned_installations": list(payload["owned_installations"]),
            "ssh_targets": list(payload.get("ssh_targets") or []),
            "supports_data_channels": bool(payload.get("supports_data_channels")),
            "docker_insecure_registries": list(
                payload.get("docker_insecure_registries") or []
            ),
            "docker_available": docker_available,
            "uv_available": uv_available,
            "execution_modes": execution_modes,
            "build_enabled": bool(payload.get("build_enabled", False)),
            "allowed_build_roots": list(payload.get("allowed_build_roots") or []),
            "allowed_git_hosts": list(payload.get("allowed_git_hosts") or []),
            "build_push_registries": list(payload.get("build_push_registries") or []),
            "catalog_images": list(payload.get("catalog_images") or []),
            "recover": bool(recover),
            "acknowledge_jobs": [str(x) for x in acknowledge_jobs],
        }
        if payload.get("node_id"):
            body["node_id"] = str(payload["node_id"])
        self.post_runner_api("/api/v1/admin/plugin-deployments/runners/heartbeat", body)
        return dict(payload)

    def claim_next_job(
        self, *, deployment: str, runner_id: str
    ) -> dict[str, Any] | None:
        res = self.post_runner_api(
            "/api/v1/admin/plugin-deployments/runners/claim",
            {"deployment": deployment, "runner_id": runner_id},
        )
        job = res.get("job")
        return dict(job) if isinstance(job, Mapping) else None

    def report_progress(
        self,
        job: dict[str, Any],
        *,
        deployment: str,
        runner_id: str,
        phase: str | None = None,
        message: str | None = None,
        kind: str = "info",
        status: str | None = None,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        uncertain: bool = False,
        log_lines: Sequence[Mapping[str, Any]] = (),
        requeue: bool = False,
        consume_attempt: bool = False,
        delay_seconds: int | None = None,
        waiting_for: Sequence[str] | None = None,
        blocker_code: str | None = None,
        recovery_stage: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "deployment": deployment,
            "runner_id": runner_id,
            "kind": kind,
            "uncertain": bool(uncertain),
            "log_lines": list(log_lines),
            "requeue": bool(requeue),
            "consume_attempt": bool(consume_attempt),
        }
        if phase is not None:
            body["phase"] = phase
        if message is not None:
            body["message"] = message
        if status is not None:
            body["status"] = status
        if result is not None:
            body["result"] = result
        if error is not None:
            body["error"] = error
        if delay_seconds is not None:
            body["delay_seconds"] = int(delay_seconds)
        if waiting_for is not None:
            body["waiting_for"] = list(waiting_for)
        if blocker_code is not None:
            body["blocker_code"] = blocker_code
        if recovery_stage is not None:
            body["recovery_stage"] = recovery_stage
        updated = self.post_runner_api(
            f"/api/v1/admin/plugin-deployments/runners/jobs/{job['id']}/progress",
            body,
        )
        if updated["status"] in TERMINAL_STATUSES:
            job.clear()
        job.update(updated)
        return job

    def list_pending_inspection_jobs(self, *, deployment: str) -> list[dict[str, Any]]:
        res = self._get(
            "/api/v1/admin/plugin-deployments/runners/pending-inspection",
            {"deployment": deployment},
        )
        raw_jobs = res.get("jobs") or []
        return [dict(item) for item in raw_jobs if isinstance(item, Mapping)]

    def reconcile_job(
        self,
        *,
        job_id: str,
        deployment: str,
        runner_id: str,
        message: str,
        verified_clean: bool,
        result: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "deployment": deployment,
            "runner_id": runner_id,
            "message": message,
            "verified_clean": bool(verified_clean),
        }
        if result is not None:
            body["result"] = result
        return self.post_runner_api(
            f"/api/v1/admin/plugin-deployments/runners/jobs/{job_id}/reconcile",
            body,
        )

    def check_retirement_eligibility(self, *, installation_id: str) -> dict[str, Any]:
        return self._control.check_retirement_eligibility(
            installation_id=installation_id
        )

    def check_installation_in_flight(self, *, installation_id: str) -> dict[str, Any]:
        return self._control.check_installation_in_flight(
            installation_id=installation_id
        )

    def run_candidate_fixed_sample_smoke(
        self, *, installation_id: str, previous_installation_id: str | None = None
    ) -> dict[str, Any]:
        return self._control.run_candidate_fixed_sample_smoke(
            installation_id=installation_id,
            previous_installation_id=previous_installation_id,
        )

    def cutover_plugin_installation(
        self,
        *,
        previous_installation_id: str,
        candidate_installation_id: str,
        retire_previous_when_quiescent: bool = True,
        job_id: str,
        previous_expected_revision: int | None = None,
        candidate_expected_revision: int | None = None,
    ) -> dict[str, Any]:
        return self._control.cutover_plugin_installation(
            previous_installation_id=previous_installation_id,
            candidate_installation_id=candidate_installation_id,
            retire_previous_when_quiescent=retire_previous_when_quiescent,
            job_id=job_id,
            previous_expected_revision=previous_expected_revision,
            candidate_expected_revision=candidate_expected_revision,
        )

    def get_cutover_status(
        self,
        *,
        previous_installation_id: str,
        candidate_installation_id: str,
        job_id: str,
        abandon: bool = False,
    ) -> dict[str, Any]:
        return self._control.get_cutover_status(
            previous_installation_id=previous_installation_id,
            candidate_installation_id=candidate_installation_id,
            job_id=job_id,
            abandon=abandon,
        )


class _JobProgressReporter:
    """Batches streaming subprocess logs and reports phase milestones cleanly."""

    def __init__(
        self,
        transport: JobTransport,
        job: dict[str, Any],
        *,
        deployment: str,
        runner_id: str,
        flush_interval: float = 0.45,
        flush_batch_size: int = 12,
    ) -> None:
        self.transport = transport
        self.job = job
        self.deployment = deployment
        self.runner_id = runner_id
        self.flush_interval = flush_interval
        self.flush_batch_size = flush_batch_size
        self._buffer: list[dict[str, Any]] = []
        self._last_flush = time.monotonic()
        self._lock = threading.Lock()

    def log(
        self, line: str, *, stream: str = "stdout", phase: str | None = None
    ) -> None:
        cleaned = line.rstrip("\r\n")
        if not cleaned:
            return
        should_flush = False
        with self._lock:
            self._buffer.append(
                {
                    "at": _utc_now_iso(),
                    "phase": phase or self.job.get("phase") or "validating",
                    "stream": stream
                    if stream in {"stdout", "stderr", "system"}
                    else "stdout",
                    "line": cleaned[:1000],
                }
            )
            now = time.monotonic()
            if (
                len(self._buffer) >= self.flush_batch_size
                or (now - self._last_flush) >= self.flush_interval
            ):
                should_flush = True
        if should_flush:
            self.flush()

    def flush(self) -> None:
        with self._lock:
            if not self._buffer:
                return
            batch = list(self._buffer)
            self._buffer.clear()
            self._last_flush = time.monotonic()
        try:
            self.transport.report_progress(
                self.job,
                deployment=self.deployment,
                runner_id=self.runner_id,
                log_lines=batch,
            )
        except Exception:
            pass

    def event(
        self,
        phase: str,
        message: str,
        *,
        status: str = "running",
        kind: str = "info",
        uncertain: bool = False,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        requeue: bool = False,
        consume_attempt: bool = False,
        delay_seconds: int | None = None,
        waiting_for: Sequence[str] | None = None,
        blocker_code: str | None = None,
        recovery_stage: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            batch = list(self._buffer)
            self._buffer.clear()
            self._last_flush = time.monotonic()
        return self.transport.report_progress(
            self.job,
            deployment=self.deployment,
            runner_id=self.runner_id,
            phase=phase,
            message=message,
            kind=kind,
            status=status,
            result=result,
            error=error,
            uncertain=uncertain,
            log_lines=batch,
            requeue=requeue,
            consume_attempt=consume_attempt,
            delay_seconds=delay_seconds,
            waiting_for=waiting_for,
            blocker_code=blocker_code,
            recovery_stage=recovery_stage,
        )


def parse_ports_spec(raw: str) -> list[int]:
    ports: set[int] = set()
    for part in raw.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            start_s, end_s = token.split("-", 1)
            start = int(start_s.strip())
            end = int(end_s.strip())
            if not (1 <= start <= end <= 65535) or end - start > 512:
                raise ValueError(f"Invalid port range: {token}")
            ports.update(range(start, end + 1))
        else:
            port = int(token)
            if not (1 <= port <= 65535):
                raise ValueError(f"Invalid port number: {token}")
            ports.add(port)
    if not ports:
        raise ValueError("At least one allowed host port must be configured")
    return sorted(ports)


def detect_nvidia_gpus(node_name: str) -> list[dict[str, Any]]:
    """Best-effort read-only GPU discovery via nvidia-smi when explicitly enabled."""
    try:
        proc = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=uuid,name,memory.total",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except OSError:
        return []
    if proc.returncode != 0:
        return []
    slots: list[dict[str, Any]] = []
    for idx, line in enumerate(proc.stdout.splitlines()):
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 3:
            continue
        gpu_uuid, gpu_name, mem_raw = parts[0], parts[1], parts[2]
        if not _GPU_UUID_RE.fullmatch(gpu_uuid):
            continue
        try:
            mem_mb = int(float(mem_raw))
        except ValueError:
            mem_mb = None
        slots.append(
            {
                "gpu_resource_id": f"{node_name}/{gpu_uuid}",
                "physical_gpu_uuid": gpu_uuid,
                "name": gpu_name,
                "memory_mb": mem_mb,
            }
        )
    return slots


_PIP_INDEX_CANDIDATES: tuple[str, ...] = (
    "https://pypi.org/simple",
    "https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple",
    "https://mirrors.aliyun.com/pypi/simple",
)
_PIP_INDEX_CACHE: tuple[float, str | None] | None = None
_PIP_INDEX_CACHE_TTL_SECONDS = 1800.0


def _resolve_fastest_pip_index_url() -> str | None:
    """Return an explicit or fastest reachable PyPI simple index URL.

    Safe with ``--require-hashes`` lockfiles because pip/uv verify SHA-256
    digests regardless of mirror origin. Set ``YOAO_AUTO_PIP_MIRROR=0`` to
    disable probing or ``YOAO_PIP_INDEX_URL`` / ``PIP_INDEX_URL`` to override.
    """
    global _PIP_INDEX_CACHE
    explicit = (
        os.environ.get("YOAO_PIP_INDEX_URL") or os.environ.get("PIP_INDEX_URL") or ""
    ).strip()
    if explicit:
        return explicit
    if os.environ.get("YOAO_AUTO_PIP_MIRROR", "1").strip().lower() in {
        "0",
        "false",
        "no",
        "off",
    }:
        return None
    now = time.monotonic()
    if (
        _PIP_INDEX_CACHE is not None
        and now - _PIP_INDEX_CACHE[0] < _PIP_INDEX_CACHE_TTL_SECONDS
    ):
        return _PIP_INDEX_CACHE[1]

    import concurrent.futures
    import urllib.request

    def _probe(url: str) -> tuple[float, str] | None:
        start = time.monotonic()
        req = urllib.request.Request(
            f"{url.rstrip('/')}/",
            method="HEAD",
            headers={"User-Agent": "yoao-plugin-deployer/1"},
        )
        try:
            with urllib.request.urlopen(req, timeout=1.5) as resp:
                if 200 <= getattr(resp, "status", 0) < 400:
                    return (time.monotonic() - start, url)
        except Exception:
            return None
        return None

    fastest: str | None = None
    try:
        with concurrent.futures.ThreadPoolExecutor(
            max_workers=len(_PIP_INDEX_CANDIDATES)
        ) as pool:
            results = [
                r for r in pool.map(_probe, _PIP_INDEX_CANDIDATES) if r is not None
            ]
        if results:
            results.sort(key=lambda item: item[0])
            best_url = results[0][1]
            if best_url != _PIP_INDEX_CANDIDATES[0]:
                fastest = best_url
    except Exception:
        fastest = None

    _PIP_INDEX_CACHE = (now, fastest)
    return fastest


def _stream_command(
    cmd: Sequence[str],
    *,
    on_log: LogCallback | None = None,
    timeout: int = 900,
    cwd: Path | None = None,
    env: Mapping[str, str] | None = None,
    failure_prefix: str = "命令执行失败",
) -> list[str]:
    proc = subprocess.Popen(
        list(cmd),
        cwd=str(cwd) if cwd is not None else None,
        env=dict(env) if env is not None else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    tail_lines: list[str] = []
    last_emitted = ""
    try:
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            parts = [
                seg.strip()
                for seg in raw_line.replace("\r", "\n").splitlines()
                if seg.strip()
            ]
            for seg in parts:
                tail_lines.append(seg)
                if len(tail_lines) > 60:
                    tail_lines.pop(0)
                if seg != last_emitted and on_log is not None:
                    on_log("stdout", seg)
                    last_emitted = seg
        returncode = proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        raise DeployerRunnerError(
            f"{failure_prefix}：执行超时（超过 {timeout} 秒）"
        ) from None
    if returncode != 0:
        stderr = " | ".join(tail_lines[-6:]).strip()
        raise DeployerRunnerError(
            f"{failure_prefix}：{stderr[-400:] or f'exit {returncode}'}"
        )
    return tail_lines


def _default_image_puller(image: str, on_log: LogCallback | None = None) -> None:
    _stream_command(
        ["docker", "--context", "default", "pull", image],
        on_log=on_log,
        timeout=900,
        failure_prefix="拉取镜像失败",
    )


def _safe_private_dir(path: Path) -> Path:
    abs_path = path.absolute()
    if os.name == "nt":
        os_primitives.ensure_private_state_dir(abs_path)
        return abs_path
    if abs_path.resolve() != abs_path:
        raise ValueError(f"Directory must not contain symlinks: {abs_path}")
    abs_path.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(abs_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if os.geteuid() not in {0, info.st_uid}:
            raise PermissionError(f"Owner mismatch on private directory: {abs_path}")
        os.fchmod(fd, 0o700)
    finally:
        os.close(fd)
    return abs_path


class _CatalogIdentity:
    """Check the selected source before I/O, then the actual target and inspected manifest."""

    def __init__(
        self,
        payload: Mapping[str, Any],
        mode: str,
        *,
        update: bool = False,
        allowed_git_hosts: Sequence[str] = (),
    ) -> None:
        prefix = "candidate_" if update else ""
        expected = payload.get("catalog_expected_identity")
        self.expected: Mapping[str, Any] = {}
        self.source_tier = str(payload.get("source_tier") or "third_party")
        self.offline = payload.get("offline") is True
        if mode == "uv_venv":
            self._bind_uv_source(payload, prefix, allowed_git_hosts)
        if payload.get("catalog_expected_identities") is not None:
            raise DeployerRunnerError(
                "尚未按远端平台选择唯一的目录制品", rolled_back=True
            )
        if expected is None:
            if mode == "uv_venv" or payload.get("catalog_verified_official"):
                raise DeployerRunnerError(
                    "缺少插件来源及目标身份证明", rolled_back=True
                )
            return
        if not isinstance(expected, Mapping):
            raise DeployerRunnerError("无效的目录制品证明", rolled_back=True)
        self.expected = expected
        ids = expected.get("expected_plugin_ids")
        if (
            not isinstance(ids, list)
            or not ids
            or not all(isinstance(pid, str) and pid.strip() for pid in ids)
        ):
            raise DeployerRunnerError("目录缺少有效的插件 ID", rolled_back=True)
        if expected.get("expected_execution_mode") != mode or not expected.get(
            "expected_target_device"
        ):
            raise DeployerRunnerError("目录目标运行模式或设备不匹配", rolled_back=True)
        if (
            payload.get("catalog_verified_official") is False
            and not expected.get("catalog_id")
            and not payload.get("catalog_id")
        ):
            if mode == "uv_venv":
                tree = expected.get("expected_source_tree_sha256")
                if (
                    tree is not None or (update and self.source_kind == "git_source")
                ) and not (
                    isinstance(tree, str) and re.fullmatch(r"[0-9a-f]{64}", tree)
                ):
                    raise DeployerRunnerError(
                        "候选源码缺少已确认的快照摘要", rolled_back=True
                    )
            return

        fields = [
            "catalog_id",
            "source_repo",
            "commit_sha",
            "content_hash",
            "expected_version",
            "expected_target_os",
            "expected_target_arch",
        ]
        if mode == "uv_venv":
            fields.extend(("expected_lockfile_sha256", "expected_source_tree_sha256"))
        else:
            fields.append("expected_image")
        for field in fields:
            if not isinstance(expected.get(field), str) or not expected[field].strip():
                raise DeployerRunnerError(f"官方目录证明缺少 {field}", rolled_back=True)
        if (
            payload.get("catalog_verified_official") is False
            or not re.fullmatch(r"[0-9a-f]{40}", expected["commit_sha"])
            or not re.fullmatch(r"[0-9a-f]{64}", expected["content_hash"])
        ):
            raise DeployerRunnerError("官方目录来源证明无效", rolled_back=True)
        if payload.get("catalog_id") and payload["catalog_id"].strip().lower() not in {
            expected["catalog_id"].lower(),
            *(pid.lower() for pid in ids),
        }:
            raise DeployerRunnerError("作业与官方目录插件 ID 不一致", rolled_back=True)
        if (
            update
            and payload.get("candidate_version")
            and payload["candidate_version"] != expected["expected_version"]
        ):
            raise DeployerRunnerError("候选版本与官方目录不一致", rolled_back=True)
        entrypoint = expected.get("expected_entrypoint")
        if (
            not isinstance(entrypoint, list)
            or not entrypoint
            or not all(isinstance(arg, str) and arg for arg in entrypoint)
        ):
            raise DeployerRunnerError("官方目录证明缺少入口命令", rolled_back=True)
        if mode == "uv_venv":
            if (
                self.source_kind != "git_source"
                or self.source != expected.get("expected_git_source")
                or self.source["repo"] != expected["source_repo"]
                or self.source["commit_sha"] != expected["commit_sha"]
                or not re.fullmatch(
                    r"[0-9a-f]{64}", expected["expected_source_tree_sha256"]
                )
                or not re.fullmatch(
                    r"[0-9a-f]{64}", expected["expected_lockfile_sha256"]
                )
                or not isinstance(expected.get("expected_extras"), list)
            ):
                raise DeployerRunnerError(
                    "插件源码来源或摘要与官方目录不一致", rolled_back=True
                )
        elif (
            not _OCI_DIGEST_RE.fullmatch(expected["expected_image"])
            or payload.get(prefix + "image") != expected["expected_image"]
        ):
            raise DeployerRunnerError(
                "镜像引用与官方目录锁定摘要不一致", rolled_back=True
            )

    def _bind_uv_source(
        self, payload: Mapping[str, Any], prefix: str, allowed_git_hosts: Sequence[str]
    ) -> None:
        from yoao._plugin_uv import GitPluginSource, UvPluginError, validate_git_source

        git = payload.get(prefix + "git_source")
        local = payload.get(prefix + "local_source")
        if (git is None) == (local is None) or any(
            key.startswith(prefix + "package_") for key in payload
        ):
            raise DeployerRunnerError(
                "仅允许一个 Git 或受控本地源码来源", rolled_back=True
            )
        self.source_kind = "git_source" if git is not None else "local_source"
        source = git if git is not None else local
        if not isinstance(source, Mapping):
            raise DeployerRunnerError("无效的插件源码来源", rolled_back=True)
        self.source = dict(source)
        if self.source_tier == "official":
            if payload.get("catalog_verified_official") is not True or git is None:
                raise DeployerRunnerError("缺少官方 Git 来源证明", rolled_back=True)
        elif (
            self.source_tier != "third_party"
            or payload.get("catalog_verified_official") is not False
            or payload.get("approved_source_snapshot") is not True
        ):
            raise DeployerRunnerError(
                "非官方源码快照须经管理员明确授权", rolled_back=True
            )
        if git is not None:
            if self.offline:
                raise DeployerRunnerError("离线安装禁止访问 Git 仓库", rolled_back=True)
            if set(source) != {"repo", "ref", "subdir", "commit_sha"} or not all(
                isinstance(value, str) and value.strip() for value in source.values()
            ):
                raise DeployerRunnerError(
                    "缺少完整的 Git 固定快照来源", rolled_back=True
                )
            try:
                repo, _, _, _ = validate_git_source(
                    GitPluginSource(**source), allowed_git_hosts=allowed_git_hosts
                )
                if urlparse(repo).scheme != "https":
                    raise UvPluginError("Git 来源必须使用 HTTPS")
            except UvPluginError as exc:
                raise DeployerRunnerError(str(exc), rolled_back=True) from None
        elif (
            set(source) - {"path", "source_tree_sha256", "offline_bundle_sha256"}
            or not isinstance(source.get("path"), str)
            or not source["path"].strip()
            or not isinstance(source.get("source_tree_sha256"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", source["source_tree_sha256"])
            or (
                "offline_bundle_sha256" in source
                and (
                    not isinstance(source["offline_bundle_sha256"], str)
                    or not re.fullmatch(
                        r"[0-9a-f]{64}", source["offline_bundle_sha256"]
                    )
                )
            )
        ):
            raise DeployerRunnerError(
                "本地来源缺少路径或有效快照摘要", rolled_back=True
            )

    def uv_metadata(
        self, validated: Any, tree: str, *, previous: Any = None
    ) -> dict[str, Any]:
        if (
            not re.fullmatch(r"[0-9a-f]{64}", tree)
            or self.expected.get("expected_source_tree_sha256", tree) != tree
            or self.source.get("source_tree_sha256", tree) != tree
        ):
            raise DeployerRunnerError(
                "源码快照摘要与已确认来源不匹配", rolled_back=True
            )
        self.check_manifest(validated.manifest, previous=previous, uv_package=validated)
        return {
            "source_kind": self.source_kind,
            self.source_kind: self.source,
            "source_tree_sha256": tree,
            "source_tier": self.source_tier,
            "selected_extras": list(validated.selected_extras),
            "device": validated.manifest.resource.device,
            "lockfile_sha256": validated.lockfile_sha256,
            "entrypoint": list(validated.manifest.entrypoint),
            "entrypoint_sha256": validated.entrypoint_sha256,
            "offline": self.offline or bool(self.source.get("offline_bundle_sha256")),
        }

    def check_target(self, target: Any) -> None:
        if self.expected and not _matches_catalog_target(self.expected, target):
            raise DeployerRunnerError(
                "目标机系统、架构、设备或运行模式与目录制品不匹配",
                rolled_back=True,
            )

    def check_remote_image(
        self, transfer: Any, inspected: Mapping[str, Any], *, previous: Any = None
    ) -> None:
        if transfer.verified_image_id != inspected["image_id"]:
            raise DeployerRunnerError("远端镜像 ID 在校验后已变更", rolled_back=True)
        if self.expected.get("catalog_id") and (
            transfer.verified_digest != self.expected["expected_image"].split("@")[1]
        ):
            raise DeployerRunnerError("远端镜像摘要与官方目录不一致", rolled_back=True)
        self.check_manifest(
            inspected["manifest"],
            previous=previous,
            image_os=inspected.get("os"),
            image_arch=inspected.get("architecture"),
        )

    def check_manifest(
        self,
        manifest: Any,
        *,
        previous: Any = None,
        uv_package: Any = None,
        image_os: str | None = None,
        image_arch: str | None = None,
    ) -> None:
        from yoao.plugin_artifact_cache import (
            normalize_target_arch,
            normalize_target_os,
        )

        if previous is not None and manifest.plugin_id != previous.plugin_id:
            prev_id = str(previous.plugin_id).strip().lower()
            next_id = str(manifest.plugin_id).strip().lower()
            expected_ids = {
                str(pid).strip().lower()
                for pid in (self.expected.get("expected_plugin_ids") or ())
                if str(pid).strip()
            }
            alias_groups = (
                frozenset({"ultralytics-yolo", "yolo", "yoao.yolo", "yolo-backend"}),
            )
            allowed_rename = (
                prev_id in expected_ids and next_id in expected_ids
            ) or any(prev_id in group and next_id in group for group in alias_groups)
            if not allowed_rename:
                raise DeployerRunnerError(
                    "候选制品 plugin_id 与当前安装插件不一致", rolled_back=True
                )
        if (
            previous is not None
            and uv_package is not None
            and manifest.weight_plan != previous.weight_plan
        ):
            raise DeployerRunnerError(
                "候选权重清单已变化，请另行安装并确认模型授权", rolled_back=True
            )
        expected = self.expected
        if not expected:
            return
        if manifest.plugin_id not in expected["expected_plugin_ids"]:
            raise DeployerRunnerError(
                "制品清单 plugin_id 与目录不匹配", rolled_back=True
            )
        if (
            manifest.execution_mode != expected["expected_execution_mode"]
            or manifest.resource.device != expected["expected_target_device"]
        ):
            raise DeployerRunnerError("制品清单运行模式或设备不匹配", rolled_back=True)
        if uv_package is not None and uv_package.declared_execution_mode != "uv_venv":
            raise DeployerRunnerError("源码未声明 uv_venv 运行模式", rolled_back=True)
        if not expected.get("catalog_id"):
            return
        if manifest.version != expected["expected_version"]:
            raise DeployerRunnerError("制品清单版本与官方目录不一致", rolled_back=True)
        if manifest.entrypoint != expected["expected_entrypoint"]:
            raise DeployerRunnerError("制品入口命令与官方目录不一致", rolled_back=True)
        if uv_package is not None:
            if manifest.capabilities != expected.get("permissions"):
                raise DeployerRunnerError(
                    "源码运行目标能力与官方目录不一致", rolled_back=True
                )
            if (
                expected.get("expected_python_version")
                and uv_package.python_requirement != expected["expected_python_version"]
            ):
                raise DeployerRunnerError(
                    "项目 Python 要求与官方目录不一致", rolled_back=True
                )
            if list(uv_package.system_dependencies) != expected.get(
                "expected_system_dependencies", []
            ):
                raise DeployerRunnerError("系统依赖与官方目录不一致", rolled_back=True)
            if list(uv_package.selected_extras) != expected["expected_extras"]:
                raise DeployerRunnerError(
                    "源码 extras 与官方目录不一致", rolled_back=True
                )
            if uv_package.lockfile_sha256 != expected["expected_lockfile_sha256"]:
                raise DeployerRunnerError(
                    "源码锁文件摘要与官方目录不一致", rolled_back=True
                )
        elif (
            manifest.artifact != expected["expected_image"]
            or not image_os
            or not image_arch
            or normalize_target_os(image_os)
            != normalize_target_os(expected["expected_target_os"])
            or normalize_target_arch(image_arch)
            != normalize_target_arch(expected["expected_target_arch"])
        ):
            raise DeployerRunnerError(
                "镜像摘要、系统或架构与官方目录不一致", rolled_back=True
            )


def _matches_catalog_target(expected: Mapping[str, Any], target: Any) -> bool:
    from yoao.plugin_artifact_cache import (
        normalize_target_arch,
        normalize_target_os,
        python_version_satisfies,
    )

    arch = expected.get("expected_target_arch")
    os_name = expected.get("expected_target_os")
    requirement = expected.get("expected_python_version")
    return (
        target.execution_mode == expected.get("expected_execution_mode")
        and target.device == expected.get("expected_target_device")
        and (not arch or normalize_target_arch(arch) == target.arch)
        and (not os_name or normalize_target_os(os_name) == target.os)
        and (
            target.execution_mode == "uv_venv"
            or not requirement
            or (
                bool(target.python_version)
                and python_version_satisfies(target.python_version, requirement)
            )
        )
    )


def _select_ssh_artifact(
    payload: Mapping[str, Any], target: Any, *, update: bool = False
) -> dict[str, Any]:
    prefix = "candidate_" if update else ""
    alternatives = payload["catalog_expected_identities"]
    if (
        not isinstance(alternatives, list)
        or not alternatives
        or not all(isinstance(item, Mapping) for item in alternatives)
        or payload.get(prefix + "local_source") is not None
        or payload.get("catalog_expected_identity") is not None
        or any(
            item.get(field) != alternatives[0].get(field)
            for item in alternatives[1:]
            for field in (
                "catalog_id",
                "source_repo",
                "commit_sha",
                "content_hash",
                "expected_version",
                "expected_plugin_ids",
            )
        )
    ):
        raise DeployerRunnerError("无效的 SSH 目录制品候选", rolled_back=True)
    field = "image" if target.execution_mode == "container" else "git_source"
    requested = payload.get(prefix + field)
    if not requested or not any(
        requested == item.get("expected_" + field) for item in alternatives
    ):
        raise DeployerRunnerError("SSH 作业制品不属于目录候选", rolled_back=True)
    matches = [item for item in alternatives if _matches_catalog_target(item, target)]
    if len(matches) != 1:
        raise DeployerRunnerError(
            "远端系统、架构及设备未匹配唯一目录制品", rolled_back=True
        )
    selected = dict(payload)
    del selected["catalog_expected_identities"]
    selected["catalog_expected_identity"] = matches[0]
    if field == "image":
        selected[prefix + field] = matches[0]["expected_image"]
    return selected


def _uv_result(receipt: Mapping[str, Any]) -> dict[str, Any]:
    kind = receipt.get("source_kind")
    if kind not in {"git_source", "local_source"}:
        return {}
    return {
        key: receipt[key]
        for key in (
            "source_kind",
            kind,
            "source_tree_sha256",
            "source_tier",
            "selected_extras",
            "device",
            "lockfile_sha256",
            "python_executable",
            "python_version",
        )
        if key in receipt
    }


def _record_uv_python(receipt: dict[str, Any], launch: Mapping[str, Any]) -> None:
    for key in ("python_executable", "python_version"):
        if launch.get(key):
            receipt[key] = launch[key]


def _public_launch(launch: Mapping[str, Any]) -> dict[str, Any]:
    return {
        key: value
        for key, value in launch.items()
        if key not in {"package_path", "lockfile_path", "wheels_dir"}
    }


def _ssh_uv_restart_fields(receipt: Mapping[str, Any]) -> dict[str, Any]:
    if receipt.get("execution_mode") != "uv_venv":
        return {}
    return {
        **_uv_result(receipt),
        "package_path": receipt["package_path"],
        "entrypoint": receipt["entrypoint"],
        "entrypoint_sha256": receipt["entrypoint_sha256"],
        "lockfile_sha256": receipt["lockfile_sha256"],
        "offline": receipt.get("offline", False),
    }


def _same_uv_snapshot(
    candidate: Mapping[str, Any], installed: Mapping[str, Any]
) -> bool:
    return all(
        candidate[key] == installed.get(key)
        for key in (
            "source_tree_sha256",
            "lockfile_sha256",
            "entrypoint_sha256",
            "device",
            "selected_extras",
            "source_tier",
        )
    )


def _verify_local_uv_snapshot(
    state_dir: Path,
    receipt: Mapping[str, Any],
    *,
    legacy_roots: Sequence[str | Path] = (),
) -> None:
    from yoao._plugin_uv import (
        UvPluginError,
        compute_source_tree_sha256,
        validate_package_within_allowed_roots,
        venv_python_path,
        verify_entrypoint_unchanged,
    )

    try:
        source = Path(receipt["package_dir"])
        lock = Path(receipt["lockfile_path"])
        venv = Path(receipt["venv_path"])
        legacy = not receipt.get("source_kind") and not receipt.get(
            "source_tree_sha256"
        )
        validate_package_within_allowed_roots(
            source, (state_dir, *legacy_roots) if legacy else (state_dir,)
        )
        if venv.parent != state_dir or venv.resolve() != venv:
            raise UvPluginError("虚拟环境不在实例私有目录中")
        if not legacy:
            if lock != source / "uv.lock" or compute_source_tree_sha256(
                source
            ) != receipt.get("source_tree_sha256"):
                raise UvPluginError("实例私有源码快照摘要已漂移，拒绝继续")
        else:
            python = venv_python_path(venv)
            launch = receipt["launch"]
            if (
                str(python) != launch.get("python_executable")
                or not python.is_file()
                or not os.access(python, os.X_OK)
                or (venv / ".yoao-lock-sha256").read_text().strip()
                != receipt["lockfile_sha256"]
                or subprocess.run(
                    [str(python), "-I", "-S", "--version"],
                    env={},
                    capture_output=True,
                    timeout=10,
                    check=False,
                ).returncode
                != 0
            ):
                raise UvPluginError("存量实例虚拟环境不可复用，拒绝停止或重建")
        if (
            not lock.is_relative_to(source)
            or lock.resolve() != lock
            or not lock.is_file()
        ):
            raise UvPluginError("实例锁文件路径无效")
        with lock.open("rb") as stream:
            if (
                hashlib.file_digest(stream, "sha256").hexdigest()
                != receipt["lockfile_sha256"]
            ):
                raise UvPluginError("实例锁文件摘要已漂移")
        verify_entrypoint_unchanged(
            source, receipt["entrypoint"], receipt["entrypoint_sha256"]
        )
    except (KeyError, OSError, UvPluginError, subprocess.TimeoutExpired) as exc:
        raise DeployerRunnerError(
            f"无法核验实例源码：{exc}", rolled_back=True
        ) from None


def _check_installed_uv_target(
    checked: Any, receipt: Mapping[str, Any], manifest: Any
) -> None:
    if (
        list(checked.selected_extras) != receipt["selected_extras"]
        or checked.manifest.resource.device != receipt["device"]
        or checked.lockfile_sha256 != receipt["lockfile_sha256"]
        or checked.entrypoint_sha256 != receipt["entrypoint_sha256"]
        or checked.manifest.plugin_id != manifest.plugin_id
        or checked.manifest.version != manifest.version
        or checked.manifest.weight_plan != manifest.weight_plan
        or manifest.entrypoint != receipt["entrypoint"]
        or manifest.lockfile_sha256 != receipt["lockfile_sha256"]
        or manifest.resource.device != receipt["device"]
    ):
        raise DeployerRunnerError(
            "实例源码或运行目标已漂移，拒绝继续", rolled_back=True
        )


def _ensure_local_uv_environment(
    state_dir: Path, source: dict[str, Any], *, restart: bool = False
) -> bool:
    from yoao._plugin_uv import (
        ensure_isolated_venv,
        validate_package_within_allowed_roots,
    )

    offline = bool(source.get("offline"))
    wheels = (
        validate_package_within_allowed_roots(Path(source["wheels_dir"]), [state_dir])
        if offline and source.get("wheels_dir")
        else None
    )
    venv = Path(source["venv_path"])
    cache = "official" if source["source_tier"] == "official" else "third-party"
    python, rebuilt = ensure_isolated_venv(
        venv,
        Path(source["package_dir"]),
        Path(source["lockfile_path"]),
        source["lockfile_sha256"],
        extras=source["selected_extras"],
        device=source["device"],
        source_tree_sha256=source["source_tree_sha256"],
        uv_cache_dir=_safe_private_dir(state_dir.parent / "uv-cache" / cache),
        offline=offline,
        wheels_dir=wheels,
        pip_index_url=None if offline or restart else _resolve_fastest_pip_index_url(),
    )
    source["python_executable"] = str(python)
    metadata = venv / ".yoao-venv-meta.json"
    if metadata.is_file():
        version = json.loads(metadata.read_text(encoding="utf-8")).get("pyvenv_version")
        if version:
            source["python_version"] = version
    return rebuilt


class PluginDeployerRunner:
    """Execute controlled container and uv deployments locally or over SSH."""

    def __init__(
        self,
        *,
        deployment: str,
        api_url: str,
        state_root: Path,
        allowed_image_hosts: Sequence[str],
        docker_network: str,
        allowed_ports: Sequence[int],
        store: Any = None,
        transport: JobTransport | None = None,
        available_gpus: Sequence[Mapping[str, Any]] = (),
        gpu_verify_keyring: Mapping[str, str] | None = None,
        endpoint_host: str = "127.0.0.1",
        hostname: str | None = None,
        api_client: Any = None,
        api_token: str | None = None,
        runtime: Any = None,
        deployment_factory: Callable[[Path], Any] | None = None,
        image_puller: Callable[..., None] | None = None,
        runner_id: str | None = None,
        node_id: str | None = None,
        host_boot_id_provider: Callable[[], str | None] | None = None,
        kernel_boot_time_provider: Callable[[], str | None] | None = None,
        container_observer: Callable[[], list[dict[str, Any]]] | None = None,
        allowed_build_roots: Sequence[str] = (),
        allowed_git_hosts: Sequence[str] | None = None,
        build_push_registries: Sequence[str] = (),
        sdk_source_dir: Path | None = None,
        plugin_sdk_source_dir: Path | None = None,
        sdk_wheels_dir: Path | None = None,
        port_prober: Callable[[Sequence[int]], list[int]] | None = None,
        registry_info_prober: Callable[[], list[str]] | None = None,
        catalog_prober: Callable[[Sequence[str]], list[dict[str, Any]]] | None = None,
        image_builder: Callable[[dict[str, Any], _JobProgressReporter], dict[str, Any]]
        | None = None,
        image_resolver: Callable[[str], str] | None = None,
        endpoint_prober: Callable[
            [int, str | None], tuple[Mapping[str, Any], Mapping[str, Any]]
        ]
        | None = None,
        reconcile_inspector: Callable[[dict[str, Any]], tuple[bool, str]] | None = None,
        retirement_checker: Callable[[str], None] | None = None,
        docker_prober: Callable[[], bool] | None = None,
        uv_prober: Callable[[], bool] | None = None,
        gpu_prober: Callable[[], Sequence[Mapping[str, Any]]] | None = None,
        driver_version_prober: Callable[[], str | None] | None = None,
        ssh_credential_consumer: Callable[..., dict[str, Any]] | None = None,
        ssh_client_factory: Callable[..., Any] | None = None,
        remote_endpoint_prober: Callable[
            [str, int, str | None], tuple[Mapping[str, Any], Mapping[str, Any]]
        ]
        | None = None,
        local_image_streamer: Callable[[str], Any] | None = None,
        in_flight_checker: Callable[[str], Mapping[str, Any]] | None = None,
        fixed_sample_runner: Callable[[str, str | None], Mapping[str, Any]]
        | None = None,
        cutover_executor: Callable[[str, str, bool], Mapping[str, Any]] | None = None,
    ) -> None:
        if not _DEPLOYMENT_RE.fullmatch(deployment):
            raise ValueError("Invalid deployment identifier")
        if not _NETWORK_RE.fullmatch(docker_network) or docker_network == "host":
            raise ValueError("An explicit non-host Docker network is required")
        hosts = [h.strip().lower() for h in allowed_image_hosts if h and h.strip()]
        if not hosts:
            raise ValueError("At least one allowed image host is required")
        ports = sorted({int(p) for p in allowed_ports if 1 <= int(p) <= 65535})
        if not ports:
            raise ValueError("At least one allowed port is required")
        if transport is None and store is None:
            raise ValueError("Either store or transport must be configured")

        self.deployment = deployment
        self.api_url = api_url.rstrip("/")
        self.store = store
        self.transport: JobTransport = (
            transport
            if transport is not None
            else LocalFileJobTransport(
                store,
                api_url=self.api_url,
                api_token=api_token,
            )
        )
        self.state_root = _safe_private_dir(Path(state_root))
        self.allowed_image_hosts = tuple(hosts)
        self.docker_network = docker_network
        self.allowed_ports = tuple(ports)
        self.available_gpus = [dict(slot) for slot in available_gpus]
        self._gpu_prober = gpu_prober
        self.gpu_verify_keyring = dict(gpu_verify_keyring or {})
        self.endpoint_host = endpoint_host.strip() or "127.0.0.1"
        self.hostname = (hostname or socket.gethostname()).strip() or None
        self.api_client = api_client
        self.api_token = api_token
        self.runtime = runtime
        self._deployment_factory = deployment_factory
        self._image_puller = image_puller or _default_image_puller
        self.runner_session_id = runner_id or str(uuid.uuid4())
        self.runner_id = self.runner_session_id
        self.node_id = str(uuid.UUID(str(node_id))) if node_id else None
        self._host_boot_id_provider = host_boot_id_provider
        self._kernel_boot_time_provider = kernel_boot_time_provider
        self._container_observer = container_observer
        self._bundle_export_available = True

        normalized_build_roots: set[str] = set()
        remote_roots: set[str] = set()
        for raw_root in allowed_build_roots:
            if not isinstance(raw_root, str) or not raw_root.strip():
                continue
            if os.name == "nt" and raw_root.strip().startswith("/"):
                remote = PurePosixPath(raw_root.strip())
                if (
                    not remote.name
                    or ".." in remote.parts
                    or "\\" in raw_root
                    or remote.anchor != "/"
                ):
                    raise ValueError(f"Invalid remote build root: {raw_root!r}")
                remote_roots.add(str(remote))
                continue
            candidate = Path(raw_root.strip()).expanduser()
            if not candidate.is_absolute():
                raise ValueError(
                    f"allowed_build_roots entry must be an absolute path: {raw_root!r}"
                )
            if candidate.parent == candidate:
                raise ValueError(
                    "allowed_build_roots must not include filesystem root '/'"
                )
            if candidate.exists():
                st = candidate.lstat()
                if not stat.S_ISDIR(st.st_mode) or (
                    os.name == "nt"
                    and st.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
                ):
                    raise ValueError(
                        f"allowed_build_roots entry must be a real non-symlink directory: {candidate}"
                    )
            resolved_root = candidate.resolve()
            if resolved_root.parent == resolved_root:
                raise ValueError(
                    f"allowed_build_roots entry resolves to filesystem root '/': {raw_root!r}"
                )
            normalized_build_roots.add(str(resolved_root))
        self.allowed_build_roots = tuple(sorted(normalized_build_roots))
        self._remote_build_roots = (
            tuple(sorted(remote_roots)) if os.name == "nt" else self.allowed_build_roots
        )
        self._advertised_build_roots = sorted(normalized_build_roots | remote_roots)
        self._git_build_enabled = allowed_git_hosts is not None
        if allowed_git_hosts is None:
            allowed_git_hosts = ("github.com",)
        self.allowed_git_hosts = tuple(
            sorted(
                {
                    h.strip().lower()
                    for h in allowed_git_hosts
                    if isinstance(h, str) and h.strip()
                }
            )
        )
        self.build_push_registries = tuple(
            sorted(
                {
                    r.strip().lower()
                    for r in build_push_registries
                    if isinstance(r, str) and r.strip()
                }
            )
        )
        self.sdk_source_dir = Path(sdk_source_dir).resolve() if sdk_source_dir else None
        self.plugin_sdk_source_dir = (
            Path(plugin_sdk_source_dir).resolve() if plugin_sdk_source_dir else None
        )
        self.sdk_wheels_dir = Path(sdk_wheels_dir).resolve() if sdk_wheels_dir else None
        self._use_real_host_probes = runtime is None
        self._port_prober = port_prober
        self._registry_info_prober = registry_info_prober
        self._catalog_prober = catalog_prober
        self._image_builder = image_builder
        self._image_resolver = image_resolver
        self._endpoint_prober = endpoint_prober
        self._reconcile_inspector = reconcile_inspector
        self._retirement_checker = retirement_checker
        self._docker_prober = docker_prober
        self._uv_prober = uv_prober
        self._driver_version_prober = driver_version_prober
        self._ssh_credential_consumer = ssh_credential_consumer
        self._ssh_client_factory = ssh_client_factory
        self._remote_endpoint_prober = remote_endpoint_prober
        self._local_image_streamer = local_image_streamer
        self._in_flight_checker = in_flight_checker
        self._fixed_sample_runner = fixed_sample_runner
        self._cutover_executor = cutover_executor
        self._cached_insecure_registries: list[str] = []
        self._insecure_cache_at = 0.0
        self._cached_catalog_images: list[dict[str, Any]] = []
        self._catalog_cache_at = 0.0
        self._data_channels: dict[tuple[str, str], _ActiveChannel] = {}
        self._heartbeat_lock = threading.Lock()
        self._last_heartbeat = 0.0
        from yoao.plugin_artifact_cache import (
            PluginArtifactCache,
            detect_local_target_machine,
        )

        local_target = detect_local_target_machine()
        self.host_os = local_target.os
        self.host_arch = local_target.arch
        self.python_version = local_target.python_version
        self.artifact_cache = PluginArtifactCache(self.state_root / "artifact-cache")

    def _runtime(self) -> Any:
        if self.runtime is None:
            from yoao.container_runtime import LocalDockerRuntime

            self.runtime = LocalDockerRuntime()
        return self.runtime

    def _make_deployment(self, state_dir: Path) -> Any:
        if self._deployment_factory is not None:
            return self._deployment_factory(state_dir)
        if self.api_client is None:
            raise DeployerRunnerError("未配置平台 API 客户端，无法执行插件部署")
        from yoao.plugin_deployment import LocalPluginDeployment

        return LocalPluginDeployment(
            self.api_client.plugins,
            self.api_url,
            state_dir,
            runtime=self._runtime(),
        )

    def _call_image_puller(self, image: str, reporter: _JobProgressReporter) -> None:
        try:
            self._image_puller(
                image, on_log=lambda s, line: reporter.log(line, stream=s)
            )
        except TypeError:
            self._image_puller(image)

    def _probe_registry_health_once(self, registry_id: str) -> None:
        """Trigger one platform health probe to populate health_meta before CUDA activation retry."""
        if not self.api_token:
            return
        try:
            import httpx

            with httpx.Client(
                base_url=self.api_url,
                headers={"Authorization": f"Bearer {self.api_token}"},
                timeout=15.0,
            ) as client:
                client.post(
                    f"/api/v1/admin/ml-integrations/registry/{registry_id}/health"
                )
        except Exception:
            pass

    def discover_owned_installations(self) -> dict[str, Path]:
        """Scan state_root for private non-symlink plugin receipt directories."""
        owned: dict[str, Path] = {}
        if not self.state_root.exists():
            return owned
        for child in sorted(self.state_root.iterdir()):
            try:
                st = child.lstat()
            except OSError:
                continue
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                continue
            receipt_path = child / "receipt.json"
            try:
                rst = receipt_path.lstat()
                if stat.S_ISLNK(rst.st_mode) or not stat.S_ISREG(rst.st_mode):
                    continue
                data = json.loads(receipt_path.read_text(encoding="utf-8"))
                inst_id = str(uuid.UUID(str(data.get("installation_id") or "")))
                if data.get("phase") == "retired":
                    continue
                owned[inst_id] = child
            except (OSError, ValueError, TypeError, KeyError):
                continue
        return owned

    def _current_occupied_ports(self) -> list[int]:
        if self._port_prober is not None:
            return sorted(set(self._port_prober(self.allowed_ports)))
        if not self._use_real_host_probes:
            return []
        return probe_occupied_ports(self.allowed_ports)

    def _current_insecure_registries(self) -> list[str]:
        now = time.monotonic()
        if now - self._insecure_cache_at < 60.0 and self._insecure_cache_at > 0:
            return list(self._cached_insecure_registries)
        if self._registry_info_prober is not None:
            self._cached_insecure_registries = list(self._registry_info_prober())
        elif self._use_real_host_probes:
            self._cached_insecure_registries = probe_docker_insecure_registries()
        else:
            self._cached_insecure_registries = []
        self._insecure_cache_at = now
        return list(self._cached_insecure_registries)

    def _current_catalog_images(self) -> list[dict[str, Any]]:
        now = time.monotonic()
        if now - self._catalog_cache_at < 30.0 and self._catalog_cache_at > 0:
            return list(self._cached_catalog_images)
        if self._catalog_prober is not None:
            self._cached_catalog_images = list(
                self._catalog_prober(self.allowed_image_hosts)
            )
        elif self._use_real_host_probes:
            self._cached_catalog_images = discover_catalog_images(
                self.allowed_image_hosts
            )
        else:
            self._cached_catalog_images = []
        self._catalog_cache_at = now
        return list(self._cached_catalog_images)

    @property
    def build_enabled(self) -> bool:
        return bool(
            self.allowed_build_roots
            or (self._git_build_enabled and self.allowed_git_hosts)
        ) and bool(self.build_push_registries or self.allowed_image_hosts)

    def reclaim_legacy_notification_containers(self) -> list[dict[str, str]]:
        reclaimed: list[dict[str, str]] = []
        root = self.state_root / "notification-channels"
        if not root.exists():
            return reclaimed
        for child in sorted(root.iterdir()):
            try:
                st = child.lstat()
            except OSError:
                continue
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                continue
            receipt_path = child / "receipt.json"
            try:
                rst = receipt_path.lstat()
                if stat.S_ISLNK(rst.st_mode) or not stat.S_ISREG(rst.st_mode):
                    continue
                data = json.loads(receipt_path.read_text(encoding="utf-8"))
            except (OSError, ValueError, TypeError):
                continue
            cid = str(data.get("channel_id") or "").strip()
            container_name = str(data.get("container_name") or "").strip()
            if not cid or not container_name or data.get("phase") == "retired":
                continue
            if data.get("deployment") and data.get("deployment") != self.deployment:
                continue
            subprocess.run(
                ["docker", "--context", "default", "rm", "-f", container_name],
                capture_output=True,
                text=True,
                timeout=20,
                check=False,
            )
            shutil.rmtree(child / "secrets", ignore_errors=True)
            data["phase"] = "retired"
            receipt_path.write_text(
                json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8"
            )
            reclaimed.append({"channel_id": cid, "container_name": container_name})
        return reclaimed

    def _detect_execution_capabilities(self) -> tuple[bool, bool, list[str]]:
        if self._docker_prober is not None:
            docker_ok = bool(self._docker_prober())
        elif not self._use_real_host_probes:
            docker_ok = True
        else:
            docker_ok = False
            if shutil.which("docker"):
                try:
                    proc = subprocess.run(
                        [
                            "docker",
                            "--context",
                            "default",
                            "info",
                            "--format",
                            "{{.ServerVersion}}",
                        ],
                        capture_output=True,
                        text=True,
                        timeout=4,
                        check=False,
                    )
                    docker_ok = proc.returncode == 0 and bool(proc.stdout.strip())
                except (OSError, subprocess.TimeoutExpired):
                    docker_ok = False
        if self._uv_prober is not None:
            uv_ok = bool(self._uv_prober())
        else:
            uv_ok = os.name != "nt" and bool(shutil.which("uv"))
        modes: list[str] = []
        if docker_ok:
            modes.append("container")
        if uv_ok:
            modes.append("uv_venv")
        return docker_ok, uv_ok, modes

    def discover_owned_ssh_targets(self) -> list[dict[str, Any]]:
        targets: list[dict[str, Any]] = []
        owned = self.discover_owned_installations()
        for inst_id, child in sorted(owned.items()):
            receipt_path = child / "receipt.json"
            try:
                data = json.loads(receipt_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if data.get("delivery_mode") != "ssh" or data.get("phase") == "retired":
                continue
            locator = data.get("ssh_target")
            if not isinstance(locator, Mapping):
                continue
            ssh_host = str(locator.get("ssh_host") or "").strip()
            ssh_username = str(locator.get("ssh_username") or "").strip()
            fingerprint = str(
                locator.get("expected_host_key_fingerprint") or ""
            ).strip()
            if not ssh_host or not ssh_username or not fingerprint:
                continue
            runtime_mode = (
                "uv_venv"
                if str(locator.get("runtime_mode") or data.get("execution_mode"))
                == "uv_venv"
                else "container"
            )
            auth_method = (
                "private_key"
                if locator.get("auth_method") == "private_key"
                else "password"
            )
            entry: dict[str, Any] = {
                "installation_id": inst_id,
                "pending_start_job_id": data.get("pending_start_job_id"),
                "ssh_host": ssh_host,
                "ssh_port": int(locator.get("ssh_port") or 22),
                "ssh_username": ssh_username,
                "expected_host_key_fingerprint": fingerprint,
                "auth_method": auth_method,
                "runtime_mode": runtime_mode,
                "host_port": int(
                    locator.get("host_port") or data.get("host_port") or 8000
                ),
                "last_verified_at": (
                    str(locator["last_verified_at"])
                    if isinstance(locator.get("last_verified_at"), str)
                    and locator["last_verified_at"].strip()
                    else None
                ),
            }
            raw_remote_node_id = locator.get("remote_node_id") or data.get(
                "remote_node_id"
            )
            if isinstance(raw_remote_node_id, str) and raw_remote_node_id.strip():
                entry["remote_node_id"] = raw_remote_node_id.strip()
            for plat_key in ("host_os", "host_arch", "python_version"):
                raw_val = locator.get(plat_key)
                if isinstance(raw_val, str) and raw_val.strip():
                    entry[plat_key] = raw_val.strip()
            targets.append(entry)
        return targets

    def _current_host_boot_id(self) -> str | None:
        if self._host_boot_id_provider is not None:
            raw = self._host_boot_id_provider()
            if not raw:
                return None
            try:
                return str(uuid.UUID(str(raw)))
            except ValueError:
                return None
        from yoao._plugin_docker import read_host_boot_id

        return read_host_boot_id()

    def _current_kernel_boot_time(self) -> str | None:
        if self._kernel_boot_time_provider is not None:
            return self._kernel_boot_time_provider()
        try:
            for line in Path("/proc/stat").read_text(encoding="utf-8").splitlines():
                if line.startswith("btime "):
                    ts = int(line.split()[1])
                    return datetime.fromtimestamp(ts, tz=UTC).isoformat()
        except (OSError, ValueError, IndexError):
            pass
        return None

    def _check_container_has_live_pids(self, container_id: str, running: bool) -> bool:
        if running:
            return True
        try:
            proc = subprocess.run(
                [
                    "docker",
                    "--context",
                    "default",
                    "inspect",
                    "--format",
                    "{{.State.Running}} {{.State.Pid}}",
                    container_id,
                ],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            if proc.returncode != 0:
                return True
            parts = proc.stdout.strip().split()
            if len(parts) < 2 or parts[0].lower() == "true" or int(parts[1]) > 0:
                return True
        except (OSError, ValueError, subprocess.TimeoutExpired):
            return True
        for pattern in (
            f"/sys/fs/cgroup/**/docker-{container_id}.scope/cgroup.procs",
            f"/sys/fs/cgroup/**/docker/{container_id}/cgroup.procs",
            f"/sys/fs/cgroup/pids/docker/{container_id}/cgroup.procs",
        ):
            for procs_file in Path("/").glob(pattern.lstrip("/")):
                try:
                    content = procs_file.read_text(encoding="utf-8").strip()
                    if content:
                        return True
                except OSError:
                    return True
        return False

    def _observe_owned_containers(
        self, current_host_boot_id: str | None, owned: Mapping[str, Path]
    ) -> list[dict[str, Any]]:
        if self._container_observer is not None:
            return list(self._container_observer())[:64]
        if not owned:
            return []
        inspect_container = getattr(self._runtime(), "inspect_container", None)
        if inspect_container is None:
            return []
        from yoao.errors import SDKError

        observations: list[dict[str, Any]] = []
        for inst_id, inst_dir in sorted(owned.items()):
            if len(observations) == 64:
                break
            receipt_path = inst_dir / "receipt.json"
            if not receipt_path.is_file():
                continue
            try:
                receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if (
                not isinstance(receipt, dict)
                or receipt.get("delivery_mode") == "ssh"
                or receipt.get("execution_mode") == "uv_venv"
            ):
                continue
            launch = receipt.get("launch")
            if not isinstance(launch, dict) or not isinstance(
                launch.get("container_id"), str
            ):
                continue
            recorded_boot = receipt.get("host_boot_id") or launch.get("host_boot_id")
            recorded_boot_str: str | None = None
            if isinstance(recorded_boot, str) and recorded_boot.strip():
                try:
                    recorded_boot_str = str(uuid.UUID(recorded_boot.strip()))
                except ValueError:
                    recorded_boot_str = None
            container_id = launch["container_id"]
            try:
                info = inspect_container(container_id=container_id)
            except (SDKError, OSError):
                continue
            if info is None:
                observations.append(
                    {
                        "installation_id": inst_id,
                        "container_id": container_id,
                        "image_id": launch.get("image_id"),
                        "running": False,
                        "status": "missing",
                        "exit_code": None,
                        "started_at": receipt.get("started_at"),
                        "finished_at": None,
                        "recorded_host_boot_id": recorded_boot_str,
                        "current_host_boot_id": current_host_boot_id,
                        "host_boot_changed": bool(
                            recorded_boot_str
                            and current_host_boot_id
                            and recorded_boot_str != current_host_boot_id
                        ),
                    }
                )
                continue
            st = info.state
            status_name = (
                "running"
                if st.running
                else ("dead" if st.dead else ("paused" if st.paused else "exited"))
            )
            observations.append(
                {
                    "installation_id": inst_id,
                    "container_id": info.container_id,
                    "image_id": info.image_id,
                    "running": bool(st.running),
                    "status": status_name,
                    "exit_code": st.exit_code,
                    "started_at": st.started_at,
                    "finished_at": st.finished_at,
                    "recorded_host_boot_id": recorded_boot_str,
                    "current_host_boot_id": current_host_boot_id,
                    "host_boot_changed": bool(
                        recorded_boot_str
                        and current_host_boot_id
                        and recorded_boot_str != current_host_boot_id
                    ),
                    "has_live_pids": (
                        self._check_container_has_live_pids(
                            info.container_id, bool(st.running)
                        )
                        if self._use_real_host_probes
                        else bool(st.running)
                    ),
                }
            )
        return observations

    def _heartbeat_payload(self) -> dict[str, Any]:
        owned = self.discover_owned_installations()
        ssh_targets = self.discover_owned_ssh_targets()
        docker_ok, uv_ok, execution_modes = self._detect_execution_capabilities()
        insecure_registries = (
            self._current_insecure_registries()
            if (docker_ok or self._registry_info_prober is not None)
            else []
        )
        catalog_images = (
            self._current_catalog_images()
            if (docker_ok or self._catalog_prober is not None)
            else []
        )
        self._refresh_available_gpus()
        host_boot_id = self._current_host_boot_id()
        observed_containers = (
            self._observe_owned_containers(host_boot_id, owned)
            if (docker_ok or self._container_observer is not None)
            else []
        )
        return {
            "timestamp": time.time(),
            "deployment": self.deployment,
            "node_id": self.node_id,
            "runner_id": self.runner_id,
            "runner_session_id": self.runner_session_id,
            "host_boot_id": host_boot_id,
            "kernel_boot_time": self._current_kernel_boot_time(),
            "observed_containers": observed_containers,
            "endpoint_host": self.endpoint_host,
            "hostname": self.hostname,
            "host_os": self.host_os,
            "host_arch": self.host_arch,
            "python_version": self.python_version,
            "transport": self.transport.transport_kind,
            "allowed_image_hosts": list(self.allowed_image_hosts),
            "docker_network": self.docker_network,
            "allowed_ports": list(self.allowed_ports),
            "occupied_ports": self._current_occupied_ports(),
            "available_gpus": list(self.available_gpus),
            "owned_installations": sorted(owned),
            "ssh_targets": ssh_targets,
            "supports_data_channels": bool(self.api_token),
            "docker_insecure_registries": insecure_registries,
            "docker_available": docker_ok,
            "uv_available": uv_ok,
            "execution_modes": execution_modes,
            "build_enabled": bool(docker_ok and self.build_enabled),
            "allowed_build_roots": self._advertised_build_roots,
            "allowed_git_hosts": list(self.allowed_git_hosts),
            "build_push_registries": list(self.build_push_registries),
            "catalog_images": catalog_images,
        }

    def write_heartbeat(
        self, *, recover: bool = False, acknowledge_jobs: Sequence[str] = ()
    ) -> dict[str, Any]:
        with self._heartbeat_lock:
            recorded = self.transport.report_heartbeat(
                self._heartbeat_payload(),
                recover=recover,
                acknowledge_jobs=acknowledge_jobs,
            )
            self._last_heartbeat = time.monotonic()
            return recorded

    def _keep_channel_owner_online(self, stop: threading.Event) -> None:
        while not stop.wait(10):
            if self._data_channels and time.monotonic() - self._last_heartbeat >= 10:
                try:
                    self.write_heartbeat()
                except (DeployerRunnerError, OSError):
                    sys.stderr.write("无法续期 SSH 通道所属部署节点的心跳。\n")

    def resolve_image_reference(
        self,
        raw_image: str,
        reporter: _JobProgressReporter | None = None,
        *,
        target_os: str | None = None,
        target_arch: str | None = None,
        target_device: str | None = None,
    ) -> str:
        from yoao.plugin_artifact_cache import (
            normalize_target_arch,
            normalize_target_os,
        )

        cleaned = raw_image.strip()
        if not cleaned:
            raise DeployerRunnerError("必须提供容器镜像引用", rolled_back=True)
        try:
            host = extract_oci_registry_host_any(cleaned)
        except ValueError as exc:
            raise DeployerRunnerError(str(exc), rolled_back=True) from None
        if host not in self.allowed_image_hosts:
            raise DeployerRunnerError(
                f"镜像仓库主机 {host!r} 不在部署节点允许的镜像源白名单中",
                rolled_back=True,
            )
        if _OCI_DIGEST_RE.fullmatch(cleaned):
            return validate_digest_pinned_image(cleaned, self.allowed_image_hosts)

        effective_os = normalize_target_os(target_os or self.host_os)
        effective_arch = normalize_target_arch(target_arch or self.host_arch)

        last_seg = cleaned.rsplit("/", 1)[-1]
        normalized_tag_ref = cleaned if ":" in last_seg else f"{cleaned}:latest"

        if self._image_resolver is not None:
            import inspect

            sig = inspect.signature(self._image_resolver)
            resolver_kwargs: dict[str, Any] = {}
            if "target_os" in sig.parameters:
                resolver_kwargs["target_os"] = effective_os
            if "target_arch" in sig.parameters:
                resolver_kwargs["target_arch"] = effective_arch
            if "target_device" in sig.parameters and target_device is not None:
                resolver_kwargs["target_device"] = target_device
            resolved_candidate = self._image_resolver(
                normalized_tag_ref, **resolver_kwargs
            ).strip()
            pinned = validate_digest_pinned_image(
                resolved_candidate, self.allowed_image_hosts
            )
            if reporter is not None:
                reporter.log(
                    f"已按目标平台 {effective_os}/{effective_arch} 将镜像标签 {normalized_tag_ref} 解析为不可变摘要：{pinned}",
                    stream="system",
                    phase="validating",
                )
            return pinned

        for item in self._current_catalog_images():
            repo_tag = str(item.get("repo_tag") or "").strip()
            candidate_img = str(item.get("image") or "").strip()
            item_arch = item.get("architecture") or item.get("target_arch")
            if (
                isinstance(item_arch, str)
                and item_arch.strip()
                and normalize_target_arch(item_arch) != effective_arch
            ):
                continue
            if (
                repo_tag
                and repo_tag.lower() == normalized_tag_ref.lower()
                and _OCI_DIGEST_RE.fullmatch(candidate_img)
            ):
                pinned = validate_digest_pinned_image(
                    candidate_img, self.allowed_image_hosts
                )
                if reporter is not None:
                    reporter.log(
                        f"已从节点目录缓存将 {normalized_tag_ref}（{effective_os}/{effective_arch}）锁定为摘要：{pinned}",
                        stream="system",
                        phase="validating",
                    )
                return pinned

        if self._use_real_host_probes:
            try:
                import asyncio
                from app.services.plugin_image_resolver import (
                    TargetUnsupportedImageError,
                    resolve_oci_image_reference,
                )

                resolved_doc = asyncio.run(
                    resolve_oci_image_reference(
                        normalized_tag_ref,
                        allowed_image_hosts=list(self.allowed_image_hosts),
                        cached_images=self._current_catalog_images(),
                        target_os=effective_os,
                        target_arch=effective_arch,
                        target_device=target_device,
                    )
                )
                pinned = validate_digest_pinned_image(
                    str(resolved_doc["resolved_image"]), self.allowed_image_hosts
                )
                if reporter is not None:
                    reporter.log(
                        f"已通过 OCI 仓库清单按目标平台 {effective_os}/{effective_arch} 将 {normalized_tag_ref} 锁定为摘要：{pinned}",
                        stream="system",
                        phase="validating",
                    )
                return pinned
            except TargetUnsupportedImageError as exc:
                raise DeployerRunnerError(str(exc), rolled_back=True) from None
            except Exception:
                pass

            for pull_first in (False, True):
                if pull_first:
                    self._call_image_puller(
                        normalized_tag_ref, reporter
                    ) if reporter else _default_image_puller(normalized_tag_ref)
                insp = subprocess.run(
                    [
                        "docker",
                        "--context",
                        "default",
                        "image",
                        "inspect",
                        "--format",
                        "{{json .RepoDigests}}",
                        normalized_tag_ref,
                    ],
                    capture_output=True,
                    text=True,
                    timeout=15,
                    check=False,
                )
                if insp.returncode == 0 and insp.stdout.strip():
                    try:
                        digests = json.loads(insp.stdout)
                    except ValueError:
                        digests = []
                    for item_digest in digests if isinstance(digests, list) else []:
                        if isinstance(item_digest, str) and _OCI_DIGEST_RE.fullmatch(
                            item_digest.strip()
                        ):
                            try:
                                pinned = validate_digest_pinned_image(
                                    item_digest.strip(), self.allowed_image_hosts
                                )
                            except ValueError:
                                continue
                            if reporter is not None:
                                reporter.log(
                                    f"已通过本机 Docker 摘要锁定 {normalized_tag_ref} -> {pinned}",
                                    stream="system",
                                    phase="validating",
                                )
                            return pinned

        raise DeployerRunnerError(
            f"无法将容器镜像标签 {normalized_tag_ref!r} 解析为不可变 @sha256 摘要",
            rolled_back=True,
        )

    def _docker_container_exists_by_name(self, container_name: str) -> bool | None:
        if not self._use_real_host_probes:
            return None
        try:
            proc = subprocess.run(
                [
                    "docker",
                    "--context",
                    "default",
                    "inspect",
                    "--format",
                    "{{.Id}}",
                    container_name,
                ],
                capture_output=True,
                text=True,
                timeout=8,
                check=False,
            )
        except OSError:
            return None
        return proc.returncode == 0 and bool(proc.stdout.strip())

    def _inspect_pending_job_for_reconcile(
        self, job: Mapping[str, Any]
    ) -> tuple[bool, str]:
        if self._reconcile_inspector is not None:
            return self._reconcile_inspector(dict(job))

        phase = str(job.get("phase") or "")
        action = str(job.get("action") or "")
        payload = job.get("payload") if isinstance(job.get("payload"), Mapping) else {}

        if phase in {
            "queued",
            "validating",
            "pulling",
            "describing",
            "building",
            "pushing",
        }:
            raw_port = payload.get("host_port")
            if isinstance(raw_port, int) and raw_port in self._current_occupied_ports():
                return (
                    False,
                    f"Runner 重启对账：任务虽中断于 {phase} 阶段，但端口 {raw_port} 当前被占用，保留 requires_inspection 等待人工核实。",
                )
            return (
                True,
                f"Runner 重启对账：任务中断于容器创建前（phase={phase}），宿主机端口与收据状态已确认干净，自动解除核查锁。",
            )

        if action == "deploy_inference_container":
            target_port = payload.get("host_port")
            target_name = str(payload.get("name") or "").strip()
            matched_dirs: list[tuple[Path, dict[str, Any]]] = []
            if self.state_root.exists():
                for child in sorted(self.state_root.iterdir()):
                    if not child.is_dir() or child.is_symlink():
                        continue
                    rp = child / "receipt.json"
                    if not rp.is_file() or rp.is_symlink():
                        continue
                    try:
                        rdata = json.loads(rp.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        continue
                    cfg = (
                        rdata.get("config")
                        if isinstance(rdata.get("config"), Mapping)
                        else {}
                    )
                    if (
                        isinstance(target_port, int)
                        and cfg.get("host_port") == target_port
                    ) or (target_name and cfg.get("name") == target_name):
                        matched_dirs.append((child, rdata))
            if (
                isinstance(target_port, int)
                and target_port in self._current_occupied_ports()
            ):
                return (
                    False,
                    f"Runner 重启对账：目标宿主端口 {target_port} 仍被占用，保留 requires_inspection 禁止盲目重试。",
                )
            for sdir, rdata in matched_dirs:
                inst_id = str(rdata.get("installation_id") or "").strip()
                if (
                    rdata.get("requires_inspection")
                    or rdata.get("launch")
                    or rdata.get("launch_attempted")
                ):
                    return (
                        False,
                        f"Runner 重启对账：检测到实例 {inst_id or sdir.name} 已进入启动或待核查阶段，保留 requires_inspection 等待核查。",
                    )
                exists = (
                    self._docker_container_exists_by_name(f"yoao-plugin-{inst_id}")
                    if inst_id
                    else None
                )
                if exists is not False:
                    return (
                        False,
                        f"Runner 重启对账：无法证明容器 yoao-plugin-{inst_id} 未残留，保留 requires_inspection。",
                    )
                noop_reporter = _JobProgressReporter(
                    self.transport,
                    dict(job),
                    deployment=self.deployment,
                    runner_id=self.runner_id,
                )
                if not inst_id or not self._cancel_prepared_installation(
                    inst_id, noop_reporter
                ):
                    return (
                        False,
                        f"Runner 重启对账：未激活预留 {inst_id or sdir.name} 未能自动撤销，保留 requires_inspection。",
                    )
                shutil.rmtree(sdir, ignore_errors=True)
            if not matched_dirs and not self._use_real_host_probes:
                return (
                    False,
                    "Runner 重启对账：缺少宿主机实时容器探针证据，保留 requires_inspection 等待核查。",
                )
            return (
                True,
                "Runner 重启对账：已确认无残留容器与未决收据，自动解除核查锁。",
            )

        if action == "deploy_inference_uv":
            from yoao._plugin_uv import (
                find_process_tree_members,
                verify_process_identity,
            )

            target_port = payload.get("host_port")
            if (
                isinstance(target_port, int)
                and target_port in self._current_occupied_ports()
            ):
                return (
                    False,
                    f"Runner 重启对账：目标宿主端口 {target_port} 仍被占用，保留 requires_inspection 禁止盲目重试。",
                )
            matched_uv: list[tuple[Path, dict[str, Any]]] = []
            if self.state_root.exists():
                for child in sorted(self.state_root.iterdir()):
                    if not child.is_dir() or child.is_symlink():
                        continue
                    rp = child / "receipt.json"
                    if not rp.is_file() or rp.is_symlink():
                        continue
                    try:
                        rdata = json.loads(rp.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        continue
                    if rdata.get("execution_mode") == "uv_venv" and (
                        isinstance(target_port, int)
                        and rdata.get("host_port") == target_port
                    ):
                        matched_uv.append((child, rdata))
            for sdir, rdata in matched_uv:
                inst_id = str(rdata.get("installation_id") or "").strip()
                if rdata.get("requires_inspection"):
                    return (
                        False,
                        f"Runner 重启对账：uv 实例 {inst_id or sdir.name} 处于待核查状态，保留 requires_inspection。",
                    )
                launch = rdata.get("launch")
                if isinstance(launch, Mapping) and launch.get("pid"):
                    pid = int(launch["pid"])
                    pgid = (
                        int(launch["pgid"]) if launch.get("pgid") is not None else None
                    )
                    alive, _reason = verify_process_identity(
                        pid=pid,
                        pgid=pgid,
                        expected_start_ticks=launch.get("start_ticks"),
                        expected_venv_path=str(launch.get("venv_path") or ""),
                        expected_host_boot_id=rdata.get("host_boot_id"),
                    )
                    if alive or find_process_tree_members(pid, pgid):
                        return (
                            False,
                            f"Runner 重启对账：uv 进程组 (PID={pid}/PGID={pgid}) 仍在运行，保留 requires_inspection。",
                        )
            return (
                True,
                "Runner 重启对账：已确认无残留 uv 受管进程与端口占用，自动解除核查锁。",
            )

        if action == "start_inference_container":
            from httpx import HTTPError
            from yoao.errors import SDKError

            inst_id = str(payload.get("installation_id") or "")
            try:
                _, state_dir, receipt = self._require_owned_state(inst_id)
                if (
                    receipt.get("delivery_mode") != "ssh"
                    and receipt.get("execution_mode", "container") == "container"
                    and receipt.get("restart_candidate")
                ):
                    confirmed = self._make_deployment(state_dir).restart(
                        expected_revision=payload.get("expected_revision"),
                        expected_launch_identity=payload.get(
                            "expected_launch_identity"
                        ),
                        reconcile_only=True,
                    )
                    return (
                        True,
                        f"Runner 重启对账：已确认实例 {inst_id} 的新容器与平台激活记录一致（修订 {confirmed.installation.revision}），已恢复本地收据。",
                    )
            except (
                SDKError,
                HTTPError,
                OSError,
                RuntimeError,
                ValueError,
                KeyError,
            ) as exc:
                return (
                    False,
                    f"Runner 重启对账：无法确认实例 {inst_id} 的容器启动身份（{exc}），保留 requires_inspection。",
                )

        if action in {"stop_inference_container", "retire_inference_container"}:
            inst_id = str(payload.get("installation_id") or "").strip()
            if not inst_id:
                return (
                    False,
                    "Runner 重启对账：缺少目标 installation_id，保留 requires_inspection。",
                )
            owned = self.discover_owned_installations()
            sdir = owned.get(inst_id)
            rdata: dict[str, Any] = {}
            if sdir is not None:
                try:
                    rdata = json.loads(
                        (sdir / "receipt.json").read_text(encoding="utf-8")
                    )
                except (OSError, ValueError):
                    rdata = {}
                if rdata.get("requires_inspection"):
                    return (
                        False,
                        f"Runner 重启对账：本地收据标记实例 {inst_id} 需要宿主机核查，保留 requires_inspection。",
                    )
            if rdata.get("execution_mode") == "uv_venv":
                from yoao._plugin_uv import (
                    find_process_tree_members,
                    verify_process_identity,
                )

                launch = rdata.get("launch")
                if isinstance(launch, Mapping) and launch.get("pid"):
                    pid = int(launch["pid"])
                    pgid = (
                        int(launch["pgid"]) if launch.get("pgid") is not None else None
                    )
                    alive, _reason = verify_process_identity(
                        pid=pid,
                        pgid=pgid,
                        expected_start_ticks=launch.get("start_ticks"),
                        expected_venv_path=str(launch.get("venv_path") or ""),
                        expected_host_boot_id=rdata.get("host_boot_id"),
                    )
                    if alive or find_process_tree_members(pid, pgid):
                        return (
                            False,
                            f"Runner 重启对账：受管 uv 进程组 (PID={pid}/PGID={pgid}) 仍存在，保留 requires_inspection。",
                        )
                if action == "retire_inference_container" and sdir is not None:
                    return (
                        False,
                        f"Runner 重启对账：uv 实例 {inst_id} 尚未完成平台退役闭环，保留 requires_inspection。",
                    )
                return (
                    True,
                    f"Runner 重启对账：已确认受管 uv 进程组 {inst_id} 已退出且无残留，自动解除核查锁。",
                )
            exists = self._docker_container_exists_by_name(f"yoao-plugin-{inst_id}")
            if exists is not False:
                return (
                    False,
                    f"Runner 重启对账：容器 yoao-plugin-{inst_id} 仍存在或状态未知，保留 requires_inspection。",
                )
            if action == "retire_inference_container" and sdir is not None:
                return (
                    False,
                    f"Runner 重启对账：实例 {inst_id} 尚未完成平台退役闭环，保留 requires_inspection。",
                )
            return (
                True,
                f"Runner 重启对账：已确认容器 yoao-plugin-{inst_id} 已退出且无残留，自动解除核查锁。",
            )

        if action in {"deploy_inference_ssh", "manage_inference_ssh"}:
            job_id_str = str(job.get("id") or "")
            matched_ssh: list[tuple[Path, dict[str, Any]]] = []
            if self.state_root.exists():
                for child in sorted(self.state_root.iterdir()):
                    if not child.is_dir() or child.is_symlink():
                        continue
                    rp = child / "receipt.json"
                    if not rp.is_file() or rp.is_symlink():
                        continue
                    try:
                        rdata = json.loads(rp.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        continue
                    if rdata.get("delivery_mode") != "ssh":
                        continue
                    if (
                        job_id_str
                        and (
                            rdata.get("job_id") == job_id_str
                            or rdata.get("install_job_id") == job_id_str
                            or rdata.get("pending_start_job_id") == job_id_str
                        )
                    ) or (
                        payload.get("installation_id")
                        and rdata.get("installation_id")
                        == str(payload.get("installation_id"))
                    ):
                        matched_ssh.append((child, rdata))
            for sdir, rdata in matched_ssh:
                inst_id = str(rdata.get("installation_id") or "").strip()
                if (
                    rdata.get("requires_inspection")
                    or rdata.get("launch")
                    or rdata.get("launch_attempted")
                ):
                    return (
                        False,
                        f"Runner 重启对账：SSH 远端受管实例 {inst_id or sdir.name} 无持久 SSH 凭据，保留 requires_inspection 等待重新授权对账。",
                    )
                noop_reporter = _JobProgressReporter(
                    self.transport,
                    dict(job),
                    deployment=self.deployment,
                    runner_id=self.runner_id,
                )
                if not inst_id or not self._cancel_prepared_installation(
                    inst_id, noop_reporter
                ):
                    return (
                        False,
                        f"Runner 重启对账：未拉起的 SSH 预留 {inst_id or sdir.name} 未能自动撤销，保留 requires_inspection。",
                    )
                shutil.rmtree(sdir, ignore_errors=True)
                (self.state_root / "ssh-targets" / f"{inst_id}.json").unlink(
                    missing_ok=True
                )
            if not matched_ssh:
                return (
                    False,
                    f"Runner 重启对账：SSH 操作中断于 {phase} 阶段，缺少匹配的收据，保留 requires_inspection 等待核实。",
                )
            return (
                True,
                "Runner 重启对账：未发起远端拉起的 SSH 预留已安全撤销，自动解除核查锁。",
            )

        return (
            False,
            f"Runner 重启对账：动作 {action} 中断于 {phase} 阶段，保留 requires_inspection 等待人工核实。",
        )

    def _finish_blue_green_retirement(
        self, inst_id: str, state_dir: Path, execution_mode: str, revision: int
    ) -> None:
        if (
            execution_mode not in {"container", "uv_venv"}
            or state_dir.parent != self.state_root
            or state_dir.resolve() != state_dir
            or inst_id in self.discover_owned_installations()
        ):
            raise DeployerRunnerError("平台退役记录与旧实例本地收据不符，保留核查锁。")
        if not state_dir.exists():
            return

        receipt_path = state_dir / "receipt.json"
        if receipt_path.is_symlink():
            raise DeployerRunnerError("旧实例退役收据不能是符号链接。")
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        if (
            receipt.get("installation_id") != inst_id
            or receipt.get("phase") != "retired"
            or receipt.get("requires_inspection")
            or receipt.get("delivery_mode") == "ssh"
            or receipt.get("execution_mode", "container") != execution_mode
        ):
            raise DeployerRunnerError("无法确认旧实例已在本地退役，保留核查锁。")
        if execution_mode == "container":
            proof = receipt["quiescence"]
            if (
                proof["revision"] != revision - 1
                or proof["launch"] != receipt["launch"]
            ):
                raise DeployerRunnerError("旧容器停止凭据与退役修订不符，保留核查锁。")
            owner = f"installation:{inst_id}"
            if owner in self.artifact_cache.list_owner_refs():
                self.artifact_cache.release_owner_refs(owner)
        shutil.rmtree(state_dir)

    def _reconcile_update(
        self, job: Mapping[str, Any]
    ) -> tuple[bool, str, dict[str, Any] | None]:
        job_id = job["id"]
        path = self.state_root / "update-jobs" / f"{job_id}.json"
        try:
            ledger = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False, "更新记录缺失或不可读，保留核查锁。", None
        if not isinstance(ledger, dict) or ledger.get("job_id") != job_id:
            return False, "更新记录与原作业不一致，保留核查锁。", None
        phase = ledger.get("cutover_phase")
        prev_id = ledger.get("previous_installation_id")
        cand_id = ledger.get("candidate_installation_id")
        if not prev_id or prev_id != job["payload"].get("installation_id"):
            return False, "更新记录与原实例不一致，保留核查锁。", None
        if phase == "halt_failed_pending":
            halted, error = self._halt_previous_installation_traffic(prev_id)
            if not halted:
                return False, f"原实例仍未确认停流（{error}），保留核查锁。", None
            return self._reconciled_rollback(
                job_id,
                prev_id,
                cand_id,
                halted=True,
                verified_clean=ledger.get("candidate_cleanup_pending") is False,
            )
        if phase == "restoring_previous":
            try:
                return self._reconcile_previous_restore(job, ledger)
            except Exception as exc:
                return False, f"恢复原实例未完成（{exc}），保留核查锁。", None
        if (
            phase
            not in {
                "smoke_testing",
                "switching_routing",
                "cutover_uncertain",
                "cutover_committed",
                "cutover_abandoned",
            }
            or not cand_id
        ):
            return False, f"更新中断于 {phase}，保留原作业与核查锁。", None

        try:
            status = self._query_cutover_status(
                job_id=job_id,
                previous_installation_id=prev_id,
                candidate_installation_id=cand_id,
                abandon=phase
                in {"smoke_testing", "switching_routing", "cutover_uncertain"},
            )
            if (
                not status["evidence_consistent"]
                or (phase == "cutover_committed" and not status["committed"])
                or (phase == "cutover_abandoned" and not status["abandoned"])
            ):
                return False, f"切流 {phase} 仍未决，保留两个实例与核查锁。", None
            identity = {
                "job_id": job_id,
                "previous_installation_id": prev_id,
                "candidate_installation_id": cand_id,
            }
            if status["abandoned"]:
                if phase == "smoke_testing" and ledger.get("delivery_mode") == "local":
                    return self._reconcile_interrupted_smoke(job, ledger, status)
                self._write_update_job_ledger(
                    job_id, {"cutover_phase": "cutover_abandoned"}
                )
                return (
                    False,
                    "平台已终止切流，请核查候选清理与原版本运行状态。",
                    {
                        **identity,
                        "outcome": "cutover_abandoned",
                        "requires_inspection": True,
                    },
                )

            result = status["cutover_result"]
            self._write_update_job_ledger(
                job_id, {"cutover_phase": "cutover_committed", "cutover_result": result}
            )
            committed = {
                **identity,
                "outcome": "cutover_committed",
                "active_installation_id": cand_id,
                "routing_switches": 1,
                "migrated_project_ids": result["migrated_project_ids"],
                "requires_inspection": True,
            }
            _, _, candidate = self._require_owned_state(cand_id)
            committed.update(_uv_result(candidate))
            if ledger.get("delivery_mode") == "ssh":
                return (
                    False,
                    "切流已提交，需重新授权 SSH 核查旧实例排空与退役。",
                    committed,
                )
            if ledger.get("delivery_mode") != "local":
                return False, "切流已提交，缺少部署方式，保留核查锁。", committed
            if not result["previous_retired"]:
                idle = self._check_installation_in_flight(prev_id)
                if idle.get("idle") is not True or idle.get("in_flight_jobs") != 0:
                    return False, "切流已提交，原实例仍在排空，保留旧任务。", committed
                _, old_dir, receipt = self._require_owned_state(prev_id)
                if receipt.get("delivery_mode") == "ssh":
                    return False, "远端收据与本地更新记录不符，保留核查锁。", committed
                if ledger.get("execution_mode") == "uv_venv":
                    reporter = _JobProgressReporter(
                        self.transport,
                        dict(job),
                        deployment=self.deployment,
                        runner_id=self.runner_id,
                    )
                    self._stop_uv_inference(
                        prev_id,
                        old_dir,
                        receipt,
                        reporter,
                        retire=True,
                        expected_revision=result["previous_revision"],
                    )
                elif ledger.get("execution_mode") == "container":
                    self._make_deployment(old_dir).uninstall(
                        expected_revision=result["previous_revision"]
                    )
                    self.artifact_cache.release_owner_refs(f"installation:{prev_id}")
                else:
                    return False, "无法确认原实例运行方式，保留核查锁。", committed
                shutil.rmtree(old_dir)
            elif ledger.get("strategy") == "blue_green":
                self._finish_blue_green_retirement(
                    prev_id,
                    Path(ledger["previous_state_dir"]),
                    ledger["execution_mode"],
                    result["previous_revision"],
                )
            message = "已核实切流提交并完成原实例退役，未重复切流。"
            return (
                True,
                message,
                {
                    **committed,
                    "outcome": "succeeded",
                    "status": "succeeded",
                    "installation_id": cand_id,
                    "previous_retired": True,
                    "requires_inspection": False,
                    "message": message,
                },
            )
        except Exception as exc:
            return False, f"切流 {phase} 对账未完成（{exc}），保留核查锁。", None

    def _reconciled_rollback(
        self,
        job_id: str,
        prev_id: str,
        cand_id: str | None,
        *,
        halted: bool,
        verified_clean: bool = True,
    ) -> tuple[bool, str, dict[str, Any]]:
        outcome = "rollback_failed_halted" if halted else "rolled_back"
        message = (
            "原版本恢复复测未通过，已核实停止业务流量并告警。"
            if halted
            else "已核实候选未切流并恢复原版本，固定样本复测通过。"
        )
        return (
            verified_clean,
            message,
            {
                "job_id": job_id,
                "previous_installation_id": prev_id,
                "candidate_installation_id": cand_id,
                "active_installation_id": None if halted else prev_id,
                "outcome": outcome,
                "status": outcome,
                "requires_inspection": not verified_clean,
                "traffic_halted": halted,
                "alert_required": halted,
                "rolled_back": not halted,
                "message": message,
            },
        )

    def _reconcile_interrupted_smoke(
        self,
        job: Mapping[str, Any],
        ledger: Mapping[str, Any],
        status: Mapping[str, Any],
    ) -> tuple[bool, str, dict[str, Any] | None]:
        job_id = job["id"]
        cand_id = ledger["candidate_installation_id"]
        old_revision = ledger.get("previous_expected_revision")
        if type(old_revision) is not int or old_revision != status.get(
            "previous_revision"
        ):
            return False, "原实例修订已变更，禁止自动恢复。", None
        mode = ledger.get("execution_mode")
        _, cand_dir, receipt = self._require_owned_state(cand_id)
        if (
            str(cand_dir) != ledger.get("candidate_state_dir")
            or receipt.get("delivery_mode") == "ssh"
        ):
            return False, "更新记录与受管收据不一致，禁止自动清理。", None
        reporter = _JobProgressReporter(
            self.transport,
            dict(job),
            deployment=self.deployment,
            runner_id=self.runner_id,
        )
        if mode == "uv_venv":
            self._stop_uv_inference(
                cand_id,
                cand_dir,
                receipt,
                reporter,
                retire=True,
                expected_revision=status["candidate_revision"],
            )
        elif mode == "container":
            self._make_deployment(cand_dir).uninstall(
                expected_revision=status["candidate_revision"]
            )
            self.artifact_cache.release_owner_refs(f"installation:{cand_id}")
        else:
            return False, "候选运行方式不明，禁止自动清理。", None
        ledger = self._write_update_job_ledger(
            job_id, {"cutover_phase": "restoring_previous"}
        )
        shutil.rmtree(cand_dir, ignore_errors=True)
        return self._reconcile_previous_restore(job, ledger)

    def _reconcile_previous_restore(
        self, job: Mapping[str, Any], ledger: Mapping[str, Any]
    ) -> tuple[bool, str, dict[str, Any] | None]:
        job_id = job["id"]
        prev_id = ledger["previous_installation_id"]
        cand_id = ledger["candidate_installation_id"]
        _, old_dir, old_receipt = self._require_owned_state(prev_id)
        if (
            old_receipt.get("delivery_mode") == "ssh"
            or ledger["delivery_mode"] != "local"
        ):
            return False, "原实例需要重新授权远端恢复。", None
        if self.api_client.plugins.get(cand_id).installation.status != "retired":
            return False, "候选实例尚未核实退役，禁止自动恢复。", None
        current = self.api_client.plugins.get(prev_id).installation
        old_revision = ledger["previous_expected_revision"]
        try:
            if (
                current.status == "disabled"
                and ledger["strategy"] == "drain_and_replace"
            ):
                if current.revision != old_revision:
                    return False, "原实例修订已变更，禁止自动恢复。", None
                if ledger["execution_mode"] == "uv_venv":
                    reporter = _JobProgressReporter(
                        self.transport,
                        dict(job),
                        deployment=self.deployment,
                        runner_id=self.runner_id,
                    )
                    self._start_uv_inference(
                        prev_id,
                        old_dir,
                        old_receipt,
                        reporter,
                        expected_revision=old_revision,
                    )
                else:
                    self._make_deployment(old_dir).restart(
                        expected_revision=old_revision
                    )
            self._run_fixed_sample_smoke(prev_id)
        except Exception as exc:
            self._write_update_job_ledger(
                job_id,
                {
                    "cutover_phase": "halt_failed_pending",
                    "candidate_cleanup_pending": False,
                    "rollback_error": str(exc),
                },
            )
            halted, error = self._halt_previous_installation_traffic(prev_id)
            if not halted:
                return False, f"原实例复测失败，且未确认停流（{error}）。", None
            return self._reconciled_rollback(job_id, prev_id, cand_id, halted=True)
        return self._reconciled_rollback(job_id, prev_id, cand_id, halted=False)

    def reconcile_pending_jobs(
        self, *, skip_job_ids: Sequence[str] = ()
    ) -> list[dict[str, Any]]:
        skip = {str(x) for x in skip_job_ids}
        try:
            pending = self.transport.list_pending_inspection_jobs(
                deployment=self.deployment
            )
        except Exception:
            return []
        reconciled: list[dict[str, Any]] = []
        changed_clean = False
        for item in pending:
            job_id = str(item.get("id") or "")
            if not job_id or job_id in skip:
                continue
            result = None
            if item["action"] == "update_inference_plugin":
                verified_clean, message, result = self._reconcile_update(item)
            else:
                verified_clean, message = self._inspect_pending_job_for_reconcile(item)
            updated = self.transport.reconcile_job(
                job_id=job_id,
                deployment=self.deployment,
                runner_id=self.runner_id,
                message=message,
                verified_clean=verified_clean,
                result=result,
            )
            if (
                verified_clean
                and result is not None
                and not updated["requires_inspection"]
            ):
                self._clear_update_job_ledger(job_id)
            reconciled.append(updated)
            if verified_clean:
                changed_clean = True
        if changed_clean:
            self.write_heartbeat()
        return reconciled

    def recover(self, acknowledged: Sequence[str] = ()) -> None:
        self.write_heartbeat(recover=True, acknowledge_jobs=acknowledged)
        self.reconcile_pending_jobs(skip_job_ids=acknowledged)

    def _capture_container_diagnostics(
        self, container_name: str, reporter: _JobProgressReporter
    ) -> str | None:
        if not self._use_real_host_probes:
            return None
        headline: str | None = None
        try:
            insp = subprocess.run(
                [
                    "docker",
                    "--context",
                    "default",
                    "inspect",
                    "--format",
                    "{{.State.Status}}|{{.State.ExitCode}}|{{.State.Error}}",
                    container_name,
                ],
                capture_output=True,
                text=True,
                timeout=8,
                check=False,
            )
            if insp.returncode == 0 and insp.stdout.strip():
                parts = insp.stdout.strip().split("|", 2)
                state_status = parts[0] if len(parts) > 0 else ""
                exit_code = parts[1] if len(parts) > 1 else ""
                state_err = parts[2].strip() if len(parts) > 2 else ""
                reporter.log(
                    f"[container inspect] {container_name} status={state_status} exit={exit_code} error={state_err or '-'}",
                    stream="stderr",
                )
                if state_err:
                    headline = state_err
        except OSError:
            pass
        try:
            logs = subprocess.run(
                [
                    "docker",
                    "--context",
                    "default",
                    "logs",
                    "--tail",
                    "40",
                    container_name,
                ],
                capture_output=True,
                text=True,
                timeout=8,
                check=False,
            )
            combined = [
                line.strip()
                for line in (logs.stdout + "\n" + logs.stderr).splitlines()
                if line.strip()
            ]
            for line in combined[-30:]:
                reporter.log(f"[container] {line}", stream="stderr")
            if not headline and combined:
                headline = combined[-1]
        except OSError:
            pass
        return headline

    def _cancel_prepared_installation(
        self, installation_id: str, reporter: _JobProgressReporter
    ) -> bool:
        try:
            if self.api_client is not None and hasattr(self.api_client, "plugins"):
                current = self.api_client.plugins.get(installation_id)
                inst = getattr(current, "installation", None)
                status = getattr(inst, "status", None)
                revision = getattr(inst, "revision", None)
                if status == "retired":
                    return True
                if status == "prepared" and isinstance(revision, int):
                    self.api_client.plugins.cancel_prepared(installation_id, revision)
                    reporter.log(
                        f"已向平台撤销未激活预留 installation_id={installation_id}（端口已立即释放）。",
                        stream="system",
                    )
                    return True
                return False
            if self.api_token:
                import httpx

                with httpx.Client(
                    base_url=self.api_url,
                    headers={"Authorization": f"Bearer {self.api_token}"},
                    timeout=15.0,
                ) as client:
                    info_resp = client.get(
                        f"/api/v1/admin/ml-integrations/plugins/installations/{installation_id}"
                    )
                    if info_resp.status_code != 200:
                        return False
                    inst = (info_resp.json() or {}).get("installation") or {}
                    status = inst.get("status")
                    revision = inst.get("revision")
                    if status == "retired":
                        return True
                    if status == "prepared" and isinstance(revision, int):
                        cancel_resp = client.post(
                            f"/api/v1/admin/ml-integrations/plugins/installations/{installation_id}/cancel-prepared",
                            json={"expected_revision": revision},
                        )
                        if cancel_resp.status_code < 400:
                            reporter.log(
                                f"已向平台撤销未激活预留 installation_id={installation_id}（端口已立即释放）。",
                                stream="system",
                            )
                            return True
        except Exception as cancel_exc:
            reporter.log(
                f"自动撤销预留记录失败：{cancel_exc}",
                stream="stderr",
            )
        return False

    def _rollback_failed_deploy(
        self,
        prepared_id: str,
        state_dir: Path,
        reporter: _JobProgressReporter,
    ) -> bool:
        container_name = f"yoao-plugin-{prepared_id}"
        if self._use_real_host_probes:
            try:
                subprocess.run(
                    ["docker", "--context", "default", "rm", "-f", container_name],
                    capture_output=True,
                    text=True,
                    timeout=15,
                    check=False,
                )
            except OSError:
                pass
        cancelled = self._cancel_prepared_installation(prepared_id, reporter)
        if cancelled:
            shutil.rmtree(state_dir, ignore_errors=True)
            reporter.log(
                "已自动清理失败容器与收据目录并释放目标端口，可直接点击「修改参数并重试」。",
                stream="system",
            )
            return True
        return False

    def _rollback_activated_deploy(
        self,
        deployment: Any,
        prepared_id: str,
        state_dir: Path,
        reporter: _JobProgressReporter,
    ) -> bool:
        try:
            if callable(getattr(deployment, "uninstall", None)):
                res = deployment.uninstall()
                status = getattr(getattr(res, "installation", None), "status", None)
                if status == "retired":
                    shutil.rmtree(state_dir, ignore_errors=True)
                    reporter.log(
                        f"已自动回滚并退役未通过投产前核验的实例 installation_id={prepared_id}。",
                        stream="system",
                    )
                    return True
        except Exception as exc:
            reporter.log(f"自动退役未通过核验的实例失败：{exc}", stream="stderr")
        return False

    def _probe_activated_container_endpoints(
        self, host_port: int, auth_token: str | None
    ) -> tuple[Mapping[str, Any], Mapping[str, Any]]:
        if self._endpoint_prober is not None:
            return self._endpoint_prober(host_port, auth_token)
        if not self._use_real_host_probes:
            return {}, {}
        import httpx

        headers: dict[str, str] = {}
        if auth_token:
            headers["Authorization"] = f"Bearer {auth_token}"
        with httpx.Client(
            base_url=f"http://127.0.0.1:{host_port}",
            headers=headers,
            timeout=10.0,
            trust_env=False,
            follow_redirects=False,
        ) as client:
            h_resp = client.get("/health")
            if h_resp.status_code != 200:
                raise DeployerRunnerError(
                    f"激活后容器 /health 核验失败（HTTP {h_resp.status_code}）"
                )
            health_doc = h_resp.json() if h_resp.content else {}
            s_resp = client.get("/setup")
            setup_doc: Mapping[str, Any] = {}
            if s_resp.status_code == 200 and s_resp.content:
                parsed_setup = s_resp.json()
                if isinstance(parsed_setup, Mapping):
                    setup_doc = parsed_setup
            elif s_resp.status_code not in {200, 404}:
                raise DeployerRunnerError(
                    f"激活后容器 /setup 能力核验失败（HTTP {s_resp.status_code}）"
                )
        return (
            health_doc if isinstance(health_doc, Mapping) else {},
            setup_doc,
        )

    def _verify_disk_weights_integrity(
        self, state_dir: Path, expected_manifest_sha256: str, *, require_present: bool
    ) -> bool:
        data_dir = state_dir / "data"
        found = False
        for candidate_name in (
            "asset-descriptor.json",
            "assets-descriptor.json",
            "assets.json",
        ):
            candidate = data_dir / candidate_name
            if not candidate.is_file():
                continue
            found = True
            raw_bytes = candidate.read_bytes()
            raw_data = json.loads(raw_bytes.decode("utf-8"))
            if isinstance(raw_data, Mapping) and raw_data.get("schema_version") == 1:
                if raw_data.get("asset_manifest_sha256") != expected_manifest_sha256:
                    raise DeployerRunnerError("容器权重描述符摘要与镜像清单声明不一致")
                for sel in raw_data.get("selections") or []:
                    if not isinstance(sel, Mapping):
                        continue
                    for asset in sel.get("assets") or []:
                        if not isinstance(asset, Mapping):
                            continue
                        rel_path = str(asset.get("path") or "").strip()
                        expected_file_sha = (
                            str(asset.get("sha256") or "").strip().lower()
                        )
                        if not rel_path or not expected_file_sha:
                            continue
                        disk_file = data_dir / rel_path
                        if not disk_file.is_file():
                            raise DeployerRunnerError(f"容器权重文件缺失：{rel_path}")
                        actual_sha = hashlib.sha256(disk_file.read_bytes()).hexdigest()
                        if actual_sha != expected_file_sha:
                            raise DeployerRunnerError(
                                f"容器权重文件摘要不匹配：{rel_path}"
                            )
                return True
            if (
                candidate_name == "assets.json"
                and isinstance(raw_data, Mapping)
                and isinstance(raw_data.get("files"), list)
            ):
                actual_manifest_sha = hashlib.sha256(raw_bytes).hexdigest()
                if actual_manifest_sha != expected_manifest_sha256:
                    raise DeployerRunnerError(
                        "容器 assets.json 权重清单摘要与镜像声明不一致"
                    )
                for entry in raw_data["files"]:
                    if not isinstance(entry, Mapping):
                        continue
                    rel_raw = str(entry.get("path") or "").strip()
                    file_sha = str(entry.get("sha256") or "").strip().lower()
                    if not rel_raw or not file_sha:
                        continue
                    disk_path = data_dir / rel_raw
                    if (
                        not disk_path.is_file()
                        and (data_dir / f"models/{rel_raw}").is_file()
                    ):
                        disk_path = data_dir / f"models/{rel_raw}"
                    if not disk_path.is_file():
                        raise DeployerRunnerError(f"容器权重文件缺失：{rel_raw}")
                    if hashlib.sha256(disk_path.read_bytes()).hexdigest() != file_sha:
                        raise DeployerRunnerError(f"容器权重文件摘要不匹配：{rel_raw}")
                return True
        if require_present and not found:
            raise DeployerRunnerError(
                "插件声明了模型权重清单，但未生成可核验的权重描述符文件"
            )
        return found

    def _verify_activated_instance_readiness(
        self,
        *,
        state_dir: Path,
        inst: Any,
        pinned_image: str,
        expected_device: str,
        gpu_resource_id: str | None,
        physical_gpu_uuid: str | None,
        host_port: int,
        ran_prepare_assets: bool,
        auto_approved_assets: bool,
    ) -> dict[str, Any]:
        receipt_path = state_dir / "receipt.json"
        if not receipt_path.is_file() or receipt_path.is_symlink():
            raise DeployerRunnerError("激活后缺少受管私有启动收据 receipt.json")
        receipt_data = json.loads(receipt_path.read_text(encoding="utf-8"))
        if not isinstance(receipt_data, Mapping):
            raise DeployerRunnerError("启动收据格式非法")
        if str(receipt_data.get("installation_id") or "") != str(inst.installation_id):
            raise DeployerRunnerError("启动收据 installation_id 与平台激活记录不一致")

        launch = receipt_data.get("launch")
        if self._deployment_factory is None or launch is not None:
            if not isinstance(launch, Mapping):
                raise DeployerRunnerError("启动收据缺少容器进程身份证据 launch")
            if str(launch.get("artifact") or "") != pinned_image:
                raise DeployerRunnerError(
                    "启动收据记录的镜像摘要与请求锁定的 @sha256 镜像不一致"
                )
            if not _DIGEST_ONLY_RE.fullmatch(str(launch.get("image_id") or "")):
                raise DeployerRunnerError("启动收据缺少不可变本地 image_id 摘要")
            if not re.fullmatch(r"[0-9a-f]{64}", str(launch.get("container_id") or "")):
                raise DeployerRunnerError("启动收据缺少 64 位容器进程 container_id")
            launch_res = (
                launch.get("resource")
                if isinstance(launch.get("resource"), Mapping)
                else {}
            )
            logical_dev = str(launch_res.get("logical_device") or "").lower()
            if expected_device == "cuda":
                if not logical_dev.startswith("cuda"):
                    raise DeployerRunnerError(
                        f"CUDA 插件启动收据逻辑设备异常：{logical_dev!r}"
                    )
                if (
                    launch_res.get("physical_gpu_uuid") != physical_gpu_uuid
                    or launch_res.get("gpu_resource_id") != gpu_resource_id
                ):
                    raise DeployerRunnerError("启动收据绑定的物理 GPU 槽位与分配不一致")
            elif logical_dev and logical_dev != "cpu":
                raise DeployerRunnerError(
                    f"CPU 插件启动收据逻辑设备异常：{logical_dev!r}"
                )

        expected_asset_sha = getattr(inst.manifest, "asset_manifest_sha256", None)
        weights_verified_on_disk = False
        if expected_asset_sha:
            weights_verified_on_disk = self._verify_disk_weights_integrity(
                state_dir,
                expected_asset_sha,
                require_present=bool(ran_prepare_assets or auto_approved_assets),
            )

        auth_token = (
            str(receipt_data["token"])
            if isinstance(receipt_data.get("token"), str)
            else None
        )
        health_doc, setup_doc = self._probe_activated_container_endpoints(
            host_port, auth_token
        )
        if health_doc:
            if health_doc.get("ready") is False:
                raise DeployerRunnerError(
                    "容器 /health 报告服务尚未就绪（ready=false）"
                )
            if (
                health_doc.get("weights_ready") is False
                or setup_doc.get("weights_ready") is False
                or health_doc.get("assets_status") in {"missing", "failed", "corrupted"}
                or setup_doc.get("assets_status") in {"missing", "failed", "corrupted"}
            ):
                raise DeployerRunnerError(
                    "容器报告模型权重未就绪或损坏，已阻止开放试跑"
                )
            compute = (
                health_doc.get("compute")
                if isinstance(health_doc.get("compute"), Mapping)
                else {}
            )
            runtime_info = (
                health_doc.get("runtime_info")
                if isinstance(health_doc.get("runtime_info"), Mapping)
                else {}
            )
            gpu_info = (
                health_doc.get("gpu_info")
                if isinstance(health_doc.get("gpu_info"), Mapping)
                else {}
            )
            device_candidates = [
                str(val).strip().lower()
                for val in (
                    compute.get("effective_device"),
                    compute.get("configured_device"),
                    runtime_info.get("device"),
                    health_doc.get("device"),
                    setup_doc.get("device"),
                )
                if isinstance(val, str) and val.strip()
            ]
            if expected_device == "cuda":
                if compute.get("cpu_fallback_supported") is True or any(
                    d == "cpu" or d.startswith("cpu:") for d in device_candidates
                ):
                    raise DeployerRunnerError(
                        "CUDA 插件容器实际运行设备回退为 CPU，拒绝开放试跑"
                    )
                if device_candidates and not all(
                    d == "cuda" or d.startswith("cuda:") for d in device_candidates
                ):
                    raise DeployerRunnerError(
                        f"CUDA 插件容器报告的实际运行设备不匹配：{device_candidates}"
                    )
                reported_uuid = gpu_info.get("device_uuid")
                if (
                    physical_gpu_uuid
                    and isinstance(reported_uuid, str)
                    and reported_uuid.strip()
                    and reported_uuid.strip().lower() != physical_gpu_uuid.lower()
                ):
                    raise DeployerRunnerError(
                        f"容器实际绑定 GPU UUID ({reported_uuid}) 与分配槽位 ({physical_gpu_uuid}) 不一致"
                    )
            else:
                if any(d != "cpu" for d in device_candidates):
                    raise DeployerRunnerError(
                        f"CPU 插件容器报告了非预期运行设备：{device_candidates}"
                    )

        declared_models = list(getattr(inst.manifest, "models", None) or [])
        declared_ids = [m.id for m in declared_models if getattr(m, "id", None)]
        declared_tasks = {
            m.id: getattr(m, "task", None)
            for m in declared_models
            if getattr(m, "id", None)
        }
        raw_reported_models = (
            setup_doc.get("models")
            if isinstance(setup_doc.get("models"), list)
            else (
                health_doc.get("models")
                if isinstance(health_doc.get("models"), list)
                else None
            )
        )
        if raw_reported_models is not None and declared_ids:
            reported_by_id: dict[str, Mapping[str, Any]] = {}
            reported_ids: set[str] = set()
            for entry in raw_reported_models:
                if isinstance(entry, str) and entry.strip():
                    reported_ids.add(entry.strip())
                elif isinstance(entry, Mapping):
                    mid = entry.get("id") or entry.get("model_id") or entry.get("name")
                    if isinstance(mid, str) and mid.strip():
                        mid_clean = mid.strip()
                        reported_ids.add(mid_clean)
                        reported_by_id[mid_clean] = entry
                        if entry.get("ready") is False:
                            raise DeployerRunnerError(
                                f"容器模型 {mid_clean} 报告未就绪（ready=false）"
                            )
            missing_models = [mid for mid in declared_ids if mid not in reported_ids]
            if missing_models:
                raise DeployerRunnerError(
                    f"容器实际暴露的模型能力缺少清单声明项：{', '.join(missing_models)}"
                )
            for mid, expected_task in declared_tasks.items():
                rep_entry = reported_by_id.get(mid)
                rep_task = rep_entry.get("task") if rep_entry else None
                if (
                    expected_task
                    and isinstance(rep_task, str)
                    and rep_task.strip()
                    and rep_task.strip() != expected_task
                ):
                    raise DeployerRunnerError(
                        f"容器模型 {mid} 任务能力不匹配：期望 {expected_task}，实际 {rep_task}"
                    )

        if not expected_asset_sha:
            weights_state = "asset_free"
        elif auto_approved_assets or weights_verified_on_disk:
            weights_state = "verified"
        else:
            weights_state = "pending_approval"

        return {
            "verified_receipt": True,
            "verified_device": expected_device,
            "verified_weights": weights_state,
            "verified_models": declared_ids,
        }

    def _check_local_gpu(self, resource_id: str | None, gpu_uuid: str | None) -> None:
        if not (resource_id or gpu_uuid):
            return
        if (
            not resource_id
            or not gpu_uuid
            or not any(
                slot.get("gpu_resource_id") == resource_id
                and slot.get("physical_gpu_uuid") == gpu_uuid
                for slot in self.available_gpus
            )
        ):
            raise DeployerRunnerError(
                "指定的 GPU 槽位不属于当前部署节点可用列表", rolled_back=True
            )

    def _inspect_local_plugin_image(
        self,
        image: str,
        identity: _CatalogIdentity,
        reporter: _JobProgressReporter,
        *,
        previous: Any = None,
    ) -> tuple[dict[str, Any], bool]:
        from yoao.plugin_deployment import inspect_image as inspect_plugin_image
        from yoao.contracts.inference.plugin import PluginManifest

        runtime = self._runtime()
        reporter.event("pulling", f"正在校验本地缓存或拉取不可变镜像：{image}")
        cached = True
        try:
            info = runtime.inspect_image(image)
        except Exception:
            cached = False
            reporter.log(f"$ docker pull {image}", stream="system", phase="pulling")
            self._call_image_puller(image, reporter)
            reporter.flush()
            info = runtime.inspect_image(image)
        else:
            reporter.log(
                f"镜像已在节点本地缓存命中：{info.image_id}",
                stream="stdout",
                phase="pulling",
            )
        inspected = inspect_plugin_image(image, runtime=runtime)
        if identity.expected.get("catalog_id") and (
            image not in info.repo_digests or inspected["image_id"] != info.image_id
        ):
            raise DeployerRunnerError("本地镜像与目录锁定摘要不一致", rolled_back=True)
        if identity.expected or previous is not None:
            inspected["manifest"] = PluginManifest.model_validate(inspected["manifest"])
            identity.check_manifest(
                inspected["manifest"],
                previous=previous,
                image_os=getattr(info, "os", None),
                image_arch=getattr(info, "architecture", None),
            )
        return inspected, cached

    def _deploy_inference_container(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        payload = job["payload"]
        gpu_resource_id = payload.get("gpu_resource_id")
        physical_gpu_uuid = payload.get("physical_gpu_uuid")
        from yoao.plugin_artifact_cache import TargetMachineSpec

        device = "cuda" if (gpu_resource_id or physical_gpu_uuid) else "cpu"
        identity = _CatalogIdentity(payload, "container")
        identity.check_target(
            TargetMachineSpec(
                self.host_os, self.host_arch, device, self.python_version, "container"
            )
        )
        image = self.resolve_image_reference(
            str(payload.get("image") or ""),
            reporter=reporter,
            target_device=device,
        )
        host_port = int(payload["host_port"])
        if host_port not in self.allowed_ports:
            raise DeployerRunnerError(f"宿主端口 {host_port} 未在部署器白名单内")
        if host_port in self._current_occupied_ports():
            raise DeployerRunnerError(
                f"目标宿主端口 {host_port} 已被节点 {self.deployment} 上的其他进程或容器占用，请换用其他空闲端口",
                rolled_back=True,
            )
        cpus = float(payload["cpus"])
        name = str(payload["name"]).strip()
        self._check_local_gpu(gpu_resource_id, physical_gpu_uuid)

        reporter.log(
            f"[node={self.deployment}] target endpoint=http://{self.endpoint_host}:{host_port}, "
            f"network={self.docker_network}, cpus={cpus}, gpu={gpu_resource_id or 'cpu'}",
            stream="system",
        )
        from yoao.plugin_deployment import (
            LocalPluginDeploymentInput,
            resolve_local_plugin_config,
        )

        inspected_meta, _ = self._inspect_local_plugin_image(image, identity, reporter)
        runtime = self._runtime()
        inspected_manifest = inspected_meta.get("manifest")
        inspected_device = (
            inspected_manifest.resource.device
            if identity.expected
            else (inspected_manifest or {}).get("resource", {}).get("device")
        )
        if inspected_device == "cuda" and not (gpu_resource_id and physical_gpu_uuid):
            raise DeployerRunnerError(
                "该插件镜像需要 CUDA GPU，当前未分配可用 GPU 槽位（不会静默回退到 CPU）。请先确认节点已发现可用 NVIDIA GPU 并选择对应槽位。",
                rolled_back=True,
            )

        spec = LocalPluginDeploymentInput(
            name=name,
            url=f"http://{self.endpoint_host}:{host_port}",
            manifest=inspected_manifest,
            image=None if inspected_manifest else image,
            gpu_resource_id=gpu_resource_id,
            physical_gpu_uuid=physical_gpu_uuid,
            network=self.docker_network,
            host_port=host_port,
            cpus=cpus,
            gpu_verify_keyring=self.gpu_verify_keyring if physical_gpu_uuid else {},
            image_hosts=_strip_port_from_hosts(self.allowed_image_hosts),
        )
        resolved = resolve_local_plugin_config(spec, runtime=runtime)
        reporter.log(
            f"解析插件清单成功：plugin_id={resolved.config.manifest.plugin_id} "
            f"version={resolved.config.manifest.version} device={resolved.config.manifest.resource.device}",
            stream="stdout",
            phase="pulling",
        )

        reporter.event("preparing", f"正在创建私有收据目录并向平台预留安装：{name}")
        state_dir = _safe_private_dir(self.state_root / f"inst-{uuid.uuid4().hex[:12]}")
        deployment = self._make_deployment(state_dir)
        prepared = deployment.prepare(resolved.config)
        prepared_id = str(prepared.installation.installation_id)
        reporter.log(
            f"已向平台预留安装：installation_id={prepared_id} state_dir={state_dir.name}",
            stream="stdout",
            phase="preparing",
        )

        ran_prepare_assets = False
        try:
            if payload.get("prepare_assets") and inspected_meta.get(
                "prepare_assets_command"
            ):
                reporter.event(
                    "preparing", "正在执行插件镜像声明的受控模型资产准备步骤"
                )
                deployment.prepare_assets()
                ran_prepare_assets = True
                reporter.log(
                    "模型资产准备命令执行完成。", stream="stdout", phase="preparing"
                )

            run_qualify = bool(
                payload.get("run_qualify")
                and resolved.config.manifest.resource.device == "cuda"
            )
            if run_qualify:
                reporter.event(
                    "qualifying", "正在断网隔离容器中运行受控 GPU 生命周期资格测试"
                )
                reporter.log(
                    f"启动 CUDA 资格校验容器（GPU={physical_gpu_uuid}，--network=none）...",
                    stream="system",
                    phase="qualifying",
                )
                if callable(getattr(deployment, "qualify", None)):
                    qual = deployment.qualify()
                    qual_sha = getattr(qual, "sha256", "")
                    reporter.log(
                        f"GPU 生命周期资格核验通过（report sha256={str(qual_sha)[:16]}...）。",
                        stream="stdout",
                        phase="qualifying",
                    )
                    reporter.event(
                        "activating",
                        "资格核验已通过，正在启动推理容器并等待平台健康检查激活",
                    )
                    try:
                        activated = deployment.install(qualify=False)
                    except Exception as exc:
                        if "gpu_arbiter_not_ready" in str(exc):
                            reporter.event(
                                "activating",
                                "容器已启动，正在触发首次健康快照并重试 GPU 签名激活",
                            )
                            self._probe_registry_health_once(prepared_id)
                            activated = deployment.install(qualify=False)
                        else:
                            raise
                else:
                    try:
                        activated = deployment.install(qualify=True)
                    except Exception as exc:
                        if "gpu_arbiter_not_ready" in str(exc):
                            reporter.event(
                                "activating",
                                "容器已启动，正在触发首次健康快照并重试 GPU 签名激活",
                            )
                            self._probe_registry_health_once(prepared_id)
                            activated = deployment.install(qualify=False)
                        else:
                            raise
            else:
                reporter.event("activating", "正在启动推理容器并等待平台健康检查激活")
                try:
                    activated = deployment.install(qualify=False)
                except Exception as exc:
                    if (
                        resolved.config.manifest.resource.device == "cuda"
                        and "gpu_arbiter_not_ready" in str(exc)
                    ):
                        reporter.log(
                            "首次激活等待健康快照，正在探活并重试签名激活...",
                            stream="system",
                            phase="activating",
                        )
                        self._probe_registry_health_once(prepared_id)
                        activated = deployment.install(qualify=False)
                    else:
                        raise
        except Exception as exc:
            diag_line = self._capture_container_diagnostics(
                f"yoao-plugin-{prepared_id}", reporter
            )
            rolled_back = self._rollback_failed_deploy(prepared_id, state_dir, reporter)
            reporter.flush()
            detail = f"{exc}"
            if diag_line and diag_line not in detail:
                detail = f"{detail}（容器诊断：{diag_line[:240]}）"
            raise DeployerRunnerError(detail, rolled_back=rolled_back) from None

        inst = activated.installation
        reporter.log(
            f"容器已成功激活：installation_id={inst.installation_id} status={inst.status} rev={inst.revision}",
            stream="stdout",
            phase="activating",
        )
        allow_auto_approve = bool(
            payload.get("auto_approve_official_assets")
            and payload.get("catalog_verified_official") is True
        )
        auto_approved_assets = False
        try:
            if inst.manifest.asset_manifest_sha256 and allow_auto_approve:
                auto_approved_assets = self._auto_approve_official_assets(
                    deployment, state_dir, inst, reporter
                )
            self._ingest_container_manifest_weights_into_cache(
                state_dir,
                installation_id=prepared_id,
                payload=payload,
                reporter=reporter,
            )
            expected_device = str(
                getattr(getattr(inst.manifest, "resource", None), "device", None)
                or resolved.config.manifest.resource.device
            ).lower()
            readiness = self._verify_activated_instance_readiness(
                state_dir=state_dir,
                inst=inst,
                pinned_image=image,
                expected_device=expected_device,
                gpu_resource_id=gpu_resource_id,
                physical_gpu_uuid=physical_gpu_uuid,
                host_port=host_port,
                ran_prepare_assets=ran_prepare_assets,
                auto_approved_assets=auto_approved_assets,
            )
        except Exception as verify_exc:
            diag_line = self._capture_container_diagnostics(
                f"yoao-plugin-{prepared_id}", reporter
            )
            rolled_back = self._rollback_activated_deploy(
                deployment, prepared_id, state_dir, reporter
            )
            self.artifact_cache.release_owner_refs(f"installation:{prepared_id}")
            reporter.flush()
            detail = f"{verify_exc}"
            if diag_line and diag_line not in detail:
                detail = f"{detail}（容器诊断：{diag_line[:240]}）"
            raise DeployerRunnerError(detail, rolled_back=rolled_back) from None

        needs_asset_approval = bool(
            inst.manifest.asset_manifest_sha256 and not auto_approved_assets
        )
        return {
            "installation_id": str(inst.installation_id),
            "plugin_id": inst.manifest.plugin_id,
            "version": getattr(inst.manifest, "version", None),
            "artifact": image,
            "models": [
                model.id for model in (getattr(inst.manifest, "models", None) or [])
            ],
            "endpoint_url": f"http://{self.endpoint_host}:{host_port}",
            "status": inst.status,
            "revision": inst.revision,
            "deployment": self.deployment,
            "endpoint_host": self.endpoint_host,
            "needs_asset_approval": needs_asset_approval,
            "auto_approved_assets": auto_approved_assets,
            "trial_ready": not needs_asset_approval,
            **readiness,
        }

    def _auto_approve_official_assets(
        self,
        deployment: Any,
        state_dir: Path,
        inst: Any,
        reporter: _JobProgressReporter,
    ) -> bool:
        from yoao.contracts.inference.plugin_assets import (
            PluginAsset,
            PluginAssetDescriptor,
            PluginAssetSelection,
            PluginSelectionKey,
        )

        expected_sha = inst.manifest.asset_manifest_sha256
        if not expected_sha or not callable(
            getattr(deployment, "approve_assets", None)
        ):
            return False
        data_dir = state_dir / "data"
        descriptor: PluginAssetDescriptor | None = None
        for candidate_name in (
            "asset-descriptor.json",
            "assets-descriptor.json",
            "assets.json",
        ):
            candidate = data_dir / candidate_name
            if not candidate.is_file():
                continue
            raw_bytes = candidate.read_bytes()
            raw_data = json.loads(raw_bytes.decode("utf-8"))
            if isinstance(raw_data, Mapping) and raw_data.get("schema_version") == 1:
                parsed = PluginAssetDescriptor.model_validate(raw_data)
                if parsed.asset_manifest_sha256 != expected_sha:
                    raise DeployerRunnerError(
                        "官方插件权重描述符摘要与镜像清单声明不一致，已阻止自动批准"
                    )
                for sel in parsed.selections:
                    for asset in sel.assets:
                        disk_file = data_dir / asset.path
                        if not disk_file.is_file():
                            raise DeployerRunnerError(
                                f"官方插件权重文件缺失：{asset.path}"
                            )
                        actual_file_sha = hashlib.sha256(
                            disk_file.read_bytes()
                        ).hexdigest()
                        if actual_file_sha != asset.sha256.lower():
                            raise DeployerRunnerError(
                                f"官方插件权重文件摘要不匹配：{asset.path}"
                            )
                descriptor = parsed
                break
            if (
                candidate_name == "assets.json"
                and isinstance(raw_data, Mapping)
                and isinstance(raw_data.get("files"), list)
            ):
                actual_sha = hashlib.sha256(raw_bytes).hexdigest()
                if actual_sha != expected_sha:
                    raise DeployerRunnerError(
                        f"官方插件权重清单校验失败：期望 {expected_sha[:12]}，实际 {actual_sha[:12]}"
                    )
                measured_assets: list[PluginAsset] = []
                for entry in raw_data["files"]:
                    if not isinstance(entry, Mapping):
                        continue
                    rel_raw = str(entry.get("path") or "").strip()
                    file_sha = str(entry.get("sha256") or "").strip().lower()
                    if not rel_raw or not file_sha:
                        continue
                    rel_path = rel_raw
                    disk_path = data_dir / rel_path
                    if not disk_path.is_file():
                        prefixed = f"models/{rel_raw}"
                        if (data_dir / prefixed).is_file():
                            rel_path = prefixed
                            disk_path = data_dir / prefixed
                    if not disk_path.is_file():
                        raise DeployerRunnerError(f"官方插件权重文件缺失：{rel_raw}")
                    actual_file_sha = hashlib.sha256(disk_path.read_bytes()).hexdigest()
                    if actual_file_sha != file_sha:
                        raise DeployerRunnerError(
                            f"官方插件权重文件摘要不匹配：{rel_path}"
                        )
                    measured_assets.append(
                        PluginAsset(
                            path=rel_path,
                            sha256=file_sha,
                            size_bytes=disk_path.stat().st_size,
                        )
                    )
                selections = [
                    PluginAssetSelection(
                        model_id=model.id,
                        variants={},
                        asset_free=not measured_assets,
                        assets=measured_assets,
                    )
                    for model in inst.manifest.models
                ]
                descriptor = PluginAssetDescriptor(
                    schema_version=1,
                    plugin_id=inst.manifest.plugin_id,
                    plugin_version=inst.manifest.version,
                    artifact=inst.manifest.artifact,
                    asset_manifest_sha256=expected_sha,
                    selections=selections,
                )
                break
        if descriptor is None:
            return False
        approved_keys = [
            PluginSelectionKey(model_id=sel.model_id, variants=dict(sel.variants))
            for sel in descriptor.selections
        ]
        deployment.approve_assets(
            descriptor=descriptor,
            approved=approved_keys,
            expected_revision=0,
        )
        reporter.log(
            f"LAN 模式已自动核验并批准官方插件权重清单（{len(approved_keys)} 项模型组合，sha256={expected_sha[:12]}...）。",
            stream="stdout",
            phase="activating",
        )
        return True

    def _require_owned_state(
        self, installation_id: str
    ) -> tuple[str, Path, dict[str, Any]]:
        normalized = str(uuid.UUID(str(installation_id)))
        owned = self.discover_owned_installations()
        state_dir = owned.get(normalized)
        if state_dir is None:
            raise DeployerRunnerError(
                f"当前部署节点 {self.deployment} 未纳管推理实例 {normalized} 的私有收据"
            )
        receipt_path = state_dir / "receipt.json"
        receipt_data: dict[str, Any] = {}
        if receipt_path.is_file():
            try:
                loaded = json.loads(receipt_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    receipt_data = loaded
            except (OSError, ValueError):
                pass
        return normalized, state_dir, receipt_data

    def _require_owned_deployment(self, installation_id: str) -> Any:
        _normalized, state_dir, _receipt = self._require_owned_state(installation_id)
        return self._make_deployment(state_dir)

    def _validate_uv_health_device(
        self,
        health_doc: Mapping[str, Any],
        setup_doc: Mapping[str, Any],
        *,
        expected_device: str,
        physical_gpu_uuid: str | None,
    ) -> None:
        if not health_doc:
            return
        compute = (
            health_doc.get("compute")
            if isinstance(health_doc.get("compute"), Mapping)
            else {}
        )
        runtime_info = (
            health_doc.get("runtime_info")
            if isinstance(health_doc.get("runtime_info"), Mapping)
            else {}
        )
        gpu_info = (
            health_doc.get("gpu_info")
            if isinstance(health_doc.get("gpu_info"), Mapping)
            else {}
        )
        device_candidates = [
            str(val).strip().lower()
            for val in (
                compute.get("effective_device"),
                compute.get("configured_device"),
                runtime_info.get("device"),
                health_doc.get("device"),
                setup_doc.get("device"),
            )
            if isinstance(val, str) and val.strip()
        ]
        if expected_device == "cuda":
            if compute.get("cpu_fallback_supported") is True or any(
                d == "cpu" or d.startswith("cpu:") for d in device_candidates
            ):
                raise DeployerRunnerError(
                    "CUDA uv 插件进程实际运行设备回退为 CPU，拒绝激活"
                )
            if device_candidates and not all(
                d == "cuda" or d.startswith("cuda:") for d in device_candidates
            ):
                raise DeployerRunnerError(
                    f"CUDA uv 插件进程报告的实际运行设备不匹配：{device_candidates}"
                )
            reported_uuid = gpu_info.get("device_uuid")
            if (
                physical_gpu_uuid
                and isinstance(reported_uuid, str)
                and reported_uuid.strip()
                and reported_uuid.strip().lower() != physical_gpu_uuid.lower()
            ):
                raise DeployerRunnerError(
                    f"uv 插件进程实际绑定 GPU UUID ({reported_uuid}) 与分配槽位 ({physical_gpu_uuid}) 不一致"
                )
        elif any(d != "cpu" for d in device_candidates):
            raise DeployerRunnerError(
                f"CPU uv 插件进程报告了非预期运行设备：{device_candidates}"
            )

    def _wait_local_http_ready(
        self,
        host_port: int,
        *,
        pid: int,
        start_ticks: str | None,
        expected_device: str | None = None,
        physical_gpu_uuid: str | None = None,
    ) -> None:
        import httpx
        from yoao._plugin_uv import is_pid_alive, read_proc_start_ticks

        deadline = time.monotonic() + 60.0
        with httpx.Client(
            timeout=1.5, trust_env=False, follow_redirects=False
        ) as client:
            while time.monotonic() < deadline:
                still_alive = (
                    read_proc_start_ticks(pid) == start_ticks
                    if start_ticks is not None
                    else is_pid_alive(pid)
                )
                if not still_alive:
                    raise DeployerRunnerError(
                        "uv_venv 插件进程在健康检查就绪前已退出，请检查日志"
                    )
                try:
                    resp = client.get(f"http://127.0.0.1:{host_port}/health")
                except (
                    httpx.NetworkError,
                    httpx.TimeoutException,
                    httpx.RemoteProtocolError,
                ):
                    pass
                else:
                    if resp.status_code == 200:
                        try:
                            body = resp.json()
                        except Exception:
                            body = None
                        if not (isinstance(body, dict) and body.get("ready") is False):
                            if isinstance(body, Mapping) and expected_device:
                                self._validate_uv_health_device(
                                    body,
                                    {},
                                    expected_device=expected_device,
                                    physical_gpu_uuid=physical_gpu_uuid,
                                )
                            return
                    elif resp.status_code != 503:
                        raise DeployerRunnerError(
                            f"uv_venv 插件启动探活返回 HTTP {resp.status_code}"
                        )
                time.sleep(0.25)
        raise DeployerRunnerError("uv_venv 插件启动探活超时（60s），未提交激活")

    def _save_uv_receipt(self, state_dir: Path, receipt: Mapping[str, Any]) -> None:
        target = state_dir / "receipt.json"
        os_primitives.atomic_write_text(
            target, json.dumps(dict(receipt), ensure_ascii=False, indent=2)
        )

    def _stage_local_uv_source(
        self,
        identity: _CatalogIdentity,
        state_dir: Path,
        target: Any,
        reporter: _JobProgressReporter,
        *,
        previous: Any = None,
    ) -> tuple[Any, dict[str, Any]]:
        from yoao._plugin_uv import (
            GitPluginSource,
            materialize_git_source_snapshot,
            materialize_local_source_snapshot,
            validate_package_within_allowed_roots,
            validate_uv_package_source,
        )

        source = identity.source
        reporter.event("preparing", "正在准备实例私有源码快照")
        wheels_dir = None
        if identity.source_kind == "git_source":
            path, tree = materialize_git_source_snapshot(
                GitPluginSource(**source),
                state_dir / "source",
                allowed_git_hosts=self.allowed_git_hosts,
            )
        elif source.get("offline_bundle_sha256"):
            from yoao._plugin_offline import verify_and_extract_offline_uv_source_bundle

            archive = Path(source["path"])
            if (
                not archive.is_absolute()
                or not archive.is_file()
                or archive.resolve() != archive
            ):
                raise DeployerRunnerError("离线归档路径无效", rolled_back=True)
            validate_package_within_allowed_roots(
                archive.parent, self.allowed_build_roots
            )
            bundle = verify_and_extract_offline_uv_source_bundle(
                archive,
                state_dir / "offline",
                target=target,
                expected_archive_sha256=source["offline_bundle_sha256"],
            )
            path = Path(bundle["local_source"]["path"])
            tree = bundle["local_source"]["source_tree_sha256"]
            wheels_dir = bundle["wheels_dir"]
        else:
            original = Path(source["path"])
            if not original.is_absolute() or state_dir.is_relative_to(
                original.resolve()
            ):
                raise DeployerRunnerError(
                    "本地源码路径无效或包含实例目录", rolled_back=True
                )
            path, tree = materialize_local_source_snapshot(
                original,
                state_dir / "source",
                allowed_roots=self.allowed_build_roots,
                expected_source_tree_sha256=source["source_tree_sha256"],
            )
        reporter.event("validating", "正在核验源码清单、锁文件和目标设备")
        validated = validate_uv_package_source(
            path,
            source_tier=identity.source_tier,
            allowed_roots=[state_dir],
            target=target,
            allow_authorized_third_party=identity.source_tier != "official",
        )
        metadata = identity.uv_metadata(validated, tree, previous=previous)
        if validated.system_dependencies:
            from plugin_ssh_deployer import missing_uv_system_dependencies

            missing = missing_uv_system_dependencies(validated.system_dependencies)
            if missing:
                raise DeployerRunnerError(
                    f"节点缺少系统依赖：{', '.join(missing)}", rolled_back=True
                )
        metadata.update(
            package_dir=str(path),
            lockfile_path=str(validated.lockfile_path),
            venv_path=str(state_dir / "venv"),
        )
        if wheels_dir:
            metadata["wheels_dir"] = str(wheels_dir)
        return validated, metadata

    def _ingest_container_manifest_weights_into_cache(
        self,
        state_dir: Path,
        *,
        installation_id: str,
        payload: Mapping[str, Any],
        reporter: _JobProgressReporter,
    ) -> int:
        """Ingest ONLY manifest-declared, SHA-256-verified weights from inst-*/data into shared ref-counted artifact_cache."""
        from yoao.plugin_artifact_cache import (
            ArtifactIntegrityError,
            ArtifactOfflineMissError,
            WeightArtifactSpec,
        )

        data_dir = state_dir / "data"
        if not data_dir.is_dir():
            return 0
        raw_specs: list[Mapping[str, Any]] = []
        payload_weights = payload.get("catalog_weights")
        if isinstance(payload_weights, list):
            raw_specs.extend(w for w in payload_weights if isinstance(w, Mapping))
        manifest_file = data_dir / "pretrained-assets.json"
        if not raw_specs and manifest_file.is_file() and not manifest_file.is_symlink():
            try:
                doc = json.loads(manifest_file.read_text(encoding="utf-8"))
                if isinstance(doc, Mapping):
                    entries = doc.get("weights") or doc.get("assets") or []
                    if isinstance(entries, list):
                        raw_specs.extend(w for w in entries if isinstance(w, Mapping))
            except (OSError, ValueError):
                return 0
        if not raw_specs:
            return 0

        ingested = 0
        owner_ref = f"installation:{installation_id}"
        for entry in raw_specs:
            rel_path = str(entry.get("path") or "").strip()
            sha256_val = str(entry.get("sha256") or "").strip().lower()
            if not rel_path or not re.fullmatch(r"[0-9a-f]{64}", sha256_val):
                continue
            cand_file = data_dir / rel_path
            if not cand_file.exists():
                continue
            spec = WeightArtifactSpec(
                id=str(entry.get("id") or rel_path),
                path=rel_path,
                sha256=sha256_val,
                size_bytes=(
                    int(entry["size_bytes"])
                    if isinstance(entry.get("size_bytes"), int)
                    else None
                ),
                license=str(entry.get("license") or "Apache-2.0"),
                redistributable=bool(entry.get("redistributable", True)),
                auth_scope=(
                    str(entry["auth_scope"]).strip()
                    if isinstance(entry.get("auth_scope"), str)
                    and entry["auth_scope"].strip()
                    else None
                ),
            )
            try:
                self.artifact_cache.ingest_verified_local_file(
                    spec,
                    cand_file,
                    owner_ref=owner_ref,
                    caller_auth_scopes=list(payload.get("caller_auth_scopes") or ()),
                    accepted_licenses=list(payload.get("accepted_licenses") or ()),
                )
                ingested += 1
            except (ArtifactIntegrityError, ArtifactOfflineMissError) as exc:
                reporter.log(
                    f"跳过未通过清单校验的权重文件 {rel_path}：{exc}",
                    stream="system",
                    phase="preparing",
                )
        if ingested:
            reporter.log(
                f"已按清单将 {ingested} 项校验权重入库共享引用计数缓存（owner={owner_ref}）。",
                stream="stdout",
                phase="preparing",
            )
        return ingested

    def _deploy_inference_uv(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        from yoao._plugin_uv import (
            prepare_uv_package_weights,
            spawn_uv_plugin_process,
            stop_uv_plugin_process,
        )
        from yoao.plugin_artifact_cache import ArtifactCacheError, TargetMachineSpec
        from yoao.contracts.inference.plugin import (
            PluginActivateRequest,
            PluginResourceBinding,
            PreparePluginInstallation,
        )

        if self.api_client is None or not hasattr(self.api_client, "plugins"):
            raise DeployerRunnerError("未配置平台 API 客户端，无法部署 uv 独立环境插件")

        payload = job["payload"]
        name = str(payload.get("name") or "").strip()
        identity = _CatalogIdentity(
            payload, "uv_venv", allowed_git_hosts=self.allowed_git_hosts
        )
        host_port = int(payload["host_port"])
        if host_port not in self.allowed_ports:
            raise DeployerRunnerError(
                f"宿主端口 {host_port} 未在部署器白名单内", rolled_back=True
            )
        if host_port in self._current_occupied_ports():
            raise DeployerRunnerError(
                f"目标宿主端口 {host_port} 已被占用，请换用空闲端口", rolled_back=True
            )

        gpu_resource_id = payload.get("gpu_resource_id")
        physical_gpu_uuid = payload.get("physical_gpu_uuid")
        self._check_local_gpu(gpu_resource_id, physical_gpu_uuid)

        requested_device = str(payload.get("device") or "").strip().lower()
        effective_device = (
            requested_device
            if requested_device in {"cpu", "cuda", "mps"}
            else ("cuda" if (gpu_resource_id or physical_gpu_uuid) else "cpu")
        )
        local_uv_target = TargetMachineSpec(
            os=self.host_os,
            arch=self.host_arch,
            device=effective_device,
            execution_mode="uv_venv",
        )
        identity.check_target(local_uv_target)

        state_dir = _safe_private_dir(self.state_root / f"uv-{uuid.uuid4().hex[:12]}")
        prepared_id: str | None = None
        spawned_receipt = None
        spawned_boot_id: str | None = None

        try:
            validated, source = self._stage_local_uv_source(
                identity, state_dir, local_uv_target, reporter
            )
            if validated.manifest.resource.device == "cuda" and not (
                gpu_resource_id and physical_gpu_uuid
            ):
                raise DeployerRunnerError(
                    "该 uv 插件需要独占 GPU 槽位", rolled_back=True
                )
            reporter.event("preparing", "正在创建独立 uv 虚拟环境并安装锁定依赖")
            rebuilt = _ensure_local_uv_environment(state_dir, source)
            _verify_local_uv_snapshot(state_dir, source)
            venv_dir = Path(source["venv_path"])
            reporter.log(
                f"独立 uv 环境就绪（rebuilt={rebuilt}, lock={validated.lockfile_sha256[:12]}...）",
                stream="stdout",
                phase="preparing",
            )

            inst_uuid = uuid.uuid4()
            auth_token = secrets.token_urlsafe(48)
            binding = PluginResourceBinding(
                gpu_resource_id=gpu_resource_id,
                physical_gpu_uuid=physical_gpu_uuid,
                logical_device=(
                    "cuda:0" if validated.manifest.resource.device == "cuda" else "cpu"
                ),
            )
            endpoint_url = f"http://{self.endpoint_host}:{host_port}"
            prepared = self.api_client.plugins.prepare(
                PreparePluginInstallation(
                    installation_id=inst_uuid,
                    name=name,
                    url=endpoint_url,
                    auth_token=auth_token,
                    manifest=validated.manifest,
                    resource=binding,
                )
            )
            prepared_id = str(prepared.installation.installation_id)

            if validated.weights:
                reporter.event(
                    "preparing",
                    f"正在从共享引用计数缓存准备并核验 {len(validated.weights)} 个权重文件",
                )
                try:
                    materialized_weights = prepare_uv_package_weights(
                        validated,
                        state_dir=state_dir,
                        owner_ref=f"installation:{prepared_id}",
                        cache=self.artifact_cache,
                        offline=source["offline"],
                        caller_auth_scopes=list(
                            payload.get("caller_auth_scopes") or ("public",)
                        ),
                        accepted_licenses=list(payload.get("accepted_licenses") or ()),
                    )
                except ArtifactCacheError as exc:
                    raise DeployerRunnerError(str(exc), rolled_back=True) from None
                reused_cnt = sum(1 for w in materialized_weights if w.cache_hit)
                reporter.log(
                    f"权重准备完成（总数={len(materialized_weights)}, 复用缓存={reused_cnt}）",
                    stream="stdout",
                    phase="preparing",
                )

            reporter.event(
                "activating", "正在以受限身份启动独立 uv 插件进程并等待健康检查"
            )
            spawned_receipt, spawned_boot_id = spawn_uv_plugin_process(
                installation_id=prepared.installation.installation_id,
                registry_id=prepared.registry_id,
                package_dir=validated.package_dir,
                venv_dir=venv_dir,
                state_dir=state_dir,
                entrypoint=validated.manifest.entrypoint or [],
                lockfile_path=validated.lockfile_path,
                lockfile_sha256=validated.lockfile_sha256,
                entrypoint_sha256=validated.entrypoint_sha256,
                host_port=host_port,
                auth_token=auth_token,
                resource=binding,
                gpu_verify_keyring=(
                    self.gpu_verify_keyring if physical_gpu_uuid else None
                ),
                launch_generation=1,
                plugin_id=validated.manifest.plugin_id,
                plugin_version=validated.manifest.version,
                manifest=validated.manifest,
            )
            receipt = {
                "version": 1,
                "execution_mode": "uv_venv",
                "api_origin": self.api_url.rstrip("/"),
                "installation_id": prepared_id,
                "registry_id": str(prepared.registry_id),
                "name": name,
                "token": auth_token,
                "phase": "launching",
                "launch_generation": spawned_receipt.launch_generation,
                **source,
                "host_port": host_port,
                "resource": binding.model_dump(mode="json"),
                "launch": spawned_receipt.model_dump(mode="json"),
                "host_boot_id": spawned_boot_id,
            }
            self._save_uv_receipt(state_dir, receipt)
            expected_dev = validated.manifest.resource.device
            self._wait_local_http_ready(
                host_port,
                pid=spawned_receipt.pid,
                start_ticks=spawned_receipt.start_ticks,
                expected_device=expected_dev,
                physical_gpu_uuid=physical_gpu_uuid,
            )
            if self._endpoint_prober is not None:
                h_doc, s_doc = self._endpoint_prober(host_port, auth_token)
                self._validate_uv_health_device(
                    h_doc,
                    s_doc,
                    expected_device=expected_dev,
                    physical_gpu_uuid=physical_gpu_uuid,
                )

            activated = self.api_client.plugins.activate(
                prepared_id,
                PluginActivateRequest(
                    expected_revision=prepared.installation.revision,
                    process_receipt=spawned_receipt,
                ),
            )
            inst = activated.installation
            receipt.update(phase="active", registry_id=str(activated.registry_id))
            self._save_uv_receipt(state_dir, receipt)
            return {
                "installation_id": prepared_id,
                "plugin_id": inst.manifest.plugin_id,
                "version": getattr(inst.manifest, "version", None),
                "models": [
                    m.id for m in (getattr(inst.manifest, "models", None) or [])
                ],
                "endpoint_url": endpoint_url,
                "execution_mode": "uv_venv",
                **_uv_result(source),
                "pid": spawned_receipt.pid,
                "pgid": spawned_receipt.pgid,
                "launch_generation": spawned_receipt.launch_generation,
                "rebuilt_venv": rebuilt,
                "status": inst.status,
                "revision": inst.revision,
                "deployment": self.deployment,
                "endpoint_host": self.endpoint_host,
                "needs_asset_approval": inst.manifest.weight_plan is not None,
                "auto_approved_assets": False,
                "trial_ready": inst.manifest.weight_plan is None,
            }
        except Exception as exc:
            if spawned_receipt is not None:
                try:
                    stop_uv_plugin_process(
                        pid=spawned_receipt.pid,
                        pgid=spawned_receipt.pgid,
                        expected_start_ticks=spawned_receipt.start_ticks,
                        expected_venv_path=spawned_receipt.venv_path,
                        expected_host_boot_id=spawned_boot_id,
                    )
                except Exception as stop_exc:
                    receipt.update(
                        phase="requires_inspection", requires_inspection=True
                    )
                    self._save_uv_receipt(state_dir, receipt)
                    raise DeployerRunnerError(
                        f"{exc}；无法确认新进程退出：{stop_exc}",
                        result={
                            "installation_id": prepared_id,
                            "requires_inspection": True,
                        },
                    ) from None
            rolled_back = True
            if prepared_id is not None:
                self.artifact_cache.release_owner_refs(f"installation:{prepared_id}")
                rolled_back = self._cancel_prepared_installation(prepared_id, reporter)
            if rolled_back:
                shutil.rmtree(state_dir, ignore_errors=True)
            raise DeployerRunnerError(str(exc), rolled_back=rolled_back) from None

    @staticmethod
    def _verify_expected_launch_identity(
        receipt: Mapping[str, Any],
        expected_identity: Mapping[str, Any] | None,
        *,
        runtime_mode: str,
    ) -> None:
        """Verify submission-time startup identity against the live receipt; never replace with latest."""
        if not isinstance(expected_identity, Mapping) or not expected_identity:
            return
        cur_launch = (
            receipt.get("launch") if isinstance(receipt.get("launch"), Mapping) else {}
        )
        if runtime_mode == "container":
            exp_cid = expected_identity.get("container_id")
            if exp_cid is not None and str(cur_launch.get("container_id") or "") != str(
                exp_cid
            ):
                raise DeployerRunnerError(
                    f"拒绝过期容器启动身份操作（expected_container_id={exp_cid}, actual={cur_launch.get('container_id')}）",
                    rolled_back=True,
                )
            exp_img = expected_identity.get("image_id")
            if exp_img is not None and str(cur_launch.get("image_id") or "") != str(
                exp_img
            ):
                raise DeployerRunnerError(
                    f"拒绝过期容器镜像身份操作（expected_image_id={exp_img}, actual={cur_launch.get('image_id')}）",
                    rolled_back=True,
                )
            exp_started = expected_identity.get("started_at")
            if exp_started is not None and str(receipt.get("started_at") or "") != str(
                exp_started
            ):
                raise DeployerRunnerError(
                    "拒绝过期容器启动时间操作，目标实例已被重新拉起",
                    rolled_back=True,
                )
            return

        cur_gen = receipt.get("launch_generation")
        if cur_gen is None and isinstance(cur_launch, Mapping):
            cur_gen = cur_launch.get("launch_generation")
        exp_gen = expected_identity.get("launch_generation")
        if exp_gen is not None and (cur_gen is None or int(cur_gen) != int(exp_gen)):
            raise DeployerRunnerError(
                f"拒绝过期进程代次操作（expected_generation={exp_gen}, active_generation={cur_gen}）",
                rolled_back=True,
            )
        exp_pid = expected_identity.get("pid")
        if exp_pid is not None and (
            cur_launch.get("pid") is None or int(cur_launch["pid"]) != int(exp_pid)
        ):
            raise DeployerRunnerError(
                f"拒绝过期进程 PID 操作（expected_pid={exp_pid}, actual_pid={cur_launch.get('pid')}）",
                rolled_back=True,
            )
        exp_pgid = expected_identity.get("pgid")
        if exp_pgid is not None and (
            cur_launch.get("pgid") is None or int(cur_launch["pgid"]) != int(exp_pgid)
        ):
            raise DeployerRunnerError(
                f"拒绝过期进程组 PGID 操作（expected_pgid={exp_pgid}, actual_pgid={cur_launch.get('pgid')}）",
                rolled_back=True,
            )
        exp_ticks = expected_identity.get("start_ticks")
        if exp_ticks is not None and str(cur_launch.get("start_ticks") or "") != str(
            exp_ticks
        ):
            raise DeployerRunnerError(
                "拒绝过期进程启动时钟（start_ticks 不匹配，疑似 PID 复用或已重启）",
                rolled_back=True,
            )
        exp_boot = expected_identity.get("host_boot_id") or expected_identity.get(
            "boot_id"
        )
        cur_boot = receipt.get("host_boot_id") or cur_launch.get("host_boot_id")
        if (
            exp_boot is not None
            and cur_boot is not None
            and str(cur_boot) != str(exp_boot)
        ):
            raise DeployerRunnerError(
                "拒绝跨宿主机重启的过期进程操作（host_boot_id 不匹配）",
                rolled_back=True,
            )

    def _prepare_local_weights(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        from yoao._plugin_uv import verify_process_identity

        payload = job["payload"]
        inst_id, state_dir, receipt = self._require_owned_state(
            payload["installation_id"]
        )
        if (
            receipt.get("execution_mode") != "uv_venv"
            or receipt.get("delivery_mode") == "ssh"
            or receipt.get("phase") != "active"
            or receipt.get("requires_inspection")
            or receipt.get("pending_start_job_id")
        ):
            raise DeployerRunnerError(
                "请选择当前节点上已激活的本机 uv 实例", rolled_back=True
            )
        self._verify_expected_launch_identity(
            receipt, payload.get("expected_launch_identity"), runtime_mode="uv_venv"
        )
        launch = receipt["launch"]
        alive, reason = verify_process_identity(
            pid=launch["pid"],
            pgid=launch.get("pgid"),
            expected_start_ticks=launch["start_ticks"],
            expected_venv_path=receipt["venv_path"],
            expected_host_boot_id=receipt.get("host_boot_id"),
        )
        if not alive:
            raise DeployerRunnerError(f"实例进程身份已失效：{reason}", rolled_back=True)
        current = self.api_client.plugins.get(inst_id)
        if str(current.registry_id) != receipt["registry_id"]:
            raise DeployerRunnerError("实例登记身份已变化", rolled_back=True)
        return {
            **self._prepare_weights(
                job,
                current.installation,
                reporter,
                state_dir=state_dir,
                offline=bool(receipt.get("offline")),
            ),
            **_uv_result(receipt),
        }

    def _prepare_weights(
        self,
        job: dict[str, Any],
        inst: Any,
        reporter: _JobProgressReporter,
        *,
        state_dir: Path | None = None,
        ssh_client: Any = None,
        offline: bool = False,
    ) -> dict[str, Any]:
        from yoao.plugin_artifact_cache import WeightArtifactSpec
        from yoao.contracts.inference.plugin_assets import PluginWeightRequest

        payload = job["payload"]
        inst_id = str(inst.installation_id)
        plan = inst.manifest.weight_plan
        updating = job["action"] == "update_inference_plugin"
        if (
            plan is None
            or inst.status != "active"
            or inst_id
            != payload["candidate_installation_id" if updating else "installation_id"]
            or (not updating and inst.revision != payload["expected_revision"])
        ):
            raise DeployerRunnerError(
                "实例状态或修订已变更，请重新选择权重", rolled_back=True
            )
        state = self.api_client.plugins.asset_approval(inst_id)
        if updating:
            previous = self.api_client.plugins.asset_approval(
                payload["installation_id"]
            )
            request = PluginWeightRequest.for_update(
                plan, previous, payload["expected_asset_revision"], state
            )
        else:
            request = PluginWeightRequest.model_validate(payload["weights"])
        weights = request.resolve(plan, state)
        specs = [WeightArtifactSpec.from_mapping(w.model_dump()) for w in weights]
        scopes = sorted({w.auth_scope for w in weights})
        hits = 0
        if weights:
            reporter.event(
                "preparing",
                f"正在核验 {len(weights)} 个权重文件，仅下载缓存中缺少的文件",
            )
            if ssh_client is not None:
                import plugin_ssh_deployer

                hits = plugin_ssh_deployer.prepare_remote_uv_weights(
                    ssh_client,
                    installation_id=inst_id,
                    plugin_id=inst.manifest.plugin_id,
                    plugin_version=inst.manifest.version,
                    weights=[w.to_dict() for w in specs],
                    caller_auth_scopes=scopes,
                    accepted_licenses=request.accepted_licenses,
                    offline=offline,
                )
            else:
                assert state_dir is not None
                files = self.artifact_cache.materialize_weights_for_owner(
                    specs,
                    target_data_dir=state_dir / "data",
                    bundle_data_dir=state_dir / "offline" / "data" if offline else None,
                    owner_ref=f"installation:{inst_id}",
                    plugin_id=inst.manifest.plugin_id,
                    plugin_version=inst.manifest.version,
                    caller_auth_scopes=scopes,
                    accepted_licenses=request.accepted_licenses,
                    enforce_license_acceptance=True,
                    offline=offline,
                )
                hits = sum(w.cache_hit for w in files)
        reporter.event(
            "activating", "正在保存本次授权" if weights else "正在撤销权重授权"
        )
        decision = request.approval(state, weights, inst.revision, uuid.UUID(job["id"]))
        try:
            applied = self.api_client.plugins.set_asset_approval(inst_id, decision)
        except Exception:
            applied = self.api_client.plugins.asset_approval(inst_id)
            if applied.decision != decision:
                raise
        return {
            "installation_id": inst_id,
            "asset_revision": applied.revision,
            "approved_count": len(request.approved),
            "weight_count": len(weights),
            "cache_hits": hits,
            "downloaded": len(weights) - hits,
        }

    def _start_uv_inference(
        self,
        inst_id: str,
        state_dir: Path,
        receipt: dict[str, Any],
        reporter: _JobProgressReporter,
        *,
        expected_revision: int | None = None,
        expected_launch_identity: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        from yoao._plugin_uv import spawn_uv_plugin_process, stop_uv_plugin_process
        from yoao.contracts.inference.plugin import (
            PluginActivateRequest,
            PluginResourceBinding,
        )

        if self.api_client is None or not hasattr(self.api_client, "plugins"):
            raise DeployerRunnerError("未配置平台 API 客户端，无法重启 uv 插件")
        package_dir = Path(receipt["package_dir"])
        venv_dir = Path(receipt["venv_path"])
        lockfile_path = Path(receipt["lockfile_path"])
        lockfile_sha256 = str(receipt["lockfile_sha256"])
        entrypoint = list(receipt["entrypoint"])
        entrypoint_sha256 = str(receipt["entrypoint_sha256"])

        current = self.api_client.plugins.get(inst_id)
        if expected_revision is not None and current.installation.revision != int(
            expected_revision
        ):
            raise DeployerRunnerError(
                f"拒绝过期修订重启请求（expected_revision={expected_revision}, actual={current.installation.revision}）",
                rolled_back=True,
            )
        self._verify_expected_launch_identity(
            receipt, expected_launch_identity, runtime_mode="uv_venv"
        )
        self._verify_installed_uv(state_dir, receipt, current.installation.manifest)
        if receipt.get("source_tree_sha256"):
            from yoao._plugin_uv import UvPluginError, validate_uv_package_source
            from yoao.plugin_artifact_cache import (
                TargetMachineSpec,
                UnsupportedTargetError,
            )

            try:
                checked = validate_uv_package_source(
                    package_dir,
                    source_tier=receipt["source_tier"],
                    allowed_roots=[state_dir],
                    target=TargetMachineSpec(
                        self.host_os,
                        self.host_arch,
                        receipt["device"],
                        execution_mode="uv_venv",
                    ),
                    allow_authorized_third_party=receipt["source_tier"]
                    == "third_party",
                )
            except (UvPluginError, UnsupportedTargetError) as exc:
                raise DeployerRunnerError(str(exc), rolled_back=True) from None
            _check_installed_uv_target(checked, receipt, current.installation.manifest)
        if current.installation.status == "active" or (
            current.installation.status == "disabled" and receipt["phase"] == "active"
        ):
            reporter.event("stopping", "正在排空在途请求并安全停止上一代受管 uv 进程组")
            stop_res = self._stop_uv_inference(
                inst_id,
                state_dir,
                receipt,
                reporter,
                retire=False,
                expected_revision=expected_revision,
                expected_launch_identity=expected_launch_identity,
            )
            advanced_rev = int(stop_res["revision"])
            current = self.api_client.plugins.get(inst_id)
            if current.installation.revision != advanced_rev:
                raise DeployerRunnerError(
                    f"重启期间实例修订被并发修改（expected={advanced_rev}, actual={current.installation.revision}）",
                    rolled_back=True,
                )
            self._verify_installed_uv(state_dir, receipt, current.installation.manifest)
            reporter.event("activating", "正在核验锁文件并拉起新一代独立 uv 推理进程")

        prev_gen = int(
            receipt.get("launch_generation")
            or (
                receipt.get("launch", {}).get("launch_generation")
                if isinstance(receipt.get("launch"), Mapping)
                else 0
            )
            or 0
        )
        next_generation = prev_gen + 1

        binding = PluginResourceBinding.model_validate(receipt["resource"])
        host_port = int(receipt["host_port"])
        auth_token = str(receipt["token"])
        expected_dev = str(receipt.get("device") or "") or (
            "cuda" if binding.logical_device.startswith("cuda") else "cpu"
        )
        rebuilt = False
        if receipt.get("source_tree_sha256"):
            rebuilt = _ensure_local_uv_environment(state_dir, receipt, restart=True)
            if rebuilt:
                _verify_local_uv_snapshot(state_dir, receipt)
        reporter.log(
            f"核验 uv 虚拟环境完成（锁与解释器未变更则跳过重建，rebuilt={rebuilt}, generation={next_generation}）",
            stream="stdout",
            phase="activating",
        )
        spawned_receipt, boot_id = spawn_uv_plugin_process(
            installation_id=current.installation.installation_id,
            registry_id=current.registry_id,
            package_dir=package_dir,
            venv_dir=venv_dir,
            state_dir=state_dir,
            entrypoint=entrypoint,
            lockfile_path=lockfile_path,
            lockfile_sha256=lockfile_sha256,
            entrypoint_sha256=entrypoint_sha256,
            host_port=host_port,
            auth_token=auth_token,
            resource=binding,
            gpu_verify_keyring=(
                self.gpu_verify_keyring if binding.physical_gpu_uuid else None
            ),
            launch_generation=next_generation,
            plugin_id=getattr(current.installation.manifest, "plugin_id", None),
            plugin_version=getattr(current.installation.manifest, "version", None),
            manifest=current.installation.manifest,
        )
        try:
            self._wait_local_http_ready(
                host_port,
                pid=spawned_receipt.pid,
                start_ticks=spawned_receipt.start_ticks,
                expected_device=expected_dev,
                physical_gpu_uuid=binding.physical_gpu_uuid,
            )
            if self._endpoint_prober is not None:
                h_doc, s_doc = self._endpoint_prober(host_port, auth_token)
                self._validate_uv_health_device(
                    h_doc,
                    s_doc,
                    expected_device=expected_dev,
                    physical_gpu_uuid=binding.physical_gpu_uuid,
                )
            activated = self.api_client.plugins.activate(
                inst_id,
                PluginActivateRequest(
                    expected_revision=current.installation.revision,
                    process_receipt=spawned_receipt,
                ),
            )
        except Exception:
            try:
                stop_uv_plugin_process(
                    pid=spawned_receipt.pid,
                    pgid=spawned_receipt.pgid,
                    expected_start_ticks=spawned_receipt.start_ticks,
                    expected_venv_path=spawned_receipt.venv_path,
                    expected_host_boot_id=boot_id,
                    expected_launch_generation=spawned_receipt.launch_generation,
                    active_launch_generation=spawned_receipt.launch_generation,
                )
            except Exception:
                pass
            raise
        receipt["phase"] = "active"
        receipt["launch_generation"] = spawned_receipt.launch_generation
        receipt["launch"] = spawned_receipt.model_dump(mode="json")
        receipt["host_boot_id"] = boot_id
        receipt.pop("requires_inspection", None)
        self._save_uv_receipt(state_dir, receipt)
        inst = activated.installation
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
            "pid": spawned_receipt.pid,
            "pgid": spawned_receipt.pgid,
            "launch_generation": spawned_receipt.launch_generation,
            "rebuilt_venv": rebuilt,
            **_uv_result(receipt),
        }

    def _verify_installed_uv(
        self, state_dir: Path, receipt: Mapping[str, Any], manifest: Any
    ) -> None:
        _verify_local_uv_snapshot(
            state_dir,
            receipt,
            legacy_roots=(
                *self.allowed_build_roots,
                self.state_root / "artifact-cache",
            ),
        )
        if (
            manifest.entrypoint != receipt["entrypoint"]
            or manifest.lockfile_sha256 != receipt["lockfile_sha256"]
            or manifest.resource.device
            != receipt.get("device", manifest.resource.device)
        ):
            raise DeployerRunnerError("平台运行清单与私有收据不匹配", rolled_back=True)

    def _verify_installation_retirement_eligible(self, installation_id: str) -> None:
        if self._retirement_checker is not None:
            self._retirement_checker(installation_id)
            return
        res = self.transport.check_retirement_eligibility(
            installation_id=installation_id
        )
        if not isinstance(res, Mapping) or res.get("eligible") is not True:
            raise DeployerRunnerError(
                f"平台未确认实例 {installation_id} 满足退役资格，已停止卸载"
            )

    def _stop_uv_inference(
        self,
        inst_id: str,
        state_dir: Path,
        receipt: dict[str, Any],
        reporter: _JobProgressReporter,
        *,
        retire: bool = False,
        expected_launch_generation: int | None = None,
        expected_revision: int | None = None,
        expected_launch_identity: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        from yoao._plugin_uv import stop_uv_plugin_process, uv_process_group_exited
        from yoao.contracts.inference.plugin import (
            PluginProcessExit,
            PluginProcessLaunchReceipt,
        )

        if self.api_client is None or not hasattr(self.api_client, "plugins"):
            raise DeployerRunnerError("未配置平台 API 客户端，无法停止 uv 插件")

        self._verify_expected_launch_identity(
            receipt, expected_launch_identity, runtime_mode="uv_venv"
        )
        launch = receipt.get("launch")
        launch_gen: int | None = None
        if isinstance(launch, Mapping) and launch.get("launch_generation") is not None:
            launch_gen = int(launch["launch_generation"])
        active_gen = int(receipt.get("launch_generation") or launch_gen or 1)
        exp_id_gen = (
            int(expected_launch_identity["launch_generation"])
            if isinstance(expected_launch_identity, Mapping)
            and expected_launch_identity.get("launch_generation") is not None
            else None
        )
        target_gen = (
            expected_launch_generation
            if expected_launch_generation is not None
            else (
                exp_id_gen
                if exp_id_gen is not None
                else (launch_gen if launch_gen is not None else active_gen)
            )
        )
        if target_gen != active_gen:
            raise DeployerRunnerError(
                f"拒绝过期进程代次停止请求（expected_generation={target_gen}, active_generation={active_gen}）",
                rolled_back=True,
            )

        current = self.api_client.plugins.get(inst_id)
        if expected_revision is not None and current.installation.revision != int(
            expected_revision
        ):
            raise DeployerRunnerError(
                f"拒绝过期修订停止/卸载请求（expected_revision={expected_revision}, actual={current.installation.revision}）",
                rolled_back=True,
            )

        if retire:
            self._verify_installation_retirement_eligible(inst_id)

        op_revision = (
            int(expected_revision)
            if expected_revision is not None
            else current.installation.revision
        )
        if current.installation.status == "active":
            current = self.api_client.plugins.disable(inst_id, op_revision)
            op_revision = current.installation.revision
        exited = False
        if current.installation.status != "retired":
            if (
                expected_launch_identity
                and receipt["phase"] == "active"
                and current.installation.manifest.resource.device == "cpu"
                and reporter.job["action"]
                in {
                    "start_inference_container",
                    "stop_inference_container",
                    "retire_inference_container",
                }
            ):
                process = PluginProcessLaunchReceipt.model_validate(launch)
                exited = uv_process_group_exited(process, receipt.get("host_boot_id"))
            if exited:
                if probe_occupied_ports([receipt["host_port"]]):
                    raise DeployerRunnerError(
                        "原进程已退出，但端口仍被占用，请核查目标机"
                    )
                reporter.log("已核实原 uv 进程及进程组均已退出，正在核对平台启动记录")
                proof = self.api_client.plugins.quiesce(
                    inst_id,
                    op_revision,
                    process_exit=PluginProcessExit(
                        job_id=uuid.UUID(reporter.job["id"]),
                        runner_id=reporter.runner_id,
                        host_boot_id=uuid.UUID(receipt["host_boot_id"]),
                        launch=process,
                    ),
                )
            else:
                proof = self.api_client.plugins.quiesce(inst_id, op_revision)
            current = proof
            op_revision = current.installation.revision
            if getattr(proof, "safe_to_stop", True) is False:
                raise DeployerRunnerError("推理实例尚有在途流量未排空，拒绝强制停止")
            proof_launch = getattr(proof, "process_launch", None)
            if (
                proof_launch is not None
                and proof_launch.launch_generation != active_gen
            ):
                raise DeployerRunnerError(
                    f"平台排空证明代次（{proof_launch.launch_generation}）与本地受管进程代次（{active_gen}）不一致，拒绝发送信号"
                )
        if not exited and isinstance(launch, Mapping) and launch.get("pid"):
            exp_pid = (
                int(expected_launch_identity["pid"])
                if isinstance(expected_launch_identity, Mapping)
                and expected_launch_identity.get("pid") is not None
                else int(launch["pid"])
            )
            raw_pgid = (
                expected_launch_identity.get("pgid")
                if isinstance(expected_launch_identity, Mapping)
                and expected_launch_identity.get("pgid") is not None
                else launch.get("pgid")
            )
            raw_ticks = (
                expected_launch_identity.get("start_ticks")
                if isinstance(expected_launch_identity, Mapping)
                and expected_launch_identity.get("start_ticks") is not None
                else launch.get("start_ticks")
            )
            exp_boot = (
                expected_launch_identity.get("host_boot_id")
                if isinstance(expected_launch_identity, Mapping)
                and expected_launch_identity.get("host_boot_id") is not None
                else receipt.get("host_boot_id")
            )
            try:
                outcome = stop_uv_plugin_process(
                    pid=exp_pid,
                    pgid=int(raw_pgid) if raw_pgid is not None else None,
                    expected_start_ticks=(
                        str(raw_ticks) if raw_ticks is not None else None
                    ),
                    expected_venv_path=str(launch.get("venv_path") or ""),
                    expected_host_boot_id=exp_boot,
                    expected_launch_generation=target_gen,
                    active_launch_generation=active_gen,
                )
            except Exception as exc:
                receipt["requires_inspection"] = True
                receipt["phase"] = "requires_inspection"
                self._save_uv_receipt(state_dir, receipt)
                raise DeployerRunnerError(
                    f"终止受管 uv 进程组失败，保留待核查状态：{exc}"
                ) from None
            reporter.log(
                f"受管 uv 进程组已终止（outcome={outcome}, pgid={raw_pgid}, generation={active_gen}）",
                stream="stdout",
                phase="retiring" if retire else "stopping",
            )
        if retire:
            if current.installation.status != "retired":
                current = self.api_client.plugins.retire(inst_id, op_revision)
            token_file = state_dir / "data" / "token"
            token_file.unlink(missing_ok=True)
            for name in ("venv", ".venv", "source", "offline"):
                shutil.rmtree(state_dir / name, ignore_errors=True)
            self.artifact_cache.release_owner_refs(f"installation:{inst_id}")
            receipt.pop("token", None)
            receipt.pop("requires_inspection", None)
            receipt["phase"] = "retired"
        else:
            receipt.pop("requires_inspection", None)
            receipt["phase"] = "disabled"
        self._save_uv_receipt(state_dir, receipt)
        inst = current.installation
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
            **_uv_result(receipt),
        }

    @staticmethod
    def _call_deployment_lifecycle_method(
        method: Any,
        *,
        expected_revision: int | None,
        expected_launch_identity: Mapping[str, Any] | None,
    ) -> Any:
        import inspect

        sig = inspect.signature(method)
        kwargs: dict[str, Any] = {}
        if "expected_revision" in sig.parameters:
            kwargs["expected_revision"] = expected_revision
        if "expected_launch_identity" in sig.parameters:
            kwargs["expected_launch_identity"] = expected_launch_identity
        return method(**kwargs)

    def _start_inference_container(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        payload = job["payload"]
        inst_id = str(payload["installation_id"])
        expected_revision = (
            int(payload["expected_revision"])
            if payload.get("expected_revision") is not None
            else None
        )
        expected_identity = (
            dict(payload["expected_launch_identity"])
            if isinstance(payload.get("expected_launch_identity"), Mapping)
            else None
        )
        normalized, state_dir, receipt = self._require_owned_state(inst_id)
        if receipt.get("delivery_mode") == "ssh":
            raise DeployerRunnerError(
                "SSH 远程受管实例不保留持久凭据，请通过 SSH 重新授权执行远程重启",
                rolled_back=True,
            )
        if receipt.get("execution_mode") == "uv_venv":
            reporter.event("activating", "正在核验锁文件并重新拉起独立 uv 推理进程")
            return self._start_uv_inference(
                normalized,
                state_dir,
                receipt,
                reporter,
                expected_revision=expected_revision,
                expected_launch_identity=expected_identity,
            )
        if not receipt.get("restart_candidate"):
            self._verify_expected_launch_identity(
                receipt, expected_identity, runtime_mode="container"
            )
        deployment = self._make_deployment(state_dir)
        reporter.event("activating", "正在从已验证收据拉起推理容器并执行健康检查")
        res = self._call_deployment_lifecycle_method(
            deployment.restart,
            expected_revision=expected_revision,
            expected_launch_identity=expected_identity,
        )
        inst = res.installation
        reporter.log(
            f"推理容器已重新激活：installation_id={inst.installation_id} rev={inst.revision}",
            stream="stdout",
            phase="activating",
        )
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
        }

    def _refresh_available_gpus(self) -> list[dict[str, Any]]:
        if self._gpu_prober is None:
            return self.available_gpus
        try:
            refreshed = self._gpu_prober()
        except Exception:
            return self.available_gpus
        if isinstance(refreshed, Sequence) and not isinstance(
            refreshed, (str, bytes, bytearray)
        ):
            self.available_gpus = [
                dict(slot) for slot in refreshed if isinstance(slot, Mapping)
            ]
        return self.available_gpus

    def _current_driver_version(self) -> str | None:
        if self._driver_version_prober is not None:
            return self._driver_version_prober()
        try:
            nvidia_mod = Path("/sys/module/nvidia/version")
            if nvidia_mod.is_file():
                val = nvidia_mod.read_text(encoding="utf-8").strip()
                if val:
                    return val
        except OSError:
            pass
        try:
            proc = subprocess.run(
                [
                    "nvidia-smi",
                    "--query-gpu=driver_version",
                    "--format=csv,noheader",
                ],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            if proc.returncode == 0:
                first = next(
                    (line.strip() for line in proc.stdout.splitlines() if line.strip()),
                    None,
                )
                if first:
                    return first
        except OSError:
            pass
        return None

    def _recover_inference_container(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        from yoao.contracts.inference.plugin import PluginOfflineContainerTermination

        payload = job["payload"]
        inst_id = str(payload["installation_id"])
        termination_kind = str(payload.get("termination_kind") or "host_reboot")
        if termination_kind not in {"host_reboot", "legacy_host_reboot_takeover"}:
            raise _RecoveryBlockedError(
                f"不支持的离线终止类型：{termination_kind}",
                blocker_code="invalid_termination_kind",
            )
        normalized, state_dir, receipt = self._require_owned_state(inst_id)
        if (
            receipt.get("delivery_mode") == "ssh"
            or receipt.get("execution_mode") == "uv_venv"
        ):
            raise _RecoveryBlockedError(
                "自动恢复仅支持本机容器模式推理插件实例。",
                blocker_code="unsupported_execution_mode",
            )

        docker_ok, _, _ = self._detect_execution_capabilities()
        if not docker_ok:
            raise _RecoveryDeferError(
                "等待宿主机 Docker 守护进程就绪。",
                consume_attempt=False,
                delay_seconds=5,
                waiting_for=["docker"],
                recovery_stage="waiting_dependencies",
            )

        config_obj = (
            receipt.get("config") if isinstance(receipt.get("config"), Mapping) else {}
        )
        launch_obj = (
            receipt.get("launch") if isinstance(receipt.get("launch"), Mapping) else {}
        )
        launch_res = (
            launch_obj.get("resource")
            if isinstance(launch_obj.get("resource"), Mapping)
            else {}
        )
        required_gpu_uuid = (
            config_obj.get("physical_gpu_uuid")
            or launch_res.get("physical_gpu_uuid")
            or None
        )
        if required_gpu_uuid:
            self._refresh_available_gpus()
            visible_uuids = {
                slot.get("physical_gpu_uuid")
                for slot in self.available_gpus
                if isinstance(slot, Mapping) and slot.get("physical_gpu_uuid")
            }
            if required_gpu_uuid not in visible_uuids:
                raise _RecoveryDeferError(
                    f"等待物理 GPU {required_gpu_uuid} 与 NVIDIA 驱动就绪。",
                    consume_attempt=False,
                    delay_seconds=5,
                    waiting_for=["nvidia_gpu"],
                    recovery_stage="waiting_dependencies",
                )

        live_host_boot_id = (self._current_host_boot_id() or "").strip()
        if not live_host_boot_id:
            raise _RecoveryDeferError(
                "无法读取当前宿主机 /proc/sys/kernel/random/boot_id，稍后重试。",
                consume_attempt=False,
                delay_seconds=5,
                waiting_for=["host_boot_id"],
                recovery_stage="waiting_dependencies",
            )
        payload_boot_id = str(payload.get("current_host_boot_id") or "").strip()
        if (
            termination_kind == "legacy_host_reboot_takeover"
            and payload_boot_id
            and payload_boot_id != live_host_boot_id
        ):
            raise _RecoveryBlockedError(
                "宿主机在存量接管审批后再次发生重启，已拒绝沿用旧审批，请重新执行预检并审批。",
                blocker_code="host_boot_id_changed",
            )
        current_host_boot_id = live_host_boot_id

        launch = (
            receipt.get("launch")
            if isinstance(receipt.get("launch"), Mapping)
            else None
        )
        if not isinstance(launch, Mapping) or not isinstance(
            launch.get("container_id"), str
        ):
            raise _RecoveryBlockedError(
                "本地收据缺少原容器 launch 标识，已转入人工核查。",
                blocker_code="evidence_conflict",
            )

        recorded_boot_id = (
            str(payload.get("previous_host_boot_id") or "").strip()
            or str(receipt.get("host_boot_id") or "").strip()
            or str(launch.get("host_boot_id") or "").strip()
            or None
        )
        if termination_kind == "host_reboot":
            if not recorded_boot_id:
                raise _RecoveryBlockedError(
                    "存量实例缺少历史 host_boot_id，禁止无人值守自动恢复；请使用超管一次性接管预检。",
                    blocker_code="legacy_missing_host_boot_id",
                )
            if recorded_boot_id == current_host_boot_id:
                raise _RecoveryBlockedError(
                    "宿主机 boot_id 未变化，属于同一次开机内的异常退出，拒绝执行跨重启恢复。",
                    blocker_code="same_boot_exit",
                )

        expected_intent_rev = (
            int(payload["expected_intent_revision"])
            if payload.get("expected_intent_revision") is not None
            else None
        )
        expected_rev = (
            int(payload["expected_revision"])
            if payload.get("expected_revision") is not None
            else None
        )

        if (
            receipt.get("phase") == "active"
            and not receipt.get("restart_candidate")
            and receipt.get("host_boot_id") == current_host_boot_id
            and self.runtime is not None
        ):
            try:
                insp = self.runtime.inspect_container(
                    container_id=launch["container_id"]
                )
                if insp is not None and insp.state.running:
                    return {
                        "installation_id": normalized,
                        "status": "active",
                        "outcome": "recovered",
                        "already_active": True,
                        "host_boot_id": current_host_boot_id,
                    }
            except Exception:
                pass

        offline_kwargs: dict[str, Any] = {
            "termination_kind": termination_kind,
            "container_id": str(launch["container_id"]),
            "current_host_boot_id": uuid.UUID(current_host_boot_id),
        }
        if recorded_boot_id:
            offline_kwargs["previous_host_boot_id"] = uuid.UUID(recorded_boot_id)
        if termination_kind == "legacy_host_reboot_takeover":
            expected_cid = str(payload.get("container_id") or "").strip()
            if expected_cid and expected_cid != str(launch["container_id"]):
                raise _RecoveryBlockedError(
                    "存量接管容器 ID 与本地收据不一致，已拒绝执行。",
                    blocker_code="legacy_takeover_container_mismatch",
                )
            kbt_str = self._current_kernel_boot_time() or str(
                (payload.get("legacy_evidence") or {}).get("kernel_boot_time") or ""
            )
            if self.runtime is not None and not receipt.get("restart_candidate"):
                insp_legacy = self.runtime.inspect_container(
                    container_id=str(launch["container_id"])
                )
                if insp_legacy is not None:
                    if insp_legacy.state.running:
                        raise _RecoveryBlockedError(
                            "原容器仍在运行，拒绝执行存量一次性接管。",
                            blocker_code="container_still_running",
                        )
                    if self._check_container_has_live_pids(
                        str(launch["container_id"]), bool(insp_legacy.state.running)
                    ):
                        raise _RecoveryBlockedError(
                            "原容器 cgroup 存在存活进程，拒绝执行存量一次性接管。",
                            blocker_code="legacy_takeover_live_pids",
                        )
                    if not kbt_str or not insp_legacy.state.started_at:
                        raise _RecoveryBlockedError(
                            "缺少内核启动时刻或原容器启动时间，无法证明为跨重启残留，拒绝接管。",
                            blocker_code="legacy_takeover_timestamp_missing",
                        )
                    try:
                        kbt_dt = datetime.fromisoformat(kbt_str.replace("Z", "+00:00"))
                        st_dt = datetime.fromisoformat(
                            insp_legacy.state.started_at.replace("Z", "+00:00")
                        )
                        if st_dt >= kbt_dt:
                            raise _RecoveryBlockedError(
                                "原容器启动时间晚于本次内核启动时刻，非跨宿主机重启残留，拒绝接管。",
                                blocker_code="legacy_takeover_not_pre_boot",
                            )
                        fin_raw = (insp_legacy.state.finished_at or "").strip()
                        if fin_raw and not fin_raw.startswith("0001-01-01"):
                            fin_dt = datetime.fromisoformat(
                                fin_raw.replace("Z", "+00:00")
                            )
                            if fin_dt >= kbt_dt:
                                raise _RecoveryBlockedError(
                                    "原容器退出时间晚于本次内核启动时刻，非跨宿主机重启残留，拒绝接管。",
                                    blocker_code="legacy_takeover_not_pre_boot",
                                )
                    except _RecoveryBlockedError:
                        raise
                    except ValueError:
                        raise _RecoveryBlockedError(
                            "无法解析原容器或内核启动时间戳，拒绝执行存量接管。",
                            blocker_code="legacy_takeover_invalid_timestamp",
                        ) from None
            offline_kwargs["takeover_job_id"] = uuid.UUID(
                str(payload.get("takeover_job_id") or job["id"])
            )

        offline_term = PluginOfflineContainerTermination.model_validate(offline_kwargs)
        deployment = self._make_deployment(state_dir)
        reporter.event(
            "recovering",
            "正在校验离线终止证明、重建候选容器并按原快照恢复服务池状态",
            recovery_stage="offline_terminating",
        )
        driver_version = self._current_driver_version()
        try:
            res = deployment.recover_offline(
                offline_termination=offline_term,
                expected_revision=expected_rev,
                expected_intent_revision=expected_intent_rev,
                current_driver_version=driver_version,
                require_desired_running=True,
            )
        except Exception as exc:
            err_msg = str(exc)
            low = err_msg.lower()
            if "candidate cleanup failed" in low or "requires inspection" in low:
                raise _RecoveryBlockedError(
                    f"恢复取消后候选容器清理未确认，已保留现场并转入人工核查：{err_msg}",
                    blocker_code="candidate_cleanup_failed",
                ) from None
            if "desired_state" in low and "stopped" in low:
                return {
                    "installation_id": normalized,
                    "status": "disabled",
                    "outcome": "cancelled_desired_stopped",
                }
            if (
                "token_horizon_not_passed" in low
                or "token_expiry_high_water" in low
                or "gpu_offline_token_horizon_pending" in low
                or "wait_seconds" in low
            ):
                raise _RecoveryDeferError(
                    f"等待旧令牌有效期高水位围栏越过后继续离线终止：{err_msg}",
                    consume_attempt=False,
                    delay_seconds=5,
                    waiting_for=["token_expiry_high_water"],
                    recovery_stage="waiting_dependencies",
                ) from None
            if (
                "still running" in low
                or "image changed" in low
                or "does not match local receipt" in low
                or "host_boot_id" in low
                or "owner_node_id" in low
            ):
                raise _RecoveryBlockedError(
                    f"恢复前核验证据冲突，已停止自动重试：{err_msg}",
                    blocker_code="evidence_conflict",
                ) from None
            raise _RecoveryDeferError(
                f"自动恢复步骤暂时失败，将按指数退避重试：{err_msg}",
                consume_attempt=True,
                recovery_stage="backing_off",
            ) from None

        inst = res.installation
        reporter.log(
            f"异常恢复完成：installation_id={inst.installation_id} rev={inst.revision} boot={current_host_boot_id}",
            stream="stdout",
            phase="recovering",
        )
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
            "outcome": "recovered",
            "host_boot_id": current_host_boot_id,
        }

    def _stop_inference_container(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        payload = job["payload"]
        inst_id = str(payload["installation_id"])
        expected_revision = (
            int(payload["expected_revision"])
            if payload.get("expected_revision") is not None
            else None
        )
        expected_identity = (
            dict(payload["expected_launch_identity"])
            if isinstance(payload.get("expected_launch_identity"), Mapping)
            else None
        )
        normalized, state_dir, receipt = self._require_owned_state(inst_id)
        if receipt.get("delivery_mode") == "ssh":
            raise DeployerRunnerError(
                "SSH 远程受管实例不保留持久凭据，请通过 SSH 重新授权执行远程停止",
                rolled_back=True,
            )
        if receipt.get("execution_mode") == "uv_venv":
            reporter.event("stopping", "正在排空请求并停止独立 uv 推理进程组")
            return self._stop_uv_inference(
                normalized,
                state_dir,
                receipt,
                reporter,
                retire=False,
                expected_revision=expected_revision,
                expected_launch_identity=expected_identity,
            )
        self._verify_expected_launch_identity(
            receipt, expected_identity, runtime_mode="container"
        )
        deployment = self._make_deployment(state_dir)
        reporter.event("stopping", "正在排空在途推理请求并停止容器")
        res = self._call_deployment_lifecycle_method(
            deployment.disable,
            expected_revision=expected_revision,
            expected_launch_identity=expected_identity,
        )
        inst = res.installation
        reporter.log(
            f"推理容器已安全停止：installation_id={inst.installation_id} rev={inst.revision}",
            stream="stdout",
            phase="stopping",
        )
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
        }

    def _retire_inference_container(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        payload = job["payload"]
        inst_id = str(payload["installation_id"])
        expected_revision = (
            int(payload["expected_revision"])
            if payload.get("expected_revision") is not None
            else None
        )
        expected_identity = (
            dict(payload["expected_launch_identity"])
            if isinstance(payload.get("expected_launch_identity"), Mapping)
            else None
        )
        normalized, state_dir, receipt = self._require_owned_state(inst_id)
        if receipt.get("delivery_mode") == "ssh":
            raise DeployerRunnerError(
                "SSH 远程受管实例不保留持久凭据，请通过 SSH 重新授权执行远程卸载与退役",
                rolled_back=True,
            )
        if receipt.get("execution_mode") == "uv_venv":
            reporter.event("retiring", "正在核验无依赖、终止进程组并清理独立 uv 环境")
            return self._stop_uv_inference(
                normalized,
                state_dir,
                receipt,
                reporter,
                retire=True,
                expected_revision=expected_revision,
                expected_launch_identity=expected_identity,
            )
        self._verify_expected_launch_identity(
            receipt, expected_identity, runtime_mode="container"
        )
        self._verify_installation_retirement_eligible(normalized)
        deployment = self._make_deployment(state_dir)
        reporter.event("retiring", "正在核验无依赖并退役清理推理容器")
        res = self._call_deployment_lifecycle_method(
            deployment.uninstall,
            expected_revision=expected_revision,
            expected_launch_identity=expected_identity,
        )
        self.artifact_cache.release_owner_refs(f"installation:{normalized}")
        inst = res.installation
        reporter.log(
            f"推理容器已退役并清理：installation_id={inst.installation_id} rev={inst.revision}",
            stream="stdout",
            phase="retiring",
        )
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
        }

    def _logs_inference_container(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        inst_id = str(job["payload"]["installation_id"])
        raw_tail = job["payload"].get("tail")
        tail = (
            int(raw_tail) if isinstance(raw_tail, int) and 1 <= raw_tail <= 500 else 120
        )
        normalized, state_dir, receipt_data = self._require_owned_state(inst_id)
        if receipt_data.get("delivery_mode") == "ssh":
            raise DeployerRunnerError(
                "SSH 远程受管实例不保留持久凭据，请通过 SSH 重新授权读取远端日志",
                rolled_back=True,
            )
        secret_tokens: list[str] = []
        tok = receipt_data.get("token")
        if isinstance(tok, str) and tok.strip():
            secret_tokens.append(tok.strip())
        if self.api_token:
            secret_tokens.append(self.api_token)
        if receipt_data.get("execution_mode") == "uv_venv":
            from yoao._plugin_uv import read_uv_plugin_logs

            reporter.event(
                "validating", f"正在读取独立 uv 推理进程最近 {tail} 行脱敏日志"
            )
            sanitized_lines = read_uv_plugin_logs(
                state_dir, tail=tail, secret_tokens=secret_tokens
            )
            for line in sanitized_lines:
                reporter.log(line, stream="stdout", phase="validating")
            return {
                "installation_id": normalized,
                "execution_mode": "uv_venv",
                "tail": tail,
                "lines": sanitized_lines,
                **_uv_result(receipt_data),
            }
        container_name = f"yoao-plugin-{normalized}"
        reporter.event(
            "validating", f"正在读取受管容器 {container_name} 最近 {tail} 行日志"
        )
        proc = subprocess.run(
            [
                "docker",
                "--context",
                "default",
                "logs",
                "--tail",
                str(tail),
                container_name,
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if proc.returncode != 0:
            err_text = _redact_container_log_line(
                (proc.stderr or proc.stdout or "").strip(), secret_tokens
            )
            raise DeployerRunnerError(
                f"读取容器日志失败：{err_text or f'docker logs exit {proc.returncode}'}"
            )
        raw_lines = (proc.stdout + "\n" + proc.stderr).splitlines()
        sanitized_lines = [
            _redact_container_log_line(line, secret_tokens)
            for line in raw_lines[-tail:]
            if line.strip()
        ]
        for line in sanitized_lines:
            reporter.log(line, stream="stdout", phase="validating")
        return {
            "installation_id": normalized,
            "container_name": container_name,
            "tail": tail,
            "lines": sanitized_lines,
        }

    def _fetch_paired_node_credential(
        self,
        job_id: str,
        remote_node_id: str,
    ) -> dict[str, Any]:
        cleaned_node_id = str(remote_node_id or "").strip()
        if not cleaned_node_id:
            raise DeployerRunnerError(
                "缺少已配对远端节点标识 remote_node_id", rolled_back=True
            )
        if self._ssh_credential_consumer is not None:
            consumed = self._ssh_credential_consumer(
                cleaned_node_id,
                job_id=job_id,
                deployment=self.deployment,
                runner_id=self.runner_id,
                remote_node_id=cleaned_node_id,
            )
            if not isinstance(consumed, Mapping):
                raise DeployerRunnerError(
                    "已配对远端节点凭据响应格式异常", rolled_back=True
                )
            return dict(consumed)
        try:
            data = self.transport.post_runner_api(
                "/api/v1/admin/plugin-deployments/runners/paired-node-credentials",
                {
                    "job_id": job_id,
                    "deployment": self.deployment,
                    "runner_id": self.runner_id,
                    "remote_node_id": cleaned_node_id,
                },
                timeout=15,
            )
        except DeployerRunnerError as exc:
            raise DeployerRunnerError(
                str(exc),
                rolled_back=True,
                http_status=exc.http_status,
                transport_error=exc.transport_error,
            ) from None
        if not isinstance(data, Mapping):
            raise DeployerRunnerError(
                "已配对远端节点凭据响应格式异常", rolled_back=True
            )
        return dict(data)

    def _report_paired_node_fingerprint_mismatch(
        self,
        job_id: str,
        remote_node_id: str,
        observed_fingerprint: str,
    ) -> None:
        cleaned_node_id = str(remote_node_id or "").strip()
        cleaned_fp = str(observed_fingerprint or "").strip()
        if not cleaned_node_id or not cleaned_fp:
            return
        try:
            self.transport.post_runner_api(
                "/api/v1/admin/plugin-deployments/runners/paired-node-fingerprint-mismatch",
                {
                    "job_id": job_id,
                    "deployment": self.deployment,
                    "runner_id": self.runner_id,
                    "remote_node_id": cleaned_node_id,
                    "observed_fingerprint": cleaned_fp,
                },
                timeout=10,
            )
        except Exception:
            pass

    def _open_pinned_ssh_client(
        self,
        *,
        host: str,
        port: int,
        username: str,
        expected_fingerprint: str,
        cred: Mapping[str, Any],
        job_id: str | None = None,
        remote_node_id: str | None = None,
    ) -> Any:
        import plugin_ssh_deployer

        auth_method: Literal["password", "private_key"] = (
            "password" if cred.get("auth_method") == "password" else "private_key"
        )
        factory = self._ssh_client_factory or plugin_ssh_deployer.connect_pinned_ssh
        try:
            return factory(
                host=host,
                port=port,
                username=username,
                expected_fingerprint=expected_fingerprint,
                auth_method=auth_method,
                password=cred.get("ssh_password") or cred.get("password"),
                private_key=cred.get("ssh_private_key") or cred.get("private_key"),
                passphrase=cred.get("ssh_passphrase") or cred.get("passphrase"),
            )
        except plugin_ssh_deployer.SshHostKeyMismatchError as exc:
            effective_node_id = str(
                remote_node_id or cred.get("remote_node_id") or ""
            ).strip()
            observed_fp = getattr(exc, "observed_fingerprint", None)
            if not observed_fp:
                matches = re.findall(r"SHA256:[A-Za-z0-9+/]{43}", str(exc))
                for candidate in reversed(matches):
                    if candidate != expected_fingerprint:
                        observed_fp = candidate
                        break
            if job_id and effective_node_id and observed_fp:
                self._report_paired_node_fingerprint_mismatch(
                    job_id, effective_node_id, str(observed_fp)
                )
            raise

    def _save_ssh_target_mapping(
        self, installation_id: str, record: Mapping[str, Any]
    ) -> None:
        targets_dir = _safe_private_dir(self.state_root / "ssh-targets")
        safe_record = {
            k: v
            for k, v in record.items()
            if k
            not in {
                "ssh_password",
                "ssh_private_key",
                "ssh_passphrase",
                "password",
                "private_key",
                "passphrase",
                "ephemeral_credential_id",
                "token",
            }
        }
        target_path = targets_dir / f"{installation_id}.json"
        os_primitives.atomic_write_text(
            target_path, json.dumps(safe_record, indent=2, ensure_ascii=False)
        )

    def _probe_remote_plugin_endpoints(
        self,
        ssh_host: str,
        host_port: int,
        auth_token: str | None,
        *,
        expected_device: str | None = None,
        physical_gpu_uuid: str | None = None,
    ) -> tuple[Mapping[str, Any], Mapping[str, Any]]:
        if self._remote_endpoint_prober is not None:
            health_doc, setup_doc = self._remote_endpoint_prober(
                ssh_host, host_port, auth_token
            )
            if expected_device and isinstance(health_doc, Mapping) and health_doc:
                self._validate_uv_health_device(
                    health_doc,
                    setup_doc if isinstance(setup_doc, Mapping) else {},
                    expected_device=expected_device,
                    physical_gpu_uuid=physical_gpu_uuid,
                )
            return health_doc, setup_doc
        if not self._use_real_host_probes and self._endpoint_prober is not None:
            health_doc, setup_doc = self._endpoint_prober(host_port, auth_token)
            if expected_device and isinstance(health_doc, Mapping) and health_doc:
                self._validate_uv_health_device(
                    health_doc,
                    setup_doc if isinstance(setup_doc, Mapping) else {},
                    expected_device=expected_device,
                    physical_gpu_uuid=physical_gpu_uuid,
                )
            return health_doc, setup_doc
        if not self._use_real_host_probes:
            return {}, {}
        import httpx

        headers: dict[str, str] = {}
        if auth_token:
            headers["Authorization"] = f"Bearer {auth_token}"
        deadline = time.monotonic() + 45.0
        last_err = "连接超时"
        with httpx.Client(
            base_url=f"http://{ssh_host}:{host_port}",
            headers=headers,
            timeout=5.0,
            trust_env=False,
            follow_redirects=False,
        ) as http_client:
            while time.monotonic() < deadline:
                try:
                    h_resp = http_client.get("/health")
                except (
                    httpx.NetworkError,
                    httpx.TimeoutException,
                    httpx.RemoteProtocolError,
                ) as exc:
                    last_err = str(exc)
                    time.sleep(1.0)
                    continue
                if h_resp.status_code == 200:
                    health_doc = h_resp.json() if h_resp.content else {}
                    if (
                        isinstance(health_doc, Mapping)
                        and health_doc.get("ready") is False
                    ):
                        last_err = "远端 /health 报告 ready=false"
                        time.sleep(1.0)
                        continue
                    s_resp = http_client.get("/setup")
                    setup_doc: Mapping[str, Any] = {}
                    if s_resp.status_code == 200 and s_resp.content:
                        parsed = s_resp.json()
                        if isinstance(parsed, Mapping):
                            setup_doc = parsed
                    elif s_resp.status_code not in {200, 404}:
                        raise DeployerRunnerError(
                            f"远端插件 /setup 鉴权或能力核验失败（HTTP {s_resp.status_code}）"
                        )
                    if (
                        expected_device
                        and isinstance(health_doc, Mapping)
                        and health_doc
                    ):
                        self._validate_uv_health_device(
                            health_doc,
                            setup_doc,
                            expected_device=expected_device,
                            physical_gpu_uuid=physical_gpu_uuid,
                        )
                    return (
                        health_doc if isinstance(health_doc, Mapping) else {},
                        setup_doc,
                    )
                if h_resp.status_code in {401, 403}:
                    raise DeployerRunnerError(
                        f"远端服务拒绝当前实例专属令牌（HTTP {h_resp.status_code}），疑似端口已被非受管外来服务占用"
                    )
                last_err = f"HTTP {h_resp.status_code}"
                time.sleep(1.0)
        raise DeployerRunnerError(f"从平台访问远端推理服务超时：{last_err}")

    def _inspect_local_cached_image_id(self, image_ref: str) -> str | None:
        from yoao.errors import SDKError

        if not self._use_real_host_probes and not hasattr(
            self.runtime, "inspect_image"
        ):
            return None
        try:
            info = self._runtime().inspect_image(image_ref)
        except (SDKError, OSError):
            return None
        return info.image_id if image_ref in info.repo_digests else None

    def _load_reusable_ssh_qualification(
        self,
        state_dir: Path,
        receipt: Mapping[str, Any],
        *,
        expected_image_id: str,
        expected_gpu_uuid: str,
        expected_driver_version: str,
        expected_registry_id: str,
        expected_artifact: str,
        remote_report: Mapping[str, Any] | None = None,
        remote_sha256: str | None = None,
    ) -> Any | None:
        """Load and strictly verify a reusable SSH CUDA qualification report when identity still matches."""
        from yoao.contracts.inference.plugin import PluginLifecycleQualification
        from yoao.contracts.lifecycle import validate_managed_lifecycle_evidence

        report: dict[str, Any] | None = None
        expected_sha: str | None = None
        q_meta = receipt.get("qualification")
        q_file = state_dir / "qualification.json"
        if isinstance(q_meta, Mapping) and q_file.is_file() and not q_file.is_symlink():
            try:
                loaded = json.loads(q_file.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    report = loaded
                    expected_sha = str(q_meta.get("sha256") or "")
            except (OSError, ValueError):
                report = None
        if report is None and isinstance(remote_report, Mapping) and remote_sha256:
            report = dict(remote_report)
            expected_sha = str(remote_sha256)
        if not isinstance(report, dict) or not expected_sha:
            return None
        try:
            validated = validate_managed_lifecycle_evidence(report)
            canon = json.dumps(
                validated,
                sort_keys=True,
                separators=(",", ":"),
                ensure_ascii=True,
                allow_nan=False,
            ).encode("utf-8")
        except (TypeError, ValueError):
            return None
        if not validated.get("passed"):
            return None
        actual_sha = hashlib.sha256(canon).hexdigest()
        if actual_sha != expected_sha or (
            remote_sha256 and remote_sha256 != actual_sha
        ):
            return None
        dep_obj = validated.get("deployment")
        gpu_obj = validated.get("gpu")
        rt_obj = (
            dep_obj.get("runtime_versions") if isinstance(dep_obj, Mapping) else None
        )
        topo_obj = (
            dep_obj.get("pool_topology") if isinstance(dep_obj, Mapping) else None
        )
        if (
            not isinstance(dep_obj, Mapping)
            or str(dep_obj.get("image_id") or "") != str(expected_image_id)
            or not isinstance(gpu_obj, Mapping)
            or str(gpu_obj.get("uuid") or "") != str(expected_gpu_uuid)
            or gpu_obj["driver_version"] != expected_driver_version
            or not isinstance(rt_obj, Mapping)
            or not isinstance(topo_obj, Mapping)
            or str(rt_obj.get("registry_id") or "") != str(expected_registry_id)
            or str(topo_obj.get("registry_id") or "") != str(expected_registry_id)
            or str(rt_obj.get("artifact") or "") != str(expected_artifact)
        ):
            return None
        return PluginLifecycleQualification(report=validated, sha256=actual_sha)

    def _run_ssh_prepare_assets(
        self,
        client: Any,
        *,
        installation_id: str,
        registry_id: str | None,
        image_ref: str,
        image_target: str | None,
        image_id: str,
        prepare_assets_command: Sequence[str],
        gpu_uuid: str | None,
        gpu_resource_id: str | None,
        manifest: Any,
        cpus: float,
        reporter: _JobProgressReporter,
    ) -> None:
        import plugin_ssh_deployer

        reporter.event(
            "preparing",
            "正在远端执行插件镜像声明的受控模型资产准备步骤",
        )
        try:
            plugin_ssh_deployer.run_remote_prepare_assets(
                client,
                installation_id=installation_id,
                registry_id=registry_id,
                image_ref=image_ref,
                image_target=image_target,
                image_id=image_id,
                prepare_assets_command=prepare_assets_command,
                gpu_uuid=gpu_uuid,
                gpu_resource_id=gpu_resource_id,
                manifest=manifest,
                cpus=cpus,
                memory_mb=manifest.resource.memory_mb,
                image_hosts=_strip_port_from_hosts(self.allowed_image_hosts),
            )
        except plugin_ssh_deployer.SshDeployError as exc:
            raise DeployerRunnerError(str(exc), rolled_back=True) from None
        reporter.log(
            "远端模型资产准备命令执行完成。",
            stream="stdout",
            phase="preparing",
        )

    def _submit_ssh_official_asset_approval(
        self,
        *,
        installation_id: str,
        inst: Any,
        descriptor: Any,
        inventory: list[Any],
        container_id: str,
        image_id: str,
        reporter: _JobProgressReporter,
    ) -> bool:
        set_approval = getattr(self.api_client.plugins, "set_asset_approval", None)
        if not callable(set_approval) or not container_id or not image_id:
            return False
        from yoao.contracts.inference.plugin_assets import (
            PluginAssetApprovalUpdate,
            PluginSelectionKey,
        )

        approved_keys = [
            PluginSelectionKey(model_id=sel.model_id, variants=dict(sel.variants))
            for sel in descriptor.selections
        ]
        update = PluginAssetApprovalUpdate(
            expected_revision=0,
            expected_installation_revision=int(inst.revision),
            descriptor=descriptor,
            descriptor_sha256=descriptor.sha256(),
            approved=approved_keys,
            inventory=inventory,
            container_id=container_id,
            image_id=image_id,
        )
        set_approval(installation_id, update)
        expected_sha = str(getattr(inst.manifest, "asset_manifest_sha256", "") or "")
        reporter.log(
            f"已自动核验并批准远端官方插件权重清单（{len(approved_keys)} 项模型组合，sha256={expected_sha[:12]}...）。",
            stream="stdout",
            phase="activating",
        )
        return True

    def _run_and_persist_ssh_cuda_qualification(
        self,
        client: Any,
        *,
        state_dir: Path,
        receipt: dict[str, Any],
        installation_id: str,
        registry_id: str,
        image_ref: str,
        image_target: str | None,
        image_id: str,
        qualification_command: Sequence[str] | None,
        gpu_uuid: str,
        gpu_resource_id: str,
        manifest: Any,
        cpus: float,
        reporter: _JobProgressReporter,
    ) -> Any:
        import plugin_ssh_deployer
        from yoao.contracts.inference.plugin import PluginLifecycleQualification

        if not qualification_command:
            raise DeployerRunnerError(
                "远端 CUDA 容器镜像未声明 io.yoao.plugin.qualification-command，禁止跳过隔离资格测试或降级为 CPU",
                rolled_back=True,
            )
        reporter.event(
            "qualifying",
            f"正在远端 GPU（{gpu_uuid}）上执行隔离 GPU 生命周期资格测试",
        )
        try:
            q_res = plugin_ssh_deployer.run_remote_qualification(
                client,
                installation_id=installation_id,
                registry_id=registry_id,
                image_ref=image_ref,
                image_target=image_target,
                image_id=image_id,
                qualification_command=qualification_command,
                gpu_uuid=gpu_uuid,
                gpu_resource_id=gpu_resource_id,
                manifest=manifest,
                cpus=cpus,
                memory_mb=manifest.resource.memory_mb,
            )
        except plugin_ssh_deployer.SshDeployError as exc:
            raise DeployerRunnerError(str(exc), rolled_back=True) from None

        q_report = dict(q_res["report"])
        q_sha = str(q_res["sha256"])
        q_path = state_dir / "qualification.json"
        os_primitives.atomic_write_text(
            q_path,
            json.dumps(
                q_report,
                sort_keys=True,
                separators=(",", ":"),
                ensure_ascii=True,
                allow_nan=False,
            ),
        )
        receipt["qualification"] = {
            "sha256": q_sha,
            "image_id": image_id,
            "gpu_uuid": gpu_uuid,
            "registry_id": registry_id,
            "artifact": image_ref,
        }
        self._save_uv_receipt(state_dir, receipt)
        return PluginLifecycleQualification(report=q_report, sha256=q_sha)

    def _stage_ssh_uv_source(
        self,
        client: Any,
        installation_id: str,
        identity: _CatalogIdentity,
        target: Any,
        reporter: _JobProgressReporter,
        *,
        previous: Any = None,
    ) -> tuple[Any, dict[str, Any]]:
        import plugin_ssh_deployer as ssh

        reporter.event("preparing", "正在远端准备实例私有源码快照")
        target = replace(target, python_version=None)
        path, tree = ssh.stage_remote_uv_source_snapshot(
            client,
            installation_id=installation_id,
            allowed_git_hosts=self.allowed_git_hosts,
            allowed_build_roots=self._remote_build_roots,
            target=target,
            **{identity.source_kind: identity.source},
        )
        try:
            reporter.event("validating", "正在核验远端源码快照和运行清单")
            validated = ssh.inspect_remote_uv_package(
                client,
                package_path=path,
                source_tier=identity.source_tier,
                target=target,
            )
            if validated.source_tree_sha256 != tree or validated.package_path != path:
                raise DeployerRunnerError("远端暂存源码已漂移", rolled_back=True)
            source = identity.uv_metadata(validated, tree, previous=previous)
            source["package_path"] = path
            return validated, source
        except Exception:
            ssh.remove_remote_uv_snapshot(client, installation_id=installation_id)
            raise

    @staticmethod
    def _verify_ssh_uv_snapshot(
        client: Any,
        receipt: Mapping[str, Any],
        manifest: Any,
        *,
        target: Any = None,
    ) -> None:
        import plugin_ssh_deployer as ssh
        from yoao.plugin_artifact_cache import TargetMachineSpec

        if not receipt.get("source_tree_sha256") and not receipt.get("source_kind"):
            ssh.inspect_remote_legacy_uv(
                client, installation_id=receipt["installation_id"], receipt=receipt
            )
            return
        if target is None:
            os_name, arch, _ = ssh.probe_remote_platform(client)
            target = TargetMachineSpec(
                os_name, arch, manifest.resource.device, execution_mode="uv_venv"
            ).normalized()
        checked = ssh.inspect_remote_uv_package(
            client,
            package_path=receipt["package_path"],
            source_tier=receipt["source_tier"],
            target=replace(target, python_version=None),
        )
        if checked.source_tree_sha256 != receipt["source_tree_sha256"]:
            raise DeployerRunnerError("远端源码已漂移，拒绝继续", rolled_back=True)
        _check_installed_uv_target(checked, receipt, manifest)

    def _deploy_inference_ssh(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        import plugin_ssh_deployer
        from yoao.contracts.inference.plugin import (
            PluginActivateRequest,
            PluginLaunchReceipt,
            PluginProcessLaunchReceipt,
            PluginResourceBinding,
            PreparePluginInstallation,
        )

        if self.api_client is None or not hasattr(self.api_client, "plugins"):
            raise DeployerRunnerError(
                "未配置平台插件安装生命周期客户端，无法将 SSH 部署登记为受管实例",
                rolled_back=True,
            )

        payload = job["payload"]
        remote_node_id = str(payload.get("remote_node_id") or "").strip()
        runtime_mode: Literal["container", "uv_venv"] = (
            "uv_venv" if payload.get("runtime_mode") == "uv_venv" else "container"
        )
        host_port = int(payload["host_port"])
        requested_container_port = int(payload.get("container_port") or 8000)
        cpus = float(payload.get("cpus") or 2.0)
        name = str(payload.get("name") or "").strip()
        reservation_uuid = uuid.uuid4()
        source: dict[str, Any] = {}
        gpu_uuid = str(payload.get("gpu_uuid") or "").strip() or None
        gpu_resource_id = str(payload.get("gpu_resource_id") or "").strip() or None
        return_probe_url = (
            str(payload.get("return_probe_url") or "").strip() or self.api_url
        )
        prepare_assets_enabled = bool(payload.get("prepare_assets", True))
        allow_auto_approve = bool(
            payload.get("auto_approve_official_assets")
            and payload.get("catalog_verified_official") is True
        )

        pinned_image: str | None = None
        local_image_id: str | None = None
        registry_host: str | None = None
        reporter.event(
            "validating",
            f"正在领取已配对远端节点 {remote_node_id or payload.get('ssh_host') or ''} 的 SSH 凭据并核对主机指纹",
        )
        cred = self._fetch_paired_node_credential(str(job["id"]), remote_node_id)
        ssh_host = str(cred.get("ssh_host") or payload.get("ssh_host") or "").strip()
        ssh_port = int(cred.get("ssh_port") or payload.get("ssh_port") or 22)
        ssh_username = str(
            cred.get("ssh_username") or payload.get("ssh_username") or ""
        ).strip()
        fingerprint = str(
            cred.get("expected_host_key_fingerprint")
            or payload.get("expected_host_key_fingerprint")
            or ""
        ).strip()
        auth_method: Literal["password", "private_key"] = (
            "password"
            if (cred.get("auth_method") or payload.get("auth_method")) == "password"
            else "private_key"
        )
        try:
            client = self._open_pinned_ssh_client(
                host=ssh_host,
                port=ssh_port,
                username=ssh_username,
                expected_fingerprint=fingerprint,
                cred=cred,
                job_id=str(job["id"]),
                remote_node_id=remote_node_id,
            )
        except plugin_ssh_deployer.SshDeployError as exc:
            raise DeployerRunnerError(str(exc), rolled_back=True) from None
        finally:
            cred.clear()

        transfer_strategy: str | None = None
        ssh_bytes_transferred = 0
        verified_image_id: str | None = None
        image_target: str | None = None
        effective_container_port = requested_container_port
        uv_pkg: Any = None
        manifest: Any = None
        prepared: Any = None
        prepared_id: str | None = None
        state_dir: Path | None = None
        auth_token = secrets.token_hex(32)
        binding: Any = None
        launch_info: dict[str, Any] = {}
        launch_started = False
        remote_state_created = False
        ran_prepare_assets = False
        prepared_official_assets: tuple[Any, list[Any]] | None = None
        cuda_qualification: Any | None = None
        inspected_remote_img: dict[str, Any] | None = None
        return_ok = True
        return_target: str | None = None
        return_detail = ""
        ssh_target_record: dict[str, Any] = {}
        receipt_doc: dict[str, Any] = {}

        try:
            reporter.event(
                "validating",
                f"正在预检远端主机 {ssh_host} 架构、磁盘、端口、GPU 驱动与运行环境",
            )
            remote_device = "cuda" if gpu_uuid else "cpu"
            if payload.get("catalog_expected_identities") is not None:
                from yoao.plugin_artifact_cache import TargetMachineSpec

                os_name, arch, python_version = (
                    plugin_ssh_deployer.probe_remote_platform(client)
                )
                payload = _select_ssh_artifact(
                    payload,
                    TargetMachineSpec(
                        os_name,
                        arch,
                        remote_device,
                        python_version,
                        runtime_mode,
                    ).normalized(),
                )
            identity = _CatalogIdentity(
                payload, runtime_mode, allowed_git_hosts=self.allowed_git_hosts
            )
            raw_image_ref = str(payload.get("image") or "").strip()
            if runtime_mode == "container":
                registry_host = extract_oci_registry_host_any(raw_image_ref)
                if registry_host not in self.allowed_image_hosts:
                    raise DeployerRunnerError(
                        f"镜像仓库主机 {registry_host!r} 不在部署节点允许的镜像源白名单中",
                        rolled_back=True,
                    )
                if _OCI_DIGEST_RE.fullmatch(raw_image_ref):
                    pinned_image = validate_digest_pinned_image(
                        raw_image_ref, self.allowed_image_hosts
                    )
                    local_image_id = self._inspect_local_cached_image_id(pinned_image)
            facts = plugin_ssh_deployer.inspect_remote_host(
                client,
                target_port=host_port,
                image_ref=pinned_image,
                registry_host=registry_host,
                expected_image_id=local_image_id,
            )
            reporter.log(
                f"远端预检事实：os={facts.os_name}, arch={facts.normalized_arch}, "
                f"python={facts.python_version}, "
                f"docker={facts.docker_available}, uv={facts.uv_available}, "
                f"free_disk_mb={facts.free_disk_mb}, gpus={len(facts.gpus)}, "
                f"nvidia_driver={facts.nvidia_driver_version}, "
                f"nvidia_runtime={facts.nvidia_container_runtime_available}",
                stream="system",
                phase="validating",
            )
            target = facts.to_target_machine_spec(
                device=remote_device, execution_mode=runtime_mode
            )
            identity.check_target(target)
            if runtime_mode == "container" and pinned_image is None:
                pinned_image = self.resolve_image_reference(
                    raw_image_ref,
                    reporter=reporter,
                    target_os=facts.os_name,
                    target_arch=facts.normalized_arch,
                    target_device=remote_device,
                )
                local_image_id = self._inspect_local_cached_image_id(pinned_image)
            plugin_ssh_deployer.validate_remote_host_preflight(
                facts,
                runtime_mode=runtime_mode,
                target_port=host_port,
                require_gpu=bool(gpu_uuid),
                requested_gpu_uuid=gpu_uuid,
            )

            if runtime_mode == "container":
                assert pinned_image is not None
                reporter.event(
                    "pulling",
                    f"正在准备远端容器镜像（优先复用远端缓存或远端直拉）：{pinned_image}",
                )
                transfer_kwargs: dict[str, Any] = {
                    "image_ref": pinned_image,
                    "facts": facts,
                    "expected_arch": facts.normalized_arch,
                }
                if local_image_id is not None:
                    transfer_kwargs["expected_image_id"] = local_image_id
                if self._local_image_streamer is not None:
                    transfer_kwargs["local_image_streamer"] = self._local_image_streamer
                transfer = plugin_ssh_deployer.ensure_remote_image(
                    client,
                    **transfer_kwargs,
                )
                transfer_strategy = transfer.strategy
                ssh_bytes_transferred = transfer.ssh_bytes_transferred
                verified_image_id = transfer.verified_image_id
                image_target = transfer.image_target or pinned_image
                reporter.log(
                    f"远端镜像就绪：strategy={transfer.strategy}, "
                    f"ssh_bytes={transfer.ssh_bytes_transferred}, image_id={transfer.verified_image_id}",
                    stream="system",
                    phase="pulling",
                )
                inspected_remote_img = plugin_ssh_deployer.inspect_remote_plugin_image(
                    client,
                    image_target=image_target,
                    pinned_artifact=pinned_image,
                )
                manifest = inspected_remote_img["manifest"]
                verified_image_id = str(inspected_remote_img["image_id"])
                identity.check_remote_image(transfer, inspected_remote_img)
                plugin_ssh_deployer.validate_remote_host_preflight(
                    facts,
                    runtime_mode="container",
                    target_port=host_port,
                    require_gpu=(manifest.resource.device == "cuda"),
                    requested_gpu_uuid=gpu_uuid,
                    expected_arch=transfer.verified_arch,
                    required_memory_mb=manifest.resource.memory_mb,
                )
            else:
                uv_pkg, source = self._stage_ssh_uv_source(
                    client, str(reservation_uuid), identity, target, reporter
                )
                manifest = uv_pkg.manifest
                plugin_ssh_deployer.validate_remote_host_preflight(
                    facts,
                    runtime_mode="uv_venv",
                    target_port=host_port,
                    require_gpu=(manifest.resource.device == "cuda"),
                    requested_gpu_uuid=gpu_uuid,
                    required_memory_mb=manifest.resource.memory_mb,
                )

            if manifest.resource.device == "cuda":
                resolved_gpu_uuid = gpu_uuid or (
                    str(facts.gpus[0]["physical_gpu_uuid"])
                    if facts.gpus and facts.gpus[0].get("physical_gpu_uuid")
                    else None
                )
                if not resolved_gpu_uuid:
                    raise DeployerRunnerError(
                        "该插件清单要求 CUDA GPU，但未检测到远端物理 GPU UUID（拒绝静默回退到 CPU）",
                        rolled_back=True,
                    )
                gpu_uuid = resolved_gpu_uuid
                gpu_resource_id = gpu_resource_id or f"ssh:{ssh_host}/{gpu_uuid}"
                binding = PluginResourceBinding(
                    gpu_resource_id=gpu_resource_id,
                    physical_gpu_uuid=gpu_uuid,
                    logical_device="cuda:0",
                )
            else:
                if gpu_uuid or gpu_resource_id:
                    raise DeployerRunnerError(
                        "该插件清单为 CPU 运行模式，不能绑定 GPU 资源",
                        rolled_back=True,
                    )
                binding = PluginResourceBinding(
                    gpu_resource_id=None,
                    physical_gpu_uuid=None,
                    logical_device="cpu",
                )

            endpoint_url = f"http://{ssh_host}:{host_port}"
            reporter.event(
                "preparing",
                f"正在平台预留受管实例并远端拉起 {runtime_mode} 服务（{endpoint_url}）",
            )
            prepared = self.api_client.plugins.prepare(
                PreparePluginInstallation(
                    installation_id=reservation_uuid,
                    name=name,
                    url=endpoint_url,
                    auth_token=auth_token,
                    manifest=manifest,
                    resource=binding,
                )
            )
            prepared_id = str(prepared.installation.installation_id)
            if source and prepared_id != str(reservation_uuid):
                raise DeployerRunnerError("远端源码目录与预留实例 ID 不一致")
            state_dir = _safe_private_dir(self.state_root / prepared_id)
            ssh_target_record = {
                "installation_id": prepared_id,
                "remote_node_id": remote_node_id,
                "ssh_host": ssh_host,
                "ssh_port": ssh_port,
                "ssh_username": ssh_username,
                "expected_host_key_fingerprint": fingerprint,
                "auth_method": auth_method,
                "runtime_mode": runtime_mode,
                "host_port": host_port,
                "container_port": effective_container_port,
                "host_os": facts.os_name,
                "host_arch": facts.normalized_arch,
                "python_version": facts.python_version,
                "last_verified_at": _utc_now_iso(),
            }
            receipt_doc = {
                "delivery_mode": "ssh",
                "execution_mode": runtime_mode,
                "install_job_id": str(job["id"]),
                "job_id": str(job["id"]),
                "pending_start_job_id": str(job["id"]),
                "installation_id": prepared_id,
                "registry_id": str(prepared.registry_id),
                "phase": "launching",
                "launch_attempted": True,
                "name": name,
                "endpoint_url": endpoint_url,
                "host_port": host_port,
                "container_port": effective_container_port,
                "cpus": cpus,
                "token": auth_token,
                "image": pinned_image,
                "image_target": image_target,
                "verified_image_id": verified_image_id,
                **source,
                "resource": binding.model_dump(mode="json"),
                "host_boot_id": facts.host_boot_id,
                "ssh_target": ssh_target_record,
            }
            self._save_uv_receipt(state_dir, receipt_doc)
            self._save_ssh_target_mapping(prepared_id, ssh_target_record)

            if runtime_mode == "container":
                assert pinned_image is not None
                prep_cmd = (
                    inspected_remote_img.get("prepare_assets_command")
                    if isinstance(inspected_remote_img, Mapping)
                    else None
                )
                if prepare_assets_enabled and prep_cmd:
                    assert verified_image_id is not None
                    remote_state_created = True
                    self._run_ssh_prepare_assets(
                        client,
                        installation_id=prepared_id,
                        registry_id=str(prepared.registry_id),
                        image_ref=pinned_image,
                        image_target=image_target,
                        image_id=verified_image_id,
                        prepare_assets_command=prep_cmd,
                        gpu_uuid=gpu_uuid,
                        gpu_resource_id=gpu_resource_id,
                        manifest=manifest,
                        cpus=cpus,
                        reporter=reporter,
                    )
                    ran_prepare_assets = True
                if gpu_uuid and gpu_resource_id:
                    assert verified_image_id is not None
                    remote_state_created = True
                    q_cmd = (
                        inspected_remote_img.get("qualification_command")
                        if isinstance(inspected_remote_img, Mapping)
                        else None
                    )
                    cuda_qualification = self._run_and_persist_ssh_cuda_qualification(
                        client,
                        state_dir=state_dir,
                        receipt=receipt_doc,
                        installation_id=prepared_id,
                        registry_id=str(prepared.registry_id),
                        image_ref=pinned_image,
                        image_target=image_target,
                        image_id=verified_image_id,
                        qualification_command=q_cmd,
                        gpu_uuid=gpu_uuid,
                        gpu_resource_id=gpu_resource_id,
                        manifest=manifest,
                        cpus=cpus,
                        reporter=reporter,
                    )
                reporter.event(
                    "activating",
                    f"正在启动远端受管容器 {prepared_id}",
                    result={"installation_id": prepared_id},
                )
                remote_state_created = True
                launch_started = True
                launch_info = plugin_ssh_deployer.deploy_remote_container(
                    client,
                    installation_id=prepared_id,
                    image_ref=pinned_image,
                    image_target=image_target,
                    expected_image_id=verified_image_id,
                    host_port=host_port,
                    container_port=effective_container_port,
                    gpu_uuid=gpu_uuid,
                    gpu_resource_id=gpu_resource_id,
                    gpu_verify_keyring=(
                        self.gpu_verify_keyring
                        if (gpu_uuid and gpu_resource_id)
                        else None
                    ),
                    auth_token=auth_token,
                    registry_id=str(prepared.registry_id),
                    job_id=str(job["id"]),
                    manifest=manifest,
                    cpus=cpus,
                    memory_mb=manifest.resource.memory_mb,
                    image_hosts=_strip_port_from_hosts(self.allowed_image_hosts),
                    qualification_sha256=(
                        cuda_qualification.sha256
                        if cuda_qualification is not None
                        else None
                    ),
                    qualification_report=(
                        cuda_qualification.report
                        if cuda_qualification is not None
                        else None
                    ),
                    facts=facts,
                )
                if (
                    allow_auto_approve
                    and manifest.asset_manifest_sha256
                    and manifest.weight_plan is None
                    and callable(
                        getattr(self.api_client.plugins, "set_asset_approval", None)
                    )
                ):
                    prepared_official_assets = (
                        plugin_ssh_deployer.inspect_remote_official_assets(
                            client,
                            installation_id=prepared_id,
                            manifest=manifest,
                            pinned_image=pinned_image,
                        )
                    )
            else:
                assert uv_pkg is not None
                reporter.event(
                    "activating",
                    f"正在启动远端受管 uv 进程 {prepared_id}",
                    result={"installation_id": prepared_id},
                )
                launch_started = True
                launch_info = plugin_ssh_deployer.deploy_remote_uv(
                    client,
                    installation_id=prepared_id,
                    package_path=uv_pkg.package_path,
                    host_port=host_port,
                    gpu_uuid=gpu_uuid,
                    gpu_resource_id=gpu_resource_id,
                    gpu_verify_keyring=(
                        self.gpu_verify_keyring
                        if (gpu_uuid and gpu_resource_id)
                        else None
                    ),
                    auth_token=auth_token,
                    registry_id=str(prepared.registry_id),
                    job_id=str(job["id"]),
                    uv_package=uv_pkg,
                    source_tier=identity.source_tier,
                    offline=source["offline"],
                    launch_generation=1,
                    facts=facts,
                )
                _record_uv_python(receipt_doc, launch_info)
                self._probe_remote_plugin_endpoints(
                    ssh_host,
                    host_port,
                    auth_token,
                    expected_device=manifest.resource.device,
                    physical_gpu_uuid=gpu_uuid,
                )
            return_ok, return_target, return_detail = (
                plugin_ssh_deployer.probe_remote_return_path(
                    client,
                    ssh_host=ssh_host,
                    return_url=return_probe_url,
                )
            )
        except Exception as exc:
            if source and not launch_started:
                plugin_ssh_deployer.remove_remote_uv_snapshot(
                    client, installation_id=str(reservation_uuid)
                )
            if prepared_id is None:
                if isinstance(exc, DeployerRunnerError):
                    raise
                raise DeployerRunnerError(str(exc), rolled_back=True) from None
            cleaned_remote = not launch_started
            if launch_started:
                try:
                    if not launch_info and runtime_mode == "container":
                        launch_info = plugin_ssh_deployer.reconcile_remote_launch(
                            client,
                            job_id=job["id"],
                            installation_id=prepared_id,
                            registry_id=str(prepared.registry_id),
                            runtime_mode=runtime_mode,
                            expected_artifact=pinned_image,
                            expected_lockfile_sha256=receipt_doc.get("lockfile_sha256"),
                            expected_entrypoint=receipt_doc.get("entrypoint"),
                        )
                    plugin_ssh_deployer.manage_remote_instance(
                        client,
                        installation_id=prepared_id,
                        runtime_mode=runtime_mode,
                        operation="uninstall",
                        expected_container_id=launch_info.get("container_id"),
                        expected_process=(
                            launch_info
                            if (runtime_mode == "uv_venv" and launch_info.get("pid"))
                            else None
                        ),
                    )
                    cleaned_remote = True
                except Exception:
                    cleaned_remote = False
            elif remote_state_created:
                try:
                    plugin_ssh_deployer.remove_remote_instance_state(
                        client,
                        installation_id=prepared_id,
                    )
                except Exception:
                    pass
            cancelled = (
                self._cancel_prepared_installation(prepared_id, reporter)
                if cleaned_remote
                else False
            )
            if cleaned_remote and cancelled:
                if state_dir is not None:
                    shutil.rmtree(state_dir, ignore_errors=True)
                (self.state_root / "ssh-targets" / f"{prepared_id}.json").unlink(
                    missing_ok=True
                )
                raise DeployerRunnerError(str(exc), rolled_back=True) from None
            if state_dir is not None:
                receipt_doc["requires_inspection"] = True
                receipt_doc["phase"] = "requires_inspection"
                receipt_doc["pending_launch"] = launch_info
                self._save_uv_receipt(state_dir, receipt_doc)
            raise DeployerRunnerError(
                str(exc),
                result={"installation_id": prepared_id, "requires_inspection": True},
            ) from None
        finally:
            cred.clear()
            client.close()

        assert (
            prepared is not None and prepared_id is not None and state_dir is not None
        )
        endpoint_url = f"http://{ssh_host}:{host_port}"
        reporter.event(
            "activating",
            f"SSH 连接已断开；正在核验 {endpoint_url} 并提交受管启动收据激活",
        )
        try:
            if runtime_mode == "container":
                self._probe_remote_plugin_endpoints(
                    ssh_host,
                    host_port,
                    auth_token,
                    expected_device=manifest.resource.device,
                    physical_gpu_uuid=gpu_uuid,
                )
        except Exception as probe_exc:
            reachability = plugin_ssh_deployer.build_reachability_report(
                endpoint_url=endpoint_url,
                platform_to_remote_ok=False,
                platform_to_remote_error=str(probe_exc),
                remote_to_platform_ok=return_ok,
                remote_to_platform_detail=return_detail,
                return_target=return_target,
            )
            receipt_doc["requires_inspection"] = True
            receipt_doc["phase"] = "requires_inspection"
            receipt_doc["reachability"] = reachability.to_dict()
            self._save_uv_receipt(state_dir, receipt_doc)
            raise DeployerRunnerError(reachability.message, rolled_back=False) from None

        try:
            if runtime_mode == "container":
                assert pinned_image is not None
                typed_launch = PluginLaunchReceipt(
                    installation_id=prepared.installation.installation_id,
                    registry_id=prepared.registry_id,
                    artifact=pinned_image,
                    image_id=str(launch_info["image_id"]),
                    container_id=str(launch_info["container_id"]),
                    resource=binding,
                )
                activate_req = PluginActivateRequest(
                    expected_revision=prepared.installation.revision,
                    receipt=typed_launch,
                    qualification=cuda_qualification,
                )
                launch_payload = typed_launch.model_dump(mode="json")
            else:
                typed_proc_launch = PluginProcessLaunchReceipt(
                    installation_id=prepared.installation.installation_id,
                    registry_id=prepared.registry_id,
                    pid=int(launch_info["pid"]),
                    pgid=(
                        int(launch_info["pgid"])
                        if launch_info.get("pgid") is not None
                        else None
                    ),
                    start_ticks=(
                        str(launch_info["start_ticks"])
                        if launch_info.get("start_ticks") is not None
                        else None
                    ),
                    launch_generation=int(launch_info.get("launch_generation") or 1),
                    python_executable=str(launch_info["python_executable"]),
                    venv_path=str(launch_info["venv_path"]),
                    entrypoint=list(launch_info["entrypoint"]),
                    lockfile_sha256=str(launch_info["lockfile_sha256"]),
                    entrypoint_sha256=str(launch_info["entrypoint_sha256"]),
                    resource=binding,
                )
                activate_req = PluginActivateRequest(
                    expected_revision=prepared.installation.revision,
                    process_receipt=typed_proc_launch,
                )
                launch_payload = typed_proc_launch.model_dump(mode="json")

            activated = self.api_client.plugins.activate(prepared_id, activate_req)
        except Exception as act_exc:
            receipt_doc["requires_inspection"] = True
            receipt_doc["phase"] = "requires_inspection"
            receipt_doc["pending_launch"] = launch_info
            self._save_uv_receipt(state_dir, receipt_doc)
            raise DeployerRunnerError(
                f"远端实例已启动但平台激活校验未通过（可通过 SSH 对账恢复）：{act_exc}",
                rolled_back=False,
            ) from None

        reachability = plugin_ssh_deployer.build_reachability_report(
            endpoint_url=endpoint_url,
            platform_to_remote_ok=True,
            remote_to_platform_ok=return_ok,
            remote_to_platform_detail=return_detail,
            return_target=return_target,
        )
        if not reachability.trial_ready:
            reporter.log(reachability.message, stream="stderr", phase="activating")

        ssh_target_record["last_verified_at"] = _utc_now_iso()
        receipt_doc.update(
            phase="active",
            launch=launch_payload,
            launch_generation=int(launch_info.get("launch_generation") or 1),
            host_boot_id=launch_info.get("host_boot_id")
            or receipt_doc.get("host_boot_id"),
            reachability=reachability.to_dict(),
            ssh_target=ssh_target_record,
        )
        receipt_doc.pop("requires_inspection", None)
        receipt_doc.pop("pending_launch", None)
        receipt_doc.pop("pending_start_job_id", None)
        self._save_uv_receipt(state_dir, receipt_doc)
        self._save_ssh_target_mapping(prepared_id, ssh_target_record)

        inst = activated.installation
        auto_approved_assets = False
        if prepared_official_assets is not None:
            desc_obj, inv_objs = prepared_official_assets
            try:
                auto_approved_assets = self._submit_ssh_official_asset_approval(
                    installation_id=prepared_id,
                    inst=inst,
                    descriptor=desc_obj,
                    inventory=inv_objs,
                    container_id=str(launch_info.get("container_id") or ""),
                    image_id=str(launch_info.get("image_id") or ""),
                    reporter=reporter,
                )
            except Exception as approve_exc:
                receipt_doc["requires_inspection"] = True
                receipt_doc["phase"] = "requires_inspection"
                self._save_uv_receipt(state_dir, receipt_doc)
                raise DeployerRunnerError(
                    f"远端实例已激活但官方插件权重自动批准失败（请检查资产审批状态）：{approve_exc}",
                    rolled_back=False,
                ) from None

        needs_asset_approval = bool(
            inst.manifest.weight_plan is not None
            or (inst.manifest.asset_manifest_sha256 and not auto_approved_assets)
        )
        return {
            "installation_id": str(inst.installation_id),
            "registry_id": str(activated.registry_id),
            "plugin_id": inst.manifest.plugin_id,
            "version": inst.manifest.version,
            "status": inst.status,
            "revision": inst.revision,
            "execution_mode": runtime_mode,
            "runtime_mode": runtime_mode,
            "delivery_mode": "ssh",
            "control_authority": "ssh_reauth_managed",
            "endpoint_url": endpoint_url,
            "backend_url": endpoint_url,
            "remote_node_id": remote_node_id,
            "ssh_host": ssh_host,
            "ssh_port": ssh_port,
            "host_port": host_port,
            "transfer_strategy": transfer_strategy,
            "ssh_bytes_transferred": ssh_bytes_transferred,
            "verified_image_id": verified_image_id,
            "artifact": pinned_image,
            "host_os": facts.os_name,
            "host_arch": facts.normalized_arch,
            **(
                {"python_version": facts.python_version}
                if runtime_mode == "container"
                else {}
            ),
            "adopted_existing": False,
            "ssh_disconnected": True,
            "ran_prepare_assets": ran_prepare_assets,
            "auto_approved_assets": auto_approved_assets,
            "needs_asset_approval": needs_asset_approval,
            "trial_ready": reachability.trial_ready and not needs_asset_approval,
            "failed_direction": reachability.failed_direction,
            "reachability": reachability.to_dict(),
            **_public_launch(launch_info),
            **_uv_result(receipt_doc),
        }

    def _manage_inference_ssh(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        import plugin_ssh_deployer
        from yoao.contracts.inference.plugin import (
            PluginActivateRequest,
            PluginLaunchReceipt,
            PluginProcessLaunchReceipt,
            PluginResourceBinding,
        )

        if self.api_client is None or not hasattr(self.api_client, "plugins"):
            raise DeployerRunnerError(
                "未配置平台插件安装生命周期客户端，无法执行远端受管实例操作",
                rolled_back=True,
            )

        payload = job["payload"]
        raw_inst_id = str(payload.get("installation_id") or "").strip()
        try:
            normalized_uuid = str(uuid.UUID(raw_inst_id))
        except ValueError:
            raise DeployerRunnerError(
                "远端管理必须绑定平台受管 installation_id UUID，拒绝操作非受管目标",
                rolled_back=True,
            ) from None

        runtime_mode: Literal["container", "uv_venv"] = (
            "uv_venv" if payload.get("runtime_mode") == "uv_venv" else "container"
        )
        operation_raw = str(payload.get("operation") or "")
        if operation_raw not in {
            "logs",
            "restart",
            "stop",
            "uninstall",
            "recover",
            "prepare_weights",
        }:
            raise DeployerRunnerError(
                f"不支持的远程受管动作：{operation_raw}",
                rolled_back=True,
            )
        tail = int(payload.get("tail") or 120)
        expected_revision = (
            int(payload["expected_revision"])
            if payload.get("expected_revision") is not None
            else None
        )
        expected_identity = (
            dict(payload["expected_launch_identity"])
            if isinstance(payload.get("expected_launch_identity"), Mapping)
            else None
        )
        reconcile_job_id = (
            str(payload["reconcile_job_id"]).strip()
            if payload.get("reconcile_job_id")
            else None
        )

        normalized, state_dir, receipt = self._require_owned_state(normalized_uuid)
        pending_id = receipt.get("pending_start_job_id")
        if (
            pending_id != payload.get("pending_start_job_id")
            or (
                operation_raw == "recover"
                and (not pending_id or reconcile_job_id != pending_id)
            )
            or (operation_raw != "recover" and reconcile_job_id is not None)
            or (pending_id and operation_raw == "restart")
        ):
            raise DeployerRunnerError(
                "操作与实例当前待核查的启动作业不匹配，请刷新后重试", rolled_back=True
            )
        if receipt.get("delivery_mode") != "ssh":
            raise DeployerRunnerError(
                f"实例 {normalized} 不是 SSH 远程受管实例，拒绝通过 SSH 管理通道操作",
                rolled_back=True,
            )
        ssh_target = (
            dict(receipt["ssh_target"])
            if isinstance(receipt.get("ssh_target"), Mapping)
            else {}
        )
        recorded_node_id = str(ssh_target.get("remote_node_id") or "").strip()
        payload_node_id = str(payload.get("remote_node_id") or "").strip()
        if recorded_node_id and payload_node_id and recorded_node_id != payload_node_id:
            raise DeployerRunnerError(
                "请求的配对节点与受管实例登记节点不一致，拒绝跨节点操作",
                rolled_back=True,
            )
        remote_node_id = payload_node_id or recorded_node_id
        ssh_host = str(
            payload.get("ssh_host") or ssh_target.get("ssh_host") or ""
        ).strip()
        ssh_port = int(payload.get("ssh_port") or ssh_target.get("ssh_port") or 22)
        ssh_username = str(
            payload.get("ssh_username") or ssh_target.get("ssh_username") or ""
        ).strip()
        fingerprint = str(
            payload.get("expected_host_key_fingerprint")
            or ssh_target.get("expected_host_key_fingerprint")
            or ""
        ).strip()
        if (
            ssh_target.get("ssh_host") != ssh_host
            or ssh_target.get("ssh_port") != ssh_port
            or ssh_target.get("installation_id") != normalized
            or (
                not recorded_node_id
                and ssh_target.get("expected_host_key_fingerprint") != fingerprint
            )
        ):
            raise DeployerRunnerError(
                f"请求 SSH 目标 {ssh_host}:{ssh_port} 与受管实例登记地址不一致，拒绝跨主机越权操作",
                rolled_back=True,
            )
        if (
            recorded_node_id
            and fingerprint
            and ssh_target.get("expected_host_key_fingerprint") != fingerprint
        ):
            ssh_target["expected_host_key_fingerprint"] = fingerprint
            receipt["ssh_target"] = ssh_target
            self._save_receipt(normalized, receipt)
        if receipt.get("execution_mode") and receipt["execution_mode"] != runtime_mode:
            raise DeployerRunnerError(
                f"请求运行模式 {runtime_mode} 与受管实例模式 {receipt['execution_mode']} 不一致",
                rolled_back=True,
            )

        current = self.api_client.plugins.get(normalized)
        if (
            expected_revision is not None
            and current.installation.revision != expected_revision
        ):
            raise DeployerRunnerError(
                f"平台实例版本已变更（expected_revision={expected_revision}, actual={current.installation.revision}），请刷新后重试",
                rolled_back=True,
            )
        if (
            str(current.registry_id) != receipt.get("registry_id")
            or current.installation.status == "retired"
        ):
            raise DeployerRunnerError(
                "实例登记身份已变化或已退役，拒绝远端管理", rolled_back=True
            )
        if pending_id:
            pending = self.transport.list_pending_inspection_jobs(
                deployment=self.deployment
            )
            if not any(
                item["id"] == pending_id
                and item["requires_inspection"]
                and (
                    item["action"] == "deploy_inference_ssh"
                    and receipt.get("install_job_id") == pending_id
                    or item["action"] == "manage_inference_ssh"
                    and item["payload"].get("operation") == "restart"
                    and item["payload"].get("installation_id") == normalized
                )
                for item in pending
            ):
                raise DeployerRunnerError(
                    "未找到当前实例对应的未决启动作业", rolled_back=True
                )
        if not pending_id and operation_raw in {
            "stop",
            "restart",
            "uninstall",
            "prepare_weights",
        }:
            self._verify_expected_launch_identity(
                receipt, expected_identity, runtime_mode=runtime_mode
            )

        if operation_raw == "uninstall":
            self._verify_installation_retirement_eligible(normalized)

        reporter.event(
            "validating",
            f"正在领取已配对节点 SSH 凭据并连接 {ssh_host}:{ssh_port} 执行受管动作 {operation_raw}",
        )
        cred = self._fetch_paired_node_credential(str(job["id"]), remote_node_id)
        secret_tokens: list[str] = []
        if isinstance(receipt.get("token"), str) and receipt["token"].strip():
            secret_tokens.append(receipt["token"].strip())
        if self.api_token:
            secret_tokens.append(self.api_token)
        if cred.get("password"):
            secret_tokens.append(str(cred["password"]))

        try:
            client = self._open_pinned_ssh_client(
                host=ssh_host,
                port=ssh_port,
                username=ssh_username,
                expected_fingerprint=fingerprint,
                cred=cred,
                job_id=str(job["id"]),
                remote_node_id=remote_node_id,
            )
        except plugin_ssh_deployer.SshDeployError as exc:
            raise DeployerRunnerError(str(exc), rolled_back=True) from None
        finally:
            cred.clear()

        recorded_launch = (
            dict(receipt["launch"])
            if isinstance(receipt.get("launch"), Mapping)
            else {}
        )
        expected_cid = (
            str(expected_identity["container_id"])
            if runtime_mode == "container"
            and isinstance(expected_identity, Mapping)
            and expected_identity.get("container_id")
            else (
                str(recorded_launch["container_id"])
                if runtime_mode == "container" and recorded_launch.get("container_id")
                else None
            )
        )
        expected_img_id = (
            str(expected_identity["image_id"])
            if runtime_mode == "container"
            and isinstance(expected_identity, Mapping)
            and expected_identity.get("image_id")
            else (
                str(recorded_launch.get("image_id") or receipt.get("verified_image_id"))
                if runtime_mode == "container"
                and (
                    recorded_launch.get("image_id") or receipt.get("verified_image_id")
                )
                else None
            )
        )
        expected_proc: dict[str, Any] | None = None
        if runtime_mode == "uv_venv" and (
            recorded_launch.get("pid")
            or (isinstance(expected_identity, Mapping) and expected_identity.get("pid"))
        ):
            merged_proc = dict(recorded_launch)
            if isinstance(expected_identity, Mapping):
                for key in (
                    "pid",
                    "pgid",
                    "start_ticks",
                    "launch_generation",
                    "host_boot_id",
                ):
                    if expected_identity.get(key) is not None:
                        merged_proc[key] = expected_identity[key]
            expected_proc = {
                **merged_proc,
                "host_boot_id": merged_proc.get("host_boot_id")
                or receipt.get("host_boot_id"),
                "host_port": receipt.get("host_port"),
            }

        if pending_id:
            try:
                if runtime_mode == "uv_venv" and operation_raw == "recover":
                    self._verify_ssh_uv_snapshot(
                        client, receipt, current.installation.manifest
                    )
                reconciled = plugin_ssh_deployer.reconcile_remote_launch(
                    client,
                    job_id=pending_id,
                    installation_id=normalized,
                    registry_id=str(current.registry_id),
                    runtime_mode=runtime_mode,
                    expected_artifact=receipt.get("image"),
                    expected_lockfile_sha256=receipt.get("lockfile_sha256"),
                    expected_entrypoint=receipt.get("entrypoint"),
                )
                saved = receipt.get("pending_launch")
                if isinstance(saved, Mapping):
                    self._verify_expected_launch_identity(
                        {
                            "launch": reconciled,
                            "started_at": reconciled.get("started_at"),
                        },
                        saved,
                        runtime_mode=runtime_mode,
                    )
                if runtime_mode == "container":
                    expected_cid = reconciled["container_id"]
                    expected_img_id = reconciled["image_id"]
                    if receipt.get("verified_image_id") != expected_img_id:
                        raise DeployerRunnerError(
                            "未决容器镜像与已核实的镜像不匹配", rolled_back=True
                        )
                else:
                    expected_proc = reconciled
                    if (
                        reconciled["launch_generation"]
                        != int(receipt.get("launch_generation") or 0) + 1
                    ):
                        raise DeployerRunnerError(
                            "未决 uv 启动代次不匹配", rolled_back=True
                        )
                if expected_identity and current.installation.status == "active":
                    self._verify_expected_launch_identity(
                        {"launch": reconciled},
                        expected_identity,
                        runtime_mode=runtime_mode,
                    )
                if (
                    operation_raw == "recover"
                    and runtime_mode == "container"
                    and receipt["resource"].get("physical_gpu_uuid")
                ):
                    recovery_facts = plugin_ssh_deployer.inspect_remote_host(
                        client, target_port=int(receipt["host_port"])
                    )
            except Exception as exc:
                cred.clear()
                client.close()
                raise DeployerRunnerError(
                    f"不能安全核实未决启动身份：{exc}", rolled_back=True
                ) from None

        if operation_raw == "recover":
            cred.clear()
            client.close()
            binding = PluginResourceBinding.model_validate(receipt["resource"])
            host_port = int(receipt["host_port"])
            auth_token = (
                str(receipt["token"]) if isinstance(receipt.get("token"), str) else None
            )
            self._probe_remote_plugin_endpoints(
                ssh_host,
                host_port,
                auth_token,
                expected_device=current.installation.manifest.resource.device,
                physical_gpu_uuid=binding.physical_gpu_uuid,
            )
            if runtime_mode == "container":
                rec_qual: Any | None = None
                if binding.physical_gpu_uuid:
                    rec_qual = self._load_reusable_ssh_qualification(
                        state_dir,
                        receipt,
                        expected_image_id=str(reconciled["image_id"]),
                        expected_gpu_uuid=binding.physical_gpu_uuid,
                        expected_driver_version=recovery_facts.gpu_driver(
                            binding.physical_gpu_uuid
                        ),
                        expected_registry_id=str(current.registry_id),
                        expected_artifact=str(receipt["image"]),
                        remote_report=reconciled.get("qualification_report"),
                        remote_sha256=reconciled.get("qualification_sha256"),
                    )
                    if rec_qual is None:
                        raise DeployerRunnerError(
                            "失联补录远端 CUDA 容器缺少与当前镜像/设备/登记身份匹配的资格报告，拒绝跳过校验直接激活",
                            rolled_back=True,
                        )
                rec_launch = PluginLaunchReceipt(
                    installation_id=current.installation.installation_id,
                    registry_id=current.registry_id,
                    artifact=str(receipt["image"]),
                    image_id=str(reconciled["image_id"]),
                    container_id=str(reconciled["container_id"]),
                    resource=binding,
                )
                act_req = PluginActivateRequest(
                    expected_revision=current.installation.revision,
                    receipt=rec_launch,
                    qualification=rec_qual,
                )
                launch_json = rec_launch.model_dump(mode="json")
            else:
                rec_proc = PluginProcessLaunchReceipt(
                    installation_id=current.installation.installation_id,
                    registry_id=current.registry_id,
                    pid=int(reconciled["pid"]),
                    pgid=(
                        int(reconciled["pgid"])
                        if reconciled.get("pgid") is not None
                        else None
                    ),
                    start_ticks=(
                        str(reconciled["start_ticks"])
                        if reconciled.get("start_ticks") is not None
                        else None
                    ),
                    launch_generation=int(reconciled.get("launch_generation") or 1),
                    python_executable=str(reconciled["python_executable"]),
                    venv_path=str(reconciled["venv_path"]),
                    entrypoint=list(reconciled["entrypoint"]),
                    lockfile_sha256=str(reconciled["lockfile_sha256"]),
                    entrypoint_sha256=str(reconciled["entrypoint_sha256"]),
                    resource=binding,
                )
                act_req = PluginActivateRequest(
                    expected_revision=current.installation.revision,
                    process_receipt=rec_proc,
                )
                launch_json = rec_proc.model_dump(mode="json")

            current = self.api_client.plugins.activate(normalized, act_req)
            if remote_node_id:
                ssh_target["remote_node_id"] = remote_node_id
            ssh_target["expected_host_key_fingerprint"] = fingerprint
            ssh_target["last_verified_at"] = _utc_now_iso()
            receipt["phase"] = current.installation.status
            receipt["launch"] = launch_json
            receipt["ssh_target"] = ssh_target
            receipt.pop("requires_inspection", None)
            receipt.pop("pending_launch", None)
            if (
                runtime_mode == "uv_venv"
                and reconciled.get("launch_generation") is not None
            ):
                receipt["launch_generation"] = int(reconciled["launch_generation"])
                _record_uv_python(receipt, reconciled)
            if reconciled.get("host_boot_id"):
                receipt["host_boot_id"] = reconciled["host_boot_id"]
            reconcile_summary = {
                "operation": "recover",
                "installation_id": normalized,
                "registry_id": str(current.registry_id),
                "status": current.installation.status,
                "revision": current.installation.revision,
                "reconciled_job_id": reconcile_job_id,
                "ssh_disconnected": True,
                **_public_launch(reconciled),
                **_uv_result(receipt),
            }
            self.transport.reconcile_job(
                job_id=reconcile_job_id,
                deployment=self.deployment,
                runner_id=self.runner_id,
                message=f"已通过 SSH 严格核验 (job_id={reconcile_job_id}, installation_id={normalized}) 远端启动身份并补录收据激活。",
                verified_clean=True,
                result=reconcile_summary,
            )
            receipt.pop("pending_start_job_id", None)
            self._save_uv_receipt(state_dir, receipt)
            self._save_ssh_target_mapping(normalized, ssh_target)
            return reconcile_summary

        quiesced = False
        restart_launched: dict[str, Any] = {}
        restart_qualification: Any | None = None
        res: dict[str, Any] = {}
        op_revision = (
            int(expected_revision)
            if expected_revision is not None
            else current.installation.revision
        )
        try:
            if operation_raw == "logs":
                res = plugin_ssh_deployer.manage_remote_instance(
                    client,
                    installation_id=normalized,
                    runtime_mode=runtime_mode,
                    operation="logs",
                    tail=tail,
                    expected_container_id=expected_cid,
                    expected_process=expected_proc,
                )
            elif operation_raw == "prepare_weights":
                if (
                    runtime_mode != "uv_venv"
                    or pending_id
                    or not expected_proc
                    or receipt.get("requires_inspection")
                ):
                    raise DeployerRunnerError(
                        "请选择已核验的远程 uv 实例", rolled_back=True
                    )
                plugin_ssh_deployer.verify_remote_instance_identity(
                    client,
                    installation_id=normalized,
                    runtime_mode=runtime_mode,
                    expected_process=expected_proc,
                )
                return {
                    **self._prepare_weights(
                        job,
                        current.installation,
                        reporter,
                        ssh_client=client,
                        offline=bool(receipt.get("offline")),
                    ),
                    "operation": operation_raw,
                    "ssh_disconnected": True,
                    **_uv_result(receipt),
                }
            elif operation_raw in {"stop", "uninstall"}:
                if current.installation.status == "prepared":
                    if operation_raw != "uninstall":
                        raise DeployerRunnerError(
                            "未激活的预留实例不支持仅停止，请先完成对账激活或执行受管卸载清理",
                            rolled_back=True,
                        )
                else:
                    if current.installation.status == "active":
                        plugin_ssh_deployer.verify_remote_instance_identity(
                            client,
                            installation_id=normalized,
                            runtime_mode=runtime_mode,
                            expected_container_id=expected_cid,
                            expected_image_id=expected_img_id,
                            expected_process=expected_proc,
                        )
                        reporter.event(
                            "retiring" if operation_raw == "uninstall" else "stopping",
                            "已核验远端实例归属身份；正在平台禁用流量并执行静默排空",
                        )
                        current = self.api_client.plugins.disable(
                            normalized, op_revision
                        )
                        op_revision = current.installation.revision
                    if current.installation.status != "retired":
                        proof = self.api_client.plugins.quiesce(normalized, op_revision)
                        current = proof
                        op_revision = current.installation.revision
                        if getattr(proof, "safe_to_stop", True) is False:
                            raise DeployerRunnerError(
                                "远端实例尚有在途流量未排空，拒绝强制停止",
                                rolled_back=True,
                            )
                        quiesced = True
                res = plugin_ssh_deployer.manage_remote_instance(
                    client,
                    installation_id=normalized,
                    runtime_mode=runtime_mode,
                    operation="uninstall" if operation_raw == "uninstall" else "stop",
                    expected_container_id=expected_cid,
                    expected_image_id=expected_img_id,
                    expected_process=expected_proc,
                )
            elif operation_raw == "restart":
                if runtime_mode == "uv_venv":
                    self._verify_ssh_uv_snapshot(
                        client, receipt, current.installation.manifest
                    )
                if current.installation.status == "active":
                    plugin_ssh_deployer.verify_remote_instance_identity(
                        client,
                        installation_id=normalized,
                        runtime_mode=runtime_mode,
                        expected_container_id=expected_cid,
                        expected_image_id=expected_img_id,
                        expected_process=expected_proc,
                    )
                    reporter.event(
                        "stopping",
                        "正在排空远端在途请求并安全停止上一代实例",
                    )
                    current = self.api_client.plugins.disable(normalized, op_revision)
                    op_revision = current.installation.revision
                if current.installation.status != "retired":
                    proof = self.api_client.plugins.quiesce(normalized, op_revision)
                    current = proof
                    op_revision = current.installation.revision
                    if getattr(proof, "safe_to_stop", True) is False:
                        raise DeployerRunnerError(
                            "远端实例尚有在途流量未排空，拒绝重启",
                            rolled_back=True,
                        )
                    quiesced = True
                receipt.setdefault(
                    "install_job_id",
                    str(receipt.get("job_id") or job["id"]),
                )
                receipt["pending_start_job_id"] = str(job["id"])
                receipt["pending_launch"] = True
                self._save_uv_receipt(state_dir, receipt)
                binding_for_restart = PluginResourceBinding.model_validate(
                    receipt["resource"]
                )
                if (
                    runtime_mode == "container"
                    and binding_for_restart.physical_gpu_uuid
                    and binding_for_restart.gpu_resource_id
                ):
                    restart_img_id = str(
                        expected_img_id or receipt.get("verified_image_id") or ""
                    )
                    restart_facts = plugin_ssh_deployer.inspect_remote_host(
                        client, target_port=int(receipt["host_port"])
                    )
                    restart_qualification = self._load_reusable_ssh_qualification(
                        state_dir,
                        receipt,
                        expected_image_id=restart_img_id,
                        expected_gpu_uuid=binding_for_restart.physical_gpu_uuid,
                        expected_driver_version=restart_facts.gpu_driver(
                            binding_for_restart.physical_gpu_uuid
                        ),
                        expected_registry_id=str(current.registry_id),
                        expected_artifact=str(receipt.get("image") or ""),
                    )
                    if restart_qualification is None:
                        insp_restart = plugin_ssh_deployer.inspect_remote_plugin_image(
                            client,
                            image_target=str(
                                receipt.get("image_target") or receipt.get("image")
                            ),
                            pinned_artifact=str(receipt.get("image") or ""),
                        )
                        restart_qualification = (
                            self._run_and_persist_ssh_cuda_qualification(
                                client,
                                state_dir=state_dir,
                                receipt=receipt,
                                installation_id=normalized,
                                registry_id=str(current.registry_id),
                                image_ref=str(receipt.get("image") or ""),
                                image_target=str(
                                    receipt.get("image_target") or receipt.get("image")
                                ),
                                image_id=str(insp_restart["image_id"]),
                                qualification_command=insp_restart.get(
                                    "qualification_command"
                                ),
                                gpu_uuid=binding_for_restart.physical_gpu_uuid,
                                gpu_resource_id=binding_for_restart.gpu_resource_id,
                                manifest=current.installation.manifest,
                                cpus=float(receipt.get("cpus") or 2.0),
                                reporter=reporter,
                            )
                        )
                restart_spec = {
                    "host_port": int(receipt["host_port"]),
                    "container_port": int(receipt.get("container_port") or 8000),
                    "image_ref": receipt.get("image"),
                    "image_target": receipt.get("image_target") or receipt.get("image"),
                    **_ssh_uv_restart_fields(receipt),
                    "gpu_uuid": binding_for_restart.physical_gpu_uuid,
                    "gpu_resource_id": binding_for_restart.gpu_resource_id,
                    "gpu_verify_keyring": (
                        self.gpu_verify_keyring
                        if (
                            binding_for_restart.physical_gpu_uuid
                            and binding_for_restart.gpu_resource_id
                        )
                        else None
                    ),
                    "auth_token": receipt.get("token"),
                    "registry_id": str(current.registry_id),
                    "job_id": str(job["id"]),
                    "manifest": current.installation.manifest,
                    "cpus": float(receipt.get("cpus") or 2.0),
                    "memory_mb": current.installation.manifest.resource.memory_mb,
                    "image_hosts": _strip_port_from_hosts(self.allowed_image_hosts),
                    "qualification_sha256": (
                        restart_qualification.sha256
                        if restart_qualification is not None
                        else None
                    ),
                    "qualification_report": (
                        restart_qualification.report
                        if restart_qualification is not None
                        else None
                    ),
                    "expected_launch_generation": int(
                        receipt.get("launch_generation") or 1
                    ),
                }
                reporter.event("activating", "正在远端拉起新一代受管实例")
                restart_launched = plugin_ssh_deployer.manage_remote_instance(
                    client,
                    installation_id=normalized,
                    runtime_mode=runtime_mode,
                    operation="restart",
                    expected_container_id=expected_cid,
                    expected_image_id=expected_img_id,
                    expected_process=expected_proc,
                    restart_spec=restart_spec,
                )
                res = restart_launched
        except Exception as exc:
            if not quiesced and operation_raw in {
                "logs",
                "prepare_weights",
                "stop",
                "restart",
                "uninstall",
            }:
                if isinstance(exc, DeployerRunnerError):
                    raise
                raise DeployerRunnerError(str(exc), rolled_back=True) from None
            receipt["requires_inspection"] = True
            receipt["phase"] = "requires_inspection"
            self._save_uv_receipt(state_dir, receipt)
            raise DeployerRunnerError(
                f"远端受管动作 {operation_raw} 未能确认干净完成，保留待核查状态：{exc}",
                result={"installation_id": normalized, "requires_inspection": True}
                if not pending_id
                else None,
            ) from None
        finally:
            cred.clear()
            client.close()

        if operation_raw == "logs":
            sanitized = [
                _redact_container_log_line(str(ln), secret_tokens)
                for ln in (res.get("lines") or [])
            ]
            for line in sanitized:
                reporter.log(line, stream="stdout", phase="validating")
            return {
                "installation_id": normalized,
                "ssh_host": ssh_host,
                "runtime_mode": runtime_mode,
                "operation": "logs",
                "lines": sanitized,
                "status": current.installation.status,
                "revision": current.installation.revision,
                "ssh_disconnected": True,
                **_uv_result(receipt),
            }

        if pending_id:
            self.transport.reconcile_job(
                job_id=pending_id,
                deployment=self.deployment,
                runner_id=self.runner_id,
                message=f"已核实并停止远端实例 {normalized} 的未决启动，未启用流量。",
                verified_clean=True,
                result={
                    "installation_id": normalized,
                    "operation": operation_raw,
                    "verified_dead": True,
                },
            )
            receipt.pop("pending_start_job_id", None)
            receipt.pop("pending_launch", None)

        if operation_raw == "stop":
            if remote_node_id:
                ssh_target["remote_node_id"] = remote_node_id
            ssh_target["expected_host_key_fingerprint"] = fingerprint
            ssh_target["last_verified_at"] = _utc_now_iso()
            receipt["ssh_target"] = ssh_target
            receipt["phase"] = "disabled"
            receipt.pop("requires_inspection", None)
            self._save_uv_receipt(state_dir, receipt)
            self._save_ssh_target_mapping(normalized, ssh_target)
            return {
                "installation_id": normalized,
                "ssh_host": ssh_host,
                "runtime_mode": runtime_mode,
                "operation": "stop",
                "status": current.installation.status,
                "revision": current.installation.revision,
                "ssh_disconnected": True,
                "verified_dead": True,
                **_uv_result(receipt),
            }

        if operation_raw == "uninstall":
            if current.installation.status == "prepared":
                current = self.api_client.plugins.cancel_prepared(
                    normalized, op_revision
                )
            elif current.installation.status != "retired":
                current = self.api_client.plugins.retire(normalized, op_revision)
            receipt.pop("token", None)
            receipt.pop("requires_inspection", None)
            receipt.pop("pending_start_job_id", None)
            receipt["phase"] = "retired"
            self._save_uv_receipt(state_dir, receipt)
            mapping_file = self.state_root / "ssh-targets" / f"{normalized}.json"
            mapping_file.unlink(missing_ok=True)
            uninstall_summary = {
                "installation_id": normalized,
                "ssh_host": ssh_host,
                "runtime_mode": runtime_mode,
                "operation": "uninstall",
                "status": current.installation.status,
                "revision": current.installation.revision,
                "ssh_disconnected": True,
                "verified_dead": True,
                **_uv_result(receipt),
            }
            return uninstall_summary

        binding_after = PluginResourceBinding.model_validate(receipt["resource"])
        host_port_after = int(receipt["host_port"])
        token_after = (
            str(receipt["token"]) if isinstance(receipt.get("token"), str) else None
        )
        try:
            self._probe_remote_plugin_endpoints(
                ssh_host,
                host_port_after,
                token_after,
                expected_device=current.installation.manifest.resource.device,
                physical_gpu_uuid=binding_after.physical_gpu_uuid,
            )
            if runtime_mode == "container":
                new_launch = PluginLaunchReceipt(
                    installation_id=current.installation.installation_id,
                    registry_id=current.registry_id,
                    artifact=str(receipt["image"]),
                    image_id=str(
                        restart_launched.get("image_id")
                        or expected_img_id
                        or receipt.get("verified_image_id")
                    ),
                    container_id=str(restart_launched["container_id"]),
                    resource=binding_after,
                )
                act_req = PluginActivateRequest(
                    expected_revision=op_revision,
                    receipt=new_launch,
                    qualification=restart_qualification,
                )
                new_launch_json = new_launch.model_dump(mode="json")
                next_gen = int(receipt.get("launch_generation") or 1) + 1
            else:
                next_gen = int(restart_launched["launch_generation"])
                new_proc = PluginProcessLaunchReceipt(
                    installation_id=current.installation.installation_id,
                    registry_id=current.registry_id,
                    pid=int(restart_launched["pid"]),
                    pgid=(
                        int(restart_launched["pgid"])
                        if restart_launched.get("pgid") is not None
                        else None
                    ),
                    start_ticks=(
                        str(restart_launched["start_ticks"])
                        if restart_launched.get("start_ticks") is not None
                        else None
                    ),
                    launch_generation=next_gen,
                    python_executable=str(restart_launched["python_executable"]),
                    venv_path=str(restart_launched["venv_path"]),
                    entrypoint=list(restart_launched["entrypoint"]),
                    lockfile_sha256=str(restart_launched["lockfile_sha256"]),
                    entrypoint_sha256=str(restart_launched["entrypoint_sha256"]),
                    resource=binding_after,
                )
                act_req = PluginActivateRequest(
                    expected_revision=op_revision,
                    process_receipt=new_proc,
                )
                new_launch_json = new_proc.model_dump(mode="json")
            activated = self.api_client.plugins.activate(normalized, act_req)
        except Exception as act_exc:
            receipt["requires_inspection"] = True
            receipt["phase"] = "requires_inspection"
            receipt["pending_launch"] = restart_launched
            self._save_uv_receipt(state_dir, receipt)
            raise DeployerRunnerError(
                f"远端重启拉起后激活失败，保留待核查状态：{act_exc}",
                rolled_back=False,
            ) from None

        if remote_node_id:
            ssh_target["remote_node_id"] = remote_node_id
        ssh_target["expected_host_key_fingerprint"] = fingerprint
        ssh_target["last_verified_at"] = _utc_now_iso()
        receipt["ssh_target"] = ssh_target
        receipt["phase"] = "active"
        receipt["launch"] = new_launch_json
        receipt["launch_generation"] = next_gen
        if runtime_mode == "uv_venv":
            _record_uv_python(receipt, restart_launched)
        if restart_launched.get("host_boot_id"):
            receipt["host_boot_id"] = restart_launched["host_boot_id"]
        receipt.pop("requires_inspection", None)
        receipt.pop("pending_launch", None)
        receipt.pop("pending_start_job_id", None)
        self._save_uv_receipt(state_dir, receipt)
        self._save_ssh_target_mapping(normalized, ssh_target)
        return {
            "installation_id": normalized,
            "ssh_host": ssh_host,
            "runtime_mode": runtime_mode,
            "operation": "restart",
            "status": activated.installation.status,
            "revision": activated.installation.revision,
            "launch_generation": next_gen,
            "ssh_disconnected": True,
            **_public_launch(restart_launched),
            **_uv_result(receipt),
        }

    def _resolve_build_source_dir(
        self,
        payload: Mapping[str, Any],
        work_root: Path,
        reporter: _JobProgressReporter,
    ) -> Path:
        source_mode = str(payload.get("source_mode") or "official_catalog")
        if source_mode == "local_source":
            raw = str(payload.get("source_path") or "").strip()
            candidate = Path(raw).resolve()
            if not any(
                candidate == Path(root) or Path(root) in candidate.parents
                for root in self.allowed_build_roots
            ):
                raise DeployerRunnerError(
                    "目标源码目录不在部署节点 --allowed-build-roots 白名单范围内",
                    rolled_back=True,
                )
            if not candidate.is_dir():
                raise DeployerRunnerError(
                    f"目标源码目录不存在：{candidate}", rolled_back=True
                )
            return candidate

        if source_mode == "official_catalog":
            catalog_id = str(payload.get("catalog_id") or "").strip().lower()
            if not _CATALOG_ID_RE.fullmatch(catalog_id):
                raise DeployerRunnerError("官方插件目录 ID 无效", rolled_back=True)
            slug = catalog_id.removeprefix("yoao-")
            for root in self.allowed_build_roots:
                root_path = Path(root)
                for candidate in (
                    root_path / catalog_id,
                    root_path / "plugins/inference" / catalog_id,
                    root_path / "plugins/trainers" / catalog_id,
                    root_path / "plugins/trainer" / catalog_id,
                    root_path / "plugins/notification-channel" / catalog_id,
                    root_path / "plugins/notification-channel" / slug,
                ):
                    if candidate.is_dir():
                        return candidate.resolve()
            if self._git_build_enabled and "github.com" in self.allowed_git_hosts:
                clone_dir = work_root / "official-repo"
                reporter.log(
                    "正在从官方仓库浅克隆 YOAO-Plugins 源码...",
                    stream="system",
                    phase="preparing",
                )
                _stream_command(
                    [
                        "git",
                        "clone",
                        "--depth",
                        "1",
                        "https://github.com/YOAO-Labs/YOAO-Plugins.git",
                        str(clone_dir),
                    ],
                    on_log=lambda s, line: reporter.log(
                        line, stream=s, phase="preparing"
                    ),
                    timeout=300,
                    failure_prefix="拉取官方插件源码失败",
                )
                for sub in (
                    clone_dir / "plugins/inference" / catalog_id,
                    clone_dir / "plugins/trainers" / catalog_id,
                    clone_dir / "plugins/trainer" / catalog_id,
                    clone_dir / "plugins/notification-channel" / catalog_id,
                    clone_dir / "plugins/notification-channel" / slug,
                ):
                    if sub.is_dir():
                        return sub.resolve()
            raise DeployerRunnerError(
                f"在构建节点的白名单目录中未找到官方插件 {catalog_id} 源码",
                rolled_back=True,
            )

        raw_git_url = str(payload.get("git_url") or "").strip()
        parsed_git = urlparse(raw_git_url)
        git_host = (parsed_git.hostname or "").strip().lower()
        if (
            parsed_git.scheme not in {"https", "http"}
            or not self._git_build_enabled
            or git_host not in self.allowed_git_hosts
        ):
            raise DeployerRunnerError(
                f"Git 仓库主机 {git_host!r} 不在构建节点允许白名单中",
                rolled_back=True,
            )
        git_ref = str(payload.get("git_ref") or "").strip()
        if git_ref and (
            not _GIT_REF_RE.fullmatch(git_ref)
            or git_ref.startswith("-")
            or ".." in git_ref
        ):
            raise DeployerRunnerError("无效的 Git 分支/标签引用", rolled_back=True)
        clone_dir = work_root / "git-source"
        cmd = ["git", "clone", "--depth", "1"]
        if git_ref:
            cmd.extend(["--branch", git_ref])
        cmd.extend([raw_git_url, str(clone_dir)])
        reporter.log(f"$ {' '.join(cmd)}", stream="system", phase="preparing")
        _stream_command(
            cmd,
            on_log=lambda s, line: reporter.log(line, stream=s, phase="preparing"),
            timeout=300,
            failure_prefix="克隆 Git 仓库失败",
        )
        return clone_dir.resolve()

    def _build_plugin_image(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        if self._image_builder is not None:
            result = self._image_builder(job, reporter)
            self._catalog_cache_at = 0.0
            return result
        if not self.build_enabled:
            raise DeployerRunnerError(
                f"部署节点 {self.deployment} 未启用容器镜像构建能力", rolled_back=True
            )

        payload = job["payload"]
        image_repo = str(payload.get("image_repo") or "").strip()
        image_tag = str(payload.get("image_tag") or "").strip()
        target_registry = str(payload.get("target_registry") or "").strip().lower()
        device = str(payload.get("device") or "cuda").strip().lower()
        push = bool(payload.get("push", True))
        inject_sdk = bool(payload.get("inject_sdk", True))
        base_image = (
            str(payload["base_image"]).strip()
            if isinstance(payload.get("base_image"), str)
            and payload["base_image"].strip()
            else None
        )
        if not _IMAGE_REPO_RE.fullmatch(image_repo) or not _IMAGE_TAG_RE.fullmatch(
            image_tag
        ):
            raise DeployerRunnerError("无效的目标镜像仓库路径或标签", rolled_back=True)
        if push and target_registry not in self.build_push_registries:
            raise DeployerRunnerError(
                f"目标推送仓库 {target_registry!r} 不在节点允许的推送白名单中",
                rolled_back=True,
            )

        full_repo_tag = f"{target_registry}/{image_repo}:{image_tag}"
        reporter.event(
            "preparing", f"正在准备受控构建上下文并检查源码：{full_repo_tag}"
        )

        work_root = Path(tempfile.mkdtemp(prefix="yoao-img-build-"))
        try:
            source_dir = self._resolve_build_source_dir(payload, work_root, reporter)
            subdir = str(payload.get("subdir") or "").strip()
            if subdir:
                rel = PurePosixPath(subdir)
                if rel.is_absolute() or any(part == ".." for part in rel.parts):
                    raise DeployerRunnerError("无效的子目录路径", rolled_back=True)
                source_dir = (source_dir / rel).resolve()
            if not source_dir.is_dir():
                raise DeployerRunnerError(
                    f"构建子目录不存在：{source_dir}", rolled_back=True
                )

            dockerfile_rel = str(payload.get("dockerfile") or "Dockerfile").strip()
            dockerfile_posix = PurePosixPath(dockerfile_rel)
            if dockerfile_posix.is_absolute() or any(
                part == ".." for part in dockerfile_posix.parts
            ):
                raise DeployerRunnerError(
                    "无效的 Dockerfile 相对路径", rolled_back=True
                )

            build_context = source_dir
            dockerfile_path = source_dir / dockerfile_posix
            build_args: dict[str, str] = {}

            scripts_ops_dir = Path(__file__).resolve().parent
            if str(scripts_ops_dir) not in sys.path:
                sys.path.insert(0, str(scripts_ops_dir))
            recipes_mod = None
            try:
                import plugin_image_recipes as recipes_mod
            except ImportError:
                recipes_mod = None

            dockerfile_has_manifest = (
                dockerfile_path.is_file()
                and "io.yoao.plugin.manifest"
                in dockerfile_path.read_text(encoding="utf-8", errors="ignore")
            )
            if (
                inject_sdk
                and recipes_mod is not None
                and recipes_mod.is_rapidocr_plugin_source(source_dir)
                and not dockerfile_has_manifest
            ):
                staging_dir = work_root / "staging"
                staging_dir.mkdir(parents=True, exist_ok=True)
                (
                    build_context,
                    dockerfile_path,
                    build_args,
                    _staged_manifest,
                ) = recipes_mod.stage_rapidocr_managed_context(
                    source_dir,
                    staging_dir,
                    device=device,
                    base_image=base_image,
                    sdk_source_dir=self.sdk_source_dir,
                    plugin_sdk_source_dir=self.plugin_sdk_source_dir,
                    sdk_wheels_dir=self.sdk_wheels_dir,
                    on_log=lambda s, line: reporter.log(
                        line, stream=s, phase="preparing"
                    ),
                )
            elif not dockerfile_path.is_file():
                raise DeployerRunnerError(
                    f"源码目录中未找到 {dockerfile_rel}", rolled_back=True
                )

            reporter.event(
                "building", f"正在构建插件 OCI 镜像：{full_repo_tag}（device={device}）"
            )
            pip_index_url = _resolve_fastest_pip_index_url()
            if pip_index_url:
                build_args.setdefault("PIP_INDEX_URL", pip_index_url)
                build_args.setdefault("UV_DEFAULT_INDEX", pip_index_url)
                reporter.log(
                    f"自动选用较快的 PyPI 索引源：{pip_index_url}",
                    stream="system",
                    phase="building",
                )
            build_cmd = [
                "docker",
                "--context",
                "default",
                "build",
                "--progress=plain",
                "-f",
                str(dockerfile_path),
                "-t",
                full_repo_tag,
            ]
            for key, val in build_args.items():
                build_cmd.extend(["--build-arg", f"{key}={val}"])
            build_cmd.append(str(build_context))
            reporter.log(
                f"$ docker build -f {dockerfile_path.name} -t {full_repo_tag} ...",
                stream="system",
                phase="building",
            )
            _stream_command(
                build_cmd,
                on_log=lambda s, line: reporter.log(line, stream=s, phase="building"),
                timeout=1800,
                failure_prefix="容器镜像构建失败",
            )
            reporter.flush()

            if push:
                reporter.event(
                    "pushing",
                    f"正在推送镜像至受控仓库并锁定不可变摘要：{full_repo_tag}",
                )
                reporter.log(
                    f"$ docker push {full_repo_tag}", stream="system", phase="pushing"
                )
                _stream_command(
                    ["docker", "--context", "default", "push", full_repo_tag],
                    on_log=lambda s, line: reporter.log(
                        line, stream=s, phase="pushing"
                    ),
                    timeout=900,
                    failure_prefix="推送镜像至仓库失败",
                )
                reporter.flush()

            insp = subprocess.run(
                ["docker", "--context", "default", "image", "inspect", full_repo_tag],
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            if insp.returncode != 0:
                raise DeployerRunnerError(
                    f"无法读取已构建镜像元数据：{insp.stderr[-300:]}", rolled_back=True
                )
            docs = json.loads(insp.stdout)
            doc = docs[0] if isinstance(docs, list) and docs else {}
            repo_digests = [
                str(item)
                for item in (doc.get("RepoDigests") or [])
                if isinstance(item, str)
            ]
            expected_prefix = f"{target_registry}/{image_repo}@sha256:"
            pinned_image = next(
                (
                    item
                    for item in repo_digests
                    if item.lower().startswith(expected_prefix.lower())
                ),
                None,
            )
            if pinned_image is None and repo_digests:
                pinned_image = repo_digests[0]
            if pinned_image is None:
                raise DeployerRunnerError(
                    "镜像已构建但未生成仓库摘要（请启用推送至仓库以生成不可变 @sha256 摘要）",
                    rolled_back=True,
                )
            digest = pinned_image.split("@", 1)[1]
            labels = (
                (doc.get("Config") or {}).get("Labels")
                if isinstance(doc.get("Config"), Mapping)
                else {}
            )
            meta = _extract_plugin_labels(labels)
            reporter.log(
                f"镜像构建与推送完成：{pinned_image}",
                stream="stdout",
                phase="pushing" if push else "building",
            )
            self._catalog_cache_at = 0.0
            return {
                "image": pinned_image,
                "repo_tag": full_repo_tag,
                "digest": digest,
                "registry_host": target_registry,
                "repository": image_repo,
                "tag": image_tag,
                "deployment": self.deployment,
                **meta,
            }
        finally:
            shutil.rmtree(work_root, ignore_errors=True)

    def _write_update_job_ledger(
        self, job_id: str, data: Mapping[str, Any]
    ) -> dict[str, Any]:
        ledger_dir = _safe_private_dir(self.state_root / "update-jobs")
        target = ledger_dir / f"{job_id}.json"
        existing: dict[str, Any] = {}
        if target.is_file():
            try:
                loaded = json.loads(target.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    existing = loaded
            except (OSError, ValueError):
                existing = {}
        merged = {
            **existing,
            **dict(data),
            "job_id": job_id,
            "updated_at": _utc_now_iso(),
        }
        os_primitives.atomic_write_text(
            target, json.dumps(merged, indent=2, ensure_ascii=False)
        )
        return merged

    def _clear_update_job_ledger(self, job_id: str) -> None:
        (self.state_root / "update-jobs" / f"{job_id}.json").unlink(missing_ok=True)

    def _check_installation_in_flight(self, installation_id: str) -> dict[str, Any]:
        if self._in_flight_checker is not None:
            return dict(self._in_flight_checker(installation_id))
        return dict(
            self.transport.check_installation_in_flight(installation_id=installation_id)
        )

    def _run_fixed_sample_smoke(
        self, installation_id: str, *, previous_installation_id: str | None = None
    ) -> dict[str, Any]:
        if self._fixed_sample_runner is not None:
            res = dict(
                self._fixed_sample_runner(installation_id, previous_installation_id)
            )
        else:
            res = dict(
                self.transport.run_candidate_fixed_sample_smoke(
                    installation_id=installation_id,
                    previous_installation_id=previous_installation_id,
                )
            )
        if (
            not res.get("ok")
            or not res.get("liveness_ok")
            or not res.get("fixed_sample_ok")
            or res.get("ui_trial_passed") is False
        ):
            raise DeployerRunnerError(
                str(res.get("message") or "实例未通过独立探活与固定样本真实推理校验")
            )
        return res

    def _execute_platform_cutover(
        self,
        *,
        previous_installation_id: str,
        candidate_installation_id: str,
        retire_previous_when_quiescent: bool,
        job_id: str,
        previous_expected_revision: int | None = None,
        candidate_expected_revision: int | None = None,
    ) -> dict[str, Any]:
        if self._cutover_executor is not None:
            return dict(
                self._cutover_executor(
                    previous_installation_id,
                    candidate_installation_id,
                    retire_previous_when_quiescent,
                )
            )
        return dict(
            self.transport.cutover_plugin_installation(
                previous_installation_id=previous_installation_id,
                candidate_installation_id=candidate_installation_id,
                retire_previous_when_quiescent=retire_previous_when_quiescent,
                job_id=job_id,
                previous_expected_revision=previous_expected_revision,
                candidate_expected_revision=candidate_expected_revision,
            )
        )

    def _query_cutover_status(
        self,
        *,
        previous_installation_id: str,
        candidate_installation_id: str,
        job_id: str,
        abandon: bool,
    ) -> dict[str, Any]:
        identity = {
            "job_id": job_id,
            "previous_installation_id": previous_installation_id,
            "candidate_installation_id": candidate_installation_id,
        }
        status = self.transport.get_cutover_status(**identity, abandon=abandon)
        if status["evidence_consistent"]:
            result = status.get("cutover_result")
            if status["committed"]:
                if (
                    status["abandoned"]
                    or status["previous_referenced_project_ids"]
                    or not isinstance(result, Mapping)
                    or any(result.get(key) != value for key, value in identity.items())
                    or not _valid_cutover_previous(result)
                    or result["previous_status"] != status.get("previous_status")
                    or result["previous_revision"] != status.get("previous_revision")
                    or not isinstance(result.get("migrated_project_ids"), list)
                    or not set(result["migrated_project_ids"]).issubset(
                        status["candidate_referenced_project_ids"]
                    )
                ):
                    raise DeployerRunnerError("平台切流回执与原作业或项目绑定不符。")
            elif (
                not status["abandoned"]
                or result is not None
                or status["candidate_referenced_project_ids"]
            ):
                raise DeployerRunnerError("平台未确认终止切流或候选仍被引用。")
        return status

    def _perform_cutover_with_reconciliation(
        self,
        *,
        job_id: str,
        previous_installation_id: str,
        candidate_installation_id: str,
        previous_expected_revision: int | None,
        candidate_expected_revision: int | None,
        previous_state_dir: Path,
        candidate_state_dir: Path,
        strategy: str,
        delivery_mode: str,
        execution_mode: str,
        retire_previous_when_quiescent: bool,
        reporter: _JobProgressReporter,
    ) -> tuple[dict[str, Any] | None, Exception | None]:
        """Persist pre-cutover state, execute cutover, and reconcile lost responses safely."""
        self._write_update_job_ledger(
            job_id,
            {
                "job_id": job_id,
                "previous_installation_id": previous_installation_id,
                "candidate_installation_id": candidate_installation_id,
                "previous_expected_revision": previous_expected_revision,
                "candidate_expected_revision": candidate_expected_revision,
                "previous_state_dir": str(previous_state_dir),
                "candidate_state_dir": str(candidate_state_dir),
                "strategy": strategy,
                "delivery_mode": delivery_mode,
                "execution_mode": execution_mode,
                "cutover_phase": "switching_routing",
                "cutover_requested_at": _utc_now_iso(),
            },
        )
        reporter.event(
            "activating",
            "候选实例已通过试跑，正在切换项目绑定。",
            result={
                "outcome": "switching_routing",
                "job_id": job_id,
                "candidate_expected_revision": candidate_expected_revision,
                "previous_installation_id": previous_installation_id,
                "candidate_installation_id": candidate_installation_id,
            },
        )
        try:
            res = self._execute_platform_cutover(
                previous_installation_id=previous_installation_id,
                candidate_installation_id=candidate_installation_id,
                retire_previous_when_quiescent=retire_previous_when_quiescent,
                job_id=job_id,
                previous_expected_revision=previous_expected_revision,
                candidate_expected_revision=candidate_expected_revision,
            )
            self._write_update_job_ledger(
                job_id,
                {
                    "cutover_phase": "cutover_committed",
                    "cutover_result": res,
                },
            )
            return res, None
        except Exception as cut_exc:
            reporter.log(
                f"切流响应丢失或结果未知（{cut_exc}），正在向平台核查已提交结果与实际项目绑定",
                stream="system",
                phase="activating",
            )
            try:
                status = self._query_cutover_status(
                    job_id=job_id,
                    previous_installation_id=previous_installation_id,
                    candidate_installation_id=candidate_installation_id,
                    abandon=True,
                )
            except Exception as status_exc:
                self._write_update_job_ledger(
                    job_id,
                    {
                        "cutover_phase": "cutover_uncertain",
                        "cutover_error": str(cut_exc),
                        "reconcile_error": str(status_exc),
                    },
                )
                msg = (
                    f"cutover_uncertain: 切流回执丢失（{cut_exc}）且无法向平台核查提交状态"
                    f"（{status_exc}），已保留原/候选两侧收据与运行实例，阻止再次切流或卸载。"
                )
                raise DeployerRunnerError(
                    msg,
                    rolled_back=False,
                    result={
                        "job_id": job_id,
                        "candidate_expected_revision": candidate_expected_revision,
                        "outcome": "cutover_uncertain",
                        "status": "cutover_uncertain",
                        "previous_installation_id": previous_installation_id,
                        "candidate_installation_id": candidate_installation_id,
                        "active_installation_id": None,
                        "cutover_strategy": strategy,
                        "traffic_halted": False,
                        "requires_inspection": True,
                        "cutover_evidence": "unreachable",
                        "message": msg,
                    },
                ) from None

            committed = status.get("committed") is True
            consistent = status.get("evidence_consistent") is True
            cand_refs = list(status.get("candidate_referenced_project_ids") or [])
            committed_res = status.get("cutover_result")

            if committed and consistent and isinstance(committed_res, Mapping):
                merged_res = dict(committed_res)
                self._write_update_job_ledger(
                    job_id,
                    {
                        "cutover_phase": "cutover_committed",
                        "cutover_result": merged_res,
                        "recovered_from_lost_response": True,
                    },
                )
                reporter.log(
                    "平台确认切流已提交，跳过清理候选实例并按已提交结果继续旧实例排空流程。",
                    stream="system",
                    phase="activating",
                )
                return merged_res, None

            if status["abandoned"] and consistent:
                self._write_update_job_ledger(
                    job_id, {"cutover_phase": "cutover_abandoned"}
                )
                reporter.log(
                    "平台明确确认切流未提交且候选实例未被任何项目引用，允许安全清理候选并回滚原版本。",
                    stream="system",
                    phase="stopping",
                )
                return None, cut_exc

            self._write_update_job_ledger(
                job_id,
                {
                    "cutover_phase": "cutover_uncertain",
                    "cutover_error": str(cut_exc),
                    "cutover_status_snapshot": status,
                },
            )
            msg = (
                f"cutover_uncertain: 切流核查证据不一致（committed={committed}, "
                f"consistent={consistent}, candidate_refs={cand_refs}），"
                "已保留原/候选两侧收据与运行实例，阻止再次切流或卸载。"
            )
            raise DeployerRunnerError(
                msg,
                rolled_back=False,
                result={
                    "job_id": job_id,
                    "candidate_expected_revision": candidate_expected_revision,
                    "outcome": "cutover_uncertain",
                    "status": "cutover_uncertain",
                    "previous_installation_id": previous_installation_id,
                    "candidate_installation_id": candidate_installation_id,
                    "active_installation_id": None,
                    "cutover_strategy": strategy,
                    "traffic_halted": False,
                    "requires_inspection": True,
                    "cutover_evidence": "inconsistent",
                    "candidate_referenced_project_ids": cand_refs,
                    "message": msg,
                },
            ) from None

    def _verify_local_container_exited(self, state_dir: Path, inst_id: str) -> None:
        deployment = self._make_deployment(state_dir)
        docker_ctrl = getattr(deployment, "docker", None)
        if docker_ctrl is not None and callable(getattr(docker_ctrl, "exists", None)):
            try:
                receipt = deployment.store.load()
                result = self.api_client.plugins.get(inst_id)
                container = deployment._container(receipt, result, provision=False)
                if docker_ctrl.exists(container):
                    raise DeployerRunnerError(
                        f"原容器 {container.name} 在 disable + quiesce 停止后仍未退出，已拒绝替换以免资源冲突"
                    )
                return
            except DeployerRunnerError:
                raise
            except Exception as exc:
                if not self._use_real_host_probes:
                    raise DeployerRunnerError(
                        f"核实原容器退出状态失败（{exc}），已拒绝替换以免资源冲突"
                    ) from None
        if self._use_real_host_probes:
            exists = self._docker_container_exists_by_name(f"yoao-plugin-{inst_id}")
            if exists is not False:
                raise DeployerRunnerError(
                    f"原容器 yoao-plugin-{inst_id} 退出状态未证实（exists={exists!r}），核实退出失败"
                )
            return
        raise DeployerRunnerError(
            f"无法核实原容器 yoao-plugin-{inst_id} 已退出，拒绝继续替换"
        )

    def _verify_local_uv_exited(self, inst_id: str, receipt: Mapping[str, Any]) -> None:
        from yoao._plugin_uv import find_process_tree_members, verify_process_identity

        launch = receipt.get("launch")
        if not isinstance(launch, Mapping) or not launch.get("pid"):
            return
        pid = int(launch["pid"])
        pgid = int(launch["pgid"]) if launch.get("pgid") is not None else None
        alive, _reason = verify_process_identity(
            pid=pid,
            pgid=pgid,
            expected_start_ticks=(
                str(launch["start_ticks"])
                if launch.get("start_ticks") is not None
                else None
            ),
            expected_venv_path=str(launch.get("venv_path") or ""),
            expected_host_boot_id=receipt.get("host_boot_id"),
        )
        if alive or find_process_tree_members(pid, pgid):
            raise DeployerRunnerError(
                f"原 uv 进程组 {inst_id} (PID={pid}/PGID={pgid}) 在停止后仍存活，核实退出失败"
            )

    def _halt_previous_installation_traffic(
        self, inst_id: str
    ) -> tuple[bool, str | None]:
        """Attempt to stop dispatch to previous installation and confirm halted state."""
        try:
            current = self.api_client.plugins.get(inst_id)
            status = getattr(current.installation, "status", None)
            if status in {"disabled", "retired"}:
                return True, None
            if status == "active":
                updated = self.api_client.plugins.disable(
                    inst_id, current.installation.revision
                )
                after_status = getattr(updated.installation, "status", None)
                if after_status in {"disabled", "retired"}:
                    return True, None
                return False, f"停流后状态仍为 {after_status!r}"
            return False, f"实例处于非停流状态 {status!r}"
        except Exception as exc:
            return False, str(exc)

    def _finalize_rollback_or_halt(
        self,
        *,
        job_id: str,
        normalized: str,
        cand_id: str | None,
        strategy: str,
        update_exc: Exception,
        recovered: bool,
        rollback_err: str | None,
        mode_label: str,
        extra_result: Mapping[str, Any] | None = None,
    ) -> Any:
        base_extra = dict(extra_result or {})
        if recovered:
            if not base_extra.get("requires_inspection"):
                self._clear_update_job_ledger(job_id)
            rb_msg = f"{mode_label}候选版本校验失败（{update_exc}），已自动回滚至原版本并通过探活与固定样本复测。"
            raise DeployerRunnerError(
                rb_msg,
                rolled_back=True,
                result={
                    "outcome": "rolled_back",
                    "status": "rolled_back",
                    "previous_installation_id": normalized,
                    "candidate_installation_id": cand_id,
                    "active_installation_id": normalized,
                    "cutover_strategy": strategy,
                    "traffic_halted": False,
                    "rolled_back": True,
                    "message": rb_msg,
                    **base_extra,
                },
            ) from None

        halted, halt_err = self._halt_previous_installation_traffic(normalized)
        if halted:
            if not base_extra.get("requires_inspection"):
                self._clear_update_job_ledger(job_id)
            halt_msg = (
                f"rollback_failed_halted: {mode_label}更新失败（{update_exc}）且原版本恢复复测未通过"
                + (f"（{rollback_err}）" if rollback_err else "")
                + "，已确认停止业务流量并告警。"
            )
            raise DeployerRunnerError(
                halt_msg,
                rolled_back=True,
                result={
                    "outcome": "rollback_failed_halted",
                    "status": "rollback_failed_halted",
                    "previous_installation_id": normalized,
                    "candidate_installation_id": cand_id,
                    "active_installation_id": None,
                    "cutover_strategy": strategy,
                    "traffic_halted": True,
                    "alert_required": True,
                    "message": halt_msg,
                    **base_extra,
                },
            ) from None

        self._write_update_job_ledger(
            job_id,
            {
                "cutover_phase": "halt_failed_pending",
                "previous_installation_id": normalized,
                "candidate_installation_id": cand_id,
                "rollback_error": rollback_err,
                "halt_error": halt_err,
                "candidate_cleanup_pending": bool(
                    base_extra.get("requires_inspection")
                ),
            },
        )
        pending_msg = (
            f"rollback_and_halt_failed: {mode_label}更新失败（{update_exc}）、原版本复测未通过"
            + (f"（{rollback_err}）" if rollback_err else "")
            + f"且停流接口确认失败（{halt_err}），已保留未决记录并告警，未报告回滚成功。"
        )
        raise DeployerRunnerError(
            pending_msg,
            rolled_back=False,
            result={
                "outcome": "rollback_and_halt_failed",
                "status": "rollback_and_halt_failed",
                "previous_installation_id": normalized,
                "candidate_installation_id": cand_id,
                "active_installation_id": None,
                "cutover_strategy": strategy,
                "traffic_halted": False,
                "rolled_back": False,
                "alert_required": True,
                "requires_inspection": True,
                "halt_error": halt_err,
                "message": pending_msg,
                **base_extra,
            },
        ) from None

    def _cleanup_failed_candidate_local_container(
        self,
        cand_deployment: Any,
        cand_id: str | None,
        cand_state_dir: Path | None,
        *,
        cand_activated: bool,
        reporter: _JobProgressReporter,
    ) -> bool:
        if cand_id is None or cand_state_dir is None:
            return cand_id is None
        if cand_activated and cand_deployment is not None:
            return self._rollback_activated_deploy(
                cand_deployment, cand_id, cand_state_dir, reporter
            )
        return self._rollback_failed_deploy(cand_id, cand_state_dir, reporter)

    def _cleanup_failed_candidate_local_uv(
        self,
        cand_id: str | None,
        cand_state_dir: Path | None,
        cand_receipt: Mapping[str, Any] | None,
        *,
        cand_activated: bool,
        reporter: _JobProgressReporter,
    ) -> bool:
        from yoao._plugin_uv import stop_uv_plugin_process

        if cand_id is not None and (
            cand_activated and cand_state_dir is not None and cand_receipt is not None
        ):
            try:
                self._stop_uv_inference(
                    cand_id,
                    cand_state_dir,
                    dict(cand_receipt),
                    reporter,
                    retire=True,
                )
                shutil.rmtree(cand_state_dir, ignore_errors=True)
                return True
            except Exception:
                return False
        if cand_receipt is not None and isinstance(cand_receipt.get("launch"), Mapping):
            ln = cand_receipt["launch"]
            if ln.get("pid"):
                try:
                    stop_uv_plugin_process(
                        pid=int(ln["pid"]),
                        pgid=int(ln["pgid"]) if ln.get("pgid") is not None else None,
                        expected_start_ticks=(
                            str(ln["start_ticks"])
                            if ln.get("start_ticks") is not None
                            else None
                        ),
                        expected_venv_path=str(ln.get("venv_path") or ""),
                        expected_host_boot_id=cand_receipt.get("host_boot_id"),
                    )
                except Exception:
                    if cand_state_dir is not None:
                        self._save_uv_receipt(
                            cand_state_dir,
                            {
                                **cand_receipt,
                                "phase": "requires_inspection",
                                "requires_inspection": True,
                            },
                        )
                    return False
        if cand_id is not None:
            try:
                self.artifact_cache.release_owner_refs(f"installation:{cand_id}")
            except Exception:
                pass
            if not self._cancel_prepared_installation(cand_id, reporter):
                return False
        if cand_state_dir is not None:
            shutil.rmtree(cand_state_dir, ignore_errors=True)
        return True

    def _update_inference_plugin(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        payload = job["payload"]
        job_id = str(job["id"])
        inst_id = str(payload["installation_id"])
        expected_revision = int(payload["expected_revision"])
        candidate_image_raw = str(payload.get("candidate_image") or "").strip()
        strategy = str(payload.get("cutover_strategy") or "blue_green")
        if strategy not in {"blue_green", "drain_and_replace"}:
            raise DeployerRunnerError(
                f"不支持的升级切换策略：{strategy}", rolled_back=True
            )
        defer_when_busy = bool(payload.get("defer_when_busy", True))

        if self.api_client is None or not hasattr(self.api_client, "plugins"):
            raise DeployerRunnerError(
                "未配置平台 API 客户端，无法执行受管更新", rolled_back=True
            )

        normalized, old_state_dir, old_receipt = self._require_owned_state(inst_id)
        is_ssh = old_receipt.get("delivery_mode") == "ssh" or bool(
            payload.get("is_ssh_managed")
        )
        exec_mode = str(
            old_receipt.get("execution_mode")
            or payload.get("runtime_mode")
            or "container"
        )
        if exec_mode not in {"container", "uv_venv"}:
            raise DeployerRunnerError(
                f"外部或非受管模式 {exec_mode!r} 不支持平台代为升级", rolled_back=True
            )

        if (
            exec_mode == "uv_venv"
            and not old_receipt.get("source_tree_sha256")
            and payload.get("migrate_legacy") is not True
        ):
            raise DeployerRunnerError("存量实例需显式授权迁移", rolled_back=True)
        current_resp = self.api_client.plugins.get(normalized)
        if current_resp.installation.revision != expected_revision:
            raise DeployerRunnerError(
                f"实例修订已变更（期望 revision={expected_revision}，实际 {current_resp.installation.revision}），请刷新后重试",
                rolled_back=True,
            )

        if (
            exec_mode == "uv_venv"
            and current_resp.installation.manifest.weight_plan is not None
            and not payload.get("candidate_installation_id")
        ):
            raise DeployerRunnerError("候选权重授权缺少安装 ID", rolled_back=True)
        if is_ssh:
            return self._update_ssh_managed_plugin(
                job=job,
                job_id=job_id,
                normalized=normalized,
                old_state_dir=old_state_dir,
                old_receipt=old_receipt,
                current_resp=current_resp,
                runtime_mode="uv_venv" if exec_mode == "uv_venv" else "container",
                candidate_image_raw=candidate_image_raw,
                strategy=strategy,
                defer_when_busy=defer_when_busy,
                reporter=reporter,
            )
        if exec_mode == "uv_venv":
            return self._update_local_uv_plugin(
                job=job,
                job_id=job_id,
                normalized=normalized,
                old_state_dir=old_state_dir,
                old_receipt=old_receipt,
                current_resp=current_resp,
                strategy=strategy,
                defer_when_busy=defer_when_busy,
                reporter=reporter,
            )
        return self._update_local_container_plugin(
            job=job,
            job_id=job_id,
            normalized=normalized,
            old_state_dir=old_state_dir,
            old_receipt=old_receipt,
            current_resp=current_resp,
            candidate_image_raw=candidate_image_raw,
            strategy=strategy,
            defer_when_busy=defer_when_busy,
            reporter=reporter,
        )

    def _update_local_container_plugin(
        self,
        *,
        job: dict[str, Any],
        job_id: str,
        normalized: str,
        old_state_dir: Path,
        old_receipt: dict[str, Any],
        current_resp: Any,
        candidate_image_raw: str,
        strategy: str,
        defer_when_busy: bool,
        reporter: _JobProgressReporter,
    ) -> dict[str, Any]:
        from yoao.plugin_artifact_cache import TargetMachineSpec
        from yoao.plugin_deployment import (
            LocalPluginConfig,
            LocalPluginDeploymentInput,
            resolve_local_plugin_config,
        )

        payload = job["payload"]
        identity = _CatalogIdentity(payload, "container", update=True)
        if not candidate_image_raw:
            raise DeployerRunnerError("容器更新缺少候选镜像引用", rolled_back=True)
        raw_cfg = old_receipt.get("config")
        if not isinstance(raw_cfg, Mapping):
            raise DeployerRunnerError("原容器收据缺少锁定配置 config", rolled_back=True)
        orig_cfg = LocalPluginConfig.model_validate(raw_cfg)
        if identity.expected:
            self._check_local_gpu(orig_cfg.gpu_resource_id, orig_cfg.physical_gpu_uuid)
        target_device = (
            str(orig_cfg.manifest.resource.device).lower()
            if orig_cfg.manifest.resource.device
            else ("cuda" if orig_cfg.physical_gpu_uuid else "cpu")
        )
        identity.check_target(
            TargetMachineSpec(
                self.host_os,
                self.host_arch,
                target_device,
                self.python_version,
                "container",
            )
        )
        pinned_candidate = self.resolve_image_reference(
            candidate_image_raw,
            reporter=reporter,
            target_device=target_device,
        )
        current_artifact = str(
            orig_cfg.manifest.artifact
            or current_resp.installation.manifest.artifact
            or ""
        )
        if pinned_candidate == current_artifact:
            inspected_meta, _ = self._inspect_local_plugin_image(
                pinned_candidate,
                identity,
                reporter,
                previous=current_resp.installation.manifest,
            )
            if identity.expected.get("catalog_id") and (
                old_receipt["launch"]["image_id"] != inspected_meta["image_id"]
                or current_resp.installation.manifest.artifact != current_artifact
                or current_resp.installation.manifest.version
                != inspected_meta["manifest"].version
            ):
                raise DeployerRunnerError(
                    "当前安装与候选镜像身份不一致", rolled_back=True
                )
            msg = "目标候选镜像摘要与当前运行实例完全一致，无需重复传输或重装。"
            reporter.event("complete", msg)
            return {
                "outcome": "no_change",
                "status": "no_change",
                "skipped_no_change": True,
                "installation_id": normalized,
                "previous_installation_id": normalized,
                "candidate_installation_id": None,
                "active_installation_id": normalized,
                "artifact": current_artifact,
                "message": msg,
            }

        reporter.event(
            "validating",
            f"正在检查实例 {normalized} 在途推理任务与切换策略（{strategy}）",
        )
        inflight = self._check_installation_in_flight(normalized)
        in_flight_jobs = int(inflight.get("in_flight_jobs") or 0)
        if in_flight_jobs > 0 and defer_when_busy:
            msg = f"检测到 {in_flight_jobs} 个在途推理任务，已顺延至空闲窗口执行升级，原实例保持运行。"
            reporter.event("complete", msg)
            return {
                "outcome": "deferred_busy",
                "status": "deferred_busy",
                "installation_id": normalized,
                "previous_installation_id": normalized,
                "candidate_installation_id": None,
                "active_installation_id": normalized,
                "in_flight_jobs": in_flight_jobs,
                "message": msg,
            }

        if orig_cfg.manifest.resource.device == "cuda" or orig_cfg.physical_gpu_uuid:
            strategy = "drain_and_replace"
        if strategy == "drain_and_replace" and not bool(
            payload.get("confirm_interruption")
        ):
            raise DeployerRunnerError(
                "单卡或同端口排空替换需要明确确认停服窗口（confirm_interruption=true）",
                rolled_back=True,
            )

        cand_port = orig_cfg.host_port
        requested_port = payload.get("candidate_host_port")
        occupied = set(self._current_occupied_ports()) | {orig_cfg.host_port}
        if (
            isinstance(requested_port, int)
            and requested_port in self.allowed_ports
            and requested_port not in occupied
        ):
            cand_port = requested_port
        else:
            free_ports = [p for p in self.allowed_ports if p not in occupied]
            if free_ports:
                cand_port = free_ports[0]
            elif strategy == "blue_green":
                raise DeployerRunnerError(
                    "节点无空闲白名单端口可用于双实例零中断切换，请释放空闲端口或确认中断切换",
                    rolled_back=True,
                )

        inspected_meta, cache_hit = self._inspect_local_plugin_image(
            pinned_candidate,
            identity,
            reporter,
            previous=current_resp.installation.manifest,
        )
        runtime = self._runtime()
        cand_spec = LocalPluginDeploymentInput(
            name=orig_cfg.name,
            url=f"http://{self.endpoint_host}:{cand_port}",
            manifest=inspected_meta["manifest"],
            gpu_resource_id=orig_cfg.gpu_resource_id,
            physical_gpu_uuid=orig_cfg.physical_gpu_uuid,
            network=orig_cfg.network,
            host_port=cand_port,
            container_port=orig_cfg.container_port,
            cpus=orig_cfg.cpus,
            gpu_verify_keyring=dict(orig_cfg.gpu_verify_keyring),
            image_hosts=list(orig_cfg.image_hosts),
        )
        resolved = resolve_local_plugin_config(cand_spec, runtime=runtime)
        if (
            resolved.config.manifest.resource.device
            != orig_cfg.manifest.resource.device
        ):
            raise DeployerRunnerError(
                f"候选镜像设备类型 ({resolved.config.manifest.resource.device}) 与原实例 ({orig_cfg.manifest.resource.device}) 不一致",
                rolled_back=True,
            )

        self._write_update_job_ledger(
            job_id,
            {
                "previous_installation_id": normalized,
                "candidate_artifact": pinned_candidate,
                "strategy": strategy,
                "delivery_mode": "local",
                "execution_mode": "container",
                "cutover_phase": "pre_cutover",
            },
        )

        old_deployment = self._make_deployment(old_state_dir)
        prev_expected_rev = current_resp.installation.revision
        old_drained = False
        if strategy == "drain_and_replace":
            reporter.event(
                "stopping",
                "单卡/同端口替换：正在按 disable -> quiesce -> 核实退出 顺序排空并停止原实例",
            )
            self._write_update_job_ledger(
                job_id, {"cutover_phase": "draining_previous"}
            )
            stopped = old_deployment.disable(expected_revision=prev_expected_rev)
            prev_expected_rev = stopped.installation.revision
            self._verify_local_container_exited(old_state_dir, normalized)
            old_drained = True

        cand_state_dir = _safe_private_dir(
            self.state_root / f"inst-{uuid.uuid4().hex[:12]}"
        )
        cand_deployment = self._make_deployment(cand_state_dir)
        cand_id: str | None = None
        cand_activated = False
        try:
            reporter.event("preparing", "正在为候选制品创建全新安装身份并复制授权数据")
            old_data_dir = old_state_dir / "data"
            cand_data_dir = _safe_private_dir(cand_state_dir / "data")
            if old_data_dir.is_dir():
                for entry in old_data_dir.iterdir():
                    if entry.name in {"token", "gpu-keyring.json"}:
                        continue
                    dest = cand_data_dir / entry.name
                    if entry.is_dir() and not entry.is_symlink():
                        shutil.copytree(entry, dest, dirs_exist_ok=True)
                    elif entry.is_file() and not entry.is_symlink():
                        shutil.copy2(entry, dest)

            prepared = cand_deployment.prepare(resolved.config, update_job_id=job_id)
            cand_id = str(prepared.installation.installation_id)
            if cand_id == normalized:
                raise DeployerRunnerError("候选实例禁止复用原 installation_id")
            self._write_update_job_ledger(
                job_id,
                {
                    "candidate_installation_id": cand_id,
                    "candidate_state_dir": str(cand_state_dir),
                    "cutover_phase": "candidate_prepared",
                },
            )

            ran_prepare_assets = False
            if inspected_meta.get("prepare_assets_command"):
                cand_deployment.prepare_assets()
                ran_prepare_assets = True

            if (
                resolved.config.manifest.resource.device == "cuda"
                and inspected_meta.get("qualification_command")
            ):
                reporter.event(
                    "qualifying", "正在对候选镜像执行离线 GPU 生命周期资格校验"
                )
                if callable(getattr(cand_deployment, "qualify", None)):
                    cand_deployment.qualify()
                    try:
                        activated = cand_deployment.install(qualify=False)
                    except Exception as q_exc:
                        if "gpu_arbiter_not_ready" in str(q_exc):
                            self._probe_registry_health_once(cand_id)
                            activated = cand_deployment.install(qualify=False)
                        else:
                            raise
                else:
                    activated = cand_deployment.install(qualify=True)
            else:
                reporter.event("activating", "正在启动候选容器实例并登记启动收据")
                try:
                    activated = cand_deployment.install(qualify=False)
                except Exception as a_exc:
                    if (
                        resolved.config.manifest.resource.device == "cuda"
                        and "gpu_arbiter_not_ready" in str(a_exc)
                    ):
                        self._probe_registry_health_once(cand_id)
                        activated = cand_deployment.install(qualify=False)
                    else:
                        raise
            cand_activated = True
            cand_inst = activated.installation

            auto_approved = False
            same_asset_manifest = bool(
                cand_inst.manifest.asset_manifest_sha256
                and orig_cfg.manifest.asset_manifest_sha256
                and cand_inst.manifest.asset_manifest_sha256
                == orig_cfg.manifest.asset_manifest_sha256
            )
            if cand_inst.manifest.asset_manifest_sha256 and (
                same_asset_manifest
                or (
                    bool(payload.get("auto_approve_official_assets"))
                    and payload.get("catalog_verified_official") is True
                    and (
                        not orig_cfg.manifest.asset_manifest_sha256
                        or bool(payload.get("confirm_permission_expansion"))
                    )
                )
            ):
                auto_approved = self._auto_approve_official_assets(
                    cand_deployment, cand_state_dir, cand_inst, reporter
                )
            self._ingest_container_manifest_weights_into_cache(
                cand_state_dir,
                installation_id=cand_id,
                payload=payload,
                reporter=reporter,
            )
            self._verify_activated_instance_readiness(
                state_dir=cand_state_dir,
                inst=cand_inst,
                pinned_image=pinned_candidate,
                expected_device=resolved.config.manifest.resource.device,
                gpu_resource_id=orig_cfg.gpu_resource_id,
                physical_gpu_uuid=orig_cfg.physical_gpu_uuid,
                host_port=cand_port,
                ran_prepare_assets=ran_prepare_assets,
                auto_approved_assets=auto_approved,
            )

            reporter.event(
                "qualifying",
                f"正在对候选实例 {cand_id} 执行独立探活与固定样本真实推理校验",
            )
            self._write_update_job_ledger(
                job_id,
                {
                    "cutover_phase": "smoke_testing",
                    "previous_expected_revision": prev_expected_rev,
                },
            )
            smoke_res = self._run_fixed_sample_smoke(
                cand_id, previous_installation_id=normalized
            )
        except Exception as exc:
            reporter.event(
                "stopping",
                f"候选版本校验或切流前失败（{exc}），正在清理候选实例并回滚复测原版本",
                kind="error",
            )
            cleaned = self._cleanup_failed_candidate_local_container(
                cand_deployment,
                cand_id,
                cand_state_dir,
                cand_activated=cand_activated,
                reporter=reporter,
            )
            return self._recover_or_halt_local_container_after_failure(
                job_id=job_id,
                normalized=normalized,
                cand_id=cand_id,
                old_deployment=old_deployment,
                old_drained=old_drained,
                candidate_cleaned=cleaned,
                strategy=strategy,
                update_exc=exc,
            )

        reporter.event(
            "activating", "候选实例固定样本推理通过，正在原子切换路由与项目绑定"
        )
        cutover_res, cutover_err = self._perform_cutover_with_reconciliation(
            job_id=job_id,
            previous_installation_id=normalized,
            candidate_installation_id=cand_id,
            previous_expected_revision=prev_expected_rev,
            candidate_expected_revision=cand_inst.revision,
            previous_state_dir=old_state_dir,
            candidate_state_dir=cand_state_dir,
            strategy=strategy,
            delivery_mode="local",
            execution_mode="container",
            retire_previous_when_quiescent=old_drained,
            reporter=reporter,
        )
        if cutover_res is None:
            assert cutover_err is not None
            reporter.event(
                "stopping",
                f"切流未提交（{cutover_err}），正在清理未引用候选实例并回滚复测原版本",
                kind="error",
            )
            cleaned = self._cleanup_failed_candidate_local_container(
                cand_deployment,
                cand_id,
                cand_state_dir,
                cand_activated=cand_activated,
                reporter=reporter,
            )
            return self._recover_or_halt_local_container_after_failure(
                job_id=job_id,
                normalized=normalized,
                cand_id=cand_id,
                old_deployment=old_deployment,
                old_drained=old_drained,
                candidate_cleaned=cleaned,
                strategy=strategy,
                update_exc=cutover_err,
            )

        previous_retired = bool(cutover_res.get("previous_retired"))
        if strategy == "blue_green" and previous_retired:
            self._finish_blue_green_retirement(
                normalized, old_state_dir, "container", cutover_res["previous_revision"]
            )
        elif strategy == "blue_green":
            try:
                idle_check = self._check_installation_in_flight(normalized)
                if (
                    idle_check.get("idle") is True
                    and idle_check.get("in_flight_jobs") == 0
                ):
                    old_deployment.uninstall()
                    self.artifact_cache.release_owner_refs(f"installation:{normalized}")
                    shutil.rmtree(old_state_dir, ignore_errors=True)
                    previous_retired = True
            except Exception as cleanup_exc:
                reporter.log(
                    f"旧实例仍有在途任务或暂未立即退役，保留旧版本服务完旧任务：{cleanup_exc}",
                    stream="system",
                )
        elif previous_retired:
            self.artifact_cache.release_owner_refs(f"installation:{normalized}")
            shutil.rmtree(old_state_dir, ignore_errors=True)

        msg = "候选版本已通过独立探活与固定样本真实推理，已完成单次路由与项目切换。"
        return {
            "outcome": "succeeded",
            "status": "succeeded",
            "installation_id": cand_id,
            "previous_installation_id": normalized,
            "candidate_installation_id": cand_id,
            "active_installation_id": cand_id,
            "artifact": pinned_candidate,
            "cutover_strategy": strategy,
            "routing_switches": 1,
            "image_cache_hit": cache_hit,
            "smoke_test": smoke_res,
            "migrated_project_ids": cutover_res.get("migrated_project_ids") or [],
            "previous_retired": previous_retired,
            "message": msg,
        }

    def _recover_or_halt_local_container_after_failure(
        self,
        *,
        job_id: str,
        normalized: str,
        cand_id: str | None,
        old_deployment: Any,
        old_drained: bool,
        candidate_cleaned: bool,
        strategy: str,
        update_exc: Exception,
    ) -> dict[str, Any]:
        rollback_err: str | None = None
        recovered = False
        try:
            if old_drained:
                old_deployment.restart()
            self._run_fixed_sample_smoke(normalized)
            recovered = True
        except Exception as rb_exc:
            rollback_err = str(rb_exc)
            recovered = False

        return self._finalize_rollback_or_halt(
            job_id=job_id,
            normalized=normalized,
            cand_id=cand_id,
            strategy=strategy,
            update_exc=update_exc,
            recovered=recovered,
            rollback_err=rollback_err,
            mode_label="",
            extra_result=None if candidate_cleaned else {"requires_inspection": True},
        )

    def _update_local_uv_plugin(
        self,
        *,
        job: dict[str, Any],
        job_id: str,
        normalized: str,
        old_state_dir: Path,
        old_receipt: dict[str, Any],
        current_resp: Any,
        strategy: str,
        defer_when_busy: bool,
        reporter: _JobProgressReporter,
    ) -> dict[str, Any]:
        from yoao._plugin_uv import prepare_uv_package_weights, spawn_uv_plugin_process
        from yoao.plugin_artifact_cache import ArtifactCacheError, TargetMachineSpec
        from yoao.contracts.inference.plugin import (
            PluginActivateRequest,
            PluginResourceBinding,
            PreparePluginInstallation,
        )

        payload = job["payload"]
        binding = PluginResourceBinding.model_validate(old_receipt["resource"])
        previous = current_resp.installation.manifest
        local_uv_target = TargetMachineSpec(
            os=self.host_os,
            arch=self.host_arch,
            device="cuda" if binding.physical_gpu_uuid else previous.resource.device,
            execution_mode="uv_venv",
        )
        identity = _CatalogIdentity(
            payload, "uv_venv", update=True, allowed_git_hosts=self.allowed_git_hosts
        )
        self._check_local_gpu(binding.gpu_resource_id, binding.physical_gpu_uuid)
        identity.check_target(local_uv_target)
        inflight = self._check_installation_in_flight(normalized)
        in_flight_jobs = int(inflight.get("in_flight_jobs") or 0)
        if in_flight_jobs > 0 and defer_when_busy:
            msg = f"检测到 {in_flight_jobs} 个在途推理任务，已顺延 uv 实例升级。"
            reporter.event("complete", msg)
            return {
                **_uv_result(old_receipt),
                "outcome": "deferred_busy",
                "status": "deferred_busy",
                "installation_id": normalized,
                "previous_installation_id": normalized,
                "candidate_installation_id": None,
                "active_installation_id": normalized,
                "in_flight_jobs": in_flight_jobs,
                "message": msg,
            }

        cand_state_dir = _safe_private_dir(
            self.state_root / f"uv-{uuid.uuid4().hex[:12]}"
        )
        try:
            validated, source = self._stage_local_uv_source(
                identity, cand_state_dir, local_uv_target, reporter, previous=previous
            )
            self._verify_installed_uv(old_state_dir, old_receipt, previous)
            if _same_uv_snapshot(source, old_receipt):
                msg = "候选源码快照与当前安装一致，跳过重复创建环境。"
                reporter.event("complete", msg)
                shutil.rmtree(cand_state_dir)
                return {
                    "outcome": "no_change",
                    "status": "no_change",
                    "skipped_no_change": True,
                    "installation_id": normalized,
                    "previous_installation_id": normalized,
                    "candidate_installation_id": None,
                    "active_installation_id": normalized,
                    **_uv_result(old_receipt),
                    "message": msg,
                }
            if (
                binding.physical_gpu_uuid
                or validated.manifest.resource.device == "cuda"
            ):
                strategy = "drain_and_replace"
            if (
                strategy == "drain_and_replace"
                and payload.get("confirm_interruption") is not True
            ):
                raise DeployerRunnerError(
                    "单卡或同端口 uv 排空替换需要明确确认停服窗口（confirm_interruption=true）",
                    rolled_back=True,
                )
            old_port = int(old_receipt["host_port"])
            requested_port = payload.get("candidate_host_port")
            occupied = set(self._current_occupied_ports()) | {old_port}
            free_ports = [p for p in self.allowed_ports if p not in occupied]
            if requested_port in free_ports:
                cand_port = requested_port
            elif free_ports:
                cand_port = free_ports[0]
            elif strategy == "blue_green":
                raise DeployerRunnerError(
                    "节点无空闲白名单端口可用于 uv 双实例切换", rolled_back=True
                )
            else:
                cand_port = old_port
            cand_uuid = (
                uuid.UUID(payload["candidate_installation_id"])
                if payload.get("candidate_installation_id")
                else uuid.uuid4()
            )
            if str(cand_uuid) == normalized:
                raise DeployerRunnerError(
                    "候选实例不能复用当前安装 ID", rolled_back=True
                )
            reporter.event("preparing", "正在构建候选独立 uv 虚拟环境")
            rebuilt = _ensure_local_uv_environment(cand_state_dir, source)
            _verify_local_uv_snapshot(cand_state_dir, source)
            if strategy == "drain_and_replace":
                self._verify_installed_uv(old_state_dir, old_receipt, previous)
        except Exception as exc:
            shutil.rmtree(cand_state_dir, ignore_errors=True)
            raise DeployerRunnerError(str(exc), rolled_back=True) from None

        cand_venv_dir = Path(source["venv_path"])
        old_drained = False
        cand_id: str | None = None
        cand_activated = False
        cand_receipt: dict[str, Any] | None = None
        uv_prev_rev = current_resp.installation.revision

        def rollback(update_exc: Exception) -> Any:
            cleaned = self._cleanup_failed_candidate_local_uv(
                cand_id,
                cand_state_dir,
                cand_receipt,
                cand_activated=cand_activated,
                reporter=reporter,
            )
            rollback_err = None
            try:
                if old_drained:
                    self._start_uv_inference(
                        normalized, old_state_dir, old_receipt, reporter
                    )
                self._run_fixed_sample_smoke(normalized)
            except Exception as exc:
                rollback_err = str(exc)
            return self._finalize_rollback_or_halt(
                job_id=job_id,
                normalized=normalized,
                cand_id=cand_id,
                strategy=strategy,
                update_exc=update_exc,
                recovered=rollback_err is None,
                rollback_err=rollback_err,
                mode_label="uv ",
                extra_result=None if cleaned else {"requires_inspection": True},
            )

        try:
            self._write_update_job_ledger(
                job_id,
                {
                    "previous_installation_id": normalized,
                    "strategy": strategy,
                    "delivery_mode": "local",
                    "execution_mode": "uv_venv",
                    "cutover_phase": "pre_cutover",
                },
            )
            if strategy == "drain_and_replace":
                reporter.event("stopping", "正在排空原实例并核实受管进程组已退出")
                self._write_update_job_ledger(
                    job_id, {"cutover_phase": "draining_previous"}
                )
                stopped = self._stop_uv_inference(
                    normalized,
                    old_state_dir,
                    old_receipt,
                    reporter,
                    retire=False,
                    expected_revision=uv_prev_rev,
                )
                uv_prev_rev = stopped["revision"]
                old_drained = True
                self._verify_local_uv_exited(normalized, old_receipt)

            auth_token = secrets.token_urlsafe(48)
            endpoint_url = f"http://{self.endpoint_host}:{cand_port}"
            reg_name = str(
                old_receipt.get("name")
                or validated.manifest.display_name
                or validated.manifest.plugin_id
            )
            prepared = self.api_client.plugins.prepare(
                PreparePluginInstallation(
                    installation_id=cand_uuid,
                    name=reg_name,
                    url=endpoint_url,
                    auth_token=auth_token,
                    manifest=validated.manifest,
                    resource=binding,
                    update_job_id=job_id,
                )
            )
            cand_id = str(prepared.installation.installation_id)
            self._write_update_job_ledger(
                job_id,
                {
                    "candidate_installation_id": cand_id,
                    "candidate_state_dir": str(cand_state_dir),
                    "cutover_phase": "candidate_prepared",
                },
            )
            if validated.weights:
                reporter.event(
                    "preparing",
                    f"正在从共享引用计数缓存准备并核验 {len(validated.weights)} 个候选权重文件",
                )
                try:
                    materialized_weights = prepare_uv_package_weights(
                        validated,
                        state_dir=cand_state_dir,
                        owner_ref=f"installation:{cand_id}",
                        cache=self.artifact_cache,
                        offline=source["offline"],
                        caller_auth_scopes=list(
                            payload.get("caller_auth_scopes") or ("public",)
                        ),
                        accepted_licenses=list(payload.get("accepted_licenses") or ()),
                    )
                except ArtifactCacheError as exc:
                    raise DeployerRunnerError(str(exc), rolled_back=True) from None
                reused_cnt = sum(1 for w in materialized_weights if w.cache_hit)
                reporter.log(
                    f"候选权重准备完成（总数={len(materialized_weights)}, 复用缓存={reused_cnt}）",
                    stream="stdout",
                    phase="preparing",
                )
            spawned_receipt, spawned_boot_id = spawn_uv_plugin_process(
                installation_id=prepared.installation.installation_id,
                registry_id=prepared.registry_id,
                package_dir=validated.package_dir,
                venv_dir=cand_venv_dir,
                state_dir=cand_state_dir,
                entrypoint=validated.manifest.entrypoint or [],
                lockfile_path=validated.lockfile_path,
                lockfile_sha256=validated.lockfile_sha256,
                entrypoint_sha256=validated.entrypoint_sha256,
                host_port=cand_port,
                auth_token=auth_token,
                resource=binding,
                gpu_verify_keyring=(
                    self.gpu_verify_keyring if binding.physical_gpu_uuid else None
                ),
                launch_generation=1,
                plugin_id=validated.manifest.plugin_id,
                plugin_version=validated.manifest.version,
                manifest=validated.manifest,
            )
            cand_receipt = {
                "version": 1,
                "execution_mode": "uv_venv",
                "api_origin": self.api_url.rstrip("/"),
                "installation_id": cand_id,
                "registry_id": str(prepared.registry_id),
                "name": reg_name,
                "token": auth_token,
                "phase": "launching",
                "launch_generation": spawned_receipt.launch_generation,
                **source,
                "host_port": cand_port,
                "resource": binding.model_dump(mode="json"),
                "launch": spawned_receipt.model_dump(mode="json"),
                "host_boot_id": spawned_boot_id,
            }
            self._save_uv_receipt(cand_state_dir, cand_receipt)
            expected_dev = validated.manifest.resource.device
            self._wait_local_http_ready(
                cand_port,
                pid=spawned_receipt.pid,
                start_ticks=spawned_receipt.start_ticks,
                expected_device=expected_dev,
                physical_gpu_uuid=binding.physical_gpu_uuid,
            )
            if self._endpoint_prober is not None:
                h_doc, s_doc = self._endpoint_prober(cand_port, auth_token)
                self._validate_uv_health_device(
                    h_doc,
                    s_doc,
                    expected_device=expected_dev,
                    physical_gpu_uuid=binding.physical_gpu_uuid,
                )
            activated_uv = self.api_client.plugins.activate(
                cand_id,
                PluginActivateRequest(
                    expected_revision=prepared.installation.revision,
                    process_receipt=spawned_receipt,
                ),
            )
            cand_activated = True
            cand_receipt["phase"] = "active"
            self._save_uv_receipt(cand_state_dir, cand_receipt)
            if validated.manifest.weight_plan is not None:
                self._prepare_weights(
                    job,
                    activated_uv.installation,
                    reporter,
                    state_dir=cand_state_dir,
                    offline=source["offline"],
                )

            reporter.event(
                "qualifying", f"正在对候选 uv 实例 {cand_id} 执行探活与固定样本真实推理"
            )
            self._write_update_job_ledger(
                job_id,
                {
                    "cutover_phase": "smoke_testing",
                    "previous_expected_revision": uv_prev_rev,
                },
            )
            smoke_res = self._run_fixed_sample_smoke(
                cand_id, previous_installation_id=normalized
            )
            _verify_local_uv_snapshot(cand_state_dir, source)
        except Exception as exc:
            return rollback(exc)

        reporter.event("activating", "候选 uv 实例校验通过，正在单次切换路由与项目绑定")
        uv_cand_rev = (
            int(activated_uv.installation.revision)
            if getattr(activated_uv, "installation", None) is not None
            else None
        )
        cutover_res, cutover_err = self._perform_cutover_with_reconciliation(
            job_id=job_id,
            previous_installation_id=normalized,
            candidate_installation_id=cand_id,
            previous_expected_revision=uv_prev_rev,
            candidate_expected_revision=uv_cand_rev,
            previous_state_dir=old_state_dir,
            candidate_state_dir=cand_state_dir,
            strategy=strategy,
            delivery_mode="local",
            execution_mode="uv_venv",
            retire_previous_when_quiescent=old_drained,
            reporter=reporter,
        )
        if cutover_res is None:
            assert cutover_err is not None
            return rollback(cutover_err)

        previous_retired = bool(cutover_res.get("previous_retired"))
        if strategy == "blue_green":
            try:
                idle_check = self._check_installation_in_flight(normalized)
                if (
                    idle_check.get("idle") is True
                    and idle_check.get("in_flight_jobs") == 0
                ):
                    self._stop_uv_inference(
                        normalized, old_state_dir, old_receipt, reporter, retire=True
                    )
                    shutil.rmtree(old_state_dir, ignore_errors=True)
                    previous_retired = True
            except Exception:
                pass
        elif previous_retired:
            self.artifact_cache.release_owner_refs(f"installation:{normalized}")
            shutil.rmtree(old_state_dir, ignore_errors=True)

        return {
            "outcome": "succeeded",
            "status": "succeeded",
            "installation_id": cand_id,
            "previous_installation_id": normalized,
            "candidate_installation_id": cand_id,
            "active_installation_id": cand_id,
            "execution_mode": "uv_venv",
            **_uv_result(source),
            "rebuilt_venv": rebuilt,
            "cutover_strategy": strategy,
            "routing_switches": 1,
            "smoke_test": smoke_res,
            "migrated_project_ids": cutover_res.get("migrated_project_ids") or [],
            "previous_retired": previous_retired,
            "message": "候选独立 uv 版本已通过探活与固定样本真实推理，并完成切换。",
        }

    def _carry_forward_ssh_candidate_asset_approval(
        self,
        *,
        previous_installation_id: str,
        candidate_installation_id: str,
        candidate_resp: Any,
        pinned_image: str | None,
        container_id: str,
        image_id: str,
        reporter: _JobProgressReporter,
    ) -> bool:
        """Carry forward an already-approved identical asset manifest onto an SSH update candidate."""
        get_approval = getattr(self.api_client.plugins, "asset_approval", None)
        set_approval = getattr(self.api_client.plugins, "set_asset_approval", None)
        if not callable(get_approval) or not callable(set_approval):
            return False
        if not container_id or not image_id or not pinned_image:
            return False
        cand_inst = getattr(candidate_resp, "installation", None)
        if cand_inst is None:
            return False
        cand_manifest = cand_inst.manifest
        expected_sha = getattr(cand_manifest, "asset_manifest_sha256", None)
        if not expected_sha:
            return False
        try:
            prev_state = get_approval(previous_installation_id)
        except Exception:
            return False
        decision = getattr(prev_state, "decision", None)
        if decision is None:
            return False
        prev_desc = decision.descriptor
        if prev_desc.asset_manifest_sha256 != expected_sha:
            return False
        cand_model_ids = {m.id for m in (cand_manifest.models or ())}
        if not all(sel.model_id in cand_model_ids for sel in prev_desc.selections):
            return False
        if not all(key.model_id in cand_model_ids for key in decision.approved):
            return False
        from yoao.contracts.inference.plugin_assets import (
            PluginAssetApprovalUpdate,
            PluginAssetDescriptor,
        )

        cand_desc = PluginAssetDescriptor(
            schema_version=1,
            plugin_id=cand_manifest.plugin_id,
            plugin_version=cand_manifest.version,
            artifact=pinned_image,
            asset_manifest_sha256=expected_sha,
            selections=list(prev_desc.selections),
        )
        update = PluginAssetApprovalUpdate(
            expected_revision=0,
            expected_installation_revision=int(cand_inst.revision),
            descriptor=cand_desc,
            descriptor_sha256=cand_desc.sha256(),
            approved=list(decision.approved),
            inventory=list(decision.inventory),
            container_id=container_id,
            image_id=image_id,
        )
        set_approval(candidate_installation_id, update)
        reporter.log(
            f"已沿用原实例已批准的同摘要权重清单（sha256={expected_sha[:12]}...，{len(decision.approved)} 项模型组合）到 SSH 候选容器。",
            stream="stdout",
            phase="activating",
        )
        return True

    def _update_ssh_managed_plugin(
        self,
        *,
        job: dict[str, Any],
        job_id: str,
        normalized: str,
        old_state_dir: Path,
        old_receipt: dict[str, Any],
        current_resp: Any,
        runtime_mode: Literal["container", "uv_venv"],
        candidate_image_raw: str,
        strategy: str,
        defer_when_busy: bool,
        reporter: _JobProgressReporter,
    ) -> dict[str, Any]:

        payload = job["payload"]
        ssh_target = (
            dict(old_receipt["ssh_target"])
            if isinstance(old_receipt.get("ssh_target"), Mapping)
            else {}
        )
        remote_node_id = str(
            payload.get("remote_node_id") or ssh_target.get("remote_node_id") or ""
        ).strip()
        if not remote_node_id:
            raise DeployerRunnerError(
                "SSH 远端受管实例更新必须绑定已配对远端节点 remote_node_id",
                rolled_back=True,
            )
        ssh_host = str(
            ssh_target.get("ssh_host") or payload.get("ssh_host") or ""
        ).strip()
        ssh_port = int(ssh_target.get("ssh_port") or payload.get("ssh_port") or 22)
        ssh_username = str(
            ssh_target.get("ssh_username") or payload.get("ssh_username") or ""
        ).strip()
        fingerprint = str(
            payload.get("expected_host_key_fingerprint")
            or ssh_target.get("expected_host_key_fingerprint")
            or ""
        ).strip()
        auth_method: Literal["password", "private_key"] = (
            "password"
            if (payload.get("auth_method") or ssh_target.get("auth_method"))
            == "password"
            else "private_key"
        )
        if not ssh_host or not ssh_username or not fingerprint:
            raise DeployerRunnerError(
                "SSH 受管实例缺少固定的远端主机指纹与连接事实", rolled_back=True
            )

        identity = (
            None
            if payload.get("catalog_expected_identities") is not None
            else _CatalogIdentity(
                payload,
                runtime_mode,
                update=True,
                allowed_git_hosts=self.allowed_git_hosts,
            )
        )
        pinned_image: str | None = None
        registry_host: str | None = None
        if runtime_mode == "container" and identity is not None:
            if not candidate_image_raw:
                raise DeployerRunnerError(
                    "远端容器升级缺少候选镜像摘要", rolled_back=True
                )
            if "@sha256:" in candidate_image_raw:
                pinned_image = self.resolve_image_reference(
                    candidate_image_raw, reporter=reporter
                )
                first_part = pinned_image.split("@", 1)[0]
            else:
                try:
                    from app.services.plugin_image_resolver import (
                        ImageResolveError,
                        parse_oci_image_reference,
                    )

                    parsed_ref = parse_oci_image_reference(
                        candidate_image_raw,
                        allowed_image_hosts=self.allowed_image_hosts,
                    )
                    registry_host = parsed_ref.registry_host
                except ImageResolveError as exc:
                    raise DeployerRunnerError(str(exc), rolled_back=True) from None
                first_part = candidate_image_raw.split("@", 1)[0]
            if registry_host is None and "/" in first_part:
                cand_host = first_part.split("/", 1)[0]
                if "." in cand_host or ":" in cand_host or cand_host == "localhost":
                    registry_host = cand_host

        inflight = self._check_installation_in_flight(normalized)
        in_flight_jobs = int(inflight.get("in_flight_jobs") or 0)
        if in_flight_jobs > 0 and defer_when_busy:
            msg = f"检测到 {in_flight_jobs} 个在途任务，已顺延远端实例升级。"
            reporter.event("complete", msg)
            return {
                **_uv_result(old_receipt),
                "outcome": "deferred_busy",
                "status": "deferred_busy",
                "installation_id": normalized,
                "previous_installation_id": normalized,
                "candidate_installation_id": None,
                "active_installation_id": normalized,
                "in_flight_jobs": in_flight_jobs,
                "message": msg,
            }

        cred = self._fetch_paired_node_credential(job_id, remote_node_id)
        try:
            client = self._open_pinned_ssh_client(
                host=ssh_host,
                port=ssh_port,
                username=ssh_username,
                expected_fingerprint=fingerprint,
                cred=cred,
                job_id=job_id,
                remote_node_id=remote_node_id,
            )
        except Exception as exc:
            raise DeployerRunnerError(str(exc), rolled_back=True) from None
        finally:
            cred.clear()

        ssh_target["remote_node_id"] = remote_node_id
        try:
            return self._execute_ssh_managed_plugin_update(
                client=client,
                job_id=job_id,
                normalized=normalized,
                old_state_dir=old_state_dir,
                old_receipt=old_receipt,
                current_resp=current_resp,
                runtime_mode=runtime_mode,
                strategy=strategy,
                ssh_target=ssh_target,
                ssh_host=ssh_host,
                ssh_port=ssh_port,
                ssh_username=ssh_username,
                fingerprint=fingerprint,
                auth_method=auth_method,
                pinned_image=pinned_image,
                candidate_image_raw=candidate_image_raw,
                identity=identity,
                registry_host=registry_host,
                payload=payload,
                reporter=reporter,
            )
        finally:
            client.close()

    def _execute_ssh_managed_plugin_update(
        self,
        *,
        client: Any,
        job_id: str,
        normalized: str,
        old_state_dir: Path,
        old_receipt: dict[str, Any],
        current_resp: Any,
        runtime_mode: Literal["container", "uv_venv"],
        strategy: str,
        ssh_target: dict[str, Any],
        ssh_host: str,
        ssh_port: int,
        ssh_username: str,
        fingerprint: str,
        auth_method: Literal["password", "private_key"],
        pinned_image: str | None,
        candidate_image_raw: str = "",
        identity: _CatalogIdentity | None,
        registry_host: str | None,
        payload: Mapping[str, Any],
        reporter: _JobProgressReporter,
    ) -> dict[str, Any]:
        import plugin_ssh_deployer
        from yoao.contracts.inference.plugin import (
            PluginActivateRequest,
            PluginLaunchReceipt,
            PluginProcessLaunchReceipt,
            PluginResourceBinding,
            PreparePluginInstallation,
        )

        binding = PluginResourceBinding.model_validate(old_receipt["resource"])
        if (
            binding.physical_gpu_uuid
            or current_resp.installation.manifest.resource.device == "cuda"
        ):
            strategy = "drain_and_replace"
        old_port = int(
            old_receipt.get("host_port") or ssh_target.get("host_port") or 18100
        )
        container_port = int(
            old_receipt.get("container_port")
            or ssh_target.get("container_port")
            or 8000
        )
        cpus = float(old_receipt.get("cpus") or 2.0)
        reg_name = str(
            old_receipt.get("name")
            or current_resp.installation.manifest.display_name
            or current_resp.installation.manifest.plugin_id
        )
        req_port = payload.get("candidate_host_port")
        cand_port = (
            int(req_port)
            if isinstance(req_port, int) and req_port != old_port
            else (old_port + 1 if old_port < 65535 else old_port - 1)
        )

        recorded_launch = (
            dict(old_receipt["launch"])
            if isinstance(old_receipt.get("launch"), Mapping)
            else {}
        )
        expected_cid = (
            str(recorded_launch["container_id"])
            if runtime_mode == "container" and recorded_launch.get("container_id")
            else None
        )
        expected_img_id = (
            str(recorded_launch.get("image_id") or old_receipt.get("verified_image_id"))
            if runtime_mode == "container"
            and (
                recorded_launch.get("image_id") or old_receipt.get("verified_image_id")
            )
            else None
        )
        expected_proc = (
            {
                **recorded_launch,
                "host_boot_id": old_receipt.get("host_boot_id"),
                "host_port": old_port,
            }
            if runtime_mode == "uv_venv" and recorded_launch.get("pid")
            else None
        )

        old_drained = False
        cand_id: str | None = None
        cand_state_dir: Path | None = None
        cand_launched = False
        cand_launch_info: dict[str, Any] = {}
        transfer_strategy: str | None = None
        ssh_bytes_transferred = 0
        source: dict[str, Any] = {}
        reservation_uuid = (
            uuid.UUID(payload["candidate_installation_id"])
            if runtime_mode == "uv_venv" and payload.get("candidate_installation_id")
            else uuid.uuid4()
        )
        if str(reservation_uuid) == normalized:
            raise DeployerRunnerError("候选实例不能复用当前安装 ID", rolled_back=True)
        try:
            plugin_ssh_deployer.verify_remote_instance_identity(
                client,
                installation_id=normalized,
                runtime_mode=runtime_mode,
                expected_container_id=expected_cid,
                expected_image_id=expected_img_id,
                expected_process=expected_proc,
            )

            local_expected_image_id = (
                self._inspect_local_cached_image_id(pinned_image)
                if runtime_mode == "container" and pinned_image
                else None
            )
            facts = plugin_ssh_deployer.inspect_remote_host(
                client,
                target_port=cand_port,
                image_ref=pinned_image,
                registry_host=registry_host,
                expected_image_id=local_expected_image_id,
            )
            remote_platform = {
                "host_os": facts.os_name,
                "host_arch": facts.normalized_arch,
                "python_version": facts.python_version,
            }
            ssh_target.update(remote_platform, last_verified_at=_utc_now_iso())
            old_receipt["ssh_target"] = ssh_target
            self._save_uv_receipt(old_state_dir, old_receipt)
            self._save_ssh_target_mapping(normalized, ssh_target)

            remote_device = (
                "cuda"
                if (
                    binding.physical_gpu_uuid
                    or current_resp.installation.manifest.resource.device == "cuda"
                )
                else "cpu"
            )
            target = facts.to_target_machine_spec(
                device=remote_device, execution_mode=runtime_mode
            )
            if identity is None:
                payload = _select_ssh_artifact(payload, target, update=True)
                identity = _CatalogIdentity(
                    payload,
                    runtime_mode,
                    update=True,
                    allowed_git_hosts=self.allowed_git_hosts,
                )
                if runtime_mode == "container":
                    candidate_image_raw = validate_digest_pinned_image(
                        payload["candidate_image"], self.allowed_image_hosts
                    )
            identity.check_target(target)
            plugin_ssh_deployer.validate_remote_host_preflight(
                facts,
                runtime_mode=runtime_mode,
                target_port=cand_port,
                require_gpu=remote_device == "cuda",
                requested_gpu_uuid=binding.physical_gpu_uuid,
                check_port_free=False,
            )
            if runtime_mode == "container" and pinned_image is None:
                pinned_image = self.resolve_image_reference(
                    candidate_image_raw,
                    reporter=reporter,
                    target_os=facts.os_name,
                    target_arch=facts.normalized_arch,
                    target_device=remote_device,
                )
                local_expected_image_id = self._inspect_local_cached_image_id(
                    pinned_image
                )

            manifest: Any = None
            verified_image_id: str | None = None
            image_target: str | None = None
            uv_pkg: Any = None
            if runtime_mode == "container":
                assert pinned_image is not None
                transfer_kwargs: dict[str, Any] = {
                    "image_ref": pinned_image,
                    "facts": facts,
                    "expected_arch": facts.normalized_arch,
                    "expected_image_id": local_expected_image_id,
                }
                if self._local_image_streamer is not None:
                    transfer_kwargs["local_image_streamer"] = self._local_image_streamer
                transfer = plugin_ssh_deployer.ensure_remote_image(
                    client, **transfer_kwargs
                )
                transfer_strategy = transfer.strategy
                ssh_bytes_transferred = transfer.ssh_bytes_transferred
                image_target = transfer.image_target or pinned_image
                inspected_remote = plugin_ssh_deployer.inspect_remote_plugin_image(
                    client,
                    image_target=image_target,
                    pinned_artifact=pinned_image,
                )
                manifest = inspected_remote["manifest"]
                verified_image_id = str(inspected_remote["image_id"])
                identity.check_remote_image(
                    transfer,
                    inspected_remote,
                    previous=current_resp.installation.manifest,
                )
                if pinned_image == old_receipt.get("image"):
                    if (
                        verified_image_id != expected_img_id
                        or current_resp.installation.manifest.artifact != pinned_image
                        or current_resp.installation.manifest.version
                        != manifest.version
                    ):
                        raise DeployerRunnerError(
                            "远端当前安装的镜像 ID 与候选镜像不一致", rolled_back=True
                        )
                    return {
                        "outcome": "no_change",
                        "status": "no_change",
                        "skipped_no_change": True,
                        "installation_id": normalized,
                        "previous_installation_id": normalized,
                        "candidate_installation_id": None,
                        "active_installation_id": normalized,
                        "artifact": pinned_image,
                        "ssh_bytes_transferred": ssh_bytes_transferred,
                        "ssh_disconnected": True,
                        "message": "远端候选镜像与当前运行实例一致，跳过重装。",
                        **remote_platform,
                    }
            else:
                uv_pkg, source = self._stage_ssh_uv_source(
                    client,
                    str(reservation_uuid),
                    identity,
                    target,
                    reporter,
                    previous=current_resp.installation.manifest,
                )
                manifest = uv_pkg.manifest
                plugin_ssh_deployer.validate_remote_host_preflight(
                    facts,
                    runtime_mode="uv_venv",
                    target_port=cand_port,
                    require_gpu=manifest.resource.device == "cuda",
                    requested_gpu_uuid=binding.physical_gpu_uuid,
                    required_memory_mb=manifest.resource.memory_mb,
                    check_port_free=False,
                )
                self._verify_ssh_uv_snapshot(
                    client,
                    old_receipt,
                    current_resp.installation.manifest,
                    target=target,
                )
                if _same_uv_snapshot(source, old_receipt):
                    plugin_ssh_deployer.remove_remote_uv_snapshot(
                        client, installation_id=str(reservation_uuid)
                    )
                    return {
                        "outcome": "no_change",
                        "status": "no_change",
                        "skipped_no_change": True,
                        "installation_id": normalized,
                        "previous_installation_id": normalized,
                        "candidate_installation_id": None,
                        "active_installation_id": normalized,
                        "ssh_disconnected": True,
                        "message": "远端候选源码快照未变化，跳过重装。",
                        "host_os": facts.os_name,
                        "host_arch": facts.normalized_arch,
                        **_uv_result(old_receipt),
                    }

            if strategy == "blue_green" and facts.port_in_use:
                raise DeployerRunnerError(
                    f"远端候选端口 {cand_port} 已被占用，无法执行双实例切换",
                    rolled_back=True,
                )
            if (
                strategy == "drain_and_replace"
                and payload.get("confirm_interruption") is not True
            ):
                raise DeployerRunnerError(
                    "远端单卡或同端口排空替换需要明确确认停服窗口（confirm_interruption=true）",
                    rolled_back=True,
                )
            if source and strategy == "drain_and_replace":
                self._verify_ssh_uv_snapshot(client, source, manifest, target=target)
        except Exception as exc:
            if source:
                plugin_ssh_deployer.remove_remote_uv_snapshot(
                    client, installation_id=str(reservation_uuid)
                )
            raise DeployerRunnerError(str(exc), rolled_back=True) from None

        ssh_prev_rev = current_resp.installation.revision
        try:
            self._write_update_job_ledger(
                job_id,
                {
                    "previous_installation_id": normalized,
                    "strategy": strategy,
                    "delivery_mode": "ssh",
                    "execution_mode": runtime_mode,
                    "cutover_phase": "pre_cutover",
                },
            )
            if strategy == "drain_and_replace":
                reporter.event(
                    "stopping",
                    "远端单卡/同端口替换：按 disable -> quiesce -> 核实远端退出 顺序停止原实例",
                )
                self._write_update_job_ledger(
                    job_id, {"cutover_phase": "draining_previous"}
                )
                cur_old = self.api_client.plugins.get(normalized)
                if cur_old.installation.revision != payload["expected_revision"]:
                    raise DeployerRunnerError(
                        "远端实例修订已变更，拒绝排空", rolled_back=True
                    )
                if cur_old.installation.status == "active":
                    cur_old = self.api_client.plugins.disable(
                        normalized, cur_old.installation.revision
                    )
                proof = self.api_client.plugins.quiesce(
                    normalized, cur_old.installation.revision
                )
                ssh_prev_rev = proof.installation.revision
                if getattr(proof, "safe_to_stop", True) is False:
                    raise DeployerRunnerError(
                        "远端原实例尚有在途流量未排空", rolled_back=True
                    )
                plugin_ssh_deployer.manage_remote_instance(
                    client,
                    installation_id=normalized,
                    runtime_mode=runtime_mode,
                    operation="stop",
                    expected_container_id=expected_cid,
                    expected_image_id=expected_img_id,
                    expected_process=expected_proc,
                )
                old_drained = True

            auth_token = secrets.token_hex(32)
            endpoint_url = f"http://{ssh_host}:{cand_port}"
            prepared = self.api_client.plugins.prepare(
                PreparePluginInstallation(
                    installation_id=reservation_uuid,
                    name=reg_name,
                    url=endpoint_url,
                    auth_token=auth_token,
                    manifest=manifest,
                    resource=binding,
                    update_job_id=job_id,
                )
            )
            cand_id = str(prepared.installation.installation_id)
            if source and cand_id != str(reservation_uuid):
                raise DeployerRunnerError("远端源码目录与候选实例 ID 不一致")
            cand_state_dir = _safe_private_dir(self.state_root / cand_id)
            cand_ssh_target = {
                "installation_id": cand_id,
                "remote_node_id": ssh_target.get("remote_node_id"),
                "ssh_host": ssh_host,
                "ssh_port": ssh_port,
                "ssh_username": ssh_username,
                "expected_host_key_fingerprint": fingerprint,
                "auth_method": auth_method,
                "runtime_mode": runtime_mode,
                "host_port": cand_port,
                "container_port": container_port,
                "host_os": facts.os_name,
                "host_arch": facts.normalized_arch,
                "python_version": facts.python_version,
                "last_verified_at": _utc_now_iso(),
            }
            cand_receipt_doc: dict[str, Any] = {
                "delivery_mode": "ssh",
                "execution_mode": runtime_mode,
                "job_id": job_id,
                "installation_id": cand_id,
                "registry_id": str(prepared.registry_id),
                "phase": "launching",
                "launch_attempted": True,
                "name": reg_name,
                "endpoint_url": endpoint_url,
                "host_port": cand_port,
                "container_port": container_port,
                "cpus": cpus,
                "token": auth_token,
                "image": pinned_image,
                "image_target": image_target,
                "verified_image_id": verified_image_id,
                **source,
                "resource": binding.model_dump(mode="json"),
                "host_boot_id": facts.host_boot_id,
                "ssh_target": cand_ssh_target,
            }
            self._save_uv_receipt(cand_state_dir, cand_receipt_doc)
            self._save_ssh_target_mapping(cand_id, cand_ssh_target)
            self._write_update_job_ledger(
                job_id,
                {
                    "candidate_installation_id": cand_id,
                    "cutover_phase": "candidate_prepared",
                },
            )
            cand_launched = True

            if runtime_mode == "container":
                assert pinned_image is not None
                cand_prep_cmd = (
                    inspected_remote.get("prepare_assets_command")
                    if isinstance(inspected_remote, Mapping)
                    else None
                )
                if cand_prep_cmd:
                    assert verified_image_id is not None
                    self._run_ssh_prepare_assets(
                        client,
                        installation_id=cand_id,
                        registry_id=str(prepared.registry_id),
                        image_ref=pinned_image,
                        image_target=image_target,
                        image_id=verified_image_id,
                        prepare_assets_command=cand_prep_cmd,
                        gpu_uuid=binding.physical_gpu_uuid,
                        gpu_resource_id=binding.gpu_resource_id,
                        manifest=manifest,
                        cpus=cpus,
                        reporter=reporter,
                    )
                cand_qual: Any | None = None
                if binding.physical_gpu_uuid and binding.gpu_resource_id:
                    assert verified_image_id is not None
                    cand_q_cmd = (
                        inspected_remote.get("qualification_command")
                        if isinstance(inspected_remote, Mapping)
                        else None
                    )
                    cand_qual = self._run_and_persist_ssh_cuda_qualification(
                        client,
                        state_dir=cand_state_dir,
                        receipt=cand_receipt_doc,
                        installation_id=cand_id,
                        registry_id=str(prepared.registry_id),
                        image_ref=pinned_image,
                        image_target=image_target,
                        image_id=verified_image_id,
                        qualification_command=cand_q_cmd,
                        gpu_uuid=binding.physical_gpu_uuid,
                        gpu_resource_id=binding.gpu_resource_id,
                        manifest=manifest,
                        cpus=cpus,
                        reporter=reporter,
                    )
                reporter.event("activating", f"正在启动远端候选容器 {cand_id}")
                cand_launch_info = plugin_ssh_deployer.deploy_remote_container(
                    client,
                    installation_id=cand_id,
                    image_ref=pinned_image,
                    image_target=image_target,
                    expected_image_id=verified_image_id,
                    host_port=cand_port,
                    container_port=container_port,
                    gpu_uuid=binding.physical_gpu_uuid,
                    gpu_resource_id=binding.gpu_resource_id,
                    gpu_verify_keyring=(
                        self.gpu_verify_keyring
                        if (binding.physical_gpu_uuid and binding.gpu_resource_id)
                        else None
                    ),
                    auth_token=auth_token,
                    registry_id=str(prepared.registry_id),
                    job_id=job_id,
                    manifest=manifest,
                    cpus=cpus,
                    memory_mb=manifest.resource.memory_mb,
                    image_hosts=_strip_port_from_hosts(self.allowed_image_hosts),
                    qualification_sha256=(
                        cand_qual.sha256 if cand_qual is not None else None
                    ),
                    qualification_report=(
                        cand_qual.report if cand_qual is not None else None
                    ),
                    facts=facts,
                )
                typed_launch = PluginLaunchReceipt(
                    installation_id=prepared.installation.installation_id,
                    registry_id=prepared.registry_id,
                    artifact=pinned_image,
                    image_id=str(cand_launch_info["image_id"]),
                    container_id=str(cand_launch_info["container_id"]),
                    resource=binding,
                )
                act_req = PluginActivateRequest(
                    expected_revision=prepared.installation.revision,
                    receipt=typed_launch,
                    qualification=cand_qual,
                )
                launch_payload = typed_launch.model_dump(mode="json")
            else:
                assert uv_pkg is not None
                cand_launch_info = plugin_ssh_deployer.deploy_remote_uv(
                    client,
                    installation_id=cand_id,
                    package_path=uv_pkg.package_path,
                    host_port=cand_port,
                    gpu_uuid=binding.physical_gpu_uuid,
                    gpu_resource_id=binding.gpu_resource_id,
                    gpu_verify_keyring=(
                        self.gpu_verify_keyring
                        if (binding.physical_gpu_uuid and binding.gpu_resource_id)
                        else None
                    ),
                    auth_token=auth_token,
                    registry_id=str(prepared.registry_id),
                    job_id=job_id,
                    uv_package=uv_pkg,
                    source_tier=identity.source_tier,
                    offline=source["offline"],
                    launch_generation=1,
                    facts=facts,
                )
                _record_uv_python(cand_receipt_doc, cand_launch_info)
                cand_receipt_doc["launch_generation"] = int(
                    cand_launch_info["launch_generation"]
                )
                typed_proc = PluginProcessLaunchReceipt(
                    installation_id=prepared.installation.installation_id,
                    registry_id=prepared.registry_id,
                    pid=int(cand_launch_info["pid"]),
                    pgid=(
                        int(cand_launch_info["pgid"])
                        if cand_launch_info.get("pgid") is not None
                        else None
                    ),
                    start_ticks=(
                        str(cand_launch_info["start_ticks"])
                        if cand_launch_info.get("start_ticks") is not None
                        else None
                    ),
                    launch_generation=int(
                        cand_launch_info.get("launch_generation") or 1
                    ),
                    python_executable=str(cand_launch_info["python_executable"]),
                    venv_path=str(cand_launch_info["venv_path"]),
                    entrypoint=list(cand_launch_info["entrypoint"]),
                    lockfile_sha256=str(cand_launch_info["lockfile_sha256"]),
                    entrypoint_sha256=str(cand_launch_info["entrypoint_sha256"]),
                    resource=binding,
                )
                act_req = PluginActivateRequest(
                    expected_revision=prepared.installation.revision,
                    process_receipt=typed_proc,
                )
                launch_payload = typed_proc.model_dump(mode="json")

            self._probe_remote_plugin_endpoints(
                ssh_host,
                cand_port,
                auth_token,
                expected_device=manifest.resource.device,
                physical_gpu_uuid=binding.physical_gpu_uuid,
            )
            activated_cand = self.api_client.plugins.activate(cand_id, act_req)
            cand_receipt_doc.update(phase="active", launch=launch_payload)
            cand_receipt_doc.pop("requires_inspection", None)
            self._save_uv_receipt(cand_state_dir, cand_receipt_doc)

            if runtime_mode == "uv_venv" and manifest.weight_plan is not None:
                self._prepare_weights(
                    reporter.job,
                    activated_cand.installation,
                    reporter,
                    ssh_client=client,
                    offline=source["offline"],
                )
            elif (
                runtime_mode == "container"
                and manifest.asset_manifest_sha256
                and manifest.weight_plan is None
            ):
                orig_asset_sha = (
                    current_resp.installation.manifest.asset_manifest_sha256
                )
                carried_forward = False
                if orig_asset_sha and manifest.asset_manifest_sha256 == orig_asset_sha:
                    carried_forward = self._carry_forward_ssh_candidate_asset_approval(
                        previous_installation_id=normalized,
                        candidate_installation_id=cand_id,
                        candidate_resp=activated_cand,
                        pinned_image=pinned_image,
                        container_id=str(cand_launch_info.get("container_id") or ""),
                        image_id=str(cand_launch_info.get("image_id") or ""),
                        reporter=reporter,
                    )
                if (
                    not carried_forward
                    and bool(payload.get("auto_approve_official_assets"))
                    and payload.get("catalog_verified_official") is True
                    and (
                        not orig_asset_sha
                        or manifest.asset_manifest_sha256 == orig_asset_sha
                        or bool(payload.get("confirm_permission_expansion"))
                    )
                ):
                    assert pinned_image is not None
                    cand_assets = plugin_ssh_deployer.inspect_remote_official_assets(
                        client,
                        installation_id=cand_id,
                        manifest=manifest,
                        pinned_image=pinned_image,
                    )
                    if cand_assets is not None:
                        cand_desc_obj, cand_inv_objs = cand_assets
                        self._submit_ssh_official_asset_approval(
                            installation_id=cand_id,
                            inst=activated_cand.installation,
                            descriptor=cand_desc_obj,
                            inventory=cand_inv_objs,
                            container_id=str(
                                cand_launch_info.get("container_id") or ""
                            ),
                            image_id=str(cand_launch_info.get("image_id") or ""),
                            reporter=reporter,
                        )

            self._write_update_job_ledger(job_id, {"cutover_phase": "smoke_testing"})
            smoke_res = self._run_fixed_sample_smoke(
                cand_id, previous_installation_id=normalized
            )
            if source:
                self._verify_ssh_uv_snapshot(client, source, manifest, target=target)
            ssh_pre_cutover_ok = True
            ssh_pre_cutover_exc: Exception | None = None
        except Exception as exc:
            ssh_pre_cutover_ok = False
            ssh_pre_cutover_exc = exc

        def _rollback_ssh_update(update_exc: Exception) -> Any:
            cleanup_error: str | None = None
            if source and not cand_launched:
                try:
                    plugin_ssh_deployer.remove_remote_uv_snapshot(
                        client, installation_id=str(reservation_uuid)
                    )
                except Exception as exc:
                    cleanup_error = str(exc)
            if cand_id is not None:
                try:
                    c_cur = self.api_client.plugins.get(cand_id)
                    if c_cur.installation.status == "prepared":
                        self.api_client.plugins.cancel_prepared(
                            cand_id, c_cur.installation.revision
                        )
                    elif c_cur.installation.status == "active":
                        c_dis = self.api_client.plugins.disable(
                            cand_id, c_cur.installation.revision
                        )
                        c_q = self.api_client.plugins.quiesce(
                            cand_id, c_dis.installation.revision
                        )
                        self.api_client.plugins.retire(
                            cand_id, c_q.installation.revision
                        )
                    elif c_cur.installation.status == "disabled":
                        c_q = self.api_client.plugins.quiesce(
                            cand_id, c_cur.installation.revision
                        )
                        self.api_client.plugins.retire(
                            cand_id, c_q.installation.revision
                        )
                except Exception as exc:
                    cleanup_error = str(exc)
                if cand_launched:
                    try:
                        plugin_ssh_deployer.manage_remote_instance(
                            client,
                            installation_id=cand_id,
                            runtime_mode=runtime_mode,
                            operation="uninstall",
                            expected_container_id=cand_launch_info.get("container_id"),
                            expected_process=(
                                cand_launch_info
                                if runtime_mode == "uv_venv"
                                and cand_launch_info.get("pid")
                                else None
                            ),
                        )
                    except Exception as exc:
                        if source:
                            cleanup_error = str(exc)
                if cleanup_error is None:
                    if cand_state_dir is not None:
                        shutil.rmtree(cand_state_dir, ignore_errors=True)
                    (self.state_root / "ssh-targets" / f"{cand_id}.json").unlink(
                        missing_ok=True
                    )
                elif cand_state_dir is not None and cand_launched:
                    cand_receipt_doc.update(
                        phase="requires_inspection",
                        requires_inspection=True,
                        pending_launch=cand_launch_info,
                    )
                    self._save_uv_receipt(cand_state_dir, cand_receipt_doc)

            recovered = False
            rb_err: str | None = None
            try:
                if old_drained:
                    cur_prev = self.api_client.plugins.get(normalized)
                    rb_qual: Any | None = None
                    if (
                        runtime_mode == "container"
                        and binding.physical_gpu_uuid
                        and binding.gpu_resource_id
                    ):
                        rb_qual = self._load_reusable_ssh_qualification(
                            old_state_dir,
                            old_receipt,
                            expected_image_id=str(
                                expected_img_id
                                or old_receipt.get("verified_image_id")
                                or ""
                            ),
                            expected_gpu_uuid=binding.physical_gpu_uuid,
                            expected_driver_version=plugin_ssh_deployer.inspect_remote_host(
                                client, target_port=old_port
                            ).gpu_driver(binding.physical_gpu_uuid),
                            expected_registry_id=str(cur_prev.registry_id),
                            expected_artifact=str(old_receipt.get("image") or ""),
                        )
                        if rb_qual is None:
                            insp_old = plugin_ssh_deployer.inspect_remote_plugin_image(
                                client,
                                image_target=str(
                                    old_receipt.get("image_target")
                                    or old_receipt.get("image")
                                ),
                                pinned_artifact=str(old_receipt.get("image") or ""),
                            )
                            rb_qual = self._run_and_persist_ssh_cuda_qualification(
                                client,
                                state_dir=old_state_dir,
                                receipt=old_receipt,
                                installation_id=normalized,
                                registry_id=str(cur_prev.registry_id),
                                image_ref=str(old_receipt.get("image") or ""),
                                image_target=str(
                                    old_receipt.get("image_target")
                                    or old_receipt.get("image")
                                ),
                                image_id=str(insp_old["image_id"]),
                                qualification_command=insp_old.get(
                                    "qualification_command"
                                ),
                                gpu_uuid=binding.physical_gpu_uuid,
                                gpu_resource_id=binding.gpu_resource_id,
                                manifest=cur_prev.installation.manifest,
                                cpus=cpus,
                                reporter=reporter,
                            )
                    restart_spec = {
                        "host_port": old_port,
                        "container_port": container_port,
                        "image_ref": old_receipt.get("image"),
                        "image_target": old_receipt.get("image_target")
                        or old_receipt.get("image"),
                        **_ssh_uv_restart_fields(old_receipt),
                        "gpu_uuid": binding.physical_gpu_uuid,
                        "gpu_resource_id": binding.gpu_resource_id,
                        "gpu_verify_keyring": (
                            self.gpu_verify_keyring
                            if (binding.physical_gpu_uuid and binding.gpu_resource_id)
                            else None
                        ),
                        "auth_token": old_receipt.get("token"),
                        "registry_id": str(cur_prev.registry_id),
                        "job_id": job_id,
                        "manifest": cur_prev.installation.manifest,
                        "cpus": cpus,
                        "memory_mb": cur_prev.installation.manifest.resource.memory_mb,
                        "image_hosts": _strip_port_from_hosts(self.allowed_image_hosts),
                        "qualification_sha256": (
                            rb_qual.sha256 if rb_qual is not None else None
                        ),
                        "qualification_report": (
                            rb_qual.report if rb_qual is not None else None
                        ),
                        "expected_launch_generation": int(
                            old_receipt.get("launch_generation") or 1
                        ),
                    }
                    restarted = plugin_ssh_deployer.manage_remote_instance(
                        client,
                        installation_id=normalized,
                        runtime_mode=runtime_mode,
                        operation="restart",
                        expected_container_id=expected_cid,
                        expected_image_id=expected_img_id,
                        expected_process=expected_proc,
                        restart_spec=restart_spec,
                    )
                    if runtime_mode == "container":
                        rb_launch = PluginLaunchReceipt(
                            installation_id=cur_prev.installation.installation_id,
                            registry_id=cur_prev.registry_id,
                            artifact=str(old_receipt["image"]),
                            image_id=str(restarted["image_id"]),
                            container_id=str(restarted["container_id"]),
                            resource=binding,
                        )
                        rb_act = PluginActivateRequest(
                            expected_revision=cur_prev.installation.revision,
                            receipt=rb_launch,
                            qualification=rb_qual,
                        )
                        old_receipt["launch"] = rb_launch.model_dump(mode="json")
                    else:
                        rb_proc = PluginProcessLaunchReceipt(
                            installation_id=cur_prev.installation.installation_id,
                            registry_id=cur_prev.registry_id,
                            pid=int(restarted["pid"]),
                            pgid=(
                                int(restarted["pgid"])
                                if restarted.get("pgid") is not None
                                else None
                            ),
                            start_ticks=(
                                str(restarted["start_ticks"])
                                if restarted.get("start_ticks") is not None
                                else None
                            ),
                            launch_generation=int(
                                restarted.get("launch_generation") or 1
                            ),
                            python_executable=str(restarted["python_executable"]),
                            venv_path=str(restarted["venv_path"]),
                            entrypoint=list(restarted["entrypoint"]),
                            lockfile_sha256=str(restarted["lockfile_sha256"]),
                            entrypoint_sha256=str(restarted["entrypoint_sha256"]),
                            resource=binding,
                        )
                        rb_act = PluginActivateRequest(
                            expected_revision=cur_prev.installation.revision,
                            process_receipt=rb_proc,
                        )
                        old_receipt["launch"] = rb_proc.model_dump(mode="json")
                        old_receipt["launch_generation"] = rb_proc.launch_generation
                        _record_uv_python(old_receipt, restarted)
                    self.api_client.plugins.activate(normalized, rb_act)
                    old_receipt["phase"] = "active"
                    self._save_uv_receipt(old_state_dir, old_receipt)
                self._run_fixed_sample_smoke(normalized)
                recovered = True
            except Exception as r_exc:
                rb_err = str(r_exc)
                recovered = False

            return self._finalize_rollback_or_halt(
                job_id=job_id,
                normalized=normalized,
                cand_id=cand_id,
                strategy=strategy,
                update_exc=update_exc,
                recovered=recovered,
                rollback_err=rb_err,
                mode_label="SSH 远端",
                extra_result={
                    "ssh_disconnected": True,
                    **(
                        {"requires_inspection": True, "cleanup_error": cleanup_error}
                        if cleanup_error
                        else {}
                    ),
                },
            )

        if not ssh_pre_cutover_ok:
            assert ssh_pre_cutover_exc is not None
            return _rollback_ssh_update(ssh_pre_cutover_exc)

        ssh_cand_rev = (
            int(activated_cand.installation.revision)
            if getattr(activated_cand, "installation", None) is not None
            else None
        )
        assert cand_id is not None and cand_state_dir is not None
        cutover_res, cutover_err = self._perform_cutover_with_reconciliation(
            job_id=job_id,
            previous_installation_id=normalized,
            candidate_installation_id=cand_id,
            previous_expected_revision=ssh_prev_rev,
            candidate_expected_revision=ssh_cand_rev,
            previous_state_dir=old_state_dir,
            candidate_state_dir=cand_state_dir,
            strategy=strategy,
            delivery_mode="ssh",
            execution_mode=runtime_mode,
            retire_previous_when_quiescent=old_drained,
            reporter=reporter,
        )
        if cutover_res is None:
            assert cutover_err is not None
            return _rollback_ssh_update(cutover_err)

        previous_retired = bool(cutover_res.get("previous_retired"))
        try:
            if strategy == "blue_green":
                idle_check = self._check_installation_in_flight(normalized)
                if (
                    idle_check.get("idle") is True
                    and idle_check.get("in_flight_jobs") == 0
                ):
                    cur_old = self.api_client.plugins.get(normalized)
                    if cur_old.installation.status == "active":
                        cur_old = self.api_client.plugins.disable(
                            normalized, cur_old.installation.revision
                        )
                    q_old = self.api_client.plugins.quiesce(
                        normalized, cur_old.installation.revision
                    )
                    plugin_ssh_deployer.manage_remote_instance(
                        client,
                        installation_id=normalized,
                        runtime_mode=runtime_mode,
                        operation="uninstall",
                        expected_container_id=expected_cid,
                        expected_image_id=expected_img_id,
                        expected_process=expected_proc,
                    )
                    self.api_client.plugins.retire(
                        normalized, q_old.installation.revision
                    )
                    previous_retired = True
            elif previous_retired:
                plugin_ssh_deployer.manage_remote_instance(
                    client,
                    installation_id=normalized,
                    runtime_mode=runtime_mode,
                    operation="uninstall",
                    expected_container_id=expected_cid,
                    expected_image_id=expected_img_id,
                    expected_process=expected_proc,
                )
        except Exception:
            pass

        if previous_retired:
            shutil.rmtree(old_state_dir, ignore_errors=True)
            (self.state_root / "ssh-targets" / f"{normalized}.json").unlink(
                missing_ok=True
            )
        return {
            "outcome": "succeeded",
            "status": "succeeded",
            "installation_id": cand_id,
            "previous_installation_id": normalized,
            "candidate_installation_id": cand_id,
            "active_installation_id": cand_id,
            "delivery_mode": "ssh",
            "execution_mode": runtime_mode,
            "artifact": pinned_image,
            "host_os": facts.os_name,
            "host_arch": facts.normalized_arch,
            **(
                {"python_version": facts.python_version}
                if runtime_mode == "container"
                else {}
            ),
            **_uv_result(cand_receipt_doc),
            "cutover_strategy": strategy,
            "routing_switches": 1,
            "transfer_strategy": transfer_strategy,
            "ssh_bytes_transferred": ssh_bytes_transferred,
            "ssh_disconnected": True,
            "smoke_test": smoke_res,
            "migrated_project_ids": cutover_res.get("migrated_project_ids") or [],
            "previous_retired": previous_retired,
            "message": "SSH 远端候选版本已通过独立探活与固定样本真实推理，并完成切换。",
        }

    def close_all_data_channels(self, *, reason: str = "runner_shutdown") -> None:
        for active in self._data_channels.values():
            active.session.close(reason=reason)
        for active in self._data_channels.values():
            active.monitor.join()
        self._data_channels.clear()

    def _report_disconnected(self, state: Mapping[str, Any], reason: str) -> None:
        try:
            self.transport.post_runner_api(
                _CHANNEL_STATE_PATH,
                {
                    **state,
                    "state": "disconnected",
                    "forwarder_pid": None,
                    "consumer_probe_ok": False,
                    "control_path_verified": False,
                    "reason": reason,
                },
                timeout=4,
            )
        except DeployerRunnerError as exc:
            if exc.http_status != 409:
                sys.stderr.write("无法上报 SSH 通道断开状态，已关闭本地会话。\n")

    def _watch_data_channel(
        self, session: RestrictedSshChannelSession, state: Mapping[str, Any]
    ) -> None:
        reason = "transport_disconnected"
        while session.is_active:
            remaining = session.expires_at_monotonic - time.monotonic()
            if session.closed.wait(min(_CHANNEL_HEARTBEAT_SECONDS, remaining)):
                break
            if not session.is_active:
                break
            try:
                self.transport.post_runner_api(_CHANNEL_STATE_PATH, state, timeout=4)
            except DeployerRunnerError as exc:
                reason = (
                    "authorization_revoked"
                    if exc.http_status == 409
                    else "heartbeat_failed"
                )
                break
        session.close(reason=reason)
        if session.close_reason not in {
            "operator_disconnected",
            "superseded",
            "authorization_revoked",
        }:
            self._report_disconnected(state, session.close_reason)

    def _channel_container_id(self, payload: Mapping[str, Any]) -> str | None:
        installation_id, _, receipt = self._require_owned_state(
            payload["installation_id"]
        )
        target = receipt.get("ssh_target") or {}
        if (
            receipt.get("delivery_mode") != "ssh"
            or receipt.get("phase") != "active"
            or receipt.get("registry_id") != payload["registry_id"]
            or receipt.get("execution_mode") != payload["execution_mode"]
            or target.get("installation_id") != installation_id
            or (
                target.get("remote_node_id")
                and payload.get("remote_node_id")
                and target.get("remote_node_id") != payload.get("remote_node_id")
            )
            or any(
                key in payload
                and payload[key] is not None
                and target.get(key) != payload[key]
                for key in (
                    "ssh_host",
                    "ssh_port",
                    "ssh_username",
                    "expected_host_key_fingerprint",
                )
            )
        ):
            raise DeployerRunnerError("通道目标与当前 SSH 安装收据不匹配")
        if payload["execution_mode"] == "uv_venv":
            return None
        container_id = (receipt.get("launch") or {}).get("container_id")
        if not container_id:
            raise DeployerRunnerError("缺少 SSH 安装收据中的容器启动身份")
        return container_id

    def _probe_inference_return_path(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        import plugin_ssh_deployer

        payload = job["payload"]
        job_id = str(job["id"])
        remote_node_id = str(payload.get("remote_node_id") or "").strip()
        presigned_url = str(
            payload.get("presigned_url") or payload.get("presigned_probe_url") or ""
        ).strip()
        expected_sha256 = str(
            payload.get("expected_sha256")
            or payload.get("presigned_probe_sha256")
            or ""
        ).strip()
        runtime_mode = str(
            payload.get("runtime_mode") or payload.get("execution_mode") or "container"
        ).strip()
        container_id = str(payload.get("container_id") or "").strip() or None
        if (
            container_id is None
            and runtime_mode == "container"
            and payload.get("installation_id")
        ):
            _, _, receipt = self._require_owned_state(str(payload["installation_id"]))
            raw_cid = (receipt.get("launch") or {}).get("container_id")
            if isinstance(raw_cid, str) and raw_cid.strip():
                container_id = raw_cid.strip()
        timeout = float(payload.get("timeout") or 8.0)

        reporter.event(
            "validating",
            f"正在从已配对节点 {remote_node_id} 的实际消费命名空间探测预签名对象直连回程",
        )
        cred = self._fetch_paired_node_credential(job_id, remote_node_id)
        ssh_host = str(cred.get("ssh_host") or payload.get("ssh_host") or "").strip()
        ssh_port = int(cred.get("ssh_port") or payload.get("ssh_port") or 22)
        ssh_username = str(
            cred.get("ssh_username") or payload.get("ssh_username") or ""
        ).strip()
        fingerprint = str(
            cred.get("expected_host_key_fingerprint")
            or payload.get("expected_host_key_fingerprint")
            or ""
        ).strip()
        try:
            client = self._open_pinned_ssh_client(
                host=ssh_host,
                port=ssh_port,
                username=ssh_username,
                expected_fingerprint=fingerprint,
                cred=cred,
                job_id=job_id,
                remote_node_id=remote_node_id,
            )
        except plugin_ssh_deployer.SshDeployError as exc:
            raise DeployerRunnerError(str(exc), rolled_back=True) from None
        finally:
            cred.clear()

        try:
            probe_res = plugin_ssh_deployer.probe_consumer_presigned_url(
                client,
                presigned_url=presigned_url,
                expected_sha256=expected_sha256,
                runtime_mode=runtime_mode,
                container_id=container_id,
                timeout=timeout,
            )
        except plugin_ssh_deployer.SshDeployError as exc:
            raise DeployerRunnerError(str(exc), rolled_back=True) from None
        finally:
            client.close()

        result: dict[str, Any] = {
            **probe_res,
            "remote_node_id": remote_node_id,
            "ssh_disconnected": True,
        }
        for opt_key in ("installation_id", "registry_id"):
            if payload.get(opt_key) is not None:
                result[opt_key] = payload[opt_key]
        return result

    def _open_data_channel(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        from plugin_data_channel import (
            RestrictedSshDataChannelSession,
            fetch_granted_input_from_api,
        )
        import plugin_ssh_deployer
        from training_data_channel import RestrictedSshTrainingChannelSession

        payload = job["payload"]
        action, job_id = job["action"], job["id"]
        field = _OPEN_CHANNELS[action]
        target = payload[field]
        key = (field, target)
        training = field == "node_id"
        epoch = payload["channel_epoch"]
        state = {
            "deployment": self.deployment,
            "job_id": job_id,
            "runner_id": self.runner_id,
            field: target,
            "channel_epoch": epoch,
            "consumer_access_host": "127.0.0.1",
            "consumer_probe_namespace": "container"
            if not training and payload["execution_mode"] == "container"
            else "host",
        }
        client = None
        session = None
        failure = "SSH 通道授权已过期或目标无效"
        try:
            reporter.event(
                "preparing", "正在核验 SSH 通道的目标、授权代次和已配对节点凭据。"
            )
            expires_at = datetime.fromisoformat(payload["expires_at"])
            remaining = min(
                (expires_at - datetime.now(UTC)).total_seconds(), payload["ttl_seconds"]
            )
            deadline = time.monotonic() + remaining
            previous = self._data_channels.get(key)
            if remaining <= 0 or (previous and previous.session.channel_epoch >= epoch):
                raise DeployerRunnerError(failure)
            container_id: str | None = None
            if training:
                slots = payload["training_slots"]
                slot_ids = [item["slot_id"] for item in slots]
                slot_purposes = {
                    item["token_sha256"]: item["purpose"] for item in slots
                }
                if (
                    not slots
                    or len(slot_purposes) != len(slots)
                    or not all(
                        _DEPLOYMENT_RE.fullmatch(value) for value in [target, *slot_ids]
                    )
                    or any(
                        p not in {"training", "preview"} for p in slot_purposes.values()
                    )
                ):
                    raise DeployerRunnerError(failure)
            else:
                container_id = self._channel_container_id(payload)

            failure = "无法领取本次通道作业的已配对节点 SSH 凭据"
            remote_node_id = str(payload.get("remote_node_id") or "").strip()
            cred = self._fetch_paired_node_credential(job_id, remote_node_id)
            ssh_host = str(
                cred.get("ssh_host") or payload.get("ssh_host") or ""
            ).strip()
            ssh_port = int(cred.get("ssh_port") or payload.get("ssh_port") or 22)
            ssh_username = str(
                cred.get("ssh_username") or payload.get("ssh_username") or ""
            ).strip()
            expected_fingerprint = str(
                cred.get("expected_host_key_fingerprint")
                or payload.get("expected_host_key_fingerprint")
                or ""
            ).strip()
            token = str(
                payload.get("probe_token") or cred.get("probe_token") or ""
            ).strip()
            digest = str(
                payload.get("probe_sha256") or cred.get("probe_sha256") or ""
            ).strip()
            auth_method = str(cred.get("auth_method") or "private_key")
            if auth_method not in {"password", "private_key"}:
                cred.clear()
                raise DeployerRunnerError(failure)

            failure = "SSH 主机指纹核验、认证或受限通道建立失败"
            try:
                client = self._open_pinned_ssh_client(
                    host=ssh_host,
                    port=ssh_port,
                    username=ssh_username,
                    expected_fingerprint=expected_fingerprint,
                    cred=cred,
                    job_id=job_id,
                    remote_node_id=remote_node_id,
                )
            finally:
                cred.clear()

            presigned_probe_url = str(payload.get("presigned_probe_url") or "").strip()
            presigned_probe_sha256 = str(
                payload.get("presigned_probe_sha256") or ""
            ).strip()
            if not training and presigned_probe_url and presigned_probe_sha256:
                probe_res = plugin_ssh_deployer.probe_consumer_presigned_url(
                    client,
                    presigned_url=presigned_probe_url,
                    expected_sha256=presigned_probe_sha256,
                    runtime_mode=str(payload.get("execution_mode") or "container"),
                    container_id=container_id,
                )
                if probe_res.get("ok") is True:
                    if previous:
                        previous.session.close(reason="superseded")
                        previous.monitor.join()
                        self._data_channels.pop(key)
                    client.close()
                    client = None
                    try:
                        self.transport.post_runner_api(
                            _CHANNEL_STATE_PATH,
                            {
                                **state,
                                "state": "disconnected",
                                "forwarder_pid": None,
                                "consumer_probe_ok": True,
                                "consumer_probe_namespace": probe_res["namespace"],
                                "control_path_verified": False,
                                "reason": "direct_presigned_verified",
                            },
                            timeout=4,
                        )
                    except DeployerRunnerError:
                        pass
                    return {
                        **state,
                        "state": "direct_verified",
                        "direct_presigned_verified": True,
                        "tunnel_opened": False,
                        "consumer_probe_ok": True,
                        "consumer_probe_namespace": probe_res["namespace"],
                        "probe_result": probe_res,
                        "remote_bind_port": None,
                        "owner_runner_id": self.runner_id,
                    }

            if not re.fullmatch(
                r"probe_[A-Za-z0-9_-]{10,122}", token
            ) or not re.fullmatch(r"[0-9a-f]{64}", digest):
                failure = "无法领取本次通道作业的探测授权"
                raise DeployerRunnerError(failure)

            if previous:
                previous.session.close(reason="superseded")
                previous.monitor.join()
                self._data_channels.pop(key)
            port = int(payload.get("remote_bind_port", 0))
            session_type = (
                RestrictedSshTrainingChannelSession
                if training
                else RestrictedSshDataChannelSession
            )
            session = session_type(
                client=client,
                channel_epoch=epoch,
                remote_bind_port=port,
                expires_at_monotonic=deadline,
            )
            if not session.is_active:
                raise DeployerRunnerError(failure)
            reporter.event("activating", "正在从实际消费端验证受限 SSH 回程。")
            if training:
                session.start(api_base_url=self.api_url, slot_purposes=slot_purposes)
                actual_port = session.bound_port
                failure = "远端训练槽位到平台的数据回程探测失败"
                session.probe(token, digest, node=target, slot=slot_ids[0])
                failure = "远端训练槽位到平台的控制回程探测失败"
                session.probe(
                    token, digest, node=target, slot=slot_ids[0], control=True
                )
                failure = "训练槽位控制通道配置同步失败"
                plugin_ssh_deployer.sync_remote_training_channel(
                    client,
                    node_id=target,
                    slot_ids=slot_ids,
                    control_channel_port=actual_port,
                )
            else:

                def fetch(grant_token: str):
                    return fetch_granted_input_from_api(
                        api_base_url=self.api_url,
                        runner_token=self.api_token,
                        registry_id=target,
                        grant_token=grant_token,
                    )

                session.start(fetch, container_id=container_id)
                actual_port = session.bound_port
                failure = "远端推理消费端到平台的授权数据回程探测失败"
                session.probe(token, digest, container_id=container_id)

            failure = "SSH 通道已失效或平台未确认本次探测"
            if time.monotonic() - self._last_heartbeat >= 10:
                self.write_heartbeat()
            if not session.is_active:
                raise DeployerRunnerError(failure)
            state.update(
                state="connected",
                remote_bind_port=actual_port,
                forwarder_pid=os.getpid(),
                consumer_probe_ok=True,
                control_path_verified=training,
            )
            self.transport.post_runner_api(_CHANNEL_STATE_PATH, state, timeout=4)
            monitor = threading.Thread(
                target=self._watch_data_channel, args=(session, state), daemon=True
            )
            monitor.start()
            self._data_channels[key] = _ActiveChannel(job_id, session, monitor)
        except Exception:
            if session is not None:
                session.close(reason="open_failed")
            elif client is not None:
                client.close()
            self._report_disconnected(state, failure)
            raise DeployerRunnerError(failure, rolled_back=True) from None

        result = {
            **state,
            "remote_bind_port": actual_port,
            "owner_runner_id": self.runner_id,
        }
        if training:
            result["training_api_url"] = (
                f"http://127.0.0.1:{actual_port}/api/v1/internal/training"
            )
        return result

    def _close_data_channel(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        field = _CLOSE_CHANNELS[job["action"]]
        payload = job["payload"]
        target, epoch = payload[field], payload["channel_epoch"]
        key = (field, target)
        reporter.event("stopping", "正在回收对应授权代次的受限 SSH 通道。")
        active = self._data_channels.get(key)
        closed = active is not None and active.session.channel_epoch == epoch
        if active is not None and closed:
            active.session.close(reason="operator_disconnected")
            active.monitor.join()
            self._data_channels.pop(key)
        return {field: target, "channel_epoch": epoch, "closed": closed}

    def _run_format_adapter_stdio(
        self, job: dict[str, Any], reporter: _JobProgressReporter
    ) -> dict[str, Any]:
        payload = job.get("payload") or {}
        if not self.docker_available:
            raise DeployerRunnerError(
                "当前部署节点未启用 Docker，无法隔离运行第三方格式插件。"
            )
        artifact_rel = str(payload.get("artifact_path") or "").strip()
        expected_digest = str(payload.get("artifact_sha256") or "").strip()
        entrypoint = payload.get("entrypoint")
        run_dir_rel = str(payload.get("run_dir") or "").strip()
        if not run_dir_rel or "\\" in run_dir_rel or run_dir_rel.startswith("/"):
            raise DeployerRunnerError("格式插件作业暂存目录无效。")
        ops_root = (
            Path(self.store.directory).resolve()
            if self.store is not None
            and getattr(self.store, "directory", None) is not None
            else Path(
                os.environ.get("PLUGIN_DEPLOY_OPERATIONS_DIR", "").strip()
                or str(self.state_root / "operations")
            ).resolve()
        )
        runs_root = (ops_root / "format-adapter-runs").resolve()
        run_posix = PurePosixPath(run_dir_rel)
        if any(part in {"", ".", ".."} for part in run_posix.parts):
            raise DeployerRunnerError("格式插件作业暂存目录包含非法路径段。")
        run_root = (ops_root / run_posix).resolve()
        if runs_root not in run_root.parents or not run_root.is_dir():
            raise DeployerRunnerError("格式插件作业暂存目录越界或不存在。")
        input_dir = (run_root / "input").resolve()
        output_dir = (run_root / "output").resolve()
        stdin_path = (run_root / "runner_stdin.ndjson").resolve()
        stdout_path = (run_root / "runner_stdout.ndjson").resolve()
        if (
            input_dir.parent != run_root
            or output_dir.parent != run_root
            or stdin_path.parent != run_root
            or stdout_path.parent != run_root
            or not input_dir.is_dir()
            or not output_dir.is_dir()
            or not stdin_path.is_file()
        ):
            raise DeployerRunnerError("格式插件作业暂存文件缺失或路径非法。")
        timeout_seconds = int(payload.get("timeout_seconds") or 120)
        if not isinstance(entrypoint, list) or not entrypoint:
            raise DeployerRunnerError("格式插件入口命令无效。")
        artifacts_root = (
            Path(os.environ.get("FORMAT_ADAPTER_ARTIFACTS_DIR", "").strip())
            if os.environ.get("FORMAT_ADAPTER_ARTIFACTS_DIR", "").strip()
            else ops_root / "format-adapter-artifacts"
        ).resolve()
        package_dir = (artifacts_root / PurePosixPath(artifact_rel)).resolve()
        if artifacts_root not in package_dir.parents or not package_dir.is_dir():
            raise DeployerRunnerError("格式插件制品路径非法或不存在。")
        if expected_digest:
            hasher = hashlib.sha256()
            for cur_dir, dirs, fnames in os.walk(package_dir, followlinks=False):
                dirs.sort()
                cpath = Path(cur_dir)
                if "__pycache__" in dirs:
                    dirs.remove("__pycache__")
                for dname in dirs:
                    if (cpath / dname).is_symlink():
                        raise DeployerRunnerError("格式插件制品目录禁止包含符号链接。")
                for fname in sorted(fnames):
                    fpath = cpath / fname
                    if fpath.is_symlink():
                        raise DeployerRunnerError("格式插件制品目录禁止包含符号链接。")
                    rel = fpath.relative_to(package_dir).as_posix()
                    hasher.update(rel.encode("utf-8"))
                    hasher.update(b"\0")
                    hasher.update(fpath.read_bytes())
                    hasher.update(b"\0")
            actual_digest = f"sha256:{hasher.hexdigest()}"
            if actual_digest != expected_digest:
                raise DeployerRunnerError(
                    f"格式插件制品摘要校验失败（期望 {expected_digest}，实际 {actual_digest}）。"
                )
        head = str(entrypoint[0]).lower()
        runtime_image = (
            os.environ.get("YOAO_FORMAT_STDIO_NODE_IMAGE", "node:22-alpine")
            if head.startswith("node")
            else os.environ.get("YOAO_FORMAT_STDIO_PYTHON_IMAGE", "python:3.12-slim")
        )
        container_name = f"yoao-fa-{uuid.uuid4().hex[:12]}"
        cmd = [
            "docker",
            "run",
            "--rm",
            "-i",
            "--name",
            container_name,
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true",
            "--pids-limit=64",
            "--memory=512m",
            "--cpus=1",
            "--tmpfs",
            "/tmp:rw,noexec,nosuid,size=64m",
            "-v",
            f"{package_dir}:/plugin:ro",
            "-v",
            f"{input_dir}:/work/input:ro",
            "-v",
            f"{output_dir}:/work/output:rw",
            "-w",
            "/plugin",
            "-e",
            "YOAO_FORMAT_PROTOCOL=yoao-format-adapter/stdio-v1",
            "-e",
            "YOAO_FORMAT_PACKAGE_DIR=/plugin",
            "-e",
            "YOAO_FORMAT_INPUT_DIR=/work/input",
            "-e",
            "YOAO_FORMAT_OUTPUT_DIR=/work/output",
            runtime_image,
            *[str(arg) for arg in entrypoint],
        ]
        reporter.event("preparing", f"启动无网只读格式插件隔离容器 {container_name}。")
        with stdin_path.open("rb") as fin, stdout_path.open("wb") as fout:
            try:
                proc = subprocess.run(
                    cmd,
                    stdin=fin,
                    stdout=fout,
                    stderr=subprocess.PIPE,
                    timeout=timeout_seconds,
                    check=False,
                )
            except subprocess.TimeoutExpired:
                subprocess.run(
                    ["docker", "rm", "-f", container_name],
                    capture_output=True,
                    check=False,
                )
                raise DeployerRunnerError(
                    f"第三方格式插件容器执行超时（>{timeout_seconds}s）。"
                ) from None
        if proc.returncode != 0:
            err_tail = (proc.stderr or b"").decode("utf-8", errors="replace")[:400]
            raise DeployerRunnerError(
                f"第三方格式插件容器退出异常（exit={proc.returncode}）：{err_tail}"
            )
        return {
            "container_name": container_name,
            "artifact_sha256": expected_digest,
            "exit_code": proc.returncode,
        }

    def run_job(self, job: dict[str, Any]) -> dict[str, Any]:
        reporter = _JobProgressReporter(
            self.transport,
            job,
            deployment=self.deployment,
            runner_id=self.runner_id,
        )
        action = job["action"]
        try:
            if action == "deploy_inference_container":
                result = self._deploy_inference_container(job, reporter)
            elif action == "deploy_inference_uv":
                result = self._deploy_inference_uv(job, reporter)
            elif action == "inspect_inference_source":
                from plugin_source_inspection import inspect_source

                result = inspect_source(self, job)
            elif action == "deploy_inference_ssh":
                result = self._deploy_inference_ssh(job, reporter)
            elif action == "manage_inference_ssh":
                result = self._manage_inference_ssh(job, reporter)
            elif action == "prepare_inference_weights":
                result = self._prepare_local_weights(job, reporter)
            elif action == "update_inference_plugin":
                result = self._update_inference_plugin(job, reporter)
            elif action == "start_inference_container":
                result = self._start_inference_container(job, reporter)
            elif action == "recover_inference_container":
                result = self._recover_inference_container(job, reporter)
            elif action == "stop_inference_container":
                result = self._stop_inference_container(job, reporter)
            elif action == "retire_inference_container":
                result = self._retire_inference_container(job, reporter)
            elif action == "logs_inference_container":
                result = self._logs_inference_container(job, reporter)
            elif action == "build_plugin_image":
                result = self._build_plugin_image(job, reporter)
            elif action == "run_format_adapter_stdio":
                result = self._run_format_adapter_stdio(job, reporter)
            elif action == "probe_inference_return_path":
                result = self._probe_inference_return_path(job, reporter)
            elif action in _OPEN_CHANNELS:
                result = self._open_data_channel(job, reporter)
            elif action in _CLOSE_CHANNELS:
                result = self._close_data_channel(job, reporter)
            else:
                raise DeployerRunnerError(f"不支持的部署动作：{action}")
            reporter.event(
                "complete",
                "镜像构建并推送完成。"
                if action == "build_plugin_image"
                else "部署任务执行完成。",
                status="succeeded",
                kind="success",
                result=result,
            )
            if action == "update_inference_plugin" and job["status"] == "succeeded":
                self._clear_update_job_ledger(job["id"])
            self.write_heartbeat()
            return job
        except _RecoveryDeferError as exc:
            reporter.event(
                "recovering",
                str(exc),
                status="queued",
                kind="info" if not exc.consume_attempt else "error",
                error=str(exc) if exc.consume_attempt else None,
                uncertain=False,
                requeue=True,
                consume_attempt=exc.consume_attempt,
                delay_seconds=exc.delay_seconds,
                waiting_for=exc.waiting_for,
                recovery_stage=exc.recovery_stage,
            )
            self.write_heartbeat()
            return job
        except _RecoveryBlockedError as exc:
            reporter.event(
                "recovering",
                str(exc),
                status="failed",
                kind="error",
                result=exc.result,
                error=str(exc),
                uncertain=True,
                blocker_code=exc.blocker_code,
                recovery_stage="requires_inspection",
            )
            self.write_heartbeat()
            return job
        except Exception as exc:
            if action in _OPEN_CHANNELS and job["status"] != "succeeded":
                for active in self._data_channels.values():
                    if active.job_id == job["id"]:
                        active.session.close(reason="job_failed")
                        active.monitor.join()
                        break
            rolled_back = isinstance(exc, DeployerRunnerError) and exc.rolled_back
            err_result = (
                exc.result
                if isinstance(exc, DeployerRunnerError) and exc.result is not None
                else None
            )
            if (err_result or {}).get("requires_inspection") or (
                action == "update_inference_plugin"
                and (self.state_root / "update-jobs" / f"{job['id']}.json").is_file()
            ):
                uncertain = True
            elif action in {
                "build_plugin_image",
                "inspect_inference_source",
                "logs_inference_container",
                "prepare_inference_weights",
                "probe_inference_return_path",
            } or (
                action == "manage_inference_ssh"
                and (
                    job["payload"].get("pending_start_job_id")
                    or job["payload"].get("operation") in {"logs", "prepare_weights"}
                )
            ):
                uncertain = False
            elif rolled_back:
                uncertain = False
            else:
                uncertain = job["phase"] in {
                    "preparing",
                    "activating",
                    "stopping",
                    "retiring",
                }
            reporter.event(
                job["phase"],
                f"执行失败：{exc}",
                status="failed",
                kind="error",
                result=err_result,
                error=str(exc),
                uncertain=uncertain,
            )
            self.write_heartbeat()
            return job

    def poll_once(self) -> dict[str, Any] | None:
        for key, active in list(self._data_channels.items()):
            if not active.monitor.is_alive():
                del self._data_channels[key]
        self.write_heartbeat()
        claimed = self.transport.claim_next_job(
            deployment=self.deployment, runner_id=self.runner_id
        )
        if claimed is None:
            if not self._bundle_export_available:
                return None
            try:
                from plugin_bundle_exporter import poll_and_execute_bundle_export_once
            except ModuleNotFoundError as exc:
                missing = exc.name or ""
                if missing == "app" or missing.startswith("app."):
                    self._bundle_export_available = False
                    return None
                raise
            return poll_and_execute_bundle_export_once(self)
        return self.run_job(claimed)

    def run_forever(
        self, *, poll_interval: float = 2.0, stop_event: threading.Event | None = None
    ) -> None:
        stopper = stop_event or threading.Event()
        refresh = threading.Thread(
            target=self._keep_channel_owner_online, args=(stopper,), daemon=True
        )
        refresh.start()
        try:
            while not stopper.is_set():
                try:
                    self.poll_once()
                except Exception as exc:
                    sys.stderr.write(
                        f"[{_utc_now_iso()}] plugin-deployer poll warning: {exc}\n"
                    )
                    sys.stderr.flush()
                stopper.wait(poll_interval)
        finally:
            stopper.set()
            self.close_all_data_channels()
            refresh.join()


def _load_json_file(path: str | None) -> Any:
    if not path:
        return None
    target = Path(path).absolute()
    st = target.lstat()
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise ValueError(
            f"Configuration file must be a regular non-symlink file: {target}"
        )
    return json.loads(target.read_text(encoding="utf-8"))


def _read_private_token(token_file: Path) -> str:
    target = token_file.absolute()
    if os.name == "nt":
        token = os_primitives.read_private_bytes(target).decode("utf-8").strip()
    else:
        st = target.lstat()
        if (
            stat.S_ISLNK(st.st_mode)
            or not stat.S_ISREG(st.st_mode)
            or (st.st_mode & 0o077)
        ):
            raise PermissionError(
                f"Token file must be a 0600 regular non-symlink file: {target}"
            )
        token = target.read_text(encoding="utf-8").strip()
    if not token:
        raise ValueError("Token file is empty")
    return token


def _build_api_client(api_url: str, token: str) -> Any:
    from yoao import Client

    return Client(base_url=api_url, api_key=token, timeout=180.0)


def main(argv: Sequence[str] | None = None) -> int:
    runtime_cfg, argv = bootstrap_runner_runtime(Path(__file__), argv)
    parser = argparse.ArgumentParser(
        description="Restricted host/remote YOAO plugin container deployer runner"
    )
    parser.add_argument(
        "--deployment-name",
        default=os.environ.get("PLUGIN_DEPLOYER_DEPLOYMENT_NAME", "local"),
        help="Stable node deployment ID (e.g. local, gpu-node-17)",
    )
    parser.add_argument(
        "--api-url",
        default=os.environ.get("PLUGIN_DEPLOYER_API_URL", "http://127.0.0.1:8000"),
        help="YOAO API origin, e.g. http://127.0.0.1:8000",
    )
    parser.add_argument(
        "--token-file",
        type=Path,
        help="0600 file containing scoped derived plugin deployer capability token",
    )
    parser.add_argument(
        "--node-credential-file",
        type=Path,
        default=os.environ.get("PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE", "").strip()
        or None,
        help="0600 JSON file containing persistent per-node identity {node_id, deployment, token}",
    )
    parser.add_argument(
        "--transport",
        choices=("auto", "http", "local"),
        default="auto",
        help="Transport mode: http for remote nodes (no shared dir needed), local for API-host file queue",
    )
    parser.add_argument(
        "--operations-dir",
        default=None,
        help="0700 private queue directory shared with API (local transport only)",
    )
    parser.add_argument(
        "--state-root",
        default=None,
        help="0700 private host directory storing owned plugin receipts",
    )
    parser.add_argument(
        "--allowed-image-hosts",
        default=os.environ.get(
            "PLUGIN_DEPLOYER_ALLOWED_IMAGE_HOSTS", "ghcr.io,docker.io"
        ),
        help="Comma-separated allowed OCI registry hosts (e.g. ghcr.io,172.26.1.23:5050)",
    )
    parser.add_argument(
        "--docker-network",
        default=os.environ.get("PLUGIN_DEPLOYER_DOCKER_NETWORK", "yoao-plugins"),
        help="Explicit non-host Docker network for inference plugin containers",
    )
    parser.add_argument(
        "--allowed-ports",
        default=os.environ.get("PLUGIN_DEPLOYER_ALLOWED_PORTS", "18100-18120"),
        help="Comma-separated allowed host ports or ranges (e.g. 18100-18120)",
    )
    parser.add_argument(
        "--endpoint-host",
        default=os.environ.get("PLUGIN_DEPLOYER_ENDPOINT_HOST", "127.0.0.1"),
        help="Reachable host IP/DNS recorded in plugin endpoint URLs (e.g. 172.26.1.17)",
    )
    parser.add_argument(
        "--gpu-slots-file",
        default=None,
        help="Optional JSON file declaring available GPU slots",
    )
    parser.add_argument(
        "--gpu-node-name",
        default=None,
        help="When set without --gpu-slots-file, auto-discover GPUs via nvidia-smi under this node name",
    )
    parser.add_argument(
        "--gpu-verify-keyring-file",
        default=None,
        help="Optional JSON file mapping kid -> Ed25519 public key for CUDA inference plugins",
    )
    parser.add_argument(
        "--allowed-build-roots",
        default=None,
        help="Comma-separated allowlisted local source roots (defaults to PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS or controlled <state_root>/../packages)",
    )
    parser.add_argument(
        "--allowed-git-hosts",
        default=os.environ.get("PLUGIN_DEPLOYER_ALLOWED_GIT_HOSTS"),
        help="Comma-separated Git hosts for builds and uv snapshots (uv default: github.com; empty disables Git)",
    )
    parser.add_argument(
        "--build-push-registries",
        default="",
        help="Comma-separated OCI registries this node may push newly built plugin images to",
    )
    parser.add_argument(
        "--sdk-source-dir",
        default=None,
        help="Optional local packages/python-sdk override for yoao-sdk (defaults to PyPI)",
    )
    parser.add_argument(
        "--plugin-sdk-source-dir",
        default=None,
        help="Optional local Plugin-SDK packages/python override for yoao-plugin-sdk (defaults to PyPI)",
    )
    parser.add_argument(
        "--sdk-wheels-dir",
        default=None,
        help="Optional directory of pre-built first-party wheels to override PyPI packages",
    )
    parser.add_argument(
        "--acknowledge-job",
        action="append",
        default=[],
        help="Acknowledge an interrupted job UUID after host inspection",
    )
    parser.add_argument("--poll-interval", type=float, default=2.0)
    parser.add_argument(
        "--once", action="store_true", help="Run a single poll iteration and exit"
    )
    parser.add_argument(
        "--preflight-only",
        action="store_true",
        help="Verify non-root user, token permissions, Docker daemon, network, and allowed ports then exit",
    )
    parser.add_argument(
        "--allow-no-docker",
        action="store_true",
        help="Allow running in uv_venv-only mode when Docker daemon is unavailable",
    )

    args = parser.parse_args(argv)
    from yoao_host import read_paired_deployer_node, verify_plugin_deployer_preflight
    from yoao.contracts.inference.paths import YoaoPaths

    paths = YoaoPaths.default()
    args.state_root = Path(
        args.state_root
        or os.environ.get("PLUGIN_DEPLOYER_STATE_ROOT", "").strip()
        or paths.plugins_state_dir
    ).expanduser()

    if args.node_credential_file and args.token_file:
        parser.error("--token-file cannot override a configured node credential")

    if args.allowed_build_roots is not None:
        raw_build_roots = args.allowed_build_roots
    elif "PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS" in os.environ:
        raw_build_roots = os.environ["PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS"]
    else:
        default_pkg_dir = _safe_private_dir(
            args.state_root.absolute().parent / "packages"
        )
        raw_build_roots = str(default_pkg_dir)

    credential_file = (
        args.node_credential_file
        or args.token_file
        or deployer_cap_path(os.environ, runtime_cfg)
    )
    preflight_env: dict[str, str] = {
        "PLUGIN_DEPLOYER_DEPLOYMENT_NAME": args.deployment_name,
        "PLUGIN_DEPLOYER_STATE_ROOT": str(args.state_root),
        "PLUGIN_DEPLOYER_DOCKER_NETWORK": str(args.docker_network),
        "PLUGIN_DEPLOYER_ALLOWED_PORTS": str(args.allowed_ports),
    }
    credential_file = credential_file.expanduser().absolute()
    selector = (
        "PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE"
        if args.node_credential_file is not None
        else "YOAO_DEPLOYER_CAP_FILE"
    )
    preflight_env[selector] = str(credential_file)
    if raw_build_roots.strip():
        preflight_env["PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS"] = raw_build_roots.strip()
    env_allow_no_docker = os.environ.get(
        "PLUGIN_DEPLOYER_ALLOW_NO_DOCKER", ""
    ).strip().lower() in {"1", "true", "yes"} or (
        os.environ.get("PLUGIN_DEPLOYER_REQUIRE_DOCKER", "").strip().lower()
        in {"0", "false", "no"}
    )
    require_docker = not (args.allow_no_docker or env_allow_no_docker)
    preflight = verify_plugin_deployer_preflight(
        env_map=preflight_env,
        require_non_root=True,
        require_docker=require_docker,
        ensure_network=require_docker,
        runtime_config=runtime_cfg,
    )
    if args.preflight_only:
        sys.stdout.write(json.dumps(preflight, ensure_ascii=False, indent=2) + "\n")
        sys.stdout.flush()
        return 0 if preflight["ok"] else 1
    if not preflight["ok"]:
        sys.stderr.write(
            "plugin-deployer preflight failed: "
            + json.dumps(preflight, ensure_ascii=False)
            + "\n"
        )
        sys.stderr.flush()
        return 1

    allowed_hosts = [
        h.strip() for h in args.allowed_image_hosts.split(",") if h.strip()
    ]
    allowed_ports = parse_ports_spec(args.allowed_ports)

    if args.gpu_slots_file:

        def gpu_prober() -> Sequence[Mapping[str, Any]]:
            return _load_json_file(args.gpu_slots_file) or []
    else:
        gpu_node_label = args.gpu_node_name or args.deployment_name

        def gpu_prober() -> Sequence[Mapping[str, Any]]:
            return detect_nvidia_gpus(gpu_node_label)

    gpu_slots = list(gpu_prober())

    node_id = None
    if args.node_credential_file is not None:
        node = read_paired_deployer_node(
            credential_file, deployment=args.deployment_name
        )
        node_id = node.node_id
        token = node.token
    else:
        token = _read_private_token(credential_file)

    keyring_path = args.gpu_verify_keyring_file or os.environ.get(
        "GPU_LIFECYCLE_VERIFY_PUBLIC_KEYS_FILE"
    )
    windows_role = os.name == "nt" and os.environ.get("YOAO_RUNTIME") == "desktop"
    if not keyring_path and not windows_role:
        for candidate in (
            credential_file.parent / "gpu_lifecycle_verify_public_keys.json",
            credential_file.parent.parent.parent
            / "secrets"
            / "gpu_lifecycle_verify_public_keys.json",
            *(
                (runtime_cfg.secrets_dir / "gpu_lifecycle_verify_public_keys.json",)
                if runtime_cfg is not None
                else ()
            ),
        ):
            if candidate.is_file():
                keyring_path = str(candidate)
                break
    if windows_role and keyring_path:
        keyring = json.loads(os_primitives.read_private_bytes(keyring_path))
    else:
        keyring = _load_json_file(keyring_path) or {}
    client = _build_api_client(args.api_url, token)

    use_http = args.transport == "http" or (
        args.transport == "auto" and not args.operations_dir
    )
    store = None
    transport: JobTransport
    if use_http:
        transport = HttpApiJobTransport(args.api_url, token)
    else:
        from app.services.plugin_deploy_operations import (
            PluginDeployJobStore,
            plugin_deploy_operations_directory,
        )

        store = PluginDeployJobStore(
            args.operations_dir or plugin_deploy_operations_directory()
        )
        transport = LocalFileJobTransport(store, api_url=args.api_url, api_token=token)

    allowed_build_roots = [p.strip() for p in raw_build_roots.split(",") if p.strip()]
    allowed_git_hosts = (
        args.allowed_git_hosts.split(",")
        if args.allowed_git_hosts is not None
        else None
    )
    build_push_registries = [
        r.strip() for r in args.build_push_registries.split(",") if r.strip()
    ]

    runner = PluginDeployerRunner(
        deployment=args.deployment_name,
        api_url=args.api_url,
        store=store,
        transport=transport,
        state_root=args.state_root,
        allowed_image_hosts=allowed_hosts,
        docker_network=args.docker_network,
        allowed_ports=allowed_ports,
        available_gpus=gpu_slots,
        gpu_prober=gpu_prober,
        gpu_verify_keyring=keyring,
        endpoint_host=args.endpoint_host,
        api_client=client,
        api_token=token,
        node_id=node_id,
        allowed_build_roots=allowed_build_roots,
        allowed_git_hosts=allowed_git_hosts,
        build_push_registries=build_push_registries,
        sdk_source_dir=Path(args.sdk_source_dir) if args.sdk_source_dir else None,
        plugin_sdk_source_dir=Path(args.plugin_sdk_source_dir)
        if args.plugin_sdk_source_dir
        else None,
        sdk_wheels_dir=Path(args.sdk_wheels_dir) if args.sdk_wheels_dir else None,
    )
    runner.recover(acknowledged=args.acknowledge_job)
    if args.once:
        try:
            runner.poll_once()
        finally:
            runner.close_all_data_channels()
        return 0
    if threading.current_thread() is not threading.main_thread():
        runner.run_forever(poll_interval=args.poll_interval)
        return 0
    stopper = threading.Event()
    previous = signal.signal(signal.SIGTERM, lambda *_: stopper.set())
    try:
        runner.run_forever(poll_interval=args.poll_interval, stop_event=stopper)
    finally:
        signal.signal(signal.SIGTERM, previous)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
