"""Unified yoao-trainer/v1 validate-config + TrainSpecV1 trial qualification harness."""

from __future__ import annotations

import base64
from collections.abc import Callable, Sequence
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
from yoao.contracts.inference.os_primitives import (
    apply_posix_rlimit,
    current_uid_gid_spec,
    terminate_process_group,
)
import signal
import subprocess
import tempfile
import threading
import time
from typing import Any, Literal
import uuid

from yoao.contracts.training.input_membership import (
    SPLITS,
    contract_for,
    verify_receipt,
)
from yoao.contracts.training.trainer_plugin import (
    TRAINER_PROTOCOL_VERSION,
    TrainEventV1,
    TrainReceiptV1,
    TrainSpecV1,
    ValidateConfigResultV1,
    atomic_write_json,
    canonical_json_digest,
    trainer_entrypoint_digest,
)
from yoao.container_runtime import ContainerMount, OneShotContainerSpec

_TRIAL_IMAGE_SIZE = 32
_TINY_PNG_BYTES = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAK0lEQVR42u3NQQEAQAQAMC61OOKIdSX4bQWW1ROXXhwTCAQCgUAgEAgEWz5JeAIgOfH9hQAAAABJRU5ErkJggg=="
)

_TRIAL_DATASET_UUID = "00000000-0000-4000-8000-000000005b01"
_TRIAL_TRAIN_TASK_UUID = "00000000-0000-4000-8000-000000005b11"
_TRIAL_VAL_TASK_UUID = "00000000-0000-4000-8000-000000005b12"

_EXECUTABLE_NAME = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
_SHELL_EXECUTABLES = frozenset(
    {
        "sh",
        "bash",
        "dash",
        "ash",
        "zsh",
        "ksh",
        "fish",
        "csh",
        "tcsh",
        "cmd",
        "cmd.exe",
        "powershell",
        "pwsh",
        "env",
        "busybox",
        "toybox",
        "xargs",
        "sudo",
        "su",
        "doas",
        "nohup",
        "timeout",
        "setsid",
    }
)
_SAFE_PYTHON_FLAGS = frozenset({"-u", "-B", "-I", "-s", "-S", "-E", "-O", "-OO"})
_VALUE_PYTHON_FLAGS = frozenset({"-W", "-X"})
_FORBIDDEN_NODE_FLAGS = frozenset({"-e", "--eval", "-p", "--print"})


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


@dataclass(frozen=True)
class TrialFixtureBundle:
    run_id: str
    attempt_id: str
    input_dir: Path
    dataset_dir: Path
    validate_config_path: Path
    dataset_id: str
    dataset_sha256: str
    dataset_snapshot_digest: str
    classes_digest: str
    trial_config: dict[str, Any]
    config_digest: str
    fixture_manifest: dict[str, Any]


def _sha256_bytes(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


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
        or "\\" in rel_path
    ):
        raise TrainerTrialError(f"非法的试训产物相对路径：{rel_path!r}")
    parts = rel_path.split("/")
    if any(part in {"", ".", ".."} for part in parts):
        raise TrainerTrialError(f"试训产物路径越界或包含非法分段：{rel_path!r}")
    raw_candidate = root / rel_path
    if raw_candidate.is_symlink():
        raise TrainerTrialError(f"试训产物禁止使用符号链接：{rel_path!r}")
    root_resolved = root.resolve()
    candidate = raw_candidate.resolve()
    if root_resolved not in candidate.parents:
        raise TrainerTrialError(f"试训产物路径越界或包含符号链接逃逸：{rel_path!r}")
    if not candidate.is_file():
        raise TrainerTrialError(f"声明的试训产物缺失：{rel_path!r}")
    return candidate


