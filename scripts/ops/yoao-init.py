#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from yoao_credentials import (  # noqa: E402
    ALL_CAPABILITIES,
    CredentialInitError,
    backup_credentials,
    check_credentials,
    grants_plan,
    initialize_credentials,
    parse_env_file,
    restore_credentials,
    rotate_credential,
)
from yoao_runtime_config import (  # noqa: E402
    RuntimeConfigError,
    load_optional_runtime_config,
)


def _parse_capabilities(raw: str) -> tuple[str, ...]:
    return tuple(item.strip() for item in raw.split(",") if item.strip())


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="yoao-init",
        description="Unified credential initialization, inspection, backup/restore, and rotation for YOAO Compose and bare-metal deployments.",
    )
    parser.add_argument("--config", type=Path, default=None, dest="top_config")
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--config", type=Path, default=None)
        p.add_argument("--program-dir", type=Path, default=None)
        p.add_argument("--env-file", type=Path, default=None)
        p.add_argument("--secrets-dir", type=Path, default=None)
        p.add_argument("--mode", choices=("compose", "bare-metal"), default="compose")
        p.add_argument(
            "--capabilities",
            default="core,format,notifications,connectors",
            help=f"Comma-separated capabilities ({','.join(ALL_CAPABILITIES)} or all)",
        )
        p.add_argument("--json", action="store_true", dest="as_json")

    init_p = sub.add_parser("init", help="Initialize missing credentials idempotently")
    add_common(init_p)
    init_p.add_argument("--profile", choices=("strict", "lan"), default="lan")
    init_p.add_argument("--existing-data", action="store_true")
    init_p.add_argument("--dry-run", action="store_true")
    init_p.add_argument(
        "--runner-user",
        default=None,
        help="Authorized non-root host user for yoao-plugin-deployer.service",
    )
    init_p.add_argument(
        "--enable-runner-service",
        action="store_true",
        help="Verify preflight and install/enable user systemd service for host plugin deployer runner",
    )
    init_p.add_argument(
        "--allow-no-docker",
        action="store_true",
        help="Configure host plugin deployer for uv_venv-only operation when Docker is unavailable",
    )
    init_p.add_argument(
        "--node-credential-file",
        default=None,
        help="Optional 0600 JSON file containing persistent per-node deployer identity {node_id, deployment, token}",
    )

    check_p = sub.add_parser(
        "check", help="Read-only credential, permission, and consumer verification"
    )
    add_common(check_p)
    check_p.add_argument("--existing-data", action="store_true")

    rotate_p = sub.add_parser(
        "rotate", help="Rotate a single-purpose credential safely"
    )
    rotate_p.add_argument("--env-file", type=Path, default=Path(".env"))
    rotate_p.add_argument("--secrets-dir", type=Path, default=Path("data/secrets"))
    rotate_p.add_argument("--key", required=True, dest="spec_id")
    rotate_p.add_argument(
        "--phase", choices=("stage", "activate", "finalize"), default="stage"
    )
    rotate_p.add_argument("--json", action="store_true", dest="as_json")

    backup_p = sub.add_parser(
        "backup", help="Snapshot secrets directory and env file with checksums"
    )
    backup_p.add_argument("--env-file", type=Path, default=Path(".env"))
    backup_p.add_argument("--secrets-dir", type=Path, default=Path("data/secrets"))
    backup_p.add_argument("--backup-dir", type=Path, required=True)
    backup_p.add_argument("--json", action="store_true", dest="as_json")

    restore_p = sub.add_parser(
        "restore", help="Verify checksums and atomically restore a secrets backup"
    )
    restore_p.add_argument("--env-file", type=Path, default=Path(".env"))
    restore_p.add_argument("--secrets-dir", type=Path, default=Path("data/secrets"))
    restore_p.add_argument("--backup-dir", type=Path, required=True)
    restore_p.add_argument("--json", action="store_true", dest="as_json")

    grants_p = sub.add_parser(
        "grants-plan", help="List restricted PostgreSQL accounts and grant SQL files"
    )
    grants_p.add_argument("--capabilities", default="all")
    grants_p.add_argument("--json", action="store_true", dest="as_json")

    mig_p = sub.add_parser(
        "migrate-inference-credentials",
        help="Resumable revision-CAS backfill or rotation of inference plugin credentials",
    )
    mig_p.add_argument("--dsn", required=True)
    mig_p.add_argument("--key-file", required=True)
    mig_p.add_argument("--after-id", default=None)
    mig_p.add_argument("--batch-size", type=int, default=100)
    mig_p.add_argument("--rotate", action="store_true")
    mig_p.add_argument("--json", action="store_true", dest="as_json")

    return parser


