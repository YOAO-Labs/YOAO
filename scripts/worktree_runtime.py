"""Owned local resources and process lifecycle behind pnpm dev:worktree."""

from __future__ import annotations

from contextlib import contextmanager, nullcontext
import argparse
import asyncio
import ctypes
import fcntl
from functools import cache
import hashlib
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import time
from urllib.request import urlopen

from linux_pidfd import open_pidfd, pidfd_send_signal, process_children, waitid_pidfd

from worktree_env import (
    MODES,
    WorktreeError,
    application_environment,
    atomic_json,
    isolated_module_environment,
    frontend_environment,
    load_identity,
    mode_logs_dir,
    read_state,
    redact_text,
    state_path,
    topology,
    validate_launch_mode,
)

CLI_SCHEMA = "yoao-worktree-cli/v1"
_WORKER_ROLES = (
    "worker",
    "maintenance_worker",
    "jobs_recovery_worker",
    "jobs_recovery_beat",
)
_DEV_SEED_EMAILS = ("admin", "pm", "qa", "anno", "viewer", "anno2", "anno3")
_SERVICE_LOG_FILES = {
    "api": "api.log",
    "web": "web.log",
    "worker": "worker.log",
    "maintenance_worker": "maintenance_worker.log",
    "jobs_recovery_worker": "jobs_recovery_worker.log",
    "jobs_recovery_beat": "jobs_recovery_beat.log",
    "supervisor": "supervisor.log",
    "inference": "inference-owner.log",
    "alembic": "alembic.log",
    "runtime": "runtime.log",
    "redis": "redis.log",
}
_LOG_SERVICES = ("all", *_SERVICE_LOG_FILES)


def _recovery_broker_environment(environment: dict) -> dict:
    broker = environment["CELERY_BROKER_URL"]
    return {
        **isolated_module_environment(),
        **{
            key: environment[key]
            for key in ("PATH", "LANG", "LC_ALL", "TMPDIR")
            if key in environment
        },
        "REDIS_URL": broker,
        "CELERY_BROKER_URL": broker,
        "DATABASE_URL": "postgresql+asyncpg://",
        "MIGRATION_DATABASE_URL": "",
        "TEST_DATABASE_URL": "",
        "PLAYWRIGHT_E2E_DATABASE_URL": "",
    }


def worker_queues_match(node: str, configured: str, active: list[dict]) -> bool:
    from celery.utils.nodenames import worker_direct

    expected = set(configured.split(","))
    actual = {queue["name"] for queue in active}
    return actual in (expected, expected | {worker_direct(node).name})


def require_owner(name: str, observed: dict | None, expected: str) -> bool:
    if observed is None:
        return False
    if observed.get("owner") != expected:
        raise WorktreeError(f"{name} 已存在但不属于本环境；拒绝接管或删除")
    return True


def validate_inventory(resources: dict, inventory: dict) -> None:
    require_owner(resources["database"], inventory["database"], resources["owner"])
    require_owner(resources["redis_name"], inventory["redis"], resources["owner"])
    for name, observed in inventory["buckets"].items():
        if name not in resources["buckets"].values():
            raise WorktreeError("资源清单包含非本环境 bucket")
        require_owner(name, observed, resources["owner"])


def validate_destruction(
    resources: dict, inventory: dict, confirmation: str | None
) -> None:
    if confirmation != resources["confirmation"]:
        raise WorktreeError(
            f"此操作删除本环境数据；请提供 --confirm {resources['confirmation']}"
        )
    validate_inventory(resources, inventory)
    if (inventory["database"] or {}).get("sessions", 0):
        raise WorktreeError("数据库仍有连接；先停止本环境客户端，不会强制终止未知连接")


@contextmanager
def environment_lock(resources: dict):
    path = state_path(Path(resources["root"]), resources["mode"], "environment.lock")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise WorktreeError("本环境正在使用中；请先 stop 或选择其他环境") from exc
        opened, current = os.fstat(descriptor), path.lstat()
        if (
            not stat.S_ISREG(opened.st_mode)
            or opened.st_uid != os.geteuid()
            or stat.S_IMODE(opened.st_mode) != 0o600
            or opened.st_nlink != 1
            or (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino)
        ):
            raise WorktreeError("环境锁身份无效；拒绝操作")
        yield
    finally:
        os.close(descriptor)


def validate_revisions(
    revisions: list[str], heads: list[str], current: list[str], *, skip: bool
) -> None:
    if len(revisions) != len(set(revisions)):
        raise WorktreeError("迁移 revision 重复；请先整合迁移历史")
    if len(heads) != 1:
        raise WorktreeError(f"迁移必须只有一个 head，当前为 {heads}")
    unknown = set(current) - set(revisions)
    if unknown:
        raise WorktreeError(
            f"数据库版本 {sorted(unknown)} 不在当前 checkout 的迁移图中；"
            "拒绝迁移/跳过。请恢复对应代码或使用确认后的独立环境 reset。"
        )
    if skip and set(current) != set(heads):
        raise WorktreeError(
            f"--skip-migrations 要求数据库已在 head {heads}，当前为 {current}"
        )


class _WorktreeArgumentParser(argparse.ArgumentParser):
    def error(self, message: str):
        raise WorktreeError(message, code="invalid_arguments")


_VALUE_FLAGS = frozenset(
    {
        "--mode",
        "--scenario",
        "--redis-backend",
        "--confirm",
        "--api-port",
        "--web-port",
        "--ready-timeout",
        "--service",
        "--lines",
    }
)


def _extract_cli_context(argv: list[str]) -> tuple[bool, str | None, str | None]:
    tokens = list(argv)
    while tokens and tokens[0] == "--":
        tokens.pop(0)
    if "--" in tokens:
        tokens = tokens[: tokens.index("--")]
    wants_json = "--json" in tokens
    mode = None
    command = None
    skip_next = False
    for index, token in enumerate(tokens):
        if skip_next:
            skip_next = False
            continue
        if token == "--mode":
            if index + 1 < len(tokens):
                mode = tokens[index + 1]
            skip_next = True
            continue
        if token.startswith("--mode="):
            mode = token.split("=", 1)[1]
            continue
        if token in _VALUE_FLAGS:
            skip_next = True
            continue
        if token.startswith("-"):
            continue
        if command is None:
            command = token
    return wants_json, command, mode


def parse_arguments(argv: list[str]):
    argv = list(argv)
    while argv and argv[0] == "--":
        argv.pop(0)
    execute = []
    if "--" in argv:
        separator = argv.index("--")
        execute, argv = argv[separator + 1 :], argv[:separator]
    parser = _WorktreeArgumentParser(
        prog="pnpm dev:worktree --",
        description="独立工作树环境：共享本机 PostgreSQL/MinIO，独立数据库、Redis、bucket 和 worker。",
    )
    parser.add_argument(
        "command",
        nargs="?",
        default="up",
        choices=(
            "up",
            "init",
            "doctor",
            "status",
            "logs",
            "stop",
            "reset",
            "destroy",
            "exec",
            "cleanup-scenario",
            "recover-inference",
        ),
    )
    parser.add_argument("--mode", choices=MODES)
    parser.add_argument(
        "--scenario",
        choices=("filtering",),
        help="准备并保留手动验收数据，仅用于 up --mode e2e",
    )
    parser.add_argument(
        "--with-worker",
        action="store_true",
        help="启动普通、维护及 Jobs 恢复 worker 与精简 Beat（不含 GPU 或完整定时任务）",
    )
    parser.add_argument(
        "--with-inference",
        action="store_true",
        help="手动验收时启动独立推理服务与模型健康检查，不创建场景或账号（up --mode e2e --with-worker）",
    )
    parser.add_argument(
        "--with-fixture-store",
        action="store_true",
        help="在 test 模式显式拉起隔离 fixture-store Docker MinIO",
    )
    parser.add_argument(
        "--redis-backend",
        choices=("auto", "native", "docker"),
        default=None,
        help="独立 Redis 后端（默认 auto：dev/test 优先宿主机 redis-server，否则 Docker）",
    )
    parser.add_argument(
        "--skip-migrations",
        action="store_true",
        help="仅在数据库已经位于本 checkout head 时跳过迁移",
    )
    parser.add_argument(
        "--confirm", help="reset/destroy 要求 doctor 显示的精确环境确认值"
    )
    parser.add_argument(
        "--retire-finished-bootstrap",
        action="store_true",
        help="仅检查或销毁已结束的共享 bootstrap 测试环境",
    )
    parser.add_argument("--api-port", type=int, default=8100)
    parser.add_argument("--web-port", type=int, default=3100)
    parser.add_argument(
        "-d",
        "--detach",
        action="store_true",
        help="后台启动 up 并等待服务就绪后返回（日志写入 .worktree/<mode>/logs/）",
    )
    parser.add_argument(
        "--ready-timeout",
        type=int,
        default=90,
        help="up --detach 等待服务就绪的超时秒数（默认 90）",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="以稳定 JSON 结构输出结果与错误（适合 Agent/自动化脚本）",
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="在 status/doctor 中同时查看 dev、test 与 e2e 模式",
    )
    parser.add_argument(
        "--service",
        choices=_LOG_SERVICES,
        default="all",
        help="logs 命令选择的服务（默认 all）",
    )
    parser.add_argument(
        "--lines",
        type=int,
        default=80,
        help="logs 命令每个服务返回的末尾行数（默认 80）",
    )
    parser.add_argument(
        "--follow",
        action="store_true",
        help="logs 命令持续跟踪新增日志（不支持与 --json 同用）",
    )
    parser.add_argument(
        "--finish-drain",
        action="store_true",
        help="仅在原推理 owner 已完成排空且责任已结算时结束该 owner",
    )
    parser.add_argument(
        "--_detached-child",
        action="store_true",
        help=argparse.SUPPRESS,
    )
    options = parser.parse_args(argv)
    if not all(1 <= port <= 65535 for port in (options.api_port, options.web_port)):
        parser.error("端口必须在 1–65535 范围内")
    if options.ready_timeout < 5:
        parser.error("--ready-timeout 必须 >= 5")
    if options.lines < 1:
        parser.error("--lines 必须 >= 1")
    if options.command == "exec" and not execute:
        parser.error("exec 必须使用 -- <command>")
    if options.command == "recover-inference":
        if options.finish_drain == bool(execute):
            parser.error("recover-inference 需要 --finish-drain 或 -- <command> 二选一")
    elif execute and options.command != "exec":
        parser.error("只有 exec/recover-inference 可以附带外部命令")
    elif options.finish_drain:
        parser.error("--finish-drain 只用于 recover-inference")
    if options.with_worker and options.command not in {"up", "exec"}:
        parser.error("--with-worker 只用于 up/exec")
    if options.with_fixture_store and options.command not in {
        "up",
        "init",
        "exec",
        "reset",
    }:
        parser.error("--with-fixture-store 只用于 up/init/exec/reset")
    if options.skip_migrations and options.command not in {"up", "init", "exec"}:
        parser.error("--skip-migrations 只用于 up/init/exec")
    if options.detach and options.command != "up":
        parser.error("--detach 只用于 up")
    if options.all and options.command not in {"status", "doctor"}:
        parser.error("--all 只用于 status/doctor")
    if options.follow and options.command != "logs":
        parser.error("--follow 只用于 logs")
    if options.follow and options.json:
        parser.error("logs --follow 不能与 --json 同时使用")
    options.mode = options.mode or (
        "e2e"
        if options.command in {"recover-inference", "cleanup-scenario"}
        else "test"
        if options.command == "exec"
        else "dev"
    )
    if options.command in {"recover-inference", "cleanup-scenario"} and (
        options.mode != "e2e"
    ):
        parser.error(f"{options.command} 只用于 e2e")
    if options.retire_finished_bootstrap and (
        options.command not in {"doctor", "destroy"} or options.mode != "test"
    ):
        parser.error("--retire-finished-bootstrap 只用于 doctor/destroy --mode test")
    if options.scenario and (options.command != "up" or options.mode != "e2e"):
        parser.error("--scenario 只用于 up --mode e2e，不写入日常开发或单元测试库")
    if options.with_inference and (
        options.command != "up" or options.mode != "e2e" or not options.with_worker
    ):
        parser.error("--with-inference 只用于 up --mode e2e --with-worker")
    options.execute = execute
    return options


