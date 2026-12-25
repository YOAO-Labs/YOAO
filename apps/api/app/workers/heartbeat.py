"""Worker 心跳与扫描执行节点元数据。

每个 worker 在自身进程内周期把「当前 worker node 名 + unix 时间戳」写进 Redis，
key = celery:hb:{worker_name}，SETEX TTL = 间隔 × 3（死 worker 的 key 不会永久残留）。
/health/celery 侧读同一 key，用 now - ts 算心跳新鲜度。

同时写入同 TTL 的元数据键 celery:hb-meta:{worker_name}（JSON），记录该 worker 的
消费队列、直达队列能力、已注册的扫描/登记/探活任务以及已配置的受控目录根句柄名称
（不含宿主机路径），供 GET /storage-locations/{id}/scan-nodes 无阻塞筛选扫描候选。

心跳由 worker bootstep 的进程内定时器上报，不依赖 beat 派发或队列订阅。
节点名使用与 inspect.ping() 一致的 worker.hostname。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import logging
import time
from typing import Literal

from celery import bootsteps
from celery.utils.nodenames import worker_direct

from app.config import settings
from app.services import filesystem_storage as fs

log = logging.getLogger(__name__)

HEARTBEAT_KEY_PREFIX = "celery:hb:"
HEARTBEAT_META_KEY_PREFIX = "celery:hb-meta:"

SCAN_REQUIRED_TASKS = (
    "app.workers.dataset_scan.run_dataset_scan",
    "app.workers.dataset_registration.run_dataset_registration",
    "app.workers.storage_probe.probe_location",
)
SCAN_ELIGIBLE_QUEUES = frozenset({"default"})


@dataclass(frozen=True, slots=True)
class WorkerHeartbeatRecord:
    node_id: str
    queues: frozenset[str]
    direct_queue: bool
    tasks: frozenset[str]
    filesystem_roots: frozenset[str]
    last_seen_at: datetime
    filesystem_root_revisions: dict[str, int] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class ScanWorkerDiscovery:
    status: Literal["ok", "unavailable"]
    workers: tuple[WorkerHeartbeatRecord, ...]


def _normalize_queue_names(raw) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        return [part.strip() for part in raw.split(",") if part.strip()]
    if isinstance(raw, dict):
        raw = list(raw.keys())
    return [str(q.name if hasattr(q, "name") else q) for q in raw if q is not None]


def extract_worker_metadata(worker) -> dict:
    """采集当前 Celery worker 的静态执行能力（不含宿主机路径或凭据）。"""
    hostname = str(worker.hostname)
    raw_direct = worker_direct(hostname)
    direct_name = str(raw_direct.name if hasattr(raw_direct, "name") else raw_direct)

    consumer = getattr(worker, "consumer", None)
    consumer_queues = getattr(consumer, "queues", None)
    use_queues = getattr(worker, "use_queues", None)
    amqp = getattr(getattr(worker, "app", None), "amqp", None)
    amqp_queues = getattr(amqp, "queues", None)

    if consumer_queues:
        raw_queues = _normalize_queue_names(consumer_queues)
    elif use_queues is not None:
        raw_queues = _normalize_queue_names(use_queues)
    elif amqp_queues is not None and hasattr(amqp_queues, "consume_from"):
        raw_queues = _normalize_queue_names(amqp_queues.consume_from)
    elif amqp_queues is not None:
        raw_queues = _normalize_queue_names(amqp_queues)
    else:
        raw_queues = []

    queues = sorted({name for name in raw_queues if name and name != direct_name})
    app = getattr(worker, "app", None)
    conf = getattr(app, "conf", None)
    registered = getattr(app, "tasks", {}) or {}
    root_revisions = fs.configured_root_revisions()
    return {
        "hostname": hostname,
        "queues": queues,
        "direct_queue": bool(getattr(conf, "worker_direct", False)),
        "tasks": [task for task in SCAN_REQUIRED_TASKS if task in registered],
        "filesystem_roots": sorted(root_revisions.keys()),
        "filesystem_root_revisions": root_revisions,
    }


def is_scan_eligible_worker(
    record: WorkerHeartbeatRecord,
    *,
    location_kind: str,
    root_handle: str | None = None,
    grant_revision: int | None = None,
) -> bool:
    """按直达队列、任务注册、通用扫描队列及本地根句柄与动态授权修订约束筛选可执行扫描的 Worker。"""
    if (
        not record.node_id
        or record.node_id == "api"
        or record.node_id.startswith(("worker:", "agent:"))
    ):
        return False
    if not record.direct_queue:
        return False
    if not set(SCAN_REQUIRED_TASKS).issubset(record.tasks):
        return False
    if not SCAN_ELIGIBLE_QUEUES.intersection(record.queues):
        return False
    if location_kind == "filesystem":
        if not (root_handle and root_handle in record.filesystem_roots):
            return False
        if (
            grant_revision is not None
            and root_handle in record.filesystem_root_revisions
            and record.filesystem_root_revisions[root_handle] != grant_revision
        ):
            return False
        return True
    return location_kind in {"s3", "sftp", "agent"}


def _parse_worker_meta(
    raw: bytes | str | None, *, max_age_seconds: int, now_ts: float
) -> WorkerHeartbeatRecord | None:
    if raw is None:
        return None
    try:
        data = json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else raw)
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    hostname = data.get("hostname")
    ts = data.get("ts")
    queues = data.get("queues")
    tasks = data.get("tasks")
    roots = data.get("filesystem_roots")
    direct_queue = data.get("direct_queue")
    if (
        not isinstance(hostname, str)
        or not hostname
        or not isinstance(ts, (int, float))
        or isinstance(ts, bool)
        or not isinstance(direct_queue, bool)
        or not isinstance(queues, list)
        or not isinstance(tasks, list)
        or not isinstance(roots, list)
    ):
        return None
    if now_ts - float(ts) > max_age_seconds:
        return None
    raw_revisions = data.get("filesystem_root_revisions")
    parsed_revisions: dict[str, int] = {}
    if isinstance(raw_revisions, dict):
        for k, v in raw_revisions.items():
            if isinstance(k, str) and type(v) is int and v >= 1:
                parsed_revisions[k] = v
    return WorkerHeartbeatRecord(
        node_id=hostname,
        queues=frozenset(str(q) for q in queues if isinstance(q, str)),
        direct_queue=direct_queue,
        tasks=frozenset(str(t) for t in tasks if isinstance(t, str)),
        filesystem_roots=frozenset(str(r) for r in roots if isinstance(r, str)),
        last_seen_at=datetime.fromtimestamp(float(ts), tz=timezone.utc),
        filesystem_root_revisions=parsed_revisions,
    )


def discover_scan_workers(*, timeout_seconds: float = 1.5) -> ScanWorkerDiscovery:
    """有界读取 Redis 中的 Worker 心跳元数据，不触发物理探活或事件循环阻塞。"""
    import redis  # noqa: PLC0415

    deadline = time.monotonic() + max(0.2, timeout_seconds)
    ttl = max(1, settings.worker_heartbeat_interval_seconds * 3)
    client = None
    try:
        sock_timeout = max(0.2, min(timeout_seconds, 1.0))
        client = redis.Redis.from_url(
            settings.redis_url,
            socket_connect_timeout=sock_timeout,
            socket_timeout=sock_timeout,
        )
        keys: list[bytes | str] = []
        for key in client.scan_iter(match=f"{HEARTBEAT_META_KEY_PREFIX}*", count=100):
            keys.append(key)
            if len(keys) >= 500 or time.monotonic() > deadline:
                break
        if time.monotonic() > deadline:
            return ScanWorkerDiscovery(status="unavailable", workers=())
        if not keys:
            return ScanWorkerDiscovery(status="ok", workers=())
        raw_values = client.mget(keys)
        now_ts = time.time()
        records: list[WorkerHeartbeatRecord] = []
        for raw in raw_values:
            record = _parse_worker_meta(raw, max_age_seconds=ttl, now_ts=now_ts)
            if record is not None:
                records.append(record)
        records.sort(key=lambda item: item.node_id)
        return ScanWorkerDiscovery(status="ok", workers=tuple(records))
    except Exception as exc:
        log.warning("discover_scan_workers failed: %s", exc)
        return ScanWorkerDiscovery(status="unavailable", workers=())
    finally:
        if client is not None:
            try:
                client.close()
            except Exception:
                pass


def _publish_heartbeat(worker_name: str, metadata: dict | None = None) -> None:
    """把单个 worker 的心跳时间戳和能力元数据写进 Redis（同步、容错）。"""
    import redis  # noqa: PLC0415

    now = int(time.time())
    ttl = max(1, settings.worker_heartbeat_interval_seconds * 3)
    try:
        r = redis.Redis.from_url(settings.redis_url, socket_connect_timeout=3)
        r.setex(f"{HEARTBEAT_KEY_PREFIX}{worker_name}", ttl, now)
        if metadata is not None:
            payload = json.dumps({**metadata, "ts": now}, separators=(",", ":"))
            r.setex(f"{HEARTBEAT_META_KEY_PREFIX}{worker_name}", ttl, payload)
        r.close()
    except Exception as e:
        log.warning("publish_worker_heartbeat failed: %s", e)


class HeartbeatStep(bootsteps.StartStopStep):
    """worker 启动后用内部 timer 周期写自身心跳。

    requires Timer bootstep 以拿到 worker.timer；start 时立即写一次再周期续写，
    stop 时取消定时器。运行在 worker 主进程（非 prefork 子进程），故每个 worker
    node 每周期只写一次自己的 key。
    """

    requires = {"celery.worker.components:Timer"}

    def __init__(self, worker, **kwargs):
        super().__init__(worker, **kwargs)
        self._tref = None

    def start(self, worker):
        interval = max(1, settings.worker_heartbeat_interval_seconds)

        def _tick():
            _publish_heartbeat(worker.hostname, extract_worker_metadata(worker))

        _tick()
        self._tref = worker.timer.call_repeatedly(interval, _tick)

    def stop(self, worker):
        if self._tref is not None:
            self._tref.cancel()
            self._tref = None
