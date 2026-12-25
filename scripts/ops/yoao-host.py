#!/usr/bin/env python3
from __future__ import annotations

import argparse
from dataclasses import replace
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
    HostServiceCommand,
    HostSupervisor,
    HostSupervisorError,
    build_host_service_plan,
    build_service_env,
    check_host_environment,
    render_host_systemd_units,
    resolve_worker_service_name,
    service_argv,
)
from yoao_runtime_config import (  # noqa: E402
    RuntimeConfig,
    RuntimeConfigError,
    ServiceDependencies,
    configure_runtime,
    ensure_runtime_dirs,
    load_optional_runtime_config,
    load_runtime_config,
)


def _parse_kv_ports(items: list[str]) -> dict[str, int]:
    ports: dict[str, int] = {}
    for item in items:
        if "=" not in item:
            raise RuntimeConfigError(f"Expected SERVICE=PORT in --port, got {item!r}")
        name, raw_port = item.split("=", 1)
        ports[name.strip()] = int(raw_port.strip())
    return ports


def _parse_kv_endpoints(items: list[str]) -> dict[str, str]:
    endpoints: dict[str, str] = {}
    for item in items:
        if "=" not in item:
            raise RuntimeConfigError(
                f"Expected ENV_KEY=URL in --endpoint, got {item!r}"
            )
        key, val = item.split("=", 1)
        endpoints[key.strip()] = val.strip()
    return endpoints


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="yoao-host",
        description="Docker-free bare-metal YOAO runtime supervisor sharing the G08 queue manifest.",
    )
    parser.add_argument("--config", type=Path, default=None)
    parser.add_argument("--env-file", type=Path, default=None)
    parser.add_argument("--secrets-dir", type=Path, default=None)
    parser.add_argument("--state-dir", type=Path, default=None)
    parser.add_argument("--api-host", default=None)
    parser.add_argument("--api-port", type=int, default=None)
    sub = parser.add_subparsers(dest="command", required=True)

    cfg_p = sub.add_parser(
        "configure",
        help="Write or update the shared startup runtime config JSON",
    )
    cfg_p.add_argument("--config", type=Path, default=None, dest="sub_config")
    cfg_p.add_argument("--program-dir", type=Path, default=None)
    cfg_p.add_argument("--data-dir", type=Path, default=None)
    cfg_p.add_argument("--cache-dir", type=Path, default=None)
    cfg_p.add_argument("--tmp-dir", type=Path, default=None)
    cfg_p.add_argument("--env-file", type=Path, default=None, dest="sub_env_file")
    cfg_p.add_argument("--python", type=Path, default=None)
    cfg_p.add_argument("--uv", type=Path, default=None)
    cfg_p.add_argument("--ffmpeg", type=Path, default=None)
    cfg_p.add_argument("--ffprobe", type=Path, default=None)
    cfg_p.add_argument("--bind-host", default=None)
    cfg_p.add_argument("--port", action="append", default=[])
    cfg_p.add_argument("--runner-ports", default=None)
    cfg_p.add_argument("--services", default=None)
    cfg_p.add_argument("--database-url", default=None)
    cfg_p.add_argument("--redis-url", default=None)
    cfg_p.add_argument("--s3-endpoint", default=None)
    cfg_p.add_argument("--endpoint", action="append", default=[])
    cfg_p.add_argument("--compact", action="store_true", default=None)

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
    up.add_argument("--compact", action="store_true", default=None)
    up.add_argument(
        "--standalone",
        default=None,
        help="Comma-separated optional standalone services",
    )
    up.add_argument("--foreground", action="store_true")

    rst = sub.add_parser(
        "restart",
        help="Stop owned host processes and restart with current runtime config",
    )
    rst.add_argument("--compact", action="store_true", default=None)
    rst.add_argument("--standalone", default=None)
    rst.add_argument("--timeout", type=float, default=10.0)

    sup_p = sub.add_parser(
        "supervise", help="Monitor owned host processes and reclaim on unexpected exit"
    )
    sup_p.add_argument("--poll-interval", type=float, default=0.2)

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
    rw.add_argument("--compact", action="store_true", default=None)
    rw.add_argument("--dry-run", action="store_true")

    rs = sub.add_parser(
        "run-service",
        help="Exec one host service from the shared startup runtime config",
    )
    rs.add_argument("service")
    rs.add_argument("--compact", action="store_true", default=None)
    rs.add_argument("--dry-run", action="store_true")

    sysd = sub.add_parser(
        "render-systemd",
        help="Render systemd unit files bound to the shared runtime config",
    )
    sysd.add_argument("--output-dir", type=Path, default=None)
    sysd.add_argument("--runner-user", default=None)

    ep = sub.add_parser(
        "export-plan",
        help="Export a constrained JSON launch plan for the native yoao-host supervisor",
    )
    ep.add_argument("--compact", action="store_true", default=None)
    ep.add_argument("--standalone", default=None)
    ep.add_argument("--service-slot", default="default")
    ep.add_argument(
        "--services",
        default=None,
        help="Optional comma-separated subset of planned service names to include",
    )

    return parser


