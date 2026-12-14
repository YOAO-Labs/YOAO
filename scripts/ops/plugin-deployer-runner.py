#!/usr/bin/env python3
"""Restricted, explicitly deployed host runner for plugin container deployment and lifecycle."""

from __future__ import annotations

import argparse
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import threading
import time
from typing import Any
import uuid

REPO_ROOT = Path(__file__).resolve().parents[2]
for extra_path in (
    REPO_ROOT / "apps/api",
    REPO_ROOT / "packages/python-sdk/src",
):
    text = str(extra_path)
    if text not in sys.path:
        sys.path.insert(0, text)

from app.services.plugin_deploy_operations import (  # noqa: E402
    PluginDeployJobStore,
    TERMINAL_STATUSES,
    validate_digest_pinned_image,
)

_NETWORK_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
_DEPLOYMENT_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_GPU_UUID_RE = re.compile(
    r"^GPU-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)
TRAINER_MANIFEST_LABELS = ("io.yoao.plugin.manifest", "io.yoao.extension.manifest")


class DeployerRunnerError(RuntimeError):
    """Expected operational or validation failure recorded cleanly on the job."""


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
                "gpu_resource_id": f"{node_name}/gpu-{idx}",
                "physical_gpu_uuid": gpu_uuid,
                "name": gpu_name,
                "memory_mb": mem_mb,
            }
        )
    return slots


def _default_image_puller(image: str) -> None:
    proc = subprocess.run(
        ["docker", "--context", "default", "pull", image],
        capture_output=True,
        text=True,
        timeout=900,
        check=False,
    )
    if proc.returncode != 0:
        stderr = (proc.stderr or proc.stdout or "").strip()
        raise DeployerRunnerError(
            f"拉取镜像失败：{stderr[-300:] or 'docker pull error'}"
        )


def _safe_private_dir(path: Path) -> Path:
    abs_path = path.absolute()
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