@cache
def _boot_id() -> str:
    return Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def process_identity(pid: int) -> dict | None:
    if not isinstance(pid, int) or pid <= 0:
        return None
    try:
        start_ticks = _process_start_ticks(pid)
    except FileNotFoundError:
        return None
    outputs = []
    for field in ("lstart=", "command="):
        result = subprocess.run(
            ["ps", "-ww", "-p", str(pid), "-o", field],
            capture_output=True,
            text=True,
            timeout=5,
            env={**os.environ, "LC_ALL": "C"},
        )
        if result.returncode or not result.stdout.strip():
            return None
        outputs.append(result.stdout.strip())
    try:
        if _process_start_ticks(pid) != start_ticks:
            return None
    except FileNotFoundError:
        return None
    return {
        "started": outputs[0],
        "command": outputs[1],
        "start_ticks": start_ticks,
        "boot_id": _boot_id(),
    }


def process_handle(pid: int, scope: str) -> dict | None:
    actual = process_identity(pid)
    if not actual:
        return None
    return {
        "pid": pid,
        "started": actual["started"],
        "start_ticks": actual["start_ticks"],
        "boot_id": actual["boot_id"],
        "scope": str(Path(scope).resolve()),
        "command_hash": hashlib.sha256(actual["command"].encode()).hexdigest(),
    }


def process_matches(record: dict, required_script: str) -> bool:
    if (
        type(record.get("start_ticks")) is not int
        or record["start_ticks"] < 0
        or not isinstance(record.get("boot_id"), str)
        or not record["boot_id"]
    ):
        raise WorktreeError("进程记录缺少可验证的内核出生身份；保留记录及资源")
    actual = process_identity(record.get("pid"))
    return bool(
        actual
        and actual["start_ticks"] == record.get("start_ticks")
        and actual["boot_id"] == record.get("boot_id")
        and record.get("scope") == str(Path(required_script).resolve())
        and record.get("command_hash")
        == hashlib.sha256(actual["command"].encode()).hexdigest()
    )


def capture_descendants(roots: list[int], scope: str) -> dict:
    """Record observed identities, not a claim that an escaped child is settled."""
    result = subprocess.run(
        ["ps", "-e", "-o", "pid=,ppid="],
        capture_output=True,
        text=True,
        timeout=5,
        env={**os.environ, "LC_ALL": "C"},
        check=True,
    )
    parents = {}
    for line in result.stdout.splitlines():
        fields = line.split()
        if len(fields) != 2:
            raise WorktreeError("无法核对子进程树")
        pid, parent = map(int, fields)
        parents[pid] = parent
    observed = set(roots)
    while True:
        descendants = {pid for pid, parent in parents.items() if parent in observed}
        added = descendants - observed
        if not added:
            break
        observed.update(added)
    identities = []
    unidentified = []
    for pid in sorted(observed):
        handle = process_handle(pid, scope)
        if handle is None:
            unidentified.append(pid)
        else:
            identities.append({**handle, "ppid": parents.get(pid)})
    return {"identities": identities, "unidentified": unidentified}


_UNSETTLED_E2E_PIDFDS = []


def establish_e2e_subreaper() -> int:
    """Adopt consumer orphans before the first E2E consumer is launched."""
    if sys.platform != "linux":
        raise WorktreeError("e2e 消费者边界需要 Linux subreaper 与 pidfd")
    descriptor = open_pidfd(os.getpid())
    os.close(descriptor)
    libc = ctypes.CDLL(None, use_errno=True)
    previous = ctypes.c_int()
    if libc.prctl(37, ctypes.byref(previous), 0, 0, 0) != 0:
        raise WorktreeError("无法读取 e2e subreaper 状态")
    if libc.prctl(36, 1, 0, 0, 0) != 0:
        raise WorktreeError("无法建立 e2e subreaper 边界")
    return previous.value


def _direct_children() -> set[int]:
    tasks = Path("/proc/self/task")
    before = {task.name for task in tasks.iterdir()}
    children = process_children(os.getpid(), [tasks / tid for tid in before])
    if before != {task.name for task in tasks.iterdir()}:
        raise WorktreeError("e2e 消费者线程边界发生变化")
    return children


def _process_start_ticks(pid: int) -> int:
    raw = Path(f"/proc/{pid}/stat").read_text()
    return int(raw.rsplit(")", 1)[1].split()[19])


def _process_group(pid: int) -> int:
    raw = Path(f"/proc/{pid}/stat").read_text()
    return int(raw.rsplit(")", 1)[1].split()[2])


def _accepted_descendant_exit(identity: dict) -> str:
    """Accept only a clean exit or a SIGTERM from a detached, dead group.

    Playwright stops each webServer with SIGTERM to its own detached process
    group; Node reports that as 143 (or the signal itself). A SIGKILL, another
    exit status, the supervisor's own group, or a still-live group leader stays
    a retained failure.
    """
    code = identity["exit_code"]
    if code == 0:
        return "clean"
    if code not in (-signal.SIGTERM, 128 + signal.SIGTERM):
        raise WorktreeError("e2e 后代进程失败；保留消费者记录")
    pgid = identity.get("pgid")
    if type(pgid) is not int or pgid <= 0 or pgid == os.getpgid(0):
        raise WorktreeError("e2e 后代进程失败；保留消费者记录")
    try:
        leader = Path(f"/proc/{pgid}/stat").read_text()
    except FileNotFoundError:
        return "sigterm"
    if leader.rsplit(")", 1)[1].split()[0] != "Z":
        raise WorktreeError("e2e 后代进程仍由同一进程组持有；保留消费者记录")
    return "sigterm"


def settle_e2e_descendants(record, record_path, native_owner, *, timeout=12):
    """Reap adopted descendants; only the exact verified native owner is exempt."""
    deadline = time.monotonic() + timeout
    tracked = {}
    boundary = {"state": "draining", "adopted": [], "native": [], "unidentified": []}
    record["descendant_boundary"] = boundary
    atomic_json(record_path, record)
    try:
        while True:
            native = native_owner.process_identity_inventory() if native_owner else []
            boundary["native"] = native
            excluded = {item["pid"] for item in native}
            direct = _direct_children()
            boundary["unidentified"] = sorted(direct - excluded - set(tracked))
            atomic_json(record_path, record)
            for pid in sorted(direct - excluded):
                if pid in tracked:
                    continue
                ticks = _process_start_ticks(pid)
                descriptor = open_pidfd(pid)
                try:
                    if _process_start_ticks(pid) != ticks:
                        raise WorktreeError("e2e 子进程身份变化")
                    waitid_pidfd(descriptor, os.WEXITED | os.WNOHANG | os.WNOWAIT)
                    identity = {
                        "pid": pid,
                        "start_ticks": ticks,
                        "pgid": _process_group(pid),
                        "state": "observed",
                    }
                    boundary["adopted"].append(identity)
                    boundary["unidentified"].remove(pid)
                    atomic_json(record_path, record)
                    tracked[pid] = (descriptor, identity)
                    descriptor = None
                finally:
                    if descriptor is not None:
                        os.close(descriptor)
            for pid, (descriptor, identity) in list(tracked.items()):
                observed = waitid_pidfd(
                    descriptor, os.WEXITED | os.WNOHANG | os.WNOWAIT
                )
                if observed is None:
                    continue
                reaped = waitid_pidfd(descriptor, os.WEXITED)
                if (
                    reaped.si_pid != pid
                    or reaped.si_code != observed.si_code
                    or reaped.si_status != observed.si_status
                ):
                    raise WorktreeError("e2e 子进程退出回执不匹配")
                identity["state"] = "reaped"
                identity["exit_code"] = _waitid_exit_code(reaped)
                os.close(descriptor)
                del tracked[pid]
                atomic_json(record_path, record)
                identity["termination"] = _accepted_descendant_exit(identity)
            if not tracked and not (direct - excluded):
                if native_owner and native_owner.process_identity_inventory() != native:
                    raise WorktreeError("推理 owner 身份在消费者排空期间变化")
                current = ctypes.c_int()
                if (
                    ctypes.CDLL(None, use_errno=True).prctl(
                        37, ctypes.byref(current), 0, 0, 0
                    )
                    != 0
                    or current.value != 1
                ):
                    raise WorktreeError("e2e subreaper 身份无法确认")
                boundary["state"] = "settled"
                atomic_json(record_path, record)
                return
            if time.monotonic() >= deadline:
                raise WorktreeError("e2e 后代仍在运行；保留消费者记录")
            time.sleep(0.05)
    finally:
        _UNSETTLED_E2E_PIDFDS.extend(descriptor for descriptor, _ in tracked.values())


def retain_adopted_evidence(record, record_path, native_owner):
    """Keep live exact pidfds without treating an incomplete scan as settlement."""
    evidence = {"identities": [], "unidentified": []}
    record["unsettled_consumers"]["adopted"] = evidence
    atomic_json(record_path, record)
    try:
        try:
            native = native_owner.process_identity_inventory() if native_owner else []
        except (OSError, ValueError, WorktreeError):
            evidence["native_unverified"] = True
            native = []
        excluded = {item["pid"] for item in native}
        for pid in sorted(_direct_children() - excluded):
            evidence["unidentified"].append(pid)
            atomic_json(record_path, record)
            ticks = _process_start_ticks(pid)
            descriptor = open_pidfd(pid)
            try:
                if _process_start_ticks(pid) != ticks:
                    raise WorktreeError("e2e 后代进程身份变化")
                evidence["identities"].append({"pid": pid, "start_ticks": ticks})
                evidence["unidentified"].remove(pid)
                _UNSETTLED_E2E_PIDFDS.append(descriptor)
                descriptor = None
                atomic_json(record_path, record)
            finally:
                if descriptor is not None:
                    os.close(descriptor)
    except (OSError, ValueError, WorktreeError):
        evidence["capture_failed"] = True
        atomic_json(record_path, record)


