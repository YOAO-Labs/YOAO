"""Training node provisioning coordinator across local, SSH, and manual modes."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
from typing import Any

import uuid

from sqlalchemy.ext.asyncio import AsyncSession
from yoao_inference_contract.paths import (
    DEFAULT_TRAINING_STATE_ROOT,
    REMOTE_DATA_REL,
    YoaoPaths,
)

from app.config import settings
from app.services.remote_compute_nodes import (
    RemoteNodeError,
    mark_remote_compute_node_fingerprint_mismatch,
    unwrap_paired_node_credential_for_runtime,
)
from app.services.training_node_registry import (
    TRAINING_PROGRAM_ROOT,
    TrainingNodeDrainingError,
    TrainingNodeError,
    TrainingNodeInstallMode,
    TrainingNodeRegistry,
    build_slot_supervisor_env_lines,
    normalize_api_base_url,
    render_redacted_status_command,
    render_training_executor_systemd_unit,
    resolve_training_systemd_template,
    systemd_unit_name,
    unit_instance_name,
)

_OPS_SSH_DEPLOYER_PATH = (
    TRAINING_PROGRAM_ROOT / "scripts" / "ops" / "plugin_ssh_deployer.py"
)
_GPU_UUID_RE = re.compile(
    r"^GPU-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)
_SAFE_INHERITED_ENV_KEYS: frozenset[str] = frozenset(
    {
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_ALL",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "REQUESTS_CA_BUNDLE",
        "CURL_CA_BUNDLE",
        "DOCKER_HOST",
        "XDG_RUNTIME_DIR",
        "TMPDIR",
        "SYSTEMROOT",
    }
)


@dataclass
class LocalSlotProcessRecord:
    node_id: str
    slot_id: str
    unit_name: str
    pid: int
    pgid: int
    start_ticks: str
    state_dir: str
    env_file: str
    token_file: str
    log_file: str


def load_ssh_deployer_module():
    mod_name = "yoao_ops_plugin_ssh_deployer"
    existing = sys.modules.get(mod_name)
    if existing is not None:
        return existing
    spec = importlib.util.spec_from_file_location(mod_name, _OPS_SSH_DEPLOYER_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load SSH deployer from {_OPS_SSH_DEPLOYER_PATH}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = module
    spec.loader.exec_module(module)
    return module


def _write_private_file(path: Path, content: str, *, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    tmp_path = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    finally:
        tmp_path.unlink(missing_ok=True)


def _read_proc_start_ticks(pid: int) -> str | None:
    if pid <= 0:
        return None
    try:
        os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        pass
    stat_path = Path(f"/proc/{pid}/stat")
    if stat_path.is_file():
        try:
            raw = stat_path.read_text(encoding="utf-8")
            rparen = raw.rfind(")")
            if rparen != -1:
                fields = raw[rparen + 2 :].split()
                if fields and fields[0] == "Z":
                    return None
                if len(fields) > 19:
                    return fields[19]
        except OSError:
            return None
    try:
        os.kill(pid, 0)
        return ""
    except OSError:
        return None


def _is_process_record_alive(record: LocalSlotProcessRecord) -> bool:
    ticks = _read_proc_start_ticks(record.pid)
    if ticks is None:
        return False
    if record.start_ticks and ticks:
        return ticks == record.start_ticks
    return True


def _is_slot_state_dir_locked(state_dir: Path) -> bool:
    lock_file = state_dir / ".slot.lock"
    if not lock_file.is_file():
        return False
    try:
        with lock_file.open("a+", encoding="utf-8") as handle:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
                return False
    except OSError:
        return False


def _resolve_local_executor_python() -> tuple[str, str]:
    executor_dir = TRAINING_PROGRAM_ROOT / "apps" / "training-executor"
    venv_python = executor_dir / ".venv" / "bin" / "python"
    sdk_src = TRAINING_PROGRAM_ROOT / "packages" / "python-sdk" / "src"
    pythonpath = os.pathsep.join([str(executor_dir), str(sdk_src)])
    if venv_python.is_file() and os.access(venv_python, os.X_OK):
        return str(venv_python), pythonpath
    api_venv_python = (
        TRAINING_PROGRAM_ROOT / "apps" / "api" / ".venv" / "bin" / "python"
    )
    if api_venv_python.is_file() and os.access(api_venv_python, os.X_OK):
        return str(api_venv_python), pythonpath
    return sys.executable, pythonpath


def probe_local_training_gpus() -> list[dict[str, Any]]:
    try:
        raw = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=uuid,name",
                "--format=csv,noheader",
            ],
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=5.0,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    gpus: list[dict[str, Any]] = []
    seen: set[str] = set()
    for line in raw.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if not parts or not parts[0]:
            continue
        uuid_val = parts[0]
        if _GPU_UUID_RE.fullmatch(uuid_val) and uuid_val not in seen:
            seen.add(uuid_val)
            gpus.append(
                {
                    "physical_gpu_uuid": uuid_val,
                    "name": parts[1] if len(parts) > 1 and parts[1] else None,
                }
            )
    return gpus


def _parse_env_lines(lines: Sequence[str]) -> dict[str, str]:
    parsed: dict[str, str] = {}
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, val = stripped.split("=", 1)
        parsed[key.strip()] = val
    return parsed


def _terminate_process_record(
    record: LocalSlotProcessRecord, *, timeout_seconds: float = 5.0
) -> None:
    if not _is_process_record_alive(record):
        return
    try:
        os.killpg(record.pgid, signal.SIGTERM)
    except OSError:
        try:
            os.kill(record.pid, signal.SIGTERM)
        except OSError:
            return
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        if not _is_process_record_alive(record):
            return
        time.sleep(0.05)
    if _is_process_record_alive(record):
        try:
            os.killpg(record.pgid, signal.SIGKILL)
        except OSError:
            try:
                os.kill(record.pid, signal.SIGKILL)
            except OSError:
                pass


def stop_local_training_supervisors(
    node_id: str,
    *,
    slot_id: str | None = None,
    base_dir: Path | None = None,
) -> list[str]:
    registry = TrainingNodeRegistry(base_dir)
    ops_root = registry.path.parent
    proc_dir = ops_root / "processes"
    stopped: list[str] = []
    if not proc_dir.is_dir():
        return stopped
    for rec_file in sorted(proc_dir.glob(f"{node_id}-*.json")):
        try:
            payload = json.loads(rec_file.read_text(encoding="utf-8"))
            record = LocalSlotProcessRecord(**payload)
        except (OSError, TypeError, ValueError):
            continue
        if record.node_id != node_id:
            continue
        if slot_id is not None and record.slot_id != slot_id:
            continue
        _terminate_process_record(record)
        Path(record.token_file).unlink(missing_ok=True)
        rec_file.unlink(missing_ok=True)
        stopped.append(record.unit_name)
    return stopped


def _launch_default_local_supervisor(
    *,
    python_bin: str,
    cwd: Path,
    env: Mapping[str, str],
    log_path: Path,
) -> tuple[int, int, str]:
    log_path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, "ab") as log_handle:
        proc = subprocess.Popen(
            [python_bin, "-m", "training_executor.worker"],
            cwd=str(cwd),
            env=dict(env),
            stdout=log_handle,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    time.sleep(0.15)
    rc = proc.poll()
    if rc is not None:
        tail = ""
        try:
            tail = "\n".join(
                log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-8:]
            )
        except OSError:
            pass
        raise TrainingNodeError(
            f"本机训练监督器启动后立即退出（exit={rc}）" + (f"：{tail}" if tail else "")
        )
    pgid = os.getpgid(proc.pid)
    ticks = _read_proc_start_ticks(proc.pid) or ""
    return proc.pid, pgid, ticks


def provision_local_training_node(
    *,
    node_id: str,
    api_base_url: str,
    issued_slots: Sequence[Mapping[str, Any]],
    all_active_slots: Sequence[Mapping[str, Any]],
    state_root: str,
    ops_root: Path,
    slots_dir: Path,
    on_slot_installed: Callable[[str, str], None] | None = None,
    launcher: Callable[..., tuple[int, int, str]] | None = None,
) -> dict[str, Any]:
    preview_slots = [s for s in all_active_slots if s.get("purpose") == "preview"]
    if len(preview_slots) > 1:
        raise TrainingNodeError("单个训练节点最多只能启动一个 CPU 预览监督器")

    slot_env_dir = slots_dir / node_id
    systemd_dir = (ops_root / "systemd").resolve()
    proc_dir = (ops_root / "processes").resolve()
    for d in (slot_env_dir, systemd_dir, proc_dir):
        d.mkdir(parents=True, mode=0o700, exist_ok=True)

    python_bin, pythonpath = _resolve_local_executor_python()
    rendered_unit = render_training_executor_systemd_unit(
        repo_root=str(TRAINING_PROGRAM_ROOT),
        state_root=state_root,
        slot_env_dir=str(slot_env_dir),
        executor_python=python_bin,
    )
    _write_private_file(
        systemd_dir / "yoao-training-executor@.service",
        rendered_unit,
        mode=0o644,
    )

    desired_slot_ids = {str(s["slot_id"]) for s in all_active_slots}
    for stale_rec_file in sorted(proc_dir.glob(f"{node_id}-*.json")):
        try:
            stale_rec = LocalSlotProcessRecord(
                **json.loads(stale_rec_file.read_text(encoding="utf-8"))
            )
        except (OSError, TypeError, ValueError):
            continue
        if stale_rec.node_id == node_id and stale_rec.slot_id not in desired_slot_ids:
            _terminate_process_record(stale_rec)
            Path(stale_rec.token_file).unlink(missing_ok=True)
            stale_rec_file.unlink(missing_ok=True)

    issued_by_slot_id = {str(s["slot_id"]): s for s in issued_slots}
    configured_units: list[str] = []
    skipped_existing: list[str] = []
    installed_units_by_slot: dict[str, str] = {}
    actual_launcher = launcher or _launch_default_local_supervisor
    executor_cwd = TRAINING_PROGRAM_ROOT / "apps" / "training-executor"

    for active_slot in all_active_slots:
        slot_id = str(active_slot["slot_id"])
        instance = unit_instance_name(node_id, slot_id)
        unit_name = systemd_unit_name(node_id, slot_id)
        state_dir = Path(str(active_slot["state_dir"]))
        state_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        os.chmod(state_dir, 0o700)

        rec_path = proc_dir / f"{instance}.json"
        token_file = slot_env_dir / f"{instance}.token"
        env_file = slot_env_dir / f"{instance}.env"
        log_file = state_dir / "supervisor.log"

        existing_rec: LocalSlotProcessRecord | None = None
        if rec_path.is_file():
            try:
                existing_rec = LocalSlotProcessRecord(
                    **json.loads(rec_path.read_text(encoding="utf-8"))
                )
            except (OSError, TypeError, ValueError):
                existing_rec = None

        issued = issued_by_slot_id.get(slot_id)
        rotate = bool(issued and issued.get("rotate_credentials", False))
        already_alive = (
            existing_rec is not None and _is_process_record_alive(existing_rec)
        ) or _is_slot_state_dir_locked(state_dir)

        if already_alive and not rotate and issued is None:
            skipped_existing.append(unit_name)
            installed_units_by_slot[slot_id] = unit_name
            if on_slot_installed is not None:
                on_slot_installed(slot_id, unit_name)
            continue

        if rotate and existing_rec is not None:
            _terminate_process_record(existing_rec)

        if issued is not None:
            _write_private_file(
                token_file, str(issued["token"]).strip() + "\n", mode=0o600
            )
        elif not token_file.is_file():
            raise TrainingNodeError(
                f"槽位 {slot_id} 缺少本机凭据文件且未签发新凭据，请使用重新配对"
            )

        slot_for_env = issued if issued is not None else active_slot
        env_lines = build_slot_supervisor_env_lines(
            node_id=node_id,
            api_base_url=api_base_url,
            slot=slot_for_env,
            token_file_path=str(token_file),
        )
        paths = YoaoPaths.default()
        local_plugin_roots = os.environ.get(
            "TRAINING_LOCAL_PLUGIN_ROOTS", ""
        ).strip() or str(paths.plugins_packages_dir)
        models_dir = os.environ.get("TRAINING_MODELS_DIR", "").strip() or str(
            paths.plugins_weights_dir
        )
        env_lines.extend(
            [
                f"YOAO_DATA_DIR={paths.data_dir}",
                f"TRAINING_LOCAL_PLUGIN_ROOTS={local_plugin_roots}",
                f"TRAINING_MODELS_DIR={models_dir}",
            ]
        )
        container_runtime = os.environ.get("TRAINING_CONTAINER_RUNTIME", "").strip()
        if container_runtime:
            env_lines.append(f"TRAINING_CONTAINER_RUNTIME={container_runtime}")
        _write_private_file(env_file, "\n".join(env_lines) + "\n", mode=0o600)

        if already_alive and not rotate:
            skipped_existing.append(unit_name)
            installed_units_by_slot[slot_id] = unit_name
            if on_slot_installed is not None:
                on_slot_installed(slot_id, unit_name)
            continue

        child_env = {
            k: v for k, v in os.environ.items() if k in _SAFE_INHERITED_ENV_KEYS
        }
        existing_py_path = os.environ.get("PYTHONPATH", "").strip()
        child_env["PYTHONPATH"] = (
            f"{pythonpath}{os.pathsep}{existing_py_path}"
            if existing_py_path
            else pythonpath
        )
        child_env.update(_parse_env_lines(env_lines))

        pid, pgid, start_ticks = actual_launcher(
            python_bin=python_bin,
            cwd=executor_cwd,
            env=child_env,
            log_path=log_file,
        )
        new_rec = LocalSlotProcessRecord(
            node_id=node_id,
            slot_id=slot_id,
            unit_name=unit_name,
            pid=pid,
            pgid=pgid,
            start_ticks=start_ticks,
            state_dir=str(state_dir),
            env_file=str(env_file),
            token_file=str(token_file),
            log_file=str(log_file),
        )
        _write_private_file(
            rec_path, json.dumps(asdict(new_rec), indent=2) + "\n", mode=0o600
        )
        configured_units.append(unit_name)
        installed_units_by_slot[slot_id] = unit_name
        if on_slot_installed is not None:
            on_slot_installed(slot_id, unit_name)

    return {
        "node_id": node_id,
        "configured_units": configured_units,
        "skipped_existing": skipped_existing,
        "installed_units_by_slot": installed_units_by_slot,
        "uses_docker_bridge": False,
    }


async def load_node_lease_maps(
    db: AsyncSession | Any | None,
    nodes: Sequence[Mapping[str, Any]],
) -> tuple[dict[str, Any], dict[str, Any]]:
    training_leases: dict[str, Any] = {}
    preview_leases: dict[str, Any] = {}
    if db is None or not isinstance(db, AsyncSession):
        return training_leases, preview_leases

    from app.services import training_preview_data, training_run_data

    all_t_leases = await training_run_data.list_leases(db)
    training_leases = {lease.resource_id: lease for lease in all_t_leases}

    preview_resources = {
        str(s["resource_id"])
        for n in nodes
        for s in (n.get("slots") or [])
        if s.get("purpose") == "preview" and s.get("resource_id")
    }
    for res_id in sorted(preview_resources):
        p_lease = await training_preview_data.get_lease(db, res_id, lock=False)
        if p_lease is not None:
            preview_leases[res_id] = p_lease

    return training_leases, preview_leases


async def inspect_inflight_resources_for_node(
    db: AsyncSession | Any | None,
    existing_node: Mapping[str, Any] | None,
) -> dict[str, list[str]]:
    inflight: dict[str, list[str]] = {}
    if existing_node is None or db is None or not isinstance(db, AsyncSession):
        return inflight

    from app.services import training_preview_data, training_run_data

    for slot in existing_node.get("slots") or []:
        if slot.get("revoked", False):
            continue
        res_id = str(slot.get("resource_id") or "").strip()
        if not res_id:
            continue
        purpose = slot.get("purpose")
        if purpose == "training":
            t_lease = await training_run_data.get_lease(db, res_id, lock=False)
            if t_lease is not None and t_lease.attempt_id is not None:
                inflight.setdefault(res_id, []).append(f"attempt:{t_lease.attempt_id}")
        elif purpose == "preview":
            p_lease = await training_preview_data.get_lease(db, res_id, lock=False)
            if p_lease is not None and p_lease.preview_id is not None:
                inflight.setdefault(res_id, []).append(f"preview:{p_lease.preview_id}")
            queued_previews = await training_preview_data.queue(db, res_id)
            for qp in queued_previews:
                inflight.setdefault(res_id, []).append(f"preview:{qp.id}")
    return inflight


async def list_projected_training_nodes(
    db: AsyncSession | Any | None = None,
    *,
    base_dir: Path | None = None,
) -> list[dict[str, Any]]:
    from app.services import training_previews, training_runs

    reg = TrainingNodeRegistry(base_dir)
    prelim = reg.list_nodes()
    if not prelim:
        return []
    t_leases, p_leases = await load_node_lease_maps(db, prelim)
    return reg.list_nodes(
        training_leases_by_resource=t_leases,
        preview_leases_by_resource=p_leases,
        now_dt=training_runs.now(),
        preview_runtime_qualifier=training_previews.qualified_runtime,
    )


async def provision_and_start_training_node(
    db: AsyncSession | Any | None,
    *,
    node_id: str,
    host: str,
    install_mode: TrainingNodeInstallMode,
    api_base_url: str,
    gpus: Sequence[Mapping[str, Any]] = (),
    cpu_slots: int = 1,
    state_root: str = DEFAULT_TRAINING_STATE_ROOT,
    re_pair: bool = False,
    remote_node_id: uuid.UUID | None = None,
    base_dir: Path | None = None,
    local_launcher: Callable[..., tuple[int, int, str]] | None = None,
) -> dict[str, Any]:
    from app.services import training_previews, training_runs

    reg = TrainingNodeRegistry(base_dir)
    ops_root = reg.path.parent
    cleaned_node_id = node_id.strip().lower()
    cleaned_api = normalize_api_base_url(api_base_url)

    existing_node = reg.get_node(cleaned_node_id)
    inflight = await inspect_inflight_resources_for_node(db, existing_node)

    if install_mode == "manual":
        res = reg.provision_node(
            node_id=cleaned_node_id,
            host=host,
            install_mode="manual",
            api_base_url=cleaned_api,
            gpus=gpus,
            cpu_slots=cpu_slots,
            state_root=state_root,
            re_pair=re_pair,
            inflight_by_resource=inflight,
            include_raw_tokens=False,
        )
        t_leases, p_leases = await load_node_lease_maps(db, [res["node"]])
        projected = reg.get_node(
            cleaned_node_id,
            training_leases_by_resource=t_leases,
            preview_leases_by_resource=p_leases,
            now_dt=training_runs.now(),
            preview_runtime_qualifier=training_previews.qualified_runtime,
        )
        if projected is not None:
            res["node"] = projected
        return res

    if install_mode == "local":
        resolved_gpus = (
            list(gpus) if gpus else await asyncio.to_thread(probe_local_training_gpus)
        )
        paths = YoaoPaths.from_root(settings.yoao_data_dir)
        effective_state_root = state_root.strip().rstrip("/")
        if effective_state_root in ("", DEFAULT_TRAINING_STATE_ROOT):
            effective_state_root = str(paths.training_state_dir)
        res = reg.provision_node(
            node_id=cleaned_node_id,
            host=host,
            install_mode="local",
            api_base_url=cleaned_api,
            gpus=resolved_gpus,
            cpu_slots=cpu_slots,
            state_root=effective_state_root,
            re_pair=re_pair,
            inflight_by_resource=inflight,
            include_raw_tokens=True,
        )
        issued_slots = list(res.pop("_issued_slots", []))
        all_active_slots = [
            s for s in res["node"]["slots"] if not s.get("revoked", False)
        ]
        partial_installed: dict[str, str] = {}

        def _record_slot(sid: str, uname: str) -> None:
            partial_installed[sid] = uname

        try:
            install_report = await asyncio.to_thread(
                provision_local_training_node,
                node_id=cleaned_node_id,
                api_base_url=cleaned_api,
                issued_slots=issued_slots,
                all_active_slots=all_active_slots,
                state_root=effective_state_root,
                ops_root=ops_root,
                slots_dir=paths.training_slots_dir,
                on_slot_installed=_record_slot,
                launcher=local_launcher,
            )
        except Exception as exc:
            reg.mark_slots_installed(
                cleaned_node_id,
                partial_installed,
                error_message=str(exc)[:500],
            )
            raise TrainingNodeError(str(exc)) from None

        reg.mark_slots_installed(
            cleaned_node_id,
            install_report["installed_units_by_slot"],
            error_message=None,
        )
        res["configured_units"] = install_report["configured_units"]
        res["skipped_existing"] = install_report["skipped_existing"]
        res["manual_setup_command"] = render_redacted_status_command(
            cleaned_node_id, user_systemd=True
        )
        t_leases, p_leases = await load_node_lease_maps(db, [res["node"]])
        projected = reg.get_node(
            cleaned_node_id,
            training_leases_by_resource=t_leases,
            preview_leases_by_resource=p_leases,
            now_dt=training_runs.now(),
            preview_runtime_qualifier=training_previews.qualified_runtime,
        )
        if projected is not None:
            res["node"] = projected
        return res

    if install_mode == "ssh":
        if remote_node_id is None:
            raise TrainingNodeError(
                "远端 SSH 训练节点必须绑定已配对的远端节点（remote_node_id）"
            )
        if db is None:
            raise TrainingNodeError("解封已配对远端节点密钥需要数据库会话")
        try:
            paired_cred = await unwrap_paired_node_credential_for_runtime(
                db, remote_node_id
            )
        except RemoteNodeError as exc:
            raise TrainingNodeError(exc.message) from None
        ssh_host = str(paired_cred["ssh_host"]).strip()
        ssh_port = int(paired_cred["ssh_port"])
        ssh_username = str(paired_cred["ssh_username"]).strip()
        expected_fp = str(paired_cred["expected_host_key_fingerprint"]).strip()
        private_key_pem = str(paired_cred["ssh_private_key"])
        ssh_deployer = load_ssh_deployer_module()
        unit_template_text = resolve_training_systemd_template().read_text(
            encoding="utf-8"
        )
        partial_installed_ssh: dict[str, str] = {}
        mismatch_observed: list[str] = []

        def _run_ssh_install() -> tuple[dict[str, Any], dict[str, Any]]:
            try:
                client = ssh_deployer.connect_pinned_ssh(
                    host=ssh_host,
                    port=ssh_port,
                    username=ssh_username,
                    expected_fingerprint=expected_fp,
                    auth_method="private_key",
                    private_key=private_key_pem,
                )
            except Exception as exc:
                obs = getattr(exc, "observed_fingerprint", None)
                if obs:
                    mismatch_observed.append(str(obs))
                raise TrainingNodeError(str(exc)) from None

            try:
                resolved_gpus = (
                    list(gpus)
                    if gpus
                    else ssh_deployer.probe_remote_training_gpus(client)
                )
                effective_remote_state_root = (
                    state_root.strip().rstrip("/") or DEFAULT_TRAINING_STATE_ROOT
                )
                if effective_remote_state_root == DEFAULT_TRAINING_STATE_ROOT:
                    rc, _, _ = ssh_deployer._exec_fixed(
                        client,
                        f"mkdir -p -m 0700 {DEFAULT_TRAINING_STATE_ROOT} 2>/dev/null",
                        timeout=10,
                    )
                    if rc != 0:
                        remote_fallback = f"$HOME/{REMOTE_DATA_REL}/training/state"
                        fb_rc, fb_out, _ = ssh_deployer._exec_fixed(
                            client,
                            f"mkdir -p -m 0700 {remote_fallback} && realpath {remote_fallback}",
                            timeout=10,
                        )
                        if fb_rc == 0 and fb_out.strip():
                            effective_remote_state_root = fb_out.strip().splitlines()[
                                -1
                            ]

                reg_res = reg.provision_node(
                    node_id=cleaned_node_id,
                    host=ssh_host,
                    install_mode="ssh",
                    api_base_url=cleaned_api,
                    gpus=resolved_gpus,
                    cpu_slots=cpu_slots,
                    state_root=effective_remote_state_root,
                    re_pair=re_pair,
                    inflight_by_resource=inflight,
                    ssh_target={
                        "remote_node_id": str(remote_node_id),
                        "port": ssh_port,
                        "username": ssh_username,
                        "host_key_fingerprint": expected_fp,
                    },
                    include_raw_tokens=True,
                )
                issued_slots = list(reg_res.pop("_issued_slots", []))

                def _on_remote_slot(sid: str, uname: str) -> None:
                    partial_installed_ssh[sid] = uname

                node = reg_res["node"]
                remote_report = ssh_deployer.provision_remote_training_node(
                    client,
                    node_id=cleaned_node_id,
                    api_base_url=cleaned_api,
                    control_channel_port=node["control_channel_port"],
                    issued_slots=issued_slots,
                    installed_slot_ids=[
                        slot["slot_id"]
                        for slot in node["slots"]
                        if slot["installed"] and not slot["revoked"]
                    ],
                    unit_template_text=unit_template_text,
                    state_root=effective_remote_state_root,
                    on_slot_installed=_on_remote_slot,
                )
                return reg_res, remote_report
            finally:
                client.close()

        try:
            res, remote_report = await asyncio.to_thread(_run_ssh_install)
        except TrainingNodeDrainingError:
            raise
        except TrainingNodeError as exc:
            if mismatch_observed:
                await mark_remote_compute_node_fingerprint_mismatch(
                    db, remote_node_id, mismatch_observed[0]
                )
            if reg.get_node(cleaned_node_id) is not None:
                reg.mark_slots_installed(
                    cleaned_node_id,
                    partial_installed_ssh,
                    error_message=str(exc)[:500],
                )
            raise
        except Exception as exc:
            if mismatch_observed:
                await mark_remote_compute_node_fingerprint_mismatch(
                    db, remote_node_id, mismatch_observed[0]
                )
            if reg.get_node(cleaned_node_id) is not None:
                reg.mark_slots_installed(
                    cleaned_node_id,
                    partial_installed_ssh,
                    error_message=str(exc)[:500],
                )
            raise TrainingNodeError(str(exc)) from None

        reg.mark_slots_installed(
            cleaned_node_id,
            remote_report["installed_units_by_slot"],
            error_message=None,
        )
        res["configured_units"] = remote_report["configured_units"]
        res["skipped_existing"] = remote_report["skipped_existing"]
        res["manual_setup_command"] = render_redacted_status_command(
            cleaned_node_id, user_systemd=True
        )
        t_leases, p_leases = await load_node_lease_maps(db, [res["node"]])
        projected = reg.get_node(
            cleaned_node_id,
            training_leases_by_resource=t_leases,
            preview_leases_by_resource=p_leases,
            now_dt=training_runs.now(),
            preview_runtime_qualifier=training_previews.qualified_runtime,
        )
        if projected is not None:
            res["node"] = projected
        return res

    raise TrainingNodeError(f"不支持的节点安装方式：{install_mode!r}")


async def revoke_training_node_and_stop_local(
    db: AsyncSession | Any | None,
    node_id: str,
    *,
    slot_id: str | None = None,
    base_dir: Path | None = None,
) -> dict[str, Any]:
    from app.services import training_previews, training_runs

    reg = TrainingNodeRegistry(base_dir)
    node_rec = reg.revoke_node(node_id, slot_id=slot_id)
    if node_rec.get("install_mode") == "local":
        await asyncio.to_thread(
            stop_local_training_supervisors,
            node_id,
            slot_id=slot_id,
            base_dir=base_dir,
        )
    t_leases, p_leases = await load_node_lease_maps(db, [node_rec])
    projected = reg.get_node(
        node_id,
        training_leases_by_resource=t_leases,
        preview_leases_by_resource=p_leases,
        now_dt=training_runs.now(),
        preview_runtime_qualifier=training_previews.qualified_runtime,
    )
    return projected if projected is not None else node_rec