def validate_trial_entrypoint(entrypoint: Sequence[str]) -> tuple[str, ...]:
    if (
        isinstance(entrypoint, (str, bytes))
        or not isinstance(entrypoint, Sequence)
        or not 1 <= len(entrypoint) <= 64
    ):
        raise TrainerTrialError("训练器 entrypoint 必须为 1..64 个非空参数")
    items: list[str] = []
    for arg in entrypoint:
        if (
            not isinstance(arg, str)
            or not arg
            or not arg.strip()
            or any(ch in arg for ch in "\x00\r\n")
        ):
            raise TrainerTrialError("训练器 entrypoint 参数必须为单行非空字符串")
        items.append(arg)
    head = items[0]
    if os.path.isabs(head):
        head_path = Path(head)
        if ".." in head_path.parts or not _EXECUTABLE_NAME.fullmatch(head_path.name):
            raise TrainerTrialError("训练器 entrypoint 可执行文件路径不安全")
        head_name = head_path.name.lower()
    else:
        if _EXECUTABLE_NAME.fullmatch(head) is None:
            raise TrainerTrialError("训练器 entrypoint 可执行文件名不合法")
        head_name = head.lower()
    for suffix in (".exe", ".cmd", ".bat"):
        if head_name.endswith(suffix):
            head_name = head_name[: -len(suffix)]
            break
    if not head_name or head_name in _SHELL_EXECUTABLES:
        raise TrainerTrialError("训练器 entrypoint 禁止调用 shell 或包装解释器")
    if head_name.startswith("python") or head_name.startswith("pypy"):
        args = items[1:]
        idx = 0
        while idx < len(args):
            arg = args[idx]
            if arg == "--" or not arg.startswith("-"):
                break
            if arg == "-m":
                if idx + 1 >= len(args) or args[idx + 1].startswith("-"):
                    raise TrainerTrialError("python -m 必须指定模块名")
                break
            if arg in _VALUE_PYTHON_FLAGS:
                if idx + 1 >= len(args):
                    raise TrainerTrialError(f"解释器参数 {arg} 缺少取值")
                idx += 2
                continue
            if arg in _SAFE_PYTHON_FLAGS:
                idx += 1
                continue
            raise TrainerTrialError(
                "训练器 entrypoint 禁止使用 python -c 或不受支持的解释器选项"
            )
    elif head_name in {"node", "nodejs"}:
        for arg in items[1:]:
            if arg == "--" or not arg.startswith("-"):
                break
            if arg.split("=", 1)[0] in _FORBIDDEN_NODE_FLAGS:
                raise TrainerTrialError("训练器 entrypoint 禁止使用内联 node 执行参数")
    return tuple(items)