def session_record(resources: dict) -> dict | None:
    path = state_path(Path(resources["root"]), resources["mode"], "run.json")
    if not path.exists():
        return None
    record = read_state(path)
    if record.get("owner") != resources["owner"]:
        raise WorktreeError("运行记录属于其他环境；拒绝发送信号")
    return record


def safe_error(exc: BaseException) -> str:
    if isinstance(exc, BaseExceptionGroup):
        return f"{exc.message}: " + "；".join(
            safe_error(item) for item in exc.exceptions
        )
    if isinstance(exc, WorktreeError):
        return redact_text(str(exc))
    if isinstance(exc, subprocess.TimeoutExpired):
        return f"子进程超时（{exc.timeout}s）"
    if isinstance(exc, OSError):
        return f"{type(exc).__name__}（errno={exc.errno}：{redact_text(exc.strerror or '')}）"
    reason = getattr(exc, "reason", None)
    if type(exc).__name__ == "FixtureSetupRefused" and isinstance(reason, str):
        return f"FixtureSetupRefused（{redact_text(reason)}）"
    response = getattr(exc, "response", None)
    if isinstance(response, dict) and isinstance(response.get("Error"), dict):
        code = response["Error"].get("Code", "unknown")
        operation = getattr(exc, "operation_name", "S3")
        return f"{type(exc).__name__}（{operation}: {code}）"
    return f"{type(exc).__name__}（请检查本机依赖/权限；连接凭据不输出）"


def error_envelope(
    exc: BaseException,
    *,
    command: str | None = None,
    mode: str | None = None,
) -> dict:
    """Build a structured, credential-free CLI error object for --json callers."""
    code = getattr(exc, "code", None) if isinstance(exc, WorktreeError) else None
    detail = getattr(exc, "detail", None) if isinstance(exc, WorktreeError) else None
    log_path = (
        getattr(exc, "log_path", None) if isinstance(exc, WorktreeError) else None
    )
    next_actions = (
        list(getattr(exc, "next_actions", [])) if isinstance(exc, WorktreeError) else []
    )
    if not code:
        code = type(exc).__name__
    return {
        "schema": CLI_SCHEMA,
        "ok": False,
        "command": command,
        "mode": mode,
        "error": {
            "code": code,
            "message": safe_error(exc),
            "detail": redact_text(detail) if isinstance(detail, str) else None,
            "log_path": log_path,
            "next_actions": next_actions,
        },
    }


def http_ready(port: int, path: str = "/") -> bool:
    if not isinstance(port, int) or not 1 <= port <= 65535:
        return False
    try:
        with urlopen(f"http://127.0.0.1:{port}{path}", timeout=2) as response:
            return response.status == 200
    except Exception:
        return False


def _urls_for_services(services: dict, *, api_host: str = "127.0.0.1") -> dict:
    api_port = services.get("apiPort")
    web_port = services.get("webPort")
    return {
        "web": f"http://{api_host}:{web_port}" if web_port else None,
        "api": f"http://{api_host}:{api_port}" if api_port else None,
        "api_docs": f"http://{api_host}:{api_port}/docs" if api_port else None,
        "login": f"http://{api_host}:{web_port}/login" if web_port else None,
    }


def _tail_lines(path: Path, lines: int) -> list[str]:
    if not path.is_file() or path.is_symlink():
        return []
    raw = path.read_text(encoding="utf-8", errors="replace")
    return [redact_text(line) for line in raw.splitlines()[-lines:]]


def _filtering_child_environment(environment: dict) -> dict:
    return {
        **application_environment(environment),
        "PLAYWRIGHT_E2E_DATABASE_URL": environment["PLAYWRIGHT_E2E_DATABASE_URL"],
    }


async def _dev_seed_users_present(database_url: str) -> bool:
    from sqlalchemy import text
    from sqlalchemy.ext.asyncio import create_async_engine
    from sqlalchemy.pool import NullPool

    engine = create_async_engine(
        database_url,
        poolclass=NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5, "command_timeout": 5},
    )
    try:
        async with engine.connect() as connection:
            count = await connection.scalar(
                text(
                    "SELECT count(DISTINCT email) FROM public.users WHERE email = ANY(:emails)"
                ),
                {"emails": list(_DEV_SEED_EMAILS)},
            )
            return count == len(_DEV_SEED_EMAILS)
    except Exception:
        return False
    finally:
        await engine.dispose()


def _scenario_summary(resources: dict) -> dict | None:
    manifest = state_path(
        Path(resources["root"]), resources["mode"], "data", "filtering.json"
    )
    if not manifest.exists():
        return None
    try:
        document = read_state(manifest)
    except WorktreeError:
        return {
            "name": "filtering",
            "state": "corrupted",
            "manifest_path": str(manifest),
        }
    return {
        "name": "filtering",
        "state": document.get("state"),
        "manifest_path": str(manifest),
        "guide": document.get("guide"),
    }


def status_report(root: Path, identity: dict, mode: str) -> dict:
    """Fast local-only mode status without S3, Postgres, or Alembic graph probes."""
    resources = topology(root, identity, mode)
    directory = Path(resources["directory"])
    manifest_exists = state_path(root, mode, "resources.json").exists()
    logs_dir = mode_logs_dir(resources)
    record = None
    record_error = None
    try:
        record = session_record(resources)
    except WorktreeError as exc:
        record_error = safe_error(exc)
    script = str(root / "scripts/worktree_runtime.py")
    running = bool(record and process_matches(record, script))
    processes = []
    services = None
    api_http = False
    web_http = False
    if record is not None:
        try:
            processes = [
                {**child, "alive": process_matches(child, str(root))}
                for child in record.get("children", [])
            ]
        except WorktreeError as exc:
            record_error = record_error or safe_error(exc)
    if running and record is not None:
        service_path = state_path(root, mode, "services.json")
        if service_path.exists():
            try:
                candidate = read_state(service_path)
            except WorktreeError:
                candidate = {}
            if candidate.get("supervisorPid") in [
                child["pid"] for child in processes if child["alive"]
            ]:
                services = candidate
                api_http = http_ready(services.get("apiPort"), "/health/db")
                web_http = http_ready(services.get("webPort"))
    redis_status = None
    redis_path = state_path(root, mode, "redis-process.json")
    if redis_path.exists():
        try:
            redis_record = read_state(redis_path)
            alive = process_matches(redis_record, redis_record.get("binary", ""))
            redis_status = {
                "backend": "native",
                "running": alive,
                "port": redis_record.get("port") if alive else None,
            }
        except WorktreeError:
            redis_status = {
                "backend": "native",
                "running": False,
                "error": "invalid_record",
            }
    scenario = _scenario_summary(resources)
    orphaned_processes = (
        [child for child in processes if child["alive"]] if not running else []
    )
    unsettled_consumers = bool(record and record.get("unsettled_consumers"))
    state = "uninitialized" if not manifest_exists else "stopped"
    if running:
        state = (
            "running"
            if (services and api_http and web_http) or record.get("command") == "exec"
            else "starting"
        )
    elif record_error or orphaned_processes or unsettled_consumers:
        state = "orphaned"
        if record_error is None:
            record_error = (
                "e2e 消费者结算未证明；保留运行记录及资源"
                if unsettled_consumers
                else "存在本环境遗留子进程；先诊断和停止，拒绝修改资源"
            )
    workers = {
        role: (
            record.get(role, "not requested") if running and record else "not requested"
        )
        for role in _WORKER_ROLES
    }
    next_actions = []
    if state == "orphaned":
        next_actions.extend(
            [
                f"pnpm dev:worktree -- doctor --mode {mode} --json",
                f"pnpm dev:worktree -- stop --mode {mode} --json",
            ]
        )
    elif not manifest_exists:
        next_actions.append(f"pnpm dev:worktree -- init --mode {mode}")
    elif not running:
        next_actions.append(f"pnpm dev:worktree -- up --mode {mode} --detach --json")
    else:
        next_actions.append(f"pnpm dev:worktree -- stop --mode {mode}")
    healthy = bool(
        manifest_exists
        and not record_error
        and state != "orphaned"
        and (not running or state == "running")
    )
    return {
        "schema": CLI_SCHEMA,
        "ok": True,
        "initialized": True,
        "provisioned": manifest_exists,
        "mode": mode,
        "id": resources["id"],
        "confirmation": resources["confirmation"],
        "directory": str(directory),
        "state": state,
        "running": running,
        "healthy": healthy,
        "command": record.get("command") if running and record else None,
        "worker_requested": bool(record.get("worker_requested"))
        if running and record
        else False,
        "workers": workers,
        "redis": redis_status,
        "services": services,
        "urls": _urls_for_services(services) if services else None,
        "api_http": api_http if services else None,
        "web_http": web_http if services else None,
        "scenario": (
            {
                "name": scenario["name"],
                "state": scenario["state"],
                "manifest_path": scenario["manifest_path"],
            }
            if scenario
            else None
        ),
        "logs": {"dir": str(logs_dir), "exists": logs_dir.is_dir()},
        "processes": processes,
        "error": record_error,
        "next_actions": next_actions,
    }


