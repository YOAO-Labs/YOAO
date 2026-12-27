"""Explicit native qualification: pytest tests/native_task_pool.py on private services."""

from __future__ import annotations

import asyncio
import json
import os
import signal
import socket
import subprocess
import sys
import time
from contextlib import contextmanager, nullcontext
from pathlib import Path
from typing import Literal
from uuid import uuid4

import pytest
from celery.exceptions import SoftTimeLimitExceeded, TimeLimitExceeded
from celery.signals import worker_ready
from redis import Redis
from sqlalchemy.engine import make_url

from app.config import settings
from app.workers.celery_app import celery_app
from tests.test_worker_signals import signal_world as signal_world


def _marker(name: str) -> Path:
    return Path(os.environ["YOAO_TEST_TASK_DIR"]) / name


@worker_ready.connect
def _ready(**kwargs):
    pid = _marker("worker.pid")
    pid.write_text(str(os.getpid()))
    pid.replace(_marker("ready"))


@celery_app.task(bind=True, acks_late=True, soft_time_limit=1)
def async_cleanup(self):
    key = self.request.id

    async def work():
        try:
            await asyncio.sleep(60)
        finally:
            _marker(key + ".cleaned").touch()

    try:
        asyncio.run(work())
    except SoftTimeLimitExceeded:
        return key


@celery_app.task(bind=True, acks_late=True, reject_on_worker_lost=False)
def controlled_task(self, mode):
    key = self.request.id
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        pids = [os.getpid()]
        if sys.platform == "win32" and mode not in ("peer", "memory"):
            descendant = subprocess.Popen(
                [sys.executable, "-I", "-c", "import time; time.sleep(60)"]
            )
            pids.append(descendant.pid)
        started = _marker(key + ".started")
        started.write_text(json.dumps([listener.getsockname()[1], pids]))
        started.replace(_marker(key))
        if mode == "memory":
            try:
                bytearray(1024**3)
            except MemoryError:
                return "allocation refused"
            return "allocation succeeded"
        deadline = time.monotonic() + 240
        with _marker(key + ".writes").open("wb", buffering=0) as output:
            if mode == "blocked":
                import ctypes

                output.write(b".")
                ctypes.WinDLL("kernel32").Sleep(60_000)
            if mode in ("soft", "swallow"):
                output.write(b".")
                try:
                    time.sleep(60)
                except SoftTimeLimitExceeded:
                    _marker(key + ".caught").touch()
                    if mode == "soft":
                        raise
                    time.sleep(60)
            while not _marker(key + ".release").exists():
                output.write(b".")
                if time.monotonic() >= deadline:
                    raise TimeoutError("task not released by test")
                time.sleep(0.05)
        _marker(key + ".finished").touch()
    return key


@celery_app.task(acks_late=True)
def cpu_task():
    try:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            pass
    except SoftTimeLimitExceeded:
        return "interrupted"


RECOVERY_VISIBILITY_SECONDS = 20


