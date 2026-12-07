"""ADR-0050 §15 · Prometheus metrics for the routing ledger.

All gauges/counters are sourced from the Redis ledger snapshot (aggregated, not
per-process) to avoid multi-process double-counting. Labels use stable UUIDs /
controlled outcomes only — never URL, lease id, or user input (cardinality guard).
"""

from __future__ import annotations

import logging

from prometheus_client import Counter, Gauge, Histogram

logger = logging.getLogger(__name__)

ROUTER_SELECTIONS = Counter(
    "ml_backend_router_selections_total",
    "Route lease acquisitions by pool/instance/outcome",
    ["pool_id", "instance_id", "outcome"],
)
ROUTER_REJECTIONS = Counter(
    "ml_backend_router_rejections_total",
    "Route acquire rejections by pool/reason",
    ["pool_id", "reason"],
)
ROUTER_EJECTIONS = Counter(
    "ml_backend_router_ejections_total",
    "Passive-circuit ejections by pool/instance/reason",
    ["pool_id", "instance_id", "reason"],
)
ROUTED_REQUEST_DURATION = Histogram(
    "ml_backend_routed_request_duration_seconds",
    "Routed request duration by pool/instance/outcome",
    ["pool_id", "instance_id", "outcome"],
    buckets=(0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 120.0),
)
ROUTER_INFLIGHT = Gauge(
    "ml_backend_router_inflight",
    "Active route leases per pool/instance (from Redis snapshot)",
    ["pool_id", "instance_id"],
)
ROUTER_MODE = Gauge(
    "ml_backend_router_mode",
    "Effective router mode (0=off, 1=observe, 2=enforce)",
    [],
)