def diagnose(backend) -> dict:
    from worktree_resources import migration_graph

    resources = backend.resources
    logs_dir = mode_logs_dir(resources)
    report = {
        "schema": CLI_SCHEMA,
        "initialized": True,
        "resources": resources,
        "checks": {},
        "errors": [],
        "logs": {"dir": str(logs_dir), "exists": logs_dir.is_dir()},
        "next_actions": [],
    }
    checks = report["checks"]

    def check(name, operation):
        try:
            checks[name] = operation()
        except Exception as exc:
            checks[name] = None
            report["errors"].append(f"{name}: {safe_error(exc)}")

    pg_state = None
    try:
        pg_state = asyncio.run(backend._inspect_postgres_batch())
        checks["database"] = pg_state["database"]
        checks["runtime_role"] = pg_state["runtime_role"]
        checks["worker_roles"] = pg_state["worker_roles"]
    except Exception as exc:
        checks["database"] = None
        checks["runtime_role"] = None
        checks["worker_roles"] = None
        report["errors"].append(f"database: {safe_error(exc)}")
    check("redis", backend.redis_info)
    check("buckets", backend.inspect_buckets)
    if (
        backend.code_root / "apps/api/app/vendor/TrackEval/trackeval_metrics/metrics.py"
    ).is_file():
        check("migration_graph", lambda: migration_graph(backend.code_root))
    else:
        checks["migration_graph"] = None
        report["errors"].append("TrackEval 子模块缺失；运行 pnpm dev:worktree -- init")
    if "S3_INPUTS_BUCKET" in resources["buckets"]:
        check("inputs_bucket_versioning", backend.inputs_bucket_versioning)
        versioning = checks.get("inputs_bucket_versioning")
        if versioning is not None and versioning.get("Status") != "Enabled":
            report["errors"].append("独立输入 bucket 尚未启用 versioning；运行 init")
    if checks.get("database"):
        check("database_revisions", lambda: asyncio.run(backend.revisions()))
        check("runtime_login", lambda: asyncio.run(backend.verify_runtime_login()))
    else:
        report["errors"].append("独立数据库尚未创建；运行 init")
    if checks.get("buckets") is not None:
        try:
            validate_inventory(
                resources,
                {key: checks.get(key) for key in ("database", "redis", "buckets")},
            )
        except ValueError as exc:
            report["errors"].append(str(exc))
        if any(value is None for value in checks["buckets"].values()):
            report["errors"].append("部分 bucket 尚未创建")
    if checks.get("migration_graph") and checks.get("database_revisions") is not None:
        try:
            validate_revisions(
                *checks["migration_graph"], checks["database_revisions"], skip=True
            )
        except ValueError as exc:
            report["errors"].append(str(exc))
    redis_info = checks.get("redis")
    if (
        redis_info
        and redis_info["running"]
        and redis_info["owner"] == resources["owner"]
    ):

        def ping():
            import redis

            with redis.Redis(
                host="127.0.0.1", port=redis_info["port"], socket_timeout=2
            ) as client:
                return client.ping()

        check("redis_ping", ping)
    else:
        report["errors"].append("独立 Redis 未运行；init/up 会启动它")
    scenario = _scenario_summary(resources)
    if scenario is not None:
        checks["scenario"] = {
            "name": scenario["name"],
            "state": scenario["state"],
            "manifest_path": scenario["manifest_path"],
        }
    if resources["mode"] in {"test", "e2e"}:
        store_manifest = state_path(
            Path(resources["root"]), resources["mode"], "fixture-store-owner.json"
        )
        checks["fixture_store"] = {
            "present": store_manifest.exists(),
            "manifest_path": str(store_manifest),
        }
    check("session", lambda: session_record(resources))
    record = checks["session"]
    script = str(backend.code_root / "scripts/worktree_runtime.py")
    report["running"] = bool(record and process_matches(record, script))
    report["state"] = "stopped"
    for role in _WORKER_ROLES:
        report[role] = "not requested"
    if resources["mode"] == "e2e":
        marker_path = state_path(Path(resources["root"]), "e2e", "inference-owner.json")
        if marker_path.exists():

            def inference_status():
                marker = read_state(marker_path)
                require_owner("inference-owner", marker, resources["owner"])
                return {
                    "phase": marker.get("phase"),
                    "alive": process_matches(
                        marker,
                        str(
                            backend.code_root / "scripts/fixture_inference_services.py"
                        ),
                    ),
                }

            check("inference_owner", inference_status)
            status = checks.get("inference_owner")
            if not status or not status["alive"] or not report["running"]:
                report["errors"].append("推理夹具 owner 尚未确认结算；保留记录")
    if report["running"]:
        report["state"] = "running"
        report["processes"] = [
            {**child, "alive": process_matches(child, str(backend.code_root))}
            for child in record.get("children", [])
        ]
        for role in _WORKER_ROLES:
            report[role] = record.get(role, "not requested")
        service_path = state_path(
            Path(resources["root"]), resources["mode"], "services.json"
        )
        if service_path.exists():
            check("service_record", lambda: read_state(service_path))
            services = checks["service_record"] or {}
            if services.get("supervisorPid") in [
                child["pid"] for child in report["processes"] if child["alive"]
            ]:
                report["services"] = services
                report["urls"] = _urls_for_services(services)
                checks["api_http"] = http_ready(services.get("apiPort"), "/health/db")
                checks["web_http"] = http_ready(services.get("webPort"))
                if not checks["api_http"] or not checks["web_http"]:
                    report["errors"].append("运行中的 API/Web 未通过 HTTP 就绪检查")
        if record.get("command") == "up" and "services" not in report:
            report["state"] = "starting"
            report["errors"].append("API/Web 尚未就绪")
        for role in _WORKER_ROLES:
            if record.get("worker_requested") and not record.get(role):
                report[role] = "starting"
                report["state"] = "starting"
                report["errors"].append(f"{role} 尚未确认注册")
        if any(not child["alive"] for child in report["processes"]):
            report["errors"].append("部分子进程已经退出")
    elif record is not None:
        orphaned = []
        try:
            orphaned = [
                {**child, "alive": process_matches(child, str(backend.code_root))}
                for child in record.get("children", [])
            ]
        except WorktreeError as exc:
            report["errors"].append(f"orphaned_children: {safe_error(exc)}")
        if any(child["alive"] for child in orphaned):
            report["processes"] = orphaned
            report["state"] = "orphaned"
            report["errors"].append("存在本环境遗留子进程；先诊断和停止，拒绝修改资源")
            report["next_actions"].append(
                f"pnpm dev:worktree -- stop --mode {resources['mode']}"
            )
        if record.get("unsettled_consumers"):
            report["state"] = "orphaned"
            report["errors"].append("e2e 消费者结算未证明；保留运行记录及资源")
    if isinstance(checks.get("session"), dict) and "children" in checks["session"]:
        checks["session"] = {
            key: value for key, value in checks["session"].items() if key != "children"
        }
    graph = checks.get("migration_graph")
    if graph:
        checks["migration_graph"] = {"revision_count": len(graph[0]), "heads": graph[1]}
    report["healthy"] = not report["errors"]
    report["ok"] = report["healthy"]
    if not report["healthy"]:
        if (
            checks.get("database") is None
            or not redis_info
            or not redis_info.get("running")
        ):
            report["next_actions"].append(
                f"pnpm dev:worktree -- init --mode {resources['mode']}"
            )
        if report["running"]:
            report["next_actions"].append(
                f"pnpm dev:worktree -- logs --mode {resources['mode']}"
            )
    elif not report["running"]:
        report["next_actions"].append(
            f"pnpm dev:worktree -- up --mode {resources['mode']} --detach --json"
        )
    return report


def stop_environment(backend, *, quiet: bool = False) -> None:
    resources = backend.resources
    record = session_record(resources)
    script = str(backend.code_root / "scripts/worktree_runtime.py")
    if record and process_matches(record, script):
        if os.getpgid(record["pid"]) == record["pid"]:
            os.killpg(record["pid"], signal.SIGTERM)
        else:
            os.kill(record["pid"], signal.SIGTERM)
        deadline = time.monotonic() + 25
        while process_matches(record, script) and time.monotonic() < deadline:
            time.sleep(0.1)
        if process_matches(record, script):
            raise WorktreeError("环境未在 25 秒内停止；不会强制终止未确认的进程")
    with environment_lock(resources):
        record = session_record(resources)
        if record and record.get("unsettled_consumers"):
            raise WorktreeError("e2e 消费者结算未证明；保留运行记录及资源")
        if record and any(
            process_matches(child, str(backend.code_root))
            for child in record.get("children", [])
        ):
            raise WorktreeError("发现遗留子进程；请先检查 doctor，不会将它们视为已停止")
        if resources["mode"] == "e2e":
            from fixture_inference_services import FixtureInferenceServices

            FixtureInferenceServices(
                backend, code_root=backend.code_root
            ).assert_stopped()
        backend.stop_redis()
    if not quiet:
        print("[dev:worktree] 本环境已停止，数据库和对象数据保留")


def reject_orphans(backend, *, allow_inference=False) -> None:
    previous = session_record(backend.resources)
    if previous and previous.get("unsettled_consumers"):
        raise WorktreeError("e2e 消费者结算未证明；保留运行记录及资源")
    if allow_inference:
        receipt = previous
        if previous and previous.get("phase") == "prelaunch":
            receipt = previous.get("predecessor")
        if (
            not receipt
            or not receipt.get("supervisor_reaped")
            or receipt.get("descendant_boundary", {}).get("state") != "settled"
        ):
            raise WorktreeError("原监督进程没有已确认的完成回执；保留运行记录")
        if previous.get("phase") in {"admitting", "admitted"}:
            raise WorktreeError("新消费者准入尚未证明结算；保留运行记录")
    if previous and any(
        process_matches(child, str(backend.code_root))
        for child in previous.get("children", [])
    ):
        raise WorktreeError("存在本环境遗留子进程；先诊断和停止，拒绝修改资源")
    if backend.resources["mode"] == "e2e" and not allow_inference:
        from fixture_inference_services import FixtureInferenceServices

        FixtureInferenceServices(backend, code_root=backend.code_root).assert_stopped()


def register_child(record: dict, handle: dict | None, role: str) -> None:
    if not handle:
        raise WorktreeError(f"{role} 的进程身份无法验证；拒绝留下未登记的运行进程")
    record["children"] = [
        child for child in record["children"] if child["pid"] != handle["pid"]
    ]
    record["children"].append({**handle, "role": role})


def _waitid_exit_code(result):
    if result.si_code == os.CLD_EXITED:
        return result.si_status
    if result.si_code in {os.CLD_KILLED, os.CLD_DUMPED}:
        return -result.si_status
    raise WorktreeError("e2e 子进程退出状态无法识别")


def _e2e_child_status(child, descriptor=None):
    """Observe an exact child without reaping or fabricating a missing wait status."""
    if child.returncode is not None:
        raise WorktreeError("e2e 子进程已在边界外回收；退出状态无法证明")
    owned = descriptor is None
    descriptor = open_pidfd(child.pid) if owned else descriptor
    try:
        result = waitid_pidfd(descriptor, os.WEXITED | os.WNOHANG | os.WNOWAIT)
    except ChildProcessError:
        raise WorktreeError("e2e 子进程退出状态无法证明") from None
    finally:
        if owned:
            os.close(descriptor)
    if result is None:
        return None
    return _waitid_exit_code(result)


def _matches_supervisor_exit_receipt(descriptor, result):
    if descriptor is None or result < 0:
        return False
    try:
        return os.read(descriptor, 4) == str(result).encode() and not os.read(
            descriptor, 1
        )
    except BlockingIOError:
        return False