class PluginDeployerRunner:
    """Controlled host runner executing allowlisted container plugin actions only."""

    def __init__(
        self,
        *,
        deployment: str,
        api_url: str,
        store: PluginDeployJobStore,
        state_root: Path,
        allowed_image_hosts: Sequence[str],
        docker_network: str,
        allowed_ports: Sequence[int],
        available_gpus: Sequence[Mapping[str, Any]] = (),
        gpu_verify_keyring: Mapping[str, str] | None = None,
        endpoint_host: str = "127.0.0.1",
        api_client: Any = None,
        runtime: Any = None,
        deployment_factory: Callable[[Path], Any] | None = None,
        image_puller: Callable[[str], None] | None = None,
        runner_id: str | None = None,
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

        self.deployment = deployment
        self.api_url = api_url.rstrip("/")
        self.store = store
        self.state_root = _safe_private_dir(Path(state_root))
        self.allowed_image_hosts = tuple(hosts)
        self.docker_network = docker_network
        self.allowed_ports = tuple(ports)
        self.available_gpus = [dict(slot) for slot in available_gpus]
        self.gpu_verify_keyring = dict(gpu_verify_keyring or {})
        self.endpoint_host = endpoint_host.strip() or "127.0.0.1"
        self.api_client = api_client
        self.runtime = runtime
        self._deployment_factory = deployment_factory
        self._image_puller = image_puller or _default_image_puller
        self.runner_id = runner_id or str(uuid.uuid4())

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

    def write_heartbeat(self) -> dict[str, Any]:
        owned = sorted(self.discover_owned_installations().keys())
        payload = {
            "timestamp": time.time(),
            "deployment": self.deployment,
            "runner_id": self.runner_id,
            "allowed_image_hosts": list(self.allowed_image_hosts),
            "docker_network": self.docker_network,
            "allowed_ports": list(self.allowed_ports),
            "available_gpus": list(self.available_gpus),
            "owned_installations": owned,
        }
        self.store.write("heartbeat.json", payload)
        return payload

    def recover(self, acknowledged: Sequence[str] = ()) -> None:
        ack_set = {str(uuid.UUID(x)) for x in acknowledged}
        with self.store.lock():
            for job in self.store.jobs():
                if job["status"] not in TERMINAL_STATUSES:
                    uncertain = job["status"] == "running"
                    self.store.event(
                        job,
                        job["phase"],
                        "宿主机部署程序曾中断；未自动重试，请核查宿主机容器状态后再恢复。"
                        if uncertain
                        else "未执行的部署任务已安全取消，可重新提交。",
                        status="interrupted",
                        kind="error",
                        uncertain=uncertain,
                    )
                if job["id"] in ack_set and job.get("requires_inspection"):
                    job["requires_inspection"] = False
                    self.store.write(f"{job['id']}.json", job)

    def _deploy_inference_container(self, job: dict[str, Any]) -> dict[str, Any]:
        payload = job["payload"]
        image = validate_digest_pinned_image(
            str(payload.get("image") or ""), self.allowed_image_hosts
        )
        host_port = int(payload["host_port"])
        if host_port not in self.allowed_ports:
            raise DeployerRunnerError(f"宿主端口 {host_port} 未在部署器白名单内")
        cpus = float(payload["cpus"])
        name = str(payload["name"]).strip()
        gpu_resource_id = payload.get("gpu_resource_id")
        physical_gpu_uuid = payload.get("physical_gpu_uuid")
        if gpu_resource_id or physical_gpu_uuid:
            matched = any(
                slot.get("gpu_resource_id") == gpu_resource_id
                and slot.get("physical_gpu_uuid") == physical_gpu_uuid
                for slot in self.available_gpus
            )
            if not matched:
                raise DeployerRunnerError("指定的 GPU 槽位不属于当前宿主机可用列表")

        self.store.event(job, "pulling", f"正在校验并拉取不可变推理镜像：{image}")
        runtime = self._runtime()
        try:
            runtime.inspect_image(image)
        except Exception:
            self._image_puller(image)

        from yoao.plugin_deployment import (
            LocalPluginDeploymentInput,
            inspect_image as inspect_plugin_image,
            resolve_local_plugin_config,
        )

        spec = LocalPluginDeploymentInput(
            name=name,
            url=f"http://{self.endpoint_host}:{host_port}",
            image=image,
            gpu_resource_id=gpu_resource_id,
            physical_gpu_uuid=physical_gpu_uuid,
            network=self.docker_network,
            host_port=host_port,
            cpus=cpus,
            gpu_verify_keyring=self.gpu_verify_keyring if physical_gpu_uuid else {},
            image_hosts=list(self.allowed_image_hosts),
        )
        resolved = resolve_local_plugin_config(spec, runtime=runtime)
        inspected_meta = inspect_plugin_image(image, runtime=runtime)

        self.store.event(
            job, "preparing", f"正在创建私有收据目录并向平台预留安装：{name}"
        )
        state_dir = _safe_private_dir(self.state_root / f"inst-{uuid.uuid4().hex[:12]}")
        deployment = self._make_deployment(state_dir)
        deployment.prepare(resolved.config)

        if payload.get("prepare_assets") and inspected_meta.get(
            "prepare_assets_command"
        ):
            self.store.event(
                job, "preparing", "正在执行插件镜像声明的受控模型资产准备步骤"
            )
            deployment.prepare_assets()

        run_qualify = bool(
            payload.get("run_qualify")
            and resolved.config.manifest.resource.device == "cuda"
        )
        if run_qualify:
            self.store.event(job, "qualifying", "正在运行受控 GPU 生命周期资格测试")
        else:
            self.store.event(
                job, "activating", "正在启动推理容器并等待平台健康检查激活"
            )

        activated = deployment.install(qualify=run_qualify)
        inst = activated.installation
        return {
            "installation_id": str(inst.installation_id),
            "plugin_id": inst.manifest.plugin_id,
            "status": inst.status,
            "revision": inst.revision,
            "needs_asset_approval": bool(inst.manifest.asset_manifest_sha256),
        }

    def _require_owned_deployment(self, installation_id: str) -> Any:
        normalized = str(uuid.UUID(str(installation_id)))
        owned = self.discover_owned_installations()
        state_dir = owned.get(normalized)
        if state_dir is None:
            raise DeployerRunnerError(
                f"当前宿主机部署器未纳管推理实例 {normalized} 的私有收据"
            )
        return self._make_deployment(state_dir)

    def _start_inference_container(self, job: dict[str, Any]) -> dict[str, Any]:
        inst_id = str(job["payload"]["installation_id"])
        deployment = self._require_owned_deployment(inst_id)
        self.store.event(
            job, "activating", "正在从已验证收据拉起推理容器并执行健康检查"
        )
        res = deployment.restart()
        inst = res.installation
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
        }

    def _stop_inference_container(self, job: dict[str, Any]) -> dict[str, Any]:
        inst_id = str(job["payload"]["installation_id"])
        deployment = self._require_owned_deployment(inst_id)
        self.store.event(job, "stopping", "正在排空在途推理请求并停止容器")
        res = deployment.disable()
        inst = res.installation
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
        }

    def _retire_inference_container(self, job: dict[str, Any]) -> dict[str, Any]:
        inst_id = str(job["payload"]["installation_id"])
        deployment = self._require_owned_deployment(inst_id)
        self.store.event(job, "retiring", "正在核验无依赖并退役清理推理容器")
        res = deployment.uninstall()
        inst = res.installation
        return {
            "installation_id": str(inst.installation_id),
            "status": inst.status,
            "revision": inst.revision,
        }

    def _onboard_trainer_container(self, job: dict[str, Any]) -> dict[str, Any]:
        from training_contract.trainer_plugin import (
            TrainerCapabilitiesV1,
            canonical_json_digest,
        )
        from yoao.container_runtime import OneShotContainerSpec

        if self.api_client is None:
            raise DeployerRunnerError("未配置平台 API 客户端，无法登记训练器")

        payload = job["payload"]
        image = validate_digest_pinned_image(
            str(payload.get("image") or ""), self.allowed_image_hosts
        )
        source_tier = str(payload.get("source_tier") or "third_party")
        auto_enable = bool(payload.get("auto_enable", False))

        self.store.event(job, "pulling", f"正在拉取并检验训练器镜像摘要：{image}")
        runtime = self._runtime()
        try:
            image_info = runtime.inspect_image(image)
        except Exception:
            self._image_puller(image)
            image_info = runtime.inspect_image(image)

        raw_manifest = None
        for label_key in TRAINER_MANIFEST_LABELS:
            if label_key in image_info.labels and image_info.labels[label_key]:
                raw_manifest = image_info.labels[label_key]
                break
        if not raw_manifest:
            raise DeployerRunnerError(
                "训练器镜像缺少 OCI 标签 io.yoao.plugin.manifest，无法自动解析训练器清单"
            )
        try:
            manifest = json.loads(raw_manifest)
        except ValueError as exc:
            raise DeployerRunnerError("训练器镜像 manifest 标签不是合法 JSON") from exc
        if (
            not isinstance(manifest, dict)
            or manifest.get("extension_point") != "trainer"
        ):
            raise DeployerRunnerError("镜像清单不是有效的 yoao-trainer/v1 训练器清单")
        manifest.pop("artifact", None)
        entrypoint = manifest.get("entrypoint")
        if (
            not isinstance(entrypoint, list)
            or not entrypoint
            or not all(isinstance(x, str) and x for x in entrypoint)
        ):
            raise DeployerRunnerError("训练器清单缺少有效的 entrypoint 声明")

        resource = (
            manifest.get("resource")
            if isinstance(manifest.get("resource"), dict)
            else {}
        )
        mem_mb = min(int(resource.get("memory_mb") or 1024), 4096)
        cpus = min(float(resource.get("cpus") or 1.0), 4.0)
        pids = int(resource.get("pids_limit") or 128)

        self.store.event(
            job,
            "describing",
            "正在 --network=none 断网容器中执行 describe 提取能力快照",
        )
        describe_spec = OneShotContainerSpec(
            image=image,
            command=tuple([*entrypoint, "describe"]),
            network="none",
            memory_mb=mem_mb,
            cpus=cpus,
            pids_limit=pids,
        )
        describe_out = runtime.run_oneshot(describe_spec)
        try:
            capabilities_raw = json.loads(describe_out)
            capabilities_model = TrainerCapabilitiesV1.model_validate(capabilities_raw)
        except Exception as exc:
            raise DeployerRunnerError(
                f"训练器 describe 输出不符合 yoao-trainer/v1 契约：{exc}"
            ) from exc

        self.store.event(
            job,
            "preparing",
            f"正在向平台登记训练器：{manifest.get('plugin_id')}",
        )
        registered = self.api_client.trainer_plugins.register(
            manifest,
            capabilities_model,
            execution_mode="container",
            source_tier=source_tier,
            artifact=image,
        )

        self.store.event(
            job,
            "qualifying",
            "正在 --network=none 隔离环境中运行复验冒烟测试并生成资格报告",
        )
        smoke_out = runtime.run_oneshot(describe_spec)
        smoke_caps = TrainerCapabilitiesV1.model_validate(json.loads(smoke_out))
        smoke_digest = canonical_json_digest(smoke_caps)
        if smoke_digest != registered.capabilities_digest:
            raise DeployerRunnerError(
                "隔离复验 describe 摘要与首次登记不一致，拒绝通过资格核验"
            )

        report = {
            "passed": True,
            "plugin_id": registered.plugin_id,
            "version": registered.version,
            "execution_mode": "container",
            "capabilities_digest": registered.capabilities_digest,
            "artifact": image,
            "image_id": image_info.image_id,
            "network_mode": "none",
            "verified_at": datetime.now(UTC).isoformat(),
            "checks": {
                "digest_pinned": True,
                "offline_describe_ok": True,
                "deterministic_capabilities_digest": True,
                "contract_validated": True,
            },
        }
        report_sha256 = canonical_json_digest(report)
        qualified = self.api_client.trainer_plugins.qualify(
            registered.plugin_id,
            expected_revision=registered.revision,
            qualification_report_sha256=report_sha256,
            qualification_report=report,
        )

        final_record = qualified
        if auto_enable:
            self.store.event(job, "activating", "资格核验已通过，正在自动启用训练器")
            final_record = self.api_client.trainer_plugins.enable(
                qualified.plugin_id,
                expected_revision=qualified.revision,
            )

        return {
            "plugin_id": final_record.plugin_id,
            "framework_id": final_record.framework_id,
            "status": final_record.status,
            "revision": final_record.revision,
        }

    def run_job(self, job: dict[str, Any]) -> dict[str, Any]:
        with self.store.lock():
            current = self.store.read(f"{job['id']}.json")
            if current["status"] != "queued" or not current.get("submitted"):
                return current
            if (
                current["deployment"] != self.deployment
                or current["runner_id"] != self.runner_id
            ):
                return current
            job = self.store.event(
                current, "validating", "宿主机部署器已领取任务并开始参数校验"
            )

        action = job["action"]
        try:
            if action == "deploy_inference_container":
                result = self._deploy_inference_container(job)
            elif action == "start_inference_container":
                result = self._start_inference_container(job)
            elif action == "stop_inference_container":
                result = self._stop_inference_container(job)
            elif action == "retire_inference_container":
                result = self._retire_inference_container(job)
            elif action == "onboard_trainer_container":
                result = self._onboard_trainer_container(job)
            else:
                raise DeployerRunnerError(f"不支持的部署动作：{action}")
            self.store.event(
                job,
                "complete",
                "部署任务执行完成。",
                status="succeeded",
                kind="success",
                result=result,
            )
            self.write_heartbeat()
            return job
        except Exception as exc:
            uncertain = job["phase"] in {
                "preparing",
                "activating",
                "stopping",
                "retiring",
            }
            self.store.event(
                job,
                job["phase"],
                f"执行失败：{exc}",
                status="failed",
                kind="error",
                uncertain=uncertain,
            )
            self.write_heartbeat()
            return job

    def poll_once(self) -> dict[str, Any] | None:
        self.write_heartbeat()
        queued = [
            job
            for job in self.store.jobs()
            if job["status"] == "queued"
            and job.get("submitted")
            and job["deployment"] == self.deployment
            and job["runner_id"] == self.runner_id
        ]
        if not queued:
            return None
        queued.sort(key=lambda j: j["created_at"])
        return self.run_job(queued[0])

    def run_forever(
        self, *, poll_interval: float = 2.0, stop_event: threading.Event | None = None
    ) -> None:
        stopper = stop_event or threading.Event()
        while not stopper.is_set():
            self.poll_once()
            stopper.wait(poll_interval)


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


