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
    restore_credentials,
    rotate_credential,
)


def _parse_capabilities(raw: str) -> tuple[str, ...]:
    return tuple(item.strip() for item in raw.split(",") if item.strip())


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="yoao-init",
        description="Unified credential initialization, inspection, backup/restore, and rotation for YOAO Compose and bare-metal deployments.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--env-file", type=Path, default=Path(".env"))
        p.add_argument("--secrets-dir", type=Path, default=Path("data/secrets"))
        p.add_argument("--mode", choices=("compose", "bare-metal"), default="compose")
        p.add_argument(
            "--capabilities",
            default="core,format,notifications,connectors",
            help=f"Comma-separated capabilities ({','.join(ALL_CAPABILITIES)} or all)",
        )
        p.add_argument("--json", action="store_true", dest="as_json")

    init_p = sub.add_parser("init", help="Initialize missing credentials idempotently")
    add_common(init_p)
    init_p.add_argument("--profile", choices=("strict", "lan"), default="strict")
    init_p.add_argument("--existing-data", action="store_true")
    init_p.add_argument("--dry-run", action="store_true")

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

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "init":
            result = initialize_credentials(
                env_file=args.env_file,
                secrets_dir=args.secrets_dir,
                mode=args.mode,
                security_profile=args.profile,
                capabilities=_parse_capabilities(args.capabilities),
                existing_data=args.existing_data,
                dry_run=args.dry_run,
            )
            exit_code = 0 if result["ok"] else 1
        elif args.command == "check":
            result = check_credentials(
                env_file=args.env_file,
                secrets_dir=args.secrets_dir,
                mode=args.mode,
                capabilities=_parse_capabilities(args.capabilities),
                existing_data=args.existing_data,
            )
            exit_code = 0 if result["ok"] else 1
        elif args.command == "rotate":
            result = rotate_credential(
                env_file=args.env_file,
                secrets_dir=args.secrets_dir,
                spec_id=args.spec_id,
                phase=args.phase,
            )
            exit_code = 0
        elif args.command == "backup":
            result = backup_credentials(
                env_file=args.env_file,
                secrets_dir=args.secrets_dir,
                backup_dir=args.backup_dir,
            )
            exit_code = 0
        elif args.command == "restore":
            result = restore_credentials(
                env_file=args.env_file,
                secrets_dir=args.secrets_dir,
                backup_dir=args.backup_dir,
            )
            exit_code = 0
        elif args.command == "grants-plan":
            result = grants_plan(capabilities=_parse_capabilities(args.capabilities))
            exit_code = 0
        else:
            parser.error(f"Unknown command: {args.command}")
            return 2
    except CredentialInitError as exc:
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