def finish_e2e_direct_children(
    children, record, record_path, *, command_exit, request_stop, deadline
):
    """Require an acknowledged supervisor exit and requested, zero-exit workers."""
    entries = {item["pid"]: item for item in record["children"]}
    requested = set()
    failures = []
    descriptors = {}

    def unresolved(reason):
        if not record.get("unsettled_consumers"):
            record["unsettled_consumers"] = {"reason": reason}
        atomic_json(record_path, record)

    try:
        for child in children:
            entry = entries.get(child.pid)
            if entry is None:
                failures.append(f"unregistered:{child.pid}")
            descriptor = open_pidfd(child.pid)
            descriptors[child.pid] = descriptor
            observed = _e2e_child_status(child, descriptor)
            if entry is not None and observed is not None:
                entry["observed_exit_code"] = observed
            if request_stop and observed is None:
                try:
                    pidfd_send_signal(descriptor, signal.SIGTERM)
                except ProcessLookupError:
                    failures.append(f"signal_unproved:{child.pid}")
                else:
                    requested.add(child.pid)
            if entry is not None:
                entry["shutdown_requested"] = child.pid in requested
        atomic_json(record_path, record)

        for child in children:
            while True:
                observed = _e2e_child_status(child, descriptors[child.pid])
                if observed is not None:
                    break
                if time.monotonic() >= deadline:
                    raise WorktreeError(f"e2e 子进程 {child.pid} 未在期限内退出")
                time.sleep(0.05)
            try:
                receipt = waitid_pidfd(descriptors[child.pid], os.WEXITED)
            except ChildProcessError:
                raise WorktreeError(f"e2e 子进程 {child.pid} 退出回执丢失") from None
            if receipt.si_code == os.CLD_EXITED:
                result = receipt.si_status
            elif receipt.si_code in {os.CLD_KILLED, os.CLD_DUMPED}:
                result = -receipt.si_status
            else:
                raise WorktreeError(f"e2e 子进程 {child.pid} 退出回执无效")
            if receipt.si_pid != child.pid or result != observed:
                raise WorktreeError(f"e2e 子进程 {child.pid} 退出回执不一致")
            os.close(descriptors.pop(child.pid))
            child.returncode = result
            entry = entries.get(child.pid)
            if entry is not None:
                entry["exit_code"] = result
                entry["exit_observed"] = True
                role = entry["role"]
                if role == "supervisor":
                    acknowledged = result == command_exit and child.pid not in requested
                    entry["command_exit_acknowledged"] = acknowledged
                    if not acknowledged:
                        failures.append(f"{role}:{result}")
                elif role in _WORKER_ROLES:
                    if (
                        command_exit is None
                        or child.pid not in requested
                        or result != 0
                    ):
                        failures.append(f"{role}:{result}")
                else:
                    failures.append(f"unexpected_role:{role}")
            atomic_json(record_path, record)
        if failures:
            unresolved("direct_child_exit_unproved")
            raise WorktreeError("e2e 直接子进程未协作完成：" + ", ".join(failures))
    except BaseException:
        unresolved("direct_child_exit_unproved")
        raise
    finally:
        _UNSETTLED_E2E_PIDFDS.extend(descriptors.values())


