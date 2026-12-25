"""Restricted startup entry to initialize the single personal local super_admin
and optionally write a one-time launch bootstrap token to a private 0600 file.

Never prints the launch bootstrap token to stdout or logs.

Usage:
    cd apps/api
    YOAO_EDITION=personal YOAO_RUNTIME=host \
      LOCAL_SESSION_BOOTSTRAP_SECRET_FILE=/path/to/secret \
      uv run python -m scripts.bootstrap_personal_local \
        --token-file /run/user/1000/yoao-launch.token
"""

from __future__ import annotations

import argparse
import asyncio
import os
from pathlib import Path
import sys
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import settings
from app.services.personal_local_session import (
    PersonalBootstrapError,
    ensure_personal_local_user,
    issue_launch_bootstrap_token,
)


def _write_private_file(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, content.encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, path)


async def _run(token_file: Path | None) -> int:
    engine = create_async_engine(
        settings.database_url, echo=False, hide_parameters=True
    )
    session_factory = async_sessionmaker(
        engine, class_=AsyncSession, expire_on_commit=False
    )
    try:
        async with session_factory() as db:
            user, created = await ensure_personal_local_user(db)
            await db.commit()
    except PersonalBootstrapError as exc:
        print(f"[bootstrap_personal_local] {exc.code}: {exc.message}", file=sys.stderr)
        return 2
    finally:
        await engine.dispose()

    status_label = "created" if created else "existing"
    print(f"[bootstrap_personal_local] {status_label} local user id={user.id}")

    if token_file is not None:
        if not settings.local_session_enabled:
            print(
                "[bootstrap_personal_local] local session exchange requires "
                "YOAO_EDITION=personal and YOAO_RUNTIME in {host, desktop}",
                file=sys.stderr,
            )
            return 2
        token = issue_launch_bootstrap_token()
        _write_private_file(token_file, token + "\n")
        print(f"[bootstrap_personal_local] wrote one-time launch token to {token_file}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Initialize personal local user and optional one-time launch token"
    )
    parser.add_argument(
        "--token-file",
        type=Path,
        default=None,
        help="Private 0600 file path to write the one-time launch bootstrap token",
    )
    args = parser.parse_args(argv)
    return asyncio.run(_run(args.token_file))


if __name__ == "__main__":
    raise SystemExit(main())