@contextmanager
def _worker(
    directory,
    queue,
    database_url,
    *,
    soft_limit=None,
    recovery: Literal["crash", "resume"] | None = None,
):
    assert settings.yoao_edition == "personal" and settings.yoao_runtime == "desktop"
    assert make_url(settings.database_url) == make_url(database_url)
    assert make_url(database_url).host == "127.0.0.1"
    broker = os.environ["TEST_REDIS_URL"]
    assert make_url(broker).host == "127.0.0.1"
    assert settings.effective_celery_broker == settings.redis_url == broker
    assert celery_app.conf.result_backend == broker
    node = f"{queue}@localhost"
    cmd = [
        sys.executable,
        "-m",
        "celery",
        "-A",
        "app.workers.celery_app",
        "worker",
        "--include=tests.native_job_recovery"
        if recovery
        else "--include=tests.native_task_pool",
        "--without-mingle",
        "--without-gossip",
        "--concurrency=2",
        "--prefetch-multiplier=1",
        "-Q",
        queue,
        "-n",
        node,
        "-l",
        "INFO",
    ]
    env = {**os.environ, "YOAO_TEST_TASK_DIR": str(directory)}
    if soft_limit is not None:
        cmd.extend(["--soft-time-limit", str(soft_limit)])
    if sys.platform == "win32":
        env["CELERY_CUSTOM_WORKER_POOL"] = "app.workers.windows_pool:TaskPool"
        cmd.extend(["--pool=custom", "--max-memory-per-child=1048576"])
    else:
        cmd.append("--pool=prefork")
    if recovery:
        options = json.dumps({"visibility_timeout": RECOVERY_VISIBILITY_SECONDS})
        cmd.extend(["--", f"broker_transport_options=(json){options}"])
    ready = directory / "ready"
    ready.unlink(missing_ok=True)
    with (directory / "worker.log").open("ab") as output:
        proc = subprocess.Popen(
            cmd,
            env=env,
            stdout=output,
            stderr=subprocess.STDOUT,
            start_new_session=os.name == "posix",
        )
        try:
            _until(lambda: ready.exists() or proc.poll() is not None, "worker startup")
            assert proc.poll() is None, "native worker exited before readiness"
            yield node
        finally:
            if recovery == "crash" and ready.exists():
                assert proc.poll() is None
                pid = int(ready.read_text())
                if os.name == "nt":
                    os.kill(pid, signal.SIGTERM)
                else:
                    assert os.getpgid(pid) == proc.pid
                    os.killpg(proc.pid, signal.SIGKILL)
                assert proc.wait(timeout=10) != 0
                print("crashed Worker", pid)
            elif proc.poll() is None:
                try:
                    celery_app.control.shutdown(destination=[node])
                    proc.wait(timeout=12)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait()
                assert proc.returncode == 0, f"worker exited with {proc.returncode}"
            else:
                pytest.fail(f"worker exited unexpectedly: {proc.returncode}")


def _until(predicate, label, *, timeout=30):
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise TimeoutError(label)
        time.sleep(0.05)


@contextmanager
def _expect_exit(pids):
    if sys.platform == "win32":
        import _winapi

        handles = []
        try:
            for pid in pids:
                handles.append(_winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid))
            yield
            for handle in handles:
                assert (
                    _winapi.WaitForSingleObject(handle, 5000) == _winapi.WAIT_OBJECT_0
                )
        finally:
            for handle in handles:
                _winapi.CloseHandle(handle)
    else:

        def exited():
            try:
                os.kill(pids[0], 0)
            except ProcessLookupError:
                return True
            return False

        yield
        _until(exited, f"process {pids[0]} still alive")


def _check_stopped(directory, key, port):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", port))
    writes = directory / (key + ".writes")
    count = writes.stat().st_size
    assert count > 0
    (directory / (key + ".release")).touch()
    time.sleep(0.25)
    assert (
        writes.stat().st_size == count
        and not (directory / (key + ".finished")).exists()
    )