def run_processes(
    backend, options, *, fixture_inference=None, coordinator_input=None
) -> int:
    resources = backend.resources
    root = backend.code_root
    record_path = state_path(Path(resources["root"]), resources["mode"], "run.json")
    children = []
    stopping = False
    stop_signal = None
    inference = None
    selected_inference = fixture_inference
    exit_code = None
    supervisor_receipt_fd = None
    supervisor_receipt_writer = None
    boundary_proven = False
    canonical_e2e = resources["mode"] == "e2e" and options.command in {
        "exec",
        "recover-inference",
    }
    needs_fixture_inference = (
        canonical_e2e or bool(options.scenario) or options.with_inference
    )
    ai_request_worker = os.environ.get("PLAYWRIGHT_AI_REQUEST_WORKER") == "1"
    if ai_request_worker and not (
        resources["mode"] == "e2e" and options.command == "exec" and options.with_worker
    ):
        raise WorktreeError("当前题 AI 门禁需要 exec --mode e2e --with-worker")
    if coordinator_input is not None and (
        not canonical_e2e
        or fixture_inference is None
        or not isinstance(coordinator_input, dict)
    ):
        raise WorktreeError("协调器私有输入需要外部管理的 e2e 推理 owner")
    previous = (
        session_record(resources) if options.command == "recover-inference" else None
    )
    prior_subreaper = establish_e2e_subreaper() if canonical_e2e else None
    identity = process_handle(os.getpid(), str(root / "scripts/worktree_runtime.py"))
    if not identity:
        raise WorktreeError("无法核对运行进程身份；拒绝启动")
    record = {
        "owner": resources["owner"],
        **identity,
        "children": [],
        "command": options.command,
        "worker_requested": options.with_worker,
    }
    if canonical_e2e:
        record["phase"] = "prelaunch"
    if previous:
        record["predecessor"] = (
            previous.get("predecessor")
            if previous.get("phase") == "prelaunch"
            else previous
        )
        record["prelaunch_failures"] = list(previous.get("prelaunch_failures", []))
    atomic_json(record_path, record)

    def retain_consumers(reason):
        if not canonical_e2e or not children or record.get("unsettled_consumers"):
            return
        record["unsettled_consumers"] = {"reason": reason, "snapshot": None}
        atomic_json(record_path, record)
        try:
            snapshot = capture_descendants([child.pid for child in children], str(root))
        except (OSError, ValueError, subprocess.SubprocessError):
            snapshot = {"error": "process_tree_unavailable"}
        record["unsettled_consumers"]["snapshot"] = snapshot
        atomic_json(record_path, record)

    def child_status(child):
        return _e2e_child_status(child) if canonical_e2e else child.poll()

    def signal_children(sig):
        for child in children:
            try:
                if canonical_e2e:
                    descriptor = open_pidfd(child.pid)
                    try:
                        if _e2e_child_status(child, descriptor) is None:
                            pidfd_send_signal(descriptor, sig)
                    finally:
                        os.close(descriptor)
                elif child.poll() is None:
                    os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass

    def request_stop(sig, _frame):
        nonlocal stopping, stop_signal
        if stopping:
            return
        stopping = True
        stop_signal = sig
        try:
            retain_consumers(f"signal_{sig}")
        finally:
            signal_children(sig)

    old_signals = {
        sig: signal.signal(sig, request_stop) for sig in (signal.SIGINT, signal.SIGTERM)
    }
    try:
        if fixture_inference is None:
            backend.prepare(
                skip_migrations=options.skip_migrations,
                with_fixture_store=True if options.with_fixture_store else None,
            )
            if needs_fixture_inference:
                asyncio.run(backend.prepare_fixture_inference_database())
        else:
            from fixture_inference_services import FixtureInferenceServices

            if (
                not canonical_e2e
                or not isinstance(fixture_inference, FixtureInferenceServices)
                or fixture_inference.backend is not backend
                or (
                    options.command != "recover-inference"
                    and (
                        not backend._prepared or not backend._fixture_inference_prepared
                    )
                )
            ):
                raise WorktreeError("外部推理 owner 需要已准备的同一 e2e 环境")
        if stopping:
            return 128 + stop_signal if canonical_e2e else 0
        environment = backend.environment()
        if options.command == "recover-inference":
            record["phase"] = "verifying"
            atomic_json(record_path, record)
            try:
                environment.update(
                    asyncio.run(backend.reattach_fixture_store(environment))
                )
            except BaseException:
                record["phase"] = "prelaunch"
                atomic_json(record_path, record)
                raise
            record["phase"] = "prelaunch"
            atomic_json(record_path, record)
        if needs_fixture_inference:
            if fixture_inference is None:
                from fixture_inference_services import FixtureInferenceServices

                inference = FixtureInferenceServices(backend, code_root=root)
                inference.start()
                selected_inference = inference
            environment.update(
                selected_inference.verified_selection(resources, code_root=root)
            )
        if ai_request_worker:
            from sqlalchemy.engine import make_url

            runtime = make_url(environment["DATABASE_URL"])
            if (
                runtime != backend.runtime_url()
                or runtime.database != resources["database"]
                or runtime.username == backend.url.username
            ):
                raise WorktreeError(
                    "当前题 AI API 与 worker 必须使用本环境普通数据库账号"
                )
            for key in ("PREANNOTATE_GPU_QUEUE", "PREANNOTATE_CPU_QUEUE"):
                selectors = [
                    value for name, value in environment.items() if name.upper() == key
                ]
                if any(value != "ml.cpu" for value in selectors):
                    raise WorktreeError(f"当前题 AI 门禁要求 {key}=ml.cpu")
                environment[key] = "ml.cpu"
            print(
                f"[dev:worktree] 当前题 AI：数据库 {runtime.database}，普通账号 {runtime.username}，"
                "受限 Jobs 发布及私有路由、健康、模型执行已就绪",
                flush=True,
            )
        if options.scenario:
            environment = {
                key: value
                for key, value in environment.items()
                if key.upper() != "DEBUG"
            }
            environment["DEBUG"] = "false"

        log_dir = (
            mode_logs_dir(resources)
            if options._detached_child and options.command == "up"
            else None
        )
        if log_dir is not None:
            log_dir.mkdir(mode=0o700, parents=True, exist_ok=True)

        def launch(
            command,
            label,
            cwd,
            *,
            child_environment=None,
            private_environment=None,
            pass_fds=(),
            log_name=None,
        ):
            if canonical_e2e:
                record["phase"] = "admitting"
                atomic_json(record_path, record)
            log_fd = None
            try:
                if log_dir is not None and log_name:
                    log_fd = os.open(
                        log_dir / f"{log_name}.log",
                        os.O_CREAT | os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW,
                        0o600,
                    )
                    os.fchmod(log_fd, 0o600)
                child = subprocess.Popen(
                    command,
                    cwd=cwd,
                    env=environment if child_environment is None else child_environment,
                    stdin=subprocess.PIPE
                    if private_environment is not None
                    else (subprocess.DEVNULL if log_fd is not None else None),
                    stdout=log_fd,
                    stderr=log_fd,
                    start_new_session=True,
                    pass_fds=pass_fds,
                )
            finally:
                if log_fd is not None:
                    os.close(log_fd)
            children.append(child)
            if canonical_e2e and stopping:
                retain_consumers(f"signal_{stop_signal}")
                signal_children(stop_signal)
            process = process_handle(child.pid, str(root))
            if process:
                register_child(record, process, label)
                if canonical_e2e:
                    record["phase"] = "admitted"
                atomic_json(record_path, record)
            elif canonical_e2e or child.poll() is None:
                raise WorktreeError(f"{label} 的进程身份无法验证；停止该子进程")
            if private_environment is not None:
                try:
                    with child.stdin as stream:
                        stream.write(json.dumps(private_environment).encode())
                except BrokenPipeError as exc:
                    raise WorktreeError(
                        "监督进程在接收 API 配置前退出；请检查前面的启动错误"
                    ) from exc
            return child

        if options.command == "recover-inference":
            authority = state_path(
                Path(resources["root"]), "e2e", "fixture-authority", "owner.json"
            )
            if not authority.exists() or authority.is_symlink():
                raise WorktreeError("原夹具 authority 记录缺失；拒绝恢复")
            seed_script = root / "apps/web/e2e/fixtures/seed-request.py"
            verification = (
                "import importlib.util,json,os,sys;"
                "os.environ.clear();os.environ.update(json.load(sys.stdin));"
                f"sys.path[:0]=[{str(root / 'scripts')!r},{str(root / 'apps/api')!r}];"
                f"s=importlib.util.spec_from_file_location('fixture_authority_verify',{str(seed_script)!r});"
                "m=importlib.util.module_from_spec(s);sys.modules[s.name]=m;s.loader.exec_module(m);"
                "m.verify_existing_owner()"
            )
            verifier = launch(
                [sys.executable, "-c", verification],
                "authority-verifier",
                root,
                child_environment={
                    key: os.environ[key]
                    for key in ("PATH", "HOME", "LANG", "LC_ALL")
                    if key in os.environ
                },
                private_environment=environment,
            )
            result = verifier.wait()
            with selected_inference._lifecycle_lock:
                settle_e2e_descendants(record, record_path, selected_inference)
            children.remove(verifier)
            record["children"] = [
                child for child in record["children"] if child["pid"] != verifier.pid
            ]
            record["phase"] = "prelaunch"
            atomic_json(record_path, record)
            if result != 0:
                raise WorktreeError("原夹具 authority 身份或配置无法验证")

        acceptance_path = None
        if options.scenario:
            seed = launch(
                [sys.executable, str(root / "scripts/worktree_filtering.py")],
                "scenario",
                root / "apps/api",
                child_environment=_filtering_child_environment(environment),
                log_name="runtime",
            )
            while seed.poll() is None and not stopping:
                time.sleep(0.1)
            if stopping:
                return 0
            if seed.returncode != 0:
                raise WorktreeError(
                    "筛选验收数据准备失败；未启动页面，请检查上面的原因"
                )
            children.remove(seed)
            record["children"] = [
                child for child in record["children"] if child["pid"] != seed.pid
            ]
            acceptance_path = str(state_path(root, "e2e", "data", "filtering.json"))
            record["scenario"] = options.scenario
            atomic_json(record_path, record)
        elif (
            options.mode == "dev"
            and options.command == "up"
            and not asyncio.run(_dev_seed_users_present(environment["DATABASE_URL"]))
        ):
            seed = launch(
                [
                    sys.executable,
                    "-m",
                    "scripts.seed",
                    "--users-only",
                ],
                "dev-seed",
                root / "apps/api",
                child_environment=application_environment(environment),
                log_name="runtime",
            )
            while seed.poll() is None and not stopping:
                time.sleep(0.1)
            if stopping:
                return 0
            if seed.returncode != 0:
                raise WorktreeError(
                    "开发测试账号初始化失败；未启动页面，请检查上面的原因"
                )
            children.remove(seed)
            record["children"] = [
                child for child in record["children"] if child["pid"] != seed.pid
            ]

        if options.with_worker:
            from celery import Celery

            broker_env = _recovery_broker_environment(environment)
            dispatch_url = backend.jobs_database_url("jobs-dispatch")
            recovery_database = dispatch_url.replace(
                "postgresql://", "postgresql+asyncpg://", 1
            )
            worker_tasks = [
                "app.workers.audit.persist_audit_entry",
                "app.workers.tasks.batch_predict",
            ]
            schedules = ["recover-job-dispatches"]
            if options.with_inference:
                worker_tasks.append("app.workers.ml_health.check_ml_backends_health")
                schedules.append("check-ml-backends-health")
            worker_specs = (
                (
                    "worker",
                    "",
                    "default,media,cleanup,audit,export,image-pyramid,ml.cpu",
                    environment["DATABASE_URL"],
                    worker_tasks,
                ),
                (
                    "maintenance_worker",
                    "-maintenance",
                    "maintenance",
                    environment["MIGRATION_DATABASE_URL"],
                    ("app.workers.audit_partition.ensure_future_audit_partitions",),
                ),
                (
                    "jobs_recovery_worker",
                    "-jobs-recovery",
                    "jobs.recovery",
                    recovery_database,
                    ("app.workers.jobs_dispatch.recover_job_dispatches",),
                ),
            )
            pending: dict[str, dict] = {}
            for role, suffix, queues, database_url, required_tasks in worker_specs:
                worker_name = (
                    f"worktree-{resources['id']}-{resources['mode']}{suffix}@local"
                )
                if role == "jobs_recovery_worker":
                    worker_environment = {
                        **broker_env,
                        "JOBS_DISPATCH_DATABASE_URL": dispatch_url,
                        "JOBS_PUBLICATION_DATABASE_URL": environment[
                            "JOBS_PUBLICATION_DATABASE_URL"
                        ],
                    }
                else:
                    worker_environment = application_environment(environment)
                    if role == "worker":
                        worker_environment.update(backend.assets_worker_environment())
                        roles = Path(environment["YOAO_DATA_DIR"]) / "capabilities"
                        worker_environment.update(
                            YOAO_SCHEDULE_CAP_FILE=str(roles / "schedule/schedule.cap"),
                            YOAO_CHANNEL_CAP_FILE=str(roles / "channel/channel.cap"),
                            YOAO_NOTIFICATION_KEY_FILE=str(
                                roles / "notification/notification.key"
                            ),
                        )
                    if role == "maintenance_worker" or ai_request_worker:
                        worker_environment["JOBS_PUBLICATION_DATABASE_URL"] = ""
                worker = launch(
                    [
                        sys.executable,
                        "-m",
                        "celery",
                        "-A",
                        "app.workers.celery_app",
                        "worker",
                        "--pool=solo",
                        "--concurrency=1",
                        "--loglevel=WARNING",
                        f"--hostname={worker_name}",
                        f"--queues={queues}",
                    ],
                    role,
                    root / "apps/api",
                    child_environment={
                        **worker_environment,
                        "YOAO_SUPERVISOR_SERVICE": role,
                        "DATABASE_URL": database_url,
                    },
                    log_name=role,
                )
                pending[worker_name] = {
                    "role": role,
                    "queues": queues,
                    "required_tasks": required_tasks,
                    "process": worker,
                }
            client = Celery(
                "worktree_readiness", broker=broker_env["CELERY_BROKER_URL"]
            )
            try:
                deadline = time.monotonic() + 60
                while pending and not stopping and time.monotonic() < deadline:
                    for worker_name, spec in list(pending.items()):
                        if child_status(spec["process"]) is not None:
                            raise WorktreeError(
                                f"本工作树 {spec['role']} 在注册前退出",
                                code="worker_exit",
                                log_path=str(log_dir / f"{spec['role']}.log")
                                if log_dir
                                else None,
                                next_actions=[
                                    f"pnpm dev:worktree -- logs --mode {resources['mode']} --service {spec['role']}"
                                ],
                            )
                    inspector = client.control.inspect(
                        destination=list(pending), timeout=0.5
                    )
                    registered = inspector.registered() or {}
                    active = inspector.active_queues() or {}
                    for worker_name in list(pending):
                        spec = pending[worker_name]
                        if set(spec["required_tasks"]).issubset(
                            registered.get(worker_name, [])
                        ) and worker_queues_match(
                            worker_name, spec["queues"], active.get(worker_name, [])
                        ):
                            record[spec["role"]] = worker_name
                            handle = process_handle(spec["process"].pid, str(root))
                            if not handle:
                                raise WorktreeError(f"{spec['role']} 在注册后退出")
                            register_child(record, handle, spec["role"])
                            atomic_json(record_path, record)
                            print(
                                f"[dev:worktree] {spec['role']} 已注册：{worker_name}"
                                f"（PID {spec['process'].pid}；队列 {spec['queues']}；"
                                f"任务 {', '.join(spec['required_tasks'])}）",
                                flush=True,
                            )
                            del pending[worker_name]
                    if pending and not stopping:
                        time.sleep(0.1)
                if pending and not stopping:
                    missing = ", ".join(spec["role"] for spec in pending.values())
                    raise WorktreeError(
                        f"本工作树 worker 未就绪：{missing}；请检查注册任务与队列，不会复用共享 worker",
                        code="worker_timeout",
                        next_actions=[
                            f"pnpm dev:worktree -- logs --mode {resources['mode']} --service worker"
                        ],
                    )
            finally:
                client.close()
            schedule_path = str(
                state_path(
                    Path(resources["root"]), resources["mode"], "data", "jobs-beat"
                )
            )
            recovery_beat_command = (
                "from app.workers.celery_app import celery_app; "
                f"celery_app.conf.beat_schedule = {{key: celery_app.conf.beat_schedule[key] for key in {schedules!r}}}; "
                f"celery_app.start(['beat', '--loglevel=WARNING', {('--schedule=' + schedule_path)!r}])"
            )
            beat = launch(
                [sys.executable, "-c", recovery_beat_command],
                "jobs_recovery_beat",
                root / "apps/api",
                child_environment=broker_env,
                log_name="jobs_recovery_beat",
            )
            time.sleep(0.5)
            if not stopping and child_status(beat) is not None:
                raise WorktreeError(
                    "jobs_recovery_beat 启动后立即退出",
                    code="beat_exit",
                    log_path=str(log_dir / "jobs_recovery_beat.log")
                    if log_dir
                    else None,
                    next_actions=[
                        f"pnpm dev:worktree -- logs --mode {resources['mode']} --service jobs_recovery_beat"
                    ],
                )
            record["jobs_recovery_beat"] = beat.pid
            atomic_json(record_path, record)
        if stopping:
            return 128 + stop_signal if canonical_e2e else 0
        module = (root / "scripts/dev-worktree.mjs").as_uri()
        ports = {"apiPort": options.api_port, "webPort": options.web_port}
        if canonical_e2e:
            supervisor_receipt_fd, supervisor_receipt_writer = os.pipe2(
                os.O_CLOEXEC | os.O_NONBLOCK
            )
            ports.update(cooperativeE2e=True, exitReceiptFd=supervisor_receipt_writer)
        if options.command in {"exec", "recover-inference"}:
            expression = f"import {{runIsolatedCommand}} from {json.dumps(module)}; process.exitCode = await runIsolatedCommand({json.dumps(options.execute)}, {json.dumps(ports)});"
            supervisor_environment = environment
            private_environment = coordinator_input
        else:
            state = str(
                state_path(Path(resources["root"]), resources["mode"], "services.json")
            )
            args = [
                "--api-port",
                str(options.api_port),
                "--web-port",
                str(options.web_port),
            ]
            supervisor_options = {
                "statePath": state,
                "acceptancePath": acceptance_path,
                "logDir": str(log_dir) if log_dir is not None else None,
                "quiet": bool(options._detached_child),
                "mode": resources["mode"],
                "minioProxyTarget": environment.get("S3_PROXY_TARGET"),
            }
            expression = (
                "import {readFileSync} from 'node:fs'; "
                f"import {{runDevWorktree}} from {json.dumps(module)}; "
                "const apiEnvironment = JSON.parse(readFileSync(0, 'utf8')); "
                f"await runDevWorktree({json.dumps(args)}, {{...{json.dumps(supervisor_options)}, apiEnvironment}});"
            )
            supervisor_environment = frontend_environment(environment)
            private_environment = application_environment(environment)
        supervisor = launch(
            ["node", "--input-type=module", "-e", expression],
            "supervisor",
            root,
            child_environment=supervisor_environment,
            private_environment=private_environment,
            pass_fds=(
                ()
                if supervisor_receipt_writer is None
                else (supervisor_receipt_writer,)
            ),
            log_name="supervisor",
        )
        while child_status(supervisor) is None and not stopping:
            if (
                selected_inference is not None
                and not selected_inference.supervision_ready()
            ):
                raise WorktreeError("推理夹具 owner 意外退出；保留资源")
            if any(
                child_status(child) is not None
                for child in children
                if child is not supervisor
            ):
                raise WorktreeError(
                    "本环境 worker 意外退出；停止 API/Web，避免显示虚假的就绪状态"
                )
            time.sleep(0.1)
        exit_code = (
            (128 + stop_signal if canonical_e2e else 0)
            if stopping
            else child_status(supervisor)
        )
        return exit_code
    finally:
        original = sys.exception()
        cleanup_error = None
        command_exit = None
        try:
            if supervisor_receipt_writer is not None:
                os.close(supervisor_receipt_writer)
            if original is not None and record.get("phase") == "prelaunch" and previous:
                record["prelaunch_failures"].append(type(original).__name__)
                atomic_json(record_path, record)
            if canonical_e2e:
                if (
                    original is None
                    and not stopping
                    and exit_code is not None
                    and _matches_supervisor_exit_receipt(
                        supervisor_receipt_fd, exit_code
                    )
                ):
                    command_exit = exit_code
                else:
                    retain_consumers("command_failed")
            deadline = time.monotonic() + 12
            if canonical_e2e:
                finish_e2e_direct_children(
                    children,
                    record,
                    record_path,
                    command_exit=command_exit,
                    request_stop=not stopping,
                    deadline=deadline,
                )
            else:
                if not stopping:
                    signal_children(signal.SIGTERM)
                for child in children:
                    try:
                        child.wait(timeout=max(0.1, deadline - time.monotonic()))
                    except subprocess.TimeoutExpired:
                        os.killpg(child.pid, signal.SIGKILL)
                        child.wait(timeout=5)
            if canonical_e2e and command_exit is not None and not stopping:
                lock = (
                    selected_inference._lifecycle_lock
                    if selected_inference
                    else nullcontext()
                )
                try:
                    with lock:
                        settle_e2e_descendants(record, record_path, selected_inference)
                except BaseException:
                    record["unsettled_consumers"] = {
                        "reason": "descendant_boundary_unproved",
                        "boundary": record.get("descendant_boundary"),
                    }
                    atomic_json(record_path, record)
                    raise
                boundary_proven = True
                record["phase"] = "completed"
                record["supervisor_reaped"] = True
                atomic_json(record_path, record)
            children_exited = all(child.returncode is not None for child in children)
            if inference is not None and not record.get("unsettled_consumers"):
                if not canonical_e2e and children_exited:
                    filtering_manifest = state_path(
                        Path(resources["root"]),
                        resources["mode"],
                        "data",
                        "filtering.json",
                    )
                    if filtering_manifest.exists():
                        inference.pause()
                    else:
                        inference.close()
                elif (
                    boundary_proven
                    or (not canonical_e2e and not children)
                    or (not children and record.get("phase") == "prelaunch")
                ):
                    inference.close()
        except BaseException as error:
            cleanup_error = error
        finally:
            try:
                if supervisor_receipt_fd is not None:
                    os.close(supervisor_receipt_fd)
                if canonical_e2e and record.get("unsettled_consumers"):
                    retain_adopted_evidence(record, record_path, selected_inference)
                if canonical_e2e and (boundary_proven or not children):
                    if (
                        ctypes.CDLL(None, use_errno=True).prctl(
                            36, prior_subreaper, 0, 0, 0
                        )
                        != 0
                    ):
                        raise WorktreeError("无法恢复原 subreaper 状态")
            except BaseException as error:
                cleanup_error = (
                    BaseExceptionGroup("e2e 清理与身份记录失败", [cleanup_error, error])
                    if cleanup_error is not None
                    else error
                )
            for sig, handler in old_signals.items():
                signal.signal(sig, handler)
            marker = state_path(
                Path(resources["root"]), resources["mode"], "inference-owner.json"
            )
            if (
                cleanup_error is None
                and not marker.exists()
                and not record.get("unsettled_consumers")
            ):
                record_path.unlink(missing_ok=True)
        if cleanup_error is not None:
            if original is not None:
                raise BaseExceptionGroup(
                    "e2e 执行与 owner 清理均失败", [original, cleanup_error]
                ) from None
            if exit_code not in (None, 0):
                raise BaseExceptionGroup(
                    "e2e 命令失败且 owner 清理未完成",
                    [WorktreeError(f"e2e 命令退出码 {exit_code}"), cleanup_error],
                ) from None
            raise cleanup_error


