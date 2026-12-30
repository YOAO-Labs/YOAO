"""Physical OS process identity capture and PID-reuse-safe verification on Linux."""

from __future__ import annotations

from collections.abc import Mapping
import os
from pathlib import Path
import signal
import time
from typing import Any, Literal

import psutil

ProcessVerificationState = Literal[
    "alive_same_process",
    "exited_or_reused",
    "rebooted",
    "attempt_mismatch",
    "unrecorded",
]

_PROC_ROOT = Path("/proc")
_BOOT_ID_PATH = Path("/proc/sys/kernel/random/boot_id")


def read_os_boot_id() -> str | None:
    from yoao.contracts.inference.os_primitives import host_boot_id

    return host_boot_id()


def read_proc_stat(pid: int) -> tuple[str, int, int] | None:
    """Return ``(state, pgrp, start_ticks)`` from ``/proc/<pid>/stat`` when available."""
    if pid <= 0:
        return None
    stat_path = _PROC_ROOT / str(pid) / "stat"
    try:
        raw = stat_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    rparen = raw.rfind(")")
    if rparen == -1 or rparen + 2 >= len(raw):
        return None
    fields = raw[rparen + 2 :].split()
    if len(fields) < 20:
        return None
    try:
        state = fields[0]
        pgrp = int(fields[2])
        start_ticks = int(fields[19])
    except ValueError:
        return None
    return state, pgrp, start_ticks


def capture_process_identity(
    pid: int,
    *,
    attempt_id: str | None = None,
) -> dict[str, Any]:
    """Capture physical OS identity ``(pid, pgid, start_ticks, os_boot_id, started_at)``."""
    proc_stat = read_proc_stat(int(pid))
    try:
        started_at = psutil.Process(int(pid)).create_time()
    except (psutil.Error, OSError):
        started_at = time.time()
    getpgid = getattr(os, "getpgid", None)
    if getpgid is not None:
        try:
            pgid = getpgid(int(pid))
        except OSError:
            pgid = proc_stat[1] if proc_stat is not None else int(pid)
    else:
        pgid = proc_stat[1] if proc_stat is not None else int(pid)
    record: dict[str, Any] = {
        "pid": int(pid),
        "pgid": int(pgid),
        "started_at": float(started_at),
    }
    if proc_stat is not None:
        record["start_ticks"] = proc_stat[2]
    boot_id = read_os_boot_id()
    if boot_id is not None:
        record["os_boot_id"] = boot_id
    if attempt_id is not None:
        record["attempt_id"] = str(attempt_id)
    return record


def _live_group_members_matching(
    pgid: int,
    *,
    min_start_ticks: int | None,
) -> list[int]:
    if pgid <= 1:
        return []
    matches: list[int] = []
    if _PROC_ROOT.is_dir():
        for entry in _PROC_ROOT.iterdir():
            if not entry.name.isdigit():
                continue
            cand_pid = int(entry.name)
            stat_info = read_proc_stat(cand_pid)
            if stat_info is None:
                continue
            state, cand_pgrp, cand_ticks = stat_info
            if state == "Z" or cand_pgrp != pgid:
                continue
            if min_start_ticks is not None and cand_ticks < min_start_ticks:
                continue
            matches.append(cand_pid)
        return matches
    getpgid = getattr(os, "getpgid", None)
    if getpgid is None:
        return matches
    for proc in psutil.process_iter(["pid", "status"]):
        try:
            if (
                proc.info["status"] != psutil.STATUS_ZOMBIE
                and getpgid(proc.info["pid"]) == pgid
            ):
                matches.append(int(proc.info["pid"]))
        except (psutil.Error, OSError):
            continue
    return matches


