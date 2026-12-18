"""Real validate-config + fixed-fixture train qualification harness for yoao-trainer/v1."""

from __future__ import annotations

import base64
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import threading
import time
from typing import Any, Literal

from yoao.container_runtime import ContainerMount, OneShotContainerSpec

_TINY_PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


class TrainerTrialError(RuntimeError):
    pass


class TrainerTrialOomError(TrainerTrialError):
    pass


class TrainerTrialCancelledError(TrainerTrialError):
    pass


@dataclass(frozen=True)
class TrialArtifactHash:
    path: str
    sha256: str
    size_bytes: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "path": self.path,
            "sha256": self.sha256,
            "size_bytes": self.size_bytes,
        }


def _sha256_file(path: Path) -> tuple[str, int]:
    h = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            h.update(chunk)
            size += len(chunk)
    return h.hexdigest(), size


def _safe_child_file(root: Path, rel_path: str) -> Path:
    if (
        not isinstance(rel_path, str)
        or not rel_path.strip()
        or rel_path.startswith("/")
    ):
        raise TrainerTrialError(f"非法的试训产物相对路径：{rel_path!r}")
    root_resolved = root.resolve()
    candidate = (root / rel_path).resolve()
    if root_resolved not in candidate.parents:
        raise TrainerTrialError(f"试训产物路径越界或包含符号链接逃逸：{rel_path!r}")
    if (root / rel_path).is_symlink():
        raise TrainerTrialError(f"试训产物禁止使用符号链接：{rel_path!r}")
    if not candidate.is_file():
        raise TrainerTrialError(f"声明的试训产物缺失：{rel_path!r}")
    return candidate


def _write_fixed_trial_fixture(
    input_dir: Path,
    *,
    framework_id: str,
    architecture: str,
    task: str,
    resume_checkpoint: str | None = None,
) -> Path:
    images_dir = input_dir / "images"
    images_dir.mkdir(parents=True, exist_ok=True)
    for idx in (1, 2):
        (images_dir / f"sample_{idx}.png").write_bytes(_TINY_PNG_BYTES)
    annotations = {
        "images": [
            {"id": 1, "file_name": "images/sample_1.png", "width": 1, "height": 1},
            {"id": 2, "file_name": "images/sample_2.png", "width": 1, "height": 1},
        ],
        "categories": [{"id": 1, "name": "object"}],
        "annotations": [
            {"id": 1, "image_id": 1, "category_id": 1, "bbox": [0, 0, 1, 1]},
            {"id": 2, "image_id": 2, "category_id": 1, "bbox": [0, 0, 1, 1]},
        ],
    }
    (input_dir / "annotations.json").write_text(
        json.dumps(annotations, indent=2), encoding="utf-8"
    )
    config = {
        "trial_mode": True,
        "framework_id": framework_id,
        "architecture": architecture,
        "task": task,
        "epochs": 1,
        "batch_size": 1,
        "imgsz": 32,
        "seed": 42,
        "publish_allowed": False,
        **({"resume_from_checkpoint": resume_checkpoint} if resume_checkpoint else {}),
    }
    config_path = input_dir / "config.json"
    config_path.write_text(json.dumps(config, indent=2), encoding="utf-8")
    return config_path