def _cleanup_manual_scenario(backend, root: Path) -> bool:
    """Clean a preserved manual filtering scenario using its owned fixture authority."""
    filtering_path = state_path(root, "e2e", "data", "filtering.json")
    if not filtering_path.exists():
        return False
    from fixture_inference_services import FixtureInferenceServices

    backend.start_redis()
    base_env = backend.environment()
    store_env = asyncio.run(backend.reattach_fixture_store(base_env))
    backend._fixture_overrides = store_env
    inference = FixtureInferenceServices(backend, code_root=root)
    inference.start()
    cleaned = False
    try:
        environment = {
            **backend.environment(),
            **inference.verified_selection(backend.resources, code_root=root),
            "DEBUG": "false",
        }
        result = subprocess.run(
            [sys.executable, str(root / "scripts/worktree_filtering.py"), "--cleanup"],
            cwd=root / "apps/api",
            env=_filtering_child_environment(environment),
            capture_output=True,
            text=True,
            timeout=60,
        )
        if result.returncode != 0:
            detail = redact_text((result.stderr or result.stdout or "").strip())
            summary = detail.splitlines()[-1][:240] if detail else None
            message = "筛选验收数据清理失败"
            if summary:
                message = f"{message}：{summary}"
            raise WorktreeError(message, code="scenario_cleanup_failed", detail=summary)
        cleaned = True
    finally:
        if cleaned:
            inference.close()
        else:
            inference.pause()
    return True


def _read_mode_logs(resources: dict, *, service: str, lines: int, follow: bool) -> dict:
    logs_dir = mode_logs_dir(resources)
    selected = list(_SERVICE_LOG_FILES) if service == "all" else [service]
    if follow:
        paths = [
            (name, logs_dir / _SERVICE_LOG_FILES[name])
            for name in selected
            if (logs_dir / _SERVICE_LOG_FILES[name]).is_file()
        ]
        if not paths:
            raise WorktreeError(
                "未找到可跟踪的日志文件；先使用 up --detach 启动服务",
                code="logs_missing",
                next_actions=[
                    f"pnpm dev:worktree -- up --mode {resources['mode']} --detach --json"
                ],
            )
        positions: dict[str, int] = {}
        for name, path in paths:
            tail = _tail_lines(path, lines)
            for line in tail:
                print(f"[{name}] {line}", flush=True)
            positions[name] = path.stat().st_size
        try:
            while True:
                for name, path in paths:
                    if not path.is_file():
                        continue
                    size = path.stat().st_size
                    previous = positions.get(name, 0)
                    if size < previous:
                        previous = 0
                    if size > previous:
                        with path.open(
                            "r", encoding="utf-8", errors="replace"
                        ) as stream:
                            stream.seek(previous)
                            chunk = stream.read()
                        for line in chunk.splitlines():
                            print(f"[{name}] {redact_text(line)}", flush=True)
                        positions[name] = size
                time.sleep(0.25)
        except KeyboardInterrupt:
            return {"schema": CLI_SCHEMA, "ok": True}
    entries = {}
    for name in selected:
        path = logs_dir / _SERVICE_LOG_FILES[name]
        entries[name] = {
            "path": str(path),
            "exists": path.is_file(),
            "lines": _tail_lines(path, lines) if path.is_file() else [],
        }
    return {
        "schema": CLI_SCHEMA,
        "ok": True,
        "command": "logs",
        "mode": resources["mode"],
        "service": service,
        "dir": str(logs_dir),
        "logs": entries,
    }


def _collect_log_tail(
    resources: dict, offset_supervisor: int = 0
) -> tuple[str | None, str | None]:
    logs_dir = mode_logs_dir(resources)
    supervisor_log = logs_dir / "supervisor.log"
    if supervisor_log.is_file():
        with supervisor_log.open("r", encoding="utf-8", errors="replace") as stream:
            stream.seek(offset_supervisor)
            raw = redact_text(stream.read()).strip()
        if raw:
            return str(supervisor_log), raw.splitlines()[-1][:240]
    for name in (
        "api",
        "web",
        "worker",
        "maintenance_worker",
        "jobs_recovery_worker",
        "jobs_recovery_beat",
        "alembic",
    ):
        path = logs_dir / _SERVICE_LOG_FILES[name]
        if path.is_file():
            tail = _tail_lines(path, 5)
            if tail:
                return str(path), tail[-1][:240]
    return (str(supervisor_log) if supervisor_log.exists() else None), None


