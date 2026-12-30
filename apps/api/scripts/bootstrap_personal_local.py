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
from pathlib import Path
import sys

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from yoao.contracts.inference.os_primitives import atomic_write_text

from app.config import settings
from app.services.personal_local_session import (
    PersonalBootstrapError,
    ensure_personal_local_user,
    issue_launch_bootstrap_token,
)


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
        atomic_write_text(token_file, token + "\n")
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