def write_fixed_trial_fixture(
    input_dir: Path,
    *,
    framework_id: str,
    architecture: str,
    task: str,
    dataset_contract: str = "ultralytics-bbox-1",
    run_id: str | None = None,
    attempt_id: str | None = None,
    epochs: int = 1,
    resume_source_path: Path | None = None,
) -> TrialFixtureBundle:
    resolved_run_id = run_id or str(uuid.uuid4())
    resolved_attempt_id = attempt_id or str(uuid.uuid4())
    dataset_dir = input_dir / "dataset"
    label_bytes = (
        b"0 0.25 0.25 0.75 0.25 0.75 0.75 0.25 0.75\n"
        if task == "segment"
        else b"0 0.5 0.5 0.5 0.5\n"
    )
    img_sha = _sha256_bytes(_TINY_PNG_BYTES)
    lbl_sha = _sha256_bytes(label_bytes)

    for split, stem in (("train", "sample_1"), ("val", "sample_2")):
        img_dir = dataset_dir / "images" / split
        lbl_dir = dataset_dir / "labels" / split
        img_dir.mkdir(parents=True, exist_ok=True)
        lbl_dir.mkdir(parents=True, exist_ok=True)
        (img_dir / f"{stem}.png").write_bytes(_TINY_PNG_BYTES)
        (lbl_dir / f"{stem}.txt").write_bytes(label_bytes)

    classes = ["object"]
    classes_digest = canonical_json_digest(classes)
    samples = [
        {
            "task_id": _TRIAL_TRAIN_TASK_UUID,
            "split": "train",
            "image_path": "images/train/sample_1.png",
            "label_path": "labels/train/sample_1.txt",
            "sha256": img_sha,
            "label_sha256": lbl_sha,
            "width": _TRIAL_IMAGE_SIZE,
            "height": _TRIAL_IMAGE_SIZE,
            "size_bytes": len(_TINY_PNG_BYTES),
        },
        {
            "task_id": _TRIAL_VAL_TASK_UUID,
            "split": "val",
            "image_path": "images/val/sample_2.png",
            "label_path": "labels/val/sample_2.txt",
            "sha256": img_sha,
            "label_sha256": lbl_sha,
            "width": _TRIAL_IMAGE_SIZE,
            "height": _TRIAL_IMAGE_SIZE,
            "size_bytes": len(_TINY_PNG_BYTES),
        },
    ]
    dataset_snapshot_digest = canonical_json_digest(
        {"classes": classes, "samples": samples, "task": task}
    )
    validation_digest = canonical_json_digest(
        {"classes": classes, "val_samples": [samples[1]], "task": task}
    )
    is_segment = task == "segment"
    canonical_bridge = (
        "ultralytics-simple-polygon-1" if is_segment else "ultralytics-bbox-1"
    )
    bridge = (
        canonical_bridge
        if not dataset_contract or dataset_contract == "ultralytics-yolo-1"
        else dataset_contract
    )
    fixture_manifest: dict[str, Any] = {
        "schema": 3,
        "task": task,
        "media_type": "image",
        "format": "ultralytics-yolo",
        "geometry": "normalized-simple-polygon" if is_segment else "normalized-bbox",
        "bridge": bridge,
        "classes": classes,
        "samples": samples,
        "content_digest": dataset_snapshot_digest,
        "validation_digest": validation_digest,
    }
    atomic_write_json(dataset_dir / "manifest.json", fixture_manifest)
    atomic_write_json(dataset_dir / "classes.json", classes)

    annotations = {
        "images": [
            {
                "id": 1,
                "file_name": "images/train/sample_1.png",
                "width": _TRIAL_IMAGE_SIZE,
                "height": _TRIAL_IMAGE_SIZE,
            },
            {
                "id": 2,
                "file_name": "images/val/sample_2.png",
                "width": _TRIAL_IMAGE_SIZE,
                "height": _TRIAL_IMAGE_SIZE,
            },
        ],
        "categories": [{"id": 1, "name": "object"}],
        "annotations": [
            {"id": 1, "image_id": 1, "category_id": 1, "bbox": [8, 8, 16, 16]},
            {"id": 2, "image_id": 2, "category_id": 1, "bbox": [8, 8, 16, 16]},
        ],
    }
    atomic_write_json(dataset_dir / "annotations.json", annotations)
    (dataset_dir / "data.yaml").write_text(
        "train: images/train\nval: images/val\nnames: ['object']\n",
        encoding="utf-8",
    )

    if resume_source_path is not None:
        if not resume_source_path.is_file() or resume_source_path.is_symlink():
            raise TrainerTrialError("试训断点恢复源文件不存在或为符号链接")
        (input_dir / "resume.pt").write_bytes(resume_source_path.read_bytes())

    dataset_sha256 = canonical_json_digest(
        {"fixture": "yoao-trainer-trial-v1", "manifest": fixture_manifest}
    )
    input_contract = contract_for(fixture_manifest)
    parameters: dict[str, Any] = {
        "epochs": int(epochs),
        "batch": 1,
        "imgsz": 128,
        "seed": 42,
    }
    trial_config: dict[str, Any] = {
        "adapter_revision": 3,
        "trainer_protocol": TRAINER_PROTOCOL_VERSION,
        "trial_mode": True,
        "publish_allowed": False,
        "run_purpose": "trainer_trial",
        "framework": framework_id,
        "architecture_id": architecture,
        "task": task,
        "dataset_contract": dataset_contract,
        "dataset_id": _TRIAL_DATASET_UUID,
        "dataset_sha256": dataset_sha256,
        "dataset_digest": dataset_snapshot_digest,
        "validation_digest": validation_digest,
        "classes": classes,
        "parameters": parameters,
        "input_contract": input_contract,
    }
    config_digest = canonical_json_digest(trial_config)
    atomic_write_json(
        input_dir / "dataset-identity.json",
        {
            "dataset_id": _TRIAL_DATASET_UUID,
            "dataset_sha256": dataset_sha256,
            "dataset_digest": dataset_snapshot_digest,
        },
    )
    validate_config_payload = {
        "protocol_version": TRAINER_PROTOCOL_VERSION,
        "framework_id": framework_id,
        "task": task,
        "architecture_id": architecture,
        "dataset_contract": dataset_contract,
        "parameters": parameters,
    }
    validate_config_path = input_dir / "validate-config.json"
    atomic_write_json(validate_config_path, validate_config_payload)

    return TrialFixtureBundle(
        run_id=resolved_run_id,
        attempt_id=resolved_attempt_id,
        input_dir=input_dir,
        dataset_dir=dataset_dir,
        validate_config_path=validate_config_path,
        dataset_id=_TRIAL_DATASET_UUID,
        dataset_sha256=dataset_sha256,
        dataset_snapshot_digest=dataset_snapshot_digest,
        classes_digest=classes_digest,
        trial_config=trial_config,
        config_digest=config_digest,
        fixture_manifest=fixture_manifest,
    )


