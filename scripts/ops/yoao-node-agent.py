#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from yoao_node_agent import (  # noqa: E402
    NodeAgentError,
    build_node_agent_topology,
    check_container_daemon_security,
    discover_host_gpus,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="yoao-node-agent",
        description="Unified host execution agent replacing the Docker-out-of-Docker training bridge container.",
    )
    parser.add_argument(
        "--node-id", default=os.environ.get("TRAINING_NODE_ID", "local")
    )
    parser.add_argument("--state-dir", type=Path, default=Path("data/yoao-node-agent"))
    parser.add_argument("--gpu-uuids", default=os.environ.get("TRAINING_GPU_UUIDS", ""))
    parser.add_argument(
        "--cpu-slots", type=int, default=int(os.environ.get("TRAINING_CPU_SLOTS", "1"))
    )
    parser.add_argument("--enable-container", action="store_true")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser(
        "check",
        help="Check host runtime, GPUs, permissions, and container daemon security",
    )
    sub.add_parser(
        "status", help="Show unified node agent slot topology and preview singleton"
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    gpu_uuids = [u.strip() for u in args.gpu_uuids.split(",") if u.strip()]
    try:
        available_gpus = discover_host_gpus()
        daemon_check = check_container_daemon_security(
            container_enabled=args.enable_container,
            docker_host_env=os.environ.get("DOCKER_HOST", ""),
        )
        topology = build_node_agent_topology(
            node_id=args.node_id,
            state_dir=args.state_dir,
            gpu_uuids=gpu_uuids,
            cpu_slots=args.cpu_slots,
            available_gpus=available_gpus if gpu_uuids else None,
        )
        payload = {
            "ok": True,
            "command": args.command,
            "discovered_gpus": [
                {"uuid": g.uuid, "name": g.name, "driver_version": g.driver_version}
                for g in available_gpus
            ],
            "container_check": daemon_check,
            "topology": topology,
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0
    except NodeAgentError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