def _run_inference_credential_migration(
    *,
    dsn: str,
    key_file: str,
    after_id: str | None,
    batch_size: int,
    rotate: bool,
) -> dict[str, object]:
    import asyncio
    from uuid import UUID
    from sqlalchemy import text
    from sqlalchemy.ext.asyncio import create_async_engine
    from yoao_inference.plugin_credential_migration import (
        PluginCredentialRow,
        count_unmigrated_plugin_rows,
        migrate_plugin_credentials_batch,
    )

    key = Path(key_file).read_text(encoding="utf-8").strip()
    primary_key = key.split(",", 1)[0].strip()
    async_dsn = (
        dsn.replace("postgresql://", "postgresql+asyncpg://", 1)
        if dsn.startswith("postgresql://")
        else dsn
    )

    async def _run() -> dict[str, object]:
        engine = create_async_engine(async_dsn)
        try:
            async with engine.begin() as async_conn:

                def _execute_in_tx(conn) -> dict[str, object]:
                    cursor_clause = (
                        "AND id > CAST(:after_id AS uuid)" if after_id else ""
                    )
                    params: dict[str, object] = {"limit": max(1, min(batch_size, 1000))}
                    if after_id:
                        params["after_id"] = str(UUID(after_id))
                    raw_rows = conn.execute(
                        text(
                            "SELECT id, auth_method, auth_token, extra_params, auth_revision "
                            f"FROM public.ml_backend_registry WHERE extra_params ? 'plugin' {cursor_clause} "
                            "ORDER BY id LIMIT :limit"
                        ),
                        params,
                    ).all()
                    rows = [
                        PluginCredentialRow(
                            registry_id=r[0],
                            auth_method=r[1],
                            auth_token=r[2],
                            extra_params=r[3],
                            auth_revision=int(r[4] or 0),
                        )
                        for r in raw_rows
                    ]

                    def _update_cas(
                        reg_id: UUID,
                        expected_rev: int,
                        old_token: str,
                        new_ct: str,
                        digest: str,
                    ) -> bool:
                        res = conn.execute(
                            text(
                                "UPDATE public.ml_backend_registry "
                                "SET auth_token = :new_ct, "
                                "    extra_params = jsonb_set("
                                "        jsonb_set(extra_params, '{plugin_auth_token_sha256}', to_jsonb(CAST(:digest AS text)), true), "
                                "        '{plugin}', (extra_params->'plugin') - 'auth_token_sha256', true"
                                "    ), "
                                "    updated_at = clock_timestamp() "
                                "WHERE id = :id AND auth_revision = :rev AND auth_token = :old_tok"
                            ),
                            {
                                "id": reg_id,
                                "rev": expected_rev,
                                "old_tok": old_token,
                                "new_ct": new_ct,
                                "digest": digest,
                            },
                        )
                        return res.rowcount == 1

                    def _readback(reg_id: UUID) -> str | None:
                        return conn.execute(
                            text(
                                "SELECT auth_token FROM public.ml_backend_registry WHERE id = :id"
                            ),
                            {"id": reg_id},
                        ).scalar_one_or_none()

                    outcome = migrate_plugin_credentials_batch(
                        rows,
                        key=key,
                        update_cas=_update_cas,
                        readback_token=_readback,
                        rotate=rotate,
                    )
                    all_plugin_rows = [
                        PluginCredentialRow(
                            registry_id=r[0],
                            auth_method=r[1],
                            auth_token=r[2],
                            extra_params=r[3],
                            auth_revision=int(r[4] or 0),
                        )
                        for r in conn.execute(
                            text(
                                "SELECT id, auth_method, auth_token, extra_params, auth_revision "
                                "FROM public.ml_backend_registry WHERE extra_params ? 'plugin' "
                                "ORDER BY id"
                            )
                        ).all()
                    ]
                    remaining_unmigrated = count_unmigrated_plugin_rows(
                        all_plugin_rows, primary_key=primary_key
                    )
                    safe_to_retire = (
                        outcome.safe_to_retire_old_key and remaining_unmigrated == 0
                    )
                    return {
                        "ok": outcome.failed == 0 and outcome.cas_conflicts == 0,
                        "migrated": outcome.migrated,
                        "verified_readback": outcome.verified_readback,
                        "skipped_already_encrypted": outcome.skipped_already_encrypted,
                        "skipped_retired": outcome.skipped_retired,
                        "cas_conflicts": outcome.cas_conflicts,
                        "failed": outcome.failed,
                        "remaining_unmigrated": remaining_unmigrated,
                        "last_registry_id": (
                            str(outcome.last_registry_id)
                            if outcome.last_registry_id
                            else None
                        ),
                        "safe_to_retire_old_key": safe_to_retire,
                        "errors": list(outcome.errors),
                    }

                return await async_conn.run_sync(_execute_in_tx)
        finally:
            await engine.dispose()

    return asyncio.run(_run())


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        cfg_arg = getattr(args, "config", None) or getattr(args, "top_config", None)
        runtime_cfg = load_optional_runtime_config(cfg_arg)
        env_file = getattr(args, "env_file", None) or (
            runtime_cfg.env_file if runtime_cfg is not None else Path(".env")
        )
        secrets_dir = getattr(args, "secrets_dir", None) or (
            runtime_cfg.secrets_dir if runtime_cfg is not None else Path("data/secrets")
        )
        if args.command == "init":
            result = initialize_credentials(
                env_file=env_file,
                secrets_dir=secrets_dir,
                mode=args.mode,
                security_profile=args.profile,
                capabilities=_parse_capabilities(args.capabilities),
                existing_data=args.existing_data,
                dry_run=args.dry_run,
                runner_user=args.runner_user,
                allow_no_docker=args.allow_no_docker,
                program_dir=args.program_dir,
                runtime_config=runtime_cfg,
            )
            host_runner = result.get("host_runner")
            runner_blockers: list[str] = []
            if isinstance(host_runner, dict):
                host_runner.setdefault(
                    "config_ready", bool(host_runner.get("user_unit_path"))
                )
                host_runner.setdefault("service_installed", False)
                host_runner.setdefault("runner_online", False)
            if args.enable_runner_service and not args.dry_run and result["ok"]:
                import shutil
                import subprocess
                from yoao_host import verify_plugin_deployer_preflight

                env_map = parse_env_file(env_file)
                if args.node_credential_file:
                    env_map["PLUGIN_DEPLOYER_NODE_CREDENTIAL_FILE"] = str(
                        args.node_credential_file
                    )
                allow_no_docker = bool(
                    args.allow_no_docker
                    or env_map.get("PLUGIN_DEPLOYER_ALLOW_NO_DOCKER", "")
                    .strip()
                    .lower()
                    in {"1", "true", "yes"}
                )
                preflight = verify_plugin_deployer_preflight(
                    env_map=env_map,
                    require_non_root=True,
                    require_docker=not allow_no_docker,
                    ensure_network=not allow_no_docker,
                    runtime_config=runtime_cfg,
                )
                result["runner_preflight"] = preflight
                if not preflight["ok"]:
                    runner_blockers.append(
                        f"Host plugin deployer preflight failed: {preflight['failed_components']}"
                    )
                elif not (
                    isinstance(host_runner, dict) and host_runner.get("user_unit_path")
                ):
                    runner_blockers.append(
                        "未生成宿主机 Runner user systemd 单元文件（请检查 program_dir 与模板路径）。"
                    )
                else:
                    user_systemd_dir = Path.home() / ".config" / "systemd" / "user"
                    user_systemd_dir.mkdir(parents=True, exist_ok=True)
                    dest_unit = user_systemd_dir / "yoao-plugin-deployer.service"
                    shutil.copyfile(str(host_runner["user_unit_path"]), dest_unit)
                    host_runner["installed_unit_path"] = str(dest_unit)
                    try:
                        subprocess.run(
                            ["systemctl", "--user", "daemon-reload"],
                            check=True,
                            capture_output=True,
                            text=True,
                        )
                        subprocess.run(
                            [
                                "systemctl",
                                "--user",
                                "enable",
                                "--now",
                                "yoao-plugin-deployer.service",
                            ],
                            check=True,
                            capture_output=True,
                            text=True,
                        )
                        host_runner["service_installed"] = True
                        result["runner_service_enabled"] = str(dest_unit)
                        active_proc = subprocess.run(
                            [
                                "systemctl",
                                "--user",
                                "is-active",
                                "yoao-plugin-deployer.service",
                            ],
                            check=False,
                            capture_output=True,
                            text=True,
                        )
                        host_runner["runner_online"] = (
                            active_proc.returncode == 0
                            and active_proc.stdout.strip() == "active"
                        )
                        if not host_runner["runner_online"]:
                            runner_blockers.append(
                                f"systemd 服务已安装但当前状态为 {active_proc.stdout.strip() or 'inactive'}，"
                                "请查看 journalctl --user -u yoao-plugin-deployer.service。"
                            )
                    except FileNotFoundError:
                        runner_blockers.append(
                            "当前环境未安装 systemctl，无法启用宿主机 user systemd 服务；"
                            "请手动运行 host_runner.exec_argv 启动宿主机 Runner。"
                        )
                    except subprocess.CalledProcessError as exc:
                        stderr_msg = (exc.stderr or exc.stdout or str(exc)).strip()
                        runner_blockers.append(
                            f"systemctl --user 启用宿主机 Runner 服务失败：{stderr_msg}。"
                            "（若处于无用户总线会话，请先配置 loginctl enable-linger 或手动执行 host_runner.exec_argv）"
                        )
                if runner_blockers:
                    if isinstance(host_runner, dict):
                        host_runner["blockers"] = runner_blockers
                    result["runner_blockers"] = runner_blockers
                    result["ok"] = False
                    result["errors"] = [
                        *(result.get("errors") or []),
                        *runner_blockers,
                    ]
            elif isinstance(host_runner, dict):
                host_runner.setdefault("blockers", [])
                if host_runner.get("config_ready") and not host_runner.get(
                    "service_installed"
                ):
                    host_runner["next_steps"] = [
                        "配置已就绪但宿主机 Runner 尚未启动；请加 --enable-runner-service 启用 systemd 服务，或手动执行 host_runner.exec_argv。"
                    ]
            exit_code = 0 if result["ok"] else 1
        elif args.command == "check":
            result = check_credentials(
                env_file=env_file,
                secrets_dir=secrets_dir,
                mode=args.mode,
                capabilities=_parse_capabilities(args.capabilities),
                existing_data=args.existing_data,
                runtime_config=runtime_cfg,
            )
            exit_code = 0 if result["ok"] else 1
        elif args.command == "rotate":
            result = rotate_credential(
                env_file=env_file,
                secrets_dir=secrets_dir,
                spec_id=args.spec_id,
                phase=args.phase,
            )
            exit_code = 0
        elif args.command == "backup":
            result = backup_credentials(
                env_file=env_file,
                secrets_dir=secrets_dir,
                backup_dir=args.backup_dir,
            )
            exit_code = 0
        elif args.command == "restore":
            result = restore_credentials(
                env_file=env_file,
                secrets_dir=secrets_dir,
                backup_dir=args.backup_dir,
            )
            exit_code = 0
        elif args.command == "grants-plan":
            result = grants_plan(capabilities=_parse_capabilities(args.capabilities))
            exit_code = 0
        elif args.command == "migrate-inference-credentials":
            result = _run_inference_credential_migration(
                dsn=args.dsn,
                key_file=args.key_file,
                after_id=args.after_id,
                batch_size=args.batch_size,
                rotate=args.rotate,
            )
            exit_code = 0 if result["ok"] else 1
        else:
            parser.error(f"Unknown command: {args.command}")
            return 2
    except (CredentialInitError, RuntimeConfigError) as exc:
        if getattr(args, "as_json", False):
            print(
                json.dumps(
                    {"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2
                )
            )
        else:
            print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