def parse_validate_config_stdout(raw_stdout: str) -> ValidateConfigResultV1:
    cleaned = (raw_stdout or "").strip()
    if not cleaned:
        raise TrainerTrialError(
            "validate-config 输出为空，未返回 ValidateConfigResultV1"
        )
    try:
        parsed = json.loads(cleaned)
    except ValueError as exc:
        raise TrainerTrialError(f"validate-config 输出不是合法 JSON：{exc}") from exc
    try:
        result = ValidateConfigResultV1.model_validate(parsed)
    except Exception as exc:
        raise TrainerTrialError(
            f"validate-config 输出不符合 yoao-trainer/v1 ValidateConfigResultV1 契约：{exc}"
        ) from exc
    if not result.valid:
        issues_msg = "; ".join(f"{iss.code}: {iss.message}" for iss in result.issues)
        raise TrainerTrialError(f"训练器配置校验未通过：{issues_msg}")
    return result


def build_trial_train_spec(
    fixture: TrialFixtureBundle,
    *,
    execution_mode: Literal["container", "local_process"],
    validated_config: ValidateConfigResultV1,
    has_resume_checkpoint: bool = False,
    base_weights_path: str | None = None,
) -> TrainSpecV1:
    effective_params = dict(fixture.trial_config["parameters"])
    if validated_config.effective_values:
        effective_params.update(validated_config.effective_values)
    dataset_dir_str = (
        "/work/input/dataset"
        if execution_mode == "container"
        else str(fixture.dataset_dir.resolve())
    )
    resume_path_str: str | None = None
    if has_resume_checkpoint:
        resume_path_str = (
            "/work/input/resume.pt"
            if execution_mode == "container"
            else str((fixture.input_dir / "resume.pt").resolve())
        )
    spec = TrainSpecV1(
        protocol_version=TRAINER_PROTOCOL_VERSION,
        run_id=fixture.run_id,
        attempt_id=fixture.attempt_id,
        framework_id=str(fixture.trial_config["framework"]),
        task=str(fixture.trial_config["task"]),
        architecture_id=str(fixture.trial_config["architecture_id"]),
        dataset_contract=str(fixture.trial_config["dataset_contract"]),
        dataset_dir=dataset_dir_str,
        dataset_snapshot_digest=fixture.dataset_snapshot_digest,
        config_digest=fixture.config_digest,
        classes_digest=fixture.classes_digest,
        schema_id=validated_config.schema_id,
        schema_digest=validated_config.schema_digest,
        parameters=effective_params,
        base_weights_path=base_weights_path,
        resume_checkpoint_path=resume_path_str,
        init_weights_path=None,
        native_budget=None,
    )
    atomic_write_json(fixture.input_dir / "spec.json", spec)
    return spec


def set_tree_readonly(root: Path, *, readonly: bool) -> None:
    if not root.exists():
        return
    if readonly:
        for dirpath, _dirnames, filenames in os.walk(root, topdown=False):
            dpath = Path(dirpath)
            for fname in filenames:
                fpath = dpath / fname
                if not fpath.is_symlink():
                    fpath.chmod(0o444)
            if not dpath.is_symlink():
                dpath.chmod(0o555)
    else:
        for dirpath, _dirnames, filenames in os.walk(root, topdown=True):
            dpath = Path(dirpath)
            if not dpath.is_symlink():
                dpath.chmod(0o755)
            for fname in filenames:
                fpath = dpath / fname
                if not fpath.is_symlink():
                    fpath.chmod(0o644)