def _build_api_client(api_url: str, token_file: str) -> Any:
    target = Path(token_file).absolute()
    st = target.lstat()
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or (st.st_mode & 0o077):
        raise PermissionError(
            f"Token file must be a 0600 regular non-symlink file: {target}"
        )
    token = target.read_text(encoding="utf-8").strip()
    if not token:
        raise ValueError("Token file is empty")
    from yoao import Client

    return Client(base_url=api_url, api_key=token)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Restricted host-side YOAO plugin container deployer runner"
    )
    parser.add_argument(
        "--deployment-name", required=True, help="Stable host deployment ID"
    )
    parser.add_argument(
        "--api-url", required=True, help="YOAO API origin, e.g. http://127.0.0.1:8000"
    )
    parser.add_argument(
        "--token-file", required=True, help="0600 file containing super_admin API key"
    )
    parser.add_argument(
        "--operations-dir",
        default=str(REPO_ROOT / "data/plugin-deployer"),
        help="0700 private queue directory shared with API",
    )
    parser.add_argument(
        "--state-root",
        default=str(REPO_ROOT / "data/plugin-deployer-state"),
        help="0700 private host directory storing owned plugin receipts",
    )
    parser.add_argument(
        "--allowed-image-hosts",
        required=True,
        help="Comma-separated allowed OCI registry hosts (e.g. ghcr.io,registry.internal.corp)",
    )
    parser.add_argument(
        "--docker-network",
        required=True,
        help="Explicit non-host Docker network for inference plugin containers",
    )
    parser.add_argument(
        "--allowed-ports",
        required=True,
        help="Comma-separated allowed host ports or ranges (e.g. 18100-18120)",
    )
    parser.add_argument(
        "--endpoint-host",
        default="127.0.0.1",
        help="Host address recorded in plugin installation endpoint URLs",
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
        "--acknowledge-job",
        action="append",
        default=[],
        help="Acknowledge an interrupted job UUID after host inspection",
    )
    parser.add_argument("--poll-interval", type=float, default=2.0)
    parser.add_argument(
        "--once", action="store_true", help="Run a single poll iteration and exit"
    )

    args = parser.parse_args(argv)
    allowed_hosts = [
        h.strip() for h in args.allowed_image_hosts.split(",") if h.strip()
    ]
    allowed_ports = parse_ports_spec(args.allowed_ports)

    if args.gpu_slots_file:
        gpu_slots = _load_json_file(args.gpu_slots_file) or []
    elif args.gpu_node_name:
        gpu_slots = detect_nvidia_gpus(args.gpu_node_name)
    else:
        gpu_slots = []

    keyring = _load_json_file(args.gpu_verify_keyring_file) or {}
    client = _build_api_client(args.api_url, args.token_file)
    store = PluginDeployJobStore(args.operations_dir)

    runner = PluginDeployerRunner(
        deployment=args.deployment_name,
        api_url=args.api_url,
        store=store,
        state_root=Path(args.state_root),
        allowed_image_hosts=allowed_hosts,
        docker_network=args.docker_network,
        allowed_ports=allowed_ports,
        available_gpus=gpu_slots,
        gpu_verify_keyring=keyring,
        endpoint_host=args.endpoint_host,
        api_client=client,
    )
    runner.recover(acknowledged=args.acknowledge_job)
    if args.once:
        runner.poll_once()
        return 0
    runner.run_forever(poll_interval=args.poll_interval)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
