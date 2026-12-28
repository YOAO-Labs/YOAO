from __future__ import annotations

import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
OPS_DIR = ROOT / "scripts" / "ops"
SDK_SRC = ROOT / "packages" / "python-sdk" / "src"
API_DIR = ROOT / "apps" / "api"

for p in (OPS_DIR, SDK_SRC, API_DIR):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from app.services.ondemand_worker_wake import (  # noqa: E402
    OnDemandWorkerWakeClient,
)
from yoao_host import (  # noqa: E402
    ALLOWED_ON_DEMAND_SERVICES,
    HostSupervisorError,
    build_host_service_plan,
    build_native_launch_plan,
)
from yoao_runtime_config import configure_runtime  # noqa: E402


def _yoao_host_bin() -> Path | None:
    for profile in ("release", "debug"):
        cand = ROOT / "native" / "target" / profile / "yoao-host"
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand
    return None


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _rss_and_tree_for_pids(root_pids: list[int]) -> tuple[int, float]:
    out = subprocess.check_output(
        ["ps", "-axo", "pid=,ppid=,rss="], text=True, timeout=5
    )
    children_map: dict[int, list[int]] = {}
    rss_kb_map: dict[int, int] = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) != 3:
            continue
        pid, ppid, rss_kb = int(parts[0]), int(parts[1]), int(parts[2])
        children_map.setdefault(ppid, []).append(pid)
        rss_kb_map[pid] = rss_kb
    visited: set[int] = set()
    stack = list(root_pids)
    while stack:
        cur = stack.pop()
        if cur in visited or cur not in rss_kb_map:
            continue
        visited.add(cur)
        stack.extend(children_map.get(cur, ()))
    total_mib = sum(rss_kb_map[p] for p in visited) / 1024.0
    return len(visited), total_mib


def _p95(values: list[float]) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(len(ordered) * 0.95 + 0.999999) - 1))
    return ordered[idx]