def verify_trial_output_directory(
    output_dir: Path,
    *,
    trial_config: dict[str, Any] | None = None,
    run_id: str | None = None,
    attempt_id: str | None = None,
    expected_resume: bool = False,
) -> dict[str, Any]:
    events_path = output_dir / "events.jsonl"
    if not events_path.is_file() or events_path.is_symlink():
        raise TrainerTrialError(
            "试训缺少合法的 events.jsonl 训练过程日志，拒绝凭空通过"
        )
    events_lines = [
        ln.strip()
        for ln in events_path.read_text(encoding="utf-8").splitlines()
        if ln.strip()
    ]
    if not events_lines:
        raise TrainerTrialError("试训 events.jsonl 为空，缺少真实训练证据")

    parsed_events: list[TrainEventV1] = []
    last_seq = 0
    for raw_line in events_lines:
        try:
            raw_obj = json.loads(raw_line)
        except ValueError as exc:
            raise TrainerTrialError("试训 events.jsonl 包含非法 JSON 行") from exc
        try:
            ev = TrainEventV1.model_validate(raw_obj)
        except Exception as exc:
            raise TrainerTrialError(
                f"试训 events.jsonl 不符合 TrainEventV1 契约：{exc}"
            ) from exc
        if ev.seq <= last_seq:
            raise TrainerTrialError(
                f"试训 events.jsonl 的 seq 必须严格递增（上一条 {last_seq}，当前 {ev.seq}）"
            )
        last_seq = ev.seq
        parsed_events.append(ev)

    if not any(ev.kind in {"epoch", "progress", "checkpoint"} for ev in parsed_events):
        raise TrainerTrialError(
            "试训 events.jsonl 未包含有效训练步、轮次或检查点事件（TrainEventV1.kind）"
        )
    events_sha256, _ = _sha256_file(events_path)

    result_path = output_dir / "result.json"
    if not result_path.is_file() or result_path.is_symlink():
        raise TrainerTrialError("试训缺少合法的 result.json 终态回执")
    try:
        raw_result = json.loads(result_path.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise TrainerTrialError("试训 result.json 不是合法 JSON") from exc
    try:
        receipt = TrainReceiptV1.model_validate(raw_result)
    except Exception as exc:
        raise TrainerTrialError(
            f"试训 result.json 不符合 TrainReceiptV1 契约：{exc}"
        ) from exc
    if receipt.status != "succeeded":
        raise TrainerTrialError(
            f"试训 TrainReceiptV1 状态非 succeeded：{receipt.status!r} "
            f"({receipt.failure_code or ''} {receipt.failure_message or ''})".strip()
        )
    result_sha256, _ = _sha256_file(result_path)

    verified_weights: list[dict[str, Any]] = []
    verified_ckpts: list[dict[str, Any]] = []
    verified_metrics: list[dict[str, Any]] = []
    membership_artifact_path: Path | None = None

    for artifact in receipt.artifacts:
        target = _safe_child_file(output_dir, artifact.filename)
        actual_sha, actual_size = _sha256_file(target)
        if actual_size <= 0:
            raise TrainerTrialError(f"声明的试训产物文件为空：{artifact.filename}")
        if actual_size != artifact.size_bytes:
            raise TrainerTrialError(
                f"试训产物 {artifact.filename} 声明大小 ({artifact.size_bytes}) 与实际字节数 ({actual_size}) 不一致"
            )
        if actual_sha != artifact.sha256:
            raise TrainerTrialError(
                f"试训产物 {artifact.filename} 声明的 SHA-256 与实际文件不一致（疑似伪造结果）"
            )
        entry = TrialArtifactHash(
            path=artifact.filename,
            sha256=actual_sha,
            size_bytes=actual_size,
        ).to_dict()
        if artifact.role == "weights":
            verified_weights.append(entry)
        elif artifact.role == "checkpoint":
            verified_ckpts.append(entry)
        elif artifact.role == "metrics":
            verified_metrics.append(entry)
        elif artifact.role == "input_membership":
            if artifact.filename != "input-membership.json":
                raise TrainerTrialError(
                    "input_membership 角色产物文件名必须为 input-membership.json"
                )
            membership_artifact_path = target

    if not verified_weights:
        raise TrainerTrialError(
            "试训 TrainReceiptV1.artifacts 未声明任何 weights 权重产物，拒绝通过"
        )

    if membership_artifact_path is None:
        raise TrainerTrialError(
            "试训 TrainReceiptV1.artifacts 缺少 input-membership.json 实际加载样本成员回执"
        )
    try:
        membership_doc = json.loads(
            membership_artifact_path.read_text(encoding="utf-8")
        )
    except ValueError as exc:
        raise TrainerTrialError("input-membership.json 不是合法 JSON") from exc

    loaded_members: list[str] = []
    members_digest: str | None = None
    if trial_config is not None and run_id is not None and attempt_id is not None:
        try:
            verified_membership = verify_receipt(
                membership_doc, trial_config, run_id, attempt_id
            )
        except ValueError as exc:
            raise TrainerTrialError(f"试训实际加载成员校验失败：{exc}") from exc
        members_digest = verified_membership["members_digest"]
    else:
        if not isinstance(membership_doc, dict) or not isinstance(
            membership_doc.get("members"), dict
        ):
            raise TrainerTrialError("input-membership.json 缺少 members 分区明细")
        raw_digest = membership_doc.get("members_digest")
        if not isinstance(raw_digest, str) or len(raw_digest) != 64:
            raise TrainerTrialError("input-membership.json 缺少合法的 members_digest")
        members_digest = raw_digest

    raw_members = membership_doc.get("members", {})
    for split in SPLITS:
        rows = raw_members.get(split) or []
        if not isinstance(rows, list) or not rows:
            raise TrainerTrialError(f"input-membership.json 分区 {split} 为空")
        for row in rows:
            if isinstance(row, dict) and isinstance(row.get("task_id"), str):
                loaded_members.append(f"{split}:{row['task_id']}")
    if not loaded_members:
        raise TrainerTrialError("试训未记录任何实际加载样本成员")

    resumed_confirmed = any(
        bool(ev.detail.get("resumed_from_checkpoint")) or ev.phase == "resumed"
        for ev in parsed_events
    )
    if expected_resume and not resumed_confirmed:
        raise TrainerTrialError("断点恢复试训未在 TrainEventV1 事件中确认从检查点续训")

    return {
        "protocol_version": TRAINER_PROTOCOL_VERSION,
        "validate_config_ok": True,
        "real_train_ok": True,
        "exit_code": 0,
        "events_count": len(parsed_events),
        "events_sha256": events_sha256,
        "result_sha256": result_sha256,
        "weights": verified_weights,
        "checkpoints": verified_ckpts,
        "metrics": verified_metrics,
        "loaded_members": loaded_members,
        "members_digest": members_digest,
        "trial_published": False,
        "resumed_from_checkpoint": resumed_confirmed,
    }


def _live_pgid_members(pgid: int) -> list[int]:
    """Return PIDs still alive in process group pgid (Linux /proc or killpg fallback)."""
    proc_root = Path("/proc")
    if proc_root.is_dir():
        alive: list[int] = []
        for entry in proc_root.iterdir():
            if not entry.name.isdigit():
                continue
            pid = int(entry.name)
            try:
                stat_text = (entry / "stat").read_text(encoding="utf-8")
                rparen = stat_text.rfind(")")
                if rparen != -1:
                    state_char = stat_text[rparen + 2 : rparen + 3]
                    if state_char == "Z":
                        continue
                if os.getpgid(pid) == pgid:
                    alive.append(pid)
            except (OSError, ValueError):
                continue
        return alive
    killpg = getattr(os, "killpg", None)
    if killpg is not None:
        try:
            killpg(pgid, 0)
            return [pgid]
        except ProcessLookupError:
            return []
        except PermissionError:
            return [pgid]
    try:
        os.kill(pgid, 0)
        return [pgid]
    except OSError:
        return []


def _terminate_process_tree(proc: subprocess.Popen[str]) -> None:
    pgid = proc.pid
    kill_sig = getattr(signal, "SIGKILL", signal.SIGTERM)
    for sig, grace in (
        (signal.SIGINT, 1.0),
        (signal.SIGTERM, 2.0),
        (kill_sig, 2.0),
    ):
        if not _live_pgid_members(pgid):
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
            return
        terminate_process_group(pgid, pgid=pgid, sig=sig)
        deadline = time.monotonic() + grace
        while time.monotonic() < deadline:
            proc.poll()
            if not _live_pgid_members(pgid):
                try:
                    proc.wait(timeout=1.0)
                except subprocess.TimeoutExpired:
                    pass
                return
            time.sleep(0.03)
    if _live_pgid_members(pgid):
        raise TrainerTrialError("试训子进程树未能完全终止，拒绝释放资源")


def _run_local_isolated_command(
    argv: Sequence[str],
    *,
    cwd: Path,
    memory_mb: int | None = None,
    timeout_seconds: float = 120.0,
    cancel_event: threading.Event | None = None,
) -> tuple[int, str, str]:
    def _preexec() -> None:
        if memory_mb is not None and memory_mb >= 64:
            limit_bytes = max(int(memory_mb) * 8, 2048) * 1024 * 1024
            try:
                import resource as _resource

                _soft, hard = _resource.getrlimit(_resource.RLIMIT_AS)
                if hard == _resource.RLIM_INFINITY or limit_bytes <= hard:
                    apply_posix_rlimit("RLIMIT_AS", limit_bytes, hard)
            except (ImportError, OSError, ValueError):
                pass

    proc = subprocess.Popen(
        list(argv),
        cwd=str(cwd),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
        preexec_fn=_preexec if os.name == "posix" else None,
        env={
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(cwd),
            "CUDA_VISIBLE_DEVICES": "",
            "NVIDIA_VISIBLE_DEVICES": "void",
        },
    )
    pgid = proc.pid
    deadline = time.monotonic() + timeout_seconds
    try:
        while proc.poll() is None:
            if cancel_event is not None and cancel_event.is_set():
                _terminate_process_tree(proc)
                raise TrainerTrialCancelledError("试训任务已被取消，子进程组已清理")
            if time.monotonic() > deadline:
                _terminate_process_tree(proc)
                raise TrainerTrialError("本地试训超时，子进程组已强制终止")
            time.sleep(0.05)
        out, err = proc.communicate(timeout=5)
        _terminate_process_tree(proc)
        return int(proc.returncode or 0), out, err
    finally:
        if proc.poll() is None or _live_pgid_members(pgid):
            terminate_process_group(
                pgid, pgid=pgid, sig=getattr(signal, "SIGKILL", signal.SIGTERM)
            )


def run_trainer_trial_qualification(
    *,
    execution_mode: Literal["container", "local_process"],
    entrypoint: Sequence[str],
    framework_id: str,
    architecture: str,
    task: str,
    dataset_contract: str = "ultralytics-bbox-1",
    runtime: Any = None,
    image: str | None = None,
    package_dir: Path | None = None,
    memory_mb: int = 1024,
    cpus: float = 1.0,
    pids_limit: int = 128,
    timeout_seconds: float = 120.0,
    cancel_event: threading.Event | None = None,
    resume_checkpoint: str | Path | None = None,
    executor_dispatcher: Callable[..., dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Execute one yoao-trainer/v1 trial (validate-config + train --spec --output)."""
    validated_entrypoint = validate_trial_entrypoint(entrypoint)
    if executor_dispatcher is not None:
        return executor_dispatcher(
            execution_mode=execution_mode,
            entrypoint=list(validated_entrypoint),
            framework_id=framework_id,
            architecture=architecture,
            task=task,
            dataset_contract=dataset_contract,
            image=image,
            package_dir=package_dir,
            memory_mb=memory_mb,
            cpus=cpus,
            pids_limit=pids_limit,
            timeout_seconds=timeout_seconds,
        )

    resume_src: Path | None = None
    if resume_checkpoint is not None:
        candidate_ckpt = Path(resume_checkpoint)
        if package_dir is not None and not candidate_ckpt.is_absolute():
            candidate_ckpt = (package_dir / candidate_ckpt).resolve()
        resume_src = candidate_ckpt

    with tempfile.TemporaryDirectory(prefix="yoao-trainer-trial-") as tmp_root:
        root = Path(tmp_root)
        input_dir = root / "input"
        output_dir = root / "output"
        input_dir.mkdir(mode=0o755)
        output_dir.mkdir(mode=0o700)
        try:
            fixture = write_fixed_trial_fixture(
                input_dir,
                framework_id=framework_id,
                architecture=architecture,
                task=task,
                dataset_contract=dataset_contract,
                epochs=2 if resume_src is not None else 1,
                resume_source_path=resume_src,
            )

            if execution_mode == "container":
                if runtime is None or not image:
                    raise TrainerTrialError("容器试训需要提供运行时与摘要锁定镜像")
                mounts = (
                    ContainerMount(
                        source=input_dir.resolve(),
                        target="/work/input",
                        readonly=True,
                    ),
                    ContainerMount(
                        source=output_dir.resolve(),
                        target="/work/output",
                        readonly=False,
                    ),
                )
                container_user = current_uid_gid_spec() or "1000:1000"
                validate_spec = OneShotContainerSpec(
                    image=image,
                    command=(
                        *validated_entrypoint,
                        "validate-config",
                        "--spec",
                        "/work/input/validate-config.json",
                    ),
                    network="none",
                    memory_mb=memory_mb,
                    cpus=cpus,
                    user=container_user,
                    pids_limit=pids_limit,
                    mounts=mounts,
                )
                val_out = runtime.run_oneshot(validate_spec)
                val_result = parse_validate_config_stdout(val_out)
                train_spec_model = build_trial_train_spec(
                    fixture,
                    execution_mode="container",
                    validated_config=val_result,
                    has_resume_checkpoint=resume_src is not None,
                )
                train_container_spec = OneShotContainerSpec(
                    image=image,
                    command=(
                        *validated_entrypoint,
                        "train",
                        "--spec",
                        "/work/input/spec.json",
                        "--output",
                        "/work/output",
                    ),
                    network="none",
                    memory_mb=memory_mb,
                    cpus=cpus,
                    user=container_user,
                    pids_limit=pids_limit,
                    mounts=mounts,
                )
                runtime.run_oneshot(train_container_spec)
                evidence = verify_trial_output_directory(
                    output_dir,
                    trial_config=fixture.trial_config,
                    run_id=fixture.run_id,
                    attempt_id=fixture.attempt_id,
                    expected_resume=resume_src is not None,
                )
                evidence["schema_id"] = train_spec_model.schema_id
                evidence["schema_digest"] = train_spec_model.schema_digest
                evidence["network_mode"] = "none"
                evidence["input_readonly"] = True
                return evidence

            if package_dir is None or not package_dir.is_dir():
                raise TrainerTrialError("本地可信包试训缺少有效的包目录")

            val_rc, val_out, val_err = _run_local_isolated_command(
                [
                    *validated_entrypoint,
                    "validate-config",
                    "--spec",
                    str(fixture.validate_config_path),
                ],
                cwd=package_dir,
                memory_mb=memory_mb,
                timeout_seconds=min(timeout_seconds, 30.0),
                cancel_event=cancel_event,
            )
            if val_rc in (137, -9):
                raise TrainerTrialOomError(
                    "validate-config 进程因内存不足（OOM / SIGKILL）异常退出"
                )
            if val_rc != 0:
                raise TrainerTrialError(
                    f"validate-config 失败（退出码 {val_rc}）：{val_err.strip() or val_out.strip()}"
                )
            val_result = parse_validate_config_stdout(val_out)

            train_spec_model = build_trial_train_spec(
                fixture,
                execution_mode="local_process",
                validated_config=val_result,
                has_resume_checkpoint=resume_src is not None,
            )
            set_tree_readonly(input_dir, readonly=True)

            rc, out, err = _run_local_isolated_command(
                [
                    *validated_entrypoint,
                    "train",
                    "--spec",
                    str((input_dir / "spec.json").resolve()),
                    "--output",
                    str(output_dir.resolve()),
                ],
                cwd=package_dir,
                memory_mb=memory_mb,
                timeout_seconds=timeout_seconds,
                cancel_event=cancel_event,
            )
            if rc in (137, -9):
                raise TrainerTrialOomError(
                    "试训进程因内存不足（OOM / SIGKILL，退出码 137）异常退出"
                )
            if rc != 0:
                raise TrainerTrialError(
                    f"真实试训失败（退出码 {rc}）：{err.strip() or out.strip()}"
                )
            evidence = verify_trial_output_directory(
                output_dir,
                trial_config=fixture.trial_config,
                run_id=fixture.run_id,
                attempt_id=fixture.attempt_id,
                expected_resume=resume_src is not None,
            )
            evidence["schema_id"] = train_spec_model.schema_id
            evidence["schema_digest"] = train_spec_model.schema_digest
            evidence["entrypoint_digest"] = trainer_entrypoint_digest(
                validated_entrypoint
            )
            evidence["network_mode"] = "local_isolated_process"
            evidence["input_readonly"] = True
            return evidence
        finally:
            set_tree_readonly(input_dir, readonly=False)


__all__ = [
    "TrainerTrialCancelledError",
    "TrainerTrialError",
    "TrainerTrialOomError",
    "TrialArtifactHash",
    "TrialFixtureBundle",
    "build_trial_train_spec",
    "parse_validate_config_stdout",
    "run_trainer_trial_qualification",
    "set_tree_readonly",
    "validate_trial_entrypoint",
    "verify_trial_output_directory",
    "write_fixed_trial_fixture",
]