def _launch_detached_up(root: Path, resources: dict, options) -> dict:
    with environment_lock(resources):
        pass
    logs_dir = mode_logs_dir(resources)
    logs_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    supervisor_log = logs_dir / "supervisor.log"
    offset = supervisor_log.stat().st_size if supervisor_log.is_file() else 0
    command = [
        sys.executable,
        str(root / "scripts/worktree_runtime.py"),
        "up",
        "--mode",
        options.mode,
        "--api-port",
        str(options.api_port),
        "--web-port",
        str(options.web_port),
        "--_detached-child",
    ]
    if options.scenario:
        command.extend(["--scenario", options.scenario])
    if options.with_worker:
        command.append("--with-worker")
    if options.with_inference:
        command.append("--with-inference")
    if options.with_fixture_store:
        command.append("--with-fixture-store")
    if options.skip_migrations:
        command.append("--skip-migrations")
    if options.redis_backend:
        command.extend(["--redis-backend", options.redis_backend])
    log_fd = os.open(
        supervisor_log,
        os.O_CREAT | os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW,
        0o600,
    )
    try:
        os.fchmod(log_fd, 0o600)
        process = subprocess.Popen(
            command,
            cwd=root,
            stdin=subprocess.DEVNULL,
            stdout=log_fd,
            stderr=log_fd,
            start_new_session=True,
        )
    finally:
        os.close(log_fd)
    deadline = time.monotonic() + options.ready_timeout
    record_path = state_path(root, resources["mode"], "run.json")
    service_path = state_path(root, resources["mode"], "services.json")
    while time.monotonic() < deadline:
        exit_code = process.poll()
        if exit_code is not None:
            log_path, detail = _collect_log_tail(resources, offset)
            message = f"后台启动失败（退出码 {exit_code}）"
            if detail:
                message = f"{message}：{detail}"
            raise WorktreeError(
                message,
                code="up_failed",
                detail=detail,
                log_path=log_path,
                next_actions=[
                    f"pnpm dev:worktree -- logs --mode {options.mode}",
                    f"pnpm dev:worktree -- doctor --mode {options.mode} --json",
                ],
            )
        if record_path.exists() and service_path.exists():
            try:
                record = read_state(record_path)
                services = read_state(service_path)
            except WorktreeError:
                time.sleep(0.2)
                continue
            workers_ready = not options.with_worker or all(
                record.get(role) for role in _WORKER_ROLES
            )
            if (
                record.get("pid") == process.pid
                and workers_ready
                and http_ready(services.get("apiPort"), "/health/db")
                and http_ready(services.get("webPort"))
            ):
                urls = _urls_for_services(services)
                scenario = _scenario_summary(resources)
                accounts = (
                    scenario["guide"]["accounts"]
                    if scenario and isinstance(scenario.get("guide"), dict)
                    else (
                        [
                            {"email": email, "password": "123456"}
                            for email in _DEV_SEED_EMAILS
                        ]
                        if options.mode == "dev"
                        else []
                    )
                )
                return {
                    "schema": CLI_SCHEMA,
                    "ok": True,
                    "command": "up",
                    "detached": True,
                    "mode": options.mode,
                    "state": "running",
                    "pid": process.pid,
                    "resources": resources,
                    "confirmation": resources["confirmation"],
                    "urls": urls,
                    "ports": {
                        "api": services.get("apiPort"),
                        "web": services.get("webPort"),
                    },
                    "proxies": {
                        "api": urls["api"],
                        "ws": urls["api"].replace("http://", "ws://", 1)
                        if urls["api"]
                        else None,
                        "minio": services.get("minioProxyTarget"),
                    },
                    "workers": {
                        role: record.get(role, "not requested")
                        for role in _WORKER_ROLES
                    },
                    "accounts": accounts,
                    "scenario": scenario,
                    "logs": {
                        "dir": str(logs_dir),
                        "files": {
                            name: str(logs_dir / filename)
                            for name, filename in _SERVICE_LOG_FILES.items()
                            if (logs_dir / filename).exists()
                        },
                    },
                    "status_command": f"pnpm dev:worktree -- status --mode {options.mode} --json",
                    "doctor_command": f"pnpm dev:worktree -- doctor --mode {options.mode} --json",
                    "logs_command": f"pnpm dev:worktree -- logs --mode {options.mode}",
                    "stop_command": f"pnpm dev:worktree -- stop --mode {options.mode} --json",
                }
        time.sleep(0.2)
    raise WorktreeError(
        f"后台启动未在 {options.ready_timeout} 秒内就绪（进程仍在运行，请检查日志或停止）",
        code="up_timeout",
        log_path=str(supervisor_log),
        next_actions=[
            f"pnpm dev:worktree -- logs --mode {options.mode}",
            f"pnpm dev:worktree -- stop --mode {options.mode} --json",
        ],
    )


def _print_json(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def main(argv: list[str] | None = None) -> int:
    options = parse_arguments(sys.argv[1:] if argv is None else argv)
    root = Path(__file__).resolve().parents[1]
    validate_launch_mode(root, options.mode)
    if options.command == "status":
        try:
            identity = load_identity(root, create=False)
        except FileNotFoundError:
            payload = {
                "schema": CLI_SCHEMA,
                "ok": True,
                "initialized": False,
                "root": str(root),
                "next_actions": [f"pnpm dev:worktree -- init --mode {options.mode}"],
            }
            _print_json(payload)
            return 1
        if options.all:
            modes = {mode: status_report(root, identity, mode) for mode in MODES}
            _print_json(
                {
                    "schema": CLI_SCHEMA,
                    "ok": True,
                    "initialized": True,
                    "id": identity["id"],
                    "root": str(root),
                    "modes": modes,
                }
            )
            return 0
        payload = status_report(root, identity, options.mode)
        _print_json(payload)
        return 0 if payload["provisioned"] else 1
    if options.command == "logs":
        identity = load_identity(root, create=False)
        resources = topology(root, identity, options.mode)
        payload = _read_mode_logs(
            resources,
            service=options.service,
            lines=options.lines,
            follow=options.follow,
        )
        if options.follow:
            return 0
        if options.json:
            _print_json(payload)
            return 0
        printed = False
        for name, entry in payload["logs"].items():
            if not entry["exists"]:
                continue
            printed = True
            print(f"=== {name} ({entry['path']}) ===")
            for line in entry["lines"]:
                print(line)
        if not printed:
            print(
                f"[dev:worktree] {payload['dir']} 下暂无日志文件；请先使用 up --detach 启动"
            )
        return 0
    if options.command in {"up", "init", "exec", "reset", "cleanup-scenario"}:
        subprocess.run(
            ["bash", str(root / "scripts/ensure-api-vendor.sh")], cwd=root, check=True
        )
    sys.path.insert(0, str(root / "apps/api"))
    from app.config import settings
    from worktree_resources import LocalResources

    if settings.environment != "development":
        raise WorktreeError(
            "此启动器仅用于 development，不接受 staging/production 配置"
        )
    create = options.command in {"up", "init", "exec"}
    try:
        identity = load_identity(root, create=create)
    except FileNotFoundError:
        if options.command == "doctor":
            _print_json(
                {
                    "schema": CLI_SCHEMA,
                    "ok": False,
                    "initialized": False,
                    "root": str(root),
                    "hint": "运行 pnpm dev:worktree -- init",
                    "next_actions": [
                        f"pnpm dev:worktree -- init --mode {options.mode}"
                    ],
                }
            )
            return 1
        raise WorktreeError(
            "本工作树尚未初始化；先运行 init",
            code="not_initialized",
            next_actions=[f"pnpm dev:worktree -- init --mode {options.mode}"],
        ) from None
    resources = topology(root, identity, options.mode)

    def open_backend(mode: str | None = None):
        target_resources = topology(root, identity, mode) if mode else resources
        return LocalResources(
            target_resources,
            settings,
            code_root=root,
            retire_finished_bootstrap=options.retire_finished_bootstrap,
            redis_backend=options.redis_backend,
        )

    if options.command == "doctor":
        if options.all:
            reports = {mode: diagnose(open_backend(mode)) for mode in MODES}
            all_healthy = all(item["healthy"] for item in reports.values())
            _print_json(
                {
                    "schema": CLI_SCHEMA,
                    "ok": all_healthy,
                    "initialized": True,
                    "id": identity["id"],
                    "root": str(root),
                    "modes": reports,
                }
            )
            return 0 if all_healthy else 1
        report = diagnose(open_backend())
        _print_json(report)
        return 0 if report["healthy"] else 1
    if options.command == "stop":
        stop_environment(open_backend(), quiet=options.json)
        if options.json:
            _print_json(
                {
                    "schema": CLI_SCHEMA,
                    "ok": True,
                    "command": "stop",
                    "mode": options.mode,
                    "state": "stopped",
                }
            )
        return 0
    if options.command == "up" and options.detach and not options._detached_child:
        payload = _launch_detached_up(root, resources, options)
        if options.json:
            _print_json(payload)
        else:
            print(f"[dev:worktree] {options.mode} 已在后台就绪（PID {payload['pid']}）")
            print(f"  Web:      {payload['urls']['web']}")
            print(f"  API docs: {payload['urls']['api_docs']}")
            print(f"  日志目录: {payload['logs']['dir']}")
            print(f"  停止:     {payload['stop_command']}")
            if payload.get("scenario") and isinstance(
                payload["scenario"].get("guide"), dict
            ):
                guide = payload["scenario"]["guide"]
                print(
                    "  验收账号: "
                    + ", ".join(
                        f"{item['role']} {item['email']} / {item['password']}"
                        for item in guide["accounts"]
                    )
                )
        return 0
    with environment_lock(resources):
        backend = open_backend()
        if options.command == "recover-inference":
            from fixture_inference_services import FixtureInferenceServices

            reject_orphans(backend, allow_inference=True)
            inference = FixtureInferenceServices(backend, code_root=root)
            paused = inference.has_completed_pause()
            if options.finish_drain:
                if paused:
                    inference.recover_paused()
                    inference.close()
                else:
                    inference.recover_drained()
                return 0
            if paused:
                inference.recover_paused()
                inference.start()
            else:
                inference.reattach()
            return run_processes(backend, options, fixture_inference=inference)
        if options.command == "cleanup-scenario":
            reject_orphans(backend)
            cleaned = _cleanup_manual_scenario(backend, root)
            if not cleaned:
                raise WorktreeError(
                    "没有可清理的筛选验收数据", code="scenario_not_found"
                )
            if options.json:
                _print_json(
                    {
                        "schema": CLI_SCHEMA,
                        "ok": True,
                        "command": "cleanup-scenario",
                        "mode": options.mode,
                    }
                )
            else:
                print("[dev:worktree] 已清理筛选验收数据并关闭夹具 authority")
            return 0
        reject_orphans(backend)
        if (
            options.command == "exec"
            and state_path(root, options.mode, "data", "filtering.json").exists()
        ):
            raise WorktreeError(
                "本环境保留了手动验收数据；先显式 reset 或 cleanup-scenario，再运行 exec，避免自动化清理验收结果",
                code="scenario_active",
                next_actions=[
                    f"pnpm dev:worktree -- cleanup-scenario --mode {options.mode}",
                    f"pnpm dev:worktree -- reset --mode {options.mode} --confirm {resources['confirmation']}",
                ],
            )
        if options.command in {"destroy", "reset"}:
            if options.confirm != resources["confirmation"]:
                raise WorktreeError(
                    f"此操作删除本环境数据；请提供 --confirm {resources['confirmation']}",
                    code="confirmation_required",
                    next_actions=[
                        f"pnpm dev:worktree -- {options.command} --mode {options.mode} --confirm {resources['confirmation']}"
                    ],
                )
            if (
                options.mode == "e2e"
                and state_path(root, "e2e", "data", "filtering.json").exists()
            ):
                _cleanup_manual_scenario(backend, root)
            backend.destroy(options.confirm)
            if options.command == "destroy":
                if options.json:
                    _print_json(
                        {
                            "schema": CLI_SCHEMA,
                            "ok": True,
                            "command": "destroy",
                            "mode": options.mode,
                            "confirmation": resources["confirmation"],
                        }
                    )
                return 0
        if options.command in {"init", "reset"}:
            backend.prepare(
                skip_migrations=options.skip_migrations,
                with_fixture_store=True if options.with_fixture_store else None,
            )
            _print_json(
                {
                    "schema": CLI_SCHEMA,
                    "ok": True,
                    "command": options.command,
                    "mode": options.mode,
                    "resources": resources,
                    "ready": True,
                }
            )
            return 0
        return run_processes(backend, options)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except Exception as error:
        wants_json, command, mode = _extract_cli_context(sys.argv[1:])
        if wants_json:
            _print_json(error_envelope(error, command=command, mode=mode))
        else:
            print(f"[dev:worktree] {safe_error(error)}", file=sys.stderr)
        raise SystemExit(
            2
            if isinstance(error, WorktreeError) and error.code == "invalid_arguments"
            else 1
        ) from None