def _exec_target_service(
    target_name: str,
    cfg: RuntimeConfig,
    *,
    compact: bool | None,
    dry_run: bool,
) -> int:
    ensure_runtime_dirs(cfg)
    plan = build_host_service_plan(cfg, compact=compact)
    target = next((cmd for cmd in plan if cmd.name == target_name), None)
    if target is None:
        raise HostSupervisorError("run-service", f"Unknown service {target_name!r}")
    if dry_run:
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
    env_map = {**os.environ, **parse_env_file(cfg.env_file)}
    scoped_env = build_service_env(target.name, env_map, runtime_config=cfg)
    argv = service_argv(target, cfg, env_map, scoped_env)
    os.chdir(target.cwd)
    os.execvpe(argv[0], argv, scoped_env)


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "configure":
            target_cfg_path = args.sub_config or args.config
            if target_cfg_path is None:
                env_cfg = os.environ.get("YOAO_RUNTIME_CONFIG", "").strip()
                if not env_cfg:
                    raise HostSupervisorError(
                        "configure", "--config (or YOAO_RUNTIME_CONFIG) is required"
                    )
                target_cfg_path = Path(env_cfg)
            existing = (
                load_runtime_config(target_cfg_path)
                if target_cfg_path.expanduser().is_file()
                else None
            )
            prev_deps = (
                existing.dependencies if existing is not None else ServiceDependencies()
            )
            deps: ServiceDependencies | None = None
            if (
                any(
                    val is not None
                    for val in (args.database_url, args.redis_url, args.s3_endpoint)
                )
                or args.endpoint
            ):
                merged_extra = {
                    **dict(prev_deps.extra_endpoints),
                    **_parse_kv_endpoints(args.endpoint),
                }
                deps = ServiceDependencies(
                    database_url=(
                        args.database_url
                        if args.database_url is not None
                        else prev_deps.database_url
                    ),
                    redis_url=(
                        args.redis_url
                        if args.redis_url is not None
                        else prev_deps.redis_url
                    ),
                    s3_endpoint=(
                        args.s3_endpoint
                        if args.s3_endpoint is not None
                        else prev_deps.s3_endpoint
                    ),
                    extra_endpoints=merged_extra,
                )
            services_tuple = (
                tuple(s.strip() for s in args.services.split(",") if s.strip())
                if args.services is not None
                else None
            )
            cfg = configure_runtime(
                path=target_cfg_path,
                program_dir=args.program_dir,
                data_dir=args.data_dir,
                cache_dir=args.cache_dir,
                tmp_dir=args.tmp_dir,
                env_file=args.sub_env_file or args.env_file,
                python=args.python,
                uv=args.uv,
                ffmpeg=args.ffmpeg,
                ffprobe=args.ffprobe,
                bind_host=args.bind_host,
                ports=_parse_kv_ports(args.port) if args.port else None,
                runner_allowed_ports=args.runner_ports,
                services=services_tuple,
                dependencies=deps,
                compact=args.compact,
            )
            print(json.dumps(cfg.to_mapping(), ensure_ascii=False, indent=2))
            return 0

        cfg = load_optional_runtime_config(args.config)
        if cfg is not None and args.env_file is not None:
            cfg = replace(cfg, env_file=args.env_file.expanduser().absolute())

        if args.command == "check":
            report = check_host_environment(
                runtime_config=cfg,
                env_file=args.env_file,
                secrets_dir=args.secrets_dir,
                api_host=args.api_host,
                api_port=args.api_port,
            )
            print(json.dumps(report, ensure_ascii=False, indent=2))
            return 0 if report["ok"] else 1

        if args.command == "migrate":
            resolved_env_file = args.env_file or (
                cfg.env_file if cfg is not None else Path(".env")
            )
            env_map = parse_env_file(resolved_env_file)
            migration_dsn = (
                env_map.get("MIGRATION_DATABASE_URL", "").strip()
                or env_map.get("MIGRATION_DATABASE_URL_FILE", "").strip()
            )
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
            if cfg is None:
                raise HostSupervisorError(
                    "migrate",
                    "--config (or YOAO_RUNTIME_CONFIG) is required to run Alembic",
                )
            ensure_runtime_dirs(cfg)
            alembic_ini = cfg.resolve_alembic_ini()
            base_env = {**os.environ, **env_map}
            mig_env = build_service_env("migrate", base_env, runtime_config=cfg)
            migration = HostServiceCommand(
                name="migrate",
                argv=(
                    str(cfg.python),
                    "-m",
                    "alembic",
                    "-c",
                    str(alembic_ini),
                    "upgrade",
                    "head",
                ),
                cwd=str(alembic_ini.parent),
            )
            proc = subprocess.run(
                service_argv(migration, cfg, base_env, mig_env),
                cwd=migration.cwd,
                env=mig_env,
                check=False,
            )
            return proc.returncode

        if args.command == "run-worker":
            if cfg is None:
                raise HostSupervisorError(
                    "run-worker", "--config (or YOAO_RUNTIME_CONFIG) is required"
                )
            service_name = resolve_worker_service_name(args.service, runtime_config=cfg)
            return _exec_target_service(
                service_name,
                cfg,
                compact=args.compact,
                dry_run=args.dry_run,
            )

        if args.command == "run-service":
            if cfg is None:
                raise HostSupervisorError(
                    "run-service", "--config (or YOAO_RUNTIME_CONFIG) is required"
                )
            return _exec_target_service(
                args.service.strip(),
                cfg,
                compact=args.compact,
                dry_run=args.dry_run,
            )

        if args.command == "render-systemd":
            if cfg is None:
                raise HostSupervisorError(
                    "render-systemd", "--config (or YOAO_RUNTIME_CONFIG) is required"
                )
            rendered = render_host_systemd_units(
                cfg,
                output_dir=args.output_dir,
                runner_user=args.runner_user,
            )
            print(json.dumps(rendered, ensure_ascii=False, indent=2))
            return 0

        if args.command == "export-plan":
            if cfg is None:
                raise HostSupervisorError(
                    "export-plan", "--config (or YOAO_RUNTIME_CONFIG) is required"
                )
            ensure_runtime_dirs(cfg)
            env_map = {**os.environ, **parse_env_file(args.env_file or cfg.env_file)}
            standalone = (
                tuple(s.strip() for s in args.standalone.split(",") if s.strip())
                if args.standalone is not None
                else None
            )
            plan = build_host_service_plan(
                cfg,
                compact=args.compact,
                standalone_services=standalone,
            )
            selected_names = (
                {s.strip() for s in args.services.split(",") if s.strip()}
                if args.services
                else None
            )
            entries: list[dict[str, object]] = []
            for cmd in plan:
                if selected_names is not None and cmd.name not in selected_names:
                    continue
                scoped_env = build_service_env(cmd.name, env_map, runtime_config=cfg)
                argv = service_argv(cmd, cfg, env_map, scoped_env, detached=True)
                entries.append(
                    {
                        "name": cmd.name,
                        "argv": list(argv),
                        "cwd": cmd.cwd,
                        "port": cmd.port,
                        "singleton": cmd.singleton,
                        "env": scoped_env,
                    }
                )
            payload = {
                "schema_version": 1,
                "service_slot": args.service_slot,
                "state_dir": str(cfg.state_dir),
                "bind_host": args.api_host or cfg.bind_host,
                "config_path": str(cfg.path),
                "allow_custom_service_names": False,
                "services": entries,
            }
            print(json.dumps(payload, ensure_ascii=False, indent=2))
            return 0

        resolved_state_dir = args.state_dir or (
            cfg.state_dir if cfg is not None else None
        )
        if resolved_state_dir is None:
            raise HostSupervisorError(
                "supervisor", "--config or --state-dir is required"
            )
        supervisor = (
            HostSupervisor.from_runtime_config(cfg)
            if cfg is not None and args.state_dir is None
            else HostSupervisor(state_dir=resolved_state_dir)
        )

        if args.command in {"up", "restart"}:
            if cfg is None:
                raise HostSupervisorError(
                    args.command, "--config (or YOAO_RUNTIME_CONFIG) is required"
                )
            env_map = {**os.environ, **parse_env_file(args.env_file or cfg.env_file)}
            standalone = (
                tuple(s.strip() for s in args.standalone.split(",") if s.strip())
                if args.standalone is not None
                else None
            )
            plan = build_host_service_plan(
                cfg,
                compact=args.compact,
                standalone_services=standalone,
            )
            if args.command == "up":
                res = supervisor.up(
                    plan,
                    base_env=env_map,
                    host=args.api_host or cfg.bind_host,
                    runtime_config=cfg,
                )
                print(json.dumps(res, ensure_ascii=False, indent=2))
                if args.foreground:
                    supervisor.supervise()
                return 0
            res = supervisor.restart(
                plan,
                base_env=env_map,
                host=args.api_host or cfg.bind_host,
                runtime_config=cfg,
                timeout_seconds=args.timeout,
            )
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0

        if args.command == "supervise":
            res = supervisor.supervise(poll_interval=args.poll_interval)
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
    except (HostSupervisorError, RuntimeConfigError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