@pytest.mark.asyncio
async def test_native_task_control(signal_world, tmp_path, test_db_url):
    queue = f"qualify-{uuid4().hex}"
    user = await signal_world.user()
    cases = [
        ("cancel", "REVOKED", "cancelled", {"soft_time_limit": 60}),
        ("timeout", "FAILURE", "failed", {"time_limit": 2}),
        ("kill", "FAILURE", "failed", {}),
        ("soft", "FAILURE", "failed", {"soft_time_limit": 1}),
        ("swallow", "FAILURE", "failed", {"soft_time_limit": 1, "time_limit": 4}),
    ]
    if os.name == "nt":
        cases.append(
            ("blocked", "FAILURE", "failed", {"soft_time_limit": 1, "time_limit": 3})
        )
    observed = []
    with _worker(tmp_path, queue, test_db_url) as node:
        peer = controlled_task.apply_async(args=["peer"], queue=queue)
        peer_file = tmp_path / peer.id
        _until(lambda: peer_file.exists() or peer.ready(), "peer did not start")
        assert peer_file.exists(), (peer.state, peer.result)
        _, [peer_pid] = json.loads(peer_file.read_text())
        try:
            for mode, expected, job_status, options in cases:
                key = str(uuid4())
                job_id, _ = await signal_world.job(
                    kind="create_tasks", user_id=user, celery_task_id=key
                )
                task = controlled_task.apply_async(
                    args=[mode], queue=queue, task_id=key, **options
                )
                _until(
                    lambda: (tmp_path / (key + ".writes")).exists() or task.ready(),
                    mode,
                )
                assert (tmp_path / key).exists(), (mode, task.state, task.result)
                port, pids = json.loads((tmp_path / key).read_text())
                assert peer_pid not in pids
                reused = mode == "soft" and os.name == "posix"
                with nullcontext() if reused else _expect_exit(pids):
                    if mode == "cancel":
                        celery_app.control.revoke(
                            key, terminate=True, destination=[node]
                        )
                    elif mode == "kill":
                        os.kill(
                            pids[0],
                            signal.SIGTERM if os.name == "nt" else signal.SIGKILL,
                        )
                    _until(task.ready, f"{mode} result")
                assert task.state == expected, (mode, task.state, task.result)
                deadline = time.monotonic() + 15
                job = await signal_world.scalar_job(job_id)
                while job.status != job_status and time.monotonic() < deadline:
                    await asyncio.sleep(0.1)
                    job = await signal_world.scalar_job(job_id)
                assert job.status == job_status and job.completed_at is not None, (
                    mode,
                    job.status,
                )
                if mode in ("soft", "swallow"):
                    assert (tmp_path / (key + ".caught")).exists()
                if mode == "soft":
                    assert isinstance(task.result, SoftTimeLimitExceeded)
                    assert job.error_message.startswith("SoftTimeLimitExceeded")
                if mode in ("timeout", "swallow", "blocked"):
                    assert isinstance(task.result, TimeLimitExceeded)
                    assert job.error_message.startswith("TimeLimitExceeded")
                if mode == "kill":
                    assert "WorkerLostError" in job.error_message
                _check_stopped(tmp_path, key, port)
                assert not peer.ready()
                observed.append((key, job_id, expected, job_status))
                print(
                    mode,
                    "returned" if reused else "exited",
                    pids,
                    expected,
                    job.status,
                    "listener closed, writes stopped",
                )
            caught = async_cleanup.apply_async(queue=queue)
            assert caught.get(timeout=30) == caught.id
            assert (tmp_path / (caught.id + ".cleaned")).exists()
            assert not peer.ready()
            print("task soft limit: async cleanup completed, SUCCESS")
        finally:
            (tmp_path / (peer.id + ".release")).touch()
        assert peer.get(timeout=15) == peer.id
        print("parallel control completed", peer_pid)
        if os.name == "nt":
            memory = controlled_task.apply_async(args=["memory"], queue=queue)
            assert memory.get(timeout=30) == "allocation refused"
            print("job memory limit refused 1 GiB allocation")
            with Redis.from_url(settings.effective_celery_broker) as broker:
                _until(
                    lambda: (
                        not broker.hlen("unacked") and not broker.zcard("unacked_index")
                    ),
                    "unacknowledged task after completion",
                )
            print("no outstanding deliveries")
    with _worker(tmp_path, queue, test_db_url, soft_limit=1):
        cpu = cpu_task.apply_async(queue=queue)
        assert cpu.get(timeout=30) == "interrupted"
        print("worker soft limit: CPU loop interrupted, SUCCESS")
        token = uuid4().hex
        result = celery_app.send_task("celery.accumulate", args=[token], queue=queue)
        assert result.get(timeout=30) == [token]
        for key, job_id, expected, job_status in observed:
            assert (
                celery_app.backend.get_task_meta(key, cache=False)["status"] == expected
            )
            assert (await signal_world.scalar_job(job_id)).status == job_status
            assert not (tmp_path / (key + ".finished")).exists()
        assert sorted(await signal_world.notification_types(user)) == sorted(
            f"job.{status}" for _, _, status, _ in cases
        )
        print(
            "restart: new task completed, terminal states stable, one notification each"
        )