def verify_physical_process(
    recorded: Mapping[str, Any] | None,
    *,
    expected_attempt_id: str | None = None,
) -> ProcessVerificationState:
    """Verify whether a recorded physical process is still alive vs exited/PID-reused."""
    if not isinstance(recorded, Mapping):
        return "unrecorded"
    rec_attempt = recorded.get("attempt_id")
    if (
        expected_attempt_id is not None
        and isinstance(rec_attempt, str)
        and rec_attempt
        and rec_attempt != str(expected_attempt_id)
    ):
        return "attempt_mismatch"
    if "pid" not in recorded:
        return "unrecorded"

    rec_boot = recorded.get("os_boot_id")
    cur_boot = read_os_boot_id()
    if (
        isinstance(rec_boot, str)
        and rec_boot
        and cur_boot is not None
        and rec_boot != cur_boot
    ):
        return "rebooted"

    try:
        pid = int(recorded["pid"])
    except (TypeError, ValueError):
        return "unrecorded"
    if pid <= 0:
        return "unrecorded"

    raw_ticks = recorded.get("start_ticks")
    expected_ticks = int(raw_ticks) if isinstance(raw_ticks, int) else None
    raw_pgid = recorded.get("pgid")
    pgid = int(raw_pgid) if isinstance(raw_pgid, int) and raw_pgid > 1 else pid

    stat_info = read_proc_stat(pid)
    if stat_info is not None:
        state, actual_pgrp, actual_ticks = stat_info
        if expected_ticks is not None:
            if actual_ticks == expected_ticks:
                if state != "Z":
                    return "alive_same_process"
            else:
                if actual_pgrp == pgid:
                    other = [
                        p
                        for p in _live_group_members_matching(
                            pgid, min_start_ticks=expected_ticks
                        )
                        if p != pid
                    ]
                    return "alive_same_process" if other else "exited_or_reused"
                live_children = _live_group_members_matching(
                    pgid, min_start_ticks=expected_ticks
                )
                return "alive_same_process" if live_children else "exited_or_reused"
        else:
            rec_started = recorded.get("started_at")
            try:
                proc = psutil.Process(pid)
                if proc.status() != psutil.STATUS_ZOMBIE:
                    if not isinstance(rec_started, (int, float)) or (
                        abs(proc.create_time() - float(rec_started)) <= 1.0
                    ):
                        return "alive_same_process"
            except (psutil.Error, OSError):
                pass
    elif not _PROC_ROOT.is_dir():
        rec_started = recorded.get("started_at")
        try:
            proc = psutil.Process(pid)
            if proc.status() != psutil.STATUS_ZOMBIE:
                if not isinstance(rec_started, (int, float)) or (
                    abs(proc.create_time() - float(rec_started)) <= 1.0
                ):
                    return "alive_same_process"
        except (psutil.Error, OSError):
            pass

    live_members = _live_group_members_matching(pgid, min_start_ticks=expected_ticks)
    if live_members:
        return "alive_same_process"
    return "exited_or_reused"


def terminate_verified_process(
    recorded: Mapping[str, Any] | None,
    *,
    expected_attempt_id: str | None = None,
    grace_seconds: float = 2.0,
) -> bool:
    """Terminate ONLY the verified physical process/group; never signal a reused PID."""
    state = verify_physical_process(recorded, expected_attempt_id=expected_attempt_id)
    if state != "alive_same_process" or not isinstance(recorded, Mapping):
        return state in {"exited_or_reused", "rebooted", "unrecorded"}

    pid = int(recorded["pid"])
    raw_ticks = recorded.get("start_ticks")
    expected_ticks = int(raw_ticks) if isinstance(raw_ticks, int) else None
    raw_pgid = recorded.get("pgid")
    pgid = int(raw_pgid) if isinstance(raw_pgid, int) and raw_pgid > 1 else pid

    sig_steps: list[tuple[int, float]] = [(signal.SIGTERM, grace_seconds)]
    sigkill = getattr(signal, "SIGKILL", None)
    if sigkill is not None:
        sig_steps.append((sigkill, 1.0))

    for sig, wait_sec in sig_steps:
        if (
            verify_physical_process(recorded, expected_attempt_id=expected_attempt_id)
            != "alive_same_process"
        ):
            return True
        targets = _live_group_members_matching(pgid, min_start_ticks=expected_ticks)
        stat_info = read_proc_stat(pid)
        if (
            stat_info is not None
            and stat_info[0] != "Z"
            and (expected_ticks is None or stat_info[2] == expected_ticks)
            and pid not in targets
        ):
            targets.append(pid)
        elif stat_info is None and not _PROC_ROOT.is_dir() and pid not in targets:
            targets.append(pid)
        for target_pid in targets:
            try:
                if os.name == "nt":
                    psutil.Process(target_pid).terminate()
                else:
                    os.kill(target_pid, sig)
            except (ProcessLookupError, PermissionError, psutil.Error, OSError):
                continue
        deadline = time.monotonic() + max(0.05, wait_sec)
        while time.monotonic() < deadline:
            if (
                verify_physical_process(
                    recorded, expected_attempt_id=expected_attempt_id
                )
                != "alive_same_process"
            ):
                return True
            time.sleep(0.05)

    return (
        verify_physical_process(recorded, expected_attempt_id=expected_attempt_id)
        != "alive_same_process"
    )