def run_compact_vs_ondemand_comparison(
    *,
    host_bin: Path,
    valkey_bin: Path,
    python_bin: Path,
) -> dict[str, object]:
    worker_script = r"""
import json, os, signal, sys, time
from pathlib import Path
import redis

queue_name = sys.argv[1]
redis_url = sys.argv[2]
result_prefix = sys.argv[3]
pad_mb = int(sys.argv[4])
idle_timeout = float(os.environ.get("YOAO_ONDEMAND_IDLE_TIMEOUT_SECS", "0") or "0")
state_file = os.environ.get("YOAO_ONDEMAND_STATE_FILE", "")
wake_file = os.environ.get("YOAO_ONDEMAND_WAKE_FILE", "")

_memory_pad = bytearray(pad_mb * 1024 * 1024)
for idx in range(0, len(_memory_pad), 4096):
    _memory_pad[idx] = 1

stop_flag = False
def _handle(_sig, _frame):
    global stop_flag
    stop_flag = True

signal.signal(signal.SIGTERM, _handle)
signal.signal(signal.SIGINT, _handle)

client = redis.Redis.from_url(redis_url, decode_responses=True)
last_busy = time.monotonic()

def _write_state(val: str) -> None:
    if not state_file:
        return
    p = Path(state_file)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(val + "\n", encoding="utf-8")
    os.replace(tmp, p)

if state_file:
    _write_state("active")

while not stop_flag:
    item = client.blpop([queue_name], timeout=1)
    if item is not None:
        _, raw = item
        payload = json.loads(raw)
        now_ms = time.time() * 1000.0
        latency_ms = max(0.0, now_ms - float(payload["enqueued_ms"]))
        work_ms = float(payload.get("work_ms", 0.0))
        if work_ms > 0:
            time.sleep(work_ms / 1000.0)
        done_ms = time.time() * 1000.0
        client.hset(
            f"{result_prefix}:{queue_name}",
            payload["id"],
            json.dumps({
                "queue_latency_ms": latency_ms,
                "total_ms": max(0.0, done_ms - float(payload["enqueued_ms"])),
                "pid": os.getpid(),
            }),
        )
        last_busy = time.monotonic()
    elif idle_timeout > 0 and (time.monotonic() - last_busy) >= idle_timeout:
        _write_state("draining")
        if (wake_file and Path(wake_file).is_file()) or client.llen(queue_name) > 0:
            if wake_file:
                Path(wake_file).unlink(missing_ok=True)
            _write_state("active")
            last_busy = time.monotonic()
            continue
        _write_state("dormant")
        break
client.close()
"""
    import redis

    def run_mode(on_demand: bool) -> dict[str, object]:
        with tempfile.TemporaryDirectory(
            prefix=f"yoao-d3b2-bench-{'od' if on_demand else 'compact'}-"
        ) as tmp:
            root = Path(tmp)
            state_dir = root / "state"
            work_dir = root / "work"
            q_dir = root / "queue"
            work_dir.mkdir(parents=True)
            q_dir.mkdir(parents=True)
            script_path = root / "bench_worker.py"
            script_path.write_text(worker_script, encoding="utf-8")
            q_port = _free_port()
            redis_url = f"redis://127.0.0.1:{q_port}/0"
            result_prefix = f"bench:{'od' if on_demand else 'compact'}"

            base_env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": str(root),
            }

            def worker_entry(
                name: str,
                queue: str,
                pad_mb: int,
                activation: str = "always",
                idle_secs: int | None = None,
            ) -> dict[str, object]:
                return {
                    "name": name,
                    "argv": [
                        str(python_bin),
                        str(script_path),
                        queue,
                        redis_url,
                        result_prefix,
                        str(pad_mb),
                    ],
                    "cwd": str(work_dir),
                    "port": None,
                    "singleton": False,
                    "phase": "app",
                    "depends_on": ["queue"],
                    "readiness_probe": None,
                    "readiness_timeout_ms": 10_000,
                    "activation": activation,
                    "idle_timeout_secs": idle_secs,
                    "queues": [queue],
                    "env": dict(base_env),
                }

            plan = {
                "schema_version": 2,
                "service_slot": "d3b2-bench",
                "state_dir": str(state_dir),
                "bind_host": "127.0.0.1",
                "allow_custom_service_names": False,
                "loopback_only": True,
                "infra_services": [
                    {
                        "name": "queue",
                        "argv": [
                            str(valkey_bin),
                            "--bind",
                            "127.0.0.1",
                            "--port",
                            str(q_port),
                            "--dir",
                            str(q_dir),
                            "--save",
                            "",
                        ],
                        "cwd": str(work_dir),
                        "port": q_port,
                        "singleton": True,
                        "phase": "infra",
                        "depends_on": [],
                        "readiness_probe": {
                            "kind": "redis",
                            "host": "127.0.0.1",
                            "port": q_port,
                        },
                        "readiness_timeout_ms": 15_000,
                        "env": dict(base_env),
                    }
                ],
                "init_steps": [],
                "services": [
                    worker_entry("celery-worker", "default", 8),
                    worker_entry("celery-worker-maintenance", "maintenance", 8),
                    worker_entry("celery-worker-gpu-control", "gpu.control", 8),
                    worker_entry("celery-worker-jobs-recovery", "jobs.recovery", 8),
                    worker_entry(
                        "celery-worker-export",
                        "export",
                        48,
                        activation="on_demand" if on_demand else "always",
                        idle_secs=3 if on_demand else None,
                    ),
                    worker_entry(
                        "celery-worker-image-pyramid",
                        "image-pyramid",
                        64,
                        activation="on_demand" if on_demand else "always",
                        idle_secs=3 if on_demand else None,
                    ),
                ],
            }
            plan_path = root / "plan.json"
            plan_path.write_text(json.dumps(plan), encoding="utf-8")

            t0 = time.perf_counter()
            up_proc = subprocess.run(
                [
                    str(host_bin),
                    "--plan",
                    str(plan_path),
                    "up",
                    "--startup-grace-ms",
                    "150",
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            cold_start_ms = (time.perf_counter() - t0) * 1000.0
            up_report = json.loads(up_proc.stdout)

            try:
                time.sleep(0.4)
                st_idle = json.loads(
                    subprocess.check_output(
                        [
                            str(host_bin),
                            "--state-dir",
                            str(state_dir),
                            "--service-slot",
                            "d3b2-bench",
                            "status",
                        ],
                        text=True,
                    )
                )
                idle_pids = [
                    int(v["pid"])
                    for v in st_idle["services"].values()
                    if v.get("alive")
                ]
                idle_procs, idle_rss_mib = _rss_and_tree_for_pids(idle_pids)

                client = redis.Redis.from_url(redis_url, decode_responses=True)
                wake_client = OnDemandWorkerWakeClient(
                    host_bin=host_bin,
                    state_dir=state_dir,
                    service_slot="d3b2-bench",
                    startup_grace_ms=100,
                )

                def enqueue(queue: str, job_id: str, work_ms: float = 0.0) -> None:
                    client.rpush(
                        queue,
                        json.dumps(
                            {
                                "id": job_id,
                                "enqueued_ms": time.time() * 1000.0,
                                "work_ms": work_ms,
                            }
                        ),
                    )
                    if on_demand:
                        wake_client.notify_enqueue(queue)

                def wait_result(
                    queue: str, job_id: str, timeout_s: float = 10.0
                ) -> dict[str, object]:
                    deadline = time.monotonic() + timeout_s
                    while time.monotonic() < deadline:
                        raw = client.hget(f"{result_prefix}:{queue}", job_id)
                        if raw is not None:
                            return json.loads(raw)
                        time.sleep(0.02)
                    raise TimeoutError(f"timed out waiting for {queue}/{job_id}")

                enqueue("export", "exp-1", work_ms=25.0)
                enqueue("image-pyramid", "pyr-1", work_ms=25.0)

                gpu_latencies: list[float] = []
                rec_latencies: list[float] = []
                recovery_expired = 0
                for idx in range(12):
                    gid = f"gpu-{idx}"
                    rid = f"rec-{idx}"
                    enqueue("gpu.control", gid, work_ms=2.0)
                    enqueue("jobs.recovery", rid, work_ms=2.0)
                    g_res = wait_result("gpu.control", gid)
                    r_res = wait_result("jobs.recovery", rid)
                    gpu_latencies.append(float(g_res["queue_latency_ms"]))
                    rec_latencies.append(float(r_res["queue_latency_ms"]))
                    if float(r_res["queue_latency_ms"]) >= 5000.0:
                        recovery_expired += 1

                exp_res = wait_result("export", "exp-1")
                pyr_res = wait_result("image-pyramid", "pyr-1")

                st_peak = json.loads(
                    subprocess.check_output(
                        [
                            str(host_bin),
                            "--state-dir",
                            str(state_dir),
                            "--service-slot",
                            "d3b2-bench",
                            "status",
                        ],
                        text=True,
                    )
                )
                peak_pids = [
                    int(v["pid"])
                    for v in st_peak["services"].values()
                    if v.get("alive")
                ]
                peak_procs, peak_rss_mib = _rss_and_tree_for_pids(peak_pids)

                client.close()
                return {
                    "mode": "on_demand" if on_demand else "compact",
                    "started": up_report["started"],
                    "dormant": up_report["dormant"],
                    "cold_start_ms": round(cold_start_ms, 2),
                    "idle_process_count": idle_procs,
                    "idle_rss_mib": round(idle_rss_mib, 2),
                    "peak_process_count": peak_procs,
                    "peak_rss_mib": round(peak_rss_mib, 2),
                    "first_export_ms": round(float(exp_res["total_ms"]), 2),
                    "first_pyramid_tile_ms": round(float(pyr_res["total_ms"]), 2),
                    "gpu_control_p95_ms": round(_p95(gpu_latencies), 2),
                    "jobs_recovery_p95_ms": round(_p95(rec_latencies), 2),
                    "gpu_control_median_ms": round(statistics.median(gpu_latencies), 2),
                    "jobs_recovery_median_ms": round(
                        statistics.median(rec_latencies), 2
                    ),
                    "recovery_expired": recovery_expired,
                }
            finally:
                subprocess.run(
                    [
                        str(host_bin),
                        "--state-dir",
                        str(state_dir),
                        "--service-slot",
                        "d3b2-bench",
                        "down",
                        "--timeout-ms",
                        "5000",
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )

    compact_metrics = run_mode(False)
    ondemand_metrics = run_mode(True)
    rss_saved_mib = round(
        float(compact_metrics["idle_rss_mib"])
        - float(ondemand_metrics["idle_rss_mib"]),
        2,
    )
    gpu_baseline = max(1.0, float(compact_metrics["gpu_control_p95_ms"]))
    rec_baseline = max(1.0, float(compact_metrics["jobs_recovery_p95_ms"]))
    return {
        "compact": compact_metrics,
        "on_demand": ondemand_metrics,
        "idle_rss_saved_mib": rss_saved_mib,
        "idle_rss_reduced": rss_saved_mib > 0.0,
        "gpu_control_p95_ratio": round(
            float(ondemand_metrics["gpu_control_p95_ms"]) / gpu_baseline, 3
        ),
        "jobs_recovery_p95_ratio": round(
            float(ondemand_metrics["jobs_recovery_p95_ms"]) / rec_baseline, 3
        ),
    }


class OnDemandPlanAndPrivilegeTests(unittest.TestCase):
    def _make_runtime_config(self, root: Path):
        env_file = root / "etc" / ".env"
        env_file.parent.mkdir(parents=True, exist_ok=True)
        env_file.write_text(
            "SECRET_KEY=personal_strong_secret_key_0123456789abcdef0123456789\n"
            "DATABASE_URL=postgresql+asyncpg://yoao_app:randpw123@127.0.0.1:25432/yoao\n"
            "MIGRATION_DATABASE_URL=postgresql://yoao_mig:randpw456@127.0.0.1:25432/yoao\n"
            "REDIS_URL=redis://:randredis@127.0.0.1:26379/0\n"
            "S3_ENDPOINT=127.0.0.1:29000\n"
            "S3_ACCESS_KEY=yoao_personal_ak_01\n"
            "S3_SECRET_KEY=yoao_personal_sk_01_strong\n"
            "EXPORT_EXECUTION_DATABASE_URL=postgresql://exp:pw@127.0.0.1:25432/yoao\n"
            "JOBS_DISPATCH_DATABASE_URL=postgresql://jd:pw@127.0.0.1:25432/yoao\n"
            "INSIGHTS_REFRESH_DATABASE_URL=postgresql://ins:pw@127.0.0.1:25432/yoao\n"
            "YOAO_MASTER_KEY=ZmFrZS1tYXN0ZXIta2V5LTAwMDAwMDAwMDAwMDAwMDA=\n",
            encoding="utf-8",
        )
        return configure_runtime(
            path=root / "etc" / "runtime.json",
            program_dir=ROOT,
            data_dir=root / "data",
            cache_dir=root / "cache",
            tmp_dir=root / "tmp",
            env_file=env_file,
            python=Path(sys.executable),
            bind_host="127.0.0.1",
            ports={"api": _free_port()},
            services=(),
            compact=True,
        )

    def test_on_demand_plan_only_toggles_export_and_pyramid_and_preserves_privileges(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="yoao-d3b2-plan-") as tmp:
            root = Path(tmp)
            cfg = self._make_runtime_config(root)
            base_env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "SECRET_KEY": "personal_strong_secret_key_0123456789abcdef0123456789",
                "DATABASE_URL": "postgresql+asyncpg://yoao_app:randpw123@127.0.0.1:25432/yoao",
                "REDIS_URL": "redis://:randredis@127.0.0.1:26379/0",
                "S3_ENDPOINT": "127.0.0.1:29000",
                "S3_ACCESS_KEY": "yoao_personal_ak_01",
                "S3_SECRET_KEY": "yoao_personal_sk_01_strong",
                "EXPORT_EXECUTION_DATABASE_URL": "postgresql://exp:pw@127.0.0.1:25432/yoao",
                "JOBS_DISPATCH_DATABASE_URL": "postgresql://jd:pw@127.0.0.1:25432/yoao",
                "INSIGHTS_REFRESH_DATABASE_URL": "postgresql://ins:pw@127.0.0.1:25432/yoao",
                "YOAO_MASTER_KEY": "ZmFrZS1tYXN0ZXIta2V5LTAwMDAwMDAwMDAwMDAwMDA=",
            }
            real_which = shutil.which
            with mock.patch(
                "yoao_host.shutil.which",
                side_effect=lambda name, *args, **kwargs: (
                    "/usr/bin/bwrap"
                    if name == "bwrap"
                    else real_which(name, *args, **kwargs)
                ),
            ):
                plan = build_native_launch_plan(
                    cfg,
                    base_env=base_env,
                    compact=True,
                    on_demand=True,
                    on_demand_idle_timeout_secs=90,
                )
            services = {s["name"]: s for s in plan["services"]}
            on_demand_names = {
                name
                for name, spec in services.items()
                if spec["activation"] == "on_demand"
            }
            self.assertEqual(on_demand_names, set(ALLOWED_ON_DEMAND_SERVICES))
            self.assertEqual(services["celery-worker-export"]["idle_timeout_secs"], 90)
            self.assertEqual(
                services["celery-worker-image-pyramid"]["idle_timeout_secs"], 90
            )
            self.assertEqual(services["celery-worker-export"]["queues"], ["export"])
            self.assertEqual(
                services["celery-worker-image-pyramid"]["queues"], ["image-pyramid"]
            )

            for must_stay_warm in (
                "api",
                "celery-beat",
                "celery-worker",
                "celery-worker-maintenance",
                "celery-worker-gpu-control",
                "celery-worker-jobs-recovery",
            ):
                self.assertEqual(services[must_stay_warm]["activation"], "always")

            beat_services = [
                s for s in plan["services"] if s["name"].startswith("celery-beat")
            ]
            self.assertEqual(len(beat_services), 1)

            export_env = services["celery-worker-export"]["env"]
            pyramid_env = services["celery-worker-image-pyramid"]["env"]
            recovery_env = services["celery-worker-jobs-recovery"]["env"]
            self.assertIn("EXPORT_EXECUTION_DATABASE_URL", export_env)
            self.assertNotIn("JOBS_DISPATCH_DATABASE_URL", export_env)
            self.assertNotIn("YOAO_MASTER_KEY", export_env)
            self.assertNotIn("EXPORT_EXECUTION_DATABASE_URL", pyramid_env)
            self.assertNotIn("JOBS_DISPATCH_DATABASE_URL", pyramid_env)
            self.assertIn("JOBS_DISPATCH_DATABASE_URL", recovery_env)
            self.assertNotIn("EXPORT_EXECUTION_DATABASE_URL", recovery_env)

            for forbidden in (
                "default",
                "jobs-recovery",
                "gpu-control",
                "celery-beat",
                "api",
            ):
                with self.assertRaises(HostSupervisorError):
                    build_host_service_plan(
                        cfg, compact=True, on_demand_groups=(forbidden,)
                    )

    def test_cli_export_plan_on_demand_passes_native_host_check(self) -> None:
        host_bin = _yoao_host_bin()
        if host_bin is None:
            self.skipTest("yoao-host binary not built")
        if sys.platform == "linux" and shutil.which("bwrap") is None:
            self.skipTest("Linux bwrap not available")
        with tempfile.TemporaryDirectory(prefix="yoao-d3b2-cli-") as tmp:
            root = Path(tmp)
            cfg = self._make_runtime_config(root)
            exported = subprocess.run(
                [
                    sys.executable,
                    str(OPS_DIR / "yoao-host.py"),
                    "--config",
                    str(cfg.path),
                    "export-plan",
                    "--compact",
                    "--on-demand",
                    "--on-demand-idle-timeout",
                    "75",
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            plan_path = root / "exported-plan.json"
            plan_path.write_text(exported.stdout, encoding="utf-8")
            chk = subprocess.run(
                [str(host_bin), "--plan", str(plan_path), "check"],
                capture_output=True,
                text=True,
                check=False,
            )
            report = json.loads(chk.stdout)
            self.assertEqual(chk.returncode, 0, f"check failed: {report}")
            self.assertTrue(report["ok"])


class NativeOnDemandWorkerIntegrationTests(unittest.TestCase):
    def test_real_yoao_host_concurrent_wake_reconcile_and_clean_down(self) -> None:
        host_bin = _yoao_host_bin()
        if host_bin is None:
            self.skipTest("yoao-host binary not built")
        with tempfile.TemporaryDirectory(prefix="yoao-d3b2-native-") as tmp:
            root = Path(tmp)
            state_dir = root / "state"
            cwd = root / "work"
            cwd.mkdir()
            env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
            plan = {
                "schema_version": 2,
                "service_slot": "d3b2-int",
                "state_dir": str(state_dir),
                "bind_host": "127.0.0.1",
                "allow_custom_service_names": False,
                "loopback_only": True,
                "infra_services": [],
                "init_steps": [],
                "services": [
                    {
                        "name": "api",
                        "argv": ["/bin/sleep", "30"],
                        "cwd": str(cwd),
                        "singleton": True,
                        "phase": "app",
                        "activation": "always",
                        "env": env,
                    },
                    {
                        "name": "celery-worker-jobs-recovery",
                        "argv": ["/bin/sleep", "30"],
                        "cwd": str(cwd),
                        "phase": "app",
                        "depends_on": ["api"],
                        "activation": "always",
                        "queues": ["jobs.recovery"],
                        "env": env,
                    },
                    {
                        "name": "celery-worker-export",
                        "argv": ["/bin/sleep", "30"],
                        "cwd": str(cwd),
                        "phase": "app",
                        "depends_on": ["api"],
                        "activation": "on_demand",
                        "idle_timeout_secs": 30,
                        "queues": ["export"],
                        "env": env,
                    },
                    {
                        "name": "celery-worker-image-pyramid",
                        "argv": ["/bin/sleep", "30"],
                        "cwd": str(cwd),
                        "phase": "app",
                        "depends_on": ["api"],
                        "activation": "on_demand",
                        "idle_timeout_secs": 30,
                        "queues": ["image-pyramid"],
                        "env": env,
                    },
                ],
            }
            plan_path = root / "plan.json"
            plan_path.write_text(json.dumps(plan), encoding="utf-8")

            try:
                up_out = subprocess.check_output(
                    [
                        str(host_bin),
                        "--plan",
                        str(plan_path),
                        "up",
                        "--startup-grace-ms",
                        "100",
                    ],
                    text=True,
                )
                up_data = json.loads(up_out)
                self.assertEqual(
                    up_data["started"], ["api", "celery-worker-jobs-recovery"]
                )
                self.assertEqual(
                    up_data["dormant"],
                    ["celery-worker-export", "celery-worker-image-pyramid"],
                )

                client = OnDemandWorkerWakeClient(
                    host_bin=host_bin,
                    state_dir=state_dir,
                    service_slot="d3b2-int",
                    startup_grace_ms=100,
                )

                with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
                    futs = [
                        pool.submit(client.notify_enqueue, "export", force=True)
                        for _ in range(6)
                    ]
                    results = [f.result() for f in futs]

                pids = {r.pid for r in results if r is not None}
                actions = [r.action for r in results if r is not None]
                self.assertEqual(len(pids), 1)
                self.assertEqual(actions.count("started"), 1)
                self.assertEqual(actions.count("already_active"), 5)

                rec0 = client.reconcile_service("image-pyramid", pending=0)
                self.assertEqual(rec0.state, "dormant")
                self.assertIsNone(rec0.pid)

                rec1 = client.reconcile_service("image-pyramid", pending=2)
                self.assertEqual(rec1.action, "started")
                self.assertEqual(rec1.state, "active")
                self.assertIsNotNone(rec1.pid)
            finally:
                down_out = subprocess.check_output(
                    [
                        str(host_bin),
                        "--state-dir",
                        str(state_dir),
                        "--service-slot",
                        "d3b2-int",
                        "down",
                        "--timeout-ms",
                        "3000",
                    ],
                    text=True,
                )
                down_data = json.loads(down_out)
                self.assertTrue(down_data["ok"])
                self.assertEqual(down_data["leftover_owned_processes"], [])
                self.assertEqual(down_data["leftover_descendant_pids"], [])

    def test_real_compact_vs_ondemand_comparison_passes_gates(self) -> None:
        host_bin = _yoao_host_bin()
        valkey_bin_raw = shutil.which("valkey-server") or shutil.which("redis-server")
        if host_bin is None or not valkey_bin_raw:
            self.skipTest("yoao-host or valkey-server/redis-server not available")
        report = run_compact_vs_ondemand_comparison(
            host_bin=host_bin,
            valkey_bin=Path(valkey_bin_raw),
            python_bin=Path(sys.executable),
        )
        self.assertTrue(report["idle_rss_reduced"], f"no idle RSS savings: {report}")
        self.assertLess(
            report["on_demand"]["idle_process_count"],
            report["compact"]["idle_process_count"],
        )
        self.assertEqual(report["on_demand"]["recovery_expired"], 0)
        self.assertEqual(report["compact"]["recovery_expired"], 0)
        self.assertGreater(report["on_demand"]["first_export_ms"], 0.0)
        self.assertGreater(report["on_demand"]["first_pyramid_tile_ms"], 0.0)
        self.assertLess(report["on_demand"]["gpu_control_p95_ms"], 5000.0)
        self.assertLess(report["on_demand"]["jobs_recovery_p95_ms"], 5000.0)


if __name__ == "__main__":
    unittest.main()