def verify_trial_output_directory(
    output_dir: Path, *, expected_resume: bool = False
) -> dict[str, Any]:
    events_path = output_dir / "events.jsonl"
    if not events_path.is_file() or events_path.is_symlink():
        raise TrainerTrialError("试训缺少 events.jsonl 训练过程日志，拒绝凭空通过")
    events_lines = [
        ln.strip()
        for ln in events_path.read_text(encoding="utf-8").splitlines()
        if ln.strip()
    ]
    if not events_lines:
        raise TrainerTrialError("试训 events.jsonl 为空，缺少真实训练证据")
    parsed_events: list[dict[str, Any]] = []
    for raw_line in events_lines:
        try:
            ev = json.loads(raw_line)
        except ValueError as exc:
            raise TrainerTrialError("试训 events.jsonl 包含非法 JSON 行") from exc
        if not isinstance(ev, dict):
            raise TrainerTrialError("试训 events.jsonl 行必须为 JSON 对象")
        parsed_events.append(ev)
    if not any(
        ev.get("type")
        in {"epoch", "step", "metric", "train_step", "progress", "checkpoint"}
        or "epoch" in ev
        or "loss" in ev
        for ev in parsed_events
    ):
        raise TrainerTrialError("试训 events.jsonl 未包含有效训练步或指标事件")
    events_sha256, _ = _sha256_file(events_path)

    result_path = output_dir / "result.json"
    if not result_path.is_file() or result_path.is_symlink():
        raise TrainerTrialError("试训缺少 result.json 结果清单")
    try:
        result_doc = json.loads(result_path.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise TrainerTrialError("试训 result.json 不是合法 JSON") from exc
    if not isinstance(result_doc, dict):
        raise TrainerTrialError("试训 result.json 必须为 JSON 对象")
    if result_doc.get("status") != "succeeded":
        raise TrainerTrialError(
            f"试训 result.json 状态非 succeeded：{result_doc.get('status')!r}"
        )
    if expected_resume and not bool(result_doc.get("resumed_from_checkpoint")):
        raise TrainerTrialError("断点恢复校验未确认从检查点续训")
    result_sha256, _ = _sha256_file(result_path)

    raw_weights = result_doc.get("weights")
    if not isinstance(raw_weights, list) or not raw_weights:
        raise TrainerTrialError("试训结果未声明任何权重产物，拒绝通过")
    verified_weights: list[dict[str, Any]] = []
    for item in raw_weights:
        if isinstance(item, str):
            rel = item
            declared_sha = None
        elif isinstance(item, Mapping):
            rel = str(item.get("path") or "")
            declared_sha = (
                str(item["sha256"]).strip().lower()
                if isinstance(item.get("sha256"), str) and item["sha256"].strip()
                else None
            )
        else:
            raise TrainerTrialError("试训权重项格式非法")
        target = _safe_child_file(output_dir, rel)
        actual_sha, size = _sha256_file(target)
        if size <= 0:
            raise TrainerTrialError(f"试训权重文件为空：{rel}")
        if declared_sha and declared_sha != actual_sha:
            raise TrainerTrialError(
                f"试训权重 {rel} 声明的 SHA-256 与实际文件不一致（疑似伪造结果）"
            )
        verified_weights.append(
            TrialArtifactHash(path=rel, sha256=actual_sha, size_bytes=size).to_dict()
        )

    raw_ckpts = result_doc.get("checkpoints") or []
    if not isinstance(raw_ckpts, list):
        raise TrainerTrialError("试训 checkpoints 字段格式非法")
    verified_ckpts: list[dict[str, Any]] = []
    for item in raw_ckpts:
        if isinstance(item, str):
            rel = item
            declared_sha = None
        elif isinstance(item, Mapping):
            rel = str(item.get("path") or "")
            declared_sha = (
                str(item["sha256"]).strip().lower()
                if isinstance(item.get("sha256"), str) and item["sha256"].strip()
                else None
            )
        else:
            raise TrainerTrialError("试训检查点项格式非法")
        target = _safe_child_file(output_dir, rel)
        actual_sha, size = _sha256_file(target)
        if size <= 0:
            raise TrainerTrialError(f"试训检查点文件为空：{rel}")
        if declared_sha and declared_sha != actual_sha:
            raise TrainerTrialError(
                f"试训检查点 {rel} 声明的 SHA-256 与实际文件不一致（疑似伪造结果）"
            )
        verified_ckpts.append(
            TrialArtifactHash(path=rel, sha256=actual_sha, size_bytes=size).to_dict()
        )

    loaded_members = [
        str(m).strip()
        for m in (result_doc.get("loaded_members") or [])
        if isinstance(m, str) and m.strip()
    ]
    return {
        "validate_config_ok": True,
        "real_train_ok": True,
        "exit_code": 0,
        "events_count": len(parsed_events),
        "events_sha256": events_sha256,
        "result_sha256": result_sha256,
        "weights": verified_weights,
        "checkpoints": verified_ckpts,
        "loaded_members": loaded_members,
        "trial_published": False,
        "resumed_from_checkpoint": bool(
            result_doc.get("resumed_from_checkpoint", False)
        ),
    }


def _run_local_isolated_command(
    argv: Sequence[str],
    *,
    cwd: Path,
    timeout_seconds: float = 120.0,
    cancel_event: threading.Event | None = None,
) -> tuple[int, str, str]:
    proc = subprocess.Popen(
        list(argv),
        cwd=str(cwd),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
        env={
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(cwd),
            "YOAO_TRIAL_MODE": "1",
        },
    )
    deadline = time.monotonic() + timeout_seconds
    try:
        while proc.poll() is None:
            if cancel_event is not None and cancel_event.is_set():
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait(timeout=5)
                raise TrainerTrialCancelledError("试训任务已被取消，子进程组已清理")
            if time.monotonic() > deadline:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait(timeout=5)
                raise TrainerTrialError("本地试训超时，子进程组已强制终止")
            time.sleep(0.05)
        out, err = proc.communicate(timeout=5)
        return int(proc.returncode or 0), out, err
    finally:
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


def run_trainer_trial_qualification(
    *,
    execution_mode: Literal["container", "local_process"],
    entrypoint: Sequence[str],
    framework_id: str,
    architecture: str,
    task: str,
    runtime: Any = None,
    image: str | None = None,
    package_dir: Path | None = None,
    memory_mb: int = 1024,
    cpus: float = 1.0,
    pids_limit: int = 128,
    timeout_seconds: float = 120.0,
    cancel_event: threading.Event | None = None,
    resume_checkpoint: str | None = None,
) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="yoao-trainer-trial-") as tmp_root:
        root = Path(tmp_root)
        input_dir = root / "input"
        output_dir = root / "output"
        input_dir.mkdir(mode=0o755)
        output_dir.mkdir(mode=0o700)
        config_path = _write_fixed_trial_fixture(
            input_dir,
            framework_id=framework_id,
            architecture=architecture,
            task=task,
            resume_checkpoint=resume_checkpoint,
        )

        if execution_mode == "container":
            if runtime is None or not image:
                raise TrainerTrialError("容器试训需要提供运行时与摘要镜像")
            mounts = (
                ContainerMount(source=input_dir, target="/input", readonly=True),
                ContainerMount(source=output_dir, target="/output", readonly=False),
            )
            validate_spec = OneShotContainerSpec(
                image=image,
                command=tuple(
                    [*entrypoint, "validate-config", "--config", "/input/config.json"]
                ),
                network="none",
                memory_mb=memory_mb,
                cpus=cpus,
                pids_limit=pids_limit,
                mounts=mounts,
            )
            val_out = runtime.run_oneshot(validate_spec)
            try:
                val_doc = (
                    json.loads(val_out)
                    if val_out and val_out.strip()
                    else {"valid": True}
                )
            except ValueError as exc:
                raise TrainerTrialError(
                    f"validate-config 输出不是合法 JSON：{exc}"
                ) from exc
            if isinstance(val_doc, dict) and val_doc.get("valid") is False:
                raise TrainerTrialError(
                    f"训练器配置校验失败：{val_doc.get('error') or val_doc}"
                )

            train_cmd = [
                *entrypoint,
                "train",
                "--config",
                "/input/config.json",
                "--input",
                "/input",
                "--output",
                "/output",
            ]
            if resume_checkpoint:
                train_cmd.extend(["--resume", resume_checkpoint])
            train_spec = OneShotContainerSpec(
                image=image,
                command=tuple(train_cmd),
                network="none",
                memory_mb=memory_mb,
                cpus=cpus,
                pids_limit=pids_limit,
                mounts=mounts,
            )
            runtime.run_oneshot(train_spec)
            evidence = verify_trial_output_directory(
                output_dir, expected_resume=bool(resume_checkpoint)
            )
            evidence["network_mode"] = "none"
            evidence["input_readonly"] = True
            return evidence

        if package_dir is None or not package_dir.is_dir():
            raise TrainerTrialError("本地可信包试训缺少有效的包目录")

        val_rc, val_out, val_err = _run_local_isolated_command(
            [*entrypoint, "validate-config", "--config", str(config_path)],
            cwd=package_dir,
            timeout_seconds=min(timeout_seconds, 30.0),
            cancel_event=cancel_event,
        )
        if val_rc != 0:
            raise TrainerTrialError(
                f"validate-config 失败（退出码 {val_rc}）：{val_err.strip() or val_out.strip()}"
            )

        train_argv = [
            *entrypoint,
            "train",
            "--config",
            str(config_path),
            "--input",
            str(input_dir),
            "--output",
            str(output_dir),
        ]
        if resume_checkpoint:
            train_argv.extend(["--resume", resume_checkpoint])
        rc, out, err = _run_local_isolated_command(
            train_argv,
            cwd=package_dir,
            timeout_seconds=timeout_seconds,
            cancel_event=cancel_event,
        )
        if rc in (137, -9):
            raise TrainerTrialOomError("试训进程因内存不足（OOM / SIGKILL）异常退出")
        if rc != 0:
            raise TrainerTrialError(
                f"真实试训失败（退出码 {rc}）：{err.strip() or out.strip()}"
            )
        evidence = verify_trial_output_directory(
            output_dir, expected_resume=bool(resume_checkpoint)
        )
        evidence["network_mode"] = "local_isolated_process"
        evidence["input_readonly"] = True
        return evidence
