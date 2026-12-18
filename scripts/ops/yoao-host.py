#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from yoao_credentials import grants_plan, parse_env_file  # noqa: E402
from yoao_host import (  # noqa: E402
    HostSupervisor,
    HostSupervisorError,
    build_host_service_plan,
    build_service_env,
    check_host_environment,
    resolve_worker_service_name,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="yoao-host",
        description="Docker-free bare-metal YOAO runtime supervisor sharing the G08 queue manifest.",
    )
    parser.add_argument("--env-file", type=Path, default=Path(".env"))
    parser.add_argument("--secrets-dir", type=Path, default=Path("data/secrets"))
    parser.add_argument("--state-dir", type=Path, default=Path("data/yoao-host"))
    parser.add_argument("--api-host", default="127.0.0.1")
    parser.add_argument("--api-port", type=int, default=8000)
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser(
        "check", help="Verify host dependencies, permissions, openat2, and ports"
    )

    mig = sub.add_parser(
        "migrate", help="Run explicit Alembic migration under MIGRATION_DATABASE_URL"
    )
    mig.add_argument("--dry-run", action="store_true")

    up = sub.add_parser(
        "up", help="Start YOAO host processes under single-supervisor lock"
    )
    up.add_argument("--compact", action="store_true")
    up.add_argument(
        "--standalone", default="", help="Comma-separated optional standalone services"
    )

    sub.add_parser("status", help="Inspect live status of owned host processes")

    logs = sub.add_parser("logs", help="Display redacted logs for one host service")
    logs.add_argument("service")
    logs.add_argument("--tail", type=int, default=200)

    down = sub.add_parser("down", help="Gracefully stop all owned host processes")
    down.add_argument("--timeout", type=float, default=10.0)

    rw = sub.add_parser(
        "run-worker",
        help="Exec one Celery worker group using the authoritative queue manifest",
    )
    rw.add_argument("service")
    rw.add_argument("--compact", action="store_true")
    rw.add_argument("--dry-run", action="store_true")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "check":
            report = check_host_environment(
                env_file=args.env_file,
                secrets_dir=args.secrets_dir,
                api_host=args.api_host,
                api_port=args.api_port,
            )
            print(json.dumps(report, ensure_ascii=False, indent=2))
            return 0 if report["ok"] else 1

        if args.command == "migrate":
            env_map = parse_env_file(args.env_file)
            migration_dsn = env_map.get("MIGRATION_DATABASE_URL", "").strip()
            if not migration_dsn:
                raise HostSupervisorError(
                    "migrate",
                    "MIGRATION_DATABASE_URL must be explicitly set for migration.",
                )
            plan = grants_plan(capabilities=("all",))
            if args.dry_run:
                print(
                    json.dumps(
                        {
                            "ok": True,
                            "dry_run": True,
                            "alembic_only": True,
                            "grants_applied": False,
                            "grant_sql_files_manual": plan["grant_sql_files"],
                        },
                        indent=2,
                    )
                )
                return 0
            api_dir = SCRIPT_DIR.parents[1] / "apps" / "api"
            proc = subprocess.run(
                [str(api_dir / ".venv" / "bin" / "alembic"), "upgrade", "head"],
                cwd=api_dir,
                env={**os.environ, **env_map},
                check=False,
            )
            return proc.returncode

        if args.command == "run-worker":
            service_name = resolve_worker_service_name(args.service)
            plan = build_host_service_plan(compact=args.compact)
            target = next((cmd for cmd in plan if cmd.name == service_name), None)
            if target is None or not target.name.startswith("celery-worker"):
                raise HostSupervisorError(
                    "run-worker",
                    f"Unknown worker group {args.service!r}",
                )
            env_map = {**os.environ, **parse_env_file(args.env_file)}
            scoped_env = build_service_env(target.name, env_map)
            if args.dry_run:
                print(
                    json.dumps(
                        {
                            "service": target.name,
                            "argv": list(target.argv),
                            "cwd": target.cwd,
                        },
                        indent=2,
                    )
                )
                return 0
            os.chdir(target.cwd)
            os.execvpe(target.argv[0], list(target.argv), scoped_env)

        supervisor = HostSupervisor(state_dir=args.state_dir)
        if args.command == "up":
            env_map = {**os.environ, **parse_env_file(args.env_file)}
            standalone = tuple(
                s.strip() for s in args.standalone.split(",") if s.strip()
            )
            plan = build_host_service_plan(
                compact=args.compact,
                api_host=args.api_host,
                api_port=args.api_port,
                standalone_services=standalone,
            )
            res = supervisor.up(plan, base_env=env_map, host=args.api_host)
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0

        if args.command == "status":
            print(json.dumps(supervisor.status(), ensure_ascii=False, indent=2))
            return 0

        if args.command == "logs":
            print(supervisor.logs(args.service, tail_lines=args.tail))
            return 0

        if args.command == "down":
            res = supervisor.down(timeout_seconds=args.timeout)
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0 if res["ok"] else 1
    except HostSupervisorError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
